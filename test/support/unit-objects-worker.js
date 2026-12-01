// A Worker entry for test/unit-objects-cloudflare.test.ts only, with its own config (unit-objects.wrangler.jsonc). Its
// unit objects run the scripted tree of unit-tree.ts. It is JavaScript, because the Node typecheck of test/ has no
// Worker types.
import { UnitObject } from '../../src/cloudflare/unit-objects.ts'
import { startTree, treeKey, treeReceive } from './unit-tree.ts'

// The deliveries whose first answer the fault lost, in this isolate.
const lost = new Set()

/** A unit object of the scripted tree. It counts the deliveries that it gets, and with LOSE_FIRST_ANSWER=true, it loses the first answer of each delivery that it sends. */
export class TreeUnitObjects extends UnitObject {
  retryMs = 200

  receive(unit, envelope) {
    treeReceive(unit, envelope)
  }

  async deliver(envelope) {
    await this.ctx.storage.put('test:requests', ((await this.ctx.storage.get('test:requests')) ?? 0) + 1)
    return super.deliver(envelope)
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

  /** The deliveries that this object got, the rows of its log, its pending messages, and its state in the tree. */
  async view() {
    const { rows, pending } = this.stats()
    return { requests: (await this.ctx.storage.get('test:requests')) ?? 0, rows, pending, tree: this.read(treeKey) ?? null }
  }
}

export default {
  /** POST /start with { root, size } starts a tree. POST /views with { ids } gives the view of each unit object. An error gives HTTP 500 with its message. */
  async fetch(request, env) {
    const method = new URL(request.url).pathname.slice(1)
    const body = await request.json()
    const object = (id) => env.UNIT_OBJECTS.get(env.UNIT_OBJECTS.idFromName(id))
    try {
      if (method === 'start') return Response.json({ accepted: await object(body.root).deliver(startTree(body.root, body.size)) })
      if (method === 'views') return Response.json(await Promise.all(body.ids.map((id) => object(id).view())))
      return new Response(`no route ${method}`, { status: 404 })
    } catch (error) {
      return new Response(error instanceof Error ? error.stack ?? error.message : String(error), { status: 500 })
    }
  },
}
