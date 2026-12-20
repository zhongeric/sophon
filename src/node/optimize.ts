import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { search, type SearchHost } from '../core/research-relay.ts'
import { example } from './optimizer-demo.ts'
import { artifact, execute, project, starter, type Project } from './optimizer-input.ts'
import { store, summarize, withStore, type Store } from './optimizer-state.ts'

const help = `Sophon optimizer — improve one UTF-8 artifact against a fixed evaluator.

  sophon optimize demo [new-dir]                 Run a local queue scheduling example
  sophon optimize init <new-dir>                 Create editable starter files
  sophon optimize eval <dir>                     Measure the original on the screen
  sophon optimize run <dir> [--pause-after N]    Start a new experiment
  sophon optimize resume <dir> [--pause-after N] Continue from the saved checkpoint
  sophon optimize status <dir>                   Show progress, verification and cost
  sophon optimize report <dir>                   Inspect trials and paired evidence
  sophon optimize export <dir> <new-file>        Write the verified artifact once

To initialize a custom project, add these options to init
  --keep FILE (--min GOAL | --max GOAL) --screen FILE.mjs --confirm FILE.mjs
  --margin N --budget N (--model ID [--plan] | --worker FILE.mjs)
  [--width N] [--waves N] [--screen-data FILE.json] [--confirm-data FILE.json]

Add --json for machine-readable output. For a live search, set agent.model
in optimize.json and add --live to run and resume. agent.maxTurns caps provider
calls per proposal and agent.screens reserves extra screens, default 0.
Review all project scripts first. Read docs/specs/optimize.md.`

function finite(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('expected a finite score')
  return value
}

async function screen(p: Project, text: string, signal?: AbortSignal) {
  const reply = await execute(p, 'screen', { artifact: artifact(text, p.maxBytes), data: p.screenData }, signal)
  return finite(reply.score)
}

function host(p: Project, state: Store): SearchHost {
  const sign = p.direction === 'min' ? -1 : 1
  const goal = (sign === -1 ? 'Minimize. ' : 'Maximize. ') + p.goal
  const { baseline, readArtifact, saveArtifact } = state
  const { agent, replay, maxBytes, timeoutMs } = p
  return {
    async propose({ base, target, slot, wave }) {
      if (p.imports) return { artifact: saveArtifact(p.imports[slot]!) }
      const request = { base: readArtifact(base), target: finite(baseline + sign * target), slot, wave, goal }
      let reply: { artifact?: unknown; technique?: unknown }
      if (agent) {
        const { proposeWithAgent } = await import('./relay-agent.ts')
        reply = await state.meter(wave, slot, async row => {
          const signal = AbortSignal.timeout(timeoutMs)
          return proposeWithAgent({
            ...request, ...agent, maxBytes, timeoutMs, signal, techniques: replay?.techniques,
            screen: agent.screens ? async text => {
              signal.throwIfAborted()
              if (row.screens >= agent.screens) throw new Error('intermediate screening limit reached')
              row.screens++
              return screen(p, text, signal)
            } : undefined,
          })
        })
      } else reply = await execute(p, 'worker', { ...request, techniques: replay?.techniques })
      const technique = reply.technique
      if (technique !== undefined && (typeof technique !== 'string' || !replay?.techniques.includes(technique)))
        throw new Error('unregistered replay technique')
      return { artifact: saveArtifact(artifact(reply.artifact, maxBytes)), technique }
    },
    // Core values are always gains. A worker receives the target in the user's units.
    async screen(id) {
      return sign * (await screen(p, readArtifact(id)) - baseline)
    },
    async confirm(id, batch) {
      const reply = await execute(p, 'confirm', { original: p.original, artifact: readArtifact(id), batch, data: p.holdout })
      if (!Array.isArray(reply.samples) || reply.samples.length > 10000) throw new Error('invalid batch')
      return reply.samples.map((pair: unknown) => {
        if (!Array.isArray(pair) || pair.length !== 2) throw new Error('expected a paired measurement')
        return sign * (finite(pair[1]) - finite(pair[0]))
      })
    },
    replay: replay ? async (technique, base) => {
      if (!replay.techniques.includes(technique)) throw new Error('unregistered replay technique')
      const reply = await execute(p, 'replay', { base: readArtifact(base), technique })
      return saveArtifact(artifact(reply.artifact, maxBytes))
    } : undefined,
  }
}

async function run(p: Project, state: Store, pauseAfter?: number) {
  const paused = new Error('paused')
  const start = state.checkpoint()?.result.widths.length ?? 0
  try {
    await search(p.plan, host(p, state), state.bases, {
      identity: state.identity,
      load: async () => state.checkpoint(),
      async save(snapshot) {
        state.save(snapshot)
        if (pauseAfter && snapshot.phase === 'search' && !snapshot.pending && snapshot.result.widths.length >= start + pauseAfter)
          throw paused
      },
    })
  } catch (error) {
    if (error !== paused) throw error
  }
}

function describe(dir: string, p: Project, state: Store, report: boolean, output?: string) {
  const snapshot = state.checkpoint()
  if (!snapshot) throw new Error('missing checkpoint')
  const { phase, result, pending, best } = snapshot
  const { verified, confirmations, widths, stats, trials } = result
  const candidate = confirmations.find(c => c.artifact === verified)
  if (output) {
    if (phase !== 'done' || !verified || !candidate?.passed || candidate.checks.length !== 2 || !candidate.checks.every(c => c.passed))
      throw new Error('no verified artifact to export')
    writeFileSync(output, state.readArtifact(verified), { mode: 0o600, flag: 'wx' })
  }
  const receipts = state.receipts()
  const units = (gain: number) => state.baseline + (p.direction === 'min' ? -gain : gain)
  const released = phase === 'done' ? verified : null
  const measured = released ? trials.find(t => t.artifact === released && t.score !== undefined) : undefined
  return {
    dir, run: state.id, fingerprint: p.fingerprint, phase, pending: pending?.kind, stop: phase === 'done' ? result.stop : undefined,
    waves: widths.length, widths, attempts: trials.length, failures: trials.filter(t => t.error).length,
    direction: p.direction, baseline: state.baseline, score: units(best), exploratory: result.exploratory,
    verified: released, verifiedScreenScore: measured?.score !== undefined ? units(measured.score) : null, output,
    finalists: confirmations.map(c => ({ artifact: c.artifact, passed: c.passed, checks: c.checks.length })),
    credits: result.spent + p.plan.costs.screen, budget: p.budget, stats, usage: summarize(receipts),
    ...(report ? { plan: p.plan, trials, transfers: result.transfers, confirmations, receipts } : {}),
  }
}

function render(summary: ReturnType<typeof describe>) {
  const { dir, output, phase, waves, attempts, failures, credits, budget, verified, score, baseline, usage, stop } = summary
  return [
    'Project ' + dir,
    [phase, stop, waves + ' waves', attempts + ' trials', failures + ' failed', credits + '/' + budget + ' credits'].filter(Boolean).join(' · '),
    'Exploratory score ' + score + ' (original ' + baseline + ')',
    'Verified artifact ' + (verified ? verified + ' (screen ' + summary.verifiedScreenScore + ')' : 'none'),
    ...(failures ? ['See the report for trial errors.'] : []),
    ...(usage.attempts ? ['Model calls ' + usage.calls + ', USD ' + (usage.usd ?? 'incomplete') + ', unpriced attempts ' + usage.unpriced] : []),
    ...(output ? ['Exported ' + output] : []),
  ].join('\n')
}

/** The standalone command and the unified CLI use the same option checks and output. */
export async function optimize(args: string[]): Promise<string> {
  const str = { type: 'string' } as const
  const setup = {
    keep: str, min: str, max: str, screen: str, confirm: str, 'screen-data': str, 'confirm-data': str, margin: str,
    budget: str, model: str, worker: str, width: str, waves: str, plan: { type: 'boolean' },
  } as const
  const { positionals, values, tokens } = parseArgs({ args, allowPositionals: true, tokens: true, options: {
    ...setup,
    help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' }, live: { type: 'boolean' }, 'pause-after': { type: 'string' },
  } })
  const [command, path, destination] = positionals
  if (!command || command === 'help' || values.help) return help
  const demo = command === 'demo'
  const init = command === 'init'
  const keys = tokens.filter(t => t.kind === 'option').map(t => t.name)
  if (new Set(keys).size !== keys.length) throw new Error('specify each option once')
  const custom = keys.some(key => Object.hasOwn(setup, key))
  if (custom && !init) throw new Error('custom project options require init')
  const fresh = command === 'run' || demo
  const writer = fresh || command === 'resume'
  if ((!writer && !init && !['eval', 'status', 'report', 'export'].includes(command)) ||
      (!path && !demo) || (command === 'export' ? !destination || positionals.length > 3 : destination !== undefined))
    throw new Error(help)
  const after = values['pause-after']
  if (after !== undefined && (!writer || !/^[1-9]\d*$/.test(after) || !Number.isSafeInteger(Number(after))))
    throw new Error('--pause-after needs a positive number of waves on run, demo or resume')
  if (values.live && (!writer || demo)) throw new Error('--live requires run or resume')
  const dir = path ? resolve(path) : mkdtempSync(join(tmpdir(), 'sophon-demo-'))
  if (init || demo) {
    const files = custom ? starter(values) : example
    if (path) mkdirSync(dir, { mode: 0o700 })
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text, { mode: 0o600, flag: 'wx' })
    if (init) return values.json ? JSON.stringify({ dir }) : 'Created ' + dir + '\nEdit optimize.json and the evaluator scripts before running.'
  }
  const p = project(dir, command === 'eval')
  if (command === 'eval') {
    const score = await screen(p, p.original)
    return values.json ? JSON.stringify({ dir, direction: p.direction, artifact: p.plan.base, score }) : 'Original screen score ' + score
  }
  if (writer) {
    if (p.agent && !values.live) throw new Error('this project uses a model, pass --live to authorize provider requests')
    if (!p.agent && values.live) throw new Error('--live requires an agent in optimize.json')
    if (p.agent) (await import('./relay-agent.ts')).validateAgent(p.agent.model, p.agent.plan)
  }
  const summary = await withStore(dir, fresh ? 'new' : writer ? 'resume' : 'read', async db => {
    const state = await store(db, p, fresh ? () => screen(p, p.original) : undefined)
    if (writer) await run(p, state, after === undefined ? undefined : Number(after))
    return describe(dir, p, state, command === 'report', destination ? resolve(destination) : undefined)
  })
  if (values.json) return JSON.stringify(summary)
  return command === 'report' ? JSON.stringify(summary, null, 2) : render(summary)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(await optimize(process.argv.slice(2)))
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'optimizer failed')
    process.exitCode = 1
  }
}
