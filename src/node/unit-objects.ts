/**
 * The unit objects of one process (S2.5, section 6 of docs/specs/swarm-workflow.md): the transport that a Durable
 * Object gives on Cloudflare, as a call in this process. It holds no idle unit in memory. It keeps only the IDs of the
 * objects with pending messages, and opens the log of an object from its ledger for each use. localHost also gives the
 * wakes and the wake-ups of each object.
 */
import type { Ledger } from '../core/ledger.ts'
import type { Receive, Transport, UnitContext } from '../core/message-types.ts'
import { deliverPending, messageLog, parseEnvelope } from '../core/messages.ts'
import { runObject } from '../core/unit-host.ts'
import { objectLedger, type HostObjects, type LocalHostOptions } from '../core/unit-objects.ts'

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

/** The wake state of one object, in the ledger of the object: a wake that is due or not complete, and the wake-up time. */
type WakeState = { due: boolean; at: number | null }
const wakeKey = 'host:wake'

function saveWake(ledger: Ledger, change: Partial<WakeState>): void {
  const current = ledger.get<WakeState>(wakeKey) ?? { due: false, at: null }
  const next = { ...current, ...change }
  if (next.due !== current.due || next.at !== current.at) ledger.put(wakeKey, next)
}

/** The first and the last object of the set of the objects with work. */
type Ends = { head: string | null; tail: string | null }
type Link = { prev: string | null; next: string | null }
const dueKey = 'host:due'
const linkKey = (id: string) => `host:due:${id}`

/**
 * The objects with work, in the store of the run: a linked list with one key for each object. Thus a new host finds
 * them, and each change does a small constant number of puts. The caller adds only an object that the set does not hold.
 */
function dueSet(ledger: Ledger): { ids(): string[]; add(id: string): void; remove(id: string): void } {
  const ends = (): Ends => ledger.get<Ends>(dueKey) ?? { head: null, tail: null }
  const node = (id: string): Link | undefined => ledger.get<Link | null>(linkKey(id)) ?? undefined
  const link = (id: string | null, change: Partial<Link>) => {
    if (id === null) return
    const current = node(id)
    if (current) ledger.put(linkKey(id), { ...current, ...change })
  }
  return {
    ids() {
      const list: string[] = []
      for (let id = ends().head; id !== null; ) {
        const current = node(id)
        if (!current) break
        list.push(id)
        id = current.next
      }
      return list
    },
    add(id) {
      const { head, tail } = ends()
      ledger.put(linkKey(id), { prev: tail, next: null } satisfies Link)
      link(tail, { next: id })
      ledger.put(dueKey, { head: head ?? id, tail: id } satisfies Ends)
    },
    remove(id) {
      const current = node(id)
      if (!current) return
      ledger.put(linkKey(id), null)
      link(current.prev, { next: current.next })
      link(current.next, { prev: current.prev })
      const { head, tail } = ends()
      if (head === id || tail === id) {
        ledger.put(dueKey, { head: head === id ? current.next : head, tail: tail === id ? current.prev : tail } satisfies Ends)
      }
    },
  }
}

/** What the host holds in memory for one object with work. An object with no work has no entry. */
type Entry = {
  /** A wake is necessary: a new message came, or the wake-up time came. */
  wake: boolean
  running: boolean
  /** The wake-up time, or Infinity. */
  at: number
  /** The outbox can hold messages. */
  unsent: boolean
  /** The delivery of the outbox, while it runs. */
  flush?: Promise<void>
}

/** The tries to deliver the outbox of an object with no accepted message. Then the run fails. */
const deliveryTries = 100
/** The longest wait of a Node timer. With a longer wait, the timer stops after 1 ms. */
const maxSleepMs = 2 ** 31 - 1

/**
 * The host of the unit objects of a run in one process (the rules: src/core/unit-objects.ts). Each object keeps its
 * message log and its WakeState in its own ledger. The store of the run holds only the set of the objects with work.
 * The memory holds one Entry for each object of that set, and the logic of an object only while its step runs.
 */
export function localHost(options: LocalHostOptions): HostObjects {
  return ({ factory, services, clock, parallel }) => {
    if (!Number.isInteger(parallel) || parallel < 1) throw new Error(`parallel must be an integer of 1 or more, not ${parallel}`)
    const ledgerOf = (id: string): Ledger => options.objectLedger?.(id) ?? objectLedger(options.ledger, id)
    const due = dueSet(options.ledger)
    const schedule = new Map<string, Entry>()
    // The objects other than runObject that are next for a wake, in the order in which the wake became necessary.
    const ready = new Set<string>()
    let state: 'new' | 'open' | 'closed' = 'new'
    let failure: { error: unknown } | undefined
    // The wakes and the deliveries that run, and the wakes of objects other than runObject.
    let busy = 0
    let active = 0
    const stopped = () => state !== 'open' || failure !== undefined

    // run() waits on `changed`. Each change of the schedule resolves it, and a new one takes its place.
    let resolveChanged = () => {}
    let changed = new Promise<void>((resolve) => (resolveChanged = resolve))
    const kick = () => {
      const resolve = resolveChanged
      changed = new Promise<void>((next) => (resolveChanged = next))
      resolve()
    }
    const fail = (error: unknown) => {
      failure ??= { error }
      kick()
    }

    const entryOf = (id: string): Entry => {
      let entry = schedule.get(id)
      if (!entry) {
        schedule.set(id, (entry = { wake: false, running: false, at: Infinity, unsent: false }))
        due.add(id)
      }
      return entry
    }
    const need = (id: string, entry: Entry) => {
      entry.wake = true
      if (!entry.running && id !== runObject) ready.add(id)
      kick()
    }
    /** Removes an object with no work from the schedule and from the set. */
    const rest = (id: string, entry: Entry) => {
      if (entry.wake || entry.running || entry.at < Infinity || entry.unsent || entry.flush) return
      schedule.delete(id)
      due.remove(id)
    }

    // The end time of the sleep that ends first. One sleep is for all objects, because the host cannot stop a sleep.
    let timer = Infinity
    const sleepUntil = (at: number) => {
      if (at >= timer) return
      timer = at
      void clock.sleep(Math.min(Math.max(at - clock.now(), 0), maxSleepMs)).then(() => {
        if (timer === at) timer = Infinity
        if (stopped()) return
        const now = clock.now()
        let next = Infinity
        for (const [id, entry] of schedule) {
          if (entry.at > now) next = Math.min(next, entry.at)
          else {
            entry.at = Infinity
            need(id, entry)
          }
        }
        sleepUntil(next)
      })
    }

    const deliver: Transport = async (value) => {
      if (stopped()) return false
      const envelope = parseEnvelope(value)
      const id = envelope.to
      const step = oneStep(ledgerOf(id))
      const log = messageLog(step.ledger, id)
      if (!log.accept(envelope)) return true
      let sent = false
      try {
        factory({
          id,
          ledger: step.ledger,
          clock,
          services,
          send(to, body) {
            log.send(to, body)
            sent = true
          },
          // The wake that comes after this message clears the wake-up time, so a time from here has no effect.
          wakeAt() {},
        }).receive(envelope)
      } catch (error) {
        fail(error)
        throw error
      }
      // The object goes into the set before its step goes to its ledger. Thus a new host finds each object with work.
      const entry = entryOf(id)
      saveWake(step.ledger, { due: true })
      step.store()
      if (sent) send(id, entry)
      need(id, entry)
      return true
    }
    const between = options.transport ? options.transport(deliver) : deliver

    async function sendPending(id: string, entry: Entry): Promise<void> {
      try {
        const log = messageLog(ledgerOf(id), id)
        for (let tries = 0; entry.unsent && !stopped(); ) {
          entry.unsent = false
          let accepted = 0
          const left = await deliverPending(log, async (envelope) => {
            const answer = await between(envelope)
            if (answer === true) accepted++
            return answer
          })
          if (left === 0) continue
          entry.unsent = true
          tries = accepted > 0 ? 0 : tries + 1
          if (tries >= deliveryTries && !stopped()) throw new Error(`${left} messages of ${id} are pending after ${deliveryTries} tries`)
        }
      } catch (error) {
        fail(error)
        entry.unsent = true
      }
      // In the same step as the last read of `unsent`, so that a subsequent send starts a new delivery.
      entry.flush = undefined
      busy--
      rest(id, entry)
      kick()
    }
    /** Starts the delivery of the outbox in a subsequent step, so that the effect of a message does not run in the step of its sender. */
    const send = (id: string, entry: Entry) => {
      entry.unsent = true
      if (entry.flush) return
      busy++
      entry.flush = Promise.resolve().then(() => sendPending(id, entry))
    }

    async function wake(id: string, entry: Entry): Promise<void> {
      entry.wake = false
      entry.running = true
      busy++
      if (id !== runObject) active++
      try {
        const ledger = ledgerOf(id)
        const log = messageLog(ledger, id)
        // The wake stays due in the ledger until it is complete, so that a new host calls it again.
        entry.at = Infinity
        saveWake(ledger, { due: true, at: null })
        await factory({
          id,
          ledger,
          clock,
          services,
          send(to, body) {
            log.send(to, body)
            send(id, entry)
          },
          wakeAt(at) {
            entry.at = Number.isFinite(at) ? at : Infinity
            saveWake(ledger, { at: Number.isFinite(at) ? at : null })
            sleepUntil(entry.at)
          },
        }).wake()
        // The messages of the wake go out before the wake is complete.
        await entry.flush
        saveWake(ledger, { due: entry.wake })
      } catch (error) {
        fail(error)
        // The wake is not complete, so the object stays in the set for a new host.
        entry.wake = true
      }
      entry.running = false
      busy--
      if (id !== runObject) active--
      if (entry.wake) need(id, entry)
      else rest(id, entry)
      kick()
    }

    return {
      async run() {
        if (state !== 'new') throw new Error('the host of the unit objects runs only one time')
        state = 'open'
        // The work that the last host did not complete.
        for (const id of due.ids()) {
          const ledger = ledgerOf(id)
          const saved = ledger.get<WakeState>(wakeKey)
          const entry: Entry = { wake: false, running: false, at: saved?.at ?? Infinity, unsent: false }
          schedule.set(id, entry)
          if (saved?.due) need(id, entry)
          if (messageLog(ledger, id).pending().length > 0) send(id, entry)
          sleepUntil(entry.at)
          rest(id, entry)
        }
        const first = entryOf(runObject)
        saveWake(ledgerOf(runObject), { due: true })
        need(runObject, first)
        for (;;) {
          const next = changed
          if (!failure) {
            const run = schedule.get(runObject)
            if (run?.wake && !run.running) void wake(runObject, run)
            for (const id of ready) {
              if (active >= parallel) break
              ready.delete(id)
              const entry = schedule.get(id)
              if (entry) void wake(id, entry)
            }
          }
          if (busy === 0 && (failure || schedule.size === 0)) break
          await next
        }
        state = 'closed'
        if (failure) throw failure.error
      },
      ledger: ledgerOf,
    }
  }
}
