import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { MemoryFileSystem } from 'nanocode-ts/bash'
import type { Ledger } from '../src/core/ledger.ts'
import type { UnitKind } from '../src/core/units.ts'
import { defaultAllowedModels } from '../src/core/workflows/code-review-loop.ts'
import { defaultSwarmModels, swarm, type SwarmDeps, type SwarmInput } from '../src/core/workflows/swarm.ts'
import type { ChildEntry, UnitRecord, UnitReport, UnitSummary, UserQuestion } from '../src/core/workflows/swarm/types.ts'
import { sqliteLedger, swarmLedger } from '../src/node/ledger.ts'
import { dirFiles, sqliteStore } from '../src/node/platform.ts'
import { eventLines, listRuns, listUnits, liveHosts, openRun, readRun, renderFrame, treeOrder, watchRun, watchUnit, type LoggedEvent, type RunReader } from '../src/node/swarm-watch.ts'
import { localHost } from '../src/node/unit-objects.ts'
import { credentials, memoryChannel, module } from './support/fixture.ts'
import { memoryData } from './support/research.ts'
import { passingPool, scriptedTurns, treeScript } from './support/swarm-script.ts'
import { tempDir } from './support/temp.ts'

const cli = new URL('../src/node/swarm-watch.ts', import.meta.url).pathname
const watchCli = (args: string[]) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args], { encoding: 'utf8' })

/** One unit of a fixture tree. A manager is waiting while one of its children can still report. */
type Spec = { id: string; kind?: UnitKind; state?: 'running' | 'idle' | 'ended'; status?: UnitReport['status']; ended?: 'cancelled' | 'replaced'; turns?: number }

const at = Date.UTC(2026, 11, 7, 12, 0, 0)
const parentOf = (id: string) => id.slice(0, id.lastIndexOf('.'))

/** Puts the records, the tables of the children and their summaries of a tree, as the unit objects keep them. */
function putTree(ledger: Ledger, specs: Spec[]): void {
  const byId = new Map(specs.map((spec) => [spec.id, spec]))
  const tables = new Map<string, Spec[]>()
  for (const spec of specs) if (spec.id.includes('.')) tables.set(parentOf(spec.id), [...(tables.get(parentOf(spec.id)) ?? []), spec])
  const childrenOf = (id: string) => tables.get(id) ?? []
  const actives = new Map<string, boolean>()
  const active = (spec: Spec): boolean => {
    if (!actives.has(spec.id)) actives.set(spec.id, spec.state !== 'ended' && (spec.state === 'running' || childrenOf(spec.id).some(active)))
    return actives.get(spec.id)!
  }
  const shown = (spec: Spec) =>
    spec.state === 'ended' ? spec.ended! : spec.state === 'running' ? 'running' : childrenOf(spec.id).some(active) ? 'waiting' : (spec.status ?? 'waiting')
  const summaries = new Map<string, UnitSummary>()
  const summary = (spec: Spec): UnitSummary => {
    const known = summaries.get(spec.id)
    if (known) return known
    const states = new Map<string, number>([[shown(spec), 1]])
    let units = 1
    for (const child of childrenOf(spec.id)) {
      const below = summary(child)
      units += below.units
      for (const [state, count] of child.state === 'ended' ? ([[child.ended!, below.units]] as [string, number][]) : below.states) states.set(state, (states.get(state) ?? 0) + count)
    }
    summaries.set(spec.id, { units, states: [...states], usd: 0, questions: 0 })
    return summaries.get(spec.id)!
  }
  for (const spec of specs) {
    const depth = spec.id.split('.').length - 1
    const parent = depth === 0 ? null : parentOf(spec.id)
    const kind = spec.kind ?? 'build'
    const unit = { id: spec.id, kind, task: `Task of ${spec.id}.\nMore text.`, scope: [`src/${spec.id}`], oracle: { commands: ['tests'], files: [], base: 'fails' as const }, model: 'claude-opus-5-5' }
    const reports: UnitReport[] = spec.status ? [{ status: spec.status, summary: `${spec.id} is ${spec.status}.\nDetails.`, questions: [] }] : []
    const record: UnitRecord = {
      unit,
      parent,
      depth,
      state: spec.state ?? 'idle',
      ...(spec.ended ? { ended: spec.ended } : {}),
      turns: Array.from({ length: spec.turns ?? 1 }, (_, index) => ({ request: index === 0 ? 'task' : `turn-${index + 1}`, prompt: 'p', at, done: true })),
      reports,
      inbox: [],
      received: 1,
      asked: [],
      manager: null,
      frozen: null,
      refused: 0,
      starts: 0,
    }
    ledger.put(`object:${spec.id}:record`, record)
    const children = childrenOf(spec.id).map((child) => child.id)
    if (children.length > 0) ledger.put(`object:${spec.id}:children`, children)
    if (parent === null || !byId.has(parent)) continue
    const entry: ChildEntry = {
      unit,
      depth,
      state: spec.state === 'ended' ? 'ended' : active(spec) ? 'running' : 'idle',
      ...(spec.ended ? { ended: spec.ended } : {}),
      reports: reports.length,
      last: reports.at(-1) ?? null,
      pending: [],
      union: null,
      siblings: {},
      active: active(spec),
      sent: 1,
      seen: 1,
      summary: summary(spec),
    }
    ledger.put(`object:${parent}:child:${spec.id}`, entry)
  }
}

const tree: Spec[] = [
  { id: 'r', kind: 'plan', turns: 2 },
  { id: 'r.1', state: 'running', turns: 1 },
  { id: 'r.2', status: 'done' },
  { id: 'r.3', kind: 'plan' },
  { id: 'r.3.1', status: 'failed', turns: 2 },
  { id: 'r.3.2', status: 'done' },
  { id: 'r.3.3', status: 'done' },
  { id: 'r.4', state: 'ended', ended: 'cancelled', status: 'failed' },
  { id: 'r.5', kind: 'plan', status: 'done' },
  { id: 'r.5.1', status: 'done' },
  { id: 'r.5.2', status: 'done' },
]

const input = (runId: string, ask = 'Add sub and mul.\nThe second line.') => ({ runId, ask, source: '/repo on main', base: 'b', baseRef: 'main' })

const question = (id: string, text: string, answer: string | null = null): UserQuestion => ({
  question: { question: text, why: 'w', options: ['a', 'b'], recommendation: 'a', level: 'user' },
  askers: [{ unit: 'r.3', report: 0, id: 'q1', delivered: false }],
  batch: 'swarm-1',
  id,
  answer,
})

const bashCall = (script: string, ms = at): LoggedEvent => ({ created_at: ms, request_id: 'task', event: { source: 'agent', event: { type: 'tool.call', payload: { tool: 'bash', arguments: { script } } } } })

/** A run directory with a ledger that `fill` writes. The ledger is closed after, unless `open`. */
function makeRun(runsDir: string, id: string, fill: (ledger: Ledger) => void, options: { open?: boolean } = {}) {
  const dir = join(runsDir, id)
  const ledger = sqliteLedger(join(dir, 'state.sqlite'), { view: join(dir, 'state.json') })
  fill(ledger)
  if (!options.open) ledger.close()
  return { dir, ledger }
}

function fixture(runsDir: string, id = 'swarm-1', options: { open?: boolean } = {}) {
  const run = makeRun(
    runsDir,
    id,
    (ledger) => {
      ledger.put('repo', '/repo')
      ledger.put('input', input(id))
      putTree(ledger, tree)
      ledger.put('object:run:summary', 'summary: 11 units: 1 running, 1 failed; spend $0.1000')
      ledger.put('object:run:user-questions', [question('Q1', 'Which name?\nMore.'), question('Q0', 'Old?', 'a')])
      ledger.put('object:run:paused', 'waiting for your answers at /runs/swarm-1/questions-swarm-1.md')
    },
    options,
  )
  mkdirSync(join(run.dir, 'agents'), { recursive: true })
  appendFileSync(join(run.dir, 'agents', 'r.1.events.jsonl'), [bashCall('ls'), bashCall('npm test\nnext line', at + 1000)].map((event) => `${JSON.stringify(event)}\n`).join(''))
  return run
}

/** The lines with each run of spaces as one space. */
const squeeze = (lines: string[]) => lines.map((line) => line.replace(/ +/g, ' '))
const time = (ms: number) => new Date(ms).toTimeString().slice(0, 8)

function view(dir: string, id: string, limits = { entries: 2_000, details: 100 }) {
  const reader = openRun(dir)!
  try {
    return readRun(reader, dir, id, limits)
  } finally {
    reader.close()
  }
}

test('the frame shows the run, its open questions, and the units that need attention first', (t) => {
  const { dir } = fixture(tempDir(t, 'factory-watch-'))
  const lines = renderFrame(view(dir, 'swarm-1'), { rows: 40, columns: 200 })
  assert.deepEqual(squeeze(lines), [
    'swarm-1 WAITING FOR ANSWERS: waiting for your answers at /runs/swarm-1/questions-swarm-1.md',
    'Ask: Add sub and mul.',
    'Source: /repo on main',
    'Summary: 11 units: 2 waiting, 1 running, 1 failed, 6 done, 1 cancelled; spend $0.1000',
    'Open user questions: 1',
    ' Q1: Which name?',
    '',
    'r plan opus-5-5 waiting 2 turns',
    ` r.1 build opus-5-5 running 1 turn ${time(at + 1000)} bash npm test`,
    ' r.3 plan opus-5-5 waiting 1 turn',
    ' r.3.1 build opus-5-5 failed 2 turns failed: r.3.1 is failed.',
    ' r.3.2 build opus-5-5 done 1 turn done: r.3.2 is done.',
    ' r.3.3 build opus-5-5 done 1 turn done: r.3.3 is done.',
    ' r.2 build opus-5-5 done 1 turn done: r.2 is done.',
    ' r.4 build opus-5-5 cancelled 1 turn failed: r.4 is failed.',
    ' r.5 plan opus-5-5 done 1 turn [3 units: 3 done] done: r.5 is done.',
  ])
})

test('at a small row count, each manager shows one line for its units that need no attention, and then the frame cuts the tree', (t) => {
  const { dir } = fixture(tempDir(t, 'factory-watch-'))
  const run = view(dir, 'swarm-1')
  const lines = renderFrame(run, { rows: 13, columns: 60 })
  assert.deepEqual(squeeze(lines.slice(7)), [
    'r plan opus-5-5 waiting 2 turns',
    ` r.1 build opus-5-5 running 1 turn ${time(at + 1000)}…`,
    ' r.3 plan opus-5-5 waiting 1 turn',
    ' r.3.1 build opus-5-5 failed 2 turns failed: …',
    ' + 2 units: 2 done',
    ' + 5 units: 4 done, 1 cancelled',
  ])
  assert.ok(lines.every((line) => [...line].length <= 60))
  const cut = renderFrame(run, { rows: 10, columns: 200 })
  assert.equal(cut.length, 10)
  assert.equal(cut.at(-1), '... 4 more lines')
})

test('the view reads at most its limits of child entries and records in a run of 20,000 units', (t) => {
  const dir = join(tempDir(t, 'factory-watch-'), 'swarm-big')
  mkdirSync(dir)
  // The tables of sqliteLedger, with one transaction for all puts.
  const db = new DatabaseSync(join(dir, 'state.sqlite'))
  db.exec('CREATE TABLE puts (key TEXT NOT NULL, value TEXT)')
  db.exec('CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  const insert = db.prepare('INSERT INTO state (key, value) VALUES (?, ?)')
  db.exec('BEGIN')
  const specs: Spec[] = [{ id: 'r', kind: 'plan' }]
  for (let plan = 1; plan <= 100; plan++) {
    specs.push({ id: `r.${plan}`, kind: 'plan' })
    for (let build = 1; build <= 199; build++) specs.push({ id: `r.${plan}.${build}`, status: 'done', ...(plan === 70 && build === 150 ? { state: 'running' as const } : {}), ...(plan === 30 && build === 9 ? { status: 'failed' as const } : {}) })
  }
  putTree({ get: () => undefined, put: (key, value) => insert.run(key, JSON.stringify(value)) }, specs)
  db.exec('COMMIT')
  db.close()
  const reader = openRun(dir)!
  let reads = 0
  const counted: RunReader = { get: (key, trim) => (reads++, reader.get(key, trim)), close: () => reader.close() }
  const run = readRun(counted, dir, 'swarm-big', { entries: 2_000, details: 30 })
  assert.ok(reads < 2_000 + 30 + 20, `${reads} reads`)
  const lines = squeeze(renderFrame(run, { rows: 30, columns: 200 }))
  assert.deepEqual(lines.slice(3), [
    'r plan opus-5-5 waiting 1 turn',
    ' r.70 plan opus-5-5 waiting 1 turn',
    ' r.70.150 build opus-5-5 running 1 turn',
    ' + 198 units: 198 done',
    ' r.30 plan opus-5-5 waiting 1 turn',
    ' r.30.9 build opus-5-5 failed 1 turn failed: r.30.9 is failed.',
    ' + 198 units: 198 done',
    ' + 19600 units: 98 waiting, 19502 done',
  ])
  reads = 0
  const units = listUnits(counted)
  assert.equal(units.length, 2_000)
  assert.equal(units.filter((unit) => unit.state === 'waiting').length, 101)
  assert.deepEqual(units.slice(0, 5).map((unit) => `${unit.id} ${unit.state}`), ['r.70.150 running', 'r.30.9 failed', 'r waiting', 'r.1 waiting', 'r.2 waiting'])
  assert.ok(reads < 6_000, `${reads} reads`)
  counted.close()
})

test('--list prints the units by state, then in the order of the tree', (t) => {
  const runsDir = tempDir(t, 'factory-watch-')
  fixture(runsDir)
  const result = watchCli(['--run', 'swarm-1', '--runs-dir', runsDir, '--list'])
  assert.equal(result.status, 0, result.stderr)
  const units = JSON.parse(result.stdout) as { id: string; state: string }[]
  assert.deepEqual(
    units.map((unit) => `${unit.id} ${unit.state}`),
    ['r.1 running', 'r.3.1 failed', 'r waiting', 'r.3 waiting', 'r.2 done', 'r.3.2 done', 'r.3.3 done', 'r.5 done', 'r.5.1 done', 'r.5.2 done', 'r.4 cancelled'],
  )
  assert.deepEqual(units[1], { id: 'r.3.1', kind: 'build', state: 'failed', model: 'claude-opus-5-5', task: 'Task of r.3.1.', turns: 2, last: 'failed: r.3.1 is failed.' })
  assert.deepEqual(units[2], { id: 'r', kind: 'plan', state: 'waiting', model: 'claude-opus-5-5', task: 'Task of r.', turns: 2, last: null })
  const reader = openRun(join(runsDir, 'swarm-1'))!
  assert.deepEqual(listUnits(reader, 3).map((unit) => unit.id), ['r.1', 'r.3.1', 'r'])
  reader.close()
  assert.deepEqual(['r.10', 'r.2.1', 'r', 'r.2', 'r.1.5'].sort(treeOrder), ['r', 'r.1.5', 'r.2', 'r.2.1', 'r.10'])
})

test('--runs prints the runs with their state, the newest first', (t) => {
  const runsDir = tempDir(t, 'factory-watch-')
  const end = (status: UnitReport['status']) => ({ status, summary: `the root is ${status}`, questions: [] })
  makeRun(runsDir, 'swarm-20261201-100000', (ledger) => {
    ledger.put('repo', '/repo')
    ledger.put('input', input('swarm-20261201-100000', 'Ready run.'))
    ledger.put('object:run:end', end('done'))
    ledger.put('step:pr', { result: { number: 1, url: 'https://github.com/o/r/pull/1' } })
  })
  makeRun(runsDir, 'swarm-20261202-100000', (ledger) => {
    ledger.put('repo', '/repo')
    ledger.put('input', input('swarm-20261202-100000', 'Failed run.'))
    ledger.put('object:run:end', end('blocked'))
  })
  makeRun(runsDir, 'swarm-20261203-100000', (ledger) => {
    ledger.put('repo', '/other')
    ledger.put('input', input('swarm-20261203-100000', 'Paused run.'))
    ledger.put('object:run:paused', 'waiting for your answers')
  })
  const live = makeRun(runsDir, 'swarm-20261204-100000', (ledger) => ledger.put('repo', '/repo'))
  makeRun(runsDir, 'swarm-20261205-100000', (ledger) => ledger.put('repo', '/repo'))
  mkdirSync(join(runsDir, 'dev-20261206-100000'))
  const runs = listRuns(runsDir, () => new Set([realpathSync(join(live.dir, 'state.sqlite'))]))
  assert.deepEqual(runs, [
    { id: 'swarm-20261205-100000', ask: '', repo: '/repo', state: 'stopped', started: '2026-12-05T10:00:00.000Z' },
    { id: 'swarm-20261204-100000', ask: '', repo: '/repo', state: 'running', started: '2026-12-04T10:00:00.000Z' },
    { id: 'swarm-20261203-100000', ask: 'Paused run.', repo: '/other', state: 'paused', started: '2026-12-03T10:00:00.000Z' },
    { id: 'swarm-20261202-100000', ask: 'Failed run.', repo: '/repo', state: 'failed', started: '2026-12-02T10:00:00.000Z' },
    { id: 'swarm-20261201-100000', ask: 'Ready run.', repo: '/repo', state: 'ready', started: '2026-12-01T10:00:00.000Z' },
  ])
  assert.equal(listRuns(runsDir, () => undefined)[0]!.state, 'unknown')
})

test('liveHosts gives the files that another process has open', { skip: spawnSync('lsof', ['-v']).error ? 'no lsof' : false }, async (t) => {
  const dir = tempDir(t, 'factory-watch-')
  const path = join(dir, 'state.sqlite')
  new DatabaseSync(path).close()
  assert.deepEqual(liveHosts([path]), new Set())
  const host = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', `const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync(${JSON.stringify(path)}); console.log('open'); setTimeout(() => {}, 60000)`])
  t.after(() => host.kill())
  await new Promise((resolve) => host.stdout.once('data', resolve))
  assert.deepEqual(liveHosts([path]), new Set([realpathSync(path)]))
})

test('the event lines show turns, assistant text, tool calls, oracle results and refused calls', () => {
  const lines = (event: unknown, created = at) => eventLines({ created_at: created, request_id: 'task', event })
  const agent = (type: string, payload: Record<string, unknown>) => ({ source: 'agent', event: { type, payload } })
  const prefix = `${time(at)} `
  assert.deepEqual(lines(agent('run.started', { turn_id: 'task', model: 'claude-opus-5-5' })), [`${prefix}turn task started on claude-opus-5-5`])
  assert.deepEqual(lines(agent('assistant.message', { text: 'One.\n\nTwo.\nThree.\nFour.\u001b]7577;x' })), [`${prefix}says: One.`, '    Two.', '    Three.', '    ...'])
  assert.deepEqual(lines(agent('tool.call', { tool: 'exec', arguments: { code: 'await bash`ls`' } })), [])
  assert.deepEqual(lines(agent('tool.call', { tool: 'bash', arguments: { script: 'npm test\u001b[2J\nmore' } })), [`${prefix}bash npm test [2J`])
  assert.deepEqual(lines(agent('tool.call', { tool: 'file', arguments: { op: 'write', path: '/repo/a.ts' } })), [`${prefix}file write /repo/a.ts`])
  assert.deepEqual(lines(agent('tool.call', { tool: 'Edit', arguments: { file_path: '/repo/b.ts' } })), [`${prefix}Edit /repo/b.ts`])
  assert.deepEqual(lines(agent('tool.call', { tool: 'report', arguments: { status: 'done', summary: 'Wrote it.\nMore.' } })), [`${prefix}report done: Wrote it.`])
  assert.deepEqual(lines(agent('tool.call', { tool: 'run_oracle', arguments: {} })), [`${prefix}run_oracle`])
  assert.deepEqual(lines(agent('tool.result', { tool: 'run_oracle', status: 'completed', structured_result: [{ name: 'tests', status: 'fail' }, { name: 'check:lint', status: 'pass' }] })), [
    `${prefix}oracle: tests fail, check:lint pass`,
  ])
  assert.deepEqual(lines(agent('tool.result', { tool: 'run_program', status: 'completed', structured_result: { run: 2, shards: 10, passed: 9 } })), [`${prefix}script run 2: 9 of 10 shards passed`])
  assert.deepEqual(lines(agent('tool.result', { tool: 'report', status: 'failed', result: { text: 'your union is not ready:\nr.1 failed' } })), [`${prefix}refused report: your union is not ready:`])
  assert.deepEqual(lines(agent('tool.result', { tool: 'bash', status: 'completed', structured_result: {} })), [])
  assert.deepEqual(lines(agent('reasoning.summary.delta', { text: 'x' })), [])
  assert.deepEqual(lines({ type: 'result', status: 'completed', ok: {} }), [`${prefix}turn task completed`])
  assert.deepEqual(lines({ type: 'result', status: 'failed', error: 'Messages transport: login expired\nmore' }), [`${prefix}turn task failed: Messages transport: login expired`])
})

test('the unit view prints the record, then the events as they come, until the unit ends', async (t) => {
  const { dir, ledger } = fixture(tempDir(t, 'factory-watch-'), 'swarm-1', { open: true })
  t.after(() => ledger.close())
  const writes: string[] = []
  let sleeps = 0
  const end = await watchUnit(dir, 'swarm-1', 'r.1', { write: (text) => writes.push(text), isTTY: true, columns: 80 }, {
    once: false,
    sleep: async () => {
      sleeps += 1
      if (sleeps === 1) appendFileSync(join(dir, 'agents', 'r.1.events.jsonl'), `${JSON.stringify(bashCall('git diff', at + 2000))}\n{"partial":`)
      if (sleeps === 2) {
        const record = ledger.get<UnitRecord>('object:r.1:record')!
        ledger.put('object:r.1:record', { ...record, state: 'ended', ended: 'replaced', reports: [{ status: 'failed', summary: 'No gain.', questions: [] }] })
      }
    },
  })
  assert.equal(end, 'ended')
  assert.equal(sleeps, 2)
  assert.deepEqual(writes.join('').split('\n'), [
    'r.1  build on claude-opus-5-5, running, 1 turn',
    'Task:',
    '  Task of r.1.',
    '  More text.',
    'Scope: src/r.1',
    'Oracle: tests (base fails)',
    'Reports: none',
    'Events:',
    `${time(at)} bash ls`,
    `${time(at + 1000)} bash npm test`,
    `${time(at + 2000)} bash git diff`,
    'report  1. failed: No gain.',
    'r.1 ended: replaced',
    '',
  ])
})

test('the view redraws until the run is ready, also while the run waits for answers, and stops there', async (t) => {
  const { dir, ledger } = fixture(tempDir(t, 'factory-watch-'), 'swarm-1', { open: true })
  t.after(() => ledger.close())
  const writes: string[] = []
  let sleeps = 0
  const state = await watchRun(dir, 'swarm-1', { write: (text) => writes.push(text), isTTY: true, rows: 30, columns: 100 }, {
    once: false,
    sleep: async () => {
      sleeps += 1
      if (sleeps === 2) ledger.put('object:run:paused', undefined)
      if (sleeps === 3) {
        ledger.put('object:run:end', { status: 'done', summary: 'All done.', questions: [], title: 'T' })
        ledger.put('step:pr', { result: { number: 7, url: 'https://github.com/o/r/pull/7' } })
      }
    },
  })
  assert.equal(state, 'ready')
  assert.equal(sleeps, 3)
  // The frame of the second wake is the same as the first, so the watch does not draw it again.
  assert.equal(writes.length, 4)
  assert.ok(writes.slice(0, 3).every((text) => text.startsWith('\u001b[H\u001b[2Jswarm-1  ')))
  assert.match(writes[0]!, /WAITING FOR ANSWERS/)
  assert.match(writes[1]!, /^\u001b\[H\u001b\[2Jswarm-1  RUNNING\n/)
  assert.match(writes[2]!, /^\u001b\[H\u001b\[2Jswarm-1  READY: https:\/\/github.com\/o\/r\/pull\/7\n/)
  assert.equal(writes[3], '\n')
})

test('--new waits for the first run of the repository that starts after the watch', async (t) => {
  const runsDir = tempDir(t, 'factory-watch-')
  makeRun(runsDir, 'swarm-20200101-000000', (ledger) => ledger.put('repo', '/repo'))
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cli, '--new', '--repo', '/repo', '--runs-dir', runsDir, '--once'])
  let stdout = ''
  child.stdout.on('data', (data: Buffer) => (stdout += data.toString()))
  const exit = new Promise<number | null>((resolve) => child.on('exit', resolve))
  await new Promise((resolve) => setTimeout(resolve, 700))
  assert.equal(stdout, '')
  makeRun(runsDir, 'swarm-20991230-000000', (ledger) => ledger.put('repo', '/other'))
  const later = makeRun(runsDir, 'swarm-20991231-000000', (ledger) => {
    ledger.put('repo', '/repo')
    ledger.put('input', input('swarm-20991231-000000'))
  })
  assert.equal(await exit, 0)
  assert.match(stdout, /^swarm-20991231-000000  RUNNING\nAsk: Add sub and mul\.\n/)
  assert.match(stdout, /No units yet\./)
  assert.ok(later.dir)
})

/** The name, size and time of each file below `dir`. */
function files(dir: string): Map<string, string> {
  const found = new Map<string, string>()
  for (const name of readdirSync(dir, { recursive: true }) as string[]) {
    const stat = statSync(join(dir, name))
    if (stat.isFile()) found.set(name, `${stat.size} ${stat.mtimeMs}`)
  }
  return found
}

test('the watch writes nothing in the run directory, and with a live host it changes only the shared memory file of SQLite', async (t) => {
  const runsDir = tempDir(t, 'factory-watch-')
  const { dir } = fixture(runsDir)
  const commands = [['--run', 'swarm-1', '--once'], ['--run', 'swarm-1', '--list'], ['--run', 'swarm-1', '--unit', 'r.1', '--once'], ['--runs']]
  const before = files(dir)
  for (const args of commands) assert.equal(watchCli([...args, '--runs-dir', runsDir]).status, 0)
  assert.deepEqual(files(dir), before)
  const live = fixture(runsDir, 'swarm-2', { open: true })
  t.after(() => live.ledger.close())
  // The ledger writes its view at most one time in each second.
  await new Promise((resolve) => setTimeout(resolve, 1_100))
  const shared = files(live.dir)
  for (const args of commands) assert.equal(watchCli([...args.map((arg) => (arg === 'swarm-1' ? 'swarm-2' : arg)), '--runs-dir', runsDir]).status, 0)
  const after = files(live.dir)
  assert.deepEqual([...after.keys()].sort(), [...shared.keys()].sort())
  for (const [name, stat] of after) if (name !== 'state.sqlite-shm') assert.equal(stat, shared.get(name), name)
})

test('the view of a scripted swarm run shows the end of the run with its PR', async (t) => {
  const dir = join(tempDir(t, 'factory-watch-'), 'swarm-scripted')
  const ledger = swarmLedger(dir)
  const swarmInput: SwarmInput = {
    allowedModels: defaultAllowedModels,
    ask: 'Write one file for each build unit.',
    base: 'scripted-base',
    baseRef: 'main',
    config: { stack: 'TypeScript', checks: { smoke: 'true' } },
    models: defaultSwarmModels,
    runId: 'swarm-scripted',
    source: 'a scripted tree',
  }
  const deps: SwarmDeps = {
    module,
    ledger,
    files: dirFiles(dir),
    store: sqliteStore(join(dir, 'agents.sqlite'), join(dir, 'agents')),
    guides: { read: () => '', mounts: {} },
    credentials,
    dispatch: async () => {
      throw new Error('a scripted run sends no model request')
    },
    channel: memoryChannel().channel,
    base: MemoryFileSystem.create({ files: { '/README.md': '# Run\n', '/src/p1/index.ts': 'export {}\n', '/src/p2/index.ts': 'export {}\n' } }),
    blobs: memoryData(),
    jobs: passingPool,
    deliver: async () => ({ number: 3, url: 'https://github.com/o/r/pull/3' }),
    wakeMs: 0,
    turn: scriptedTurns(treeScript(2, 2)),
    log: () => {},
    objects: localHost({ ledger }),
  }
  const result = await swarm(swarmInput, deps)
  ledger.close()
  assert.equal(result.status, 'ready', result.report)
  const lines = squeeze(renderFrame(view(dir, 'swarm-scripted'), { rows: 40, columns: 200 }))
  assert.equal(lines[0], 'swarm-scripted READY: https://github.com/o/r/pull/3')
  assert.equal(lines[3], 'Summary: 7 units: 7 done; spend $0.0000')
  assert.equal(lines[4], '')
  assert.deepEqual(lines.slice(5), [
    'r plan opus-5-5 done 3 turns done: Each unit is done.',
    ' r.1 plan opus-5-5 done 3 turns [3 units: 3 done] done: Each unit is done.',
    ' r.2 plan opus-5-5 done 3 turns [3 units: 3 done] done: Each unit is done.',
  ])
})
