import { artifactId } from './artifacts.ts'
import { errorMessage } from './errors.ts'
import { acceptanceConfidence, acceptancePasses } from './ladder.ts'

/** Cost units are positive integers. Each price is an upper bound for one host operation. */
export type SearchPlan = {
  base: string
  reference: number
  margin: number
  width: number
  waves: number
  policy: 'serial' | 'fixed' | 'adaptive'
  confirmations: number
  budget: number
  costs: { proposal: number; screen: number; confirmation: number; replay: number }
  sharing?: 'shared' | 'isolated' | 'periodic'
  shareEvery?: number
  patience?: number
  restarts?: number
  cache?: boolean
  narrow?: boolean
}

type Proposal = { artifact: string; technique?: string }
type Request = { wave: number; slot: number; base: string; target: number }

/** A proposer sees only its parent and numeric goal. The host owns both data partitions and the replay registry. */
export type SearchHost = {
  propose(request: Request): Promise<Proposal>
  screen(artifact: string): Promise<number>
  confirm(artifact: string, batch: string): Promise<number[]>
  replay?(name: string, base: string): Promise<string>
}

type Trial = Request & { source: 'proposal' | 'replay'; artifact?: string; technique?: string; score?: number; error?: string; cached?: boolean }
type Transfer = { technique: string; accepted: boolean; checks: { base: string; before: number; after: number }[]; error?: string }
type Evidence = { key: string; samples: number[]; lower?: number; passed: boolean; error?: string }
type Confirmation = { artifact: string; confidence: number; checks: Evidence[]; passed: boolean }
type Candidate = { artifact: string; score: number }
export type SearchResult = {
  widths: number[]
  spent: number
  exploratory: string
  verified: string | null
  trials: Trial[]
  transfers: Transfer[]
  confirmations: Confirmation[]
  stop: 'waves' | 'budget' | 'plateau'
  stats: { screens: number; cacheHits: number; savedCredits: number; interrupted: number; restarts: number; exchanges: number }
}

type Pending =
  | { kind: 'wave'; requests: Request[] }
  | { kind: 'transfer'; technique: string }
  | { kind: 'replay'; trial: Trial }
  | { kind: 'confirmation'; index: number; key: string }

type State = {
  version: 1
  identity: string
  contract: string
  phase: 'search' | 'confirm' | 'done'
  result: SearchResult
  width: number
  stalls: number
  lanes: Candidate[]
  leader: Candidate
  best: number
  cache: [string, number][]
  active?: { first: number; previous: number }
  pending?: Pending
}

export type RelayCheckpoint = State & { seal: string }

/** Give each run one writer. A save must replace the whole private snapshot durably before returning. */
export type RelayJournal = {
  identity: string
  load(): Promise<RelayCheckpoint | undefined>
  save(state: RelayCheckpoint): Promise<void>
}

function validate(plan: SearchPlan) {
  const { budget, costs, width, waves, confirmations, margin, reference, policy, sharing, patience, restarts, shareEvery } = plan
  for (const n of [budget, width, waves, confirmations, costs.proposal, costs.screen, costs.replay, costs.confirmation])
    if (!Number.isSafeInteger(n) || n < 1) throw new Error('use positive integer costs, counts and budget')
  if (!['serial', 'fixed', 'adaptive'].includes(policy) || width > 128 || confirmations > 10000)
    throw new Error('invalid policy or search limits')
  if (sharing !== undefined && !['shared', 'isolated', 'periodic'].includes(sharing)) throw new Error('invalid sharing policy')
  if (sharing === 'periodic' ? !Number.isSafeInteger(shareEvery) || shareEvery! < 1 : shareEvery !== undefined)
    throw new Error('only periodic sharing takes a positive shareEvery interval')
  if (patience !== undefined && (!Number.isSafeInteger(patience) || patience < 1))
    throw new Error('patience must be a positive number of waves')
  if (restarts !== undefined && (!Number.isSafeInteger(restarts) || restarts < 0 || (restarts > 0 && !patience)))
    throw new Error('restarts must be a nonnegative integer and need patience')
  for (const flag of [plan.cache, plan.narrow])
    if (flag !== undefined && typeof flag !== 'boolean') throw new Error('cache and narrow must be booleans')
  if (!Number.isFinite(margin) || !Number.isFinite(reference) || !Number.isFinite(reference + margin) || reference + margin <= reference)
    throw new Error('invalid margin or reference')
  artifact(plan.base)
  if (budget < 2 * confirmations * costs.confirmation + costs.proposal + costs.screen)
    throw new Error('reserve two independent checks for every finalist and at least one proposal')
}

function number(value: number) {
  if (!Number.isFinite(value)) throw new Error('expected a finite score')
  return value
}

function artifact(value: string) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('missing artifact')
  return value
}

// The digest detects a changed snapshot. The adapter must keep the journal outside every worker workspace.
async function digest(value: unknown) {
  const text = JSON.stringify(value, (_, v) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v
    return Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]]))
  })
  return artifactId(new TextEncoder().encode(text))
}

/** Verify the whole snapshot and its experiment identity before resuming or exporting evidence. */
export async function verifyRelayCheckpoint(checkpoint: RelayCheckpoint, plan: SearchPlan, transferBases: readonly string[], identity: string) {
  validate(plan)
  const { seal, ...state } = checkpoint
  if (state.version !== 1 || !identity.trim() || state.identity !== identity || state.contract !== await digest([plan, transferBases]))
    throw new Error('relay checkpoint does not match this plan, transfer bases or environment')
  if (seal !== await digest(state)) throw new Error('relay checkpoint integrity check failed')
}

function initial(plan: SearchPlan, identity: string, contract: string): State {
  const base = { artifact: plan.base, score: plan.reference }
  return {
    version: 1, identity, contract, phase: 'search', stalls: 0, cache: [],
    width: plan.policy === 'serial' ? 1 : plan.width,
    lanes: Array(plan.width).fill(base), leader: base, best: plan.reference,
    result: {
      widths: [], spent: 0, exploratory: plan.base, verified: null, trials: [], transfers: [], confirmations: [], stop: 'waves',
      stats: { screens: 0, cacheHits: 0, savedCredits: 0, interrupted: 0, restarts: 0, exchanges: 0 },
    },
  }
}

async function restore(plan: SearchPlan, bases: readonly string[], journal?: RelayJournal): Promise<State> {
  if (!journal) return initial(plan, '', '')
  if (!journal.identity.trim()) throw new Error('missing relay journal identity')
  const saved = await journal.load()
  if (saved === undefined) return initial(plan, journal.identity, await digest([plan, bases]))
  const copy = structuredClone(saved)
  await verifyRelayCheckpoint(copy, plan, bases, journal.identity)
  const { seal, ...state } = copy
  return state
}

function recordCheck(result: SearchResult, index: number, evidence: Evidence) {
  const finalist = result.confirmations[index]!
  finalist.checks.push(evidence)
  finalist.passed = finalist.checks.length === 2 && finalist.checks.every(check => check.passed)
  if (finalist.passed) result.verified ??= finalist.artifact
}

/** A crash can happen after a call but before its result is durable. Never spend twice or reopen a batch. */
function recover(state: State) {
  const { result, pending } = state
  if (!pending) return
  const error = 'interrupted before the host saved the result'
  result.stats.interrupted++
  switch (pending.kind) {
    case 'wave':
      for (const request of pending.requests) result.trials.push({ ...request, source: 'proposal', error })
      break
    case 'transfer':
      result.transfers.push({ technique: pending.technique, accepted: false, checks: [], error })
      break
    case 'replay':
      result.trials.push({ ...pending.trial, error })
      break
    case 'confirmation':
      recordCheck(result, pending.index, { key: pending.key, passed: false, samples: [], error })
      break
  }
  delete state.pending
}

function rank(result: SearchResult, plan: SearchPlan): Confirmation[] {
  const finalists = new Map<string, number>()
  for (const { artifact, score } of result.trials) {
    if (!artifact || artifact === plan.base || score === undefined || score < plan.reference + plan.margin) continue
    if (!finalists.has(artifact)) finalists.set(artifact, score)
  }
  const confidence = acceptanceConfidence(plan.confirmations)
  return [...finalists].sort((a, b) => b[1] - a[1]).slice(0, plan.confirmations)
    .map(([artifact]) => ({ artifact, confidence, checks: [], passed: false }))
}

async function confirm(plan: SearchPlan, host: SearchHost, candidate: string, key: string): Promise<Evidence> {
  const evidence: Evidence = { key, samples: [], passed: false }
  try {
    const scores = await host.confirm(candidate, key)
    if (!Array.isArray(scores) || scores.length < 2) throw new Error('a noisy score needs repeats')
    evidence.samples = [...scores].map(number)
    const verdict = acceptancePasses(evidence.samples.map(objective => ({ objective, constraints: {} })), plan.reference,
      plan.confirmations, { name: 'score', goal: 'max', margin: plan.margin }, [])
    evidence.lower = number(verdict.bounds.score!)
    evidence.passed = verdict.passed
  } catch {
    // A host exception may contain private inputs or individual measurements.
    evidence.error = 'confirmation failed or returned invalid measurements'
  }
  return evidence
}

/** Fix the number of possible finalists before search. No confirmation data returns to the workers. */
export async function search(input: SearchPlan, host: SearchHost, transferBases: readonly string[] = [], journal?: RelayJournal): Promise<SearchResult> {
  const plan = structuredClone(input)
  validate(plan)
  const { costs, policy, waves, margin, reference, sharing = 'shared' } = plan
  const bases = [...new Set(transferBases.map(artifact))]
  const state = await restore(plan, [...transferBases], journal)
  if (state.phase === 'done') return state.result
  recover(state)
  const { result } = state
  const { stats } = result
  const limit = plan.budget - 2 * plan.confirmations * costs.confirmation
  const price = costs.proposal + costs.screen
  const cache = new Map(state.cache)
  const inflight = new Map<string, Promise<number>>()
  const save = async () => {
    if (!journal) return
    state.cache = [...cache]
    const copy = structuredClone(state)
    await journal.save({ ...copy, seal: await digest(copy) })
  }
  const begin = async (pending: Pending, charge: number) => {
    result.spent += charge
    state.pending = pending
    await save()
  }
  const finish = async () => {
    delete state.pending
    await save()
  }

  const measure = async (raw: string) => {
    try {
      return number(await host.screen(raw))
    } catch {
      throw new Error('screen failed or returned an invalid score')
    }
  }
  // Only deterministic screens may share work. A cache hit releases its reserved screen cost.
  const screen = async (raw: string, trial?: Trial): Promise<number> => {
    if (plan.cache) {
      const existing = cache.get(raw) ?? inflight.get(raw)
      if (existing !== undefined) {
        if (trial) trial.cached = true
        stats.cacheHits++
        stats.savedCredits += costs.screen
        result.spent -= costs.screen
        return existing
      }
    }
    stats.screens++
    const measured = measure(raw)
    if (!plan.cache) return measured
    inflight.set(raw, measured)
    try {
      const score = await measured
      cache.set(raw, score)
      return score
    } finally {
      inflight.delete(raw)
    }
  }

  const promote = (trial: Trial) => {
    result.trials.push(trial)
    const { artifact, score, slot } = trial
    if (!artifact || artifact === plan.base || score === undefined || score < reference + margin) return
    const candidate = { artifact, score }
    if (score > state.best) {
      state.best = score
      result.exploratory = artifact
    }
    if (score > state.leader.score) state.leader = candidate
    if (trial.source === 'proposal' && score > state.lanes[slot]!.score) state.lanes[slot] = candidate
  }

  const qualify = async (technique: string, parent: string, available: number) => {
    const other = bases.filter(base => base !== parent)
    if (!host.replay || other.length < 2 || result.transfers.some(row => row.technique === technique)) return
    const charge = other.length * (costs.replay + 2 * costs.screen)
    if (charge > available) return
    await begin({ kind: 'transfer', technique }, charge)
    const row: Transfer = { technique, accepted: false, checks: [] }
    try {
      for (const base of other) {
        const before = await screen(base)
        const changed = artifact(await host.replay(technique, base))
        const after = await screen(changed)
        row.checks.push({ base, before, after })
      }
      row.accepted = row.checks.every(check => check.after > check.before && check.after >= check.before + margin)
    } catch {
      row.error = 'transfer check failed'
    }
    result.transfers.push(row)
    await finish()
  }

  const wave = async (index: number, count: number) => {
    const requests = Array.from({ length: count }, (_, slot): Request => {
      const parent = sharing === 'shared' ? state.leader : state.lanes[slot]!
      const target = Math.min(Number.MAX_VALUE, parent.score + margin * 2 ** (slot % 3))
      return { wave: index, slot, base: parent.artifact, target }
    })
    state.active = { first: result.trials.length, previous: state.leader.score }
    result.widths.push(count)
    await begin({ kind: 'wave', requests }, count * price)
    const trials = await Promise.all(requests.map(async (request): Promise<Trial> => {
      const trial: Trial = { ...request, source: 'proposal' }
      try {
        const next = await host.propose({ ...request })
        trial.artifact = artifact(next.artifact)
        if (next.technique) trial.technique = artifact(next.technique)
        trial.score = await screen(trial.artifact, trial)
      } catch (error) {
        trial.error = error instanceof Error || typeof error === 'string' ? errorMessage(error) : 'proposal failed'
      }
      return trial
    }))
    // Slot order gives deterministic ties even when the workers finish in another order.
    for (const trial of trials) promote(trial)
    await finish()
  }

  const narrow = plan.narrow ?? (policy === 'adaptive' && waves > 1)
  while (state.phase === 'search') {
    if (!state.active) {
      const index = result.widths.length
      if (index === waves) break
      const remaining = Math.floor((limit - result.spent) / price)
      if (!remaining) {
        result.stop = 'budget'
        break
      }
      let count = Math.min(state.width, remaining)
      if (narrow && index === waves - 1) count = 1
      else if (plan.narrow && count > 1 && count === remaining) count--
      await wave(index, count)
    }
    const { first, previous } = state.active!
    const index = result.widths.length - 1
    const trials = result.trials.slice(first)
    const exchange = sharing === 'periodic' && (index + 1) % plan.shareEvery! === 0
    if ((sharing === 'shared' || exchange) && host.replay && !trials.some(t => t.source === 'replay')) {
      const keep = plan.narrow && index + 1 < waves ? price : 0
      const available = () => limit - result.spent - keep
      for (const trial of trials) {
        if (trial.technique && trial.score !== undefined && trial.score >= previous + margin)
          await qualify(trial.technique, trial.base, available())
      }
      const portable = result.transfers.filter(row => row.accepted)
      const technique = portable[index % portable.length]?.technique
      const charge = costs.replay + costs.screen
      if (technique && charge <= available()) {
        const trial: Trial = {
          source: 'replay', wave: index, slot: trials.length, base: state.leader.artifact,
          target: Math.min(Number.MAX_VALUE, state.leader.score + margin), technique,
        }
        await begin({ kind: 'replay', trial }, charge)
        try {
          trial.artifact = artifact(await host.replay(technique, trial.base))
          trial.score = await screen(trial.artifact, trial)
        } catch {
          trial.error = 'replay failed'
        }
        promote(trial)
        await finish()
      }
    }
    if (exchange) {
      stats.exchanges++
      state.lanes.fill(state.leader)
    }

    const gain = state.leader.score > previous && state.leader.score >= previous + margin
    if (policy === 'adaptive') state.width = gain ? Math.ceil(state.width / 2) : plan.width
    if (gain) state.stalls = 0
    else if (result.trials.slice(first).some(trial => trial.score !== undefined)) state.stalls++
    delete state.active
    if (plan.patience && state.stalls >= plan.patience && index + 1 < waves && limit - result.spent >= price) {
      if (stats.restarts >= (plan.restarts ?? 0)) {
        result.stop = 'plateau'
        break
      }
      stats.restarts++
      state.stalls = 0
      state.leader = { artifact: plan.base, score: reference }
      state.lanes.fill(state.leader)
      state.width = policy === 'serial' ? 1 : plan.width
    }
  }

  if (state.phase === 'search') {
    result.confirmations = rank(result, plan)
    state.phase = 'confirm'
    await save()
  }
  for (const [index, finalist] of result.confirmations.entries()) {
    while (finalist.checks.length < 2) {
      const key = 'finalist-' + index + '-batch-' + finalist.checks.length
      await begin({ kind: 'confirmation', index, key }, costs.confirmation)
      recordCheck(result, index, await confirm(plan, host, finalist.artifact, key))
      await finish()
    }
  }
  state.phase = 'done'
  await save()
  return result
}
