/**
 * The contract between the logic of one unit object and its platform (S2.5 and S2.8 of docs/specs/swarm-workflow.md).
 * The swarm engine gives the logic, the same on each platform. Node runs the objects of a run in one process.
 * Cloudflare runs each object in a Durable Object of its own.
 */
import type { Clock } from './clock.ts'
import type { Envelope, UnitContext } from './message-types.ts'

/**
 * What a platform gives one unit object: its ID, its own ledger and `send` (UnitContext), its wake-ups, a clock, and the
 * services that the objects of a run share, for example the blobs, the job pool and the agent turns.
 */
export type UnitHost<Services> = UnitContext & {
  /**
   * Asks the platform to call `wake` of this object at `at` (ms since the epoch) or later. Each call replaces the time
   * of the call before it. Infinity asks for no wake-up.
   */
  wakeAt(at: number): void
  readonly clock: Clock
  readonly services: Services
}

/**
 * The logic of one unit object. The platform makes it from the host for each use, so the logic keeps its state only
 * in the ledger of the host. The platform delivers each message that the logic sends, one time, after the step that
 * sent it.
 */
export type UnitLogic = {
  /**
   * The effect of a new message. It is synchronous, so that the platform stores it in one step with the acceptance of
   * the message and the messages that it sends. Then the platform calls `wake`.
   */
  receive(envelope: Envelope): void
  /**
   * The work that is due, for example an agent turn or an oracle job. The platform calls it after a new message and at
   * a wake-up, one call at a time for each object. It can take long. A reset of the platform can stop it, and the
   * platform calls it again later, so each step that must happen one time records itself in the ledger first.
   */
  wake(): Promise<void>
}

/** Makes the logic of one unit object from its host. */
export type UnitFactory<Services> = (host: UnitHost<Services>) => UnitLogic

/** The address of the object of the run itself: it starts the root, and the root sends its reports to it. */
export const runObject = 'run'
