import { acceptanceConfidence, acceptancePasses } from './ladder.ts'
import { errorMessage } from './errors.ts'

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

type Trial = Request & { source: 'proposal' | 'replay'; artifact?: string; technique?: string; score?: number; error?: string }
type Transfer = { technique: string; accepted: boolean; checks: { base: string; before: number; after: number }[]; error?: string }
type Evidence = { key: string; samples: number[]; lower?: number; passed: boolean; error?: string }
type Confirmation = { artifact: string; confidence: number; checks: Evidence[]; passed: boolean }
export type SearchResult = {
  widths: number[]
  spent: number
  exploratory: string
  verified: string | null
  trials: Trial[]
  transfers: Transfer[]
  confirmations: Confirmation[]
}

function validate(plan: SearchPlan) {
  const { budget, costs, width, waves, confirmations, margin, reference, policy } = plan
  for (const n of [budget, width, waves, confirmations, costs.proposal, costs.screen, costs.replay, costs.confirmation])
    if (!Number.isSafeInteger(n) || n < 1) throw new Error('use positive integer costs, counts and budget')
  if (!['serial', 'fixed', 'adaptive'].includes(policy) || width > 128 || confirmations > 10000)
    throw new Error('invalid policy or search limits')
  if (!(margin > 0) || !Number.isFinite(margin) || !Number.isFinite(reference) || !plan.base.trim())
    throw new Error('invalid margin, reference or base')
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

/** Fix the number of possible finalists before search. No confirmation data returns to the workers. */
export async function search(input: SearchPlan, host: SearchHost, transferBases: readonly string[] = []): Promise<SearchResult> {
  const plan = structuredClone(input)
  validate(plan)
  const { costs, policy, waves, margin, reference } = plan
  const bases = [...new Set(transferBases)]
  const result: SearchResult = { widths: [], spent: 0, exploratory: plan.base, verified: null, trials: [], transfers: [], confirmations: [] }
  const limit = plan.budget - 2 * plan.confirmations * costs.confirmation
  const reserve = (cost: number) => {
    if (cost > limit - result.spent) return false
    result.spent += cost
    return true
  }

  let best = reference
  let width = policy === 'serial' ? 1 : plan.width
  const tested = new Set<string>()
  const portable: string[] = []
  const finalists = new Map<string, number>()
  const promote = (trial: Trial) => {
    result.trials.push(trial)
    const { score, artifact } = trial
    if (score === undefined || !artifact || artifact === plan.base || score < reference + margin) return
    if (!finalists.has(artifact)) finalists.set(artifact, score)
    if (score > best) {
      best = score
      result.exploratory = artifact
    }
  }

  // A technique is a name in a trusted host registry. A proposed script is never executed.
  const qualify = async (technique: string, parent: string) => {
    const other = bases.filter(base => base !== parent)
    if (!host.replay || tested.has(technique) || other.length < 2) return
    if (!reserve(other.length * (costs.replay + 2 * costs.screen))) return
    tested.add(technique)
    const row: Transfer = { technique, accepted: false, checks: [] }
    result.transfers.push(row)
    try {
      for (const base of other) {
        const before = number(await host.screen(base))
        const changed = artifact(await host.replay(technique, base))
        const after = number(await host.screen(changed))
        row.checks.push({ base, before, after })
      }
      row.accepted = row.checks.every(check => check.after >= check.before + margin)
      if (row.accepted) portable.push(technique)
    } catch (error) {
      row.error = errorMessage(error)
    }
  }

  for (let wave = 0; wave < waves; wave++) {
    const previous = best
    const count = Math.min(width, Math.floor((limit - result.spent) / (costs.proposal + costs.screen)))
    if (!count) break
    result.widths.push(count)
    // Reserve the whole wave before dispatch. Every slot starts on the same immutable parent.
    reserve(count * (costs.proposal + costs.screen))
    const trials = await Promise.all(Array.from({ length: count }, async (_, slot): Promise<Trial> => {
      const request = { wave, slot, base: result.exploratory, target: best + margin * 2 ** (slot % 3) }
      const trial: Trial = { ...request, source: 'proposal' }
      try {
        const next = await host.propose(request)
        trial.artifact = artifact(next.artifact)
        trial.score = number(await host.screen(trial.artifact))
        if (next.technique) trial.technique = next.technique
      } catch (error) {
        trial.error = errorMessage(error)
      }
      return trial
    }))
    // Slot order gives deterministic ties even when the workers finish in another order.
    for (const trial of trials) promote(trial)
    for (const trial of trials) {
      if (trial.technique && trial.score !== undefined && trial.score >= previous + margin)
        await qualify(trial.technique, trial.base)
    }
    const technique = portable[wave % portable.length]
    if (technique && host.replay && reserve(costs.replay + costs.screen)) {
      const trial: Trial = { source: 'replay', wave, slot: count, base: result.exploratory, target: best + margin, technique }
      try {
        trial.artifact = artifact(await host.replay(technique, trial.base))
        trial.score = number(await host.screen(trial.artifact))
      } catch (error) {
        trial.error = errorMessage(error)
      }
      promote(trial)
    }
    if (policy === 'adaptive') {
      // Consolidate after a gain. Reopen exploration on a stall, then finish with one worker.
      width = wave + 2 === waves ? 1 : best >= previous + margin ? Math.ceil(width / 2) : plan.width
    }
  }

  const ranked = [...finalists].sort((a, b) => b[1] - a[1]).slice(0, plan.confirmations)
  for (const [index, [candidate]] of ranked.entries()) {
    const checks: Evidence[] = []
    for (let i = 0; i < 2; i++) {
      const key = 'finalist-' + index + '-batch-' + i
      const evidence: Evidence = { key, samples: [], passed: false }
      result.spent += costs.confirmation
      try {
        const scores = [...await host.confirm(candidate, key)]
        if (scores.length < 2) throw new Error('a noisy score needs repeats')
        evidence.samples = scores.map(number)
        const verdict = acceptancePasses(scores.map(objective => ({ objective, constraints: {} })), reference, plan.confirmations,
          { name: 'score', goal: 'max', margin }, [])
        evidence.lower = number(verdict.bounds.score!)
        evidence.passed = verdict.passed
      } catch (error) {
        evidence.error = errorMessage(error)
      }
      checks.push(evidence)
    }
    const passed = checks.every(check => check.passed)
    result.confirmations.push({ artifact: candidate, confidence: acceptanceConfidence(plan.confirmations), checks, passed })
    if (passed) result.verified ??= candidate
  }
  return result
}
