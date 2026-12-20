import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { median, prepareTargets, researchPhase } from '../scripts/research-performance.ts'
import { fileLedger } from '../src/node/ledger.ts'
import { tempDir } from './support/temp.ts'

test('the mixed plan resumes only unfinished units and preserves all results on another open', async t => {
  const root = tempDir(t, 'fanout-measure-')
  const run = { root, dir: join(root, 'run'), parallel: 3 }
  await prepareTargets(root, 8, 'mixed')
  const first = await researchPhase({ ...run, phase: 'initial' })
  assert.equal(first.ops.starts, 5)
  assert.equal(first.ops.outputReads, 4)
  assert.equal(first.ops.computeWrites, 10)
  assert.equal(first.ops.reads, 20)
  const next = await researchPhase({ ...run, phase: 'resume' })
  assert.equal(next.ops.starts, 4)
  assert.equal(next.ops.reads, 20)
  assert.equal(next.computeRows, 9)
  assert.equal(next.ops.inputBytes, 20 * 2048)
  assert.ok(next.journalBytes > first.journalBytes)
  const again = await researchPhase({ ...run, phase: 'reopen' })
  assert.equal(again.computeDigest, next.computeDigest)
  assert.equal(again.resultDigest, next.resultDigest)
  assert.equal(again.journalBytes, next.journalBytes)
  assert.ok(Object.values(again.ops).every(n => n === 0))
  const ledger = fileLedger(join(run.dir, 'state.json'))
  assert.equal([...ledger.keys!()].filter(k => k.startsWith('compute:')).length, 9)
  assert.equal(ledger.get('compute'), undefined)
})

test('distinct input files stay distinct and a corrupt fetched file fails verification on resume', async t => {
  const root = tempDir(t, 'fanout-distinct-')
  const run = { root, dir: join(root, 'run'), parallel: 1 }
  await prepareTargets(root, 4, 'unique')
  const first = await researchPhase({ ...run, phase: 'initial' })
  assert.equal(first.ops.reads, 16)
  const plan = JSON.parse(readFileSync(join(root, 'plan.json'), 'utf8'))
  const input = join(root, 'artifacts', plan.fetched['star-8']['star-8/flux'])
  const original = readFileSync(input)
  writeFileSync(input, 'broken')
  await assert.rejects(researchPhase({ ...run, phase: 'resume' }), /SHA-256/)
  writeFileSync(input, original)
  const next = await researchPhase({ ...run, phase: 'resume' })
  assert.equal(next.ops.reads, 16)
  assert.equal(next.ops.starts, 2)
  assert.equal(next.computeRows, 5)
})

test('the summary takes the middle pair of an even number of measurements', () => {
  assert.equal(median([10, 1, 9, 2]), 5.5)
  assert.equal(median([1, 10, 2]), 2)
})
