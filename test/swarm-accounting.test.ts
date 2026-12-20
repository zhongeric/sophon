import assert from 'node:assert/strict'
import { test } from 'node:test'
import { objectLedger } from '../src/core/unit-objects.ts'
import { zeroTokens } from '../src/core/usage.ts'
import { swarm, type SwarmDeps } from '../src/core/workflows/swarm.ts'
import { checks } from '../src/core/workflows/swarm/checks.ts'
import { managerPart } from '../src/core/workflows/swarm/manager.ts'
import { prompts } from '../src/core/workflows/swarm/prompts.ts'
import { keys, runKeys, runObject, unitState } from '../src/core/workflows/swarm/types.ts'
import { credentials, memoryChannel, module } from './support/fixture.ts'
import { memoryLedger } from './support/ledger.ts'
import { childEntry, fakeHost, fakeServices, record, report, unitOf } from './support/swarm-objects.ts'

const model = 'claude-opus-5-5'
const prices = { [model]: { input: 10, cached_input: 1, cache_write: 10, output: 10 } }
const turn = { request: 'task', prompt: '', at: 0, done: true }

/** A failed run with a priced root, a build and a replaced unit. Count units with missing rows, even after a resume. */
function fixture() {
  const ledger = memoryLedger()
  const services = fakeServices()
  const root = objectLedger(ledger, 'r')
  const failed = report('failed')
  objectLedger(ledger, runObject).put(runKeys.end, failed)
  root.put(keys.record, record(unitOf('r', 'plan'), { reports: [failed], state: 'idle', turns: [turn] }))
  root.put(keys.children, ['r.1', 'r.2'])
  const build = unitOf('r.1')
  root.put(keys.child(build.id), childEntry(build, { state: 'idle', last: failed, active: false, seen: 1 }))
  objectLedger(ledger, build.id).put(keys.record, record(build, { reports: [failed], state: 'idle', turns: [turn] }))
  const ended = unitOf('r.2')
  root.put(keys.child(ended.id), childEntry(ended, { state: 'ended', ended: 'replaced' }))
  const replacement = objectLedger(ledger, ended.id)
  replacement.put(keys.record, record(ended, { state: 'ended', ended: 'replaced', turns: [turn, turn] }))
  const files = new Map<string, string>()
  const deps: SwarmDeps = {
    ...services.deps, module, credentials, prices, ledger, channel: memoryChannel().channel,
    files: { write(name, text) { files.set(name, text) }, append() {}, exists: (name) => files.has(name) },
    objects: () => ({ run: async () => {}, ledger: (id) => objectLedger(ledger, id) }),
    async deliver() { throw new Error('unexpected delivery') },
  }
  return {
    ledger, replacement,
    async resume() {
      const { report } = await swarm({ ...services.input, budget: 1 }, deps)
      return { report, metrics: JSON.parse(files.get('swarm-metrics.json')!) }
    },
  }
}

test('one missing agent with two turns makes run and ended spend unknown while preserving metered USD', async () => {
  const { ledger, resume, replacement } = fixture()
  const row = { tokens: { ...zeroTokens(), input: 10_000 }, model, seen: {} }
  ledger.put('usage', { agents: { r: row, 'r.1': row }, total: { ...zeroTokens(), input: 20_000 } })
  const before = await resume()
  const { modelCost, ended } = before.metrics
  assert.equal(modelCost.usd, null)
  assert.equal(modelCost.missingUsage, 1)
  assert.equal(modelCost.pricedUsd, 0.2)
  assert.equal(modelCost.budgetReached, null)
  assert.deepEqual(modelCost.unpricedModels, [])
  assert.equal(ended.usd, null)
  assert.match(before.report, /spend unknown \(missing usage\)/)
  assert.match(before.report, /\| r\.1 \| 1 \| \$0\.1000 \|/)
  assert.match(before.report, /\| r\.2 \| 1 \| missing usage \|/)
  assert.match(before.report, /\| Model cost for each build unit, median \| \$0\.1000/)
  assert.doesNotMatch(before.report, /Spent: \$0\.2000/)

  // A replaced unit that never had a turn has no model spend.
  unitState(replacement).update((current) => ({ ...current, turns: [] }))
  const after = await resume()
  assert.equal(after.metrics.modelCost.missingUsage, 0)
  assert.equal(after.metrics.modelCost.usd, 0.2)
  assert.equal(after.metrics.modelCost.budgetReached, false)
  assert.equal(after.metrics.ended.usd, 0)
})

test('a run without usage rows does not report a zero-dollar total', async () => {
  const { resume } = fixture()
  const { metrics, report } = await resume()
  assert.equal(metrics.modelCost.missingUsage, 3)
  assert.equal(metrics.modelCost.usd, null)
  assert.equal(metrics.modelCost.budgetReached, null)
  assert.doesNotMatch(report, /\$0\.0000/)
})

test('a live manager propagates missing usage from a child, and a recorded zero is known', () => {
  const services = fakeServices()
  const deps = { ...services.deps, prices }
  const { host, ledger } = fakeHost('r.1', { ...services, deps })
  const child = unitOf('r.1')
  unitState(ledger).putRecord(record(child, { state: 'idle', turns: [turn] }))
  const manager = managerPart({ checks })
  const summary = manager.subtreeSummary(host)
  assert.equal(summary.usd, undefined)
  const root = fakeHost('r', { ...services, deps })
  const state = unitState(root.ledger)
  state.putRecord(record(unitOf('r', 'plan')))
  state.setChildren([child.id])
  state.putChild(child.id, childEntry(child, { summary }))
  assert.match(prompts.summaryText(manager.subtreeSummary(root.host)), /spend unknown \(missing usage\)/)
  services.host.ledger.put('usage', { agents: { [child.id]: { tokens: zeroTokens(), model, seen: {} } }, total: zeroTokens() })
  assert.equal(manager.subtreeSummary(host).usd, 0)
})
