import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { MemoryFileSystem } from 'nanocode-ts/bash'
import type { Overlay } from '../src/core/overlay.ts'
import { objectLedger } from '../src/core/unit-objects.ts'
import { swarm, type SwarmDeps } from '../src/core/workflows/swarm.ts'
import { checks } from '../src/core/workflows/swarm/checks.ts'
import { managerPart } from '../src/core/workflows/swarm/manager.ts'
import { programPart } from '../src/core/workflows/swarm/program.ts'
import { decisionKey, reviewDone, reviewKey, sampleOrder, summarizeReviews, type ReviewLog } from '../src/core/workflows/swarm/review.ts'
import { unitState } from '../src/core/workflows/swarm/types.ts'
import { sqliteStore } from '../src/node/platform.ts'
import { localHost } from '../src/node/unit-objects.ts'
import { credentials, memoryChannel, module } from './support/fixture.ts'
import { memoryLedger } from './support/ledger.ts'
import { memoryData } from './support/research.ts'
import { scriptedDispatch, type Turn } from './support/scripted-model.ts'
import { childEntry, fakeHost, fakeServices, oracle, record, report, unitOf, userQuestion } from './support/swarm-objects.ts'
import { passingPool, scriptedTurns, type ScriptedTurn } from './support/swarm-script.ts'
import { tempDir } from './support/temp.ts'

const good = 'export const value = 42'
const bad = 'export const value = 12'
const finding = (path: string, severity = 'high') => ({
  title: 'Fix the value', trigger: 'Import the value', impact: 'Wrong result', severity,
  evidence: bad, location: path + ':1', recommendation: 'Return 42.',
})

function fixture(id: string, review: (turn: ScriptedTurn) => Promise<void>) {
  const blobs = memoryData()
  const services = fakeServices()
  const sessions: string[] = []
  const jobs: string[] = []
  const { host, ledger, sent } = fakeHost(id, {
    ...services,
    input: { ...services.input, review: true },
    deps: {
      ...services.deps, blobs, guides: { read: () => '', mounts: {} },
      turn: scriptedTurns(async (turn) => {
        sessions.push(turn.id)
        await review(turn)
      }),
      jobs: {
        async run(layers, commands) {
          jobs.push('run')
          return passingPool.run(layers, commands)
        },
        async transform(layers, command, files) {
          jobs.push('transform')
          return passingPool.transform(layers, command, files)
        },
      },
    },
  })
  const state = unitState(ledger)
  const write = async (path: string, text: string): Promise<Overlay> => {
    const bytes = new TextEncoder().encode(text)
    return { [path]: { blob: await blobs.put(bytes), size: bytes.length, mode: 0o644 } }
  }
  return { host, state, sent, sessions, jobs, write, log: () => ledger.get<ReviewLog>(reviewKey)! }
}

test('sample selection is stable across retry, child order and replacement of a scope', async () => {
  const children = Array.from({ length: 100 }, (_, i) => childEntry(unitOf('r.' + (i + 1))))
  const order = async (seed: string) => (await sampleOrder(seed, children)).map((entry) => entry.unit.scope[0])
  const first = await order('run-1')
  children.reverse()
  children[0]!.unit.id = 'r.101'
  assert.deepEqual(await order('run-1'), first)
  assert.notDeepEqual(await order('run-2'), first)
})

test('a sampled defect doubles coverage immediately and requires verified repair evidence across retries', async () => {
  let first = true
  let file = ''
  const { host, state, write, sessions, log } = fixture('r', async (turn) => {
    assert.match(turn.id, /\.bugs$/)
    if (!first) return void await turn.call('submit_findings', { findings: [] })
    first = false
    file = 'src/' + /unit (r\.\d+)/.exec(turn.prompt)![1] + '.ts'
    await assert.rejects(turn.write(file, good))
    await assert.rejects(turn.call('submit_findings', { findings: [{ ...finding(file), evidence: good }] }), /evidence/)
    await turn.call('submit_findings', { findings: [finding(file)] })
  })
  state.putRecord(record(unitOf('r', 'plan', ['']), { frozen: [] }))
  const units = Array.from({ length: 100 }, (_, i) => unitOf('r.' + (i + 1)))
  state.setChildren(units.map((unit) => unit.id))
  const union: Overlay = {}
  for (const unit of units) {
    const changes = await write(unit.scope[0]!, bad)
    state.putChild(unit.id, childEntry(unit, { state: 'idle', last: report('done'), union: changes }))
    Object.assign(union, changes)
  }
  const done = (answers?: unknown) => reviewDone(host, checks, union, answers)
  await assert.rejects(done(), /review findings need answers/)
  assert.equal(log().rate, 4)
  assert.equal(sessions.length, 4)
  const owner = log().passes[0]!.owner
  const id = log().passes[0]!.issues[0]!.finding.id
  await assert.rejects(done([{ id, status: 'skipped', reason: 'Ignore it' }]), /cannot be skipped/)
  const fix = { id, status: 'fixed', reason: 'Corrected value', location: file + ':1', evidence: good }
  await assert.rejects(done([fix]), /did not change/)
  assert.equal(sessions.length, 4)
  const changes = await write(file, good)
  state.putChild(owner, { ...state.child(owner)!, union: changes })
  Object.assign(union, changes)
  await assert.rejects(done([{ ...fix, evidence: bad }]), /evidence/)
  await done([fix])
  assert.equal(sessions.length, 8)
  const { metrics } = summarizeReviews([{ owner: 'r', live: true, log: log() }])
  assert.equal(metrics.sampled, 4)
  assert.equal(metrics.findingsPer100, 1)
  assert.equal(metrics.fixed, 1)
  assert.equal(metrics.open, 0)
  await done()
  assert.equal(sessions.length, 8)
  const restored = await write(file, bad)
  state.putChild(owner, { ...state.child(owner)!, union: restored })
  Object.assign(union, restored)
  await assert.rejects(done(), /review findings need answers/)
})

test('strict reviews gate frozen oracle files and interface versions before jobs or messages', async () => {
  const file = 'test/types.test.ts'
  const { host, state, sent, write, jobs, sessions, log } = fixture('r', async (turn) => {
    await turn.call('submit_findings', { findings: turn.id.endsWith('.bugs') ? [finding(file, 'low')] : [] })
  })
  state.putRecord(record(unitOf('r', 'plan', [''])))
  state.setOverlay(await write(file, bad))
  const tools = managerPart({ checks }).tools('plan')
  const call = async (name: string, args: Record<string, unknown>) => tools.find((tool) => tool.name === name)!.call(host, state.record(), args)
  const args = { frozen: [file], units: [{ ...unitOf('r.1'), oracle: { ...oracle, files: [file], commands: ['tests'] } }], oracle }
  await assert.rejects(call('start', args), /review findings/)
  assert.equal(jobs.length, 0)
  assert.equal(sent.length, 0)
  assert.equal(state.record().frozen, null)
  assert.equal(sessions.length, 4)
  const id = log().passes[0]!.issues[0]!.finding.id
  await assert.rejects(call('start', { ...args, resolutions: [{ id, status: 'skipped', reason: '' }] }), /reason/)
  await call('start', { ...args, resolutions: [{ id, status: 'skipped', reason: 'The documented range permits 12.' }] })
  assert.equal(state.record().version, 1)
  assert.equal(sent.length, 1)
  assert.equal(sessions.length, 4)
  state.setDraft(await write(file, bad + '\n// new version'))
  await assert.rejects(call('interfaces', { reason: 'New interface' }), /review findings/)
  assert.equal(state.record().version, 1)
  assert.equal(sent.length, 1)
  assert.ok(state.draft()[file])
  assert.equal(sessions.length, 8)
})

test('a review requiring a decision cannot be marked resolved until the matching user question has an answer', async () => {
  const file = 'AGENTS.md'
  let first = true
  const { host, state, write, log } = fixture('r.1', async (turn) => {
    const issue = { ...finding(file, 'low'), needs_decision: true, decision: userQuestion.question, rule: userQuestion.rule }
    await turn.call('submit_findings', { findings: first ? [issue] : [] })
    first = false
  })
  state.putRecord(record(unitOf('r.1', 'build', [file])))
  state.setOverlay(await write(file, bad))
  const done = (answers?: unknown) => reviewDone(host, checks, state.overlay(), answers)
  await assert.rejects(done(), /Which name/)
  const id = log().passes[0]!.issues[0]!.finding.id
  await assert.rejects(done([{ id, status: 'skipped', reason: 'I decided' }]), /cannot be skipped/)
  state.setOverlay(await write(file, good))
  state.update((each) => ({ ...each, reports: [report('blocked', 'The name', [userQuestion])] }))
  const answer = [{ id, status: 'fixed', reason: 'Used the selected option', location: file + ':1', evidence: good }]
  await assert.rejects(done(answer), /needs a user answer/)
  host.ledger.put(decisionKey(0, userQuestion.id), true)
  await done(answer)
  assert.equal(log().passes[0]!.issues[0]!.answer?.status, 'fixed')
})

test('a script changed during review does not reach the workers', async () => {
  const path = '.program/rewrite.ts'
  const { host, state, write, jobs } = fixture('r.1', async (turn) => {
    state.setScript(await write(path, bad))
    await turn.call('submit_findings', { findings: [] })
  })
  state.putRecord(record(unitOf('r.1', 'program', ['src'])))
  state.setScript(await write(path, good))
  const tool = programPart({ checks }).runProgramTool
  await assert.rejects(async () => tool.call(host, state.record(), { command: 'run {files}', shards: [['src/f.ts']], mode: 'shard' }), /script changed during review/)
  assert.deepEqual(jobs, [])
  assert.equal(state.programRun(), undefined)
})

test('a program cannot transform files until the script passes strict review, including fresh review of the fix', async () => {
  const path = '.program/rewrite.ts'
  let first = true
  const { host, state, write, jobs, sessions, log } = fixture('r.1', async (turn) => {
    await turn.call('submit_findings', { findings: first ? [finding(path)] : [] })
    first = false
  })
  state.putRecord(record(unitOf('r.1', 'program', ['src'])))
  state.setScript(await write(path, bad))
  const tool = programPart({ checks }).runProgramTool
  const run = async (resolutions?: unknown) => tool.call(host, state.record(), { command: 'run {files}', shards: [['src/f.ts']], mode: 'shard', resolutions })
  await assert.rejects(run(), /review findings/)
  assert.deepEqual(jobs, [])
  assert.equal(state.programRun(), undefined)
  host.services.rails.allowedModels.push('gpt-6-astra')
  host.services.deps.credentials = credentials
  host.services.deps.prices = { 'gpt-6-astra': { input: 10, cached_input: 1, cache_write: 10, output: 10 } }
  state.setScript(await write(path, good))
  await run([{ id: log().passes[0]!.issues[0]!.finding.id, status: 'fixed', reason: 'Correct the output.', location: path + ':1', evidence: good }])
  assert.deepEqual(jobs, ['transform', 'run'])
  assert.equal(sessions.length, 11)
  assert.equal(log().passes.at(-1)!.lateModel, 'gpt-6-astra')
  assert.equal(summarizeReviews([{ owner: host.id, live: true, log: log() }]).metrics.swappedPasses, 1)
  assert.equal(state.programRun()?.number, 1)
})

test('an opt-in swarm strictly reviews a rule file, samples an ordinary build and refuses lost review evidence on restart', async (t) => {
  const dir = tempDir(t, 'swarm-review-')
  const ledger = memoryLedger()
  const input = { ...fakeServices().input, review: true }
  const sessions: string[] = []
  const files = new Map<string, string>()
  let deliveries = 0
  const deps: SwarmDeps = {
    module, ledger, credentials, guides: { mounts: {}, read: () => '' },
    files: { write(name, text) { files.set(name, text) }, append() {}, exists: (name) => files.has(name) },
    store: sqliteStore(join(dir, 'agents.sqlite'), join(dir, 'agents')),
    channel: memoryChannel().channel, base: MemoryFileSystem.create({ files: { '/README.md': '# Test\n' } }),
    blobs: memoryData(), jobs: passingPool, wakeMs: 0, log() {}, objects: localHost({ ledger }),
    turn: scriptedTurns(async (turn) => {
      if (turn.id.startsWith('review.')) {
        sessions.push(turn.id)
        await turn.call('submit_findings', { findings: [] })
      } else if (turn.id !== 'r') {
        await turn.write(turn.id === 'r.1' ? 'AGENTS.md' : 'module.ts', good)
        await turn.call('report', { status: 'done', summary: 'Wrote the file.' })
      } else if (turn.request === 'task') {
        await turn.call('start', { frozen: [], oracle, units: [unitOf('r.1', 'build', ['AGENTS.md']), unitOf('r.2', 'build', ['module.ts'])] })
        await turn.call('wait_reports')
      } else {
        try { await turn.call('wait_reports') } catch {
          await turn.call('report', { status: 'done', summary: 'Ready', title: 'Two files' })
        }
      }
    }),
    async deliver({ body }) {
      assert.match(body, /1 strict passes and sampled 1 of 1 eligible builds/)
      deliveries++
      return { number: 1, url: 'https://example.org/1' }
    },
  }
  assert.equal((await swarm(input, deps)).status, 'ready')
  assert.equal(sessions.length, 5)
  const metrics = JSON.parse(files.get('swarm-metrics.json')!)
  assert.equal(metrics.review.findingsPer100, 0)
  assert.equal(metrics.modelCost.missingUsage, 8)
  assert.equal(metrics.modelCost.usd, null)
  const data = JSON.parse(files.get('swarm-reviews.json')!)
  assert.equal(data.metrics.sessions, 5)
  assert.equal((await swarm(input, deps)).status, 'ready')
  assert.equal(sessions.length, 5)
  assert.equal(deliveries, 1)
  ledger.put('step:pr', undefined)
  await assert.rejects(swarm({ ...input, review: false }, deps), /original review setting/)
  const root = objectLedger(ledger, 'r')
  const saved = root.get<ReviewLog>(reviewKey)!
  root.put(reviewKey, { ...saved, passes: [] })
  await assert.rejects(swarm(input, deps), /complete review evidence/)
  root.put(reviewKey, saved)
  ledger.put('output:' + sessions[0], undefined)
  await assert.rejects(swarm(input, deps), /complete review evidence/)
  assert.equal(deliveries, 1)
})

test('a NanoCode sample runs in its own session on the same budget, using offline model dispatch', { timeout: 60_000 }, async (t) => {
  const dir = tempDir(t, 'swarm-review-session-')
  const ledger = memoryLedger()
  const input = { ...fakeServices().input, parallel: 1, review: true, budget: 1 }
  const turns: Turn[] = []
  const files = new Map<string, string>()
  let started = false
  const start = { frozen: [], oracle, units: [unitOf('r.1', 'build', ['module.ts'])] }
  const result = await swarm(input, {
    module, ledger, credentials, guides: { mounts: {}, read: () => '' },
    prices: { [input.models.root.model]: { input: 10, cached_input: 1, cache_write: 10, output: 10 } },
    files: { write(name, text) { files.set(name, text) }, append() {}, exists: (name) => files.has(name) },
    store: sqliteStore(join(dir, 'agents.sqlite'), join(dir, 'agents')),
    channel: memoryChannel().channel, base: MemoryFileSystem.create({ files: { '/README.md': '# Test\n' } }),
    blobs: memoryData(), jobs: passingPool, wakeMs: 0, log() {}, objects: localHost({ ledger }),
    dispatch: scriptedDispatch((turn) => {
      if (turn.output !== null) return { text: 'done' }
      if (turn.role === 'bugs') return { cell: 'await tools.submit_findings({findings: []})' }
      if (turn.role === 'build') return { cell: `await tools.Write({file_path: "/repo/module.ts", content: "${good}"}); await tools.report({status:"done", summary:"Built"})` }
      if (!started) {
        started = true
        return { cell: `await tools.start(${JSON.stringify(start)}); await tools.wait_reports()` }
      }
      return { cell: 'await tools.report({status:"done", summary:"Ready", title:"New module"})' }
    }, turns),
    async deliver() { return { number: 1, url: 'https://example.org/1' } },
  })
  assert.equal(result.status, 'ready', turns.map((turn) => turn.output).join('\n'))
  assert.equal(turns.filter((turn) => turn.role === 'bugs' && turn.output === null).length, 1)
  const metrics = JSON.parse(files.get('swarm-metrics.json')!)
  assert.equal(metrics.review.sessions, 1)
  assert.equal(metrics.modelCost.agents, 3)
  assert.equal(metrics.modelCost.missingUsage, 0)
  assert.ok(metrics.modelCost.usd > 0)
})
