import type { Contracts } from 'nanocode-ts'
import type { FileSystem } from 'nanocode-ts/bash'
import { runTurn, submitOnce, type AgentHost, type AgentSpec, type HostTools } from '../agent.ts'
import { checkTails, failureText, isProtected, type CheckResult, type RepoConfig } from '../checks.ts'
import type { Clock } from '../clock.ts'
import { step, type Ledger } from '../ledger.ts'
import { overlayFileSystem, unionOverlays, type JobPool, type Overlay, type OverlayState } from '../overlay.ts'
import { inScope } from '../plan.ts'
import type { AgentStore, DataStore, Files, Guides } from '../platform.ts'
import { pool } from '../pool.ts'
import { isStrictPath, presentProfiles } from '../profiles.ts'
import type { Credentials, Provider } from '../providers.ts'
import { PausedError, type Channel } from '../questions.ts'
import { instructions, swarmRoles, type ModelChoice, type Role } from '../roles.ts'
import { StopError } from '../stop.ts'
import { checkUnits, oracleCommands, oracleProblems, providerOf, unitInputSchema, type Oracle, type Unit } from '../units.ts'
import { BudgetStop, budgetGate, checkPriced, resolveBudget, usageOf, usageSection, type Prices } from '../usage.ts'
import { allowFiles, createWorkspace, guard, readOnly } from '../workspace.ts'
import { defaultAllowedModels } from './code-review-loop.ts'

/**
 * The models of a swarm run. Each unit names its own model. The root session and the repair unit use these. `second`
 * gives the model of the second session of a failed unit, by the provider of its first session.
 */
export type SwarmModels = { root: ModelChoice; repair: ModelChoice; second: Record<Provider, ModelChoice> }

const opus: ModelChoice = { provider: 'claude', model: 'claude-opus-5-5', thinking: 'high' }
const sol: ModelChoice = { provider: 'codex', model: 'gpt-6.2-sol', thinking: 'high' }

/** The second session of a failed unit runs on the other model family. */
export const defaultSwarmModels: SwarmModels = { root: opus, repair: opus, second: { claude: sol, codex: opus } }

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
  /** At most this many units at the same time. */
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
  /** Where the user answers the question of the cost budget. */
  channel: Channel
  /** The base commit, as a file system that agents read. */
  base: FileSystem.FileSystem
  /** The blobs of the overlays. */
  blobs: DataStore
  jobs: JobPool
  /** Writes the final tree on a new branch, pushes it, and opens a draft PR. */
  deliver(delivery: Delivery): Promise<{ number: number; url: string }>
  clock?: Clock
  log(line: string): void
}

export type SwarmStatus = 'ready' | 'failed' | 'stopped'
export type SwarmResult = { status: SwarmStatus; pr: { number: number; url: string } | null; report: string }

/** What the root session submits, after the host checks it. */
export type RootPlan = { title: string; summary: string; oracle: Oracle; frozen: string[]; units: Unit[] }

/** The end of one unit. `sessions` counts its agent sessions. A failed unit gives the reason of its last session. */
export type UnitOutcome = { id: string; status: 'passed' | 'failed'; sessions: number; summary: string; reason?: string; files: string[] }

type UnitLog = { summary: string; blocked: string }

const defaultParallel = 4
const rootId = 'r'
const repairId = 'r.repair'

const strings = { type: 'array', items: { type: 'string' } }

const submitSwarmPlan: Contracts.HostTool = {
  name: 'submit_swarm_plan',
  description:
    'Submit the plan of the run one time: a title, a summary, the root oracle, the files that you wrote for the units (frozen), and the build units. ' +
    'The host checks the rails of each unit, and runs each oracle on the base tree with your files to compare it with its base value. It refuses the plan and lists each problem when one fails.',
  parameters: {
    type: 'object',
    properties: {
      title: { type: 'string', description: 'The title of the PR' },
      summary: { type: 'string' },
      oracle: { ...unitInputSchema.properties.oracle, description: 'The root oracle: the checks that show that the whole change works' },
      frozen: { ...strings, description: 'Each file that you wrote in /repo for the units, relative to the repository root' },
      units: { type: 'array', items: unitInputSchema },
    },
    required: ['title', 'summary', 'oracle', 'frozen', 'units'],
    additionalProperties: false,
  },
}

const runOracleTool: Contracts.HostTool = {
  name: 'run_oracle',
  description: 'Run the oracle of your unit on the base tree with the frozen files and your changes. It gives the name, the status and the end of the output of each command.',
  parameters: { type: 'object', properties: {}, additionalProperties: false },
}

const submitUnit: Contracts.HostTool = {
  name: 'submit_unit',
  description:
    'Submit your unit one time. The host runs the oracle, and refuses the submit while a command fails. ' +
    'When you cannot finish, give the reason in blocked, and the oracle does not run. Else blocked is an empty string.',
  parameters: { type: 'object', properties: { summary: { type: 'string' }, blocked: { type: 'string' } }, required: ['summary', 'blocked'], additionalProperties: false },
}

/** What every agent of one swarm run shares. */
type SwarmContext = { input: SwarmInput; deps: SwarmDeps; host: AgentHost; stackGuides: string[] }

const overlayState = (ledger: Ledger, id: string): OverlayState => ({
  get: () => ledger.get<Overlay>(`overlay:${id}`) ?? {},
  set: (overlay) => ledger.put(`overlay:${id}`, overlay),
})

/** The paths that an overlay writes, for the commands with {files}. Removed paths are not files. */
const written = (overlay: Overlay) => Object.keys(overlay).filter((path) => overlay[path] !== null)

/** A path that an agent gives, relative to the repository root. */
const repoPath = (path: string) => path.replace(/^\/repo\//, '').replace(/^\/+/, '')

/** The base tree with these layers on it, for agents to read. */
const layered = (context: SwarmContext, layers: Overlay[]) =>
  readOnly(layers.reduce((tree, layer) => overlayFileSystem(tree, context.deps.blobs, { get: () => layer, set: () => {} }), context.deps.base))

/** Runs an oracle on the base with these layers. It passes when no command fails. A command with {files} and no matching file does not run. */
async function runOracle(context: SwarmContext, oracle: Oracle, layers: Overlay[]): Promise<{ passed: boolean; results: CheckResult[] }> {
  const changed = written(unionOverlays(layers).overlay)
  const results = await context.deps.jobs.run(layers, oracleCommands(oracle, context.input.config, changed))
  return { passed: results.every((result) => result.status !== 'fail'), results }
}

function agentSpec(context: SwarmContext, id: string, role: Role, model: ModelChoice, workspace: Contracts.WorkspaceHost, tools: HostTools): AgentSpec {
  return { id, ...model, instructions: instructions(role, { read: context.deps.guides.read, stackGuides: context.stackGuides }), tools, workspace, turnMs: role.turnMs }
}

/** The oracle commands of the config, for the agents that write oracles. */
function oracleCommandList(config: RepoConfig): string {
  const command = (check: RepoConfig['checks'][string]) => (typeof check === 'string' ? check : check.command)
  return [
    ...Object.entries(config.checks).map(([name, check]) => `check:${name}  ${command(check)}`),
    ...Object.entries(config.ci ?? {}).map(([name, check]) => `ci:${name}  ${command(check)}`),
    ...(config.tests ? [`tests  ${config.tests.command} (on the files of the oracle)`] : []),
  ].join('\n')
}

/**
 * The root session: it reads the ask and the repository, writes the files that the units share, and submits the plan.
 * The host refuses a plan whose units break a rail, whose frozen files are not the files that the session wrote, or
 * whose oracles do not give their base value on the base tree with the frozen files. Same command lines run one time.
 */
async function planRoot(context: SwarmContext): Promise<RootPlan> {
  const { input, deps } = context
  const state = overlayState(deps.ledger, rootId)
  const tree = overlayFileSystem(deps.base, deps.blobs, state)
  const repo = allowFiles(guard(tree, (path) => isProtected(input.config, path)), (path) => !isStrictPath(path))
  const allowed = input.allowedModels ?? defaultAllowedModels
  const review = { '/ask.md': input.ask, '/oracle-commands.txt': oracleCommandList(input.config) }
  const workspace = await createWorkspace({ repo, review, guides: deps.guides.mounts })
  const check = async (submitted: unknown): Promise<RootPlan> => {
    const plan = submitted as Partial<RootPlan> & { units?: unknown }
    const problems: string[] = []
    if (typeof plan?.title !== 'string' || !plan.title.trim()) problems.push('title is empty')
    if (typeof plan?.summary !== 'string' || !plan.summary.trim()) problems.push('summary is empty')
    const overlay = state.get()
    const frozen = (Array.isArray(plan?.frozen) ? plan.frozen : []).filter((path): path is string => typeof path === 'string').map(repoPath)
    for (const path of frozen) if (!written(overlay).includes(path)) problems.push(`frozen: ${path} is not a file that you wrote`)
    for (const path of Object.keys(overlay)) if (!frozen.includes(path)) problems.push(`you changed ${path}, which is not in frozen. The root writes only the files that the units share`)
    problems.push(...oracleProblems(plan?.oracle, input.config, []).map((problem) => `root ${problem}`))
    let units: Unit[] = []
    try {
      units = checkUnits({ id: rootId, scope: [''], depth: 0, frozen, siblings: [] }, plan?.units, {
        allowedModels: allowed,
        config: input.config,
        isProtected: (path) => isProtected(input.config, path),
        isStrict: isStrictPath,
      })
    } catch (error) {
      problems.push(...(error as Error).message.split('\n'))
    }
    units.forEach((unit, index) => {
      if (unit.kind !== 'build') problems.push(`unit ${index + 1}: this version of the swarm runs only build units`)
    })
    for (const file of [...new Set([...(plan?.oracle?.files ?? []), ...units.flatMap((unit) => unit.oracle.files)])])
      if (!(await tree.stat(`/${file}`))) problems.push(`the oracle file ${file} is not in the base tree or in your files`)
    if (problems.length > 0) throw new Error(problems.join('\n'))
    // The base values. An oracle that passes on the base cannot show the work of a unit, and one that fails cannot show that nothing broke.
    const lines = new Map<string, Promise<boolean>>()
    const passes = async (oracle: Oracle) => {
      for (const { name, command } of oracleCommands(oracle, input.config, [])) {
        let result = lines.get(command)
        if (!result) lines.set(command, (result = deps.jobs.run([overlay], [{ name, command }]).then((results) => results.every((entry) => entry.status !== 'fail'))))
        if (!(await result)) return false
      }
      return true
    }
    const named = [{ name: 'the root oracle', oracle: plan.oracle as Oracle }, ...units.map((unit, index) => ({ name: `unit ${index + 1}`, oracle: unit.oracle }))]
    const actual = await Promise.all(named.map(({ oracle }) => passes(oracle)))
    const wrong = named.filter(({ oracle }, index) => (actual[index] ? 'passes' : 'fails') !== oracle.base)
    if (wrong.length > 0)
      throw new Error(wrong.map(({ name, oracle }) => `${name}: the oracle ${oracle.base === 'fails' ? 'passes' : 'fails'} on the base tree with your files, but base says ${oracle.base}`).join('\n'))
    return { title: plan.title!.trim(), summary: plan.summary!.trim(), oracle: plan.oracle as Oracle, frozen, units }
  }
  const tools = submitOnce(context.host, `output:${rootId}`, submitSwarmPlan, check)
  const prompt = [
    'Plan this swarm run. Nobody has planned or written code yet.',
    '',
    '- The ask: /review/ask.md',
    '- The repository: /repo, at the base commit. Write here only the files that the units share.',
    '- The oracle commands: /review/oracle-commands.txt',
    `- The models for units: ${allowed.join(', ')}`,
    '',
    'Call submit_swarm_plan one time.',
  ].join('\n')
  return runTurn(context.host, agentSpec(context, rootId, swarmRoles.root, input.models.root, workspace, tools), prompt, 'submit_swarm_plan')
}

/** One unit of work: its agent sessions in order, the layers under its overlay, what it may write, and its oracle. */
type UnitJob = { id: string; sessions: ModelChoice[]; layers: Overlay[]; allow(path: string): boolean; oracle: Oracle; review: Record<string, string>; prompt: string }

/**
 * The sessions of one unit, in order, until one passes. Each session sees the changes of the session before. A session
 * passes when its submit passes the oracle. A model error or a turn without a submit ends the session, and a budget
 * stop or a pause stops the run.
 */
async function runUnit(context: SwarmContext, job: UnitJob): Promise<UnitOutcome> {
  const { deps } = context
  const state = overlayState(deps.ledger, job.id)
  const tree = overlayFileSystem(layered(context, job.layers), deps.blobs, state)
  const repo = allowFiles(guard(tree, (path) => isProtected(context.input.config, path)), (path) => job.allow(path) && !isStrictPath(path))
  const workspace = await createWorkspace({ repo, review: job.review, guides: deps.guides.mounts })
  const oracle = () => runOracle(context, job.oracle, [...job.layers, state.get()])
  let reason = ''
  for (const [index, model] of job.sessions.entries()) {
    const id = index === 0 ? job.id : `${job.id}-${index + 1}`
    const tools: HostTools = {
      run_oracle: { definition: runOracleTool, call: async () => checkTails((await oracle()).results) },
      ...submitOnce(context.host, `output:${id}`, submitUnit, async (input) => {
        const log = input as UnitLog
        if (typeof log?.summary !== 'string' || !log.summary.trim() || typeof log.blocked !== 'string') throw new Error('summary and blocked are required')
        if (log.blocked.trim()) return log
        const { passed, results } = await oracle()
        if (passed) return log
        throw new Error(['the oracle fails. Fix the cause in your files, and submit again. When you cannot fix it, submit with the reason in blocked.', ...failureText(results.filter((result) => result.status === 'fail'))].join('\n'))
      }),
    }
    const prompt = index === 0 ? job.prompt : [`An earlier session of this unit did not finish: ${reason}`, 'Its changes are in your scope.', '', job.prompt].join('\n')
    try {
      const log = await runTurn<UnitLog>(context.host, agentSpec(context, id, swarmRoles.build, model, workspace, tools), prompt, 'submit_unit')
      if (!log.blocked.trim()) return { id: job.id, status: 'passed', sessions: index + 1, summary: log.summary, files: Object.keys(state.get()).sort() }
      reason = `blocked: ${log.blocked}`
    } catch (error) {
      if (error instanceof BudgetStop || error instanceof PausedError) throw error
      reason = error instanceof Error ? error.message.split('\n')[0]! : String(error)
    }
    context.host.log(`${id}: the session ended without a pass: ${reason}`)
  }
  return { id: job.id, status: 'failed', sessions: job.sessions.length, summary: '', reason, files: Object.keys(state.get()).sort() }
}

function unitText(unit: Unit, plan: RootPlan): string {
  return [
    `# Unit ${unit.id}`,
    '',
    unit.task,
    '',
    `- Your scope, the only files that you can write: ${unit.scope.join(', ')}`,
    `- Your oracle: ${unit.oracle.commands.join(', ')}${unit.oracle.files.length > 0 ? `, on ${unit.oracle.files.join(', ')}` : ''}`,
    `- The files that the root froze for the units, which you can read and cannot change: ${plan.frozen.join(', ') || 'none'}`,
    '',
    '## The plan of the run',
    '',
    plan.summary,
  ].join('\n')
}

/** A swarm run: the root plan, its build units at the same time, their union, the root oracle, and one draft PR. */
export async function swarm(input: SwarmInput, deps: SwarmDeps): Promise<SwarmResult> {
  const { ledger } = deps
  const allowed = input.allowedModels ?? defaultAllowedModels
  const fixed = [input.models.root, input.models.repair, ...Object.values(input.models.second)]
  const refused = fixed.filter((choice) => !allowed.includes(choice.model)).map((choice) => choice.model)
  if (refused.length > 0) throw new StopError(`models outside the allowed list (${allowed.join(', ')}): ${[...new Set(refused)].join(', ')}`)
  const missing = [...new Set(fixed.map((choice) => choice.provider))].filter((provider) => !deps.credentials[provider])
  if (missing.length > 0) throw new StopError(`no credential for ${missing.join(', ')}`)
  const prices = deps.prices ?? {}
  const budget = resolveBudget(ledger, input.budget, input.budgetOverride)
  if (budget !== undefined) checkPriced(fixed.map((choice) => choice.model), prices)
  const { budgetOverride: _override, ...recorded } = input
  ledger.put('input', recorded)
  const gate = budgetGate({ channel: deps.channel, ledger, log: deps.log, prices, recommend: input.config.questions === 'recommended', runId: input.runId })
  const active = await presentProfiles(async (path) => (await deps.base.stat(`/${path}`)) !== null)
  const context: SwarmContext = {
    input,
    deps,
    host: { module: deps.module, store: deps.store, ledger, credentials: deps.credentials, dispatch: deps.dispatch, log: deps.log, beforeTurn: gate.check, clock: deps.clock },
    stackGuides: [...new Set(active.flatMap((profile) => profile.guides))],
  }
  const report: ReportState = { input, plan: null, outcomes: [], root: null, repair: null, pr: null }
  const finish = (status: SwarmStatus, note: string): SwarmResult => {
    const limit = gate.limit()
    const text = renderReport(report, status, note, ledger, prices, limit === undefined ? undefined : { limit, spent: gate.spent() })
    deps.files.write('report.md', text)
    return { status, pr: report.pr, report: text }
  }
  try {
    const plan = (report.plan = await step(ledger, 'root', () => planRoot(context)))
    if (budget !== undefined) checkPriced(plan.units.map((unit) => unit.model), prices)
    const frozen = overlayState(ledger, rootId).get()
    report.outcomes = await pool(plan.units, input.parallel ?? defaultParallel, (unit) =>
      step(ledger, `unit:${unit.id}`, () =>
        runUnit(context, {
          id: unit.id,
          sessions: [{ provider: providerOf(unit.model), model: unit.model, thinking: 'high' }, input.models.second[providerOf(unit.model)]],
          layers: [frozen],
          allow: (path) => inScope(path, unit.scope),
          oracle: unit.oracle,
          review: { '/ask.md': input.ask, '/unit.md': unitText(unit, plan) },
          prompt: [`Do your unit ${unit.id} of this swarm run.`, '', '- Your unit: /review/unit.md', '- The ask: /review/ask.md', '', 'Edit the files of your scope in /repo. Use run_oracle while you work. Then call submit_unit one time.'].join('\n'),
        }),
      ),
    )
    const failed = report.outcomes.filter((outcome) => outcome.status === 'failed')
    if (failed.length > 0) return finish('failed', `${failed.length} of ${plan.units.length} units failed: ${failed.map((outcome) => outcome.id).join(', ')}`)
    const { overlay: union, conflicts } = unionOverlays([frozen, ...plan.units.map((unit) => overlayState(ledger, unit.id).get())])
    if (conflicts.length > 0) throw new Error(`the overlays of the units share paths: ${conflicts.join(', ')}`)
    report.root = await step(ledger, 'root-oracle', async () => {
      const { passed, results } = await runOracle(context, plan.oracle, [union])
      return { passed, failures: failureText(results.filter((result) => result.status === 'fail')).join('\n') }
    })
    const layers = [union]
    if (!report.root.passed) {
      report.repair = await step(ledger, 'repair', () =>
        runUnit(context, {
          id: repairId,
          sessions: [input.models.repair],
          layers: [union],
          allow: (path) => !plan.frozen.includes(path),
          oracle: plan.oracle,
          review: { '/ask.md': input.ask, '/failure.txt': report.root!.failures, '/plan.md': plan.summary },
          prompt: [
            'Each unit of this swarm run passed its oracle, but the root oracle fails on the union of their changes. Fix the cause.',
            '',
            '- The failure: /review/failure.txt',
            '- The plan: /review/plan.md',
            '- The ask: /review/ask.md',
            '',
            'You can write each file of /repo except the files that the root froze. Use run_oracle while you work. Then call submit_unit one time.',
          ].join('\n'),
        }),
      )
      if (report.repair.status === 'failed') return finish('failed', `the root oracle fails, and the repair failed: ${report.repair.reason}`)
      layers.push(overlayState(ledger, repairId).get())
    }
    report.pr = await step(ledger, 'pr', () =>
      deps.deliver({ branch: `factory/${input.runId}`, layers, message: plan.title, title: plan.title, body: prBody(report) }),
    )
    return finish('ready', 'The PR is a draft. CI and the review are next.')
  } catch (error) {
    if (error instanceof BudgetStop) return finish('stopped', `The run ${error.message}. Reason: cost budget.`)
    throw error
  }
}

type ReportState = {
  input: SwarmInput
  plan: RootPlan | null
  outcomes: UnitOutcome[]
  root: { passed: boolean; failures: string } | null
  repair: UnitOutcome | null
  pr: { number: number; url: string } | null
}

function unitRows(state: ReportState): string[] {
  const plan = state.plan
  if (!plan) return []
  return [
    '| Unit | Model | Scope | Result | Sessions | Files |',
    '| --- | --- | --- | --- | ---: | ---: |',
    ...plan.units.map((unit) => {
      const outcome = state.outcomes.find((entry) => entry.id === unit.id)
      const result = outcome ? (outcome.status === 'passed' ? 'passed' : `failed: ${outcome.reason ?? ''}`) : 'not run'
      return `| ${unit.id} | ${unit.model} | ${unit.scope.join(', ')} | ${result.replace(/\|/g, '/').slice(0, 160)} | ${outcome?.sessions ?? 0} | ${outcome?.files.length ?? 0} |`
    }),
  ]
}

function prBody(state: ReportState): string {
  const plan = state.plan!
  return [
    plan.summary,
    '',
    `A swarm run of agent-factory (${state.input.runId}): ${plan.units.length} build units, each checked by an oracle that it could not change.`,
    '',
    ...unitRows(state),
    '',
    `Root oracle: ${plan.oracle.commands.join(', ')}, ${state.repair ? 'passed after one repair unit' : 'passed'}.`,
  ].join('\n')
}

function renderReport(state: ReportState, status: SwarmStatus, note: string, ledger: Ledger, prices: Prices, budget: { limit: number; spent: number } | undefined): string {
  const plan = state.plan
  const usage = usageOf(ledger)
  return [
    `# Swarm run: ${plan?.title ?? state.input.runId}`,
    '',
    `- Result: ${status.toUpperCase()}. ${note}`,
    `- Source: ${state.input.source}, base ${state.input.baseRef} at ${state.input.base.slice(0, 12)}`,
    ...(state.pr ? [`- PR: ${state.pr.url}`] : []),
    ...(plan
      ? [
          '',
          '## Plan',
          '',
          plan.summary,
          '',
          `- Root oracle: ${plan.oracle.commands.join(', ')}${plan.oracle.files.length > 0 ? ` on ${plan.oracle.files.join(', ')}` : ''}`,
          `- Frozen files: ${plan.frozen.join(', ') || 'none'}`,
          '',
          '## Units',
          '',
          ...unitRows(state),
        ]
      : []),
    ...(state.root ? ['', '## Root oracle', '', state.root.passed ? 'Passed on the union of the units.' : `Failed on the union of the units.${state.repair ? ` The repair unit ${state.repair.status}.` : ''}`] : []),
    '',
    ...usageSection(usage.agents, prices, budget),
  ].join('\n')
}

