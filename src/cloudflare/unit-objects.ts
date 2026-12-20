import { DurableObject } from 'cloudflare:workers'
import { systemClock } from '../core/clock.ts'
import type { Ledger } from '../core/ledger.ts'
import type { Envelope, Json, MessageLog, UnitContext } from '../core/message-types.ts'
import { deliverPending, messageLog, parseEnvelope } from '../core/messages.ts'
import type { UnitFactory, UnitHost } from '../core/unit-host.ts'
import { createTables, sqlLedger } from './storage.ts'

export type UnitObjectEnv = { UNIT_OBJECTS: DurableObjectNamespace<UnitObject> }

// The run of the ledger in factory_ledger. Each unit object has its own storage, thus one run is sufficient.
const run = 'unit'
// The ledger key of the ID of the object: the receiver of its first envelope.
const idKey = 'unit:id'
// True from a new message, or from a wake-up time that came, until a call of `wake` returns.
const wakeDueKey = 'host:wake'
// The time of the last `wakeAt`, or null for no wake-up.
const wakeAtKey = 'host:wakeAt'

/**
 * One unit object (section 6 of docs/specs/swarm-workflow.md): its ledger and its message log in its own SQL storage.
 * `deliver` accepts each message one time. The alarm sends the pending messages again until their receivers accept them.
 */
export class UnitObject<Env extends UnitObjectEnv = UnitObjectEnv> extends DurableObject<Env> {
  /** The wait before the alarm sends the pending messages again. */
  protected retryMs = 1_000
  private stored: Ledger
  // A rollback replaces `stored`. This ledger always uses the current one, also in a log of an alarm that runs.
  protected readonly ledger: Ledger = {
    get: <T>(key: string) => this.stored.get<T>(key),
    put: (key, value) => this.stored.put(key, value),
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    createTables(ctx.storage.sql)
    this.stored = sqlLedger(ctx.storage, run)
  }

  /** The log of this object, or undefined before its first envelope. */
  protected log(): MessageLog | undefined {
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
    await this.accepted(log)
    return true
  }

  /** The step after a delivery. The default lets the alarm send the pending messages. */
  protected async accepted(log: MessageLog): Promise<void> {
    if (log.pending().length > 0) await this.ctx.storage.setAlarm(Date.now())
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

/**
 * A unit object that hosts a UnitLogic (S2.8 of docs/specs/swarm-workflow.md). A subclass gives the factory of the logic
 * and the services of the run. One alarm sends the pending messages again and calls `wake` at the time of `wakeAt`.
 */
export abstract class UnitLogicObject<Services, Env extends UnitObjectEnv = UnitObjectEnv> extends UnitObject<Env> {
  protected abstract readonly factory: UnitFactory<Services>
  protected abstract services(): Services
  // The steps that run now, so that only one call of `wake` runs at a time.
  private running: Promise<void> | undefined
  // True when a new message came after the start of the last `wake`, so that the host calls `wake` again.
  private again = false

  private host(unit: UnitContext): UnitHost<Services> {
    return {
      ...unit,
      wakeAt: (at) => {
        const time = Number.isFinite(at) ? at : at < 0 ? 0 : null
        if (this.ledger.get(wakeAtKey) !== time) this.ledger.put(wakeAtKey, time)
      },
      clock: systemClock,
      services: this.services(),
    }
  }

  protected override receive(unit: UnitContext, envelope: Envelope): void {
    this.factory(this.host(unit)).receive(envelope)
    // The record is in the transaction of the acceptance, so that the alarm calls `wake` also after a reset.
    if (this.ledger.get(wakeDueKey) !== true) this.ledger.put(wakeDueKey, true)
    this.again = true
  }

  protected override async accepted(log: MessageLog): Promise<void> {
    // The alarm calls `wake`, so that the sender does not wait for it.
    if (this.ledger.get(wakeDueKey) === true) await this.ctx.storage.setAlarm(Date.now())
    else await super.accepted(log)
  }

  override async alarm(): Promise<void> {
    await this.steps()
  }

  /**
   * Makes this object the object `id` with no message, and lets the alarm call `wake`, for example for runObject, whose
   * first wake starts the root. False for an object that has another ID. A second call does nothing.
   */
  protected async begin(id: string): Promise<boolean> {
    const known = this.ledger.get<string>(idKey)
    if (known !== undefined) return known === id
    this.ctx.storage.transactionSync(() => {
      this.ledger.put(idKey, id)
      this.ledger.put(wakeDueKey, true)
    })
    await this.ctx.storage.setAlarm(Date.now())
    return true
  }

  /** Resume a paused question or a wake that needs an explicit operator retry. */
  protected async wakeNow(): Promise<void> {
    this.ledger.put(wakeDueKey, true)
    this.again = true
    await this.ctx.storage.setAlarm(Date.now())
  }

  /** A platform can stop automatic retries and keep a failed wake for operator recovery. */
  protected async retryWake(error: unknown): Promise<boolean> {
    console.error('unit wake failed', error)
    return true
  }

  private wakeDue(): boolean {
    const at = this.ledger.get<number | null>(wakeAtKey) ?? null
    return this.ledger.get(wakeDueKey) === true || (at !== null && at <= Date.now())
  }

  /** Sends the pending messages and calls `wake` while it is due, then sets the alarm. One run at a time. */
  private steps(): Promise<void> {
    this.running ??= this.runSteps().finally(() => {
      this.running = undefined
    })
    return this.running
  }

  private async runSteps(): Promise<void> {
    const log = this.log()
    if (!log) return
    try {
      for (;;) {
        await deliverPending(log, (envelope) => this.send(envelope))
        if (!this.wakeDue()) break
        this.again = false
        this.ctx.storage.transactionSync(() => {
          const at = this.ledger.get<number | null>(wakeAtKey) ?? null
          if (at !== null && at <= Date.now()) this.ledger.put(wakeAtKey, null)
          if (this.ledger.get(wakeDueKey) !== true) this.ledger.put(wakeDueKey, true)
        })
        const unit: UnitContext = { id: log.self, ledger: this.ledger, send: (to, body) => void log.send(to, body) }
        await this.factory(this.host(unit)).wake()
        if (!this.again) this.ledger.put(wakeDueKey, false)
      }
    } catch (error) {
      // The record of the wake stays, so the next alarm calls `wake` again.
      if (!(await this.retryWake(error))) return
    }
    await this.schedule()
  }

  /** Sets the alarm to the earliest time that is due: a retry of the pending messages or of `wake`, or the time of `wakeAt`. */
  private async schedule(): Promise<void> {
    const times: number[] = []
    const retry = Date.now() + this.retryMs
    if ((this.log()?.pending().length ?? 0) > 0 || this.ledger.get(wakeDueKey) === true) times.push(retry)
    const at = this.ledger.get<number | null>(wakeAtKey) ?? null
    if (at !== null) times.push(at)
    if (times.length > 0) await this.ctx.storage.setAlarm(Math.min(...times))
    else await this.ctx.storage.deleteAlarm()
  }
}
