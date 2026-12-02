import assert from 'node:assert/strict'
import { test } from 'node:test'
import { treeRun, type ScaleRun } from './support/swarm-scale.ts'

const perUnit = (run: ScaleRun) => run.reads / run.units
const messagesPerUnit = (run: ScaleRun) => run.messages / run.units

test('the scheduler reads the ledger about as many times for each unit at 1,000 units as at 100 units', async () => {
  // Each plan unit has 32 build units in both runs, so only the size of the tree changes.
  const small = await treeRun(3, 32)
  const large = await treeRun(30, 32)
  for (const [run, units, files] of [[small, 100, 96], [large, 991, 960]] as const) {
    assert.equal(run.result.status, 'ready', run.result.report)
    assert.equal(run.units, units)
    assert.equal(run.delivered.length, files)
    assert.deepEqual(run.crossWrites, [], 'no object writes a key of the ledger of another object')
  }
  assert.deepEqual(small.delivered.slice(0, 2), ['src/p1/f1.ts', 'src/p1/f10.ts'])
  const message = `${perUnit(large).toFixed(1)} reads for each unit at ${large.units} units, ${perUnit(small).toFixed(1)} at ${small.units} units`
  assert.ok(perUnit(large) <= 1.5 * perUnit(small), message)
})

test('a tree of 10,000 units holds at most 10 KB of heap for each unit, and its time and its messages for each unit stay near those at 1,000 units', async () => {
  // Each plan unit has 100 build units in both runs, so only the size of the tree changes.
  const small = await treeRun(10, 100)
  const large = await treeRun(100, 100)
  for (const [run, units, files] of [[small, 1_011, 1_000], [large, 10_101, 10_000]] as const) {
    assert.equal(run.result.status, 'ready', run.result.report)
    assert.equal(run.units, units)
    assert.equal(run.delivered.length, files)
    assert.deepEqual(run.crossWrites, [], 'no object writes a key of the ledger of another object')
    assert.ok(run.messages > 0, 'the unit objects send messages')
  }
  const messages = `${messagesPerUnit(large).toFixed(2)} messages for each unit at ${large.units} units, ${messagesPerUnit(small).toFixed(2)} at ${small.units} units`
  assert.ok(messagesPerUnit(large) <= 1.2 * messagesPerUnit(small), messages)
  const kb = (run: ScaleRun) => run.peakHeap / run.units / 1024
  const ms = (run: ScaleRun) => run.ms / run.units
  const heap = `${kb(large).toFixed(1)} KB of heap for each unit at ${large.units} units, ${kb(small).toFixed(1)} KB at ${small.units} units`
  assert.ok(kb(large) <= 10, heap)
  const time = `${ms(large).toFixed(2)} ms for each unit at ${large.units} units, ${ms(small).toFixed(2)} ms at ${small.units} units`
  assert.ok(ms(large) <= 1.5 * ms(small), time)
})
