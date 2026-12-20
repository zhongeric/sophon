import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import type { JobCounts } from '../core/job-keys.ts'
import { StopError } from '../core/stop.ts'
import { objectPrefix } from '../core/unit-objects.ts'
import type { UnitKind } from '../core/units.ts'
import type { Tokens } from '../core/usage.ts'
import type { SwarmInput } from '../core/workflows/swarm.ts'
import { checkMetrics, type Assembly } from '../core/workflows/swarm/evidence.ts'
import { isActive, keys, rootId, runKeys, runObject, type ChildEntry, type UnitRecord, type UnitReport, type UnitSummary, type UserQuestion } from '../core/workflows/swarm/types.ts'
import { hostCommand, terminalResume } from './terminal.ts'

const usage = `Usage: npm run swarm-watch -- --run <id> [options]
       npm run swarm-watch -- --new [--repo <path>] [options]
       npm run swarm-watch -- --runs

Shows a swarm run while it works, for a terminal pane next to the host. It only reads the run. The view shows the
units that run, failed or are blocked, with their managers, and each other group of units as one line with counts.
It stops at the end of the run.

Options:
  --run <id>          The run to show
  --new               Wait for the first swarm run that starts after this command, then show it
  --repo <path>       With --new: the repository of the run (default: current directory)
  --unit <id>         Show one unit: its record, then the events of its agent, until the unit or the run ends
  --list              Print the units of the run as one JSON array, at most 2,000, the units that need attention first
  --json              Print one JSON snapshot with counts, checks and up to 20 units to inspect
  --runs              Print the swarm runs as one JSON array, the newest first
  --once              Print one view, then stop. This is the default when the output is not a terminal.
  --runs-dir <path>   Where runs live (default: <agent-factory>/runs)`

/** What a read of a value leaves out: `drop` removes fields, and `count` gives the length of an array field in place of the array. */
export type Trim = { drop?: string[]; count?: string[] }

/** A read-only view of the ledger of a run at one time. */
export type RunReader = { get<T>(key: string, trim?: Trim): T | undefined; close(): void }

/** The ledger of the run in `dir`: state.sqlite, or the state.json of a run from before SG12. Null when the run has neither. */
export function openRun(dir: string): RunReader | null {
  const sqlite = join(dir, 'state.sqlite')
  if (existsSync(sqlite)) return sqliteReader(sqlite)
  const json = join(dir, 'state.json')
  return existsSync(json) ? jsonReader(readJson(json)) : null
}

function sqliteReader(path: string): RunReader {
  const url = pathToFileURL(path)
  // A read-only open makes the -wal and -shm files when they do not exist. The last close of a connection removes the
  // -wal file after it writes each put to the database file, so without it an immutable open is correct.
  if (!existsSync(`${path}-wal`)) url.searchParams.set('immutable', '1')
  const db = new DatabaseSync(url, { readOnly: true, timeout: 5_000 })
  // One read transaction, so that all reads of a view see the same puts.
  db.exec('BEGIN')
  const statements = new Map<string, StatementSync>()
  return {
    get<T>(key: string, trim?: Trim) {
      const value = sqlTrim(trim)
      let statement = statements.get(value)
      if (!statement) {
        statement = db.prepare(`SELECT ${value} AS value FROM state WHERE key = ?`)
        statements.set(value, statement)
      }
      const row = statement.get(key)
      return row ? (JSON.parse(String(row.value)) as T) : undefined
    },
    close: () => db.close(),
  }
}

function sqlTrim(trim: Trim = {}): string {
  let value = 'value'
  if (trim.drop?.length) value = `json_remove(${value}, ${trim.drop.map((field) => `'$.${field}'`).join(', ')})`
  for (const field of trim.count ?? []) value = `json_set(${value}, '$.${field}', json_array_length(value, '$.${field}'))`
  return value
}

function jsonReader(state: Record<string, unknown>): RunReader {
  return {
    get<T>(key: string, trim: Trim = {}) {
      const value = state[key]
      if (value === undefined || value === null || typeof value !== 'object' || Array.isArray(value)) return value as T | undefined
      const copy: Record<string, unknown> = { ...value }
      for (const field of trim.drop ?? []) delete copy[field]
      for (const field of trim.count ?? []) copy[field] = Array.isArray(copy[field]) ? copy[field].length : null
      return copy as T
    },
    close() {},
  }
}

/** fileLedger replaces state.json with a rename. Thus a parse error comes only from a different writer, and a retry can help. */
function readJson(path: string): Record<string, unknown> {
  for (let tries = 1; ; tries++)
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    } catch (error) {
      if (!(error instanceof SyntaxError) || tries === 5) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
    }
}

const objectKey = (id: string, key: string) => objectPrefix(id) + key

/** True for a run of the swarm engine before the unit objects (S2.5), which kept the root under unit:r. */
const beforeObjects = (reader: RunReader) => reader.get(`unit:${rootId}`) !== undefined && reader.get(objectKey(rootId, keys.record)) === undefined

// Text

/** Each control character as a space, so that text from the ledger or an agent cannot send escape sequences. */
const clean = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')

/** The text in at most `max` characters. */
export function cut(text: string, max: number): string {
  const chars = [...text]
  return chars.length <= max ? text : `${chars.slice(0, Math.max(max - 1, 0)).join('')}…`
}

const firstLine = (text: string) => clean(text.trim().split('\n')[0] ?? '')

const clock = (ms: number) => new Date(ms).toTimeString().slice(0, 8)

/** The model without the claude- prefix, which each Claude model has. */
const shortModel = (model: string) => model.replace(/^claude-/, '')

const reportLine = (report: UnitReport) => `${report.status}: ${firstLine(report.summary)}`

const countsText = (counts: Counts) => `${counts.units} units: ${counts.states.map(([state, count]) => `${count} ${state}`).join(', ')}`

// The view of a run

export type RunState = 'running' | 'paused' | 'ready' | 'failed'

/** Units in a subtree, and their count in each state. */
export type Counts = { units: number; states: [string, number][] }

/**
 * One unit in the view. `rank` is the first state of its subtree that needs attention (0 running, 1 failed, 2
 * blocked), or 3. `children` are the children that the view read, attention first. `unread` counts the children that
 * it did not read. `counts` is the last summary of the subtree. `turns` is null when the view did not read the record.
 */
export type UnitNode = {
  id: string
  depth: number
  kind: UnitKind
  model: string
  state: string
  active: boolean
  turns: number | null
  activity: string
  rank: number
  counts: Counts | null
  opened: boolean
  children: UnitNode[]
  unread: number
}

export type RunView = { id: string; ask: string; source: string; state: RunState; note: string; summary: string | null; questions: string[]; root: UnitNode | null }

/** How much one view reads: child entries, and records with the activity of their unit. */
export type Limits = { entries: number; details: number }

const attention = ['running', 'failed', 'blocked']
const calm = attention.length
const rankOf = (states: string[]) => Math.min(calm, ...states.map((state) => attention.indexOf(state)).filter((rank) => rank >= 0))

/** A record without the fields that the view does not show. Its turns are a count. */
type Brief = Omit<UnitRecord, 'turns'> & { turns: number }
const recordTrim: Trim = { drop: ['inbox', 'manager', 'frozen', 'asked'], count: ['turns'] }
const entryTrim: Trim = { drop: ['pending', 'union', 'siblings'] }

/** The state of a unit as in its summary (section 6). The table of its manager tells if it can still report. */
function shown(record: Pick<UnitRecord, 'state' | 'ended' | 'reports' | 'unit'>, active: boolean): string {
  if (record.state === 'ended') return record.ended ?? 'ended'
  if (record.state === 'running') return 'running'
  return active ? 'waiting' : (record.reports.at(-1)?.status ?? 'waiting')
}

/** The state of a child from the table of its manager. A manager there is running also while it waits for its children. */
const entryState = (entry: ChildEntry) =>
  entry.state === 'ended' ? (entry.ended ?? 'ended') : entry.state === 'running' ? 'running' : entry.active ? 'waiting' : (entry.last?.status ?? 'waiting')

function entryNode(entry: ChildEntry): UnitNode {
  const state = entryState(entry)
  const ended = entry.state === 'ended'
  const summary = entry.summary
  return {
    id: entry.unit.id,
    depth: entry.depth,
    kind: entry.unit.kind,
    model: entry.unit.model,
    state,
    active: isActive(entry),
    turns: null,
    activity: entry.last ? reportLine(entry.last) : '',
    rank: ended ? calm : rankOf([state, ...(summary?.states.map(([name]) => name) ?? [])]),
    counts: summary ? (ended ? { units: summary.units, states: [[state, summary.units]] } : { units: summary.units, states: summary.states }) : null,
    opened: false,
    children: [],
    unread: 0,
  }
}

/** The run: its state and why, from the end of the root, the PR and the pause. */
export function runStatus(reader: RunReader): { state: RunState; note: string } {
  const end = reader.get<UnitReport>(objectKey(runObject, runKeys.end))
  const pr = reader.get<{ result: { url: string } }>('step:pr')?.result
  if (end && end.status !== 'done') return { state: 'failed', note: `the root reported ${reportLine(end)}` }
  if (end && pr) return { state: 'ready', note: pr.url }
  if (end) return { state: 'running', note: 'the root reported done, and the host opens the PR' }
  const paused = reader.get<string>(objectKey(runObject, runKeys.paused))
  return paused === undefined ? { state: 'running', note: '' } : { state: 'paused', note: firstLine(paused) }
}

/**
 * Reads the view of a run. It opens only the subtrees that need attention, by the summaries in the tables of their
 * managers, so that a view of 10^5 units reads at most `limits.entries` child entries and `limits.details` records.
 */
export function readRun(reader: RunReader, dir: string, id: string, limits: Limits): RunView {
  if (beforeObjects(reader)) throw new StopError(`run ${id} is from the swarm engine before the unit objects (S2.5), and the watch cannot show it`)
  const input = reader.get<SwarmInput>('input')
  const questions = (reader.get<UserQuestion[]>(objectKey(runObject, runKeys.questions)) ?? []).filter((entry) => entry.answer === null)
  const root = readTree(reader, dir, limits)
  // The log gets the summary of the root at most one time in each 10 s, so the counts come from the table of the root.
  const spend = /; spend ([^;]+)/.exec(reader.get<string>(objectKey(runObject, runKeys.summary)) ?? '')?.[1]
  return {
    id,
    ask: firstLine(input?.ask ?? ''),
    source: clean(input?.source ?? ''),
    ...runStatus(reader),
    summary: root?.counts ? `${countsText(root.counts)}${root.unread > 0 ? `, ${root.unread} not read` : ''}${spend ? `; spend ${clean(spend)}` : ''}` : null,
    questions: questions.map((entry) => `${entry.id ?? 'new'}: ${firstLine(entry.question.question)}`),
    root,
  }
}

function readTree(reader: RunReader, dir: string, limits: Limits): UnitNode | null {
  const record = reader.get<Brief>(objectKey(rootId, keys.record), recordTrim)
  if (!record) return null
  let budget = limits.entries
  const open = (node: UnitNode) => {
    node.opened = true
    const ids = reader.get<string[]>(objectKey(node.id, keys.children)) ?? []
    for (const [index, id] of ids.entries()) {
      if (budget <= 0) {
        node.unread = ids.length - index
        break
      }
      budget -= 1
      const entry = reader.get<ChildEntry>(objectKey(node.id, keys.child(id)), entryTrim)
      if (entry) node.children.push(entryNode(entry))
    }
    node.children.sort((a, b) => a.rank - b.rank)
    for (const child of node.children) if (child.rank < calm && child.kind !== 'build') open(child)
  }
  const { kind, model } = record.unit
  const root: UnitNode = { id: rootId, depth: 0, kind, model, state: '', active: false, turns: null, activity: '', rank: calm, counts: null, opened: false, children: [], unread: 0 }
  open(root)
  root.active = root.children.some((child) => child.active)
  root.state = shown(record, root.active)
  root.rank = Math.min(rankOf([root.state]), ...root.children.map((child) => child.rank))
  root.counts = sumCounts([{ units: 1, states: [[root.state, 1]] }, ...root.children.map(countsOf)])
  const order: UnitNode[] = []
  const walk = (node: UnitNode) => {
    order.push(node)
    node.children.forEach(walk)
  }
  walk(root)
  const picked = [...order.filter((node) => node.rank < calm), ...order.filter((node) => node.rank >= calm)].slice(0, limits.details)
  for (const node of picked) {
    const own = node === root ? record : reader.get<Brief>(objectKey(node.id, keys.record), recordTrim)
    if (!own) continue
    node.turns = own.turns
    node.state = shown(own, node.active)
    const last = own.reports.at(-1)
    node.activity = node.state === 'running' ? lastToolCall(join(dir, 'agents', `${node.id}.events.jsonl`)) : last ? reportLine(last) : ''
  }
  return root
}

/** The last tool call of an agent, from at most the last 64 KB of its event file. */
export function lastToolCall(path: string): string {
  for (const line of tail(path, 64 * 1024).reverse()) {
    if (!line.includes('"tool.call"')) continue
    try {
      const [text] = eventLines(JSON.parse(line) as LoggedEvent)
      if (text) return text
    } catch {
      continue
    }
  }
  return ''
}

/** The whole lines in the last `bytes` bytes of a file, or none when it does not exist. */
function tail(path: string, bytes: number): string[] {
  if (!existsSync(path)) return []
  const fd = openSync(path, 'r')
  try {
    const size = fstatSync(fd).size
    const start = Math.max(0, size - bytes)
    const buffer = Buffer.alloc(size - start)
    readSync(fd, buffer, 0, buffer.length, start)
    const lines = buffer.toString('utf8').split('\n')
    if (start > 0) lines.shift()
    return lines.filter(Boolean)
  } finally {
    closeSync(fd)
  }
}

// The frame

/**
 * The lines of one frame in `size.rows` lines of `size.columns` characters. When the tree does not fit, each manager
 * shows only its children that need attention, and one line with the counts of the others. When that does not fit, the
 * frame cuts the tree.
 */
export function renderFrame(view: RunView, size: { rows: number; columns: number }): string[] {
  const state = { running: 'RUNNING', paused: 'WAITING FOR ANSWERS', ready: 'READY', failed: 'FAILED' }[view.state]
  const header = [
    `${view.id}  ${state}${view.note ? `: ${view.note}` : ''}`,
    ...(view.ask ? [`Ask: ${view.ask}`] : []),
    ...(view.source ? [`Source: ${view.source}`] : []),
    ...(view.summary ? [`Summary: ${view.summary}`] : []),
    ...(view.questions.length > 0 ? [`Open user questions: ${view.questions.length}`, ...view.questions.slice(0, 3).map((question) => `  ${question}`)] : []),
    ...(view.questions.length > 3 ? [`  and ${view.questions.length - 3} more`] : []),
    '',
  ]
  const room = Math.max(size.rows - header.length, 1)
  let tree = view.root ? treeLines(view.root, false) : ['No units yet.']
  if (tree.length > room && view.root) tree = treeLines(view.root, true)
  if (tree.length > room) tree = [...tree.slice(0, room - 1), `... ${tree.length - room + 1} more lines`]
  return [...header, ...tree].slice(0, Math.max(size.rows, 1)).map((line) => cut(clean(line), size.columns))
}

/** The tree as lines. With `collapse`, each manager shows the children that need attention and one line for the others. */
function treeLines(root: UnitNode, collapse: boolean): string[] {
  const rows: { prefix: string; node: UnitNode | null; text: string }[] = []
  const add = (node: UnitNode) => {
    const indent = '  '.repeat(node.depth)
    rows.push({ prefix: `${indent}${node.id}`, node, text: '' })
    if (!node.opened) return
    const shownChildren = collapse ? node.children.filter((child) => child.rank < calm) : node.children
    shownChildren.forEach(add)
    const others = node.children.filter((child) => !shownChildren.includes(child))
    const counts = sumCounts(others.map(countsOf))
    const rest = [...(counts.units > 0 ? [countsText(counts)] : []), ...(node.unread > 0 ? [`${node.unread} units not read`] : [])]
    if (rest.length > 0) rows.push({ prefix: `${indent}  +`, node: null, text: rest.join(', ') })
  }
  add(root)
  const width = Math.min(Math.max(...rows.filter((row) => row.node).map((row) => row.prefix.length)), 24)
  const model = Math.max(...rows.flatMap((row) => (row.node ? [shortModel(row.node.model).length] : [])))
  return rows.map(({ prefix, node, text }) => {
    if (!node) return `${prefix} ${text}`
    const below = !node.opened && node.counts && node.counts.units > 1 ? `[${countsText(node.counts)}] ` : ''
    const turns = node.turns === null ? '- turns' : node.turns === 1 ? '1 turn ' : `${node.turns} turns`
    return `${prefix.padEnd(width)}  ${node.kind.padEnd(7)}  ${shortModel(node.model).padEnd(model)}  ${node.state.padEnd(9)}  ${turns.padStart(8)}  ${below}${node.activity}`.trimEnd()
  })
}

const countsOf = (node: UnitNode): Counts => node.counts ?? { units: 1, states: [[node.state, 1]] }

function sumCounts(list: Counts[]): Counts {
  const states = new Map<string, number>()
  for (const counts of list) for (const [state, count] of counts.states) states.set(state, (states.get(state) ?? 0) + count)
  return { units: list.reduce((sum, counts) => sum + counts.units, 0), states: [...states] }
}

/** One read transaction. Summary counts can lag a running subtree. No prompts, commands or event logs leave the run. */
export function runSnapshot(reader: RunReader, runId: string) {
  if (beforeObjects(reader)) throw new StopError(`run ${runId} is from the swarm engine before the unit objects (S2.5), and the watch cannot show it`)
  const { state } = runStatus(reader)
  const root = readTree(reader, '', { entries: 2_000, details: 0 })
  const counts = root?.counts
  const focus: { id: string; state: string }[] = []
  let unread = 0
  const visit = (node: UnitNode) => {
    if (attention.includes(node.state)) focus.push({ id: node.id, state: node.state })
    unread += node.unread
    node.children.forEach(visit)
  }
  if (root) visit(root)
  focus.sort((a, b) => Number(a.state === 'running') - Number(b.state === 'running'))
  const openQuestions = reader.get<UserQuestion[]>(objectKey(runObject, runKeys.questions))?.filter((q) => q.answer === null).length ?? 0
  const spend = /; spend \$(\d+(?:\.\d+)?)/.exec(reader.get<string>(objectKey(runObject, runKeys.summary)) ?? '')
  const assembly = reader.get<Omit<Assembly, 'results'>>(objectKey(rootId, keys.assembled), { drop: ['results'] })
  return {
    version: 1, runId, state, openQuestions,
    units: { total: counts?.units ?? 0, states: Object.fromEntries(counts?.states ?? []) },
    attention: focus.slice(0, 20),
    truncated: unread > 0 || focus.length > 20,
    modelCost: {
      lastSummaryUsd: spend ? Number(spend[1]) : null,
      budgetUsd: reader.get<{ limit?: number }>('budget')?.limit ?? null,
      tokens: reader.get<{ total: Tokens }>('usage.sums')?.total ?? null,
    },
    ...checkMetrics(reader.get<JobCounts>('job-counts'), assembly),
  }
}

// The list of the units

/** One unit for a picker: the first line of its task, and the status and first line of its last report. */
export type UnitEntry = { id: string; kind: UnitKind; state: string; model: string; task: string; turns: number; last: string | null }

const listOrder = ['running', 'failed', 'blocked', 'waiting', 'done']
/** The place of a state in the list. Each ended reason comes after done. */
const listRank = (state: string) => (listOrder.includes(state) ? listOrder.indexOf(state) : listOrder.length)

/** Compares two unit IDs in the order of the tree: r, r.1, r.1.1, r.2, r.10. */
export function treeOrder(a: string, b: string): number {
  const [x, y] = [a.split('.'), b.split('.')]
  for (let index = 1; index < Math.min(x.length, y.length); index++) if (x[index] !== y[index]) return Number(x[index]) - Number(y[index])
  return x.length - y.length
}

/**
 * At most `limit` units, in the order of their states (running, failed, blocked, waiting, done, ended), then in the order
 * of the tree. For each state, it opens only the subtrees whose summary has that state, and it reads at most `reads`
 * child entries.
 */
export function listUnits(reader: RunReader, limit = 2_000, reads = 50_000): UnitEntry[] {
  if (beforeObjects(reader)) throw new StopError('this run is from the swarm engine before the unit objects (S2.5), and the watch cannot list its units')
  const root = reader.get<Brief>(objectKey(rootId, keys.record), recordTrim)
  if (!root) return []
  const tables = new Map<string, ChildEntry[]>()
  const childrenOf = (id: string): ChildEntry[] => {
    const known = tables.get(id)
    if (known) return known
    const entries: ChildEntry[] = []
    for (const child of reader.get<string[]>(objectKey(id, keys.children)) ?? []) {
      if (reads <= 0) break
      reads -= 1
      const entry = reader.get<ChildEntry>(objectKey(id, keys.child(child)), entryTrim)
      if (entry) entries.push(entry)
    }
    tables.set(id, entries)
    return entries
  }
  const found = new Map<string, UnitEntry>()
  const add = (record: Brief, active: boolean) => {
    const last = record.reports.at(-1)
    const { unit } = record
    const task = cut(firstLine(unit.task), 120)
    found.set(unit.id, { id: unit.id, kind: unit.kind, state: shown(record, active), model: unit.model, task, turns: record.turns, last: last ? cut(reportLine(last), 200) : null })
  }
  add(root, childrenOf(rootId).some(isActive))
  for (let rank = 0; rank <= listOrder.length && found.size < limit; rank++) {
    const visit = (id: string) => {
      for (const entry of childrenOf(id)) {
        if (found.size >= limit) return
        const own = listRank(entryState(entry)) === rank
        if (own && !found.has(entry.unit.id)) {
          const record = reader.get<Brief>(objectKey(entry.unit.id, keys.record), recordTrim)
          if (record) add(record, isActive(entry))
        }
        if (entry.state === 'ended' || entry.unit.kind === 'build') continue
        // The summary counts the unit itself. The table shows a manager that waits for its children as running, so it
        // does not take the unit away from the running units of its summary.
        const below = (entry.summary?.states ?? []).reduce((sum, [state, count]) => sum + (listRank(state) === rank ? count : 0), 0) - (own && rank > 0 ? 1 : 0)
        if (!entry.summary || below > 0) visit(entry.unit.id)
      }
    }
    visit(rootId)
  }
  return [...found.values()].sort((a, b) => listRank(a.state) - listRank(b.state) || treeOrder(a.id, b.id)).slice(0, limit)
}

// The list of the runs

export type RunEntry = { id: string; ask: string; repo: string; state: 'running' | 'paused' | 'ready' | 'failed' | 'stopped' | 'unknown'; started: string }

/** The start of a run from its ID, swarm-YYYYMMDD-HHMMSS in UTC, as the host makes it. */
export function startOf(id: string): Date | undefined {
  const match = /^swarm-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(id)
  return match ? new Date(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z`) : undefined
}

/** The state of a run from its ledger and its report, or undefined when only a live host can tell it. */
function recordedState(reader: RunReader, dir: string): RunEntry['state'] | undefined {
  const end = reader.get<UnitReport>(objectKey(runObject, runKeys.end))
  const report = existsSync(join(dir, 'report.md')) ? /^- Result: (\w+)\./m.exec(readFileSync(join(dir, 'report.md'), 'utf8'))?.[1] : undefined
  if (end && end.status !== 'done') return 'failed'
  if ((end && reader.get('step:pr') !== undefined) || report === 'READY') return 'ready'
  if (report === 'FAILED') return 'failed'
  // Before D23, a run stopped at two times its budget.
  if (report === 'STOPPED') return 'stopped'
  return reader.get(objectKey(runObject, runKeys.paused)) !== undefined ? 'paused' : undefined
}

/** The swarm runs in `runsDir`. `live` gives the paths that a host has open. */
export function listRuns(runsDir: string, live: (paths: string[]) => Set<string> | undefined = liveHosts): RunEntry[] {
  const names = existsSync(runsDir) ? readdirSync(runsDir).filter((name) => name.startsWith('swarm-')) : []
  const runs: (RunEntry & { files: string[] })[] = []
  for (const id of names) {
    const dir = join(runsDir, id)
    let reader: RunReader | null
    try {
      reader = openRun(dir)
    } catch {
      continue
    }
    if (!reader) continue
    try {
      const input = reader.get<SwarmInput>('input')
      const state = recordedState(reader, dir)
      const started = startOf(id) ?? statSync(dir).birthtime
      const files = ['state.sqlite', 'agents.sqlite'].map((name) => join(dir, name)).filter((path) => existsSync(path))
      runs.push({ id, ask: firstLine(input?.ask ?? ''), repo: reader.get<string>('repo') ?? '', state: state ?? 'unknown', started: started.toISOString(), files: state ? [] : files })
    } finally {
      reader.close()
    }
  }
  const open = live(runs.flatMap((run) => run.files))
  return runs
    .map(({ files, ...run }) => (run.state !== 'unknown' || !open ? run : { ...run, state: files.some((path) => open.has(realpathSync(path))) ? ('running' as const) : ('stopped' as const) }))
    .sort((a, b) => b.started.localeCompare(a.started) || b.id.localeCompare(a.id))
}

/** The paths of `paths` that another process has open, by lsof, as real paths. Undefined when lsof does not run. */
export function liveHosts(paths: string[]): Set<string> | undefined {
  if (paths.length === 0) return new Set()
  const result = spawnSync('lsof', ['-F', 'pn', '--', ...paths], { encoding: 'utf8' })
  // lsof exits with 1 when a path is not open.
  if (result.error || (result.status !== 0 && result.status !== 1)) return undefined
  const open = new Set<string>()
  let pid = 0
  for (const line of result.stdout.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    else if (line.startsWith('n') && pid !== process.pid) open.add(line.slice(1))
  }
  return open
}

// The events of an agent

/** One line of agents/<unit>.events.jsonl. */
export type LoggedEvent = { created_at?: number; request_id?: string; event: unknown }

type Payload = Record<string, unknown>

/** The tool of a call and the first line of its main argument. */
function callText(tool: string, args: Payload): string {
  const text = (value: unknown) => (typeof value === 'string' ? firstLine(value) : '')
  const detail: Record<string, () => string> = {
    bash: () => text(args.script),
    Bash: () => text(args.command),
    file: () => `${text(args.op)} ${text(args.path)}`,
    report: () => `${text(args.status)}: ${text(args.summary)}`,
    start: () => (Array.isArray(args.units) ? `${args.units.length} units` : ''),
  }
  const main = detail[tool]?.() ?? text(args.file_path ?? args.path ?? args.command ?? args.unit ?? args.role ?? '')
  return cut(`${tool} ${main}`.trim(), 200)
}

/**
 * The readable lines of one event: the start and the end of a turn, assistant text (at most three lines), tool calls,
 * the results of run_oracle and run_program, and refused calls. Other events give no line. The calls of exec give no
 * line, because each call in its cell gives one.
 */
export function eventLines(logged: LoggedEvent): string[] {
  const at = typeof logged.created_at === 'number' ? `${clock(logged.created_at)} ` : ''
  const event = (logged.event ?? {}) as { type?: string; status?: string; error?: unknown; event?: { type?: string; payload?: Payload } }
  if (event.type === 'result') return [`${at}turn ${logged.request_id ?? ''} ${event.status ?? 'ended'}${event.error ? `: ${firstLine(String(event.error))}` : ''}`]
  const type = event.event?.type
  const payload = event.event?.payload ?? {}
  const tool = String(payload.tool ?? '')
  if (type === 'run.started') return [`${at}turn ${String(payload.turn_id ?? '')} started on ${String(payload.model ?? '')}`]
  if (type === 'assistant.message') {
    const lines = String(payload.text ?? '').trim().split('\n').filter((line) => line.trim())
    const shownLines = lines.slice(0, 3).map(clean)
    return [`${at}says: ${shownLines[0] ?? ''}`, ...shownLines.slice(1).map((line) => `    ${line}`), ...(lines.length > 3 ? ['    ...'] : [])]
  }
  if (type === 'tool.call') return tool === 'exec' ? [] : [`${at}${callText(tool, (payload.arguments ?? {}) as Payload)}`]
  if (type !== 'tool.result' || tool === 'exec') return []
  if (payload.status === 'failed') {
    const result = payload.result as { text?: unknown } | undefined
    return [`${at}refused ${tool}: ${firstLine(typeof result?.text === 'string' ? result.text : '')}`]
  }
  const structured = payload.structured_result
  if (tool === 'run_oracle' && Array.isArray(structured))
    return [`${at}oracle: ${structured.map((result: { name?: string; status?: string }) => `${String(result.name)} ${String(result.status)}`).join(', ')}`]
  if (tool === 'run_program' && structured && typeof structured === 'object') {
    const run = structured as { run?: number; shards?: number; passed?: number }
    return [`${at}script run ${String(run.run)}: ${String(run.passed)} of ${String(run.shards)} shards passed`]
  }
  return []
}

/** The record of one unit: its task, scope, oracle, model, state, turns and reports. */
export function unitLines(record: UnitRecord, active: boolean): string[] {
  const { unit } = record
  const indent = (text: string) => text.trim().split('\n').map((line) => `  ${clean(line)}`)
  return [
    `${unit.id}  ${unit.kind} on ${unit.model}, ${shown(record, active)}, ${record.turns.length} ${record.turns.length === 1 ? 'turn' : 'turns'}`,
    'Task:',
    ...indent(unit.task),
    `Scope: ${unit.scope.map((path) => path || 'all').join(', ')}`,
    `Oracle: ${unit.oracle.commands.join(', ') || 'none'}${unit.oracle.files.length > 0 ? ` on ${unit.oracle.files.join(', ')}` : ''} (base ${unit.oracle.base})`,
    ...(record.reports.length > 0 ? ['Reports:', ...record.reports.flatMap((report, index) => reportLines(report, index))] : ['Reports: none']),
    'Events:',
  ]
}

const reportLines = (report: UnitReport, index: number) => {
  const lines = report.summary.trim().split('\n').filter((line) => line.trim())
  return [`  ${index + 1}. ${report.status}: ${clean(lines[0] ?? '')}`, ...lines.slice(1, 3).map((line) => `     ${clean(line)}`), ...(lines.length > 3 ? ['     ...'] : [])]
}

// The terminal

/** Where the watch writes. `rows` and `columns` are absent when it is not a terminal. */
export type Screen = { write(text: string): unknown; isTTY?: boolean; rows?: number; columns?: number }

type WatchOptions = { once: boolean; sleep?(ms: number): Promise<void>; limits?: Partial<Limits> }

const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
const ended = (state: RunState) => state === 'ready' || state === 'failed'
/** The size of a frame on a screen that is not a terminal. */
const fileSize = { rows: 200, columns: 200 }

function withRun<T>(dir: string, id: string, read: (reader: RunReader) => T): T {
  const reader = openRun(dir)
  if (!reader) throw new StopError(`run ${id} has no ledger in ${dir}`)
  try {
    return read(reader)
  } finally {
    reader.close()
  }
}

/**
 * Draws the view of the run at most one time in each second, until the run is ready or failed. Each frame clears the
 * screen and writes from the top, with no alternate screen, so that the last frame stays in the scrollback.
 */
export async function watchRun(dir: string, id: string, screen: Screen, options: WatchOptions): Promise<RunState> {
  const sleep = options.sleep ?? pause
  let last = ''
  let failures = 0
  for (;;) {
    // A terminal can give a size of 0, for example a pty that nobody sized.
    const size = screen.isTTY ? { rows: screen.rows || 24, columns: screen.columns || 80 } : fileSize
    let view: RunView
    try {
      view = withRun(dir, id, (reader) => readRun(reader, dir, id, { entries: 2_000, details: size.rows, ...options.limits }))
      failures = 0
    } catch (error) {
      // A host can hold a write lock for longer than the timeout. The next frame tries again.
      if (error instanceof StopError || options.once || ++failures >= 10) throw error
      await sleep(1_000)
      continue
    }
    const text = renderFrame(view, size).join('\n')
    if (options.once || !screen.isTTY) {
      screen.write(`${text}\n`)
      return view.state
    }
    if (text !== last) screen.write(`\u001b[H\u001b[2J${text}`)
    last = text
    if (ended(view.state)) {
      screen.write('\n')
      return view.state
    }
    await sleep(1_000)
  }
}

/** The new text of a file from `offset`, at most `max` bytes from its end. */
function readFrom(path: string, offset: number, max: number): { text: string; offset: number; skipped: boolean } {
  if (!existsSync(path)) return { text: '', offset, skipped: false }
  const fd = openSync(path, 'r')
  try {
    const size = fstatSync(fd).size
    const start = Math.max(offset, size - max)
    const buffer = Buffer.alloc(Math.max(size - start, 0))
    readSync(fd, buffer, 0, buffer.length, start)
    return { text: buffer.toString('utf8'), offset: start + buffer.length, skipped: start > offset }
  } finally {
    closeSync(fd)
  }
}

/** Prints the record of one unit, then the lines of its agent events as they come, until the unit or the run ends. */
export async function watchUnit(dir: string, id: string, unit: string, screen: Screen, options: WatchOptions): Promise<RunState | 'ended'> {
  const sleep = options.sleep ?? pause
  const columns = screen.isTTY ? screen.columns || 80 : fileSize.columns
  const print = (lines: string[]) => {
    if (lines.length > 0) screen.write(lines.map((line) => `${cut(clean(line), columns)}\n`).join(''))
  }
  const read = () =>
    withRun(dir, id, (reader) => {
      const record = reader.get<UnitRecord>(objectKey(unit, keys.record))
      if (!record) throw new StopError(`run ${id} has no unit ${unit}`)
      const entry = record.parent === null ? undefined : reader.get<ChildEntry>(objectKey(record.parent, keys.child(unit)), entryTrim)
      return { record, active: entry ? isActive(entry) : false, run: runStatus(reader) }
    })
  let now = read()
  print(unitLines(now.record, now.active))
  const path = join(dir, 'agents', `${unit}.events.jsonl`)
  let offset = 0
  let rest = ''
  let reports = now.record.reports.length
  for (let first = true; ; first = false) {
    // The first read shows at most the last 8 MB of the events.
    const next = readFrom(path, offset, first ? 8 * 1024 * 1024 : Infinity)
    offset = next.offset
    const lines = (rest + next.text).split('\n')
    rest = lines.pop() ?? ''
    if (next.skipped) {
      lines.shift()
      print(['... the earlier events are not shown'])
    }
    for (const line of lines) {
      if (!line.trim()) continue
      try {
        print(eventLines(JSON.parse(line) as LoggedEvent))
      } catch {
        continue
      }
    }
    if (!first) {
      now = read()
      print(now.record.reports.slice(reports).flatMap((report, index) => reportLines(report, reports + index).map((line) => `report${line}`)))
      reports = now.record.reports.length
    }
    const { record, run } = now
    if (record.state === 'ended') {
      print([`${unit} ended: ${record.ended ?? 'ended'}`])
      return 'ended'
    }
    if (ended(run.state)) {
      print([`the run is ${run.state}${run.note ? `: ${run.note}` : ''}`])
      return run.state
    }
    if (options.once) return run.state
    await sleep(1_000)
  }
}

/** Waits for the first swarm run of `repo` that starts after `since`: a directory that was not in `known`, or with a later ID. */
export async function newRun(runsDir: string, repo: string, since: Date, known: Set<string>, sleep = pause): Promise<string> {
  const after = Math.floor(since.getTime() / 1_000) * 1_000
  const real = (path: string) => (existsSync(path) ? realpathSync(path) : path)
  const others = new Set<string>()
  for (;;) {
    const names = existsSync(runsDir) ? readdirSync(runsDir).filter((name) => name.startsWith('swarm-')).sort() : []
    for (const name of names) {
      if (others.has(name) || (known.has(name) && (startOf(name)?.getTime() ?? 0) < after)) continue
      let reader: RunReader | null = null
      try {
        reader = openRun(join(runsDir, name))
        const of = reader?.get<string>('repo')
        // The host puts the repo just after it makes the ledger.
        if (of === undefined) continue
        if (of === repo || real(of) === real(repo)) return name
        others.add(name)
      } catch {
        continue
      } finally {
        reader?.close()
      }
    }
    await sleep(500)
  }
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      help: { short: 'h', type: 'boolean' },
      json: { type: 'boolean' },
      list: { type: 'boolean' },
      new: { type: 'boolean' },
      once: { type: 'boolean' },
      repo: { type: 'string' },
      run: { type: 'string' },
      runs: { type: 'boolean' },
      'runs-dir': { type: 'string' },
      unit: { type: 'string' },
    },
  })
  if (values.help) {
    console.log(usage)
    return 0
  }
  const since = new Date()
  if (values.json && (values.list || values.runs || values.unit !== undefined)) throw new StopError('use --json with --run or --new alone')
  const runsDir = resolve(values['runs-dir'] ?? fileURLToPath(new URL('../../runs/', import.meta.url)))
  if (values.runs) {
    console.log(JSON.stringify(listRuns(runsDir)))
    return 0
  }
  // It takes the token at the start, before it waits for a run.
  const resume = terminalResume(process.stdout)
  const known = new Set(existsSync(runsDir) ? readdirSync(runsDir) : [])
  if (values.run === undefined && !values.new) throw new StopError('give --run <id>, --new or --runs')
  const repo = resolve(values.repo ?? process.cwd())
  if (values.run === undefined && process.stdout.isTTY && !values.json) console.log(`Waiting for a new swarm run of ${repo} in ${runsDir}`)
  const id = values.run ?? (await newRun(runsDir, repo, since, known))
  const dir = join(runsDir, id)
  if (!existsSync(join(dir, 'state.sqlite')) && !existsSync(join(dir, 'state.json'))) throw new StopError(`no run ${id} in ${runsDir}`)
  if (values.json) {
    console.log(JSON.stringify(withRun(dir, id, (reader) => runSnapshot(reader, id))))
    return 0
  }
  if (values.list) {
    console.log(JSON.stringify(withRun(dir, id, (reader) => listUnits(reader))))
    return 0
  }
  const once = values.once === true || process.stdout.isTTY !== true
  if (!once) resume.report(hostCommand(['--run', id, ...(values.unit ? ['--unit', values.unit] : []), ...(values['runs-dir'] ? ['--runs-dir', runsDir] : [])]), process.cwd())
  const end = values.unit ? await watchUnit(dir, id, values.unit, process.stdout, { once }) : await watchRun(dir, id, process.stdout, { once })
  if (!once && (end === 'ended' || ended(end))) resume.clear()
  return 0
}

if (fileURLToPath(import.meta.url) === process.argv[1])
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      if (error instanceof StopError) console.error(`stop: ${error.message}`)
      else console.error(error)
      process.exit(2)
    },
  )
