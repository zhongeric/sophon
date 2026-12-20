import type { Contracts } from 'nanocode-ts'
import { errorMessage } from './errors.ts'
import type { Ledger } from './ledger.ts'
import type { Channel } from './questions.ts'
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

/**
 * The size of one machine, as the platform rents it. A lease has no vcpu and gib before it starts, and its
 * `usd_per_hour` is its highest price (machineInstance in machines.ts).
 */
export type InstanceSpec = { type: string; vcpu?: number; gib?: number; disk_gb?: number; gpus?: number; usd_per_hour?: number }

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
const computePrefix = 'compute:'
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

/** USD for each hour of each instance type, from MACHINE_PRICES (CD5 of docs/specs/campaign-workflow.md). */
export type MachinePrices = Record<string, number>

/** Reads MACHINE_PRICES. An invalid setting stops the run, also without a budget. */
export function parseMachinePrices(setting: string | undefined): MachinePrices {
  if (setting === undefined || setting.trim() === '') return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(setting)
  } catch (error) {
    throw new StopError(`MACHINE_PRICES is not valid JSON: ${(error as Error).message}`)
  }
  if (!isObject(parsed)) throw new StopError('MACHINE_PRICES must be a JSON object of instance types')
  const prices: MachinePrices = {}
  for (const [type, usd] of Object.entries(parsed)) {
    if (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0) throw new StopError(`MACHINE_PRICES: ${type} must be a non-negative number of USD for each hour`)
    prices[type] = usd
  }
  return prices
}

/**
 * The USD of the compute rows, and the instance types without a price. A row on the local machine costs nothing. A
 * type that MACHINE_PRICES does not have takes the `usd_per_hour` of its instance, when it has one.
 */
export function machineCostOf(rows: ComputeRow[], prices: MachinePrices): { usd: number; unpriced: string[] } {
  let usd = 0
  const unpriced = new Set<string>()
  for (const row of rows) {
    if (row.instance === null) continue
    const price = Object.hasOwn(prices, row.instance.type) ? prices[row.instance.type] : row.instance.usd_per_hour
    if (price === undefined) unpriced.add(row.instance.type)
    else usd += (row.seconds / 3600) * price
  }
  return { usd, unpriced: [...unpriced].sort() }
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
  if (ledger.keys) {
    const id = computePrefix + key
    if (!ledger.get(id)) ledger.put(id, { step, instance, startedAt: at })
    return
  }
  ledger.put(computeKey, { entries: { ...record.entries, [key]: { step, instance, startedAt: at } } } satisfies ComputeRecord)
}

/** Records the end of a metered command. The first end stays, so that a replay does not add seconds. */
export function finishCompute(ledger: Ledger, key: string, at = Date.now()): void {
  const record = computeRecord(ledger)
  const id = computePrefix + key
  const entry = (ledger.keys ? ledger.get<ComputeEntry>(id) : undefined) ?? record.entries[key]
  if (!entry || entry.endedAt !== undefined) return
  if (ledger.keys) return ledger.put(id, { ...entry, endedAt: at })
  ledger.put(computeKey, { entries: { ...record.entries, [key]: { ...entry, endedAt: at } } } satisfies ComputeRecord)
}

/** Include commands from legacy snapshots, with any later per-command updates taking precedence. */
export function computeEntries(ledger: Ledger): ComputeEntry[] {
  const entries = { ...computeRecord(ledger).entries }
  for (const id of ledger.keys?.() ?? []) {
    if (!id.startsWith(computePrefix)) continue
    const entry = ledger.get<ComputeEntry>(id)
    if (entry) entries[id.slice(computePrefix.length)] = entry
  }
  return Object.values(entries)
}

/** The compute rows of the run. An entry without an end counts until `now`, because its container still runs. */
export function computeOf(ledger: Ledger, now = Date.now()): ComputeRow[] {
  return computeEntries(ledger).map((entry) => ({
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
 * containers, with their USD when `machinePrices` has a price. Without compute rows, the section has only the model
 * table. The budget compares only the model cost.
 */
export function usageSection(
  rows: UsageRow[],
  prices: Prices,
  budget?: { limit: number; spent: number },
  compute?: ComputeRow[],
  machinePrices: MachinePrices = {},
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
    ...(compute && compute.length > 0 ? computeTable(compute, machinePrices) : []),
    ...(budget ? ['', `Budget: ${formatUsd(budget.limit)}. Spent: ${formatUsd(budget.spent)}.`] : []),
  ]
}

function computeTable(rows: ComputeRow[], prices: MachinePrices): string[] {
  const seconds = Math.round(rows.reduce((sum, row) => sum + row.seconds, 0))
  if (Object.keys(prices).length === 0 && !rows.some((row) => row.instance?.usd_per_hour !== undefined)) {
    const lines = rows.map((row) => `| ${row.step} | ${row.instance?.type ?? 'local'} | ${Math.round(row.seconds)} |`)
    return ['', '| Step | Instance | Seconds |', '| --- | --- | ---: |', ...lines, `| **Total** |  | ${seconds} |`]
  }
  const lines = rows.map((row) => {
    const { usd, unpriced } = machineCostOf([row], prices)
    const shown = row.instance === null ? '-' : unpriced.length > 0 ? 'no price' : formatUsd(usd)
    return `| ${row.step} | ${row.instance?.type ?? 'local'} | ${Math.round(row.seconds)} | ${shown} |`
  })
  const total = machineCostOf(rows, prices)
  const missing = total.unpriced.length > 0 ? ` (no price: ${total.unpriced.join(', ')})` : ''
  return ['', '| Step | Instance | Seconds | USD |', '| --- | --- | ---: | ---: |', ...lines, `| **Total** |  | ${seconds} | ${formatUsd(total.usd)}${missing} |`]
}

const tableRow = (step: string, model: string, tokens: Tokens, usd: string) =>
  `| ${step} | ${model} | ${tokens.input} | ${tokens.cached} | ${tokens.cache_write} | ${tokens.output} | ${usd} |`

/**
 * The budget of the run, kept in the ledger. `override` comes from the current invocation, for example --budget on a
 * resume, and always replaces the budget. `recorded` comes from the recorded input. It replaces the budget only when
 * it is not the last recorded value, so that a resume without a new value keeps the recorded budget, or the last raise
 * of a run from before D23.
 */
export function resolveBudget(ledger: Ledger, recorded: number | undefined, override?: number): number | undefined {
  const state = budgetState(ledger)
  const value = override ?? (recorded === state.given ? undefined : recorded)
  if (value === undefined) return state.limit
  if (value === state.limit && recorded === state.given) return value
  // A new round, so that the notices of the new budget post again.
  ledger.put(budgetKey, { limit: value, given: recorded, round: state.round + 1 } satisfies BudgetState)
  return value
}

/** Removes the limit. A later budget starts a new round, with its own notices. */
export function clearBudget(ledger: Ledger): void {
  const state = budgetState(ledger)
  if (state.limit !== undefined) ledger.put(budgetKey, { round: state.round + 1 } satisfies BudgetState)
}

/** Treat round-off near the limit as an exhausted budget. */
export function belowBudget(spent: number, limit: number): boolean {
  const tolerance = 8 * Number.EPSILON * Math.max(Math.abs(spent), Math.abs(limit))
  return limit - spent > tolerance
}

/** The key of the notice at `multiple` times the budget of a round. The notice at the budget keeps its key from before D23. */
const noticeKey = (round: number, multiple: number) => (multiple === 1 ? `budget-notice.${round}` : `budget-notice.${round}.x${multiple}`)

/**
 * Compares the spend with the budget before each agent turn. The budget is a guideline (D23): the gate never pauses,
 * asks or stops the run. It posts one notice when the spend gets to the budget, and one more at each doubling: two, four
 * and eight times the budget, and so on. Concurrent checks share one notice.
 */
export function budgetGate(options: {
  ledger: Ledger
  channel: Channel
  runId: string
  prices: Prices
  log(line: string): void
  /** Precomputed rows that the ledger does not record, for example finished review passes. Their USD counts as spend. */
  extraRows?: () => UsageRow[]
}) {
  const { ledger, prices } = options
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
  /** The largest power of two that the spend gets to, as a multiple of the limit, or 0 below the limit. */
  const multipleOf = (now: number, limit: number) => {
    if (belowBudget(now, limit)) return 0
    let multiple = 1
    while (!belowBudget(now, 2 * multiple * limit) && multiple < 2 ** 30) multiple *= 2
    return multiple
  }

  const settle = async (): Promise<void> => {
    const state = budgetState(ledger)
    const now = spent()
    if (state.limit === undefined) return
    const multiple = multipleOf(now, state.limit)
    if (multiple === 0 || ledger.get(noticeKey(state.round, multiple))) return
    const notice = `The run spent about ${formatUsd(now)} of its budget of ${formatUsd(state.limit)}. The budget is a guideline, so the run continues to its end. The next notice comes at ${formatUsd(2 * multiple * state.limit)}.${costliest()}`
    options.log(`budget notice: ${notice}`)
    // The notice only informs, and the run log has it, so a failed post does not stop the run.
    try {
      await options.channel.notice?.(options.runId, notice)
    } catch (error) {
      options.log(`budget notice failed: ${errorMessage(error)}`)
    }
    // A notice at a higher multiple also covers the notices below it, so that a resume posts no old notice.
    for (let each = 1; each <= multiple; each *= 2) ledger.put(noticeKey(state.round, each), true)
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
