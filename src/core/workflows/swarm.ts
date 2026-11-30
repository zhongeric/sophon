import type { Contracts } from 'nanocode-ts'
import type { FileSystem } from 'nanocode-ts/bash'
import { runTurn, submitOnce, type AgentHost, type AgentSpec, type HostTools } from '../agent.ts'
import { checkTails, failureText, isProtected, quote, type CheckResult, type RepoConfig } from '../checks.ts'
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
import {
  checkShards,
  checkUnits,
  namedFiles,
  oracleCommands,
  oracleProblems,
  providerOf,
  unitInputSchema,
  type Oracle,
  type OracleMode,
  type Unit,
  type UnitContext,
} from '../units.ts'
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
  /** At most this many agent sessions at the same time. */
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

/**
 * The end of one unit. `sessions` counts its agent sessions. A failed unit gives the reason of its last session or of
 * its union. A program unit also gives its script runs and its build units.
 */
export type UnitOutcome = { id: string; status: 'passed' | 'failed'; sessions: number; summary: string; reason?: string; files: string[]; program?: ProgramOutcome }

/** The script runs of a program unit: their count, the shards and the failed shards of the last run, and the build units. */
export type ProgramOutcome = { runs: number; shards: number; failed: number; units: Unit[]; outcomes: UnitOutcome[] }

type UnitLog = { summary: string; blocked: string }

/** One shard of a program run: its files, the changes of the script to them, and why the shard failed. */
type ShardRun = { files: string[]; status: 'passed' | 'failed'; output: Overlay; failure: string }

/** The last script run of a program unit. `failure` is a failure of the oracle that names no file of a shard. It fails the run. */
type ProgramRun = { number: number; command: string; mode: OracleMode; shards: ShardRun[]; failure: string }

/** What a program session submits, after the host checks it: the build units, the output that stays, and the start of each unit. */
type ProgramLog = { summary: string; blocked: string; units: Unit[]; passed: Overlay; starts: Record<string, Overlay> }

const defaultParallel = 4
const rootId = 'r'
const repairId = 'r.repair'
/** The directory of the script of a program unit. The jobs of the script get it, and delivery does not. */
const programDir = '.program'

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

const runProgramTool: Contracts.HostTool = {
  name: 'run_program',
  description:
    'Run your script on each shard, then your oracle, and get the failed shards in one report. Each run starts from the base tree with the frozen files and your files in .program/. ' +
    'The command runs at the repository root, and {files} gets the files of the shard. The host keeps only the changes of the script to the files of each shard. ' +
    'With mode shard, the oracle runs on each shard, with the files of the shard in {files}. With mode unit, it runs one time on the output of all shards, and a shard fails when the output of a failed command names one of its files. ' +
    'After the run, /repo shows its output.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'For example: node .program/codemod.mjs {files}' },
      shards: { type: 'array', items: strings, description: 'Lists of files in your scope, relative to the repository root. Each file is in one shard' },
      mode: { type: 'string', enum: ['shard', 'unit'] },
    },
    required: ['command', 'shards', 'mode'],
    additionalProperties: false,
  },
}

const submitProgram: Contracts.HostTool = {
  name: 'submit_program',
  description:
    'Submit your program unit one time, after run_program. Give build units for the failed shards of your last run: each file of a failed shard must be in the scope of a unit. ' +
    'A unit starts from the output of the script for the files of its scope. The output of the passed shards outside the scopes of the units is your output. ' +
    'The host checks the rails of each unit, and runs its oracle on its start tree to compare it with its base value. When you cannot finish, give the reason in blocked and no units. Else blocked is an empty string.',
  parameters: {
    type: 'object',
    properties: { summary: { type: 'string' }, blocked: { type: 'string' }, units: { type: 'array', items: unitInputSchema } },
    required: ['summary', 'blocked', 'units'],
    additionalProperties: false,
  },
}

const submitUnit: Contracts.HostTool = {
  name: 'submit_unit',
  description:
    'Submit your unit one time. The host runs the oracle, and refuses the submit while a command fails. ' +
    'When you cannot finish, give the reason in blocked, and the oracle does not run. Else blocked is an empty string.',
  parameters: { type: 'object', properties: { summary: { type: 'string' }, blocked: { type: 'string' } }, required: ['summary', 'blocked'], additionalProperties: false },
}

/**
 * What every agent of one swarm run shares. `slots` runs at most `parallel` agent sessions at the same time. `priced`
 * stops a run with a budget when a model of its units has no price.
 */
type SwarmContext = {
  input: SwarmInput
  deps: SwarmDeps
  host: AgentHost
  stackGuides: string[]
  rails: UnitContext
  slots: <T>(run: () => Promise<T>) => Promise<T>
  priced(models: string[]): void
}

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

/**
 * Runs an oracle on the base with these layers. It passes when no command fails. A command with {files} gets the
 * `changed` files that its pattern matches, and does not run when none match.
 */
async function runOracle(context: SwarmContext, oracle: Oracle, layers: Overlay[], changed: string[]): Promise<{ passed: boolean; results: CheckResult[] }> {
  const results = await context.deps.jobs.run(layers, oracleCommands(oracle, context.input.config, changed))
  return { passed: results.every((result) => result.status !== 'fail'), results }
}

const failures = (results: CheckResult[]) => failureText(results.filter((result) => result.status === 'fail')).join('\n')

/** An oracle and the tree that it starts on: its layers, and the files of {files}. Same `tree` names give same layers. */
type StartTree = { name: string; oracle: Oracle; tree: string; layers: Overlay[]; changed: string[] }

/**
 * The oracles that do not give their base value on their start trees, one line each. An oracle that passes on its start
 * tree cannot show the work of a unit, and one that fails cannot show that nothing broke. Same command lines on the same
 * tree run one time.
 */
async function baseProblems(context: SwarmContext, where: string, starts: StartTree[]): Promise<string[]> {
  const lines = new Map<string, Promise<boolean>>()
  const passes = async ({ oracle, tree, layers, changed }: StartTree) => {
    for (const { name, command } of oracleCommands(oracle, context.input.config, changed)) {
      const key = `${tree}\n${command}`
      let result = lines.get(key)
      if (!result) lines.set(key, (result = context.deps.jobs.run(layers, [{ name, command }]).then((results) => results.every((entry) => entry.status !== 'fail'))))
      if (!(await result)) return false
    }
    return true
  }
  const actual = await Promise.all(starts.map(passes))
  return starts
    .filter(({ oracle }, index) => (actual[index] ? 'passes' : 'fails') !== oracle.base)
    .map(({ name, oracle }) => `${name}: the oracle ${oracle.base === 'fails' ? 'passes' : 'fails'} ${where}, but base says ${oracle.base}`)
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
      units = checkUnits({ id: rootId, scope: [''], depth: 0, frozen, siblings: [] }, plan?.units, context.rails)
    } catch (error) {
      problems.push(...(error as Error).message.split('\n'))
    }
    units.forEach((unit, index) => {
      if (unit.kind === 'plan') problems.push(`unit ${index + 1}: this version of the swarm runs only build and program units`)
    })
    for (const file of [...new Set([...(plan?.oracle?.files ?? []), ...units.flatMap((unit) => unit.oracle.files)])])
      if (!(await tree.stat(`/${file}`))) problems.push(`the oracle file ${file} is not in the base tree or in your files`)
    if (problems.length > 0) throw new Error(problems.join('\n'))
    const start = (name: string, oracle: Oracle): StartTree => ({ name, oracle, tree: 'base', layers: [overlay], changed: [] })
    const wrong = await baseProblems(context, 'on the base tree with your files', [start('the root oracle', plan.oracle as Oracle), ...units.map((unit, index) => start(`unit ${index + 1}`, unit.oracle))])
    if (wrong.length > 0) throw new Error(wrong.join('\n'))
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

/**
 * The sessions of one unit, in order, until one submits without a reason in blocked. Each session sees the work of the
 * session before. A model error or a turn without a submit ends the session, and a budget stop or a pause stops the run.
 */
async function sessions<T extends UnitLog>(
  context: SwarmContext,
  unit: { id: string; role: Role; models: ModelChoice[]; workspace: Contracts.WorkspaceHost; tools(id: string): HostTools; prompt: string; resume: string; submit: string },
): Promise<{ log: T | null; sessions: number; reason: string }> {
  let reason = ''
  for (const [index, model] of unit.models.entries()) {
    const id = index === 0 ? unit.id : `${unit.id}-${index + 1}`
    const prompt = index === 0 ? unit.prompt : [`An earlier session of this unit did not finish: ${reason}`, unit.resume, '', unit.prompt].join('\n')
    try {
      const log = await context.slots(() => runTurn<T>(context.host, agentSpec(context, id, unit.role, model, unit.workspace, unit.tools(id)), prompt, unit.submit))
      if (!log.blocked.trim()) return { log, sessions: index + 1, reason: '' }
      reason = `blocked: ${log.blocked}`
    } catch (error) {
      if (error instanceof BudgetStop || error instanceof PausedError) throw error
      reason = error instanceof Error ? error.message.split('\n')[0]! : String(error)
    }
    context.host.log(`${id}: the session ended without a pass: ${reason}`)
  }
  return { log: null, sessions: unit.models.length, reason }
}

/** The sessions of a unit: first its own model, then the other model family (S1.3). */
const unitModels = (input: SwarmInput, model: string): ModelChoice[] => [{ provider: providerOf(model), model, thinking: 'high' }, input.models.second[providerOf(model)]]

/**
 * One build unit: its models in order, the layers under its overlay, its first overlay, what it may write, and its
 * oracle. The {files} of the oracle are the files of the unit, or with `all` each changed file, as for the root oracle.
 */
type UnitJob = {
  id: string
  sessions: ModelChoice[]
  layers: Overlay[]
  start?: Overlay
  allow(path: string): boolean
  oracle: Oracle
  all?: boolean
  review: Record<string, string>
  prompt: string
}

/** A build unit: it passes when its submit passes the oracle. A unit under a program starts from the output of the script. */
async function runUnit(context: SwarmContext, job: UnitJob): Promise<UnitOutcome> {
  const { deps } = context
  const state = overlayState(deps.ledger, job.id)
  if (job.start && deps.ledger.get(`overlay:${job.id}`) === undefined) state.set(job.start)
  const tree = overlayFileSystem(layered(context, job.layers), deps.blobs, state)
  const repo = allowFiles(guard(tree, (path) => isProtected(context.input.config, path)), (path) => job.allow(path) && !isStrictPath(path))
  const workspace = await createWorkspace({ repo, review: job.review, guides: deps.guides.mounts })
  const oracle = () => {
    const layers = [...job.layers, state.get()]
    return runOracle(context, job.oracle, layers, written(job.all ? unionOverlays(layers).overlay : state.get()))
  }
  const end = await sessions<UnitLog>(context, {
    id: job.id,
    role: swarmRoles.build,
    models: job.sessions,
    workspace,
    prompt: job.prompt,
    resume: 'Its changes are in your scope.',
    submit: 'submit_unit',
    tools: (id) => ({
      run_oracle: { definition: runOracleTool, call: async () => checkTails((await oracle()).results) },
      ...submitOnce(context.host, `output:${id}`, submitUnit, async (input) => {
        const log = input as UnitLog
        if (typeof log?.summary !== 'string' || !log.summary.trim() || typeof log.blocked !== 'string') throw new Error('summary and blocked are required')
        if (log.blocked.trim()) return log
        const { passed, results } = await oracle()
        if (passed) return log
        throw new Error(['the oracle fails. Fix the cause in your files, and submit again. When you cannot fix it, submit with the reason in blocked.', failures(results)].join('\n'))
      }),
    }),
  })
  const files = Object.keys(state.get()).sort()
  if (end.log) return { id: job.id, status: 'passed', sessions: end.sessions, summary: end.log.summary, files }
  return { id: job.id, status: 'failed', sessions: end.sessions, summary: '', reason: end.reason, files }
}

/** A build unit under the root, or under a program with the program and the start of the unit. */
function buildJob(context: SwarmContext, unit: Unit, plan: RootPlan, layers: Overlay[], program?: { id: string; summary: string; start: Overlay }): UnitJob {
  return {
    id: unit.id,
    sessions: unitModels(context.input, unit.model),
    layers,
    start: program?.start,
    allow: (path) => inScope(path, unit.scope),
    oracle: unit.oracle,
    review: { '/ask.md': context.input.ask, '/unit.md': unitText(unit, plan, program) },
    prompt: [`Do your unit ${unit.id} of this swarm run.`, '', '- Your unit: /review/unit.md', '- The ask: /review/ask.md', '', 'Edit the files of your scope in /repo. Use run_oracle while you work. Then call submit_unit one time.'].join('\n'),
  }
}

/**
 * Runs the script on each shard, then the oracle of the unit on the output (section 4.2). The script runs on the frozen
 * files with the files of the program, and the oracle runs on the frozen files with the output of the script.
 */
async function runScript(context: SwarmContext, unit: Unit, frozen: Overlay, script: Overlay, request: { command: string; mode: OracleMode; shards: string[][] }): Promise<Omit<ProgramRun, 'number'>> {
  const { command, mode } = request
  const scripted = await Promise.all(
    request.shards.map(async (files): Promise<ShardRun> => {
      const { result, overlay } = await context.deps.jobs.transform([frozen, script], { name: 'script', command: command.replaceAll('{files}', files.map(quote).join(' ')) }, files)
      const failed = result.status === 'fail'
      return { files, status: failed ? 'failed' : 'passed', output: overlay, failure: failed ? `the script failed\n${failures([result])}` : '' }
    }),
  )
  // The files of {files}: each file of the shard that the script did not remove.
  const present = (shard: ShardRun) => shard.files.filter((file) => shard.output[file] !== null)
  if (mode === 'shard') {
    const shards = await Promise.all(
      scripted.map(async (shard): Promise<ShardRun> => {
        if (shard.status === 'failed') return shard
        const { passed, results } = await runOracle(context, unit.oracle, [frozen, shard.output], present(shard))
        return passed ? shard : { ...shard, status: 'failed', failure: `the oracle failed\n${failures(results)}` }
      }),
    )
    return { command, mode, shards, failure: '' }
  }
  // Mode unit: one oracle run on the output of all shards. A failed command fails the shards whose files its output names.
  const ran = scripted.filter((shard) => shard.status === 'passed')
  if (ran.length === 0) return { command, mode, shards: scripted, failure: '' }
  const files = ran.flatMap((shard) => shard.files)
  const { results } = await runOracle(context, unit.oracle, [frozen, unionOverlays(ran.map((shard) => shard.output)).overlay], ran.flatMap(present))
  const failed = results.filter((result) => result.status === 'fail')
  const named = failed.map((result) => new Set(namedFiles(result.output, files)))
  const shards = scripted.map((shard): ShardRun => {
    if (shard.status === 'failed') return shard
    const lines = failed.flatMap((result, index) =>
      shard.files.some((file) => named[index]!.has(file)) ? [`--- ${result.name} ---`, ...result.output.split('\n').filter((line) => namedFiles(line, shard.files).length > 0).slice(0, 20)] : [],
    )
    return lines.length > 0 ? { ...shard, status: 'failed', failure: `the oracle failed\n${lines.join('\n')}` } : shard
  })
  return { command, mode, shards, failure: failures(failed.filter((_, index) => named[index]!.size === 0)) }
}

/** The report of a run to the program agent: the counts, and the failed shards with the end of their output. */
function programReport(run: ProgramRun) {
  const failed = run.shards.flatMap((shard, index) => (shard.status === 'failed' ? [{ shard: index + 1, files: shard.files, failure: shard.failure }] : []))
  const shown = 50
  return {
    run: run.number,
    shards: run.shards.length,
    passed: run.shards.length - failed.length,
    failed: failed.length,
    ...(run.failure ? { failure: `The oracle fails, and its output names no file of a shard, so the whole run fails. Change the script or the shards, and run again.\n${run.failure}` } : {}),
    failed_shards: failed.slice(0, shown).map(({ shard, files, failure }) => ({ shard, files: files.slice(0, 20), failure: failure.slice(-2_000) })),
    ...(failed.length > shown ? { more_failed_shards: failed.slice(shown, shown + 1_000).map(({ shard }) => shard) } : {}),
  }
}

/**
 * The session of a program unit: it writes its script in /repo/.program/, runs it on its shards, and submits build units
 * for the failed shards. The host refuses a submit when a failed file is in the scope of no unit. It also refuses a unit
 * that breaks a rail, or whose oracle does not give its base value on its start tree.
 */
async function programSession(context: SwarmContext, unit: Unit, plan: RootPlan): Promise<{ log: ProgramLog | null; sessions: number; reason: string; runs: Omit<ProgramOutcome, 'units' | 'outcomes'> }> {
  const { input, deps } = context
  const { ledger } = deps
  const frozen = overlayState(ledger, rootId).get()
  const runKey = `program-run:${unit.id}`
  const lastRun = () => ledger.get<ProgramRun>(runKey)
  const outputOf = (run: ProgramRun | undefined) => unionOverlays((run?.shards ?? []).map((shard) => shard.output)).overlay
  let output = outputOf(lastRun())
  const script = overlayState(ledger, `${unit.id}/script`)
  // The agent reads the frozen files with the output of its last run, and writes only its script.
  const below = overlayFileSystem(layered(context, [frozen]), deps.blobs, { get: () => output, set: () => {} })
  const repo = allowFiles(guard(overlayFileSystem(below, deps.blobs, script), (path) => isProtected(input.config, path)), (path) => path.startsWith(`${programDir}/`))
  const workspace = await createWorkspace({ repo, review: { '/ask.md': input.ask, '/unit.md': unitText(unit, plan) }, guides: deps.guides.mounts })

  const runProgram = async (args: unknown) => {
    const request = args as { command?: unknown; shards?: unknown; mode?: unknown }
    const problems: string[] = []
    if (typeof request?.command !== 'string' || !request.command.includes('{files}')) problems.push('command must be a command line with {files}, which gets the files of each shard')
    if (request?.mode !== 'shard' && request?.mode !== 'unit') problems.push('mode must be shard or unit')
    const given = Array.isArray(request?.shards) ? request.shards.map((shard) => (Array.isArray(shard) ? shard.map((file) => (typeof file === 'string' ? repoPath(file) : file)) : shard)) : request?.shards
    let shards: string[][] = []
    try {
      shards = checkShards(unit, given, context.rails)
    } catch (error) {
      problems.push(...(error as Error).message.split('\n'))
    }
    for (const file of shards.flat()) if ((await below.stat(`/${file}`))?.kind === 'directory') problems.push(`${file} is a directory, and a shard lists files`)
    if (problems.length > 0) throw new Error(problems.slice(0, 20).join('\n'))
    const run: ProgramRun = { number: (lastRun()?.number ?? 0) + 1, ...(await runScript(context, unit, frozen, script.get(), { command: request.command as string, mode: request.mode as OracleMode, shards })) }
    ledger.put(runKey, run)
    output = outputOf(run)
    return programReport(run)
  }

  const check = async (submitted: unknown): Promise<ProgramLog> => {
    const log = submitted as { summary?: unknown; blocked?: unknown; units?: unknown }
    if (typeof log?.summary !== 'string' || !log.summary.trim() || typeof log.blocked !== 'string') throw new Error('summary and blocked are required')
    if (log.blocked.trim()) return { summary: log.summary, blocked: log.blocked, units: [], passed: {}, starts: {} }
    const run = lastRun()
    if (!run) throw new Error('call run_program before submit_program')
    if (run.failure) throw new Error('your last run fails with an oracle output that names no file of a shard. Change the script and run again, or submit with the reason in blocked')
    const failed = run.shards.filter((shard) => shard.status === 'failed').flatMap((shard) => shard.files)
    const given = Array.isArray(log.units) ? log.units : []
    const units = given.length > 0 ? checkUnits({ id: unit.id, scope: unit.scope, depth: 1, frozen: plan.frozen, siblings: [] }, given, context.rails) : []
    const problems = units.flatMap((child, index) => (child.kind === 'build' ? [] : [`unit ${index + 1}: a program unit starts only build units`]))
    const missing = failed.filter((file) => !units.some((child) => inScope(file, child.scope)))
    if (missing.length > 0) problems.push(`these files of failed shards are in the scope of no unit: ${missing.slice(0, 20).join(', ')}${missing.length > 20 ? `, and ${missing.length - 20} more` : ''}`)
    for (const file of new Set(units.flatMap((child) => child.oracle.files))) if (!(await below.stat(`/${file}`))) problems.push(`the oracle file ${file} is not in the base tree or in the frozen files`)
    if (problems.length > 0) throw new Error(problems.join('\n'))
    const inUnit = (path: string) => units.some((child) => inScope(path, child.scope))
    const kept = run.shards.filter((shard) => shard.status === 'passed').flatMap((shard) => Object.entries(shard.output))
    const passed: Overlay = Object.fromEntries(kept.filter(([path]) => !inUnit(path)))
    const all = outputOf(run)
    const starts = Object.fromEntries(units.map((child) => [child.id, Object.fromEntries(Object.entries(all).filter(([path]) => inScope(path, child.scope)))]))
    const wrong = await baseProblems(
      context,
      'on its start tree: the frozen files with the output of the script',
      units.map((child, index) => ({ name: `unit ${index + 1}`, oracle: child.oracle, tree: child.id, layers: [frozen, passed, starts[child.id]!], changed: written(starts[child.id]!) })),
    )
    if (wrong.length > 0) throw new Error(wrong.join('\n'))
    return { summary: log.summary.trim(), blocked: '', units, passed, starts }
  }

  const end = await sessions<ProgramLog>(context, {
    id: unit.id,
    role: swarmRoles.program,
    models: unitModels(input, unit.model),
    workspace,
    prompt: [
      `Do your program unit ${unit.id} of this swarm run.`,
      '',
      '- Your unit: /review/unit.md',
      '- The ask: /review/ask.md',
      `- The repository: /repo, with the frozen files and the output of your last run. You can write only in /repo/${programDir}/.`,
      '',
      `Write your script in /repo/${programDir}/. Use run_program to run it on your shards. Then call submit_program one time.`,
    ].join('\n'),
    resume: `Its script is in /repo/${programDir}/, and /repo shows the output of its last run.`,
    submit: 'submit_program',
    tools: (id) => ({ run_program: { definition: runProgramTool, call: runProgram }, ...submitOnce(context.host, `output:${id}`, submitProgram, check) }),
  })
  const run = lastRun()
  const runs = { runs: run?.number ?? 0, shards: run?.shards.length ?? 0, failed: run?.shards.filter((shard) => shard.status === 'failed').length ?? 0 }
  return { log: end.log, sessions: end.sessions, reason: end.reason, runs }
}

/**
 * A program unit: its session, then the build units of its failed shards at the same time, then its oracle on their
 * union with the output of the passed shards (section 4.4).
 */
async function runProgram(context: SwarmContext, unit: Unit, plan: RootPlan): Promise<UnitOutcome> {
  const { ledger } = context.deps
  const session = await step(ledger, `program:${unit.id}`, () => programSession(context, unit, plan))
  const program: ProgramOutcome = { ...session.runs, units: session.log?.units ?? [], outcomes: [] }
  const outcome = { id: unit.id, sessions: session.sessions, summary: session.log?.summary ?? '', files: [], program }
  const log = session.log
  if (!log) return { ...outcome, status: 'failed', reason: session.reason }
  context.priced(log.units.map((child) => child.model))
  const frozen = overlayState(ledger, rootId).get()
  const parent = { id: unit.id, summary: log.summary }
  program.outcomes = await pool(log.units, Math.max(log.units.length, 1), (child) =>
    step(ledger, `unit:${child.id}`, () => runUnit(context, buildJob(context, child, plan, [frozen, log.passed], { ...parent, start: log.starts[child.id] ?? {} }))),
  )
  const failed = program.outcomes.filter((entry) => entry.status === 'failed')
  if (failed.length > 0) return { ...outcome, status: 'failed', reason: `${failed.length} of ${log.units.length} build units failed: ${failed.map((entry) => entry.id).join(', ')}` }
  const { overlay: union, conflicts } = unionOverlays([log.passed, ...log.units.map((child) => overlayState(ledger, child.id).get())])
  if (conflicts.length > 0) throw new Error(`the overlays of the units of ${unit.id} share paths: ${conflicts.join(', ')}`)
  overlayState(ledger, unit.id).set(union)
  const oracle = await step(ledger, `oracle:${unit.id}`, async () => {
    const { passed, results } = await runOracle(context, unit.oracle, [frozen, union], written(union))
    return { passed, failure: failures(results).split('\n')[0] ?? '' }
  })
  const files = Object.keys(union).sort()
  if (oracle.passed) return { ...outcome, status: 'passed', files }
  return { ...outcome, status: 'failed', reason: `the oracle fails on the union of the program: ${oracle.failure}`, files }
}

function unitText(unit: Unit, plan: RootPlan, program?: { id: string; summary: string }): string {
  return [
    `# Unit ${unit.id}`,
    '',
    unit.task,
    '',
    `- Your scope, the only files that ${unit.kind === 'program' ? 'your script can change' : 'you can write'}: ${unit.scope.join(', ')}`,
    `- Your oracle: ${unit.oracle.commands.join(', ')}${unit.oracle.files.length > 0 ? `, on ${unit.oracle.files.join(', ')}` : ''}`,
    `- The files that the root froze for the units, which you can read and cannot change: ${plan.frozen.join(', ') || 'none'}`,
    ...(program ? [`- Your scope starts with the output of the script of the program unit ${program.id}. It did not pass the oracle of the program.`] : []),
    '',
    '## The plan of the run',
    '',
    plan.summary,
    ...(program ? ['', `## The program unit ${program.id}`, '', program.summary] : []),
  ].join('\n')
}

/** Runs at most `size` calls at the same time. The others wait in order. */
function limiter(size: number): <T>(run: () => Promise<T>) => Promise<T> {
  if (!Number.isInteger(size) || size < 1) throw new Error(`the session limit must be an integer of 1 or more, not ${size}`)
  let active = 0
  const waiting: (() => void)[] = []
  return async (run) => {
    if (active < size) active += 1
    else await new Promise<void>((resolve) => waiting.push(resolve))
    try {
      return await run()
    } finally {
      const next = waiting.shift()
      if (next) next()
      else active -= 1
    }
  }
}

/**
 * A swarm run: the root plan, its build and program units at the same time, their union, the root oracle, and one
 * draft PR.
 */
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
    rails: { allowedModels: allowed, config: input.config, isProtected: (path) => isProtected(input.config, path), isStrict: isStrictPath },
    slots: limiter(input.parallel ?? defaultParallel),
    priced(models) {
      if (budget !== undefined) checkPriced(models, prices)
    },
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
    context.priced(plan.units.map((unit) => unit.model))
    const frozen = overlayState(ledger, rootId).get()
    report.outcomes = await pool(plan.units, plan.units.length, (unit) =>
      step(ledger, `unit:${unit.id}`, () => {
        if (unit.kind === 'program') return runProgram(context, unit, plan)
        return runUnit(context, buildJob(context, unit, plan, [frozen]))
      }),
    )
    const failed = report.outcomes.filter((outcome) => outcome.status === 'failed')
    if (failed.length > 0) return finish('failed', `${failed.length} of ${plan.units.length} units failed: ${failed.map((outcome) => outcome.id).join(', ')}`)
    const { overlay: union, conflicts } = unionOverlays([frozen, ...plan.units.map((unit) => overlayState(ledger, unit.id).get())])
    if (conflicts.length > 0) throw new Error(`the overlays of the units share paths: ${conflicts.join(', ')}`)
    report.root = await step(ledger, 'root-oracle', async () => {
      const { passed, results } = await runOracle(context, plan.oracle, [union], written(union))
      return { passed, failures: failures(results) }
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
          all: true,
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

/** A row for each unit, with the build units of a program after the program. */
function unitRows(state: ReportState): string[] {
  const plan = state.plan
  if (!plan) return []
  const row = (unit: Unit, outcome: UnitOutcome | undefined) => {
    const result = outcome ? (outcome.status === 'passed' ? 'passed' : `failed: ${outcome.reason ?? ''}`) : 'not run'
    return `| ${unit.id} | ${unit.model} | ${unit.scope.join(', ')} | ${result.replace(/\|/g, '/').slice(0, 160)} | ${outcome?.sessions ?? 0} | ${outcome?.files.length ?? 0} |`
  }
  return [
    '| Unit | Model | Scope | Result | Sessions | Files |',
    '| --- | --- | --- | --- | ---: | ---: |',
    ...plan.units.flatMap((unit) => {
      const outcome = state.outcomes.find((entry) => entry.id === unit.id)
      const program = outcome?.program
      return [row(unit, outcome), ...(program?.units ?? []).map((child) => row(child, program?.outcomes.find((entry) => entry.id === child.id)))]
    }),
  ]
}

/** The script runs of each program unit: the counts of the last run, and the build units of its failed shards. */
function programRows(state: ReportState): string[] {
  const programs = state.outcomes.flatMap(({ id, program }) => (program ? [{ id, program }] : []))
  if (programs.length === 0) return []
  return [
    '',
    '## Programs',
    '',
    '| Program | Runs | Shards | Failed shards | Build units |',
    '| --- | ---: | ---: | ---: | ---: |',
    ...programs.map(({ id, program }) => `| ${id} | ${program.runs} | ${program.shards} | ${program.failed} | ${program.units.length} |`),
  ]
}

const unitCount = (state: ReportState) => (state.plan?.units.length ?? 0) + state.outcomes.reduce((sum, outcome) => sum + (outcome.program?.units.length ?? 0), 0)

function prBody(state: ReportState): string {
  const plan = state.plan!
  return [
    plan.summary,
    '',
    `A swarm run of agent-factory (${state.input.runId}): ${unitCount(state)} units, each checked by an oracle that it could not change.`,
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
          ...programRows(state),
        ]
      : []),
    ...(state.root ? ['', '## Root oracle', '', state.root.passed ? 'Passed on the union of the units.' : `Failed on the union of the units.${state.repair ? ` The repair unit ${state.repair.status}.` : ''}`] : []),
    '',
    ...usageSection(usage.agents, prices, budget),
  ].join('\n')
}

