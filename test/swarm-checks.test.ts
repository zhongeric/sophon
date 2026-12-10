import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { JobPool } from '../src/core/overlay.ts'
import { verifyUnion, type Assembly } from '../src/core/workflows/swarm/evidence.ts'
import { keys, type ChecksModule, type ProgramRun, unitState } from '../src/core/workflows/swarm/types.ts'
import { childEntry, fakeHost, fakeServices, oracle, overlay, record, report, unitOf } from './support/swarm-objects.ts'

// The module loads at run time, so that the typecheck passes before the module exists.
const path = '../src/core/workflows/swarm/checks.ts'
const { checks } = (await import(path)) as ChecksModule

const run: ProgramRun = {
  number: 1,
  command: 'node .program/run.ts',
  mode: 'shard',
  failure: '',
  shards: [
    { files: ['src/a.ts', 'src/b.ts'], status: 'passed', output: overlay({ 'src/a.ts': 'a1', 'src/b.ts': 'b1' }) },
    { files: ['src/c.ts'], status: 'failed', output: overlay({ 'src/c.ts': 'c1' }), failure: 'c fails' },
  ].map((shard) => ({ failure: '', ...shard })) as ProgramRun['shards'],
}

test('written gives the paths that an overlay writes, without the removed paths', () => {
  assert.deepEqual(checks.written(overlay({ 'a.ts': 'x', 'b.ts': null })), ['a.ts'])
})

test('two overlay entries are the same when their blob and mode are the same', () => {
  const [a] = Object.values(overlay({ 'a.ts': 'x' }))
  assert.equal(checks.sameEntry(a, { blob: 'x', size: 99, mode: 0o644 }), true)
  assert.equal(checks.sameEntry(a, { blob: 'x', size: 1, mode: 0o755 }), false)
  assert.equal(checks.sameEntry(null, null), true)
  assert.equal(checks.sameEntry(undefined, null), false)
})

test('the done union holds the unions of the live children whose last report is done', () => {
  const children = [
    childEntry(unitOf('r.1'), { state: 'idle', last: report('done'), union: overlay({ 'src/r.1.ts': 'one' }) }),
    childEntry(unitOf('r.2'), { state: 'idle', last: report('failed'), union: overlay({ 'src/r.2.ts': 'two' }) }),
    childEntry(unitOf('r.3'), { state: 'ended', ended: 'cancelled', last: report('done'), union: overlay({ 'src/r.3.ts': 'three' }) }),
  ]
  assert.deepEqual(checks.doneUnion(children), overlay({ 'src/r.1.ts': 'one' }))
})

test('the output of a program run splits at the scope of a child', () => {
  assert.deepEqual(checks.passedOutside(run, ['src/a.ts']), overlay({ 'src/b.ts': 'b1' }))
  assert.deepEqual(checks.outputIn(run, ['src/a.ts', 'src/c.ts']), overlay({ 'src/a.ts': 'a1', 'src/c.ts': 'c1' }))
  assert.deepEqual(checks.passedOutside(undefined, ['src']), {})
})

test('a child of a plan starts on the layers of the plan, its overlay and the done siblings', () => {
  const { host, ledger } = fakeHost('r.1')
  const state = unitState(ledger)
  state.putRecord(record(unitOf('r.1', 'plan', ['src'])))
  state.setLayers([overlay({ 'README.md': 'base' })])
  state.setOverlay(overlay({ 'src/types.ts': 'types' }))
  const siblings = overlay({ 'src/x.ts': 'x' })
  assert.deepEqual(checks.childLayers(host, ['src/y.ts'], siblings), [overlay({ 'README.md': 'base' }), overlay({ 'src/types.ts': 'types' }), siblings])
})

test('a child of a program starts on the passed shards of the program outside its scope', () => {
  const { host, ledger } = fakeHost('r.1')
  const state = unitState(ledger)
  state.putRecord(record(unitOf('r.1', 'program', ['src'])))
  state.setProgramRun(run)
  assert.deepEqual(checks.childLayers(host, ['src/a.ts'], {}), [overlay({ 'src/b.ts': 'b1' }), {}])
})

test('an oracle run passes only when no command fails', async () => {
  const outcomes: ('pass' | 'fail')[] = ['pass', 'fail']
  const jobs: JobPool = {
    run: async (_layers, commands) => commands.map((command) => ({ name: command.name, command: command.command, status: outcomes.shift() ?? 'pass', exit_code: 0, output: '' })),
    transform: async () => {
      throw new Error('no transform in this test')
    },
  }
  const services = fakeServices()
  const deps = new Proxy(services.deps, { get: (target, key) => (key === 'jobs' ? jobs : Reflect.get(target, key)) })
  const two = { ...oracle, commands: ['check:typecheck', 'ci:check'] }
  const config = { ...services.input.config, ci: { check: 'npm run check' } }
  const result = await checks.runOracle({ ...services, deps, input: { ...services.input, config } }, two, [], [])
  assert.equal(result.passed, false)
  assert.equal(result.results.length, 2)
})

test('200 leaf promises share one assembled execution per distinct command and retain their own results', async () => {
  const issued: string[] = []
  const services = fakeServices()
  const jobs: JobPool = {
    async run(_layers, commands) {
      return commands.map(({ name, command }) => {
        issued.push(command)
        return { name, command, status: 'pass', exit_code: 0, output: '' }
      })
    },
    async transform() { throw new Error('unexpected transform') },
  }
  const deps = new Proxy(services.deps, { get: (target, key) => key === 'jobs' ? jobs : Reflect.get(target, key) })
  const config = { ...services.input.config, checks: { one: 'test one', two: 'test two' } }
  const { host, ledger } = fakeHost('r', { ...services, deps, input: { ...services.input, config } })
  const state = unitState(ledger)
  const root = { ...unitOf('r', 'plan'), oracle: { ...oracle, commands: ['check:one'] } }
  state.putRecord(record(root, { frozen: [] }))
  const children = Array.from({ length: 200 }, (_, i) => ({
    ...unitOf(`r.${i + 1}`), oracle: { ...oracle, commands: [i % 2 ? 'check:one' : 'check:two'] },
  }))
  state.setChildren(children.map((unit) => unit.id))
  for (const unit of children) state.putChild(unit.id, childEntry(unit, { state: 'idle', last: report('done'), union: {} }))
  await verifyUnion(host, {})
  assert.deepEqual(issued.sort(), ['test one', 'test two'])
  const results = ledger.get<Assembly>(keys.assembled)?.results ?? {}
  assert.deepEqual(Object.keys(results).sort(), [root.id, ...children.map((unit) => unit.id)].sort())
  assert.ok(Object.values(results).every((status) => status === 'pass'))
})
