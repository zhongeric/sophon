import type { Contracts } from 'nanocode-ts'
import type { FileSystem } from 'nanocode-ts/bash'
import type { runTurn } from '../agent.ts'
import { isProtected, type RepoConfig } from '../checks.ts'
import { systemClock, type Clock } from '../clock.ts'
import { countJobs, jobCounts } from '../job-keys.ts'
import { step, type Ledger } from '../ledger.ts'
import type { JobPool, Overlay } from '../overlay.ts'
import type { AgentStore, DataStore, Files, Guides } from '../platform.ts'
import { isStrictPath, presentProfiles } from '../profiles.ts'
import type { Credentials } from '../providers.ts'
import { asker, PausedError, type Channel } from '../questions.ts'
import type { ModelChoice } from '../roles.ts'
import { StopError } from '../stop.ts'
import { subagentKey, type SubagentRecord } from '../subagents.ts'
import type { UnitFactory } from '../unit-host.ts'
import type { HostObjects, UnitObjects } from '../unit-objects.ts'
import { agentUsage, BudgetStop, budgetGate, checkPriced, costOf, formatUsd, priceOf, resolveBudget, usageOf, usageSection, type Prices } from '../usage.ts'
import { defaultAllowedModels } from './code-review-loop.ts'
import { checks } from './swarm/checks.ts'
import { managerPart } from './swarm/manager.ts'
import { programPart } from './swarm/program.ts'
import { prompts } from './swarm/prompts.ts'
import { runFactory } from './swarm/run.ts'
import {
  isActive,
  keys,
  rootId,
  runKeys,
  runObject,
  sendMessage,
  type ChildEntry,
  type ProgramRun,
  type SwarmParts,
  type SwarmServices,
  type UnitRecord,
  type UnitReport,
  type UnitSummary,
} from './swarm/types.ts'
import { unitFactory } from './swarm/unit.ts'

/** The model of the root session. Each other unit names its own model. */
export type SwarmModels = { root: ModelChoice }

export const defaultSwarmModels: SwarmModels = { root: { provider: 'claude', model: 'claude-opus-5-5', thinking: 'high' } }

export type SwarmInput = {
  runId: string
  /** The ask, verbatim. */
  ask: string
  /** The base commit, and the branch that the PR targets. */
  base: string
  baseRef: string
  /** What the run changes, for the report, for example a path and a branch. */
  source: string
  config: RepoConfig
  models: SwarmModels
  /** The models that the run accepts. Default: defaultAllowedModels. */
  allowedModels?: string[]
  /** At most this many agent turns at the same time. */
  parallel?: number
  /** The cost budget of the run in USD (G6). */
  budget?: number
  /** A budget of the current invocation. It replaces the budget, and the ledger does not record it. */
  budgetOverride?: number
}

/** The final tree of a run, on a new branch from the base: the layers of overlays, in order. */
export type Delivery = { branch: string; layers: Overlay[]; message: string; title: string; body: string }

/** What the platform supplies. */
export type SwarmDeps = {
  module: WebAssembly.Module
  ledger: Ledger
  files: Files
  store: AgentStore
  guides: Guides
  credentials: Credentials
  dispatch?: Contracts.RuntimeOptions['dispatch']
  prices?: Prices
  /** Where the user answers the user questions of the units and the question of the cost budget. */
  channel: Channel
  /** The base commit, as a file system that agents read. */
  base: FileSystem.FileSystem
  /** The blobs of the overlays. */
  blobs: DataStore
  jobs: JobPool
  /** Writes the final tree on a new branch, pushes it, and opens a draft PR. */
  deliver(delivery: Delivery): Promise<{ number: number; url: string }>
  clock?: Clock
  /** The least time between two turns of a manager for the reports of its children. Default: 60 s (section 4.3). */
  wakeMs?: number
  /** Runs each agent turn in place of runTurn. A test gives scripted turns that call the tools of the unit with no model. */
  turn?: typeof runTurn
  /** The rows of the ledger log and the bytes of the run state and the blobs, for the control cost of section 13. */
  storage?(): { rows: number; bytes: number }
  log(line: string): void
  /** The host of the unit objects of the run (S2.5). */
  objects: HostObjects
}

export type SwarmStatus = 'ready' | 'failed' | 'stopped'
export type SwarmResult = { status: SwarmStatus; pr: { number: number; url: string } | null; report: string }

const defaultParallel = 4
const defaultWakeMs = 60_000
/** A turn that fails on the network asks again for about 40 minutes, so a run outlives a sleep of the machine. */
const transportWaits = [30_000, 60_000, 120_000, 300_000, 600_000, 600_000, 600_000]

/**
 * A swarm run: the root agent plans, starts units and directs them with tools that the host checks (SD1). When the
 * root reports done and its union passes the root oracle, the host opens one draft PR.
 */
export async function swarm(input: SwarmInput, platform: SwarmDeps): Promise<SwarmResult> {
  const { ledger } = platform
  // All code of the run gets the counted pool, so the ledger holds the job counts of the report, also after a resume.
  const deps: SwarmDeps = { ...platform, jobs: countJobs(platform.jobs, ledger) }
  const allowed = input.allowedModels ?? defaultAllowedModels
  const rootModel = input.models.root
  if (!allowed.includes(rootModel.model)) throw new StopError(`the root model ${rootModel.model} is outside the allowed list (${allowed.join(', ')})`)
  if (!deps.credentials[rootModel.provider]) throw new StopError(`no credential for ${rootModel.provider}`)
  const prices = deps.prices ?? {}
  const budget = resolveBudget(ledger, input.budget, input.budgetOverride)
  if (budget !== undefined) checkPriced([rootModel.model], prices)
  const { budgetOverride: _override, ...recorded } = input
  ledger.put('input', recorded)
  const recommend = input.config.questions === 'recommended'
  const gate = budgetGate({ channel: deps.channel, ledger, log: deps.log, prices, recommend, runId: input.runId })
  const active = await presentProfiles(async (path) => (await deps.base.stat(`/${path}`)) !== null)
  const clock = deps.clock ?? systemClock
  const services: SwarmServices = {
    input,
    deps,
    host: { module: deps.module, store: deps.store, ledger, credentials: deps.credentials, dispatch: deps.dispatch, log: deps.log, beforeTurn: gate.check, clock: deps.clock, transportWaits },
    profiles: active,
    stackGuides: [...new Set(active.flatMap((profile) => profile.guides))],
    rails: { allowedModels: allowed, config: input.config, isProtected: (path) => isProtected(input.config, path), isStrict: isStrictPath },
    priced(models) {
      if (budget !== undefined) checkPriced(models, prices)
    },
    questions: asker(ledger, deps.channel, input.runId, deps.log, { recommend }),
    wakeMs: deps.wakeMs ?? defaultWakeMs,
  }
  const objects = deps.objects({ factory: swarmFactory(), services, clock, parallel: input.parallel ?? defaultParallel })
  let pr: { number: number; url: string } | null = null
  const finish = (status: SwarmStatus, note: string): SwarmResult => {
    const limit = gate.limit()
    const text = renderReport(input, ledger, { status, note, pr }, readTree(objects, ledger, prices), limit === undefined ? undefined : { limit, spent: gate.spent() }, deps.storage?.())
    deps.files.write('report.md', text)
    return { status, pr, report: text }
  }
  try {
    await objects.run()
    const run = objects.ledger(runObject)
    const end = run.get<UnitReport>(runKeys.end)
    if (!end) {
      const paused = run.get<string>(runKeys.paused)
      if (paused !== undefined) throw new PausedError(paused)
      throw new Error('the run is stuck: no unit runs, no report waits, and no question is open')
    }
    if (end.status !== 'done') return finish('failed', `The root reported ${end.status}: ${end.summary}`)
    const title = end.title ?? input.runId
    const union = objects.ledger(rootId).get<Overlay>(keys.union) ?? {}
    pr = await step(ledger, 'pr', () => deps.deliver({ branch: `factory/${input.runId}`, layers: [union], message: title, title, body: prBody(input, readTree(objects, ledger, prices), end) }))
    return finish('ready', 'The PR is a draft. CI and the review are next.')
  } catch (error) {
    if (error instanceof BudgetStop) return finish('stopped', `The run ${error.message}. Reason: cost budget.`)
    throw error
  }
}

/**
 * The logic of each object: runFactory for runObject, and unitFactory for each unit. When the root ends with a report
 * other than done, runObject ends the root, and the root ends the units that still run. They cannot change the result.
 */
function swarmFactory(): UnitFactory<SwarmServices> {
  const checkParts = { checks }
  const parts: SwarmParts = { prompts, checks, program: programPart(checkParts), manager: managerPart(checkParts) }
  const units = unitFactory(parts)
  const run = runFactory({ prompts })
  return (host) => {
    if (host.id !== runObject) return units(host)
    const logic = run(host)
    return {
      receive(envelope) {
        const before = host.ledger.get(runKeys.end)
        logic.receive(envelope)
        const end = host.ledger.get<UnitReport>(runKeys.end)
        if (before === undefined && end && end.status !== 'done') sendMessage(host, rootId, { type: 'end', reason: 'cancelled' })
      },
      wake: () => logic.wake(),
    }
  }
}

/**
 * What the report reads of one unit object: its record, the table of its children, the files of its changes for its
 * manager, the count of the files in its own overlay, and its program run.
 */
type UnitView = { record: UnitRecord; children: ChildEntry[]; files: string[]; overlay: number; run: ProgramRun | undefined }

/**
 * The units of the run, the root first, each manager before its children, and the summary of each subtree. The report
 * reads each object one time, at the end of the run.
 */
type TreeView = { units: UnitView[]; questions: number; prices: Prices; summaryOf(id: string): UnitSummary | undefined }

function readTree(objects: UnitObjects, ledger: Ledger, prices: Prices): TreeView {
  const units: UnitView[] = []
  const walk = (id: string) => {
    const own = objects.ledger(id)
    const record = own.get<UnitRecord>(keys.record)
    if (!record) return
    const children = (own.get<string[]>(keys.children) ?? []).flatMap((child) => own.get<ChildEntry>(keys.child(child)) ?? [])
    const overlay = own.get<Overlay>(keys.overlay) ?? {}
    const changes = record.unit.kind === 'build' ? overlay : (own.get<Overlay>(keys.union) ?? {})
    units.push({ record, children, files: Object.keys(changes), overlay: Object.keys(overlay).length, run: own.get<ProgramRun>(keys.programRun) })
    for (const child of children) walk(child.unit.id)
  }
  walk(rootId)
  const byId = new Map(units.map((view) => [view.record.unit.id, view]))
  const summaries = new Map<string, UnitSummary>()
  // The state of a unit in a summary. The root shows its last report, also after runObject ended it.
  const shown = ({ record, children }: UnitView) => {
    if (record.state === 'ended' && record.parent !== null) return record.ended ?? 'ended'
    if (record.state === 'running') return 'running'
    return record.unit.kind !== 'build' && children.some(isActive) ? 'waiting' : (record.reports.at(-1)?.status ?? 'waiting')
  }
  const summaryOf = (id: string): UnitSummary | undefined => {
    const known = summaries.get(id)
    if (known) return known
    const view = byId.get(id)
    if (!view) return undefined
    const states = new Map<string, number>()
    const add = (name: string, count: number) => states.set(name, (states.get(name) ?? 0) + count)
    add(shown(view), 1)
    // The spend of the agent of the unit. A model without a price gives no spend.
    const row = agentUsage(ledger, id)
    const price = row && priceOf(prices, row.model)
    let usd: number | undefined = !row ? 0 : price ? costOf(row.tokens, price) : undefined
    let units = 1
    let questions = view.record.state === 'ended' ? 0 : view.record.asked.length
    for (const child of view.children) {
      const summary = summaryOf(child.unit.id)
      if (!summary) continue
      units += summary.units
      usd = usd === undefined || summary.usd === undefined ? undefined : usd + summary.usd
      // An ended child shows its whole subtree with its ended reason.
      if (child.state === 'ended') {
        add(child.ended ?? 'ended', summary.units)
        continue
      }
      for (const [name, count] of summary.states) add(name, count)
      questions += summary.questions
    }
    const summary = { units, states: [...states], usd, questions }
    summaries.set(id, summary)
    return summary
  }
  const questions = objects.ledger(runObject).get<unknown[]>(runKeys.questions)?.length ?? 0
  return { units, questions, prices, summaryOf }
}

/** The result of a unit: its last report, or why it ended. The root shows its last report, also after runObject ended it. */
function resultOf(record: UnitRecord): string {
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
      return `| ${unit.id} | ${unit.kind} | ${unit.model} | ${scope} | ${result} | ${record.turns.length} | ${files.length} |`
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
      const failed = run?.shards.filter((shard) => shard.status === 'failed').length ?? 0
      return `| ${record.unit.id} | ${run?.number ?? 0} | ${run?.shards.length ?? 0} | ${failed} | ${children.length} |`
    }),
  ]
}

/** The commands of an oracle, and its files. */
const oracleText = (oracle: UnitRecord['unit']['oracle']) => `${oracle.commands.join(', ') || 'none'}${oracle.files.length > 0 ? ` on ${oracle.files.join(', ')}` : ''}`

/** The summary of the root first, and the run, its oracle and its units in a collapsed block. */
function prBody(input: SwarmInput, tree: TreeView, end: UnitReport): string {
  const root = tree.units[0]!.record
  return [
    end.summary,
    '',
    '<details><summary>Run, oracle and units</summary>',
    '',
    `agent-factory swarm run \`${input.runId}\` (${input.source}) opened this draft PR. The root oracle passed on the union of the units: ${oracleText(root.unit.oracle)}. Each other unit passed its own oracle, which it could not change.`,
    '',
    ...unitRows(tree.units),
    '',
    '</details>',
  ].join('\n')
}

/** The median of a list of numbers, or undefined for an empty list. */
function median(values: number[]): number | undefined {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length === 0 ? undefined : sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1]! + sorted[middle]!) / 2
}

/**
 * The measurements of section 13 that a run on Node can give, and a line for each that waits for a later phase. The
 * spend of a unit is the spend of its agent, with its subagents. The summary of a subtree gives its spend. A spend
 * that includes a model without a price is not known.
 */
function measurements(ledger: Ledger, tree: TreeView, storage: { rows: number; bytes: number } | undefined): string[] {
  const { prices, summaryOf } = tree
  const units = tree.units.map((view) => view.record)
  const spend = new Map<string, number>()
  const unpriced = new Set<string>()
  for (const row of usageOf(ledger).agents) {
    const price = priceOf(prices, row.model)
    if (price) spend.set(row.step, (spend.get(row.step) ?? 0) + costOf(row.tokens, price))
    else unpriced.add(row.step)
  }
  const spendOf = (records: UnitRecord[]) =>
    records.some((record) => unpriced.has(record.unit.id)) ? undefined : records.reduce((sum, record) => sum + (spend.get(record.unit.id) ?? 0), 0)
  const usd = (value: number | undefined) => (value === undefined ? 'no price' : formatUsd(value))
  const perThousand = (count: number) => Math.round((count / units.length) * 1000)
  const builds = units.filter((record) => record.unit.kind === 'build')
  const managers = tree.units.filter(({ record }) => record.unit.kind !== 'build')
  const models = [...new Set(builds.map((record) => record.unit.model))].sort()
  const first = models.map((model) => {
    const own = builds.filter((record) => record.unit.model === model)
    return `${model}: ${own.filter((record) => record.reports[0]?.status === 'done').length} of ${own.length}`
  })
  const shards = tree.units
    .filter(({ record }) => record.unit.kind === 'program')
    .map(({ record, run }) => `${record.unit.id}: ${run?.shards.filter((shard) => shard.status === 'failed').length ?? 0} of ${run?.shards.length ?? 0}`)
  const directed = managers.map(({ record, children }) => {
    const replaced = children.filter((child) => child.ended === 'replaced').length
    return `${record.unit.id}: ${record.refused}, ${record.starts}, ${replaced}, ${record.turns.length}`
  })
  const root = tree.units[0]!
  // A report reached a turn of the root when it is no longer pending.
  const reports = root.children.reduce((sum, child) => sum + child.reports - child.pending.length, 0)
  const subagents = (record: UnitRecord) =>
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
    `| Model cost for each build unit, median | ${usd(median(builds.flatMap((record) => spendOf([record]) ?? [])))} |`,
    `| Build units done in their first report, by model | ${first.join('; ') || 'none'} |`,
    `| Failed shards of each program | ${shards.join('; ') || 'none'} |`,
    `| Refused done reports, starts, replaced units and turns of each manager | ${directed.join('; ')} |`,
    `| Reports to the root agent, for each 1,000 units | ${perThousand(reports)} |`,
    `| User questions, for each 1,000 units | ${perThousand(tree.questions)} |`,
    `| Subagents of each manager | ${managers.map(({ record }) => `${record.unit.id}: ${subagents(record)}`).join('; ')} |`,
    `| Jobs that the pool answers from its results | ${counts.kept} of ${counts.jobs} |`,
    `| Flaky commands | ${flaky.join(', ') || 'none'} |`,
    '| Findings in samples, for each 100 build units | Not measured: samples come in S3 |',
    '| Scheduler time for each unit, from 10^3 to 10^6 units | Not measured: S2 |',
    '',
    '| Subtree | Units | Spend |',
    '| --- | ---: | ---: |',
    `| r (its own agent) | 1 | ${usd(spendOf([root.record]))} |`,
    ...root.children.flatMap(({ unit }) => {
      const summary = summaryOf(unit.id)
      return summary ? [`| ${unit.id} | ${summary.units} | ${usd(summary.usd)} |`] : []
    }),
  ]
}

function renderReport(
  input: SwarmInput,
  ledger: Ledger,
  result: { status: SwarmStatus; note: string; pr: { url: string } | null },
  tree: TreeView,
  budget: { limit: number; spent: number } | undefined,
  storage: { rows: number; bytes: number } | undefined,
): string {
  const root = tree.units[0]?.record
  const end = root?.reports.at(-1)
  const summary = tree.summaryOf(rootId)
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
          '## Units',
          '',
          ...unitRows(tree.units),
          ...programRows(tree.units),
          ...measurements(ledger, tree, storage),
        ]
      : []),
    '',
    ...usageSection(usageOf(ledger).agents, tree.prices, budget),
  ].join('\n')
}
