import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { repoConfigFile } from '../core/checks.ts'
import { errorMessage } from '../core/errors.ts'
import { stageLedger } from '../core/ledger.ts'
import { parseParallel } from '../core/plan.ts'
import { defaultEndpoints, type Credentials } from '../core/providers.ts'
import { commentChannel, PausedError, type Channel } from '../core/questions.ts'
import type { ModelChoice } from '../core/roles.ts'
import { StopError } from '../core/stop.ts'
import { untilAvailable } from '../core/unavailable.ts'
import { parseBudget, parsePrices } from '../core/usage.ts'
import { allowedModelsFrom, mergeModels } from '../core/workflows/code-review-loop.ts'
import { defaultResearchModels, research, researchProviders, type ResearchInput, type ResearchModels } from '../core/workflows/research.ts'
import { fileChannel, gh, ghComments, terminalChannel } from './channels.ts'
import { credential } from './credentials.ts'
import { git } from './git.ts'
import { ghPullRequests } from './github.ts'
import { hostTerminal, type HostTerminal } from './host-terminal.ts'
import { fileLedger } from './ledger.ts'
import { cliMachine } from './machine.ts'
import { nodeResearch } from './platform.ts'
import { resumeOptions, titleOf } from './terminal.ts'

const defaultWaitMinutes = 60
const pollMs = 10_000
const pausedExitCode = 3
const command = 'node --disable-warning=ExperimentalWarning src/node/research.ts'

const usage = `Usage: ${command} --program <text> [options]

Runs the research workflow on a notebook: intake and your confirmation, the surveys, two generators on two model
families, your pick, and one prereg for each pick. You approve each prereg before the host freezes it on the branch
factory/research-<run>. Then each prereg gets an analysis, a calibration, skeptics and an analyst, and a dossier.
After the reproduction on a clean checkout, the run pushes factory/research-<run> and opens a dossier PR with one
review loop pass. Stage 11 needs the gh CLI login (gh auth login).
For a private test, set research.confirmation and SOPHON_HOLDOUT_FILE before the run.
Private tests require Docker on Linux and a trusted notebook. Remove --host-machine.
See docs/specs/research-confirmation.md.

Options:
  --repo <path>          The notebook (default: current directory). Its ${repoConfigFile} at the base needs a
                         "research" field.
  --program <text>       The research program, verbatim
  --program-file <path>  Read the program from a file
  --base <branch>        The branch to read the config from and to branch from (default: main)
  --run <id>             Resume a run; the other options come from its ledger
  --runs-dir <path>      Where runs live (default: <agent-factory>/runs)
  --parallel <n>         At most n surveyors or preregistrars (default 3), or units of a fan-out (default 32), at
                         the same time
  --models <path>        JSON that overrides models: { "surveyor": ..., "generators": [..., ...], "skeptic": ... }
  --claude-plan          Sign Claude requests with the nc Claude login instead of ANTHROPIC_API_KEY
  --codex-plan           Sign Codex requests with the ChatGPT plan of the Codex CLI login instead of OPENAI_API_KEY
  --wait <minutes>       How long to wait for answers before the run pauses (default 60)
  --budget <usd>         Cost budget in USD. The cap that you give at intake replaces it. With --run, it replaces
                         the recorded budget.
  --host-machine         Run the commands of branches and clean checkouts on this machine, not in a Docker
                         container of containers/build. The units of a fan-out run on this machine, or on the
                         leases of research.placement.

Questions go to the terminal when it is interactive, else to a file in the run directory, and the review questions
go to the PR. A paused run exits with status 3; resume it with --run <id>.

Environment: ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, the secrets that the research config names,
ALLOWED_MODELS (model IDs, comma-separated), MODEL_PRICES (JSON: USD per million tokens of each model ID, see README.md),
VAST_API_KEY (for research.placement on vast.ai leases, see docs/specs/machines.md).`

async function main(shown: HostTerminal): Promise<number> {
  const { values } = parseArgs({
    options: {
      base: { type: 'string' },
      budget: { type: 'string' },
      'claude-plan': { type: 'boolean' },
      'codex-plan': { type: 'boolean' },
      help: { short: 'h', type: 'boolean' },
      'host-machine': { type: 'boolean' },
      models: { type: 'string' },
      parallel: { type: 'string' },
      program: { type: 'string' },
      'program-file': { type: 'string' },
      repo: { type: 'string' },
      run: { type: 'string' },
      'runs-dir': { type: 'string' },
      wait: { type: 'string' },
    },
  })
  if (values.help) {
    console.log(usage)
    return 0
  }
  if (values.program !== undefined && values['program-file'] !== undefined)
    throw new StopError('choose --program or --program-file')
  if (values.run && [values.program, values['program-file'], values.base, values.repo, values.models, values.parallel].some(v => v !== undefined))
    throw new StopError('the program, base, repo, models and parallel limit come from the saved run')
  const budget = values.budget !== undefined ? parseBudget(values.budget) : undefined
  const waitMs = parseWait(values.wait ?? String(defaultWaitMinutes))
  const prices = parsePrices(process.env.MODEL_PRICES)
  const runsDir = resolve(values['runs-dir'] ?? fileURLToPath(new URL('../../runs/', import.meta.url)))
  const started = values.run ? resumeInput(runsDir, values.run) : await newInput(values, budget)
  const { repo } = started
  const kept = resumeOptions({ ...values, 'runs-dir': values['runs-dir'] && runsDir }, ['runs-dir', 'wait', 'claude-plan', 'codex-plan', 'host-machine'])
  shown.start(`${started.input.runId}: ${titleOf(started.input.program)}`, ['--run', started.input.runId, ...kept])
  // On a resume, a new budget replaces the recorded one. Without it, the recorded budget or the cap from the intake stays.
  const input: ResearchInput = values.run && budget !== undefined ? { ...started.input, budgetOverride: budget } : started.input

  const credentials: Credentials = {}
  for (const provider of researchProviders(input.models)) credentials[provider] = credential(provider, { claudePlan: values['claude-plan'], codexPlan: values['codex-plan'] })
  const dir = resolve(runsDir, input.runId)
  const interactive = process.stdin.isTTY === true
  const terminal = terminalChannel(process.stdin, process.stderr)
  const run = gh(repo)
  const log = (line: string) => console.error(`[${new Date().toTimeString().slice(0, 8)}] ${line}`)
  const deps = await nodeResearch({
    channel: shown.channel(interactive ? terminal : waiting(fileChannel(dir), waitMs)),
    credentials,
    input,
    log,
    machine: cliMachine(values['host-machine'], log),
    module: await WebAssembly.compile(readFileSync(fileURLToPath(import.meta.resolve('nanocode-ts/nanocode_wasm.wasm')))),
    prices,
    pulls: ghPullRequests(repo, input.baseRef),
    repo,
    async reviewChannel(pr) {
      if (interactive) return shown.channel(terminal)
      const answerers = deps.config.answerers ?? [(await run(['api', 'user', '--jq', '.login'])).trim()]
      return shown.channel(commentChannel({ answerers, comments: ghComments(run, pr), pollMs, waitMs }))
    },
    runsDir,
  })
  const savedRepo = deps.ledger.get<string>('repo')
  if (savedRepo && savedRepo !== repo) throw new StopError('cannot change repository on resume')
  if (!savedRepo) deps.ledger.put('repo', repo)
  try {
    // A service that a domain command needs did not answer: the run waits and runs from its ledger again (RD11).
    const ledger = stageLedger(deps.ledger, (stage) => shown.status.run({ state: 'working', message: `stage: ${stage}` }))
    const result = await untilAvailable(() => research(input, { ...deps, ledger }), { wait: (ms) => sleep(ms), log })
    const report = join(deps.dir, 'report.md')
    shown.end({ state: result.status === 'ready' ? 'done' : 'error', message: `${result.status.toUpperCase()}: ${result.pr?.url ?? report}` })
    console.log(`${result.status.toUpperCase()}: ${report}${result.branch ? `\nbranch: ${result.branch}` : ''}${result.pr ? `\n${result.pr.url}` : ''}`)
    return result.status === 'ready' ? 0 : 1
  } catch (error) {
    if (!(error instanceof PausedError)) throw error
    // A record of a waiting program ends with the program, so the pause is a done record that stays.
    shown.end({ state: 'done', message: `PAUSED: ${error.message}` })
    console.log(`paused: ${error.message}`)
    console.log(`Resume with: ${command} --run ${input.runId}`)
    return pausedExitCode
  }
}

/** The --wait option in milliseconds. A value that is not a number of 0 or more minutes stops the run. */
export function parseWait(text: string): number {
  const minutes = text.trim() === '' ? Number.NaN : Number(text)
  if (!Number.isFinite(minutes) || minutes < 0) throw new StopError(`--wait must be a number of minutes of 0 or more, not ${JSON.stringify(text)}`)
  return minutes * 60_000
}

/** Reads the answers file again until `waitMs` ends, so that the user can reply while the run waits. */
function waiting(channel: Channel, waitMs: number): Channel {
  return {
    ...channel,
    async answers(posted, questions) {
      const deadline = Date.now() + waitMs
      for (;;) {
        const answers = await channel.answers(posted, questions)
        if (answers !== null || Date.now() >= deadline) return answers
        await sleep(Math.min(pollMs, deadline - Date.now()))
      }
    },
  }
}

/** The recorded input of a run. An older run recorded fewer roles, so the new roles get the default models. */
export function resumeInput(runsDir: string, runId: string): { input: ResearchInput; repo: string } {
  const path = join(runsDir, runId, 'state.json')
  if (!existsSync(path)) throw new StopError(`no run ${runId} in ${runsDir}`)
  const ledger = fileLedger(path)
  const input = ledger.get<ResearchInput>('input')
  const repo = ledger.get<string>('repo')
  if (!input || !repo) throw new StopError(`run ${runId} has no recorded input`)
  return { input: { ...input, models: { ...defaultResearchModels, ...input.models, review: mergeModels(input.models.review ?? {}) } }, repo }
}

type Values = Record<string, string | boolean | undefined>

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

function modelChoice(value: unknown, where: string): ModelChoice {
  const shape = `${where} must be { "provider": ${Object.keys(defaultEndpoints).map((name) => JSON.stringify(name)).join(' or ')}, "model": <ID>, "thinking"?: "low" or "medium" or "high" }`
  if (!isObject(value)) throw new StopError(shape)
  const { provider, model, thinking, ...rest } = value
  if (typeof provider !== 'string' || !Object.hasOwn(defaultEndpoints, provider) || typeof model !== 'string' || model === '') throw new StopError(shape)
  if (thinking !== undefined && thinking !== 'low' && thinking !== 'medium' && thinking !== 'high') throw new StopError(shape)
  if (Object.keys(rest).length > 0) throw new StopError(shape)
  // The keys of defaultEndpoints are the providers.
  return { provider: provider as ModelChoice['provider'], model, ...(thinking !== undefined ? { thinking } : {}) }
}

/** The roles of a models file with one model each. The review loop keeps its default models. */
const singleRoles = ['intake', 'surveyor', 'preregistrar', 'builder', 'skeptic', 'lateSkeptic', 'analyst', 'writer'] as const
const isSingleRole = (role: string): role is (typeof singleRoles)[number] => (singleRoles as readonly string[]).includes(role)

/** The models of a --models file over the defaults. A file with another shape stops the run before any work. */
export function researchModels(text: string, source: string): ResearchModels {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new StopError(`--models ${source} is not valid JSON: ${(error as Error).message}`)
  }
  if (!isObject(parsed)) throw new StopError(`--models ${source} must be a JSON object of roles`)
  const models = { ...defaultResearchModels }
  for (const [role, value] of Object.entries(parsed)) {
    if (role === 'generators') {
      if (!Array.isArray(value) || value.length !== 2) throw new StopError(`--models ${source}: generators must be a list of two models`)
      models.generators = [modelChoice(value[0], `--models ${source}: generators[0]`), modelChoice(value[1], `--models ${source}: generators[1]`)]
    } else if (isSingleRole(role)) models[role] = modelChoice(value, `--models ${source}: ${role}`)
    else throw new StopError(`--models ${source}: ${role} is not a research role (${['generators', ...singleRoles].join(', ')})`)
  }
  return models
}

/** The input of a new run. A --budget value is the budget before the intake, so the cap of the intake replaces it. */
export async function newInput(values: Values, budget?: number): Promise<{ input: ResearchInput; repo: string }> {
  const repo = resolve(String(values.repo ?? process.cwd()))
  const program = values['program-file'] ? readFileSync(String(values['program-file']), 'utf8') : (values.program as string | undefined)
  if (!program?.trim()) throw new StopError('give the program with --program or --program-file')
  const parallel = values.parallel !== undefined ? parseParallel(String(values.parallel)) : undefined
  const baseRef = String(values.base ?? 'main')
  // The local branch, not origin: the run commits on a branch of this working copy, and pushes only at stage 11.
  const base = (await git(repo, 'rev-parse', '--verify', `${baseRef}^{commit}`)).trim()
  const models = values.models ? researchModels(readFileSync(String(values.models), 'utf8'), String(values.models)) : defaultResearchModels
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
  const input: ResearchInput = {
    allowedModels: allowedModelsFrom(process.env.ALLOWED_MODELS),
    base,
    baseRef,
    models,
    program,
    runId: `research-${stamp}-${randomUUID().slice(0, 8)}`,
    source: `${repo} on ${baseRef}`,
    ...(parallel !== undefined ? { parallel } : {}),
    ...(budget !== undefined ? { budget } : {}),
  }
  return { input, repo }
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  // First, so that no child process gets the resume token. An error that ends the host also ends the run on its tab.
  const shown = hostTerminal()
  main(shown).then(
    (code) => process.exit(code),
    (error: unknown) => {
      shown.end({ state: 'error', message: errorMessage(error) })
      if (error instanceof StopError) console.error(`stop: ${error.message}`)
      else console.error(error)
      process.exit(2)
    },
  )
}
