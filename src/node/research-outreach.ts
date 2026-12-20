import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { artifactId } from '../core/artifacts.ts'
import { approval, digest, outreachPolicy, prepare, type Issue, type Outreach, type Publication } from '../core/research-release.ts'
import type { ScoutWeek } from '../core/workflows/scout.ts'
import { gh } from './channels.ts'
import { git, gitTree } from './git.ts'

export type Prepared = Awaited<ReturnType<typeof prepare>>
export type Api = (path: string, issue?: Issue) => Promise<unknown>
export type Notebook = { dir: string; main: string; policy: Outreach; pin: string; config: string; api: Api }

export function row(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected an object')
  return value as Record<string, unknown>
}

export async function readAt(dir: string, commit: string, path: string) {
  if (!/^[0-9a-f]{40}$/.test(commit) || path.startsWith('/') || path.split('/').includes('..')) throw new Error('invalid notebook revision or path')
  const text = await gitTree(dir, commit).files.read(path)
  if (!text) throw new Error('missing notebook file ' + path)
  return text
}

/** Ignore uncommitted settings and the current work branch. Bind writes to the live GitHub main. */
export async function notebook(path: string): Promise<Notebook> {
  const dir = resolve(path)
  const main = (await git(dir, 'rev-parse', '--verify', 'refs/heads/main^{commit}')).trim()
  const raw = await readAt(dir, main, 'research/outreach.json')
  const config = await readAt(dir, main, '.agent-factory.json')
  const policy = outreachPolicy(JSON.parse(raw))
  const origin = (await git(dir, 'remote', 'get-url', 'origin')).trim().replace(/\.git$/, '')
  if (!['https://github.com/', 'git@github.com:', 'ssh://git@github.com/'].some(prefix => prefix + policy.repository === origin))
    throw new Error('origin must match the exact GitHub repository in research/outreach.json')
  const run = gh(dir)
  const api: Api = async (route, issue) => {
    const args = ['api', '--hostname', 'github.com', route]
    if (issue) args.push('--method', 'POST', '--input', '-')
    return JSON.parse(await run(args, issue && JSON.stringify(issue)))
  }
  return { dir, main, policy, pin: await digest(JSON.stringify([raw, config])), config, api }
}

export async function current(book: Notebook) {
  const tip = row(await book.api('repos/' + book.policy.repository + '/commits/main'))
  if (tip.sha !== book.main) throw new Error('the local notebook main differs from GitHub main')
}

export function journalPath(book: Notebook) {
  return join(homedir(), '.sophon', 'outreach', book.policy.repository.toLowerCase())
}

/** One journal per notebook on the designated host. Never write into the notebook or a research run. */
export function journal(directory: string) {
  mkdirSync(directory, { mode: 0o700, recursive: true })
  const db = new DatabaseSync(join(directory, 'outreach.sqlite'))
  db.exec(`
    PRAGMA busy_timeout=5000;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS weeks (week TEXT PRIMARY KEY, report TEXT NOT NULL, hash TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sources (hash TEXT PRIMARY KEY, bytes BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS requests (scope TEXT PRIMARY KEY, identity TEXT NOT NULL, request TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS claims (key TEXT PRIMARY KEY, scope TEXT UNIQUE, comment INTEGER UNIQUE, approval TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS receipts (scope TEXT PRIMARY KEY, receipt TEXT NOT NULL);
  `)
  return {
    close() { db.close() },
    seen() { return new Set(db.prepare('SELECT id FROM seen').all().map(row => String(row.id))) },
    async week(week: string): Promise<ScoutWeek | undefined> {
      const saved = db.prepare('SELECT * FROM weeks WHERE week=?').get(week)
      if (!saved) return
      if (await digest(String(saved.report)) !== saved.hash) throw new Error('scout report changed')
      const report = JSON.parse(String(saved.report)) as ScoutWeek
      for (const source of report.sources) {
        const data = db.prepare('SELECT bytes FROM sources WHERE hash=?').get(source.sha256)?.bytes
        if (!(data instanceof Uint8Array) || await artifactId(data) !== source.sha256) throw new Error('scout source changed')
      }
      return report
    },
    async record(report: ScoutWeek, feeds: { url: string; bytes: Uint8Array }[]) {
      const text = JSON.stringify(report)
      const hash = await digest(text)
      const ids = await Promise.all(feeds.map(feed => artifactId(feed.bytes)))
      if (feeds.length !== report.sources.length || feeds.some((feed, i) => report.sources[i]?.url !== feed.url || report.sources[i]?.sha256 !== ids[i]))
        throw new Error('scout archive does not match the reported sources')
      db.exec('BEGIN IMMEDIATE')
      try {
        const written = db.prepare('INSERT OR IGNORE INTO weeks VALUES (?,?,?)').run(report.week, text, hash)
        if (written.changes) {
          feeds.forEach((feed, i) => db.prepare('INSERT OR IGNORE INTO sources VALUES (?,?)').run(ids[i]!, feed.bytes))
          for (const match of report.matches) db.prepare('INSERT INTO seen VALUES (?)').run(match.id)
        }
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    async plan(publication: Publication, book: Notebook, now: Date): Promise<Prepared> {
      const identity = await digest(JSON.stringify([book.pin, publication]))
      const saved = db.prepare('SELECT * FROM requests WHERE identity=? ORDER BY rowid DESC LIMIT 1').get(identity)
      if (saved) {
        const request = JSON.parse(String(saved.request))
        const checked = await prepare(publication, book.policy, book.pin, new Date(request.created))
        if (checked.scope !== saved.scope || JSON.stringify(checked.request) !== saved.request) throw new Error('outreach request changed')
        if (now.getTime() - Date.parse(request.created) <= 7 * 86400_000) return checked
      }
      const plan = await prepare(publication, book.policy, book.pin, now)
      db.prepare('INSERT OR IGNORE INTO requests VALUES (?,?,?)').run(plan.scope, identity, JSON.stringify(plan.request))
      return plan
    },
    previous(key: string, scope: string) {
      const claim = db.prepare('SELECT scope FROM claims WHERE key=?').get(key)
      if (!claim) return
      const receipt = db.prepare('SELECT receipt FROM receipts WHERE scope=?').get(scope)
      if (claim.scope !== scope || !receipt) throw new Error('publication already claimed. Inspect the original destination and local journal before any further action')
      return JSON.parse(String(receipt.receipt))
    },
    claim(key: string, scope: string, id: number, approved: unknown) {
      const claimed = db.prepare('INSERT OR IGNORE INTO claims VALUES (?,?,?,?)').run(key, scope, id, JSON.stringify(approved))
      if (!claimed.changes) throw new Error('publication or approval already claimed')
    },
    finish(scope: string, receipt: unknown) {
      db.prepare('INSERT INTO receipts VALUES (?,?)').run(scope, JSON.stringify(receipt))
    },
  }
}

export type Journal = ReturnType<typeof journal>

/** Claim before POST. A lost response must not turn into a duplicate submission. */
export async function publish(book: Notebook, store: Journal, plan: Prepared, id: number, now = () => new Date()) {
  const { request, scope } = plan
  const prior = store.previous(request.key, scope)
  if (prior) return prior
  const { policy, api, pin } = book
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('expected --comment with a positive integer ID')
  await current(book)
  const repo = 'repos/' + policy.repository
  const comment = await api(repo + '/issues/comments/' + id)
  const approved = await approval(request, scope, policy, pin, id, comment, now())
  const access = row(await api(repo + '/collaborators/' + approved.login + '/permission'))
  if (!['write', 'admin', 'maintain'].includes(String(access.permission))) throw new Error('approver has no current write access')
  store.claim(request.key, scope, id, approved)
  const posted = row(await api('repos/' + request.target + '/issues', request.issue))
  const url = `https://github.com/${request.target}/issues/${posted.number}`
  if (!Number.isSafeInteger(posted.number) || Number(posted.number) <= 0 || posted.html_url !== url ||
    posted.title !== request.issue.title || posted.body !== request.issue.body) throw new Error('unverified issue receipt. Delivery is uncertain')
  const receipt = { scope, url, approved, sent: now().toISOString() }
  store.finish(scope, receipt)
  return receipt
}

export function preview({ request, scope }: Prepared) {
  return [
    request.action + ' → ' + request.target, request.issue.title, request.issue.body,
    `Review this exact issue. If authorized, comment on https://github.com/${request.repository}/issues/${request.approvalIssue}`,
    '/go ' + scope,
  ].join('\n\n')
}
