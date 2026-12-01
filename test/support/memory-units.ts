/**
 * A simple host in memory for any UnitLogic (src/core/unit-host.ts) on Node, for the tests of S2.8 in
 * docs/specs/swarm-workflow.md. It acts as the Durable Object host: each object has one alarm at the earliest of its
 * `wakeAt` time and the next try of its pending messages. It keeps only the IDs and the times of the objects with work,
 * and makes the logic from the host for each use.
 */
import { systemClock, type Clock } from '../../src/core/clock.ts'
import type { Ledger } from '../../src/core/ledger.ts'
import type { Json, Transport } from '../../src/core/message-types.ts'
import { deliverPending, messageLog, parseEnvelope } from '../../src/core/messages.ts'
import type { UnitFactory } from '../../src/core/unit-host.ts'

export type MemoryUnits = {
  /** Accepts one envelope and runs its `receive`. The wake and the deliveries after it run in `settle`. */
  deliver: Transport
  /**
   * Runs the deliveries, the wakes and the wake-ups until no object has a pending message, a wake to run or a wake-up
   * time. Rejects after `timeoutMs` (default 60 s) with the count of what is left.
   */
  settle(options?: { timeoutMs?: number }): Promise<void>
  /**
   * The wake-ups so far, as the alarms of a Durable Object: each time that the host acts for an object at a `wakeAt`
   * time or at a retry of its messages or of a wake that threw. The wake right after a receive is not a wake-up.
   */
  wakeUps(): number
}

/**
 * A view of a ledger that keeps its puts until `store`, as in src/node/unit-objects.ts. Thus a receive that throws
 * stores nothing, and its message stays new for the next delivery.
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

export function memoryUnits<Services>(options: {
  factory: UnitFactory<Services>
  services: Services
  /** The ledger of a unit object. Called only for an object that gets or sends a message. */
  ledger(id: string): Ledger
  /** Gets deliver and gives the transport for the deliveries between objects, for example one that counts them or loses answers. */
  transport?: (deliver: Transport) => Transport
  clock?: Clock
  /** The wait before the host sends the pending messages again, or calls a wake that threw again. */
  retryMs?: number
}): MemoryUnits {
  const { factory, services } = options
  const clock = options.clock ?? systemClock
  const retryMs = options.retryMs ?? 1_000
  // The objects that got a new message: their wake and their deliveries run in the next round, with no wake-up.
  const received = new Set<string>()
  // The `wakeAt` time of each object.
  const wakeTimes = new Map<string, number>()
  // The time of the next try of the pending messages of each object.
  const retryTimes = new Map<string, number>()
  let wakeUps = 0

  // Infinity and NaN ask for no wake-up.
  const setWake = (id: string, at: number) => void (at < Infinity ? wakeTimes.set(id, at) : wakeTimes.delete(id))

  const deliver: Transport = async (value) => {
    const envelope = parseEnvelope(value)
    const id = envelope.to
    const step = oneStep(options.ledger(id))
    const log = messageLog(step.ledger, id)
    if (!log.accept(envelope)) return true
    // A receive that throws asks for no wake-up, so keep its time until the store.
    let at: number | undefined
    const logic = factory({ id, ledger: step.ledger, send: (to, body) => void log.send(to, body), wakeAt: (time) => void (at = time), clock, services })
    logic.receive(envelope)
    step.store()
    if (at !== undefined) setWake(id, at)
    received.add(id)
    return true
  }
  const between = options.transport ? options.transport(deliver) : deliver

  const flush = async (id: string) => {
    const left = await deliverPending(messageLog(options.ledger(id), id), between)
    if (left > 0) retryTimes.set(id, clock.now() + retryMs)
    else retryTimes.delete(id)
  }

  // Gives true when the wake sent a message.
  const wake = async (id: string): Promise<boolean> => {
    const ledger = options.ledger(id)
    const log = messageLog(ledger, id)
    let sent = false
    const send = (to: string, body: Json) => {
      log.send(to, body)
      sent = true
    }
    try {
      await factory({ id, ledger, send, wakeAt: (at) => setWake(id, at), clock, services }).wake()
    } catch {
      // As after a reset of a Durable Object, a later wake-up calls the wake again.
      setWake(id, Math.min(wakeTimes.get(id) ?? Infinity, clock.now() + retryMs))
    }
    return sent
  }

  // A round has one action for each object, so each object runs one wake at a time.
  const act = async (id: string, now: number, wakeUp: boolean) => {
    if (wakeUp) wakeUps++
    const retry = retryTimes.get(id)
    if (!wakeUp || (retry !== undefined && retry <= now)) await flush(id)
    // A delivery during the flush can replace the time, so read it after the flush.
    const at = wakeTimes.get(id)
    const due = at !== undefined && at <= now
    if (due) wakeTimes.delete(id)
    if ((!wakeUp || due) && (await wake(id))) await flush(id)
  }

  const left = () => {
    const pending = [...retryTimes.keys()].reduce((sum, id) => sum + messageLog(options.ledger(id), id).pending().length, 0)
    return `${received.size} wakes to run, ${wakeTimes.size} wake-up times and ${pending} pending messages`
  }

  return {
    deliver,
    async settle({ timeoutMs = 60_000 } = {}) {
      const end = clock.now() + timeoutMs
      while (received.size + wakeTimes.size + retryTimes.size > 0) {
        const now = clock.now()
        if (now >= end) throw new Error(`${left()} are left after ${timeoutMs} ms`)
        const actions = new Map<string, boolean>()
        for (const [id, at] of [...wakeTimes, ...retryTimes]) if (at <= now) actions.set(id, true)
        for (const id of received) actions.set(id, false)
        received.clear()
        if (actions.size === 0) {
          const next = Math.min(...wakeTimes.values(), ...retryTimes.values(), end)
          await clock.sleep(next - now)
          continue
        }
        await Promise.all([...actions].map(([id, wakeUp]) => act(id, now, wakeUp)))
      }
    },
    wakeUps: () => wakeUps,
  }
}
