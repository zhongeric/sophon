import type { Contracts } from 'nanocode-ts'
import { errorMessage } from './errors.ts'
import type { Ledger } from './ledger.ts'
import { asker, type Channel, type Question } from './questions.ts'
import { StopError } from './stop.ts'

/** Token counts. `input` includes the cached and the cache-write tokens, as the providers report it. */
export type Tokens = { input: number; cached: number; cache_write: number; output: number }

/** USD per million tokens of one model. */
export type ModelPrice = { input: number; cached_input: number; cache_write: number; output: number }
export type Prices = Record<string, ModelPrice>

/** The usage summary of one finished run. `unpriced` gives the models that have tokens but no price. */
export type RunUsage = { tokens: Tokens; usd: number; unpriced: string[] }

/** One row of the Usage section. A row with `usd` is precomputed, for example a review pass of a development run. */
export type UsageRow = { step: string; model: string; tokens: Tokens; usd?: number; unpriced?: string[] }

/** The usage of one agent, under its own key. `seen` keeps the highest counted event sequence of each SDK run. */
type AgentUsage = { model: string; tokens: Tokens; seen: Record<string, number> }
/** The usage of all agents under one key, as runs from before S2.6 put it. A resumed run reads it and does not change it. */
type LegacyRecord = { agents: Record<string, AgentUsage>; total: Tokens }
/**
 * The sums of the run. `models` has the billed tokens of each model that an agent uses now, in the order of first use,
 * so that spendOf does not read the rows of the agents. Its size does not grow with the count of agents.
 */
type UsageSums = { total: Tokens; models: { model: string; tokens: Tokens }[] }
/** The count of agents that use each model now. Only a new agent or a new model of an agent changes it. */
type ModelAgents = { model: string; agents: number }[]

type BudgetState = { limit?: number; given?: number; round: number }

/** The size of one container instance, as the platform rents it. */
export type InstanceSpec = { type: string; vcpu: number; gib: number; disk_gb?: number }

/** One metered command. A null instance is the local machine. Times are epoch milliseconds. */
type ComputeEntry = { step: string; instance: InstanceSpec | null; startedAt: number; endedAt?: number }

/** One compute row of the Usage section. */
export type ComputeRow = { step: string; instance: InstanceSpec | null; seconds: number }

type ComputeRecord = { entries: Record<string, ComputeEntry> }

const legacyKey = 'usage'
const agentKey = (agentId: string) => `usage:${agentId}`
/** The IDs of the agents that are not in the legacy record, in the order of their first usage. */
const agentsKey = 'usage.agents'
const sumsKey = 'usage.sums'
const modelAgentsKey = 'usage.model-agents'
const computeKey = 'compute'
const budgetKey = 'budget'
const priceFields = ['input', 'cached_input', 'cache_write', 'output'] as const

export const zeroTokens = (): Tokens => ({ input: 0, cached: 0, cache_write: 0, output: 0 })

export function addTokens(a: Tokens, b: Tokens): Tokens {
  return { input: a.input + b.input, cached: a.cached + b.cached, cache_write: a.cache_write + b.cache_write, output: a.output + b.output }
}

/** Reads MODEL_PRICES. An invalid setting stops the run, also without a budget. */
export function parsePrices(setting: string | undefined): Prices {
  if (setting === undefined || setting.trim() === '') return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(setting)
  } catch (error) {
    throw new StopError(`MODEL_PRICES is not valid JSON: ${(error as Error).message}`)
  }
  if (!isObject(parsed)) throw new StopError('MODEL_PRICES must be a JSON object of model IDs')
  const prices: Prices = {}
  for (const [model, entry] of Object.entries(parsed)) {
    if (!isObject(entry)) throw new StopError(`MODEL_PRICES: ${model} must be an object with ${priceFields.join(', ')}`)
    const price = (field: (typeof priceFields)[number]): number => {
      const value = entry[field]
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
        throw new StopError(`MODEL_PRICES: ${model}.${field} must be a non-negative number of USD per million tokens`)
      return value
    }
    prices[model] = { input: price('input'), cached_input: price('cached_input'), cache_write: price('cache_write'), output: price('output') }
  }
  return prices
}

/** Reads a budget in USD from a CLI argument or a request body. */
export function parseBudget(value: unknown): number {
  const budget = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN
  if (!Number.isFinite(budget) || budget <= 0) throw new StopError(`budget must be a positive number of USD, not ${JSON.stringify(value) ?? String(value)}`)
  return budget
}

/** The model whose price counts for a model without its own price, so that a new model needs no new entry in MODEL_PRICES. */
export const defaultPriceModel = 'claude-opus-5-5'

/** The price of a model, else the price of defaultPriceModel. Undefined when MODEL_PRICES has neither. */
export function priceOf(prices: Prices, model: string): ModelPrice | undefined {
  return Object.hasOwn(prices, model) ? prices[model] : prices[defaultPriceModel]
}

/** A budget needs a price for every model of the run, its own or the default, as a missing price stops the run before any work. */
export function checkPriced(models: string[], prices: Prices): void {
  const missing = [...new Set(models)].filter((model) => priceOf(prices, model) === undefined)
  if (missing.length > 0) throw new StopError(`the run has a budget, but MODEL_PRICES has no price for: ${missing.join(', ')}`)
}

/**
 * Records the start of a metered command under `key`. A second start keeps the first time, so that a replay after a
 * pause does not lose the seconds before the pause.
 */
export function startCompute(ledger: Ledger, key: string, step: string, instance: InstanceSpec | null, at = Date.now()): void {
  const record = computeRecord(ledger)
  if (record.entries[key]) return
  ledger.put(computeKey, { entries: { ...record.entries, [key]: { step, instance, startedAt: at } } } satisfies ComputeRecord)
}

/** Records the end of a metered command. The first end stays, so that a replay does not add seconds. */
export function finishCompute(ledger: Ledger, key: string, at = Date.now()): void {
  const record = computeRecord(ledger)
  const entry = record.entries[key]
  if (!entry || entry.endedAt !== undefined) return
  ledger.put(computeKey, { entries: { ...record.entries, [key]: { ...entry, endedAt: at } } } satisfies ComputeRecord)
}

/** The compute rows of the run. An entry without an end counts until `now`, because its container still runs. */
export function computeOf(ledger: Ledger, now = Date.now()): ComputeRow[] {
  return Object.values(computeRecord(ledger).entries).map((entry) => ({
    step: entry.step,
    instance: entry.instance,
    seconds: Math.max(0, ((entry.endedAt ?? now) - entry.startedAt) / 1000),
  }))
}

export function costOf(tokens: Tokens, price: ModelPrice): number {
  // Some providers report input without the cached tokens. Then the difference is negative, and the plain input costs nothing.
  const plain = Math.max(0, tokens.input - tokens.cached - tokens.cache_write)
  return (plain * price.input + tokens.cached * price.cached_input + tokens.cache_write * price.cache_write + tokens.output * price.output) / 1e6
}

/**
 * Adds the tokens of each completed model call to the sums of the agent and of the run. The ledger keeps the highest
 * counted sequence of each SDK run, so a republished event, a reconnect or a resumed run does not count a call again.
 * Events of subagents arrive here too, and count for the parent agent.
 */
export function recordUsage(ledger: Ledger, agentId: string, model: string, events: Contracts.LoggedEvent[]): void {
  const before = ledger.get<AgentUsage>(agentKey(agentId)) ?? legacyAgent(ledger.get<LegacyRecord>(legacyKey), agentId)
  const agent: AgentUsage = { ...(before ?? { model, tokens: zeroTokens(), seen: {} }), model }
  let added = zeroTokens()
  let changed = false
  for (const logged of events) {
    const call = modelCall((logged.event as { event?: unknown } | null)?.event, logged)
    if (!call) continue
    const seen = agent.seen[call.run]
    if (seen !== undefined && call.seq <= seen) continue
    agent.seen = { ...agent.seen, [call.run]: call.seq }
    changed = true
    if (call.replayed) continue
    agent.tokens = addTokens(agent.tokens, call.tokens)
    added = addTokens(added, call.tokens)
  }
  if (!changed) return
  // A model call of a known agent puts only its own row and the sums, so that its cost does not grow with the agents (S2.6).
  let left = false
  if (!before) {
    const agents = ledger.get<string[]>(agentsKey) ?? []
    if (!agents.includes(agentId)) ledger.put(agentsKey, [...agents, agentId])
  }
  if (before?.model !== model) {
    let counts = addCount(modelAgents(ledger), model, 1)
    if (before) {
      counts = addCount(counts, before.model, -1)
      left = !counts.some((entry) => entry.model === before.model)
    }
    ledger.put(modelAgentsKey, counts satisfies ModelAgents)
  }
  ledger.put(agentKey(agentId), agent satisfies AgentUsage)
  // Old spendOf priced all tokens of an agent at its last model, so the earlier tokens of the agent move to the new model.
  const sums = usageSums(ledger)
  let models = before ? addModel(sums.models, before.model, negate(billed(before.tokens))) : sums.models
  if (left) models = models.filter((entry) => entry.model !== before?.model)
  models = addModel(models, model, billed(agent.tokens))
  ledger.put(sumsKey, { total: addTokens(sums.total, added), models } satisfies UsageSums)
}

/** One completed model call. `run` and `seq` identify it, so that a republished event counts one time. */
export type ModelCall = { run: string; seq: number; replayed: boolean; tokens: Tokens }

/** Reads a `model.call.completed` event of the SDK. `logged` gives the run and the sequence when the event has none. */
export function modelCall(event: unknown, logged: Contracts.LoggedEvent): ModelCall | undefined {
  const inner = event as InnerEvent | null | undefined
  if (inner?.type !== 'model.call.completed') return undefined
  const usage = inner.payload?.usage
  return {
    run: typeof inner.request_id === 'string' ? inner.request_id : (logged.request_id ?? ''),
    seq: typeof inner.seq === 'number' ? inner.seq : logged.seq,
    // A replayed call comes from the journal: the provider did not bill it again.
    replayed: inner.payload?.timing?.replayed === true,
    tokens: {
      input: count(usage?.input_tokens),
      cached: count(usage?.input_tokens_details?.cached_tokens),
      cache_write: count(usage?.input_tokens_details?.cache_write_tokens),
      output: count(usage?.output_tokens),
    },
  }
}

type InnerEvent = {
  type?: string
  request_id?: unknown
  seq?: unknown
  payload?: {
    usage?: { input_tokens?: unknown; output_tokens?: unknown; input_tokens_details?: { cached_tokens?: unknown; cache_write_tokens?: unknown } | null } | null
    timing?: { replayed?: unknown } | null
  }
}

/** The token sums of the run, and one row of the Usage section for each agent. */
export function usageOf(ledger: Ledger): { agents: UsageRow[]; total: Tokens } {
  const legacy = ledger.get<LegacyRecord>(legacyKey)
  const ids = [...Object.keys(legacy?.agents ?? {}), ...(ledger.get<string[]>(agentsKey) ?? [])]
  const agents = ids.flatMap((id) => {
    const row = agentRow(ledger, id, legacy)
    return row ? [row] : []
  })
  return { agents, total: usageSums(ledger).total }
}

/** The usage row of one agent, with its subagents. Undefined when the agent has no usage. */
export function agentUsage(ledger: Ledger, agentId: string): UsageRow | undefined {
  return agentRow(ledger, agentId, ledger.get<LegacyRecord>(legacyKey))
}

/** The estimated USD of the priced agents, and the models without a price. */
export function spendOf(ledger: Ledger, prices: Prices): { usd: number; unpriced: string[] } {
  let usd = 0
  const unpriced: string[] = []
  for (const { model, tokens } of usageSums(ledger).models) {
    const price = priceOf(prices, model)
    if (price) usd += costOf(tokens, price)
    else unpriced.push(model)
  }
  return { usd, unpriced }
}

export const formatUsd = (usd: number) => `$${usd.toFixed(usd < 1 ? 4 : 2)}`

/**
 * The Markdown lines of the Usage section of a report. `compute` adds a table of the wall seconds of the metered
 * containers. Without compute rows, the section has only the model table.
 */
export function usageSection(
  rows: UsageRow[],
  prices: Prices,
  budget?: { limit: number; spent: number },
  compute?: ComputeRow[],
): string[] {
  let total = zeroTokens()
  let usd = 0
  const unpriced = new Set<string>()
  const lines = rows.map((row) => {
    const price = priceOf(prices, row.model)
    const cost = row.usd ?? (price ? costOf(row.tokens, price) : undefined)
    const missing = row.usd === undefined ? (price ? [] : [row.model]) : (row.unpriced ?? [])
    const borrowed = row.usd === undefined && price !== undefined && !Object.hasOwn(prices, row.model)
    total = addTokens(total, row.tokens)
    usd += cost ?? 0
    for (const model of missing) unpriced.add(model)
    const shown =
      cost === undefined
        ? 'no price'
        : missing.length > 0
          ? `${formatUsd(cost)} (no price: ${missing.join(', ')})`
          : borrowed
            ? `${formatUsd(cost)} (price of ${defaultPriceModel})`
            : formatUsd(cost)
    return tableRow(row.step, row.model, row.tokens, shown)
  })
  return [
    '## Usage',
    '',
    'The USD values are estimates from the prices in MODEL_PRICES. The input count includes the cached and the cache-write tokens.',
    '',
    '| Step | Model | Input | Cached | Cache write | Output | USD |',
    '| --- | --- | ---: | ---: | ---: | ---: | ---: |',
    ...lines,
    tableRow('**Total**', '', total, `${formatUsd(usd)}${unpriced.size > 0 ? ` (${unpriced.size} ${unpriced.size === 1 ? 'model' : 'models'} without a price)` : ''}`),
    ...(compute && compute.length > 0 ? computeTable(compute) : []),
    ...(budget ? ['', `Budget: ${formatUsd(budget.limit)}. Spent: ${formatUsd(budget.spent)}.`] : []),
  ]
}

function computeTable(rows: ComputeRow[]): string[] {
  let seconds = 0
  const lines = rows.map((row) => {
    seconds += row.seconds
    return `| ${row.step} | ${row.instance?.type ?? 'local'} | ${Math.round(row.seconds)} |`
  })
  return ['', '| Step | Instance | Seconds |', '| --- | --- | ---: |', ...lines, `| **Total** |  | ${Math.round(seconds)} |`]
}

const tableRow = (step: string, model: string, tokens: Tokens, usd: string) =>
  `| ${step} | ${model} | ${tokens.input} | ${tokens.cached} | ${tokens.cache_write} | ${tokens.output} | ${usd} |`

/**
 * The budget of the run, kept in the ledger. `override` comes from the current invocation, for example --budget on a
 * resume, and always replaces the budget. `recorded` comes from the recorded input. It replaces the budget only when
 * it is not the last recorded value, so that a resume without a new value keeps the recorded budget or the last raise.
 */
export function resolveBudget(ledger: Ledger, recorded: number | undefined, override?: number): number | undefined {
  const state = budgetState(ledger)
  const value = override ?? (recorded === state.given ? undefined : recorded)
  if (value === undefined) return state.limit
  if (value === state.limit && recorded === state.given) return value
  // A new round, so that a later question does not read the answers of a question about the old budget.
  ledger.put(budgetKey, { limit: value, given: recorded, round: state.round + 1 } satisfies BudgetState)
  return value
}

/** A new budget round makes sure that later questions do not read answers for the removed limit. */
export function clearBudget(ledger: Ledger): void {
  const state = budgetState(ledger)
  if (state.limit !== undefined) ledger.put(budgetKey, { round: state.round + 1 } satisfies BudgetState)
}

/** The user chose to stop the run at the cost budget. */
export class BudgetStop extends Error {
  override name = 'BudgetStop'
}

/** Treat round-off near the limit as an exhausted budget. */
export function belowBudget(spent: number, limit: number): boolean {
  const tolerance = 8 * Number.EPSILON * Math.max(Math.abs(spent), Math.abs(limit))
  return limit - spent > tolerance
}

const raiseOption = 'Raise the budget (write the new USD number)'
const stopOption = 'Stop the run'
const raiseTo = /^Raise the budget to \$(\d+(?:\.\d+)?)$/
const noticeKey = (round: number) => `budget-notice.${round}`

/** Twice the spend, rounded up to the cent. The small offset keeps round-off from adding a cent. */
const doubled = (spent: number) => Math.max(1, Math.ceil(spent * 200 - 1e-6)) / 100

/**
 * Compares the spend with the budget before each agent turn. At the budget, the run posts one notice for each budget
 * round and continues. At twice the budget, the run asks the user to raise the budget or to stop. Concurrent checks
 * share one notice and one question. The answers do not go into the decisions of the run, because the agents read those.
 */
export function budgetGate(options: {
  ledger: Ledger
  channel: Channel
  runId: string
  prices: Prices
  log(line: string): void
  /** Precomputed rows that the ledger does not record, for example finished review passes. Their USD counts as spend. */
  extraRows?: () => UsageRow[]
  /** At twice the budget, raise the budget to twice the spend without a question, as in a hotfix run or with standing answers. */
  recommend?: boolean
  /** Stop at the budget without a notice or a question, as in a nested review pass. */
  stopAtBudget?: boolean
}) {
  const { ledger, prices } = options
  const ask = asker(ledger, options.channel, options.runId, options.log, { decisions: false })
  const extra = () => options.extraRows?.() ?? []
  const spent = () => spendOf(ledger, prices).usd + extra().reduce((sum, row) => sum + (row.usd ?? 0), 0)
  const limit = () => budgetState(ledger).limit
  let pending: Promise<void> | undefined

  /** The three most expensive steps by USD. Rows without a price do not show. */
  const costliest = () => {
    const rows = [...usageOf(ledger).agents, ...extra()].flatMap((row) => {
      const price = priceOf(prices, row.model)
      const usd = row.usd ?? (price ? costOf(row.tokens, price) : undefined)
      return usd === undefined ? [] : [{ step: row.step, usd }]
    })
    const top = rows.sort((a, b) => b.usd - a.usd).slice(0, 3)
    return top.length > 0 ? ` The most expensive steps: ${top.map((row) => `${row.step} ${formatUsd(row.usd)}`).join(', ')}.` : ''
  }
  const notify = async (text: string) => {
    const notice = `${text}${costliest()}`
    options.log(`budget notice: ${notice}`)
    // The notice only informs, and the run log has it, so a failed post does not stop the run.
    try {
      await options.channel.notice?.(options.runId, notice)
    } catch (error) {
      options.log(`budget notice failed: ${errorMessage(error)}`)
    }
  }
  const raise = (state: BudgetState, value: number) => {
    ledger.put(budgetKey, { ...state, limit: value, round: state.round + 1 } satisfies BudgetState)
    options.log(`budget raised to ${formatUsd(value)}`)
  }

  const settle = async (): Promise<void> => {
    for (;;) {
      const state = budgetState(ledger)
      const now = spent()
      if (state.limit === undefined || belowBudget(now, state.limit)) return
      const stop = new BudgetStop(`stopped at the cost budget: spent ${formatUsd(now)} of ${formatUsd(state.limit)}`)
      if (options.stopAtBudget) throw stop
      const pause = !belowBudget(now, 2 * state.limit)
      const target = doubled(now)
      if (pause && options.recommend) {
        // A run that takes every recommendation raises the budget, because that is the recommendation.
        raise(state, target)
        await notify(`The run spent about ${formatUsd(now)} of its budget of ${formatUsd(state.limit)}. The run takes every recommendation, so the host raised the budget to ${formatUsd(target)}, and the run continues.`)
        return
      }
      if (!ledger.get(noticeKey(state.round))) {
        const next = options.recommend
          ? 'the host raises the budget to twice the spend, and the run continues'
          : 'the host pauses and asks you to raise the budget or to stop the run'
        await notify(`The run spent about ${formatUsd(now)} of its budget of ${formatUsd(state.limit)}. The run continues. At ${formatUsd(2 * state.limit)}, twice the budget, ${next}.`)
        ledger.put(noticeKey(state.round), true)
      }
      if (!pause) return
      const batch = `budget.${state.round}`
      const recommended = `Raise the budget to $${target.toFixed(2)}`
      const questions: Question[] = [
        {
          id: 'Q1',
          question: `The run spent about ${formatUsd(now)} of its budget of ${formatUsd(state.limit)}. Raise the budget or stop the run?`,
          why: 'The spend is twice the budget or more. The host opens no more agent turns until you answer. To raise the budget to a different value, write a USD number above the spend.',
          options: [recommended, raiseOption, stopOption],
          recommendation: recommended,
          // Spend over the budget is the user's decision (D11).
          level: 'user',
          rule: 'spend',
        },
      ]
      await ask.post(batch, questions)
      const text = ((await ask.wait(batch))[0]?.answer ?? stopOption).trim()
      if (text === stopOption || /^stop\b/i.test(text)) throw stop
      // The recorded option gives the value, so that a resume raises to the value of the question.
      const raised = raiseTo.exec(text) ?? /^\$?\s*(\d+(?:\.\d+)?)$/.exec(text)
      const value = raised ? Number(raised[1]) : Number.NaN
      if (belowBudget(now, value)) {
        raise(state, value)
        return
      }
      options.log(`budget answer ${JSON.stringify(text)} is not a number above the spend, asking again`)
      // The new round asks again, but the user has the notice of this budget already.
      ledger.put(budgetKey, { ...state, round: state.round + 1 } satisfies BudgetState)
      ledger.put(noticeKey(state.round + 1), true)
    }
  }

  return {
    check(): Promise<void> {
      const current = limit()
      if (current === undefined || belowBudget(spent(), current)) return Promise.resolve()
      pending ??= settle().finally(() => {
        pending = undefined
      })
      return pending
    },
    limit,
    spent,
  }
}

function legacyAgent(legacy: LegacyRecord | undefined, agentId: string): AgentUsage | undefined {
  return legacy && Object.hasOwn(legacy.agents, agentId) ? legacy.agents[agentId] : undefined
}

function agentRow(ledger: Ledger, agentId: string, legacy: LegacyRecord | undefined): UsageRow | undefined {
  const agent = ledger.get<AgentUsage>(agentKey(agentId)) ?? legacyAgent(legacy, agentId)
  return agent && { step: agentId, model: agent.model, tokens: agent.tokens }
}

/** The sums of the run. Before the first model call after S2.6, the legacy record gives them. */
function usageSums(ledger: Ledger): UsageSums {
  const sums = ledger.get<UsageSums>(sumsKey)
  if (sums) return sums
  const legacy = ledger.get<LegacyRecord>(legacyKey)
  let models: UsageSums['models'] = []
  for (const agent of Object.values(legacy?.agents ?? {})) models = addModel(models, agent.model, billed(agent.tokens))
  return { total: legacy?.total ?? zeroTokens(), models }
}

function modelAgents(ledger: Ledger): ModelAgents {
  const counts = ledger.get<ModelAgents>(modelAgentsKey)
  if (counts) return counts
  let legacy: ModelAgents = []
  for (const agent of Object.values(ledger.get<LegacyRecord>(legacyKey)?.agents ?? {})) legacy = addCount(legacy, agent.model, 1)
  return legacy
}

/** Adds to the count of a model, and removes a model without agents. */
function addCount(counts: ModelAgents, model: string, delta: number): ModelAgents {
  const known = counts.some((entry) => entry.model === model)
  const next = known ? counts.map((entry) => (entry.model === model ? { model, agents: entry.agents + delta } : entry)) : [...counts, { model, agents: delta }]
  return next.filter((entry) => entry.agents > 0)
}

function addModel(models: UsageSums['models'], model: string, tokens: Tokens): UsageSums['models'] {
  if (!models.some((entry) => entry.model === model)) return [...models, { model, tokens }]
  return models.map((entry) => (entry.model === model ? { model, tokens: addTokens(entry.tokens, tokens) } : entry))
}

/**
 * The tokens of one agent as costOf bills them. costOf bills no plain input when the input is less than the cached and
 * the cache-write tokens, so the sum of a model keeps the input of each agent at that minimum. Then costOf of the sum
 * gives the sum of costOf of the agents.
 */
const billed = (tokens: Tokens): Tokens => ({ ...tokens, input: Math.max(tokens.input, tokens.cached + tokens.cache_write) })

const negate = (tokens: Tokens): Tokens => ({ input: -tokens.input, cached: -tokens.cached, cache_write: -tokens.cache_write, output: -tokens.output })

function computeRecord(ledger: Ledger): ComputeRecord {
  return ledger.get<ComputeRecord>(computeKey) ?? { entries: {} }
}

function budgetState(ledger: Ledger): BudgetState {
  return ledger.get<BudgetState>(budgetKey) ?? { round: 0 }
}

const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0)

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
