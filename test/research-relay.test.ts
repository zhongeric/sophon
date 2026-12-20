import assert from 'node:assert/strict'
import { test } from 'node:test'
import { search, type SearchHost, type SearchPlan } from '../src/core/research-relay.ts'
import { benchmark } from '../scripts/relay-benchmark.ts'

const plan: SearchPlan = {
  base: '0', reference: 0, margin: 0.01, width: 4, waves: 4, policy: 'adaptive',
  confirmations: 2, budget: 100, costs: { proposal: 1, screen: 1, confirmation: 2, replay: 1 },
}
const host: SearchHost = {
  propose: async ({ wave, slot }) => ({ artifact: String(wave * 10 + slot + 1) }),
  screen: async artifact => Number(artifact),
  confirm: async artifact => [Number(artifact), Number(artifact), Number(artifact)],
}

test('promote the screen leader only after two independent checks with a fixed family size', async () => {
  const probes: string[] = []
  const result = await search(plan, { ...host, confirm: async (artifact, key) => {
    probes.push(key)
    return probes.length === 2 ? [-2,-2] : [Number(artifact),Number(artifact)]
  } })
  assert.equal(result.widths[0], 4)
  assert.ok(result.widths.at(-1)! < 4)
  assert.notEqual(result.exploratory, result.verified)
  assert.ok(result.verified)
  assert.equal(new Set(probes).size, 4)
  assert.equal(result.confirmations[0]!.confidence, 0.975)
  assert.ok(result.spent <= plan.budget)
})

test('invalid evidence cannot win and reservations bound parallel work', async () => {
  let calls = 0
  const result = await search({ ...plan, budget: 12 }, {
    ...host, propose: async () => { calls++; return { artifact: '7' } }, confirm: async () => [1],
  })
  assert.ok(calls <= 4)
  assert.ok(result.spent <= 12)
  assert.equal(result.verified, null)
  await assert.rejects(search({ ...plan, budget: NaN }, host))
  await assert.rejects(search({ ...plan, width: 0 }, host))
})

test('a proposed technique must transfer on separate bases before it can enter the search', async () => {
  const result = await search(plan, {
    ...host, propose: async () => ({ artifact: '8', technique: 'add' }),
    replay: async (name, base) => name === 'add' ? String(Number(base) + 1) : base,
  }, ['10','20'])
  assert.ok(result.transfers.some(row => row.accepted && row.technique === 'add'))
  const bad = await search(plan, {
    ...host, propose: async () => ({ artifact: '8', technique: 'constant' }), replay: async () => '11',
  }, ['10','20'])
  assert.ok(bad.transfers.length && bad.transfers.every(row => !row.accepted))
})

test('the benchmark uses common data, fixed spending limits and deterministic output', async () => {
  const rows = await benchmark(17)
  assert.deepEqual(rows, await benchmark(17))
  assert.deepEqual(rows.map(r => r.policy), ['serial','fixed','adaptive'])
  assert.ok(rows.every(r => r.spent <= r.budget && r.budget === rows[0]!.budget))
})
