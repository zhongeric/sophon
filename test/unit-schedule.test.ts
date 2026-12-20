import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { runUnits, unitKey, type FanOut } from '../src/core/fanout.ts'
import { stageLedger } from '../src/core/ledger.ts'
import type { PlanTask } from '../src/core/plan.ts'
import { PlannedStop } from '../src/core/planned-stop.ts'
import { schedulePlan, scheduleProgram } from '../src/core/workflows/swarm/schedule.ts'
import { memoryLedger } from './support/ledger.ts'

const task = (id: string, file = id, depends_on: string[] = []): PlanTask =>
  ({ id, title: id, work: id, files: [file], depends_on })
const ok = { blocked: '' }
const state = () => ({
  merged: new Set<string>(),
  built: [] as { task: PlanTask; log: typeof ok }[],
  prepare: async (task: PlanTask) => task.id,
})

test('a depth-one plan admits non-overlapping tasks and releases dependents only after merge', async () => {
  const host = state()
  const events: string[] = []
  const tasks = [task('a', 'src'), task('b', 'src/index.ts'), task('c'), task('d', 'docs', ['c'])]
  await schedulePlan(tasks, 2, {
    ...host,
    async build({ id }, from) {
      assert.equal(from, id)
      events.push('start ' + id)
      if (id === 'a') await tick()
      return ok
    },
    async merge({ id }) { events.push('merge ' + id) },
  })
  assert.deepEqual(events, ['start a', 'start c', 'merge c', 'start d', 'merge d', 'merge a', 'start b', 'merge b'])
  assert.deepEqual(host.built.map(entry => entry.task), tasks)
})

for (const at of ['prepare', 'build', 'merge']) {
  test('a ' + at + ' failure stops admission and drains active siblings, giving real errors priority', async () => {
    let drained = false
    const started: string[] = []
    const sibling = new Error('sibling')
    await assert.rejects(schedulePlan([task('a'), task('b'), task('c')], 2, {
      ...state(),
      async prepare({ id }) {
        if (at === 'prepare' && id === 'b') throw new PlannedStop()
        return id
      },
      build({ id }) {
        started.push(id)
        if (id === 'a') return tick().then(() => {
          drained = true
          throw sibling
        })
        if (at === 'build') throw new PlannedStop()
        return Promise.resolve(ok)
      },
      async merge() { throw new PlannedStop() },
    }), error => error === sibling)
    assert.equal(drained, true)
    assert.ok(!started.includes('c'))
  })
}

test('a blocked builder drains its sibling without a merge or another start', async () => {
  const host = state()
  const blocked = await schedulePlan([task('a'), task('b'), task('c')], 2, {
    ...host,
    async build({ id }) {
      if (id === 'a') return { blocked: 'missing input' }
      await tick()
      return ok
    },
    async merge() { assert.fail('unexpected merge') },
  })
  assert.deepEqual(blocked.map(row => row.task.id), ['a'])
  assert.deepEqual(host.built.map(row => row.task.id), ['a', 'b'])
  await assert.rejects(schedulePlan([task('x', 'x', ['y'])], 1, {
    ...state(), async build() { return ok }, async merge() {},
  }), /never became ready/)
})

test('programs bound concurrent work, preserve order and reuse completed steps without executing them', async () => {
  const ledger = memoryLedger({ 'step:key-1': { result: 1 } })
  const items = [0, 1, 2, 3, 4]
  const journal = { ledger, keys: items.map(i => 'key-' + i) }
  let active = 0
  let peak = 0
  const run = async (i: number) => {
    assert.notEqual(i, 1)
    peak = Math.max(peak, ++active)
    await tick()
    active--
    return i
  }
  assert.deepEqual(await scheduleProgram(items, 2, run, journal), items)
  assert.equal(peak, 2)
  assert.deepEqual(await scheduleProgram(items, 2, async () => assert.fail('duplicate job'), journal), items)
})

test('a recorded research unit does not reconstruct the job or need a box on resume', async () => {
  const identity = { commit: 'head', prereg: { hypothesis: 'hyp-001', path: 'prereg.md', sha256: 'a'.repeat(64) } }
  const unit = { id: 'u', targets: ['a'], expected_seconds: 1 }
  const result = { id: 'u', status: 'done', outputs: {}, attempts: 1 }
  const ledger = memoryLedger({ ['step:' + unitKey(identity, unit.id)]: { result } })
  const fan: FanOut = {
    ...identity, runId: 'resume', parallel: 1, round: 1, ledger, log() {},
    get config(): never { throw new Error('reconstructed job') },
    get boxes(): never { throw new Error('accessed box') },
    get artifacts(): never { throw new Error('opened storage') },
    async inputs() { throw new Error('opened inputs') },
  }
  assert.deepEqual(await runUnits([unit], fan), [result])
})

test('a status wrapper forwards the ledger budget and preserves the receiver', () => {
  const raw = {
    ...memoryLedger(),
    next: 0,
    safePoint(ms = 0) { this.next = ms },
    timeLeft() { return this.next },
  }
  const wrapped = stageLedger(raw, () => {})
  wrapped.safePoint!(123)
  assert.equal(wrapped.timeLeft!(), 123)
  assert.equal(raw.next, 123)
})
