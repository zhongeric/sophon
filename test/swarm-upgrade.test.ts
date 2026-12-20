import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { MemoryFileSystem } from 'nanocode-ts/bash'
import type { JobPool } from '../src/core/overlay.ts'
import { swarm, type SwarmDeps } from '../src/core/workflows/swarm.ts'
import { checks } from '../src/core/workflows/swarm/checks.ts'
import { verifyUnion, type Assembly } from '../src/core/workflows/swarm/evidence.ts'
import { managerPart } from '../src/core/workflows/swarm/manager.ts'
import { programPart } from '../src/core/workflows/swarm/program.ts'
import { keys, unitState } from '../src/core/workflows/swarm/types.ts'
import { swarmLedger } from '../src/node/ledger.ts'
import { dirFiles, sqliteStore } from '../src/node/platform.ts'
import { runSnapshot } from '../src/node/swarm-watch.ts'
import { localHost } from '../src/node/unit-objects.ts'
import { credentials, memoryChannel, module } from './support/fixture.ts'
import { memoryData } from './support/research.ts'
import { childEntry, fakeHost, fakeServices, oracle, overlay, record, report, unitOf } from './support/swarm-objects.ts'
import { fanoutScript, passingPool, scriptedTurns } from './support/swarm-script.ts'
import { tempDir } from './support/temp.ts'

function withJobs(jobs: Partial<JobPool>) {
  const services = fakeServices()
  return { ...services, checkWindow: 3, deps: { ...services.deps, jobs: { ...passingPool, ...jobs } } }
}

test('a baseline shares equal start revisions across siblings and keeps different content separate', async () => {
  let jobs = 0
  const services = withJobs({
    async run(layers, commands, options) {
      assert.equal(options, undefined)
      jobs++
      return passingPool.run(layers, commands)
    },
  })
  const starts = Array.from({ length: 120 }, (_, index) => ({
    name: 'unit ' + index, oracle, changed: [],
    layers: () => [overlay({ x: String(index) }), overlay({ x: String(index % 12) })],
  }))
  const observations = await checks.baselines(services, starts)
  assert.equal(observations.length, 120)
  assert.equal(jobs, 12)
  assert.equal(new Set(observations.map((each) => each.revision)).size, 12)
  assert.deepEqual(observations[1], observations[13])
  assert.notEqual(observations[1]!.revision, observations[2]!.revision)
})

test('a program bounds both queues, keeps shard order and checks every successful transform', async () => {
  let active = 0
  let peak = 0
  let calls = 0
  const hold = async () => {
    calls++
    peak = Math.max(peak, ++active)
    await Promise.resolve()
    active--
  }
  const { host, ledger } = fakeHost('r.1', withJobs({
    async transform(layers, command, files, options) {
      assert.equal(options?.retry, true)
      await hold()
      return passingPool.transform(layers, command, files)
    },
    async run(layers, commands, options) {
      assert.equal(options?.retry, true)
      await hold()
      return passingPool.run(layers, commands)
    },
  }))
  unitState(ledger).putRecord(record(unitOf(host.id, 'program')))
  const shards = Array.from({ length: 1_000 }, (_, index) => ['src/' + index + '.ts'])
  const result = await programPart({ checks }).runScript(host, { command: 'run {files}', mode: 'shard', shards })
  assert.deepEqual(result.shards.map((row) => row.files), shards)
  assert.equal(calls, 2_000)
  assert.equal(peak, 3)
})

test('a missing oracle result leaves the interface version and draft intact for a retry', async () => {
  let missing = true
  const { host, ledger, sent } = fakeHost('r', withJobs({
    async run(layers, commands) {
      assert.deepEqual(layers[0], overlay({ 'src/types.ts': 'new' }))
      return missing ? [] : passingPool.run(layers, commands)
    },
  }))
  const state = unitState(ledger)
  const root = record(unitOf('r', 'plan'), { frozen: ['src/types.ts'], version: 1 })
  state.putRecord(root)
  state.setOverlay(overlay({ 'src/types.ts': 'old' }))
  state.setDraft(overlay({ 'src/types.ts': 'new' }))
  state.setChildren(['r.1'])
  state.putChild('r.1', childEntry(unitOf('r.1'), { state: 'idle', last: report('done') }))
  const tool = managerPart({ checks }).tools('plan').find((tool) => tool.name === 'interfaces')!
  const call = async () => tool.call(host, root, { reason: 'Export the type.' })
  await assert.rejects(call, /invalid oracle results/)
  assert.equal(state.record().version, 1)
  assert.equal(state.overlay()['src/types.ts']?.blob, 'old')
  assert.equal(state.draft()['src/types.ts']?.blob, 'new')
  assert.equal(sent.length, 0)
  missing = false
  await call()
  assert.equal(state.record().version, 2)
  assert.equal(state.overlay()['src/types.ts']?.blob, 'new')
  assert.deepEqual(state.draft(), {})
  assert.equal(sent.length, 1)
})

test('an assembly rechecks the same revision, preserves rejection counts and shows independent failures', async () => {
  let calls = 0
  let fail = true
  const services = withJobs({
    async run(layers, commands, options) {
      calls++
      assert.equal(options?.retry, true)
      if (fail) return commands.map((cmd) => ({ ...cmd, status: 'fail', exit_code: 1, output: 'rejected' }))
      return passingPool.run(layers, commands)
    },
  })
  services.input.config.checks.extra = 'test extra'
  const { host, ledger } = fakeHost('r', services)
  const state = unitState(ledger)
  state.putRecord(record(unitOf('r', 'plan'), { frozen: [] }))
  const ids = Array.from({ length: 20 }, (_, i) => 'r.' + (i + 1))
  state.setChildren(ids)
  for (const id of ids) {
    const child = unitOf(id)
    if (id === 'r.20') child.oracle = { ...oracle, commands: ['check:extra'] }
    state.putChild(id, childEntry(child, { state: 'idle', last: report('done'), union: {} }))
  }
  await assert.rejects(verifyUnion(host, {}), /r\.20: test extra/)
  const rejected = ledger.get<Assembly>(keys.assembled)!
  assert.equal(rejected.stats?.failedOwners, 21)
  fail = false
  await verifyUnion(host, {})
  await verifyUnion(host, overlay({ 'src/f.ts': 'changed' }))
  const latest = ledger.get<Assembly>(keys.assembled)!
  assert.equal(calls, 6)
  assert.ok(Object.values(latest.results).every((value) => value === 'pass'))
  assert.deepEqual(latest.stats, {
    attempts: 3, failedAttempts: 1, repeatedRevision: 1, owners: 21, failedOwners: 0, commands: 63, submitted: 6,
    lastFailure: { revision: rejected.revision, count: 21, owners: ['r', ...ids.slice(0, 9)] },
  })
})

test('a large scripted run keeps all local evidence, a compact PR and the same metrics after a resume', async (t) => {
  const dir = tempDir(t, 'swarm-report-')
  const ledger = swarmLedger(dir)
  t.after(() => ledger.close())
  const tokens = { input: 10_000, cached: 0, cache_write: 0, output: 0 }
  ledger.put('usage', { agents: { r: { tokens, model: 'claude-opus-5-5', seen: {} } }, total: tokens })
  const input = { ...fakeServices().input, config: { stack: 'TypeScript', checks: { smoke: 'true' } } }
  const bodies: string[] = []
  const deps: SwarmDeps = {
    module, ledger, credentials, files: dirFiles(dir), guides: { read: () => '', mounts: {} },
    store: sqliteStore(join(dir, 'agents.sqlite'), join(dir, 'agents')),
    channel: memoryChannel().channel,
    base: MemoryFileSystem.create({ files: { '/README.md': '# Test\n' } }),
    blobs: memoryData(), jobs: passingPool, wakeMs: 0, turn: scriptedTurns(fanoutScript([2, 100], { files: false })),
    log() {}, objects: localHost({ ledger }),
    async deliver({ body }) {
      bodies.push(body)
      return { number: 1, url: 'https://example.org/1' }
    },
  }
  const result = await swarm(input, deps)
  assert.equal(result.status, 'ready', result.report)
  assert.match(result.report, /\| r\.2\.100 \|/)
  assert.match(result.report, /202 duplicates shared/)
  assert.match(bodies[0]!, /203 units/)
  assert.ok(bodies[0]!.length < 1_000)
  const metrics = () => JSON.parse(readFileSync(join(dir, 'swarm-metrics.json'), 'utf8'))
  const first = metrics()
  assert.equal(first.units.total, 203)
  assert.equal(first.assembly.owners, 203)
  assert.equal(first.assembly.submitted, 1)
  assert.equal(first.assembly.shared, 202)
  assert.equal(first.modelCost.usd, null)
  assert.deepEqual(first.modelCost.unpricedModels, ['claude-opus-5-5'])
  const snapshot = runSnapshot({ get: ledger.get.bind(ledger), close() {} }, input.runId)
  assert.deepEqual(snapshot.assembly, first.assembly)
  assert.deepEqual(snapshot.jobs, first.jobs)
  await swarm(input, deps)
  assert.equal(bodies.length, 1)
  assert.deepEqual(metrics(), first)
  await swarm(input, { ...deps, prices: { 'claude-opus-5-5': { input: 10, cached_input: 1, cache_write: 1, output: 10 } } })
  assert.equal(metrics().modelCost.missingUsage, 202)
  assert.equal(metrics().modelCost.pricedUsd, 0.1)
  assert.equal(metrics().modelCost.usd, null)
  // These scripted children never made a model request. Record their known zero usage explicitly.
  const zero = { tokens: { ...tokens, input: 0 }, model: 'claude-opus-5-5', seen: {} }
  const agents: Record<string, typeof zero> = { r: { ...zero, tokens } }
  for (const parent of ['r.1', 'r.2']) {
    agents[parent] = zero
    for (let i = 1; i <= 100; i++) agents[parent + '.' + i] = zero
  }
  ledger.put('usage', { agents, total: tokens })
  await swarm(input, { ...deps, prices: { 'claude-opus-5-5': { input: 10, cached_input: 1, cache_write: 1, output: 10 } } })
  assert.equal(metrics().modelCost.missingUsage, 0)
  assert.equal(metrics().modelCost.usd, 0.1)
})

test('--json prioritizes failed units and omits commands, messages and user questions', (t) => {
  const runsDir = tempDir(t, 'swarm-watch-')
  const dir = join(runsDir, 'swarm-one')
  mkdirSync(dir)
  const ids = Array.from({ length: 40 }, (_, i) => 'r.' + (i + 1))
  const entries = ids.map((id) => ['object:r:child:' + id, childEntry(unitOf(id), id === 'r.40'
    ? { state: 'idle', active: false, seen: 1, last: report('failed', 'private text') } : {})])
  const data = {
    'object:r:record': record(unitOf('r', 'plan')), 'object:r:children': ids, ...Object.fromEntries(entries),
    'job-counts': { jobs: 12, kept: 2, flaky: ['private command'] },
    'object:run:user-questions': [{ answer: null, question: { question: 'private question' } }],
    'object:run:paused': 'private reason',
    'object:run:summary': '41 units; spend $12.34',
    budget: { limit: 20 },
  }
  writeFileSync(join(dir, 'state.json'), JSON.stringify(data))
  const cli = new URL('../src/node/swarm-watch.ts', import.meta.url).pathname
  const text = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, '--run', 'swarm-one', '--json', '--runs-dir', runsDir], { encoding: 'utf8' })
  const view = JSON.parse(text)
  assert.doesNotMatch(text, /private/)
  assert.equal(view.state, 'paused')
  assert.equal(view.units.total, 41)
  assert.equal(view.openQuestions, 1)
  assert.equal(view.truncated, true)
  assert.equal(view.attention.length, 20)
  assert.deepEqual(view.attention[0], { id: 'r.40', state: 'failed' })
  assert.deepEqual(view.jobs, { total: 12, kept: 2, flakyCommands: 1 })
  assert.deepEqual(view.modelCost, { lastSummaryUsd: 12.34, budgetUsd: 20, tokens: null })
})
