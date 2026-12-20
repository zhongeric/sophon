import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { providerOf } from '../core/units.ts'
import { parsePrices } from '../core/usage.ts'
import { allowedModelsFrom } from '../core/workflows/code-review-loop.ts'
import { credential } from './credentials.ts'

const help = `Sophon   Research and engineering with NanoCode

  ./sophon doctor [--json]               Check local tools, model access and prices
  ./sophon demo [new-directory]          Run a local optimization with no credentials
  ./sophon optimize init <new-directory> Prepare a goal, worker and evaluator
  ./sophon optimize run <directory>      Start a bounded search
  ./sophon optimize resume <directory>   Continue after a stop
  ./sophon exchange --help                Exchange files with NanoCLIMB
  ./sophon benchmark                     Compare search policies on a fixture

  ./sophon forks init <record.md> <dir>  Start five lines of inquiry
  ./sophon investigate <dir>             Preview or propose independent follow-ups
  ./sophon trials --help                 Compare assigned calibration retries
  ./sophon scout --repo <path>          Preview a weekly research digest
  ./sophon release --help               Check a dossier before submission
  ./sophon research --program-file <md>  Run research with preregistration

  ./sophon swarm --ask "..."             Split a change into checked units
  ./sophon watch --run <id> [--json]     Inspect work, checks and assembly
  ./sophon develop --ask "..."           Turn a request into a reviewed change
  ./sophon review                        Review a change
  ./sophon remote                        Use the Worker
  ./sophon metrics                       Inspect run metrics

Use --help after a command for its options. See docs/specs/sophon.md.
Review, develop, swarm and research can use provider credits and write to GitHub.
Scout and release require explicit approval to open an issue.`

const commands = {
  trials: 'trials', exchange: 'exchange', optimize: 'optimize', forks: 'forks', investigate: 'investigate', benchmark: '../../scripts/relay-benchmark',
  swarm: 'swarm', 'swarm-watch': 'swarm-watch', watch: 'swarm-watch', research: 'research',
  scout: 'scout', release: 'release',
  remote: 'remote', metrics: 'metrics', review: 'cli', develop: 'develop',
}

function doctor(args: string[]) {
  const { values } = parseArgs({ args, options: { json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } } })
  if (values.help) return 'Usage: ./sophon doctor [--json]\nChecks local configuration only. No network or model calls.'
  const installed = (command: string) => spawnSync(command, ['--version'], { stdio: 'ignore', timeout: 3000 }).status === 0
  const prices = parsePrices(process.env.MODEL_PRICES)
  const models = allowedModelsFrom(process.env.ALLOWED_MODELS).map(model => {
    const provider = providerOf(model)
    const present = (plan: boolean) => {
      if (plan && provider === 'antigravity') return false
      try {
        credential(provider, { claudePlan: plan, codexPlan: plan })
        return true
      } catch { return false }
    }
    return { model, provider, apiKey: present(false), plan: present(true), priced: Object.hasOwn(prices, model) }
  })
  const tools = { git: installed('git'), docker: installed('docker'), gh: installed('gh') }
  const ready = models.some(m => m.apiKey || m.plan)
  const next = ready ? 'See ./sophon optimize --help for live search options.' :
    'Start with ./sophon demo. For live work, configure a provider key or a plan login.'
  if (values.json) return JSON.stringify({ node: process.version, tools, models, next })
  const status = (v: boolean) => v ? 'yes' : 'no'
  return [
    'Local configuration only. No network or model calls.',
    'Node ' + process.version + '    ' + Object.entries(tools).map(([key, ok]) => key + ' ' + status(ok)).join('    '),
    ...models.map(m => m.model + '    API key ' + status(m.apiKey) + '    Plan ' + status(m.plan) + '    Price ' + status(m.priced)),
    next,
  ].join('\n')
}

/** Keep the working directory, terminal and exit codes of each existing Node entry point. */
export async function main(args: string[]): Promise<number> {
  let [cmd, ...rest] = args
  if (!cmd || ['help', '-h', '--help'].includes(cmd)) {
    console.log(help)
    return 0
  }
  if (cmd === 'benchmark' && ['-h', '--help'].includes(rest[0] ?? '')) {
    console.log('Usage: ./sophon benchmark compare [seed] | export <seed> <new-dir> | confirm <seed> <detector.json>')
    return 0
  }
  if (cmd === 'doctor') {
    console.log(doctor(rest))
    return 0
  }
  if (cmd === 'demo') {
    cmd = 'optimize'
    rest.unshift('demo')
  }
  if (!Object.hasOwn(commands, cmd)) throw new Error('Unknown command ' + cmd + '. Use ./sophon --help.')
  const file = fileURLToPath(new URL(commands[cmd as keyof typeof commands] + '.ts', import.meta.url))
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', file, ...rest], { stdio: 'inherit' })
    const forward = (signal: NodeJS.Signals) => child.kill(signal)
    process.once('SIGTERM', forward)
    process.once('SIGINT', forward)
    child.once('error', reject)
    child.once('close', (code, signal) => {
      process.off('SIGTERM', forward)
      process.off('SIGINT', forward)
      resolve(code ?? (signal === 'SIGINT' ? 130 : 1))
    })
  })
}
