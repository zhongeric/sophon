// A Worker entry for the UnitLogic test of test/unit-objects-cloudflare.test.ts only, with its own config
// (unit-logic.wrangler.jsonc). Its unit objects host the scripted logic of unit-logic.ts. It is JavaScript, because the
// Node typecheck of test/ has no Worker types.
import { r2DataStore } from '../../src/cloudflare/r2.ts'
import { UnitLogicObject } from '../../src/cloudflare/unit-objects.ts'
import { logicKey, logicTree, startLogicTree } from './unit-logic.ts'

// The deliveries whose first answer the fault lost, in this isolate.
const lost = new Set()

const count = async (storage, key) => storage.put(key, ((await storage.get(key)) ?? 0) + 1)

/**
 * A unit object of the scripted logic. It counts the deliveries and the alarms that it gets, and with
 * LOSE_FIRST_ANSWER=true, it loses the first answer of each delivery that it sends.
 */
export class LogicUnitObjects extends UnitLogicObject {
  retryMs = 200
  factory = logicTree

  services() {
    return { blobs: r2DataStore(this.env.BLOBS) }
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

  /** The deliveries that this object got, the rows of its log, its pending messages, its alarms, and its state. */
  async view() {
    const { rows, pending } = this.stats()
    const storage = this.ctx.storage
    return { requests: (await storage.get('test:requests')) ?? 0, rows, pending, alarms: (await storage.get('test:alarms')) ?? 0, state: this.read(logicKey) ?? null }
  }
}

export default {
  /**
   * POST /start with a LogicStart starts a tree. POST /views with { ids } gives the view of each unit object. POST /blobs
   * with { ids } tells for each blob ID whether the bucket has it. An error gives HTTP 500 with its message.
   */
  async fetch(request, env) {
    const method = new URL(request.url).pathname.slice(1)
    const body = await request.json()
    const object = (id) => env.UNIT_OBJECTS.get(env.UNIT_OBJECTS.idFromName(id))
    try {
      if (method === 'start') return Response.json({ accepted: await object(body.root).deliver(startLogicTree(body)) })
      if (method === 'views') return Response.json(await Promise.all(body.ids.map((id) => object(id).view())))
      if (method === 'blobs') return Response.json(await Promise.all(body.ids.map(async (id) => (await env.BLOBS.head(id)) !== null)))
      return new Response(`no route ${method}`, { status: 404 })
    } catch (error) {
      return new Response(error instanceof Error ? error.stack ?? error.message : String(error), { status: 500 })
    }
  },
}
