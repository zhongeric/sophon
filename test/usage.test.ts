import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Contracts } from 'nanocode-ts'
import { readFileSync } from 'node:fs'
import { stageLedger, type Ledger } from '../src/core/ledger.ts'
import type { Channel, Question } from '../src/core/questions.ts'
import { StopError } from '../src/core/stop.ts'
import {
  budgetGate,
  checkPriced,
  clearBudget,
  agentUsage,
  computeOf,
  costOf,
  finishCompute,
  machineCostOf,
  parseBudget,
  parseMachinePrices,
  parsePrices,
  recordUsage,
  resolveBudget,
  spendOf,
  usageOf,
  usageSection,
  zeroTokens,
  startCompute,
  type Prices,
  type UsageRow,
} from '../src/core/usage.ts'
import { fileLedger } from '../src/node/ledger.ts'
import { memoryLedger } from './support/ledger.ts'
import { tempDir, type TempOwner } from './support/temp.ts'

/** A channel that keeps its posts and its notices, and gives no answer. Without `notice`, the channel has no notice method. */
function scriptedChannel(notice = true) {
  const posted: { batch: string; questions: Question[] }[] = []
  const notices: string[] = []
  const channel: Channel = {
    async post(_runId, batch, questions) {
      posted.push({ batch, questions })
      return { batch, ref: `memory:${batch}`, at: new Date().toISOString() }
    },
    answers: async () => null,
    where: (where) => where.ref,
    ...(notice
      ? {
          async notice(_runId: string, text: string) {
            notices.push(text)
          },
        }
      : {}),
  }
  return { channel, posted, notices }
}

/** A model.call.completed event as the SDK publishes it: the usage sits in the payload of the inner event. */
const call = (run: string, seq: number, usage?: unknown, replayed = false): Contracts.LoggedEvent => ({
  seq: 0,
  request_id: 'task',
  created_at: 0,
  event: { source: 'agent', event: { request_id: run, seq, type: 'model.call.completed', payload: { usage, timing: { replayed } } } },
})

const toolCall: Contracts.LoggedEvent = { seq: 0, request_id: 'task', created_at: 0, event: { source: 'agent', event: { request_id: 'r1', seq: 3, type: 'tool.call', payload: {} } } }

const price = { input: 3, cached_input: 0.3, cache_write: 3.75, output: 15 }

test('MODEL_PRICES needs all four non-negative prices of each model', () => {
  assert.deepEqual(parsePrices(JSON.stringify({ m1: price })), { m1: price })
  assert.deepEqual(parsePrices(undefined), {})
  assert.deepEqual(parsePrices('  '), {})
  assert.throws(() => parsePrices('{m1:'), (error) => error instanceof StopError && /not valid JSON/.test(error.message))
  assert.throws(() => parsePrices('[]'), StopError)
  assert.throws(() => parsePrices(JSON.stringify({ m1: { input: 3, cached_input: 0.3, output: 15 } })), /m1\.cache_write/)
  assert.throws(() => parsePrices(JSON.stringify({ m1: { ...price, output: -1 } })), /m1\.output must be a non-negative number/)
  assert.throws(() => parsePrices(JSON.stringify({ m1: { ...price, input: '3' } })), /m1\.input/)
})

test('a budget must be a positive number of USD', () => {
  assert.equal(parseBudget(5), 5)
  assert.equal(parseBudget('2.5'), 2.5)
  for (const value of [0, -1, 'abc', '', Number.NaN, Number.POSITIVE_INFINITY, null])
    assert.throws(() => parseBudget(value), (error) => error instanceof StopError && /budget must be a positive number of USD/.test(error.message))
})

test('checkPriced names each model without a price one time', () => {
  checkPriced(['m1', 'm1'], { m1: price })
  assert.throws(() => checkPriced(['m1', 'm2', 'm3', 'm2'], { m1: price }), (error) => error instanceof StopError && /no price for: m2, m3$/.test(error.message))
})

test('a model without its own price costs as claude-opus-5-5, and a budget stops only when that price is missing too', () => {
  const ledger = memoryLedger()
  recordUsage(ledger, 'a', 'gpt-6.2-sol', [call('r1', 1, { input_tokens: 1000, output_tokens: 100 })])
  const prices: Prices = { 'claude-opus-5-5': price }
  checkPriced(['claude-opus-5-5', 'gpt-6.2-sol'], prices)
  assert.throws(() => checkPriced(['gpt-6.2-sol'], { m1: price }), (error) => error instanceof StopError && /no price for: gpt-6\.2-sol$/.test(error.message))
  assert.deepEqual(spendOf(ledger, prices), { usd: costOf(usageOf(ledger).total, price), unpriced: [] })
  assert.match(usageSection(usageOf(ledger).agents, prices).join('\n'), /\| a \| gpt-6\.2-sol \| 1000 \| 0 \| 0 \| 100 \| \$0\.0045 \(price of claude-opus-5-5\) \|/)
})

test('costOf bills the input without the cached and cache-write tokens at the input price', () => {
  const usd = costOf({ input: 1000, cached: 300, cache_write: 100, output: 50 }, price)
  assert.ok(Math.abs(usd - (600 * 3 + 300 * 0.3 + 100 * 3.75 + 50 * 15) / 1e6) < 1e-15)
})

test('recordUsage sums each agent and the run, counts missing fields as zero, and counts each event one time', (t) => {
  const path = join(tempDir(t, 'factory-usage-'), 'state.json')
  const first = [
    call('r1', 1, { input_tokens: 100, input_tokens_details: { cached_tokens: 40, cache_write_tokens: 10 }, output_tokens: 20 }),
    toolCall,
    call('r1', 2),
    // A subagent run of the same agent.
    call('r2', 1, { input_tokens: 5, input_tokens_details: null }),
  ]
  const other = [call('r3', 1, { input_tokens: 7, output_tokens: 3 })]
  const expected = {
    agents: [
      { step: 'a', model: 'm1', tokens: { input: 105, cached: 40, cache_write: 10, output: 20 } },
      { step: 'b', model: 'm2', tokens: { input: 7, cached: 0, cache_write: 0, output: 3 } },
    ],
    total: { input: 112, cached: 40, cache_write: 10, output: 23 },
  }
  const ledger = fileLedger(path)
  recordUsage(ledger, 'a', 'm1', first)
  recordUsage(ledger, 'b', 'm2', other)
  assert.deepEqual(usageOf(ledger), expected)

  // The same events again, as after a reconnect, and a replayed call from the journal.
  recordUsage(ledger, 'a', 'm1', first)
  recordUsage(ledger, 'a', 'm1', [call('r1', 4, { input_tokens: 100, output_tokens: 20 }, true)])
  assert.deepEqual(usageOf(ledger), expected)

  // A resumed run reads the same state file into a new ledger.
  const resumed = fileLedger(path)
  recordUsage(resumed, 'a', 'm1', first)
  recordUsage(resumed, 'b', 'm2', other)
  assert.deepEqual(usageOf(resumed), expected)

  recordUsage(resumed, 'b', 'm2', [call('r3', 2, { input_tokens: 1, output_tokens: 1 })])
  assert.deepEqual(usageOf(resumed).total, { input: 113, cached: 40, cache_write: 10, output: 24 })
})

test('agentUsage gives the row of one agent with its subagents, and nothing for an agent without usage', () => {
  const ledger = memoryLedger()
  assert.equal(agentUsage(ledger, 'a'), undefined)
  recordUsage(ledger, 'a', 'm1', [call('r1', 1, { input_tokens: 10, output_tokens: 2 }), call('r2', 1, { input_tokens: 5, output_tokens: 1 })])
  assert.deepEqual(agentUsage(ledger, 'a'), { step: 'a', model: 'm1', tokens: { input: 15, cached: 0, cache_write: 0, output: 3 } })
  assert.equal(agentUsage(ledger, 'b'), undefined)
  assert.equal(agentUsage(ledger, 'constructor'), undefined)
})

/** A memory ledger that records the key and the JSON bytes of each put and each get. */
function countingLedger() {
  const inner = memoryLedger()
  const puts: { key: string; bytes: number }[] = []
  const gets: { key: string; bytes: number }[] = []
  const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? '')
  const ledger: Ledger = {
    get<T>(key: string) {
      const value = inner.get<T>(key)
      gets.push({ key, bytes: bytes(value) })
      return value
    },
    put(key, value) {
      puts.push({ key, bytes: bytes(value) })
      inner.put(key, value)
    },
  }
  return { ledger, puts, gets }
}

test('after model calls of 1,000 agents, one more model call puts only keys whose size does not depend on the count of agents', () => {
  const prices: Prices = { m2: price }
  const after = (count: number) => {
    const { ledger, puts, gets } = countingLedger()
    recordUsage(ledger, 'agent-0', 'm2', [call('run-0', 1, { input_tokens: 1000, output_tokens: 100 })])
    // The other agents have calls without tokens, so that the sums of the run are the same at each count.
    for (let i = 1; i < count; i++) recordUsage(ledger, `agent-${i}`, i % 2 === 0 ? 'm2' : 'm1', [call(`run-${i}`, 1)])
    puts.length = 0
    recordUsage(ledger, 'agent-0', 'm2', [call('run-0', 2, { input_tokens: 10, output_tokens: 1 })])
    const put = [...puts]
    gets.length = 0
    const spend = spendOf(ledger, prices)
    const spendGets = [...gets]
    return { ledger, put, spend, spendGets }
  }
  const few = after(10)
  const many = after(1000)
  assert.ok(many.put.length > 0)
  assert.deepEqual(many.put, few.put)
  assert.ok(many.put.every((entry) => entry.bytes < 1000), JSON.stringify(many.put))
  // spendOf reads only the tokens of each model, not the rows of the agents.
  assert.deepEqual(many.spendGets, few.spendGets)
  assert.ok(many.spendGets.every((entry) => entry.bytes < 1000), JSON.stringify(many.spendGets))

  const usage = usageOf(many.ledger)
  assert.equal(usage.agents.length, 1000)
  assert.deepEqual(usage.agents.map((row) => row.step).slice(0, 3), ['agent-0', 'agent-1', 'agent-2'])
  assert.equal(usage.agents[999]?.step, 'agent-999')
  assert.deepEqual(usage.total, { input: 1010, cached: 0, cache_write: 0, output: 101 })
  assert.deepEqual(agentUsage(many.ledger, 'agent-0'), { step: 'agent-0', model: 'm2', tokens: { input: 1010, cached: 0, cache_write: 0, output: 101 } })
  assert.deepEqual(agentUsage(many.ledger, 'agent-1'), { step: 'agent-1', model: 'm1', tokens: zeroTokens() })
  assert.deepEqual(many.spend, { usd: costOf(usage.total, price), unpriced: ['m1'] })
  assert.deepEqual(many.spend, few.spend)
})

test('a ledger with the old usage key gives the same usageOf, agentUsage and spendOf after more model calls', (t) => {
  // Integer USD for each token, so that the order of the sums gives no round-off.
  const prices: Prices = {
    m1: { input: 1e6, cached_input: 2e6, cache_write: 3e6, output: 4e6 },
    m2: { input: 5e6, cached_input: 0, cache_write: 0, output: 6e6 },
  }
  const before: [string, string, Contracts.LoggedEvent[]][] = [
    ['a', 'm1', [call('r1', 1, { input_tokens: 100, input_tokens_details: { cached_tokens: 40, cache_write_tokens: 10 }, output_tokens: 20 })]],
    ['b', 'm2', [call('r2', 1, { input_tokens: 7, output_tokens: 3 })]],
  ]
  const later: [string, string, Contracts.LoggedEvent[]][] = [
    // A resumed turn replays the counted call, then makes a new call and replays one from the journal.
    ['a', 'm1', [call('r1', 1, { input_tokens: 100, output_tokens: 20 }), call('r1', 2, { input_tokens: 50, output_tokens: 5 }), call('r1', 3, { input_tokens: 9 }, true)]],
    ['c', 'm2', [call('r4', 1, { input_tokens: 3, output_tokens: 1 })]],
    ['b', 'm2', [call('r2', 1, { input_tokens: 7, output_tokens: 3 }), call('r5', 1, { input_tokens: 2 })]],
    ['d', 'm3', [call('r6', 1, { input_tokens: 4, output_tokens: 4 })]],
  ]
  const fresh = memoryLedger()
  for (const [agent, model, events] of [...before, ...later]) recordUsage(fresh, agent, model, events)

  // The record that recordUsage put under one key before this change.
  const path = join(tempDir(t, 'factory-usage-'), 'state.json')
  fileLedger(path).put('usage', {
    agents: {
      a: { model: 'm1', tokens: { input: 100, cached: 40, cache_write: 10, output: 20 }, seen: { r1: 1 } },
      b: { model: 'm2', tokens: { input: 7, cached: 0, cache_write: 0, output: 3 }, seen: { r2: 1 } },
    },
    total: { input: 107, cached: 40, cache_write: 10, output: 23 },
  })
  const old = fileLedger(path)
  assert.deepEqual(usageOf(old), usageOf((() => {
    const ledger = memoryLedger()
    for (const [agent, model, events] of before) recordUsage(ledger, agent, model, events)
    return ledger
  })()))
  const resumed = fileLedger(path)
  for (const [agent, model, events] of later) recordUsage(resumed, agent, model, events)

  for (const ledger of [resumed, fileLedger(path)]) {
    assert.deepEqual(usageOf(ledger), usageOf(fresh))
    assert.deepEqual(usageOf(ledger).agents.map((row) => row.step), ['a', 'b', 'c', 'd'])
    for (const agent of ['a', 'b', 'c', 'd', 'e']) assert.deepEqual(agentUsage(ledger, agent), agentUsage(fresh, agent))
    assert.deepEqual(spendOf(ledger, prices), spendOf(fresh, prices))
  }
  assert.deepEqual(usageOf(fresh).total, { input: 166, cached: 40, cache_write: 10, output: 33 })
  assert.deepEqual(spendOf(fresh, prices).unpriced, ['m3'])
})

test('the Usage section shows each step, no price, a precomputed row, the total and the budget', () => {
  const ledger = memoryLedger()
  recordUsage(ledger, 'a', 'm1', [call('r1', 1, { input_tokens: 1000, output_tokens: 100 })])
  recordUsage(ledger, 'b', 'm2', [call('r2', 1, { input_tokens: 10, output_tokens: 1 })])
  const prices: Prices = { m1: price }
  const spend = spendOf(ledger, prices)
  assert.deepEqual(spend.unpriced, ['m2'])
  assert.ok(Math.abs(spend.usd - 0.0045) < 1e-12)
  assert.deepEqual(usageOf(ledger).total, { input: 1010, cached: 0, cache_write: 0, output: 101 })

  const rows = [
    ...usageOf(ledger).agents,
    { step: 'review.1', model: 'several', tokens: { input: 1, cached: 0, cache_write: 0, output: 1 }, usd: 2, unpriced: ['m3'] },
  ]
  const section = usageSection(rows, prices, { limit: 5, spent: 2.0045 }).join('\n')
  assert.match(section, /^## Usage/)
  assert.match(section, /\| a \| m1 \| 1000 \| 0 \| 0 \| 100 \| \$0\.0045 \|/)
  assert.match(section, /\| b \| m2 \| 10 \| 0 \| 0 \| 1 \| no price \|/)
  assert.match(section, /\| review\.1 \| several \| 1 \| 0 \| 0 \| 1 \| \$2\.00 \(no price: m3\) \|/)
  assert.match(section, /\| \*\*Total\*\* \| {2}\| 1011 \| 0 \| 0 \| 102 \| \$2\.00 \(2 models without a price\) \|/)
  assert.match(section, /Budget: \$5\.00\. Spent: \$2\.00\./)
  assert.doesNotMatch(usageSection(rows, prices).join('\n'), /Budget/)
})

/** A ledger with a spend of $10: one agent with 10 input tokens at $1 each. */
function spentTen(options: { notice?: boolean } = {}) {
  const ledger = memoryLedger()
  recordUsage(ledger, 'a', 'm1', [call('r1', 1, { input_tokens: 10 })])
  const prices: Prices = { m1: { input: 1e6, cached_input: 0, cache_write: 0, output: 0 } }
  const { channel, posted, notices } = scriptedChannel(options.notice ?? true)
  const logs: string[] = []
  const gate = (more: { extraRows?: () => UsageRow[] } = {}, on: Ledger = ledger) =>
    budgetGate({ ledger: on, channel, runId: 'run-1', prices, log: (line) => void logs.push(line), ...more })
  return { ledger, posted, notices, logs, gate }
}

const row = (step: string, usd: number | undefined): UsageRow => ({ step, model: 'review loop', tokens: zeroTokens(), ...(usd === undefined ? {} : { usd }) })

test('without a budget or under it, the gate posts nothing', async () => {
  const { ledger, posted, notices, gate } = spentTen()
  await gate().check()
  assert.equal(gate().limit(), undefined)
  assert.equal(resolveBudget(ledger, 20), 20)
  await gate().check()
  assert.equal(gate().spent(), 10)
  assert.equal(posted.length, 0)
  assert.equal(notices.length, 0)
})

test('clearBudget removes the limit without removing usage, and a later budget gets its own notices', async () => {
  const { ledger, posted, notices, gate } = spentTen()
  assert.equal(resolveBudget(ledger, 5), 5)
  await gate().check()
  assert.equal(notices.length, 1)

  clearBudget(ledger)
  clearBudget(ledger)
  assert.equal(resolveBudget(ledger, undefined), undefined)
  assert.equal(gate().limit(), undefined)
  assert.equal(gate().spent(), 10)
  await gate().check()
  assert.equal(notices.length, 1)

  assert.equal(resolveBudget(ledger, 5), 5)
  await gate().check()
  assert.equal(notices.length, 2)
  assert.equal(posted.length, 0)
})

test('at the budget, concurrent checks post one notice for the round, and the run continues without a question', async () => {
  const { ledger, posted, notices, logs, gate } = spentTen()
  resolveBudget(ledger, 10)
  const one = gate()
  const checks = [one.check(), one.check(), one.check()]
  assert.equal(checks[0], checks[1])
  await Promise.all(checks)
  await gate().check()
  assert.equal(posted.length, 0)
  assert.deepEqual(notices, [
    'The run spent about $10.00 of its budget of $10.00. The budget is a guideline, so the run continues to its end. The next notice comes at $20.00. The most expensive steps: a $10.00.',
  ])
  assert.deepEqual(logs, [`budget notice: ${notices[0]}`])

  // A new budget is a new round, with its own notice.
  resolveBudget(ledger, 9)
  await gate().check()
  assert.equal(notices.length, 2)
  assert.match(notices[1] ?? '', /of its budget of \$9\.00\. .* The next notice comes at \$18\.00\./)
  assert.equal(posted.length, 0)
})

test('the gate posts one notice at each doubling of the budget, also far over it, and a resume posts none again', async () => {
  const { ledger, posted, notices, gate } = spentTen()
  resolveBudget(ledger, 1)
  // $10 is eight times the budget: one notice, which also stands for the notices at one, two and four times.
  await gate().check()
  await gate().check()
  assert.equal(notices.length, 1)
  assert.match(notices[0] ?? '', /^The run spent about \$10\.00 of its budget of \$1\.00\. .* The next notice comes at \$16\.00\./)
  recordUsage(ledger, 'b', 'm1', [call('r2', 1, { input_tokens: 6 })])
  await gate().check()
  assert.equal(notices.length, 2)
  assert.match(notices[1] ?? '', /^The run spent about \$16\.00 of its budget of \$1\.00\. .* The next notice comes at \$32\.00\./)
  // A new gate on the same ledger, as after a resume, posts no notice that the ledger records.
  await gate({}, ledger).check()
  assert.equal(notices.length, 2)
  assert.equal(posted.length, 0)
})

test('a ledger from before D23 with the notice at the budget posts only a notice at a higher multiple', async () => {
  const { ledger, notices, gate } = spentTen()
  // A run that got its notice at $8 and then a raise to $8 in round 2 of the old gate.
  ledger.put('budget', { limit: 8, given: 5, round: 2 })
  ledger.put('budget-notice.2', true)
  assert.equal(resolveBudget(ledger, 5), 8)
  await gate().check()
  assert.equal(notices.length, 0)
  recordUsage(ledger, 'b', 'm1', [call('r2', 1, { input_tokens: 6 })])
  await gate().check()
  assert.equal(notices.length, 1)
  assert.match(notices[0] ?? '', /^The run spent about \$16\.00 of its budget of \$8\.00\. .* The next notice comes at \$32\.00\./)
})

test('a channel without notice continues at the budget, and the notice goes only to the log', async () => {
  const { ledger, posted, logs, gate } = spentTen({ notice: false })
  resolveBudget(ledger, 10)
  await gate().check()
  assert.equal(posted.length, 0)
  assert.equal(logs.length, 1)
  assert.match(logs[0] ?? '', /^budget notice: The run spent about \$10\.00 of its budget of \$10\.00\./)
})

test('a notice post that fails does not stop the run at the budget', async () => {
  const { ledger, posted, logs, gate } = spentTen()
  const failing: Channel = {
    ...scriptedChannel().channel,
    async notice() {
      throw new Error('comment API down')
    },
  }
  resolveBudget(ledger, 10)
  const prices: Prices = { m1: { input: 1e6, cached_input: 0, cache_write: 0, output: 0 } }
  await budgetGate({ ledger, channel: failing, runId: 'run-1', prices, log: (line) => void logs.push(line) }).check()
  assert.equal(posted.length, 0)
  assert.match(logs[0] ?? '', /^budget notice: The run spent about \$10\.00 of its budget of \$10\.00\./)
  assert.equal(logs[1], 'budget notice failed: comment API down')
  // The ledger records the notice of the round, so the next check does not post it again.
  await gate().check()
  assert.equal(logs.length, 2)
})

test('the gate adds the extra rows to the spend, and the notice lists the three most expensive priced steps', async () => {
  const { ledger, posted, notices, gate } = spentTen()
  recordUsage(ledger, 'b', 'm2', [call('r2', 1, { input_tokens: 1000 })])
  const extraRows = () => [row('review.1', 5), row('review.2', undefined), row('review.3', 0.5), row('review.4', 1)]
  resolveBudget(ledger, 17)
  await gate().check()
  assert.equal(gate({ extraRows }).spent(), 16.5)
  await gate({ extraRows }).check()
  assert.equal(notices.length, 0)
  resolveBudget(ledger, 16)
  await gate({ extraRows }).check()
  assert.equal(posted.length, 0)
  assert.equal(notices.length, 1)
  assert.match(notices[0] ?? '', /^The run spent about \$16\.50 of its budget of \$16\.00\..* The most expensive steps: a \$10\.00, review\.1 \$5\.00, review\.4 \$1\.00\.$/)
})

test('a new given budget replaces the recorded one; the same value keeps a raise of a run from before D23', async (t) => {
  const { ledger, notices, gate } = spentTen()
  assert.equal(resolveBudget(ledger, undefined), undefined)
  assert.equal(resolveBudget(ledger, 5), 5)
  await gate().check()
  assert.equal(notices.length, 1)
  // A new budget above the spend posts no notice.
  assert.equal(resolveBudget(ledger, 11), 11)
  await gate().check()
  assert.equal(notices.length, 1)
  ledger.put('budget', { limit: 12, given: 5, round: 3 })
  assert.equal(resolveBudget(ledger, 5), 12)
  assert.equal(resolveBudget(ledger, undefined), 12)
  assert.equal(resolveBudget(ledger, 30), 30)
  assert.equal(resolveBudget(fileLedgerCopy(t, ledger), undefined), 30)
})

test('a budget of the current invocation applies also when it is the same as the first given value', async (t) => {
  const { ledger, notices, gate } = spentTen()
  ledger.put('budget', { limit: 12, given: 5, round: 2 })
  assert.equal(resolveBudget(ledger, 5), 12)
  // A resume with --budget 5 lowers the budget again, and a later resume without --budget keeps it.
  assert.equal(resolveBudget(ledger, 5, 5), 5)
  assert.equal(resolveBudget(fileLedgerCopy(t, ledger), 5), 5)
  await gate().check()
  assert.equal(notices.length, 1)
  assert.match(notices[0] ?? '', /of its budget of \$5\.00\./)
})

/** The same state in a new ledger object, as a resumed run reads it. */
function fileLedgerCopy(t: TempOwner, ledger: Ledger, keys = ['budget']): Ledger {
  const path = join(tempDir(t, 'factory-usage-'), 'state.json')
  const copy = fileLedger(path)
  for (const key of keys) copy.put(key, ledger.get(key))
  return fileLedger(path)
}

const standard4 = { type: 'standard-4', vcpu: 4, gib: 12 }
test('a repeated start keeps the first start time, and the first finish stays', (t) => {
  const path = join(tempDir(t, 'factory-usage-'), 'state.json')
  const ledger = fileLedger(path)
  startCompute(ledger, 'unit.c1.u1.1', 'unit u1', standard4, 1_000)
  startCompute(ledger, 'plan', 'plan', null, 2_000)
  // A replay after a pause starts the same keys again.
  const resumed = fileLedger(path)
  startCompute(resumed, 'unit.c1.u1.1', 'unit u1', standard4, 50_000)
  finishCompute(resumed, 'unit.c1.u1.1', 61_000)
  finishCompute(resumed, 'unit.c1.u1.1', 90_000)
  finishCompute(resumed, 'missing', 90_000)
  assert.deepEqual(computeOf(resumed, 12_000), [
    { step: 'unit u1', instance: standard4, seconds: 60 },
    { step: 'plan', instance: null, seconds: 10 },
  ])
  assert.deepEqual(computeOf(fileLedger(path), 12_000), computeOf(resumed, 12_000))
})

test('the Usage section shows the compute seconds with no USD, and only when there are rows', () => {
  const ledger = memoryLedger()
  recordUsage(ledger, 'a', 'm1', [call('r1', 1, { input_tokens: 1000, output_tokens: 100 })])
  startCompute(ledger, 'unit', 'unit u1', standard4, 0)
  finishCompute(ledger, 'unit', 100_000)
  startCompute(ledger, 'known', 'known', null, 0)
  finishCompute(ledger, 'known', 30_400)
  const rows = usageOf(ledger).agents
  const prices: Prices = { m1: price }
  const plain = usageSection(rows, prices)
  assert.deepEqual(usageSection(rows, prices, undefined, []), plain)

  const metered = usageSection(rows, prices, { limit: 5, spent: 1 }, computeOf(ledger))
  assert.deepEqual(metered.slice(0, plain.length), plain)
  const compute = metered.slice(plain.length).join('\n')
  assert.match(compute, /\| Step \| Instance \| Seconds \|\n/)
  assert.match(compute, /\| unit u1 \| standard-4 \| 100 \|\n/)
  assert.match(compute, /\| known \| local \| 30 \|\n/)
  assert.match(compute, /\| \*\*Total\*\* \| {2}\| 130 \|\n\nBudget: \$5\.00\./)
  assert.doesNotMatch(compute, /USD|price|\$0/)
})

test('MACHINE_PRICES gives the USD of each hour of an instance type, and a bad value stops the run', () => {
  assert.deepEqual(parseMachinePrices(undefined), {})
  assert.deepEqual(parseMachinePrices(' '), {})
  assert.deepEqual(parseMachinePrices('{"standard-4": 0.2, "vast-8x4090": 3.5}'), { 'standard-4': 0.2, 'vast-8x4090': 3.5 })
  assert.throws(() => parseMachinePrices('{'), (error) => error instanceof StopError && /MACHINE_PRICES is not valid JSON/.test(error.message))
  assert.throws(() => parseMachinePrices('[1]'), (error) => error instanceof StopError && /must be a JSON object of instance types/.test(error.message))
  assert.throws(() => parseMachinePrices('{"standard-4": -1}'), (error) => error instanceof StopError && /standard-4 must be a non-negative number/.test(error.message))
  assert.throws(() => parseMachinePrices('{"standard-4": "0.2"}'), (error) => error instanceof StopError && /standard-4 must be a non-negative number/.test(error.message))
})

test('the machine cost counts the hours of each priced instance, nothing for the local machine, and names the types without a price', () => {
  const gpu = { type: 'vast-8x4090', vcpu: 128, gib: 512 }
  const rows = [
    { step: 'unit u1', instance: standard4, seconds: 1800 },
    { step: 'unit u2', instance: standard4, seconds: 1800 },
    { step: 'hunt', instance: gpu, seconds: 7200 },
    { step: 'known', instance: null, seconds: 600 },
  ]
  assert.deepEqual(machineCostOf(rows, { 'standard-4': 0.2 }), { usd: 0.2, unpriced: ['vast-8x4090'] })
  assert.deepEqual(machineCostOf(rows, { 'standard-4': 0.2, 'vast-8x4090': 3.5 }), { usd: 7.2, unpriced: [] })

  const ledger = memoryLedger()
  recordUsage(ledger, 'a', 'm1', [call('r1', 1, { input_tokens: 1000, output_tokens: 100 })])
  const priced = usageSection(usageOf(ledger).agents, { m1: price }, { limit: 5, spent: 1 }, rows, { 'standard-4': 0.2 }).join('\n')
  assert.match(priced, /\| Step \| Instance \| Seconds \| USD \|\n/)
  assert.match(priced, /^\| unit u1 \| standard-4 \| 1800 \| \$0\.1000 \|$/m)
  assert.match(priced, /^\| hunt \| vast-8x4090 \| 7200 \| no price \|$/m)
  assert.match(priced, /^\| known \| local \| 600 \| - \|$/m)
  assert.match(priced, /^\| \*\*Total\*\* \| {2}\| 11400 \| \$0\.2000 \(no price: vast-8x4090\) \|$/m)
  // The budget compares only the model cost.
  assert.match(priced, /^Budget: \$5\.00\. Spent: \$1\.00\.$/m)
})

test('the gate counts only the model cost and the extra rows, also with compute rows on standard-4', async () => {
  const { ledger, notices, gate } = spentTen()
  startCompute(ledger, 'unit', 'unit u1', standard4, 0)
  finishCompute(ledger, 'unit', 3_600_000)
  startCompute(ledger, 'known', 'known', null, 0)
  finishCompute(ledger, 'known', 60_000)
  const extraRows = () => [row('review pass 1', 1)]
  resolveBudget(ledger, 10.5)
  assert.equal(gate().spent(), 10)
  assert.equal(gate({ extraRows }).spent(), 11)
  await gate({ extraRows }).check()
  assert.equal(notices.length, 1)
  assert.match(notices[0] ?? '', /^The run spent about \$11\.00 of its budget of \$10\.50\..* The most expensive steps: a \$10\.00, review pass 1 \$1\.00\.$/)
  assert.ok(!notices.some((text) => /unit u1|known/.test(text)), notices.join('\n'))
})

test('the meter reopens old and new rows and writes only the changed command', (t) => {
  const dir = tempDir(t, 'factory-meter-')
  const path = join(dir, 'state.json')
  const open = () => stageLedger(fileLedger(path), () => {})
  const ledger = open()
  ledger.put('compute', { entries: { old: { step: 'old', instance: null, startedAt: 1000 } } })
  finishCompute(ledger, 'old', 4000)
  startCompute(ledger, 'one', 'one', null, 5000)
  startCompute(ledger, 'two', 'two', null, 9000)
  const resumed = open()
  startCompute(resumed, 'one', 'ignored', null, 12000)
  finishCompute(resumed, 'one', 13000)
  finishCompute(resumed, 'one', 15000)
  assert.deepEqual(computeOf(open(), 11000), [
    { step: 'old', instance: null, seconds: 3 },
    { step: 'one', instance: null, seconds: 8 },
    { step: 'two', instance: null, seconds: 2 },
  ])
  const lines = readFileSync(join(dir, 'state.log.jsonl'), 'utf8').trimEnd().split('\n')
  assert.deepEqual(lines.map(line => JSON.parse(line).key), ['compute', 'compute:old', 'compute:one', 'compute:two', 'compute:one'])
})
