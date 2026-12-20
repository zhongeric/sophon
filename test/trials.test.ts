import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { trialAssignment, type TrialCase, type TrialReceipt } from '../src/core/research-trial.ts'
import { trials } from '../src/node/trials.ts'
import { processTempDir } from './support/temp.ts'

const experiment = 'repair-trial'
const seed = 'd'.repeat(64)
function write(cases: TrialCase[], extra: Partial<TrialReceipt> = {}) {
  const path = join(processTempDir('trial-receipts-'), 'trial.json')
  const receipt: TrialReceipt = { version: 1, experiment, seed, model: 'm', base: 'base', run: 'r', cases, ...extra }
  writeFileSync(path, JSON.stringify(receipt))
  return path
}

async function sample(id: number): Promise<TrialCase> {
  const hypothesis = 'test-' + id
  const prereg = id.toString(16).padStart(64, '0')
  return {
    hypothesis, prereg, head: 'first', ...await trialAssignment(experiment, seed, hypothesis, prereg),
    recall: 0.5, threshold: 0.8, status: 'passed', retry_recall: 0.9, retry_head: 'second', usd: 3, model_usd: 1,
    compute_usd: 2, tokens: 20, reproduction: true, reproduction_artifact: 'a'.repeat(64), reason: 'fixture',
  }
}

test('report keeps unpriced, unfinished and blocked attempts and separates the denominators', async () => {
  const examples = await Promise.all(Array.from({ length: 40 }, (_, i) => sample(i)))
  const same = examples.filter(c => c.mode === examples[0]!.mode)
  const cases = same.slice(0, 5)
  assert.equal(cases.length, 5)
  cases[1]!.reproduction = false
  Object.assign(cases[2]!, { status: 'blocked', retry_head: null, retry_recall: null, reproduction: null, reproduction_artifact: null })
  Object.assign(cases[3]!, { status: 'failed', retry_recall: 0.7, reproduction: null, reproduction_artifact: null })
  Object.assign(cases[4]!, { status: 'assigned', retry_head: null, retry_recall: null, reproduction: null,
    reproduction_artifact: null, usd: null, compute_usd: null, model_usd: null, tokens: 0 })
  const stats = async (n: number) => JSON.parse(await trials(['report', write(cases.slice(0, n)), '--json'])).rows
    .find((r: TrialCase) => r.mode === cases[0]!.mode)
  const partial = await stats(5)
  assert.equal(partial.pending, 1)
  assert.equal(partial.blocked, 1)
  assert.equal(partial.failed, 1)
  assert.equal(partial.successRate, 2 / 5)
  assert.equal(partial.reproductionRate, 1 / 2)
  assert.equal(partial.reproducedPerAssigned, 1 / 5)
  assert.equal(partial.usdPerReproduced, null)
  assert.equal((await stats(4)).usdPerReproduced, 12)
  cases[0]!.reproduction = null
  cases[0]!.reproduction_artifact = null
  assert.equal((await stats(4)).usdPerReproduced, null)
  assert.equal((await stats(4)).checkedRate, 0.5)
})

test('a trial rejects repeated cases, changed arms, inconsistent pricing and mixed cohorts', async () => {
  const c = await sample(1)
  const first = write([c])
  const compare = (second: string) => trials(['report', first, second])
  await assert.rejects(compare(first), /Repeated run/)
  await assert.rejects(compare(write([c], { run: 'r2' })), /Repeated frozen/)
  await assert.rejects(compare(write([], { run: 'r2', model: 'another' })), /pool/)
  await assert.rejects(compare(write([], { run: 'r2', seed: '0'.repeat(64) })), /pool/)
  await assert.rejects(trials(['report', write([{ ...c, mode: c.mode === 'clean' ? 'resume' : 'clean' }])]), /assignment/)
  await assert.rejects(trials(['report', write([{ ...c, usd: 0 }])]), /charges/)
  await assert.rejects(trials(['report', write([{ ...c, retry_recall: 0.1 }])]), /evidence/)
})

test('empty receipts do not imply zero cost or zero success', async () => {
  assert.match(JSON.parse(await trials(['seed', experiment])).calibration_trial.seed, /^[a-f0-9]{64}$/)
  await assert.rejects(trials(['seed', '../id']))
  const result = JSON.parse(await trials(['report', write([]), '--json']))
  assert.equal(result.rows.length, 4)
  assert.equal(result.assignments, 0)
  for (const row of result.rows) {
    assert.equal(row.usd, null)
    assert.equal(row.successRate, null)
    assert.equal(row.reproductionRate, null)
  }
})
