/**
 * The message log of one unit object over its Ledger (section 6 of docs/specs/swarm-workflow.md). Each message has its
 * own keys, so that each operation does a small constant number of puts. The pending messages are a linked list in the
 * order of `send`.
 */
import type { Ledger } from './ledger.ts'
import type { Envelope, Json, MessageLog, Transport } from './message-types.ts'

/** The first and the last pending message, as keys of their nodes. */
type Outbox = { head: string | null; tail: string | null }
type OutNode = { envelope: Envelope; prev: string | null; next: string | null }

const outboxKey = 'messages:outbox'
const seqKey = (to: string) => `messages:seq:${JSON.stringify(to)}`
const outKey = (to: string, seq: number) => `messages:out:${JSON.stringify([to, seq])}`
const inKey = (from: string, seq: number) => `messages:in:${JSON.stringify([from, seq])}`

/** The log of the unit object `self`. A new log on the same ledger continues the same state. */
export function messageLog(ledger: Ledger, self: string): MessageLog {
  const outbox = (): Outbox => ledger.get<Outbox>(outboxKey) ?? { head: null, tail: null }
  const node = (key: string): OutNode | undefined => ledger.get<OutNode | null>(key) ?? undefined
  const link = (key: string | null, change: Partial<OutNode>) => {
    if (key === null) return
    const current = node(key)
    if (current) ledger.put(key, { ...current, ...change })
  }
  return {
    self,
    send(to, body) {
      const seq = (ledger.get<number>(seqKey(to)) ?? 0) + 1
      const envelope: Envelope = { from: self, to, seq, body }
      const key = outKey(to, seq)
      const box = outbox()
      ledger.put(seqKey(to), seq)
      ledger.put(key, { envelope, prev: box.tail, next: null } satisfies OutNode)
      link(box.tail, { next: key })
      ledger.put(outboxKey, { head: box.head ?? key, tail: key } satisfies Outbox)
      return envelope
    },
    pending() {
      const list: Envelope[] = []
      for (let key = outbox().head; key !== null; ) {
        const current = node(key)
        if (!current) break
        list.push(current.envelope)
        key = current.next
      }
      return list
    },
    delivered(envelope) {
      if (envelope.from !== self) return
      const key = outKey(envelope.to, envelope.seq)
      const current = node(key)
      if (!current) return
      ledger.put(key, null)
      link(current.prev, { next: current.next })
      link(current.next, { prev: current.prev })
      const box = outbox()
      if (box.head === key || box.tail === key) {
        ledger.put(outboxKey, {
          head: box.head === key ? current.next : box.head,
          tail: box.tail === key ? current.prev : box.tail,
        } satisfies Outbox)
      }
    },
    accept(envelope) {
      if (envelope.to !== self) throw new Error(`the message is for ${envelope.to}, not for ${self}`)
      const key = inKey(envelope.from, envelope.seq)
      if (ledger.get<boolean>(key) === true) return false
      ledger.put(key, true)
      return true
    },
  }
}

/**
 * Tries each message that is pending at the start one time, in the order of `send`. `delivered` reads the current log,
 * so a `send` or a `delivered` during a wait stays correct. Gives the count of pending messages at the end.
 */
export async function deliverPending(log: MessageLog, transport: Transport): Promise<number> {
  for (const envelope of log.pending()) {
    let accepted = false
    try {
      accepted = await transport(envelope)
    } catch {
      // The receiver did not answer. The message stays pending for the next try.
    }
    if (accepted === true) log.delivered(envelope)
  }
  return log.pending().length
}

function isJson(value: unknown): value is Json {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(isJson)
  if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false
  return Object.values(value).every(isJson)
}

/** Validates an envelope from outside the object, for example from an RPC. Throws when it is not valid. */
export function parseEnvelope(value: unknown): Envelope {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('an envelope must be an object')
  const { from, to, seq, body } = value as Record<string, unknown>
  if (typeof from !== 'string' || from === '') throw new Error('the sender of an envelope must be a non-empty string')
  if (typeof to !== 'string' || to === '') throw new Error('the receiver of an envelope must be a non-empty string')
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) throw new Error('the sequence of an envelope must be an integer of 1 or more')
  if (!('body' in value) || !isJson(body)) throw new Error('the body of an envelope must be a JSON value')
  return { from, to, seq, body }
}
