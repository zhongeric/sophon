/**
 * The unit objects of one process (S2.5, section 6 of docs/specs/swarm-workflow.md): the transport that a Durable
 * Object gives on Cloudflare, as a call in this process. It holds no idle unit in memory. It keeps only the IDs of the
 * objects with pending messages, and opens the log of an object from its ledger for each use.
 */
import type { Ledger } from '../core/ledger.ts'
import type { Receive, Transport, UnitContext } from '../core/message-types.ts'
import { deliverPending, messageLog, parseEnvelope } from '../core/messages.ts'

export type LocalUnitObjects = {
  /** Delivers one envelope to its receiver, with its effect when it is new. It does not deliver the outbox of the receiver. */
  deliver: Transport
  /** Delivers the pending messages in rounds, until no object has any. It rejects when messages stay pending after `rounds` rounds (default 100). */
  settle(options?: { rounds?: number }): Promise<void>
}

/**
 * A view of a ledger that keeps its puts until `store`. Thus the acceptance of a message, its effect and its new
 * messages go to the ledger together, and a message whose effect throws stays new for the next delivery.
 */
function oneStep(ledger: Ledger): { ledger: Ledger; store(): void } {
  const puts = new Map<string, unknown>()
  return {
    ledger: {
      get: <T>(key: string) => (puts.has(key) ? (structuredClone(puts.get(key)) as T) : ledger.get<T>(key)),
      put: (key, value) => void puts.set(key, structuredClone(value)),
    },
    store: () => puts.forEach((value, key) => ledger.put(key, value)),
  }
}

/**
 * `ledger` gives the ledger of a unit object, and is called only for an object that gets or sends a message. `receive`
 * is the effect of a new message. `transport` gets `deliver` and gives the transport for the deliveries between
 * objects, for example one that counts them.
 */
export function localUnitObjects(options: {
  ledger(id: string): Ledger
  receive: Receive
  transport?: (deliver: Transport) => Transport
}): LocalUnitObjects {
  // The objects that can have pending messages.
  const waiting = new Set<string>()

  const deliver: Transport = async (value) => {
    const envelope = parseEnvelope(value)
    const id = envelope.to
    const step = oneStep(options.ledger(id))
    const log = messageLog(step.ledger, id)
    if (!log.accept(envelope)) return true
    let sent = false
    const unit: UnitContext = {
      id,
      ledger: step.ledger,
      send(to, body) {
        log.send(to, body)
        sent = true
      },
    }
    options.receive(unit, envelope)
    step.store()
    if (sent) waiting.add(id)
    return true
  }
  const between = options.transport ? options.transport(deliver) : deliver

  return {
    deliver,
    async settle({ rounds = 100 } = {}) {
      const open = (id: string) => messageLog(options.ledger(id), id)
      for (let round = 0; waiting.size > 0; round++) {
        if (round >= rounds) {
          const count = [...waiting].reduce((sum, id) => sum + open(id).pending().length, 0)
          throw new Error(`${count} messages are pending after ${rounds} rounds`)
        }
        for (const id of [...waiting]) {
          const log = open(id)
          await deliverPending(log, between)
          // A delivery during the wait can add a message. Thus read the log again in the same step as the removal.
          if (log.pending().length === 0) waiting.delete(id)
        }
      }
    },
  }
}
