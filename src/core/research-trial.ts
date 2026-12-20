import { artifactId } from './artifacts.ts'
import { StopError } from './stop.ts'
import { computeOf, costOf, machineCostOf, priceOf, usageOf, type ModelPrice, type Tokens } from './usage.ts'
import type { ResearchDeps, ResearchInput } from './workflows/research.ts'

const modes = ['resume', 'fresh', 'metrics', 'clean'] as const
type Assignment = { case_id: string; assignment: string; mode: typeof modes[number] }

export type TrialCase = Assignment & {
  hypothesis: string
  prereg: string
  head: string
  recall: number
  threshold: number
  status: 'assigned' | 'blocked' | 'failed' | 'passed'
  retry_recall: number | null
  retry_head: string | null
  usd: number | null
  model_usd: number | null
  compute_usd: number | null
  tokens: number
  reproduction: boolean | null
  reproduction_artifact: string | null
  reason: string
}

export type TrialReceipt = {
  version: 1
  experiment: string
  seed: string
  run: string
  base: string
  model: string
  cases: TrialCase[]
}

const digest = (parts: string[]) => artifactId(new TextEncoder().encode(JSON.stringify(parts)))

/** The frozen question gets the same arm across reruns. Four divides sixteen exactly. */
export async function trialAssignment(experiment: string, seed: string, hypothesis: string, prereg: string): Promise<Assignment> {
  const case_id = await digest([hypothesis, prereg])
  const assignment = await digest([experiment, seed, case_id])
  return { case_id, assignment, mode: modes[parseInt(assignment[0]!, 16) % 4]! }
}

type Start = { tokens: Tokens; compute: number }
type TrialState = {
  receipt: TrialReceipt
  price: ModelPrice | null
  machines: Record<string, number>
  starts: Record<string, Start>
}

const key = 'research.trial'

function save(deps: ResearchDeps, state: TrialState) {
  deps.ledger.put(key, state)
  deps.files.write('trial.json', JSON.stringify(state.receipt, null, 2) + '\n')
}

/** Pin the experiment and pricing on first entry, then rematerialize the same receipt on resume. */
export function openTrial(deps: ResearchDeps, input: ResearchInput) {
  const trial = deps.domain.config.calibration_trial
  const prior = deps.ledger.get<TrialState>(key)
  if (!trial && !prior) return
  const model = input.models.builder.model
  if (!trial || (prior && (prior.receipt.experiment !== trial.id || prior.receipt.seed !== trial.seed ||
    prior.receipt.model !== model || prior.receipt.run !== input.runId || prior.receipt.base !== input.base)))
    throw new StopError('the retry trial changed on resume')
  save(deps, prior ?? {
    receipt: { version: 1, experiment: trial.id, seed: trial.seed, run: input.runId, base: input.base, model, cases: [] },
    price: priceOf(deps.prices ?? {}, model) ?? null,
    machines: deps.machinePrices ?? {},
    starts: {},
  })
}

/** Save the allocation and opening meters before the first mode-specific action, including a clean refusal. */
export async function assignTrial(deps: ResearchDeps, source: Pick<TrialCase, 'hypothesis' | 'prereg' | 'head' | 'recall' | 'threshold'>) {
  const state = deps.ledger.get<TrialState>(key)!
  const { receipt } = state
  const allocation = await trialAssignment(receipt.experiment, receipt.seed, source.hypothesis, source.prereg)
  const existing = receipt.cases.find(item => item.hypothesis === source.hypothesis)
  if (existing) {
    if (existing.assignment !== allocation.assignment || existing.head !== source.head || existing.recall !== source.recall ||
      existing.threshold !== source.threshold) throw new StopError('the assigned calibration changed on resume')
    return existing.mode
  }
  receipt.cases.push({
    ...source, ...allocation, status: 'assigned', retry_recall: null, retry_head: null, reason: '',
    usd: null, model_usd: null, compute_usd: null, tokens: 0, reproduction: null, reproduction_artifact: null,
  })
  state.starts[source.hypothesis] = { tokens: usageOf(deps.ledger).total, compute: computeOf(deps.ledger).length }
  save(deps, state)
  return allocation.mode
}

/** Only the single builder and the calibration jobs run during this interval. Later vet and review costs are excluded. */
export function endTrial(deps: ResearchDeps, hypothesis: string, reason: string, retry?: { pass: boolean; recall: number | null; head: string }) {
  if (!deps.domain.config.calibration_trial) return
  const state = deps.ledger.get<TrialState>(key)!
  const item = state.receipt.cases.find(row => row.hypothesis === hypothesis)
  if (item?.status !== 'assigned') return
  const start = state.starts[hypothesis]!
  const now = usageOf(deps.ledger).total
  const tokens = {
    input: now.input - start.tokens.input,
    output: now.output - start.tokens.output,
    cached: now.cached - start.tokens.cached,
    cache_write: now.cache_write - start.tokens.cache_write,
  }
  const rows = computeOf(deps.ledger).slice(start.compute)
  const compute = machineCostOf(rows, state.machines)
  item.tokens = tokens.input + tokens.output
  item.model_usd = state.price ? costOf(tokens, state.price) : null
  item.compute_usd = compute.unpriced.length ? null : compute.usd
  item.usd = item.model_usd === null || item.compute_usd === null ? null : item.model_usd + item.compute_usd
  item.retry_head = retry?.head ?? null
  item.retry_recall = retry?.recall ?? null
  item.status = retry ? (retry.pass ? 'passed' : 'failed') : 'blocked'
  item.reason = reason
  save(deps, state)
}

/** Never credit reproduction of a different calibration, nor hide a previous mismatch. */
export function trialReproduction(deps: ResearchDeps, hypothesis: string, same: boolean, result: { pass: boolean; artifact: string }) {
  if (!deps.domain.config.calibration_trial) return
  const state = deps.ledger.get<TrialState>(key)!
  const item = state.receipt.cases.find(row => row.hypothesis === hypothesis)
  if (item?.status !== 'passed' || !same || item.reproduction === false) return
  item.reproduction = result.pass
  item.reproduction_artifact = result.artifact
  save(deps, state)
}
