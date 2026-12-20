import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { errorMessage } from '../core/errors.ts'
import { parseParallel } from '../core/plan.ts'
import { MissingCredentialError, type Credentials, type Provider } from '../core/providers.ts'
import { PausedError } from '../core/questions.ts'
import { StopError } from '../core/stop.ts'
import { providerOf } from '../core/units.ts'
import { parseBudget, parsePrices } from '../core/usage.ts'
import { allowedModelsFrom } from '../core/workflows/code-review-loop.ts'
import { defaultSwarmModels, swarm, type SwarmInput, type SwarmModels } from '../core/workflows/swarm.ts'
import { rootId, unitRecord } from '../core/workflows/swarm/types.ts'
import { fileChannel, terminalChannel } from './channels.ts'
import { credential } from './credentials.ts'
import { git } from './git.ts'
import { ghPullRequests } from './github.ts'
import { hostTerminal, type HostTerminal } from './host-terminal.ts'
import { swarmLedger } from './ledger.ts'
import { cliImageMachine } from './machine.ts'
import { loadRepoConfig, nodeSwarm } from './platform.ts'
import { ghStackPulls } from './swarm-delivery.ts'
import { resumeOptions, titleOf } from './terminal.ts'

const pausedExitCode = 3

const usage = `Usage: npm run swarm -- --ask <text> [options]

Runs a swarm: a root agent plans units that work at the same time, each in its own scope and checked by an oracle that
it cannot change, and directs them. A plan unit directs plan, program and build units, to a depth of 5. A program unit
runs a script on shards of its scope, and directs only build units. The host checks the union of the changes with the
root oracle, and opens a draft PR.

Options:
  --repo <path>          Repository (default: current directory). It needs an origin on GitHub.
  --ask <text>           The ask, verbatim
  --ask-file <path>      Read the ask from a file
  --base <branch>        The branch to build on and to open the PR against (default: main)
  --run <id>             Resume a run; the other options come from its ledger
  --runs-dir <path>      Where runs live (default: <agent-factory>/runs)
  --parallel <n>         At most n agent turns at the same time (default 4)
  --slots <n>            Checkouts that run oracles at the same time (default 2)
  --models <path>        JSON that overrides the model of the root: { "root": { "provider": ..., "model": ... } }
  --claude-plan          Sign Claude requests with the nc Claude login instead of ANTHROPIC_API_KEY
  --codex-plan           Sign Codex requests with the ChatGPT plan of the Codex CLI login instead of OPENAI_API_KEY
  --budget <usd>         Cost budget in USD, a guideline: a notice at the budget and at each doubling of it.
  --review               Check strict units and a sample of other work with fresh reviewers
  --delivery <mode>      Open one draft (single, default) or checked draft PRs in order (stacked)
  --hands                Give plan and program agents a disposable offline Docker shell for one turn
  --host-machine         Run the oracles on this machine, not in a Docker container of containers/build

Choose review, hands and delivery when starting a run. A resume keeps these settings.
Hands require Docker and cannot run with --host-machine.
The units can use each allowed model of a provider that has a credential.

Environment: ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, ALLOWED_MODELS (model IDs, comma-separated),
MODEL_PRICES (JSON: USD per million tokens of each model ID, see README.md). The gh CLI must be logged in.`

async function main(shown: HostTerminal): Promise<number> {
  const { values } = parseArgs({
    options: {
      ask: { type: 'string' },
      'ask-file': { type: 'string' },
      base: { type: 'string' },
      budget: { type: 'string' },
      'claude-plan': { type: 'boolean' },
      'codex-plan': { type: 'boolean' },
      hands: { type: 'boolean' },
      help: { short: 'h', type: 'boolean' },
      'host-machine': { type: 'boolean' },
      delivery: { type: 'string' },
      review: { type: 'boolean' },
      models: { type: 'string' },
      parallel: { type: 'string' },
      repo: { type: 'string' },
      run: { type: 'string' },
      'runs-dir': { type: 'string' },
      slots: { type: 'string' },
    },
  })
  if (values.help) {
    console.log(usage)
    return 0
  }
  if (values.ask !== undefined && values['ask-file'] !== undefined)
    throw new StopError('choose --ask or --ask-file')
  if (values.run && [values.ask, values['ask-file'], values.base, values.repo, values.models, values.parallel].some(v => v !== undefined))
    throw new StopError('the ask, base, repo, models and parallel limit come from the saved run')
  const budget = values.budget !== undefined ? parseBudget(values.budget) : undefined
  const runsDir = resolve(values['runs-dir'] ?? fileURLToPath(new URL('../../runs/', import.meta.url)))
  if (values.delivery !== undefined && values.delivery !== 'single' && values.delivery !== 'stacked')
    throw new StopError('--delivery must be single or stacked')
  const started = values.run ? resumeInput(runsDir, values.run) : await newInput(values)
  const { repo } = started
  if (started.input.hands && values['host-machine']) throw new StopError('--hands requires Docker')
  if (values.run && values.hands && !started.input.hands) throw new StopError('cannot add hands on resume')
  if (values.run && values.review && !started.input.review) throw new StopError('cannot add review on resume')
  if (values.run && values.delivery && values.delivery !== (started.input.delivery ?? 'single'))
    throw new StopError('cannot change delivery on resume')
  const kept = resumeOptions({ ...values, 'runs-dir': values['runs-dir'] && runsDir }, ['runs-dir', 'slots', 'claude-plan', 'codex-plan', 'host-machine'])
  shown.start(`${started.input.runId}: ${titleOf(started.input.ask)}`, ['--run', started.input.runId, ...kept])
  const credentials: Credentials = {}
  for (const provider of ['claude', 'codex', 'antigravity'] as Provider[])
    try {
      credentials[provider] = credential(provider, { claudePlan: values['claude-plan'], codexPlan: values['codex-plan'] })
    } catch (error) {
      if (!(error instanceof MissingCredentialError)) throw error
    }
  // The root can give a unit only a model that the run can sign.
  const allowedModels = (started.input.allowedModels ?? []).filter((model) => credentials[providerOf(model)])
  const input: SwarmInput = { ...started.input, allowedModels, ...(budget !== undefined ? { budgetOverride: budget } : {}) }
  const slots = values.slots === undefined ? 2 : parseParallel(values.slots)
  const log = (line: string) => console.error(`[${new Date().toTimeString().slice(0, 8)}] ${line}`)
  const deps = await nodeSwarm({
    channel: shown.channel(process.stdin.isTTY === true ? terminalChannel(process.stdin, process.stderr) : fileChannel(resolve(runsDir, input.runId))),
    credentials,
    input,
    log,
    machine: await cliImageMachine(values['host-machine'], log),
    module: await WebAssembly.compile(readFileSync(fileURLToPath(import.meta.resolve('nanocode-ts/nanocode_wasm.wasm')))),
    prices: parsePrices(process.env.MODEL_PRICES),
    pulls: ghPullRequests(repo, input.baseRef),
    stackPulls: (base) => ghStackPulls(repo, base),
    repo,
    runsDir,
    slots,
  })
  const savedRepo = deps.ledger.get<string>('repo')
  if (savedRepo && savedRepo !== repo) throw new StopError('cannot change repository on resume')
  if (!savedRepo) deps.ledger.put('repo', repo)
  try {
    const result = await swarm(input, { ...deps, status: shown.status, checkWindow: Math.max(8, slots) })
    await deps.release()
    const report = join(deps.dir, 'report.md')
    shown.end({ state: result.status === 'ready' ? 'done' : 'error', message: `${result.status.toUpperCase()}: ${result.pr?.url ?? report}` })
    console.log(`${result.status.toUpperCase()}: ${report}${result.pr ? `\n${result.pr.url}` : ''}`)
    return result.status === 'ready' ? 0 : 1
  } catch (error) {
    if (!(error instanceof PausedError)) throw error
    // A record of a waiting program ends with the program, so the pause is a done record that stays.
    shown.end({ state: 'done', message: `PAUSED: ${error.message}` })
    console.log(`paused: ${error.message}`)
    console.log(`Resume with: npm run swarm -- --run ${input.runId}`)
    return pausedExitCode
  }
}

function resumeInput(runsDir: string, runId: string): { input: SwarmInput; repo: string } {
  const dir = join(runsDir, runId)
  if (!existsSync(join(dir, 'state.sqlite')) && !existsSync(join(dir, 'state.json'))) throw new StopError(`no run ${runId} in ${runsDir}`)
  const ledger = swarmLedger(dir)
  const input = ledger.get<SwarmInput>('input')
  const repo = ledger.get<string>('repo')
  // The engine before S2.5 kept the record of the root under unit:r. The unit objects keep it in the ledger of the object r.
  const engine = ledger.get(`unit:${rootId}`) !== undefined && unitRecord(ledger, rootId) === undefined
  ledger.close()
  if (!input || !repo) throw new StopError(`run ${runId} has no recorded input`)
  if (engine) throw new StopError(`run ${runId} is from the swarm engine before the unit objects (S2.5), and this version cannot resume it. Start a new run.`)
  return { input, repo }
}

async function newInput(values: Record<string, string | boolean | undefined>): Promise<{ input: SwarmInput; repo: string }> {
  const repo = resolve(String(values.repo ?? process.cwd()))
  const config = await loadRepoConfig(repo)
  const ask = values['ask-file'] ? readFileSync(String(values['ask-file']), 'utf8') : (values.ask as string | undefined)
  if (!ask?.trim()) throw new StopError('give the ask with --ask or --ask-file')
  const baseRef = String(values.base ?? 'main')
  await git(repo, 'fetch', 'origin', baseRef)
  const base = (await git(repo, 'rev-parse', '--verify', `origin/${baseRef}^{commit}`)).trim()
  const overrides = values.models ? (JSON.parse(readFileSync(String(values.models), 'utf8')) as Partial<SwarmModels>) : {}
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)
  const input: SwarmInput = {
    allowedModels: allowedModelsFrom(process.env.ALLOWED_MODELS),
    ask,
    ...(values.review ? { review: true } : {}),
    ...(values.delivery === 'stacked' ? { delivery: 'stacked' } : {}),
    ...(values.hands ? { hands: true } : {}),
    base,
    baseRef,
    config,
    models: { ...defaultSwarmModels, ...overrides },
    runId: `swarm-${stamp}-${randomUUID().slice(0, 8)}`,
    source: `${repo} on ${baseRef}`,
    ...(values.parallel !== undefined ? { parallel: parseParallel(String(values.parallel)) } : {}),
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
