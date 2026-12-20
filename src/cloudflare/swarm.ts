import { Sql } from 'nanocode-ts/cloudflare'
import module from 'nanocode-ts/nanocode_wasm.wasm'
import { requireChecks } from '../core/checks.ts'
import type { Overlay } from '../core/overlay.ts'
import { nextRequest, parseProviderLimits } from '../core/provider-limits.ts'
import { dispatcher, keyNames, type Provider } from '../core/providers.ts'
import { PausedError } from '../core/questions.ts'
import { providerOf } from '../core/units.ts'
import { parsePrices, spendOf, usageOf } from '../core/usage.ts'
import { allowedModelsFrom } from '../core/workflows/code-review-loop.ts'
import { defaultSwarmModels } from '../core/workflows/swarm.ts'
import type { Assembly } from '../core/workflows/swarm/evidence.ts'
import { putInput, readInput, type ServiceDeps } from '../core/workflows/swarm/services.ts'
import { keys, rootId, runKeys, runObject, type UnitReport, type SwarmServices } from '../core/workflows/swarm/types.ts'
import { sqlArtifacts } from './artifacts.ts'
import { baseConfig } from './config.ts'
import { githubAccess } from './github-app.ts'
import { bundledGuides } from './guides.ts'
import { modelAccess, type Env } from './runs.ts'
import {
  acceptAnswers, adminChannel, baseTree, bounded, checkedFiles, limits, runBlobs, runName, swarmTarget, unitView,
  openBatch, waitForBatch, type Frozen, type Launch, type UnitView,
} from './swarm-api.ts'
import { swarmPool } from './swarm-jobs.ts'
import { objectName, SwarmObject } from './swarm-objects.ts'
import { encodePath } from './trees.ts'

const stub = (env: Env, run: string, id: string) => env.UNIT_OBJECTS!.get(env.UNIT_OBJECTS!.idFromName(objectName(run, id)))
const models = (env: Env) => allowedModelsFrom(env.ALLOWED_MODELS).filter(model => env[keyNames[providerOf(model)] as keyof Env])
const launchKey = 'cloud:launch'
const readyKey = 'cloud:ready'
const faultKey = 'cloud:faults'
const stoppedKey = 'cloud:stopped'
const maxUnits = 256

/** The admin route chooses only a model and limits. All source, setup, protection and checks come from one pinned SHA. */
export class SwarmUnits extends SwarmObject {
  private readonly bindings: Env

  constructor(ctx: DurableObjectState, env: Env) {
    if (!env.UNIT_OBJECTS) throw new Error('missing UNIT_OBJECTS binding')
    super(ctx, { UNIT_OBJECTS: env.UNIT_OBJECTS })
    this.bindings = env
  }

  private launch() {
    return this.ledger.get<Launch>(launchKey)
  }

  async enqueue(request: Launch): Promise<'started' | 'duplicate' | 'conflict'> {
    const known = this.launch()
    if (known) {
      if (JSON.stringify(request) !== JSON.stringify(known)) return 'conflict'
      if (!this.ledger.get(readyKey) && !this.ledger.get(faultKey) && this.available()) await this.ctx.storage.setAlarm(Date.now())
      return 'duplicate'
    }
    this.ledger.put(launchKey, request)
    this.ledger.put('cloud:created', Date.now())
    await this.ctx.storage.setAlarm(Date.now())
    return 'started'
  }

  private async freeze(start: Launch): Promise<string> {
    const env = this.bindings
    const { owner, repo, issue, model, image } = start
    const { gh } = await githubAccess(env, owner, repo, new Map())
    const api = '/repos/' + owner + '/' + repo
    const source = owner + '/' + repo + '#' + issue
    const blobs = runBlobs(this)
    let input = this.ledger.get<Omit<Frozen, 'archive'>>('cloud:frozen')
    if (!input) {
      const task = await gh.json<{ title: string; body: string | null; pull_request?: unknown }>('GET', api + '/issues/' + issue)
      if (task.pull_request) throw new Error('expected an issue')
      const baseRef = (await gh.json<{ default_branch: string }>('GET', api)).default_branch
      const ref = await gh.json<{ object: { sha: string } }>('GET', api + '/git/ref/heads/' + encodePath(baseRef))
      const base = ref.object.sha
      if (!/^[0-9a-f]{40}$/.test(base)) throw new Error('invalid commit')
      const config = requireChecks(await baseConfig(gh, owner, repo, base), source)
      if (config.timeout_ms !== undefined && (!Number.isSafeInteger(config.timeout_ms) || config.timeout_ms < 1 || config.timeout_ms > 3600000))
        throw new Error('expected a timeout of at most one hour')
      input = {
        runId: 'swarm-' + issue + '-' + start.id, source, baseRef, base, image, config,
        ask: (task.title + '\n\n' + (task.body ?? '')).trim(),
        allowedModels: models(env), models: { root: { model, provider: providerOf(model) } },
      }
      this.ledger.put('cloud:frozen', input)
    }
    const archive = await gh.raw(api + '/tarball/' + input.base, 'application/vnd.github+json')
    const bytes = await bounded(archive.body!, 8 * 1024 * 1024)
    await baseTree(bytes)
    const complete: Frozen = { ...input, archive: await blobs.put(bytes) }
    return putInput(blobs, complete)
  }

  /** Only a private RPC. The public API has no read-by-hash operation. */
  async blobPut(bytes: Uint8Array): Promise<string> {
    if (!this.launch() || bytes.length > 8 * 1024 * 1024) throw new Error('invalid swarm blob')
    return sqlArtifacts(this.ctx.storage, 'swarm').put(bytes, {
      source: { command: 'swarm' }, labels: {}, media_type: 'application/octet-stream',
    })
  }

  async blobGet(id: string): Promise<Uint8Array | null> {
    return sqlArtifacts(this.ctx.storage, 'swarm').get(id)
  }

  available(): boolean {
    return !!this.launch() && !this.ledger.get(stoppedKey) && !this.ledger.get(runKeys.end)
  }

  /** A separate object per provider account. Save one timestamp per request, never any credential. */
  admit(provider: Provider) {
    const limit = parseProviderLimits(this.bindings.SOPHON_PROVIDER_RPM)[provider]
    if (!limit) throw new Error('provider limit missing')
    const sql = this.ctx.storage.sql
    const now = Date.now()
    sql.exec('create table if not exists provider_requests (at integer not null)')
    sql.exec('delete from provider_requests where at <= ?', now - 60000)
    const times = sql.exec<{ at: number }>('select at from provider_requests').toArray().map(row => row.at)
    const { waitMs } = nextRequest(times, now, limit)
    if (!waitMs) sql.exec('insert into provider_requests values (?)', now)
    return waitMs
  }

  /** Synchronous, durable, run-wide admission before every provider request or physical checkout attempt. */
  reserve(kind: 'calls' | 'jobs'): boolean {
    if (!this.available()) return false
    const key = 'cloud:' + kind
    const count = this.ledger.get<number>(key) ?? 0
    if (count >= this.launch()![kind]) {
      this.ledger.put(stoppedKey, kind + ' limit reached')
      return false
    }
    this.ledger.put(key, count + 1)
    return true
  }

  register(unit: string): boolean {
    if (!this.available()) return false
    const units = this.ledger.get<string[]>('cloud:units') ?? []
    if (units.includes(unit)) return true
    if (units.length >= maxUnits) {
      this.ledger.put(stoppedKey, 'unit limit reached')
      return false
    }
    this.ledger.put('cloud:units', [...units, unit])
    return true
  }

  protected override services(): SwarmServices {
    const services = super.services()
    if (!this.launch()) return services
    const { questions } = services
    return { ...services, questions: {
      ...questions,
      wait: batch => waitForBatch(this.ledger, questions, batch),
    } }
  }

  protected async platform(run: string): Promise<ServiceDeps> {
    const env = this.bindings
    const owner = this.launch() ? this : stub(env, run, runObject)
    const blobs = runBlobs(owner)
    const input = await readInput(blobs, this.origin()!.input) as Frozen
    const allowed = models(env)
    if (env.SWARM_IMAGE !== input.image || !input.allowedModels?.includes(input.models.root.model) ||
      !input.allowedModels.every(model => allowed.includes(model))) throw new Error('changed swarm credentials, policy or image')
    const { credentials, dispatch } = modelAccess(env, new Set(input.allowedModels.map(providerOf)))
    const send = dispatch ?? dispatcher(credentials, input.models.root.provider)
    const bytes = await blobs.get(input.archive)
    if (!bytes) throw new Error('missing swarm base')
    return {
      base: await baseTree(bytes), blobs, module, credentials,
      guides: await bundledGuides(),
      store: { sql: Sql.create(this.ctx.storage), record: () => {}, scope: agent => 'swarm/' + agent },
      prices: parsePrices(env.MODEL_PRICES), channel: adminChannel(this.ledger),
      jobs: swarmPool(env, run, input, blobs), checkWindow: 2, wakeMs: env.MACHINE_URL ? 100 : undefined,
      async dispatch(request, signal, timing) {
        if (!await owner.reserve('calls')) throw new Error('swarm stopped or call limit reached')
        return send(request, signal, timing)
      },
      // Do not print agent turns, provider errors or private repository data to the Worker log.
      log: () => {},
    }
  }

  problem(unit: string) {
    const failed = this.ledger.get<string[]>(faultKey) ?? []
    if (!failed.includes(unit)) this.ledger.put(faultKey, [...failed, unit])
  }

  protected override async retryWake(error: unknown) {
    if (error instanceof PausedError && openBatch(this.ledger)) {
      // An answer or a new message wakes this object. Waiting for a person spends no retries.
      await this.ctx.storage.deleteAlarm()
      return false
    }
    const failures = (this.ledger.get<number>('cloud:failures') ?? 0) + 1
    this.ledger.put('cloud:failures', failures)
    this.retryMs = failures * 5000
    if (failures < 3) return true
    if (this.launch()) this.problem(runObject)
    else await stub(this.bindings, this.origin()!.run, runObject).problem(this.log()!.self)
    await this.ctx.storage.deleteAlarm()
    return false
  }

  override async alarm() {
    // Leave a watchdog before the first I/O. A successful wake replaces it with the engine's next alarm.
    await this.ctx.storage.setAlarm(Date.now() + (this.bindings.MACHINE_URL ? 1000 : 60000))
    const start = this.launch()
    if (start) {
      if (this.ledger.get(stoppedKey)) return this.ctx.storage.deleteAlarm()
      if (!this.ledger.get(readyKey)) {
        try {
          const input = this.origin()?.input ?? await this.freeze(start)
          if (!await this.start(runName(start), input)) throw new Error('wrong coordinator')
          this.ledger.put(readyKey, true)
        } catch (error) {
          if (await this.retryWake(error)) await this.ctx.storage.setAlarm(Date.now() + this.retryMs)
          return
        }
      }
    } else {
      const origin = this.origin()
      const id = this.log()?.self
      if (!origin || !id || !await stub(this.bindings, origin.run, runObject).register(id))
        return this.ctx.storage.deleteAlarm()
    }
    const previous = this.ledger.get<number>('cloud:failures')
    await super.alarm()
    if (previous !== this.ledger.get<number>('cloud:failures')) return
    if (this.log()?.pending().length) {
      // deliverPending retains an unacknowledged message after a transport failure. Bound its automatic retries too.
      if (await this.retryWake(new Error('delivery failed'))) await this.ctx.storage.setAlarm(Date.now() + this.retryMs)
    } else if (previous) this.ledger.put('cloud:failures', 0)
  }

  async retryUnit() {
    this.ledger.put('cloud:failures', 0)
    await this.wakeNow()
  }

  async control(action: string, body: unknown): Promise<boolean> {
    const start = this.launch()
    if (!start || !this.available()) return false
    if (action === 'cancel') {
      this.ledger.put(stoppedKey, 'cancelled')
      return true
    }
    if (action === 'answer') {
      if (!acceptAnswers(this.ledger, body)) return false
    } else if (action !== 'resume') return false
    const errors = this.ledger.get<string[]>(faultKey) ?? []
    for (const id of errors) {
      if (id !== runObject) await stub(this.bindings, runName(start), id).retryUnit()
    }
    const current = this.ledger.get<string[]>(faultKey) ?? []
    this.ledger.put(faultKey, current.filter(id => !errors.includes(id)))
    await this.retryUnit()
    return true
  }

  inspect() {
    const start = this.launch()
    if (!start) return null
    const end = this.ledger.get<UnitReport>(runKeys.end)
    const errors = this.ledger.get<string[]>(faultKey) ?? []
    const stopped = this.ledger.get<string>(stoppedKey)
    const pending = openBatch(this.ledger)
    const frozen = this.ledger.get<Frozen>('cloud:frozen')
    const state = stopped ? 'stopped' : end ? end.status : errors.length ? 'error' : pending ? 'paused' : this.ledger.get(readyKey) ? 'running' : 'queued'
    return {
      run: runName(start), state, base: frozen?.base, image: start.image, created: this.ledger.get<number>('cloud:created'),
      counts: { calls: this.ledger.get<number>('cloud:calls') ?? 0, jobs: this.ledger.get<number>('cloud:jobs') ?? 0 },
      limits: { calls: start.calls, jobs: start.jobs }, stopped, errors, pending, end, summary: this.ledger.get<string>(runKeys.summary),
    }
  }

  view(id: string): UnitView {
    const view = unitView(this.ledger, id)
    const spent = spendOf(this.ledger, parsePrices(this.bindings.MODEL_PRICES))
    if (!spent.unpriced.length && (!view.turns || usageOf(this.ledger).agents.length)) view.usd = spent.usd
    return view
  }

  evidence(download: boolean) {
    return {
      assembly: this.ledger.get<Assembly>(keys.assembled),
      union: download ? this.ledger.get<Overlay>(keys.union) : undefined,
    }
  }

  async result(download: boolean) {
    const status = this.inspect()
    if (!status) return null
    const units: UnitView[] = []
    const queue = [rootId]
    const seen = new Set<string>()
    for (const id of queue) {
      if (seen.has(id) || seen.size === maxUnits) throw new Error('invalid unit count')
      seen.add(id)
      const view = await stub(this.bindings, status.run, id).view(id)
      units.push(view)
      queue.push(...view.children)
    }
    const root = stub(this.bindings, status.run, rootId)
    const { assembly, union } = await root.evidence(download)
    if (!download) return { ...status, assembly, units }
    if (status.state !== 'done' || !status.base || !assembly) return null
    if (!union) return null
    return checkedFiles(status.base, union, assembly, units, runBlobs(this))
  }
}

/** This handler is reachable only after the Worker's ADMIN_TOKEN check. */
export async function swarmRoute(request: Request, env: Env) {
  const target = swarmTarget(new URL(request.url).pathname)
  if (!target) return new Response('unknown swarm route', { status: 404 })
  const { action, run, owner, repo, issue, id } = target
  const read = !action || action === 'report' || action === 'artifact'
  const write = !action || !read
  if (!(read && request.method === 'GET') && !(write && request.method === 'POST')) return new Response('method not allowed', { status: 405 })
  if (!env.UNIT_OBJECTS || !env.SWARM_JOBS) return new Response('swarm bindings missing', { status: 503 })
  const unit = stub(env, run, runObject)
  const respond = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'cache-control': 'no-store' } })
  try {
    if (request.method === 'GET') {
      const status = await unit.inspect()
      if (!status) return respond({ error: 'unknown run' }, 404)
      if (!action) return respond(status)
      const result = await unit.result(action === 'artifact')
      return result ? respond(result) : respond({ error: 'no checked result' }, 409)
    }
    let body: unknown
    try {
      const text = request.body ? new TextDecoder().decode(await bounded(request.body, 32768)) : ''
      body = text ? JSON.parse(text) : {}
    } catch {
      return respond({ error: 'expected valid JSON within 32 KiB' }, 400)
    }
    if (action) {
      if (action !== 'answer' && JSON.stringify(body) !== '{}') return respond({ error: 'expected no options' }, 400)
      return await unit.control(action, body) ? respond({ run, action }, 202) : respond({ error: 'no matching open run or question' }, 409)
    }
    try {
      parseProviderLimits(env.SOPHON_PROVIDER_RPM)
    } catch {
      return respond({ error: 'invalid provider rate limits' }, 503)
    }
    const image = env.SWARM_IMAGE
    if (!image?.trim() || (!env.GITHUB_TOKEN && !(env.GITHUB_APP_ID && env.GITHUB_APP_PRIVATE_KEY)))
      return respond({ error: 'set SWARM_IMAGE and configure GitHub access' }, 503)
    let options
    try {
      options = limits(body, defaultSwarmModels.root.model)
    } catch {
      return respond({ error: 'expected only model, calls and jobs, with integer limits between 1 and 10000' }, 400)
    }
    if (!models(env).includes(options.model)) return respond({ error: 'model is not allowed or lacks a key' }, 400)
    const result = await unit.enqueue({ owner, repo, issue, id, image, ...options })
    return result === 'conflict' ? respond({ error: 'run ID already used with different settings' }, 409) : respond({ run, started: result === 'started' }, 202)
  } catch {
    return respond({ error: 'could not load or verify the requested swarm state' }, 503)
  }
}
