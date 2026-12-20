import type { Contracts } from 'nanocode-ts'
import type { FileSystem } from 'nanocode-ts/bash'
import type { runTurn } from '../agent.ts'
import type { RepoConfig } from '../checks.ts'
import { systemClock, type Clock } from '../clock.ts'
import { jobCounts } from '../job-keys.ts'
import { step, type Ledger } from '../ledger.ts'
import type { LiveStatus } from '../live-status.ts'
import type { JobPool, Overlay } from '../overlay.ts'
import type { AgentStore, DataStore, Files, Guides } from '../platform.ts'
import type { Credentials } from '../providers.ts'
import { PausedError, type Channel } from '../questions.ts'
import type { ModelChoice } from '../roles.ts'
import { StopError } from '../stop.ts'
import { subagentKey, type SubagentRecord } from '../subagents.ts'
import type { HostObjects, UnitObjects } from '../unit-objects.ts'
import { belowBudget, checkPriced, costOf, formatUsd, priceOf, spendOf, usageOf, usageSection, type Prices } from '../usage.ts'
import { defaultAllowedModels } from './code-review-loop.ts'
import { checkMetrics, directChild, treeRevision, type Assembly } from './swarm/evidence.ts'
import { deliverStack, stackSummary, type SwarmStack } from './swarm/delivery.ts'
import { prompts } from './swarm/prompts.ts'
import { checkReviews, reviewKey, summarizeReviews, type ReviewLog, type UnitReview } from './swarm/review.ts'
import { swarmFactory, swarmServices } from './swarm/services.ts'
import { isActive, keys, rootId, runKeys, runObject, type ChildEntry, type ProgramRun, type UnitRecord, type UnitReport, type UnitSummary } from './swarm/types.ts'

/** The model of the root session. Each other unit names its own model. */
export type SwarmModels = { root: ModelChoice }

export const defaultSwarmModels: SwarmModels = { root: { provider: 'claude', model: 'claude-opus-5-5', thinking: 'high' } }

export type SwarmInput = {
  hands?: boolean
  runId: string
  /** The ask, verbatim. */
  ask: string
  /** The base commit, and the branch that the PR targets. */
  base: string
  baseRef: string
  /** What the run changes, for the report, for example a path and a branch. */
  source: string
  /** One draft for the union by default. Stacked drafts use the checked prefixes of SD11. */
  delivery?: 'single' | 'stacked'
  config: RepoConfig
  models: SwarmModels
  /** The models that the run accepts. Default: defaultAllowedModels. */
  allowedModels?: string[]
  /** At most this many agent turns at the same time. */
  parallel?: number
  /** Require strict reviews and reproducible build samples before delivery. Set when starting the run. */
  review?: boolean
  /** The cost budget of the run in USD (G6). */
  budget?: number
  /** A budget of the current invocation. It replaces the budget, and the ledger does not record it. */
  budgetOverride?: number
}

/** The final tree of a run, on a new branch from the base: the layers of overlays, in order. */
export type Delivery = { branch: string; layers: Overlay[]; message: string; title: string; body: string }

/** What the platform supplies. */
export type SwarmDeps = {
  openHand?: import('./swarm/hand.ts').OpenHand
  module: WebAssembly.Module
  ledger: Ledger
  files: Files
  store: AgentStore
  guides: Guides
  credentials: Credentials
  dispatch?: Contracts.RuntimeOptions['dispatch']
  prices?: Prices
  /** Where the user answers the user questions of the units, and where the budget notices go. */
  channel: Channel
  /** The base commit, as a file system that agents read. */
  base: FileSystem.FileSystem
  /** The blobs of the overlays. */
  blobs: DataStore
  jobs: JobPool
  /** Maximum concurrent calls to the job pool per manager operation. Defaults to 8. */
  checkWindow?: number
  /** Writes the final tree on a new branch, pushes it, and opens a draft PR. */
  stack?: SwarmStack
  deliver(delivery: Delivery): Promise<{ number: number; url: string }>
  clock?: Clock
  /** The least time between two turns of a manager for the reports of its children. Default: 60 s (section 4.3). */
  wakeMs?: number
  /** Runs each agent turn in place of runTurn. A test gives scripted turns that call the tools of the unit with no model. */
  turn?: typeof runTurn
  /** The rows of the ledger log and the bytes of the run state and the blobs, for the control cost of section 13. */
  storage?(): { rows: number; bytes: number }
  log(line: string): void
  /** The live status of the run and of the turn of each unit, for the terminal of a host on Node. */
  status?: LiveStatus
  /** The host of the unit objects of the run (S2.5). */
  objects: HostObjects
}

export type SwarmStatus = 'ready' | 'failed'
export type SwarmResult = { status: SwarmStatus; pr: { number: number; url: string } | null; report: string }

const defaultParallel = 4

/**
 * A swarm run: the root agent plans, starts units and directs them with tools that the host checks (SD1). When the
 * root reports done and its union passes the root oracle, the host can deliver the checked union as one or more drafts.
 */
export async function swarm(input: SwarmInput, platform: SwarmDeps): Promise<SwarmResult> {
  if (input.hands && !platform.openHand) throw new StopError('this host cannot isolate manager hands')
  const { ledger } = platform
  if (input.delivery === 'stacked' && !platform.stack) throw new StopError('Stacked delivery is unavailable on this platform.')
  const prior = ledger.get<SwarmInput>('input')
  // Check identity before recording anything. A changed ask or oracle config would relabel old work as new evidence.
  if (prior && (prior.runId !== input.runId || prior.base !== input.base || prior.baseRef !== input.baseRef ||
    prior.ask !== input.ask || prior.source !== input.source || JSON.stringify(prior.config) !== JSON.stringify(input.config)))
    throw new StopError('a resumed run must keep its original run ID, base, source, ask and oracle configuration')
  if (prior && !!prior.review !== !!input.review) throw new StopError('a resumed run must keep its original review setting')
  if (prior && !!prior.hands !== !!input.hands) throw new StopError('a resumed run must keep its original hands setting')
  if (prior && (prior.delivery ?? 'single') !== (input.delivery ?? 'single'))
    throw new StopError('a resumed run must keep its original delivery setting')
  const allowed = input.allowedModels ?? defaultAllowedModels
  const rootModel = input.models.root
  if (!allowed.includes(rootModel.model)) throw new StopError(`the root model ${rootModel.model} is outside the allowed list (${allowed.join(', ')})`)
  if (!platform.credentials[rootModel.provider]) throw new StopError(`no credential for ${rootModel.provider}`)
  const prices = platform.prices ?? {}
  // All objects of the run get the counted pool, so the ledger holds the job counts of the report, also after a resume.
  const { services, gate, budget } = await swarmServices(input, platform, ledger)
  if (budget !== undefined) checkPriced([rootModel.model], prices)
  const { budgetOverride: _override, ...recorded } = input
  ledger.put('input', recorded)
  const clock = platform.clock ?? systemClock
  const objects = platform.objects({ factory: swarmFactory(), services, clock, parallel: input.parallel ?? defaultParallel })
  let pr: { number: number; url: string } | null = null
  await objects.run()
  const run = objects.ledger(runObject)
  const end = run.get<UnitReport>(runKeys.end)
  if (!end) {
    const paused = run.get<string>(runKeys.paused)
    if (paused !== undefined) throw new PausedError(paused)
    throw new Error('the run is stuck: no unit runs, no report waits, and no question is open')
  }
  const tree = readTree(objects, ledger, prices, input.review)
  const finish = (status: SwarmStatus, note: string): SwarmResult => {
    const limit = gate.limit()
    const metrics = swarmMetrics(input, ledger, tree, status, limit)
    const text = renderReport(input, ledger, { status, note, pr }, tree, metrics, limit === undefined ? undefined : { limit, spent: gate.spent() }, platform.storage?.())
    platform.files.write('swarm-metrics.json', JSON.stringify(metrics, null, 2) + '\n')
    if (tree.review) platform.files.write('swarm-reviews.json', JSON.stringify({ version: 1, runId: input.runId, ...tree.review }) + '\n')
    platform.files.write('report.md', text)
    return { status, pr, report: text }
  }
  if (end.status !== 'done') return finish('failed', `The root reported ${end.status}: ${end.summary}`)
  const title = end.title ?? input.runId
  // A completed delivery skips step('pr') on a resume. Recheck before rewriting its evidence files, too.
  const union = objects.ledger(rootId).get<Overlay>(keys.union)
  if (!union || !tree.assembly || tree.assembly.revision !== (await treeRevision(input.base, [union])))
    throw new StopError('cannot deliver the swarm union without matching assembled evidence')
  if (tree.incomplete) throw new StopError(`cannot deliver the swarm union: ${tree.incomplete}`)
  const review = tree.review && await checkReviews(input, objects, ledger, tree.review.units, tree.assembly.revision)
  pr = await step(ledger, 'pr', async () => {
    if (input.delivery === 'stacked') return deliverStack({ input, objects, platform, jobs: services.deps.jobs, review }, title, prBody(input, tree, end))
    return platform.deliver({ branch: `factory/${input.runId}`, layers: [union], message: title, title, body: prBody(input, tree, end) })
  })
  if (input.delivery === 'stacked') return finish('ready', stackSummary(ledger))
  return finish('ready', 'The PR is a draft. CI and the review are next.')
}

/** Keep counts in memory in place of turn prompts, child overlays and shard outputs. */
type ReportRecord = Pick<UnitRecord, 'unit' | 'parent' | 'state' | 'ended' | 'reports' | 'frozen' | 'refused' | 'starts'> & { turns: number; asked: number }
type UnitView = {
  record: ReportRecord
  children: { id: string; active: boolean; ended?: ChildEntry['ended']; delivered: number }[]
  files: number
  overlay: number
  run?: { number: number; shards: number; failed: number }
}

/**
 * The units of the run, the root first, each manager before its children, and the summary of each subtree. The report
 * reads each object one time, at the end of the run.
 */
type TreeView = {
  assembly?: Assembly
  review?: ReturnType<typeof summarizeReviews>
  incomplete?: string
  units: UnitView[]
  questions: number
  prices: Prices
  usage: ReturnType<typeof usageOf>
  cost(id: string): number | undefined
  missingUsage(id: string): number
  summaryOf(id: string): UnitSummary | undefined
}

function readTree(objects: UnitObjects, ledger: Ledger, prices: Prices, reviewEnabled?: boolean): TreeView {
  const units: UnitView[] = []
  const reviews: UnitReview[] = []
  const assembly = objects.ledger(rootId).get<Assembly>(keys.assembled)
  let incomplete: string | undefined
  let owners = 0
  const walk = (id: string, live: boolean) => {
    const own = objects.ledger(id)
    const record = own.get<UnitRecord>(keys.record)
    if (record && record.unit.id !== id) throw new StopError(`invalid unit record for ${id}`)
    if (live) {
      owners++
      if (record?.state !== 'idle' || record.reports.at(-1)?.status !== 'done' || assembly?.results?.[id] !== 'pass')
        incomplete ??= `missing done report or passing evidence for ${id}`
    }
    if (!record) return
    if (reviewEnabled) reviews.push({ owner: id, live, log: own.get<ReviewLog>(reviewKey) })
    const seen = new Set<string>()
    const children = (own.get<string[]>(keys.children) ?? []).flatMap((id) => {
      if (!directChild(record.unit.id, id) || seen.has(id)) throw new StopError(`invalid child ID in the table of ${record.unit.id}`)
      seen.add(id)
      const child = own.get<ChildEntry>(keys.child(id))
      if (live && (child?.unit.id !== id || (child.state === 'ended' ? !child.ended : child.ended || child.state !== 'idle' || child.last?.status !== 'done' || !child.union)))
        incomplete ??= `missing child report or union for ${id}`
      return child ? [{ id, active: isActive(child), ended: child.ended, delivered: child.reports - child.pending.length }] : []
    })
    const { unit, parent, state, ended, reports, frozen, refused, starts, turns, asked } = record
    const overlay = Object.keys(own.get<Overlay>(keys.overlay) ?? {}).length
    const files = unit.kind === 'build' ? overlay : Object.keys(own.get<Overlay>(keys.union) ?? {}).length
    const run = unit.kind === 'program' ? own.get<ProgramRun>(keys.programRun) : undefined
    units.push({
      record: { unit, parent, state, ended, reports, frozen, refused, starts, turns: turns.length, asked: asked.length },
      children, files, overlay,
      run: run && { number: run.number, shards: run.shards.length, failed: run.shards.filter((shard) => shard.status === 'failed').length },
    })
    for (const child of children) walk(child.id, live && !child.ended)
  }
  walk(rootId, true)
  if (Object.keys(assembly?.results ?? {}).length !== owners) incomplete ??= 'assembled owners differ from the active units'
  const usage = usageOf(ledger)
  const costs = new Map(usage.agents.map(({ step, model, tokens }) => {
    const price = priceOf(prices, model)
    return [step, price ? costOf(tokens, price) : undefined] as const
  }))
  const byId = new Map(units.map((view) => [view.record.unit.id, view]))
  const incompleteReviews = new Map<string, number>()
  for (const { owner, log } of reviews) {
    for (const pass of log?.passes ?? []) for (const reviewer of pass.sessions) {
      if (!costs.has(reviewer)) incompleteReviews.set(owner, (incompleteReviews.get(owner) ?? 0) + 1)
      const total = costs.get(owner)
      const spend = costs.get(reviewer)
      if (costs.has(owner)) costs.set(owner, total === undefined || spend === undefined ? undefined : total + spend)
    }
  }
  const missingUsage = (id: string) => (incompleteReviews.get(id) ?? 0) + Number(!costs.has(id) && (byId.get(id)?.record.turns ?? 0) > 0)
  const cost = (id: string) => costs.has(id) || missingUsage(id) ? costs.get(id) : 0
  const summaries = new Map<string, UnitSummary>()
  // The state of a unit in a summary. The root shows its last report, also after runObject ended it.
  const shown = ({ record, children }: UnitView) => {
    if (record.state === 'ended' && record.parent !== null) return record.ended ?? 'ended'
    if (record.state === 'running') return 'running'
    return record.unit.kind !== 'build' && children.some((child) => child.active) ? 'waiting' : (record.reports.at(-1)?.status ?? 'waiting')
  }
  const summaryOf = (id: string): UnitSummary | undefined => {
    const known = summaries.get(id)
    if (known) return known
    const view = byId.get(id)
    if (!view) return undefined
    const states = new Map<string, number>()
    const add = (name: string, count: number) => states.set(name, (states.get(name) ?? 0) + count)
    add(shown(view), 1)
    let usd = cost(id)
    let missing = missingUsage(id)
    let units = 1
    let questions = view.record.state === 'ended' ? 0 : view.record.asked
    for (const child of view.children) {
      const summary = summaryOf(child.id)
      if (!summary) continue
      units += summary.units
      missing += summary.missingUsage ?? 0
      usd = usd === undefined || summary.usd === undefined ? undefined : usd + summary.usd
      // An ended child shows its whole subtree with its ended reason.
      if (child.ended) {
        add(child.ended, summary.units)
        continue
      }
      for (const [name, count] of summary.states) add(name, count)
      questions += summary.questions
    }
    const summary = { units, states: [...states], usd, questions, ...(missing ? { missingUsage: missing } : {}) }
    summaries.set(id, summary)
    return summary
  }
  const questions = objects.ledger(runObject).get<unknown[]>(runKeys.questions)?.length ?? 0
  const review = reviewEnabled ? summarizeReviews(reviews, units.filter(({ record }) => record.unit.kind === 'build').length) : undefined
  return { assembly, review, incomplete, units, questions, prices, usage, cost, missingUsage, summaryOf }
}

/** The result of a unit: its last report, or why it ended. The root shows its last report, also after runObject ended it. */
function resultOf(record: ReportRecord): string {
  if (record.state === 'ended' && record.parent !== null) return record.ended ?? 'ended'
  const last = record.reports.at(-1)
  return last ? `${last.status}: ${last.summary}` : 'running'
}

/** A row for each unit, each manager before its children. */
function unitRows(units: UnitView[]): string[] {
  return [
    '| Unit | Kind | Model | Scope | Result | Turns | Files |',
    '| --- | --- | --- | --- | --- | ---: | ---: |',
    ...units.map(({ record, files }) => {
      const { unit } = record
      const scope = unit.scope.includes('') ? 'all' : unit.scope.join(', ')
      const result = resultOf(record).replace(/\|/g, '/').replace(/\n/g, ' ').slice(0, 160)
      return `| ${unit.id} | ${unit.kind} | ${unit.model} | ${scope} | ${result} | ${record.turns} | ${files} |`
    }),
  ]
}

/** The script runs of each program unit: the counts of its last run, and its build units. */
function programRows(units: UnitView[]): string[] {
  const programs = units.filter(({ record }) => record.unit.kind === 'program')
  if (programs.length === 0) return []
  return [
    '',
    '## Programs',
    '',
    '| Program | Runs | Shards | Failed shards | Build units |',
    '| --- | ---: | ---: | ---: | ---: |',
    ...programs.map(({ record, run, children }) => {
      return `| ${record.unit.id} | ${run?.number ?? 0} | ${run?.shards ?? 0} | ${run?.failed ?? 0} | ${children.length} |`
    }),
  ]
}

/** The commands of an oracle, and its files. */
const oracleText = (oracle: UnitRecord['unit']['oracle']) => `${oracle.commands.join(', ') || 'none'}${oracle.files.length > 0 ? ` on ${oracle.files.join(', ')}` : ''}`

/** The summary of the root first, and the run, its oracle and its units in a collapsed block. */
function prBody(input: SwarmInput, tree: TreeView, end: UnitReport): string {
  const root = tree.units[0]!.record
  // Leave space below the GitHub body limit. A large tree still has a full local report.
  const short = () => [
    end.summary.length > 12_000 ? `${end.summary.slice(0, 12_000)}…` : end.summary,
    '',
    `Swarm run \`${input.runId.slice(0, 200)}\` has ${tree.units.length} units. The root oracle passed on the union.`,
    ...(tree.assembly ? [`Assembled revision \`${tree.assembly.revision}\`.`] : []),
    ...(tree.review?.lines ?? []),
    'See report.md in the run directory for all units and their checks.',
  ].join('\n')
  if (tree.units.length > 200) return short()
  const full = [
    end.summary,
    '',
    '<details><summary>Run, oracle and units</summary>',
    '',
    ...(tree.review?.lines ?? []),
    `agent-factory swarm run \`${input.runId}\` (${input.source}) opened this draft PR. The root oracle passed on the union of the units: ${oracleText(root.unit.oracle)}. Each active unit passed its own oracle.${tree.assembly ? ' The host also checked those oracles on the assembled tree.' : ''}`,
    '',
    ...unitRows(tree.units),
    '',
    '</details>',
  ].join('\n')
  return new TextEncoder().encode(full).length > 60_000 ? short() : full
}

/** The median of a list of numbers, or undefined for an empty list. */
function median(values: number[]): number | undefined {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length === 0 ? undefined : sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1]! + sorted[middle]!) / 2
}

/** Model spend on ended units includes work a replacement may have kept. */
function swarmMetrics(input: SwarmInput, ledger: Ledger, tree: TreeView, state: SwarmStatus, limit?: number) {
  const { usd, unpriced } = spendOf(ledger, tree.prices)
  const summary = tree.summaryOf(rootId)
  const missingUsage = summary?.missingUsage ?? 0
  const total = tree.usage.agents.length && !unpriced.length && !missingUsage ? usd : null
  const units = { total: tree.units.length, states: Object.fromEntries(summary?.states ?? []), turns: 0, refused: 0, starts: 0, builds: 0, firstDone: 0 }
  const shards = { total: 0, failed: 0 }
  const ended = { replaced: 0, cancelled: 0, turns: 0, missingUsage: 0, usd: 0 as number | null }
  for (const { record, run } of tree.units) {
    units.turns += record.turns
    units.refused += record.refused
    units.starts += record.starts
    if (record.unit.kind === 'build') {
      units.builds++
      if (record.reports[0]?.status === 'done') units.firstDone++
    }
    shards.total += run?.shards ?? 0
    shards.failed += run?.failed ?? 0
    if (record.parent !== null && record.ended) {
      ended[record.ended]++
      ended.turns += record.turns
      ended.missingUsage += tree.missingUsage(record.unit.id)
      const cost = tree.cost(record.unit.id)
      ended.usd = ended.usd === null || cost === undefined ? null : ended.usd + cost
    }
  }
  return {
    version: 1, runId: input.runId, state, base: input.base, units, ended, shards, questions: tree.questions,
    modelCost: {
      usd: total, pricedUsd: usd, unpricedModels: unpriced, agents: tree.usage.agents.length, missingUsage, tokens: tree.usage.total,
      budgetUsd: limit ?? null, budgetReached: limit === undefined || total === null ? null : !belowBudget(total, limit),
    },
    ...checkMetrics(jobCounts(ledger), tree.assembly),
    ...(tree.review ? { review: tree.review.metrics } : {}),
  }
}

type SwarmMetrics = ReturnType<typeof swarmMetrics>

/**
 * The measurements of section 13 that a run on Node can give, and a line for each that waits for a later phase. The
 * spend of a unit is the spend of its agent, with its subagents. The summary of a subtree gives its spend. A spend
 * that includes a model without a price is not known.
 */
function measurements(ledger: Ledger, tree: TreeView, metrics: SwarmMetrics, storage: { rows: number; bytes: number } | undefined): string[] {
  const { cost, summaryOf } = tree
  const { ended, assembly } = metrics
  const units = tree.units.map((view) => view.record)
  const usd = (value: number | undefined, missing = false) => missing ? 'missing usage' : value === undefined ? 'no price' : formatUsd(value)
  const perThousand = (count: number) => Math.round((count / units.length) * 1000)
  const builds = units.filter((record) => record.unit.kind === 'build')
  const measured = builds.flatMap((record) => cost(record.unit.id) ?? [])
  const buildMedian = usd(median(measured), !measured.length && builds.some((record) => tree.missingUsage(record.unit.id)))
  const managers = tree.units.filter(({ record }) => record.unit.kind !== 'build')
  const models = [...new Set(builds.map((record) => record.unit.model))].sort()
  const first = models.map((model) => {
    const own = builds.filter((record) => record.unit.model === model)
    return `${model}: ${own.filter((record) => record.reports[0]?.status === 'done').length} of ${own.length}`
  })
  const shards = tree.units
    .filter(({ record }) => record.unit.kind === 'program')
    .map(({ record, run }) => `${record.unit.id}: ${run?.failed ?? 0} of ${run?.shards ?? 0}`)
  const directed = managers.map(({ record, children }) => {
    const replaced = children.filter((child) => child.ended === 'replaced').length
    return `${record.unit.id}: ${record.refused}, ${record.starts}, ${replaced}, ${record.turns}`
  })
  const root = tree.units[0]!
  // A report reached a turn of the root when it is no longer pending.
  const reports = root.children.reduce((sum, child) => sum + child.delivered, 0)
  const subagents = (record: ReportRecord) =>
    Object.values(ledger.get<SubagentRecord>(subagentKey(record.unit.id))?.turns ?? {}).reduce((sum, counts) => sum + counts.started.length, 0)
  const kb = (bytes: number) => `${Math.round(bytes / 1024)} KB`
  const counts = jobCounts(ledger)
  const flaky = counts.flaky.map((command) => `\`${command.replace(/\|/g, '\\|')}\``)
  return [
    '',
    '## Measurements',
    '',
    '| Measure | Value |',
    '| --- | --- |',
    `| Units | ${units.length}: ${(['plan', 'program', 'build'] as const).map((kind) => `${units.filter((record) => record.unit.kind === kind).length} ${kind}`).join(', ')} |`,
    `| Control: ledger rows and storage for each unit | ${storage ? `${Math.round(storage.rows / units.length)} rows, ${kb(storage.bytes / units.length)}` : 'not measured on this platform'} |`,
    `| ${tree.review ? 'Agents' : 'Units'} with turns and no usage row | ${metrics.modelCost.missingUsage} |`,
    `| Model cost for each build unit, median | ${buildMedian}${measured.length < builds.length ? ` (${measured.length} of ${builds.length} units)` : ''} |`,
    `| Build units done in their first report, by model | ${first.join('; ') || 'none'} |`,
    `| Failed shards of each program | ${shards.join('; ') || 'none'} |`,
    `| Refused done reports, starts, replaced units and turns of each manager | ${directed.join('; ')} |`,
    `| Reports to the root agent, for each 1,000 units | ${perThousand(reports)} |`,
    `| User questions, for each 1,000 units | ${perThousand(tree.questions)} |`,
    `| Subagents of each manager | ${managers.map(({ record }) => `${record.unit.id}: ${subagents(record)}`).join('; ')} |`,
    `| Jobs that the pool answers from its results | ${counts.kept} of ${counts.jobs} |`,
    `| Ended units | ${ended.replaced} replaced, ${ended.cancelled} cancelled, ${ended.turns} turns, ${usd(ended.usd ?? undefined, ended.missingUsage > 0)} |`,
    ...(assembly ? [
      `| Assembly attempts | ${assembly.failedAttempts} failed of ${assembly.attempts}, ${assembly.repeatedRevision} on the previous revision |`,
      `| Assembled commands | ${assembly.submitted} submitted, ${assembly.shared} duplicates shared |`,
      ...(assembly.lastFailure ? [`| Last assembly failure | ${assembly.lastFailure.count} owners including ${assembly.lastFailure.owners.join(', ')} on \`${assembly.lastFailure.revision}\` |`] : []),
    ] : []),
    `| Flaky commands | ${flaky.join(', ') || 'none'} |`,
    `| Findings in samples, for each 100 build units | ${tree.review ? tree.review.metrics.findingsPer100Builds?.toFixed(2) ?? 'no builds' : 'reviews disabled'} |`,
    '| Scheduler time for each unit, from 10^3 to 10^6 units | Not measured: S2 |',
    '',
    '| Subtree | Units | Spend |',
    '| --- | ---: | ---: |',
    `| r (its own agent${tree.review ? ' and reviewers' : ''}) | 1 | ${usd(cost(rootId), !!tree.missingUsage(rootId))} |`,
    ...root.children.flatMap(({ id }) => {
      const summary = summaryOf(id)
      return summary ? [`| ${id} | ${summary.units} | ${usd(summary.usd, !!summary.missingUsage)} |`] : []
    }),
  ]
}

function evidenceLines(tree: TreeView): string[] {
  const lines = ['## Plan evidence', '']
  const assembly = tree.assembly
  if (assembly) lines.push(`Assembled tree \`${assembly.revision}\` (base and overlay digest).`, '')
  const cell = (value: string) => value.replaceAll('|', '\\|').replace(/\s+/g, ' ')
  lines.push('| Owner | Promised behavior | Oracle | Observed at start | Assembled |', '| --- | --- | --- | --- | --- |')
  for (const { record } of tree.units) {
    const unit = record.unit
    const observed = unit.baseline
    const base = observed ? `${observed.outcome}${observed.command ? ` (exit ${observed.exit}, ${observed.command})` : ''} on \`${observed.revision}\`` : 'unrecorded'
    const status = assembly?.results?.[unit.id] ?? (record.ended ? `${record.ended}, no passing evidence` : 'missing')
    lines.push(`| ${unit.id} | ${cell(unit.task)} | ${cell(oracleText(unit.oracle))} | ${cell(base)} | ${cell(status)} |`)
  }
  return [...lines, '']
}

function renderReport(
  input: SwarmInput,
  ledger: Ledger,
  result: { status: SwarmStatus; note: string; pr: { url: string } | null },
  tree: TreeView,
  metrics: SwarmMetrics,
  budget: { limit: number; spent: number } | undefined,
  storage: { rows: number; bytes: number } | undefined,
): string {
  const root = tree.units[0]?.record
  const end = root?.reports.at(-1)
  const summary = tree.summaryOf(rootId)
  const missing = metrics.modelCost.missingUsage
  const usage = usageSection(tree.usage.agents, tree.prices, missing ? undefined : budget)
  if (missing) {
    // Keep the measured portion visible without presenting it as the entire run or comparing it with the budget.
    const noun = tree.review ? 'agent' : 'unit'
    const note = `Usage is missing for ${missing} ${noun}${missing === 1 ? '' : 's'}. The run cost is unknown.${budget ? ` Budget: ${formatUsd(budget.limit)}.` : ''}`
    if (tree.usage.agents.length) usage.splice(1, 0, '', note + ' Totals cover recorded agents only.')
    else usage.splice(1, usage.length - 1, '', note)
  }
  return [
    `# Swarm run: ${end?.title ?? input.runId}`,
    '',
    `- Result: ${result.status.toUpperCase()}. ${result.note}`,
    ...(summary ? [`- Summary: ${prompts.summaryText(summary)}`] : []),
    `- Source: ${input.source}, base ${input.baseRef} at ${input.base.slice(0, 12)}`,
    ...(result.pr ? [`- PR: ${result.pr.url}`] : []),
    ...(root
      ? [
          `- Root oracle: ${oracleText(root.unit.oracle)}`,
          `- Frozen files of the root: ${root.frozen?.join(', ') || 'none'}`,
          `- Files of the root: ${tree.units[0]!.overlay}`,
          '',
          ...evidenceLines(tree),
          ...(tree.review ? ['## Reviews', '', ...tree.review.lines, 'See \`swarm-reviews.json\` for review IDs, evidence, revisions and reasons.', ''] : []),
          '## Units',
          '',
          ...unitRows(tree.units),
          ...programRows(tree.units),
          ...measurements(ledger, tree, metrics, storage),
        ]
      : []),
    '',
    ...usage,
  ].join('\n')
}
