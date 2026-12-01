import assert from 'node:assert/strict'
import { test } from 'node:test'
import { treeRun, type ScaleRun } from './support/swarm-scale.ts'

const perUnit = (run: ScaleRun) => run.reads / run.units

test('the scheduler reads the ledger about as many times for each unit at 1,000 units as at 100 units', async () => {
  // Each plan unit has 32 build units in both runs, so only the size of the tree changes.
  const small = await treeRun(3, 32)
  const large = await treeRun(30, 32)
  for (const [run, units, files] of [[small, 100, 96], [large, 991, 960]] as const) {
    assert.equal(run.result.status, 'ready', run.result.report)
    assert.equal(run.units, units)
    assert.equal(run.delivered.length, files)
  }
  assert.deepEqual(small.delivered.slice(0, 2), ['src/p1/f1.ts', 'src/p1/f10.ts'])
  const message = `${perUnit(large).toFixed(1)} reads for each unit at ${large.units} units, ${perUnit(small).toFixed(1)} at ${small.units} units`
  assert.ok(perUnit(large) <= 1.5 * perUnit(small), message)
})
