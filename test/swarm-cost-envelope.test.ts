import assert from 'node:assert/strict'
import { test } from 'node:test'
import { treeRun } from './support/swarm-scale.ts'

// The memory transport checks the actual object. A file ledger can hide an undefined field in a JSON round trip.
test('unmetered scripted children deliver JSON summaries through two levels without reporting a free run', async () => {
  const run = await treeRun(2, 3)
  assert.equal(run.result.status, 'ready')
  assert.equal(run.delivered.length, 6)
  assert.deepEqual(run.crossWrites, [])
  assert.match(run.result.report, /Units with turns and no usage row \| 9/)
  assert.match(run.result.report, /unknown \(missing usage\)/)
})
