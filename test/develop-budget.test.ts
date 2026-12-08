import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Channel } from '../src/core/questions.ts'
import { StopError } from '../src/core/stop.ts'
import { recordUsage, zeroTokens, type Prices } from '../src/core/usage.ts'
import { develop, type ReviewRequest } from '../src/core/workflows/develop.ts'
import { fileLedger } from '../src/node/ledger.ts'
import { nodeDevelop } from '../src/node/platform.ts'
import { developInput, developScript, developRepo, fakePulls } from './support/develop.ts'
import { credentials, memoryChannel, module, withoutKey } from './support/fixture.ts'
import { scriptedDispatch } from './support/scripted-model.ts'
import { tempDir, type TempOwner } from './support/temp.ts'

const runsDir = (t: TempOwner) => tempDir(t, 'factory-runs-')

const budgetPrices = {
  'claude-opus-5-5': { input: 1000, cached_input: 100, cache_write: 1000, output: 1000 },
  'gpt-6.2-sol': { input: 1000, cached_input: 100, cache_write: 1000, output: 1000 },
}

/** A review pass that the test gives in place of the review loop: it passes and spends `usd`. */
type ScriptedPass = { usd: number }

/** Runs the development workflow with a budget, and with review passes that the test gives in place of the review loop. */
async function runBudget(
  repo: string,
  runsDir: string,
  options: { runId: string; budget: number; channel: Channel; passes: ScriptedPass[]; requests: ReviewRequest[]; prices?: Prices },
) {
  withoutKey(repo)
  const github = fakePulls([true])
  const input = { ...(await developInput(repo, options.runId)), budget: options.budget }
  const deps = await nodeDevelop({
    channel: options.channel,
    ci: { pollMs: 10, startMs: 1_000, waitMs: 5_000 },
    credentials,
    dispatch: scriptedDispatch(developScript(), []),
    input,
    log: () => {},
    module,
    prices: options.prices ?? budgetPrices,
    pulls: github.pulls,
    repo,
    reviewChannel: async () => memoryChannel().channel,
    runsDir,
  })
  const review = async (request: ReviewRequest) => {
    options.requests.push(request)
    const pass = options.passes.shift()
    if (!pass) throw new Error('no scripted review pass left')
    const usage = { tokens: zeroTokens(), usd: pass.usd, unpriced: [] }
    const report = '- Triage: `TRIAGE path=full`'
    return { pass: true, criteria: [], branch: 'factory/review', final: request.head, report, usage, failedChecks: [] }
  }
  return { ...(await develop(input, { ...deps, review })), github }
}

test('develop: the budget is a guideline: far over the budget, the run posts notices, asks nothing, and ends ready', { timeout: 120_000 }, async (t) => {
  const { repo } = developRepo()
  const { channel, posted, notices } = memoryChannel()
  const requests: ReviewRequest[] = []
  const result = await runBudget(repo, runsDir(t), { runId: 'budget-guideline', budget: 0.001, channel, passes: [{ usd: 0 }], requests })
  assert.equal(result.status, 'ready', result.report)
  assert.equal(posted.filter((entry) => entry.batch.startsWith('budget.')).length, 0)
  assert.ok(notices.length >= 1)
  assert.match(notices[0] ?? '', /of its budget of \$0\.0010\. The budget is a guideline, so the run continues to its end\. The next notice comes at \$/)
  // Each notice is at a higher multiple of the budget than the notice before it.
  const spends = notices.map((text) => Number(/^The run spent about \$([\d.]+)/.exec(text)?.[1]))
  assert.deepEqual(spends, [...spends].sort((a, b) => a - b))
  assert.equal(new Set(notices).size, notices.length)
  assert.match(result.report, /^Budget: \$0\.0010\. Spent: \$0\.\d{4}\.$/m)
  assert.equal(result.github.state.opened.length, 1)
  assert.equal(requests.length, 1)
})

test('develop: a review pass gets no budget, and its spend counts in the budget notices after it ends', { timeout: 120_000 }, async (t) => {
  const { repo } = developRepo()
  const { channel, posted, notices } = memoryChannel()
  const requests: ReviewRequest[] = []
  const result = await runBudget(repo, runsDir(t), { runId: 'budget-review', budget: 100, channel, passes: [{ usd: 250 }], requests })
  assert.equal(result.status, 'ready', result.report)
  assert.equal(requests.length, 1)
  assert.equal('budget' in requests[0]!, false)
  assert.match(result.report, /^\| review\.1 \| review loop \| 0 \| 0 \| 0 \| 0 \| \$250\.00 \|$/m)
  assert.match(result.report, /^Budget: \$100\.00\. Spent: \$25\d\.\d{2}\.$/m)
  assert.equal(posted.filter((entry) => entry.batch.startsWith('budget.')).length, 0)
  // One notice at two times the budget, after the pass, also for the budget below it.
  assert.equal(notices.length, 1)
  assert.match(notices[0] ?? '', /^The run spent about \$25\d\.\d{2} of its budget of \$100\.00\. .* The next notice comes at \$400\.00\. The most expensive steps: review\.1 \$250\.00, /)
})

test('develop: a budget with a configured model without its own price and without the default price stops the run before any work', { timeout: 120_000 }, async (t) => {
  const { repo } = developRepo()
  const requests: ReviewRequest[] = []
  await assert.rejects(
    runBudget(repo, runsDir(t), { runId: 'budget-unpriced', budget: 5, channel: memoryChannel().channel, passes: [], requests, prices: { 'gpt-6.2-sol': budgetPrices['gpt-6.2-sol'] } }),
    (error: unknown) => error instanceof StopError && /no price for: claude-opus-5-5$/.test(error.message),
  )
  assert.equal(requests.length, 0)
})

test('develop: $0.20 of development and $0.70 of review at a $0.45 budget post one notice at two times the budget, after round-off', { timeout: 120_000 }, async (t) => {
  const { repo } = developRepo()
  const dir = runsDir(t)
  const runId = 'budget-round-off'
  const path = join(dir, runId, 'state.json')
  const free = { input: 0, cached_input: 0, cache_write: 0, output: 0 }
  const prices = { 'claude-opus-5-5': free, 'gpt-6.2-sol': free, prior: { ...free, input: 200_000 } }
  // Record $0.20 of prior development spend. New scripted calls have zero prices.
  recordUsage(fileLedger(path), 'prior', 'prior', [{
    seq: 0,
    request_id: 'prior',
    created_at: 0,
    event: { source: 'agent', event: { request_id: 'prior', seq: 1, type: 'model.call.completed', payload: { usage: { input_tokens: 1 } } } },
  }])
  const { channel, posted, notices } = memoryChannel()
  const requests: ReviewRequest[] = []
  const result = await runBudget(repo, dir, { runId, budget: 0.45, channel, requests, prices, passes: [{ usd: 0.7 }] })
  assert.equal(result.status, 'ready', result.report)
  assert.equal(posted.filter((entry) => entry.batch.startsWith('budget.')).length, 0)
  // The round-off of $0.20 + $0.70 gets to two times the budget: one notice for both thresholds.
  assert.equal(notices.length, 1)
  assert.match(notices[0] ?? '', /^The run spent about \$0\.9000 of its budget of \$0\.4500\. .* The next notice comes at \$1\.80\. The most expensive steps: review\.1 \$0\.7000, prior \$0\.2000, /)
  assert.match(result.report, /^Budget: \$0\.4500\. Spent: \$0\.9000\.$/m)
})
