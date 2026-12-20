import { DurableObject } from 'cloudflare:workers'
import { artifactId } from '../core/artifacts.ts'
import { boxEnv, readBoxFile, type Box, type BoxResult } from '../core/box.ts'
import { commandOptions } from '../core/checks.ts'
import { flattenLayers, jobKey, type Job } from '../core/job-keys.ts'
import { applyOverlay, type JobPool, type JobResult, type Overlay } from '../core/overlay.ts'
import type { DataStore } from '../core/platform.ts'
import { runObject } from '../core/unit-host.ts'
import { containerBox, httpBox, syncTree } from './box.ts'
import type { Env } from './runs.ts'
import { createTables, sqlLedger } from './storage.ts'
import { baseTree, runBlobs, safePath, type Frozen } from './swarm-api.ts'
import { objectName } from './swarm-objects.ts'

type Description = Job & { archive: string }
type Request = { run: string; key: string; description: string; ticket: string; retry: boolean }
type Outcome = { result: JobResult; overlay: Overlay }
type State = {
  request: Request
  retried: boolean
  starts: number
  errors: number
  capacitySince?: number
  active?: { id: string; dir: string; phase: 'setup' | 'command'; deadline: number }
  done?: Outcome
}

export function swarmPool(env: Env, run: string, input: Frozen, blobs: DataStore): JobPool {
  const jobs = env.SWARM_JOBS
  if (!jobs) throw new Error('missing SWARM_JOBS')
  const execute = async (layers: Overlay[], cmd: { name: string; command: string }, retry = false, outputs?: string[]) => {
    const options = commandOptions(input.config)
    const job: Description = {
      ...options, archive: input.archive, base: input.base, setup: input.config.setup, image: input.image,
      layers: [flattenLayers(layers)], command: cmd.command, outputs,
    }
    const key = await jobKey(job)
    const description = await blobs.put(new TextEncoder().encode(JSON.stringify(job)))
    const request = { run, key, description, retry, ticket: crypto.randomUUID() }
    const id = jobs.idFromName(objectName(run, 'job/v2/' + key))
    let delay = 250
    for (;;) {
      const reply = await jobs.get(id).poll(request)
      if (reply) return { ...reply, result: { ...reply.result, ...cmd } }
      await new Promise(resolve => setTimeout(resolve, delay))
      delay = Math.min(delay * 2, 5000)
    }
  }
  return {
    async run(layers, commands, options) {
      const results = []
      for (const cmd of commands) results.push((await execute(layers, cmd, options?.retry)).result)
      return results
    },
    transform: (layers, cmd, outputs, options) => execute(layers, cmd, options?.retry, outputs),
  }
}

function failed(reason: string): Outcome {
  return { result: { name: '', command: '', output: reason, status: 'fail', exit_code: null }, overlay: {} }
}

/** A transform can return only its declared regular files. A missing file represents a deletion. */
async function collect(box: Box, dir: string, job: Description, blobs: DataStore, result: BoxResult): Promise<Outcome> {
  const overlay: Overlay = {}
  const out: Outcome = {
    overlay, result: { ...result, name: '', command: '', status: result.exit_code === 0 ? 'pass' : 'fail' },
  }
  if (!job.outputs || out.result.status !== 'pass') return out
  const before = await checkout(job, blobs)
  for (const path of job.outputs) {
    safePath(path)
    const original = await before.stat('/' + path)
    // Reject a link in any component. The byte reader independently checks the resolved path on every chunk.
    const info = await box.exec(['bash', '-c', [
      'p=$1',
      'while :; do test ! -L "$p" || exit 4; [[ "$p" = */* ]] || break; p=${p%/*}; done',
      'test -e "$1" || exit 3',
      'test -f "$1" || exit 4',
      'stat -c %a -- "$1"',
    ].join('\n'), 'bash', path], { cwd: dir, env: boxEnv, timeoutMs: 30000 })
    if (info.exit_code === 3) {
      if (original) overlay[path] = null
      continue
    }
    if (info.exit_code !== 0 || !/^[0-7]{3,4}$/.test(info.output.trim())) return failed('a transform output is not a regular file')
    const mode = Number.parseInt(info.output.trim(), 8) & 0o777
    const bytes = await readBoxFile(box, dir, path)
    const digest = await artifactId(bytes)
    if (original?.kind !== 'file' || mode !== (original.mode & 0o777) || digest !== await artifactId(await before.read('/' + path)))
      overlay[path] = { blob: await blobs.put(bytes), mode, size: bytes.length }
  }
  return out
}

async function checkout(job: Description, blobs: DataStore) {
  const bytes = await blobs.get(job.archive)
  if (!bytes) throw new Error('missing archive')
  const tree = await baseTree(bytes)
  for (const layer of job.layers) {
    for (const path of Object.keys(layer)) safePath(path)
    await applyOverlay(tree, layer, blobs)
  }
  return tree
}

/** A private, detached command per run and job key. Alarms retain the result even if the calling unit dies. */
export class SwarmJobs extends DurableObject<Env> {
  private readonly ledger

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    createTables(ctx.storage.sql)
    this.ledger = sqlLedger(ctx.storage, 'job')
  }

  async poll(request: Request): Promise<Outcome | null> {
    const state = this.ledger.get<State>('state')
    if (state && (state.request.run !== request.run || state.request.key !== request.key)) throw new Error('wrong swarm job')
    if (!state || (state.done?.result.status === 'fail' && request.retry && !state.retried)) {
      this.ledger.put('state', { request, retried: !!state, starts: 0, errors: 0 })
      await this.ctx.storage.setAlarm(Date.now())
      return null
    }
    if (!state.done) {
      // A reset inside step() leaves only its watchdog. An interested caller can poll sooner.
      const wake = await this.ctx.storage.getAlarm()
      if (wake === null || wake > Date.now() + 5000) await this.ctx.storage.setAlarm(Date.now() + 1000)
      return null
    }
    const { result, overlay } = state.done
    return { overlay, result: {
      ...result, kept: state.request.ticket !== request.ticket, flaky: state.retried && result.status === 'pass',
    } }
  }

  private machine(): Box {
    if (this.env.MACHINE_URL) return httpBox(this.env.MACHINE_URL)
    if (!this.ctx.container) throw new Error('missing swarm job container')
    return containerBox(this.ctx.container, { enableInternet: false, inactivityMs: 180000, onStart: () => {} })
  }

  private async step(state: State): Promise<Outcome | null> {
    const { run, key, description } = state.request
    const units = this.env.UNIT_OBJECTS!
    const owner = units.get(units.idFromName(objectName(run, runObject)))
    const blobs = runBlobs(owner)
    const box = this.machine()
    const active = state.active
    let result: BoxResult | undefined
    if (active) {
      const poll = await box.pollJob(active.id)
      if (poll.state === 'running') {
        if (Date.now() < active.deadline && await owner.available()) return null
        await box.killJob(active.id)
        return failed('job stopped or timed out')
      }
      if (poll.state === 'missing') delete state.active
      else result = poll.result
    }
    const bytes = await blobs.get(description)
    if (!bytes) throw new Error('missing job')
    const job: Description = JSON.parse(new TextDecoder().decode(bytes))
    if (job.image !== this.env.SWARM_IMAGE || await jobKey(job) !== key) return failed('job contract changed')
    // The oracle can observe only a command exit. A nonzero setup exit proves nothing about the base.
    if (result && active) {
      if (active.phase === 'command') return collect(box, active.dir, job, blobs, result)
      if (result.exit_code !== 0) return failed('setup failed before the command')
      if (!await owner.available()) return failed('run is stopped')
      return this.startPhase(state, box, active.dir, 'command', job.command, job.timeoutMs)
    }
    if (state.starts >= 3) return failed('the machine lost the command three times')
    if (!await owner.available()) return failed('run is stopped')
    // Never reuse the machine of a failed attempt for its flaky retry.
    if (this.ctx.container?.running) await this.ctx.container.destroy()
    try {
      await box.start()
    } catch (error) {
      // A full pool has no checkout and spends no job reservation.
      if (!(error instanceof Error && /no container instance that can be provided|maximum number of running container instances/i.test(error.message)))
        throw error
      state.capacitySince ??= Date.now()
      return Date.now() - state.capacitySince > 600000 ? failed('swarm capacity unavailable for ten minutes') : null
    }
    delete state.capacitySince
    if (!await owner.reserve('jobs')) return failed('run is stopped or the job limit was reached')
    state.starts++
    this.ledger.put('state', state)
    const tree = await checkout(job, blobs)
    const id = 'swarm-' + crypto.randomUUID()
    await syncTree(box, tree, id, null)
    return this.startPhase(state, box, id, job.setup ? 'setup' : 'command', job.setup || job.command, job.timeoutMs)
  }

  private async startPhase(state: State, box: Box, dir: string, phase: 'setup' | 'command', command: string, timeoutMs: number) {
    // A reset between this write and startJob polls first, then replaces a missing checkout with a new one.
    const id = dir + '-' + phase
    state.active = { id, dir, phase, deadline: Date.now() + timeoutMs + 30000 }
    this.ledger.put('state', state)
    await box.startJob(id, ['bash', '-c', command], { cwd: dir, env: boxEnv, timeoutMs })
    return null
  }

  async alarm() {
    const state = this.ledger.get<State>('state')
    if (!state || state.done) return
    await this.ctx.storage.setAlarm(Date.now() + 60000)
    try {
      const done = await this.step(state)
      if (done) state.done = done
    } catch {
      if (++state.errors >= 3) state.done = failed('swarm machine or storage unavailable after three attempts')
    }
    this.ledger.put('state', state)
    if (!state.done) {
      await this.ctx.storage.setAlarm(Date.now() + (state.errors || state.capacitySince ? 5000 : 1000))
      return
    }
    await this.ctx.storage.deleteAlarm()
    if (this.ctx.container?.running) await this.ctx.container.destroy()
  }
}
