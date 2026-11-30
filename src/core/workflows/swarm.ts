import type { Contracts } from 'nanocode-ts'
import type { FileSystem } from 'nanocode-ts/bash'
import { isProtected, type RepoConfig } from '../checks.ts'
import type { Clock } from '../clock.ts'
import { step, type Ledger } from '../ledger.ts'
import type { JobPool, Overlay } from '../overlay.ts'
import type { AgentStore, DataStore, Files, Guides } from '../platform.ts'
import { isStrictPath, presentProfiles } from '../profiles.ts'
import type { Credentials } from '../providers.ts'
import { asker, type Channel } from '../questions.ts'
import type { ModelChoice } from '../roles.ts'
import { StopError } from '../stop.ts'
import { BudgetStop, budgetGate, checkPriced, resolveBudget, usageOf, usageSection, type Prices } from '../usage.ts'
import { defaultAllowedModels } from './code-review-loop.ts'
import { limiter, overlayState, programRun, rootId, treeOf, unionOf, unitTree, type SwarmContext, type UnitRecord, type UnitReport } from './swarm-units.ts'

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
  log(line: string): void
}

export type SwarmStatus = 'ready' | 'failed' | 'stopped'
export type SwarmResult = { status: SwarmStatus; pr: { number: number; url: string } | null; report: string }

const defaultParallel = 4
const defaultWakeMs = 60_000

/**
 * A swarm run: the root agent plans, starts units and directs them with tools that the host checks (SD1). When the
 * root reports done and its union passes the root oracle, the host opens one draft PR.
 */
export async function swarm(input: SwarmInput, deps: SwarmDeps): Promise<SwarmResult> {
  const { ledger } = deps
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
    host: { module: deps.module, store: deps.store, ledger, credentials: deps.credentials, dispatch: deps.dispatch, log: deps.log, beforeTurn: gate.check, clock: deps.clock },
    stackGuides: [...new Set(active.flatMap((profile) => profile.guides))],
    rails: { allowedModels: allowed, config: input.config, isProtected: (path) => isProtected(input.config, path), isStrict: isStrictPath },
    slots: limiter(input.parallel ?? defaultParallel),
    priced(models) {
      if (budget !== undefined) checkPriced(models, prices)
    },
    questions: asker(ledger, deps.channel, input.runId, deps.log, { recommend }),
    wakeMs: deps.wakeMs ?? defaultWakeMs,
  }
  let pr: { number: number; url: string } | null = null
  const finish = (status: SwarmStatus, note: string): SwarmResult => {
    const limit = gate.limit()
    const text = renderReport(input, ledger, { status, note, pr }, prices, limit === undefined ? undefined : { limit, spent: gate.spent() })
    deps.files.write('report.md', text)
    return { status, pr, report: text }
  }
  try {
    const end = await unitTree(context).run()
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

function prBody(input: SwarmInput, ledger: Ledger, end: UnitReport): string {
  const units = treeOf(ledger)
  const root = units[0]!
  return [
    end.summary,
    '',
    `A swarm run of agent-factory (${input.runId}): ${units.length - 1} units, each checked by an oracle that it could not change.`,
    '',
    ...unitRows(ledger, units),
    '',
    `Root oracle: ${root.unit.oracle.commands.join(', ')}, passed on the union.`,
  ].join('\n')
}

function renderReport(input: SwarmInput, ledger: Ledger, result: { status: SwarmStatus; note: string; pr: { url: string } | null }, prices: Prices, budget: { limit: number; spent: number } | undefined): string {
  const units = treeOf(ledger)
  const root = units[0]
  const end = root?.reports.at(-1)
  return [
    `# Swarm run: ${end?.title ?? input.runId}`,
    '',
    `- Result: ${result.status.toUpperCase()}. ${result.note}`,
    `- Source: ${input.source}, base ${input.baseRef} at ${input.base.slice(0, 12)}`,
    ...(result.pr ? [`- PR: ${result.pr.url}`] : []),
    ...(root
      ? [
          `- Root oracle: ${root.unit.oracle.commands.join(', ') || 'none'}${root.unit.oracle.files.length > 0 ? ` on ${root.unit.oracle.files.join(', ')}` : ''}`,
          `- Frozen files of the root: ${root.frozen?.join(', ') || 'none'}`,
          `- Files of the root: ${Object.keys(overlayState(ledger, rootId).get()).length}`,
          '',
          '## Units',
          '',
          ...unitRows(ledger, units),
          ...programRows(ledger, units),
        ]
      : []),
    '',
    ...usageSection(usageOf(ledger).agents, prices, budget),
  ].join('\n')
}
