import { DurableObject } from 'cloudflare:workers'
import type { Ledger } from '../core/ledger.ts'
import type { Envelope, Json, MessageLog, UnitContext } from '../core/message-types.ts'
import { deliverPending, messageLog, parseEnvelope } from '../core/messages.ts'
import { createTables, sqlLedger } from './storage.ts'

export type UnitObjectEnv = { UNIT_OBJECTS: DurableObjectNamespace<UnitObject> }

// The run of the ledger in factory_ledger. Each unit object has its own storage, thus one run is sufficient.
const run = 'unit'
// The ledger key of the ID of the object: the receiver of its first envelope.
const idKey = 'unit:id'

/**
 * One unit object (section 6 of docs/specs/swarm-workflow.md): its ledger and its message log in its own SQL storage.
 * `deliver` accepts each message one time. The alarm sends the pending messages again until their receivers accept them.
 */
export class UnitObject extends DurableObject<UnitObjectEnv> {
  /** The wait before the alarm sends the pending messages again. */
  protected retryMs = 1_000
  private stored: Ledger
  // A rollback replaces `stored`. This ledger always uses the current one, also in a log of an alarm that runs.
  private readonly ledger: Ledger = {
    get: <T>(key: string) => this.stored.get<T>(key),
    put: (key, value) => this.stored.put(key, value),
  }

  constructor(ctx: DurableObjectState, env: UnitObjectEnv) {
    super(ctx, env)
    createTables(ctx.storage.sql)
    this.stored = sqlLedger(ctx.storage, run)
  }

  /** The log of this object, or undefined before its first envelope. */
  private log(): MessageLog | undefined {
    const id = this.ledger.get<string>(idKey)
    return id === undefined ? undefined : messageLog(this.ledger, id)
  }

  /** The RPC of a message to this object. True when the object accepted the message, also when it had it. False for a message to another object. */
  async deliver(input: unknown): Promise<boolean> {
    const envelope = parseEnvelope(input)
    const id = this.ledger.get<string>(idKey) ?? envelope.to
    if (envelope.to !== id) return false
    const log = messageLog(this.ledger, id)
    try {
      // The acceptance, the effect and its sends are one transaction: when the effect throws, storage keeps none of them.
      this.ctx.storage.transactionSync(() => {
        if (this.ledger.get(idKey) === undefined) this.ledger.put(idKey, id)
        if (!log.accept(envelope)) return
        this.receive({ id, ledger: this.ledger, send: (to, body) => void log.send(to, body) }, envelope)
      })
    } catch (error) {
      // The rollback removed the puts from SQL, but not from the cache of the ledger.
      this.stored = sqlLedger(this.ctx.storage, run)
      throw error
    }
    if (log.pending().length > 0) await this.ctx.storage.setAlarm(Date.now())
    return true
  }

  override async alarm(): Promise<void> {
    const log = this.log()
    if (!log) return
    const pending = await deliverPending(log, (envelope) => this.send(envelope))
    if (pending > 0) await this.ctx.storage.setAlarm(Date.now() + this.retryMs)
  }

  /** The effect of a new message. It runs in the transaction of the acceptance, thus it is synchronous. The default does nothing. */
  protected receive(_unit: UnitContext, _envelope: Envelope): void {}

  /** One try to deliver a message to the unit object of its receiver. */
  protected async send(envelope: Envelope): Promise<boolean> {
    const objects = this.env.UNIT_OBJECTS
    return objects.get(objects.idFromName(envelope.to)).deliver(envelope)
  }

  /** The rows of the ledger log (one for each put) and the count of pending messages. */
  stats(): { rows: number; pending: number } {
    const { rows } = this.ctx.storage.sql.exec<{ rows: number }>('select count(*) as rows from factory_ledger_log where run = ?', run).one()
    return { rows, pending: this.log()?.pending().length ?? 0 }
  }

  /** The ledger value of a key, for views and tests. */
  read(key: string): Json | undefined {
    return this.ledger.get<Json>(key)
  }
}
