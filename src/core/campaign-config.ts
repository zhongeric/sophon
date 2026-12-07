import type { RepoConfig } from './checks.ts'
import { command, egressList, failAt, isObject, nonEmptyString, object, placeholders, relativePath, type Fail } from './config-fields.ts'
import { overlap } from './plan.ts'

/** A constraint on one value of a tier result: the estimate must be at most `max`, or at least `min`. */
export type CampaignConstraint = { name: string; max: number } | { name: string; min: number }

/**
 * One rung of the ladder (section 5 of docs/specs/campaign-workflow.md). Only the last tier, the acceptance tier, can
 * have a holdout, and then also a limit of `queries`.
 */
export type CampaignTier = { name: string; command: string; repeats: number; machine?: string; holdout?: string; queries?: number }

/** A fixed reference score, or a feed of the outside best (section 8). */
export type CampaignReference = { value: number } | { feed: string; import?: string; every_minutes: number }

export type DeliverCommand = 'prepare' | 'check' | 'submit'

export type CampaignMachine = { provider: string; type: string; expected_hours?: number }

/**
 * The campaign field of .agent-factory.json (section 3 of docs/specs/campaign-workflow.md), with its defaults filled in.
 * Paths are normalized and relative to the repository root, with no leading or trailing slash. `deadline` is the
 * ISO 8601 string of the file.
 */
export type CampaignConfig = {
  artifact: string[]
  evaluator: string[]
  tools?: string[]
  objective: { name: string; goal: 'min' | 'max'; margin: number }
  constraints: CampaignConstraint[]
  /** check:<name> or ci:<name>. campaignProblems resolves them from the resolved config. */
  gates: string[]
  tiers: CampaignTier[]
  reference?: CampaignReference
  deliver?: Partial<Record<DeliverCommand, string>>
  /** The standing permission to submit with no /go (CD7). */
  submit?: 'standing'
  machines?: Record<string, CampaignMachine>
  egress?: string[]
  try_budget: number
  parallel: number
  budget?: number
  deadline?: string
  /** The timeout in ms by tier name or by command name. A missing key takes the timeout of the checks. */
  timeouts?: Record<string, number>
}

export const defaultTryBudget = 5
export const defaultCampaignParallel = 2
export const defaultFeedMinutes = 60

const campaignKeys = ['artifact', 'evaluator', 'tools', 'objective', 'constraints', 'gates', 'tiers', 'reference', 'deliver', 'submit', 'machines', 'egress', 'try_budget', 'parallel', 'budget', 'deadline', 'timeouts']
const deliverCommands: readonly DeliverCommand[] = ['prepare', 'check', 'submit']
const commandNames = ['feed', 'import', ...deliverCommands]
const identifierPattern = /^[A-Za-z0-9_-]{1,64}$/
// A date, or a date and a time with a zone, so that the deadline does not depend on the zone of the host.
const isoTime = /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/

const finite = (value: unknown, key: string, fail: Fail): number => (typeof value === 'number' && Number.isFinite(value) ? value : fail(key, 'must be a finite number'))

const positive = (value: unknown, key: string, fail: Fail): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fail(key, 'must be a finite number more than 0')

const count = (value: unknown, key: string, fail: Fail): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : fail(key, 'must be an integer of 1 or more')

function identifier(value: unknown, key: string, fail: Fail): string {
  const text = nonEmptyString(value, key, fail)
  return identifierPattern.test(text) ? text : fail(key, `must be 1 to 64 letters, digits, _ or -: ${JSON.stringify(text)}`)
}

function pathList(value: unknown, key: string, fail: Fail): string[] {
  if (!Array.isArray(value) || value.length === 0) return fail(key, 'must be a non-empty list of paths')
  return value.map((item, index) => relativePath(item, `${key}[${index}]`, fail))
}

function objective(value: unknown, fail: Fail): CampaignConfig['objective'] {
  const entries = object(value, 'campaign.objective', ['name', 'goal', 'margin'], fail)
  const goal = entries.goal === 'min' || entries.goal === 'max' ? entries.goal : fail('campaign.objective.goal', 'must be "min" or "max"')
  const margin = finite(entries.margin, 'campaign.objective.margin', fail)
  if (margin < 0) fail('campaign.objective.margin', 'must be 0 or more')
  return { name: nonEmptyString(entries.name, 'campaign.objective.name', fail), goal, margin }
}

function constraints(value: unknown, objectiveName: string, fail: Fail): CampaignConstraint[] {
  if (!Array.isArray(value)) return fail('campaign.constraints', 'must be a list of { name, max } or { name, min }')
  const names: string[] = []
  return value.map((item, index) => {
    const at = `campaign.constraints[${index}]`
    const entries = object(item, at, ['name', 'max', 'min'], fail)
    const constraint = nonEmptyString(entries.name, `${at}.name`, fail)
    if (constraint === objectiveName) fail(`${at}.name`, `is the name of the objective: ${constraint}`)
    if (names.includes(constraint)) fail(`${at}.name`, `repeats the constraint ${constraint}`)
    names.push(constraint)
    if ((entries.max === undefined) === (entries.min === undefined)) fail(at, 'must have one of max and min')
    return entries.max !== undefined ? { name: constraint, max: finite(entries.max, `${at}.max`, fail) } : { name: constraint, min: finite(entries.min, `${at}.min`, fail) }
  })
}

function gates(value: unknown, fail: Fail): string[] {
  if (!Array.isArray(value) || value.length === 0) return fail('campaign.gates', 'must be a non-empty list of check:<name> or ci:<name>')
  return value.map((item, index) => {
    const gate = nonEmptyString(item, `campaign.gates[${index}]`, fail)
    return /^(check|ci):.+$/s.test(gate) ? gate : fail(`campaign.gates[${index}]`, `must be check:<name> or ci:<name>, not ${JSON.stringify(gate)}`)
  })
}

function tiers(value: unknown, fail: Fail): CampaignTier[] {
  if (!Array.isArray(value) || value.length < 2) return fail('campaign.tiers', 'must be a list of at least two tiers: the screen tier first and the acceptance tier last')
  const names: string[] = []
  return value.map((item, index) => {
    const at = `campaign.tiers[${index}]`
    const entries = object(item, at, ['name', 'command', 'repeats', 'machine', 'holdout', 'queries'], fail)
    const tier = identifier(entries.name, `${at}.name`, fail)
    if (names.includes(tier)) fail(`${at}.name`, `repeats the tier ${tier}`)
    // A tier name is also a key of timeouts, so it cannot be the name of a command there.
    if (commandNames.includes(tier)) fail(`${at}.name`, `must not be the name of a command (${commandNames.join(', ')}): ${tier}`)
    names.push(tier)
    const holdout = entries.holdout === undefined ? undefined : identifier(entries.holdout, `${at}.holdout`, fail)
    if (holdout !== undefined && index !== value.length - 1) fail(`${at}.holdout`, 'is permitted only on the last tier, the acceptance tier')
    if (holdout === undefined && entries.queries !== undefined) fail(`${at}.queries`, 'needs a holdout')
    if (holdout !== undefined && entries.queries === undefined) fail(`${at}.queries`, 'is necessary with a holdout')
    if (holdout === undefined && typeof entries.command === 'string' && placeholders(entries.command).includes('holdout'))
      fail(`${at}.command`, 'uses the placeholder {holdout}, but the tier has no holdout')
    const parsed: CampaignTier = {
      name: tier,
      command: command(entries.command, `${at}.command`, holdout === undefined ? ['seed'] : ['seed', 'holdout'], fail, holdout === undefined ? undefined : 'holdout'),
      repeats: entries.repeats === undefined ? 1 : count(entries.repeats, `${at}.repeats`, fail),
    }
    if (entries.machine !== undefined) parsed.machine = nonEmptyString(entries.machine, `${at}.machine`, fail)
    if (holdout !== undefined) {
      parsed.holdout = holdout
      parsed.queries = count(entries.queries, `${at}.queries`, fail)
    }
    return parsed
  })
}

function reference(value: unknown, fail: Fail): CampaignReference {
  const entries = object(value, 'campaign.reference', ['value', 'feed', 'import', 'every_minutes'], fail)
  if (entries.value !== undefined) {
    for (const key of ['feed', 'import', 'every_minutes']) if (entries[key] !== undefined) fail(`campaign.reference.${key}`, 'is not permitted with a fixed value')
    return { value: finite(entries.value, 'campaign.reference.value', fail) }
  }
  if (entries.feed === undefined) {
    for (const key of ['import', 'every_minutes']) if (entries[key] !== undefined) fail(`campaign.reference.${key}`, 'needs a feed')
    return fail('campaign.reference', 'must have a value or a feed')
  }
  const parsed: CampaignReference = {
    feed: command(entries.feed, 'campaign.reference.feed', [], fail),
    every_minutes: entries.every_minutes === undefined ? defaultFeedMinutes : count(entries.every_minutes, 'campaign.reference.every_minutes', fail),
  }
  if (entries.import !== undefined) parsed.import = command(entries.import, 'campaign.reference.import', ['id'], fail, 'id')
  return parsed
}

function deliver(value: unknown, fail: Fail): Partial<Record<DeliverCommand, string>> {
  const entries = object(value, 'campaign.deliver', [...deliverCommands], fail)
  const parsed: Partial<Record<DeliverCommand, string>> = {}
  for (const key of deliverCommands) if (entries[key] !== undefined) parsed[key] = command(entries[key], `campaign.deliver.${key}`, [], fail)
  if (Object.keys(parsed).length === 0) fail('campaign.deliver', 'must have at least one of prepare, check and submit')
  return parsed
}

function machines(value: unknown, fail: Fail): Record<string, CampaignMachine> {
  if (!isObject(value)) return fail('campaign.machines', 'must be an object of machine name to { provider, type, expected_hours? }')
  const parsed: Record<string, CampaignMachine> = {}
  for (const [key, entry] of Object.entries(value)) {
    const at = `campaign.machines[${JSON.stringify(key)}]`
    identifier(key, at, fail)
    const entries = object(entry, at, ['provider', 'type', 'expected_hours'], fail)
    const machine: CampaignMachine = { provider: nonEmptyString(entries.provider, `${at}.provider`, fail), type: nonEmptyString(entries.type, `${at}.type`, fail) }
    if (entries.expected_hours !== undefined) machine.expected_hours = positive(entries.expected_hours, `${at}.expected_hours`, fail)
    parsed[key] = machine
  }
  return parsed
}

function deadline(value: unknown, fail: Fail): string {
  const text = nonEmptyString(value, 'campaign.deadline', fail)
  if (!isoTime.test(text) || Number.isNaN(Date.parse(text))) fail('campaign.deadline', `must be an ISO 8601 date, or a date and a time with a zone: ${JSON.stringify(text)}`)
  return text
}

function timeouts(value: unknown, tierNames: string[], fail: Fail): Record<string, number> {
  const entries = object(value, 'campaign.timeouts', [...tierNames, ...commandNames], fail)
  const parsed: Record<string, number> = {}
  for (const [key, ms] of Object.entries(entries))
    parsed[key] = typeof ms === 'number' && Number.isSafeInteger(ms) && ms > 0 ? ms : fail(`campaign.timeouts.${key}`, 'must be a positive integer of milliseconds')
  return parsed
}

/** Fails when a path of `paths` is equal to a path of `others`, or one is inside the other. */
function apart(paths: string[], key: string, others: string[], othersKey: string, fail: Fail) {
  paths.forEach((path, index) => {
    if (overlap([path], others)) fail(`${key}[${index}]`, `overlaps ${othersKey}: ${path}`)
  })
}

/** Parses the campaign field of .agent-factory.json and fills in its defaults. Each error names `source` and the bad key. */
export function parseCampaignConfig(value: unknown, source: string): CampaignConfig {
  const fail = failAt(source)
  const campaign = object(value, 'campaign', campaignKeys, fail)
  const artifact = pathList(campaign.artifact, 'campaign.artifact', fail)
  const evaluator = pathList(campaign.evaluator, 'campaign.evaluator', fail)
  // An agent writes the artifact, and the host protects the evaluator, so no path can be in both (CD2).
  apart(evaluator, 'campaign.evaluator', artifact, 'campaign.artifact', fail)
  const parsedObjective = objective(campaign.objective, fail)
  const parsedTiers = tiers(campaign.tiers, fail)
  const config: CampaignConfig = {
    artifact,
    evaluator,
    objective: parsedObjective,
    constraints: campaign.constraints === undefined ? [] : constraints(campaign.constraints, parsedObjective.name, fail),
    gates: gates(campaign.gates, fail),
    tiers: parsedTiers,
    try_budget: campaign.try_budget === undefined ? defaultTryBudget : positive(campaign.try_budget, 'campaign.try_budget', fail),
    parallel: campaign.parallel === undefined ? defaultCampaignParallel : count(campaign.parallel, 'campaign.parallel', fail),
  }
  if (campaign.tools !== undefined) {
    config.tools = pathList(campaign.tools, 'campaign.tools', fail)
    apart(config.tools, 'campaign.tools', artifact, 'campaign.artifact', fail)
    apart(config.tools, 'campaign.tools', evaluator, 'campaign.evaluator', fail)
  }
  if (campaign.reference !== undefined) config.reference = reference(campaign.reference, fail)
  if (campaign.deliver !== undefined) config.deliver = deliver(campaign.deliver, fail)
  if (campaign.submit !== undefined) config.submit = campaign.submit === 'standing' ? 'standing' : fail('campaign.submit', 'must be "standing"')
  if (campaign.machines !== undefined) config.machines = machines(campaign.machines, fail)
  if (campaign.egress !== undefined) config.egress = egressList(campaign.egress, 'campaign.egress', fail)
  if (campaign.budget !== undefined) config.budget = positive(campaign.budget, 'campaign.budget', fail)
  if (campaign.deadline !== undefined) config.deadline = deadline(campaign.deadline, fail)
  if (campaign.timeouts !== undefined) config.timeouts = timeouts(campaign.timeouts, parsedTiers.map((tier) => tier.name), fail)
  return config
}

/**
 * The problems of the campaign field that need the resolved config: each gate names a check or a ci command, as in a
 * swarm oracle, and each tier machine names a key of campaign.machines. One line for each problem, so that the user can
 * fix all of them at one time.
 */
export function campaignProblems(config: RepoConfig): string[] {
  const campaign = config.campaign
  if (campaign === undefined) return ['the config has no campaign field']
  const problems: string[] = []
  campaign.gates.forEach((gate, index) => {
    const [kind, key = ''] = gate.split(/:(.*)/s)
    const commands = kind === 'check' ? config.checks : (config.ci ?? {})
    if (!Object.hasOwn(commands, key)) problems.push(`campaign.gates[${index}] ${gate} names no ${kind === 'check' ? 'check' : 'ci command'} of the repository config`)
  })
  campaign.tiers.forEach((tier, index) => {
    if (tier.machine !== undefined && !Object.hasOwn(campaign.machines ?? {}, tier.machine))
      problems.push(`campaign.tiers[${index}].machine ${tier.machine} is not a key of campaign.machines`)
  })
  return problems
}
