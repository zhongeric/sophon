/**
 * The unit objects of one run, as a platform hosts them (S2.5 and S2.8 of docs/specs/swarm-workflow.md). The swarm
 * engine gives the logic of each object (unit-host.ts). The platform gives the ledger of each object, the transport of
 * its messages and its wake-ups. swarm() gets a HostObjects from its platform.
 */
import type { Clock } from './clock.ts'
import type { Ledger } from './ledger.ts'
import type { Transport } from './message-types.ts'
import type { UnitFactory } from './unit-host.ts'

/** The prefix of the keys of the object `id` in a store that holds the ledgers of many objects, for example on Node. */
export const objectPrefix = (id: string) => `object:${id}:`

/** The ledger of the object `id` as a view of `store`: each key gets the prefix of the object. */
export function objectLedger(store: Ledger, id: string): Ledger {
  const prefix = objectPrefix(id)
  return {
    get: <T>(key: string) => store.get<T>(prefix + key),
    put: (key, value) => store.put(prefix + key, value),
  }
}

/** The objects of one run. */
export type UnitObjects = {
  /**
   * Calls `wake` of `runObject` first. Then it delivers each message and calls each wake that is due, until no message
   * is pending, no wake runs, and no object asks for a wake-up at a finite time. Then it resolves.
   *
   * It rejects with the first error of a `receive` or a `wake`, after the wakes that run end. After it resolves or
   * rejects, the host calls no `wake` and delivers no message.
   *
   * A new host on the same ledgers continues from the state that the last host left: its `run` delivers the messages
   * that are pending, and calls each wake that the last host did not complete or did not call.
   */
  run(): Promise<void>
  /** The ledger of the object `id`, for example for the report at the end of the run. */
  ledger(id: string): Ledger
}

/**
 * What the host gives to each object: `services` and `clock` in its UnitHost. At most `parallel` wakes of objects
 * other than `runObject` run at the same time.
 *
 * The rules of the host, in addition to unit-host.ts:
 * - It calls `wake` of an object after each new message to it, and when the time of its `wakeAt` comes. A message
 *   that comes while the wake of its receiver runs gets one more wake after that wake ends.
 * - Just before it calls `wake`, it clears the wake-up time of the object. A logic that wants a later wake-up calls
 *   `wakeAt` again.
 * - It sends the messages of a `receive` after the step of that `receive`. It sends the messages of a `wake` at the
 *   latest when that wake ends. It can send them before the wake ends.
 */
export type HostObjects = <Services>(options: { factory: UnitFactory<Services>; services: Services; clock: Clock; parallel: number }) => UnitObjects

/** The options of the host of the objects of a run in one process (src/node/unit-objects.ts). */
export type LocalHostOptions = {
  /**
   * The store of the run. The host keeps its own state here, under keys that start with `host:`, so that a new host
   * continues. Each step of an object does a small constant number of puts, and no key grows with the count of objects.
   */
  ledger: Ledger
  /** The ledger of the object `id`. Default: objectLedger(ledger, id). The host writes the keys of an object only here. */
  objectLedger?(id: string): Ledger
  /** Gets the delivery of one message, and gives the transport between objects, for example one that counts messages. */
  transport?(deliver: Transport): Transport
}
