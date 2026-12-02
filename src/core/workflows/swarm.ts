import type { Contracts } from 'nanocode-ts'
import type { FileSystem } from 'nanocode-ts/bash'
import type { runTurn } from '../agent.ts'
import { isProtected, type RepoConfig } from '../checks.ts'
import type { Clock } from '../clock.ts'
import { countJobs, jobCounts } from '../job-keys.ts'
import { step, type Ledger } from '../ledger.ts'
import type { JobPool, Overlay } from '../overlay.ts'
import type { AgentStore, DataStore, Files, Guides } from '../platform.ts'
import { isStrictPath, presentProfiles } from '../profiles.ts'
import type { Credentials } from '../providers.ts'
import { asker, type Channel } from '../questions.ts'
import type { ModelChoice } from '../roles.ts'
import { StopError } from '../stop.ts'
import { subagentKey, type SubagentRecord } from '../subagents.ts'
import { BudgetStop, budgetGate, checkPriced, costOf, formatUsd, priceOf, resolveBudget, usageOf, usageSection, type Prices } from '../usage.ts'
import { defaultAllowedModels } from './code-review-loop.ts'
import { limiter, overlayState, programRun, rootId, summaryText, treeOf, unionOf, unitRecord, unitTree, type SwarmContext, type UnitRecord, type UnitReport, type UnitSummary } from './swarm-units.ts'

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
  const context: SwarmContext = {
    input,
    deps,
    host: { module: deps.module, store: deps.store, ledger, credentials: deps.credentials, dispatch: deps.dispatch, log: deps.log, beforeTurn: gate.check, clock: deps.clock, transportWaits },
    profiles: active,
    stackGuides: [...new Set(active.flatMap((profile) => profile.guides))],
    rails: { allowedModels: allowed, config: input.config, isProtected: (path) => isProtected(input.config, path), isStrict: isStrictPath },
    slots: limiter(input.parallel ?? defaultParallel),
    priced(models) {
      if (budget !== undefined) checkPriced(models, prices)
    },
    questions: asker(ledger, deps.channel, input.runId, deps.log, { recommend }),
    wakeMs: deps.wakeMs ?? defaultWakeMs,
  }
  const tree = unitTree(context)
  let pr: { number: number; url: string } | null = null
  const finish = (status: SwarmStatus, note: string): SwarmResult => {
    const limit = gate.limit()
    const text = renderReport(input, ledger, { status, note, pr }, { prices, summaryOf: tree.summaryOf }, limit === undefined ? undefined : { limit, spent: gate.spent() }, deps.storage?.())
    deps.files.write('report.md', text)
    return { status, pr, report: text }
  }
  try {
    const end = await tree.run()
    if (end.status !== 'done') return finish('failed', `The root reported ${end.status}: ${end.summary}`)
    const title = end.title ?? input.runId
    const union = ledger.get<Overlay>(`union:${rootId}`) ?? {}
    pr = await step(ledger, 'pr', () => deps.deliver({ branch: `factory/${input.runId}`, layers: [union], message: title, title, body: prBody(input, ledger, end) }))
    return finish('ready', 'The PR is a draft. CI and the review are next.')
  } catch (error) {
    if (error instanceof BudgetStop) return finish('stopped', `The run ${error.message}. Reason: cost budget.`)
    throw error
  }
}

/** The result of a unit: its last report, or why it ended. */
function resultOf(record: UnitRecord): string {
  if (record.state === 'ended') return record.ended ?? 'ended'
  const last = record.reports.at(-1)
  return last ? `${last.status}: ${last.summary}` : 'running'
}

/** A row for each unit, each manager before its children. */
function unitRows(ledger: Ledger, units: UnitRecord[]): string[] {
  return [
    '| Unit | Kind | Model | Scope | Result | Turns | Files |',
    '| --- | --- | --- | --- | --- | ---: | ---: |',
    ...units.map((record) => {
      const { unit } = record
      const scope = unit.scope.includes('') ? 'all' : unit.scope.join(', ')
      const result = resultOf(record).replace(/\|/g, '/').replace(/\n/g, ' ').slice(0, 160)
      return `| ${unit.id} | ${unit.kind} | ${unit.model} | ${scope} | ${result} | ${record.turns.length} | ${Object.keys(unionOf(ledger, record)).length} |`
    }),
  ]
}

/** The script runs of each program unit: the counts of its last run, and its build units. */
function programRows(ledger: Ledger, units: UnitRecord[]): string[] {
  const programs = units.filter((record) => record.unit.kind === 'program')
  if (programs.length === 0) return []
  return [
    '',
    '## Programs',
    '',
    '| Program | Runs | Shards | Failed shards | Build units |',
    '| --- | ---: | ---: | ---: | ---: |',
    ...programs.map((record) => {
      const run = programRun(ledger, record.unit.id)
      const failed = run?.shards.filter((shard) => shard.status === 'failed').length ?? 0
      return `| ${record.unit.id} | ${run?.number ?? 0} | ${run?.shards.length ?? 0} | ${failed} | ${record.children.length} |`
    }),
  ]
}

/** The commands of an oracle, and its files. */
const oracleText = (oracle: UnitRecord['unit']['oracle']) => `${oracle.commands.join(', ') || 'none'}${oracle.files.length > 0 ? ` on ${oracle.files.join(', ')}` : ''}`

/** The summary of the root first, and the run, its oracle and its units in a collapsed block. */
function prBody(input: SwarmInput, ledger: Ledger, end: UnitReport): string {
  const units = treeOf(ledger)
  const root = units[0]!
  return [
    end.summary,
    '',
    '<details><summary>Run, oracle and units</summary>',
    '',
    `agent-factory swarm run \`${input.runId}\` (${input.source}) opened this draft PR. The root oracle passed on the union of the units: ${oracleText(root.unit.oracle)}. Each other unit passed its own oracle, which it could not change.`,
    '',
    ...unitRows(ledger, units),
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

/** What the report reads about spend: the prices of the run, and the summary of each unit from the view of the scheduler. */
type Spend = { prices: Prices; summaryOf(id: string): UnitSummary | undefined }

/**
 * The measurements of section 13 that a run on Node can give, and a line for each that waits for a later phase. The
 * spend of a unit is the spend of its agent, with its subagents. The summary of a subtree gives its spend. A spend
 * that includes a model without a price is not known.
 */
function measurements(ledger: Ledger, units: UnitRecord[], { prices, summaryOf }: Spend, storage: { rows: number; bytes: number } | undefined): string[] {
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
  const managers = units.filter((record) => record.unit.kind !== 'build')
  const models = [...new Set(builds.map((record) => record.unit.model))].sort()
  const first = models.map((model) => {
    const own = builds.filter((record) => record.unit.model === model)
    return `${model}: ${own.filter((record) => record.reports[0]?.status === 'done').length} of ${own.length}`
  })
  const programs = units.filter((record) => record.unit.kind === 'program')
  const shards = programs.map((record) => {
    const run = programRun(ledger, record.unit.id)
    return `${record.unit.id}: ${run?.shards.filter((shard) => shard.status === 'failed').length ?? 0} of ${run?.shards.length ?? 0}`
  })
  const directed = managers.map((record) => {
    const replaced = record.children.filter((child) => unitRecord(ledger, child)?.ended === 'replaced').length
    return `${record.unit.id}: ${record.refused}, ${record.starts}, ${replaced}, ${record.turns.length}`
  })
  const root = units[0]!
  const reports = Object.values(root.delivered).reduce((sum, count) => sum + count, 0)
  const questions = ledger.get<unknown[]>('user-questions')?.length ?? 0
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
    `| User questions, for each 1,000 units | ${perThousand(questions)} |`,
    `| Subagents of each manager | ${managers.map((record) => `${record.unit.id}: ${subagents(record)}`).join('; ')} |`,
    `| Jobs that the pool answers from its results | ${counts.kept} of ${counts.jobs} |`,
    `| Flaky commands | ${flaky.join(', ') || 'none'} |`,
    '| Findings in samples, for each 100 build units | Not measured: samples come in S3 |',
    '| Scheduler time for each unit, from 10^3 to 10^6 units | Not measured: S2 |',
    '',
    '| Subtree | Units | Spend |',
    '| --- | ---: | ---: |',
    `| r (its own agent) | 1 | ${usd(spendOf([root]))} |`,
    ...root.children.flatMap((id) => {
      const summary = summaryOf(id)
      return summary ? [`| ${id} | ${summary.units} | ${usd(summary.usd)} |`] : []
    }),
  ]
}

function renderReport(
  input: SwarmInput,
  ledger: Ledger,
  result: { status: SwarmStatus; note: string; pr: { url: string } | null },
  spend: Spend,
  budget: { limit: number; spent: number } | undefined,
  storage: { rows: number; bytes: number } | undefined,
): string {
  const units = treeOf(ledger)
  const root = units[0]
  const end = root?.reports.at(-1)
  const summary = spend.summaryOf(rootId)
  return [
    `# Swarm run: ${end?.title ?? input.runId}`,
    '',
    `- Result: ${result.status.toUpperCase()}. ${result.note}`,
    ...(summary ? [`- Summary: ${summaryText(summary)}`] : []),
    `- Source: ${input.source}, base ${input.baseRef} at ${input.base.slice(0, 12)}`,
    ...(result.pr ? [`- PR: ${result.pr.url}`] : []),
    ...(root
      ? [
          `- Root oracle: ${oracleText(root.unit.oracle)}`,
          `- Frozen files of the root: ${root.frozen?.join(', ') || 'none'}`,
          `- Files of the root: ${Object.keys(overlayState(ledger, rootId).get()).length}`,
          '',
          '## Units',
          '',
          ...unitRows(ledger, units),
          ...programRows(ledger, units),
          ...measurements(ledger, units, spend, storage),
        ]
      : []),
    '',
    ...usageSection(usageOf(ledger).agents, spend.prices, budget),
  ].join('\n')
}
