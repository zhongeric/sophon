import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { verifyRelayCheckpoint, type RelayCheckpoint } from '../core/research-relay.ts'
import { addTokens, zeroTokens, type Tokens } from '../core/usage.ts'
import { artifact, hash, type Project } from './optimizer-input.ts'

type Charges = { usd?: number; usage?: { model: string; calls: number; tokens: Tokens; unpriced: boolean } }
type Receipt = Charges & { wave: number; slot: number; status: 'pending' | 'failed' | 'submitted'; screens: number }

/** The lease is a separate database so each evidence write is durable while the process still holds the lease. */
export async function withStore<T>(dir: string, mode: 'new' | 'resume' | 'read', action: (db: DatabaseSync) => Promise<T>) {
  const root = join(dir, '.sophon')
  if (mode === 'new') mkdirSync(root, { mode: 0o700, recursive: true })
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Error('expected a run directory at ' + root)
  const file = join(root, 'run.sqlite')
  const lock = join(root, 'lease.sqlite')
  for (const path of [file, lock]) {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('expected private regular files under ' + root)
  }
  const owner = mode === 'read' ? undefined : new DatabaseSync(lock)
  try {
    try {
      owner?.exec('BEGIN IMMEDIATE')
    } catch {
      throw new Error('another process owns this run')
    }
    if (mode !== 'new' && !lstatSync(file, { throwIfNoEntry: false })) throw new Error('no checkpoint to open')
    const db = new DatabaseSync(file, { readOnly: mode === 'read' })
    try {
      db.exec('PRAGMA busy_timeout = 2000')
      if (mode === 'new') {
        db.exec(`
          CREATE TABLE IF NOT EXISTS run (id TEXT PRIMARY KEY, fingerprint TEXT, baseline REAL);
          CREATE TABLE IF NOT EXISTS checkpoint (id INTEGER PRIMARY KEY, body TEXT);
          CREATE TABLE IF NOT EXISTS artifact (id TEXT PRIMARY KEY, body BLOB);
          CREATE TABLE IF NOT EXISTS receipt (wave INTEGER, slot INTEGER, body TEXT, PRIMARY KEY(wave, slot));
        `)
        if (db.prepare('SELECT id FROM run').get() || db.prepare('SELECT id FROM checkpoint').get() ||
            db.prepare('SELECT wave FROM receipt').get()) throw new Error('run already exists, use resume or a new directory')
      }
      return await action(db)
    } finally {
      db.close()
    }
  } finally {
    owner?.close()
  }
}

export async function store(db: DatabaseSync, project: Project, start?: () => Promise<number>) {
  const saveArtifact = (text: string) => {
    const id = hash(artifact(text, project.maxBytes))
    db.prepare('INSERT OR IGNORE INTO artifact VALUES (?, ?)').run(id, Buffer.from(text))
    return id
  }
  const readArtifact = (id: string) => {
    const bytes = db.prepare('SELECT body FROM artifact WHERE id = ?').get(id)?.body
    const text = bytes instanceof Uint8Array ? Buffer.from(bytes).toString('utf8') : ''
    if (!text || hash(text) !== id) throw new Error('missing or modified artifact ' + id)
    return text
  }
  const bases = project.replay?.bases.map(hash) ?? []
  const run = start
    ? { id: randomUUID(), fingerprint: project.fingerprint, baseline: await start() }
    : db.prepare('SELECT * FROM run').get()
  if (start) {
    saveArtifact(project.original)
    project.replay?.bases.forEach(saveArtifact)
  }
  if (!run || typeof run.id !== 'string' || run.fingerprint !== project.fingerprint || typeof run.baseline !== 'number')
    throw new Error('run inputs or environment have changed, use the original files or start a new project')
  const { id, fingerprint, baseline } = run
  const identity = hash(JSON.stringify([id, fingerprint, baseline]))
  const saved = db.prepare('SELECT body FROM checkpoint WHERE id = 1').get()?.body
  let current: RelayCheckpoint | undefined = typeof saved === 'string' ? JSON.parse(saved) : undefined
  if (current) {
    await verifyRelayCheckpoint(current, project.plan, bases, identity)
    const ids = [
      project.plan.base, ...bases, current.result.exploratory, current.leader.artifact,
      ...current.lanes.map(lane => lane.artifact), ...current.result.confirmations.map(finalist => finalist.artifact),
    ]
    for (const id of new Set(ids)) readArtifact(id)
  } else if (!start) throw new Error('missing checkpoint, no safe continuation')
  return {
    id, baseline, bases, identity, saveArtifact, readArtifact,
    checkpoint: () => current,
    save(state: RelayCheckpoint) {
      const body = JSON.stringify(state)
      if (start && !current) {
        // A crash before the first reservation must leave no run that lacks a checkpoint.
        db.exec('BEGIN IMMEDIATE')
        try {
          db.prepare('INSERT INTO run VALUES (?, ?, ?)').run(id, fingerprint, baseline)
          db.prepare('INSERT INTO checkpoint VALUES (1, ?)').run(body)
          db.exec('COMMIT')
        } catch (error) {
          if (db.isTransaction) db.exec('ROLLBACK')
          throw error
        }
      } else db.prepare('INSERT OR REPLACE INTO checkpoint VALUES (1, ?)').run(body)
      current = state
    },
    async meter<T extends Charges>(wave: number, slot: number, attempt: (row: Receipt) => Promise<T>) {
      const row: Receipt = { wave, slot, status: 'pending', screens: 0 }
      db.prepare('INSERT INTO receipt VALUES (?, ?, ?)').run(wave, slot, JSON.stringify(row))
      const finish = (status: Receipt['status'], { usage, usd }: Charges) => {
        const receipt: Receipt = { ...row, status, usage, usd }
        db.prepare('UPDATE receipt SET body = ? WHERE wave = ? AND slot = ?').run(JSON.stringify(receipt), wave, slot)
      }
      try {
        const result = await attempt(row)
        finish('submitted', result)
        return result
      } catch (error) {
        finish('failed', error instanceof Error ? error as Charges : {})
        // Provider errors may quote private inputs or headers.
        throw new Error('agent attempt failed, timed out or reached its limit')
      }
    },
    receipts() {
      return db.prepare('SELECT body FROM receipt ORDER BY wave, slot').all().map(row => JSON.parse(String(row.body)) as Receipt)
    },
  }
}

export type Store = Awaited<ReturnType<typeof store>>

export function summarize(receipts: Receipt[]) {
  let calls = 0
  let pricedUsd = 0
  let unpriced = 0
  let screens = 0
  let tokens = zeroTokens()
  for (const { usage, usd, screens: count } of receipts) {
    screens += count
    if (usage) {
      calls += usage.calls
      tokens = addTokens(tokens, usage.tokens)
    }
    if (usage && !usage.unpriced && typeof usd === 'number' && Number.isFinite(usd)) pricedUsd += usd
    else unpriced++
  }
  return { attempts: receipts.length, calls, tokens, screens, unpriced, pricedUsd, usd: unpriced ? null : pricedUsd }
}
