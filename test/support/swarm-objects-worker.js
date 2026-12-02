// A Worker entry for test/swarm-cloudflare.test.ts only, with its own config (swarm-objects.wrangler.jsonc). Its unit
// objects run the swarm engine with the scripted turns of swarm-script.ts. It is JavaScript, because the Node typecheck
// of test/ has no Worker types.
import { MemoryFileSystem } from 'nanocode-ts/bash'
import { r2DataStore } from '../../src/cloudflare/r2.ts'
import { objectName, SwarmObject } from '../../src/cloudflare/swarm-objects.ts'
import { defaultAllowedModels } from '../../src/core/workflows/code-review-loop.ts'
import { putInput } from '../../src/core/workflows/swarm/services.ts'
import { keys, runKeys } from '../../src/core/workflows/swarm/types.ts'
import { defaultSwarmModels } from '../../src/core/workflows/swarm.ts'
import { passingPool, scriptedTurns, treeScript } from './swarm-script.ts'

// The deliveries whose first answer the fault lost, in this isolate.
const lost = new Set()

const count = async (storage, key) => storage.put(key, ((await storage.get(key)) ?? 0) + 1)

const range = (count) => Array.from({ length: count }, (_, index) => index + 1)

// The R2 key of the size of a run: the objects of the run read it for the script and the base tree.
const sizeKey = (run) => `test-size/${run}`

const unused = (name) => () => {
  throw new Error(`a scripted run uses no ${name}`)
}

/**
 * A unit object of the swarm engine with the deps of treeScript. It counts the deliveries and the alarms that it gets,
 * and with LOSE_FIRST_ANSWER=true, it loses the first answer of each delivery that it sends.
 */
export class SwarmUnitObjects extends SwarmObject {
  retryMs = 200

  async platform(run) {
    const size = await this.env.BLOBS.get(sizeKey(run))
    if (!size) throw new Error(`the bucket has no size of the run ${run}`)
    const { plans, builds } = await size.json()
    const files = { '/README.md': '# Scale\n' }
    for (const index of range(plans)) files[`/src/p${index}/index.ts`] = 'export {}\n'
    return {
      module: undefined,
      store: { sql: undefined, scope: unused('agent store'), record: unused('agent store') },
      guides: { read: () => '', mounts: {} },
      credentials: {},
      dispatch: unused('model request'),
      channel: { post: unused('channel'), answers: unused('channel'), where: unused('channel') },
      base: MemoryFileSystem.create({ files }),
      blobs: r2DataStore(this.env.BLOBS),
      jobs: passingPool,
      wakeMs: 0,
      turn: scriptedTurns(treeScript(plans, builds)),
      log: (line) => console.log(`[${run}] ${line}`),
    }
  }

  async deliver(envelope) {
    await count(this.ctx.storage, 'test:requests')
    return super.deliver(envelope)
  }

  async alarm() {
    await count(this.ctx.storage, 'test:alarms')
    return super.alarm()
  }

  async send(envelope) {
    const accepted = await super.send(envelope)
    const key = `${envelope.from}>${envelope.to}#${envelope.seq}`
    if (this.env.LOSE_FIRST_ANSWER === 'true' && !lost.has(key)) {
      lost.add(key)
      throw new Error(`the fault lost the answer to ${key}`)
    }
    return accepted
  }

  /** The SwarmView of test/swarm-cloudflare.test.ts. */
  async view() {
    const { rows, pending } = this.stats()
    const storage = this.ctx.storage
    const union = this.read(keys.union)
    return {
      requests: (await storage.get('test:requests')) ?? 0,
      rows,
      pending,
      alarms: (await storage.get('test:alarms')) ?? 0,
      state: this.read(keys.record)?.state ?? null,
      end: this.read(runKeys.end)?.status ?? null,
      union: union ? Object.keys(union).sort() : null,
    }
  }
}

export default {
  /**
   * POST /start with { run, plans, builds } starts the run `run` of treeScript(plans, builds). POST /views with { run, ids }
   * gives the view of each object of the run. An error gives HTTP 500 with its message.
   */
  async fetch(request, env) {
    const method = new URL(request.url).pathname.slice(1)
    const body = await request.json()
    const object = (id) => env.UNIT_OBJECTS.get(env.UNIT_OBJECTS.idFromName(objectName(body.run, id)))
    try {
      if (method === 'start') {
        const { run, plans, builds } = body
        await env.BLOBS.put(sizeKey(run), JSON.stringify({ plans, builds }))
        const input = {
          allowedModels: defaultAllowedModels,
          ask: 'Write one file for each build unit.',
          base: 'scripted-base',
          baseRef: 'main',
          config: { stack: 'TypeScript', checks: { smoke: 'true' } },
          models: defaultSwarmModels,
          runId: run,
          source: 'a scripted tree',
        }
        const blob = await putInput(r2DataStore(env.BLOBS), input)
        return Response.json({ accepted: await object('run').start(run, blob) })
      }
      if (method === 'views') return Response.json(await Promise.all(body.ids.map((id) => object(id).view())))
      return new Response(`no route ${method}`, { status: 404 })
    } catch (error) {
      return new Response(error instanceof Error ? error.stack ?? error.message : String(error), { status: 500 })
    }
  },
}
