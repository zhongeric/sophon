import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, truncateSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Ledger } from '../core/ledger.ts'

/** The serialized size from which the file gets at most one write in each interval. */
const largeSize = 1_000_000
const intervalMs = 1_000

/** The pending writes of the file of each large state. The exit of the process does them. */
const pending = new Set<() => void>()
let hooked = false

function hookExit(): void {
  if (hooked) return
  hooked = true
  process.on('exit', () => {
    for (const write of pending) write()
  })
}

/**
 * The ledger as a JSON file and a log beside it, <name>.log.jsonl. Each put goes to the log first: the log is the truth.
 * A small state goes to the file at each put. A state of 1 MB or more goes to the file at most one time in each second,
 * and at the exit of the process. Each write replaces the file atomically. At open, the ledger reads the file, then
 * applies each line of the log.
 */
export function fileLedger(path: string): Ledger {
  const log = `${path.replace(/\.json$/, '')}.log.jsonl`
  let state: Record<string, unknown> = {}
  try {
    state = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  // The serialized size of each entry, so that a put does not serialize the whole state.
  const sizes = new Map<string, number>()
  let size = 0
  const record = (key: string, line: string): void => {
    size += line.length - (sizes.get(key) ?? 0)
    sizes.set(key, line.length)
  }
  for (const [key, value] of Object.entries(state)) record(key, JSON.stringify({ key, value }))
  if (existsSync(log)) {
    const text = readFileSync(log, 'utf8')
    const end = text.lastIndexOf('\n') + 1
    // A crash in an append can leave a partial last line. Remove it, so that the next append starts a new line.
    if (end < text.length) truncateSync(log, Buffer.byteLength(text.slice(0, end)))
    for (const line of text.slice(0, end).split('\n')) {
      if (!line) continue
      const { key, value } = JSON.parse(line) as { key: string; value: unknown }
      state[key] = value
      record(key, line)
    }
  }
  let written = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const write = (): void => {
    clearTimeout(timer)
    timer = undefined
    pending.delete(write)
    writeFileSync(`${path}.tmp`, JSON.stringify(state, null, 2))
    renameSync(`${path}.tmp`, path)
    written = Date.now()
  }
  return {
    keys: () => sizes.keys(),
    get: <T>(key: string) => state[key] as T | undefined,
    put(key, value) {
      const line = JSON.stringify({ key, value })
      mkdirSync(dirname(path), { recursive: true })
      appendFileSync(log, `${line}\n`)
      state[key] = value
      record(key, line)
      const wait = written + intervalMs - Date.now()
      if (size < largeSize || (wait <= 0 && !timer)) return write()
      if (timer) return
      hookExit()
      pending.add(write)
      timer = setTimeout(write, Math.max(wait, 0))
      timer.unref()
    },
  }
}

/**
 * The ledger of a swarm run as one SQLite file (SG12). The table puts keeps each put in order (SD5), and the table state
 * keeps the last value of each key. The memory holds at most `cache` values and one number for the size of the state,
 * so that it does not grow with the count of keys. While the state is under 1 MB, the whole state also goes to `view`
 * at most one time in each second, and at close and at the exit of the process. A write at each put made the time of
 * a run of 1,000 units 10 times longer. At 1 MB, the view stops, and `log` gets one line with the path of the store.
 */
export function sqliteLedger(path: string, options: { view: string; cache?: number; log?(line: string): void }): Ledger & { close(): void } {
  const limit = options.cache ?? 1_000
  const log = options.log ?? (() => {})
  mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  // A put commits before it returns. WAL with synchronous=NORMAL makes the many puts of a large run fast.
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA synchronous = NORMAL')
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec('CREATE TABLE IF NOT EXISTS puts (key TEXT NOT NULL, value TEXT)')
  db.exec('CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  const insert = db.prepare('INSERT INTO puts (key, value) VALUES (?, ?)')
  const upsert = db.prepare('INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
  const remove = db.prepare('DELETE FROM state WHERE key = ?')
  const select = db.prepare('SELECT value FROM state WHERE key = ?')
  const sizeOf = db.prepare('SELECT length(key) + length(value) AS size FROM state WHERE key = ?')
  const all = db.prepare('SELECT key, value FROM state ORDER BY rowid')
  const total = db.prepare('SELECT coalesce(sum(length(key) + length(value)), 0) AS size FROM state').get()
  let size = Number(total?.size ?? 0)
  let logged = false
  // The JSON text of the recently used values. The order of the map is the order of use.
  const cache = new Map<string, string>()
  const remember = (key: string, text: string): void => {
    cache.delete(key)
    cache.set(key, text)
    if (cache.size <= limit) return
    const [oldest] = cache.keys()
    if (oldest !== undefined) cache.delete(oldest)
  }
  let written = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const writeView = (): void => {
    clearTimeout(timer)
    timer = undefined
    pending.delete(writeView)
    // A put after the start of the timer can make the state 1 MB or more.
    if (size >= largeSize) return
    const state: Record<string, unknown> = {}
    for (const row of all.all()) state[String(row.key)] = JSON.parse(String(row.value))
    mkdirSync(dirname(options.view), { recursive: true })
    writeFileSync(`${options.view}.tmp`, JSON.stringify(state, null, 2))
    renameSync(`${options.view}.tmp`, options.view)
    written = Date.now()
  }
  return {
    get<T>(key: string) {
      let text = cache.get(key)
      if (text === undefined) {
        const row = select.get(key)
        if (!row) return undefined
        text = String(row.value)
      }
      remember(key, text)
      return JSON.parse(text) as T
    },
    put(key, value) {
      // JSON has no undefined, so a put of undefined removes the key, as in the view of fileLedger.
      const text = JSON.stringify(value) as string | undefined
      db.exec('BEGIN IMMEDIATE')
      try {
        const old = sizeOf.get(key)
        insert.run(key, text ?? null)
        if (text === undefined) remove.run(key)
        else upsert.run(key, text)
        db.exec('COMMIT')
        size += (text === undefined ? 0 : key.length + text.length) - Number(old?.size ?? 0)
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
      if (text === undefined) cache.delete(key)
      else remember(key, text)
      if (size < largeSize) {
        const wait = written + intervalMs - Date.now()
        if (wait <= 0 && !timer) return writeView()
        if (timer) return
        hookExit()
        pending.add(writeView)
        timer = setTimeout(writeView, Math.max(wait, 0))
        timer.unref()
        return
      }
      if (logged) return
      logged = true
      log(`the state is 1 MB or more, so ${options.view} stops at this put. The state is in ${path}`)
    },
    close() {
      if (timer) writeView()
      db.close()
    },
  }
}

/** The ledger of the swarm run in `dir`: SQLite, or the state.json of a run from before SG12, which a resume keeps. */
export function swarmLedger(dir: string, log?: (line: string) => void): Ledger & { close(): void } {
  const view = join(dir, 'state.json')
  if (existsSync(view) && !existsSync(join(dir, 'state.sqlite'))) return { ...fileLedger(view), close() {} }
  return sqliteLedger(join(dir, 'state.sqlite'), { view, ...(log ? { log } : {}) })
}
