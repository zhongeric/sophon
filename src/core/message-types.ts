/**
 * The types of the messages between unit objects (section 6 of docs/specs/swarm-workflow.md). messages.ts gives the
 * log over a Ledger. Each platform gives the transport: an RPC to a Durable Object, or a call in the process on Node.
 */
import type { Ledger } from './ledger.ts'

/** A value that survives JSON.stringify and JSON.parse with no change. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

/**
 * One message from the unit object `from` to the unit object `to`. `seq` is 1 for the first message of the sender to
 * that receiver, then 2, 3 and so on. The pair of `from` and `seq` identifies the message at its receiver.
 */
export type Envelope = { from: string; to: string; seq: number; body: Json }

/**
 * The messages of one unit object, in its ledger. Each operation is synchronous, so that a platform can store it in one
 * step with the effect of the message.
 */
export type MessageLog = {
  /** The ID of the unit object of this log. */
  readonly self: string
  /** Adds a message for `to` to the outbox, with the next sequence number of that receiver. */
  send(to: string, body: Json): Envelope
  /** The messages of the outbox that their receivers did not accept, in the order of `send`. */
  pending(): Envelope[]
  /** Records that the receiver accepted the message. A message that is not pending has no change. */
  delivered(envelope: Envelope): void
  /**
   * Records the pair of sender and sequence of a message to this object one time. True when the message is new, false
   * when the log has it. Throws for a message to another object.
   */
  accept(envelope: Envelope): boolean
}

/**
 * One try to deliver a message to its receiver. True when the receiver accepted it, also when it had it. False or a
 * throw: the sender keeps the message and sends it again later.
 */
export type Transport = (envelope: Envelope) => Promise<boolean>

/** What the effect of a message gets: the ID of the receiving object, its ledger, and `send` of its log. */
export type UnitContext = { id: string; ledger: Ledger; send(to: string, body: Json): void }

/**
 * The effect of a new message on its receiver. It is synchronous, and it runs at most one time for each message. Thus
 * the log stores the acceptance, the effect and its new messages in the same step.
 */
export type Receive = (unit: UnitContext, envelope: Envelope) => void
