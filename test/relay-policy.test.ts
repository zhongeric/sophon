import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { readdirSync, writeFileSync } from 'node:fs'
import { exportScreen, validateExternal } from '../scripts/relay-benchmark.ts'
import { search, type SearchHost, type SearchPlan } from '../src/core/research-relay.ts'
import { tempDir } from './support/temp.ts'

const plan: SearchPlan = {
  base: 'start', reference: 0, margin: 0.1, width: 3, waves: 5, policy: 'adaptive',
  confirmations: 2, budget: 60, costs: { proposal: 1, screen: 1, replay: 1, confirmation: 2 },
}
const host: SearchHost = {
  async propose({ slot }) { return { artifact: String(slot) } },
  async screen(raw) { return Number(raw) },
  async confirm() { return [1, 1, 1] },
}

test('a stall widens the search and no confirmation result reaches proposals', async () => {
  let held = false
  const result = await search(plan, {
    ...host,
    async propose(request) {
      assert.equal(held, false)
      return host.propose(request)
    },
    async confirm() { held = true; return [1, 1] },
  })
  assert.deepEqual(result.widths, [3,2,3,3,1])
  assert.equal(result.verified, '2')
  assert.equal(result.confirmations.length, 2)
  assert.ok(result.trials.every(t => !t.error))
})

test('invalid proposals and malformed measurements fail closed and count toward spend', async () => {
  const result = await search(plan, {
    ...host,
    async propose({ slot }) {
      if (!slot) throw new Error('failed build')
      return { artifact: slot === 2 ? 'NaN' : '1' }
    },
    async confirm() { return [Infinity, 1] },
  })
  assert.equal(result.verified, null)
  assert.equal(result.confirmations.length, 1)
  assert.equal(result.spent, result.trials.length * 2 + 4)
  assert.ok(result.trials.some(row => row.error === 'failed build'))
  assert.ok(result.confirmations[0]!.checks.every(row => row.error))
})

test('a replay must be qualified on distinct alternative bases', async () => {
  const result = await search(plan, {
    ...host,
    async propose() { return { artifact: '2', technique: 'bad' } },
    async replay() { throw new Error('must not run') },
  }, ['3', '3'])
  assert.equal(result.transfers.length, 0)
})

test('a new NanoCLIMB workspace includes only the search partition and can return a data artifact', async t => {
  const path = join(tempDir(t, 'relay-'), 'screen')
  exportScreen(path, 17)
  assert.throws(() => exportScreen(path, 18))
  assert.deepEqual(readdirSync(path).sort(), ['detector.json','eval.mjs','fields.json'])
  const run = () => JSON.parse(execFileSync(process.execPath, ['eval.mjs'], { cwd: path, encoding: 'utf8' }))
  assert.equal(run().score, 0)
  const raw = '[1.2,0.9]'
  writeFileSync(join(path, 'detector.json'), raw)
  const result = await validateExternal(raw, 17)
  assert.equal(result.trials[0]!.score, run().score)
  await assert.rejects(validateExternal('[1,"bad"]',17))
})
