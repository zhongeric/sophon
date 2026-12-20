import type { Envelope } from '../core/message-types.ts'
import type { UnitFactory } from '../core/unit-host.ts'
import { readInput, swarmFactory, swarmServices, type ServiceDeps } from '../core/workflows/swarm/services.ts'
import { runObject, type SwarmServices } from '../core/workflows/swarm/types.ts'
import { UnitLogicObject } from './unit-objects.ts'

export type SwarmObjectEnv = { UNIT_OBJECTS: DurableObjectNamespace<SwarmObject> }

/** The run of an object and the blob ID of the input of that run. */
type Origin = { run: string; input: string }

// The ledger key of the Origin of the object, from its first delivery or from `start`.
const originKey = 'swarm:origin'

/** The name of the Durable Object of the unit `id` in the run `run`. Many runs share one namespace. */
export const objectName = (run: string, id: string) => `${run}/${id}`

/**
 * The Durable Object of one unit of a swarm run (S2.8 of docs/specs/swarm-workflow.md, step 3): runObject or a unit of
 * the engine of src/core/workflows/swarm/. Each object builds its services from the platform of a subclass, the input
 * of the run and its own ledger, so the agent host of a unit writes the ledger of its own object.
 *
 * Each message carries the run and the blob ID of the input, and the object keeps them from its first delivery. The
 * input goes as a blob ID, not in the start message, so the messages of the engine stay as they are, and an ID has the
 * same size at each depth (the input of the run in services.ts).
 */
export abstract class SwarmObject extends UnitLogicObject<SwarmServices, SwarmObjectEnv> {
  protected readonly factory: UnitFactory<SwarmServices> = swarmFactory()
  // receive runs in a synchronous transaction, so deliver and alarm build the services before it.
  private building: Promise<SwarmServices> | undefined
  private built: SwarmServices | undefined

  /** What the services get from the platform for the run `run`, for example from the env of the Worker. */
  protected abstract platform(run: string): ServiceDeps | Promise<ServiceDeps>

  protected origin(): Origin | undefined {
    return this.ledger.get<Origin>(originKey)
  }

  protected services(): SwarmServices {
    if (!this.built) throw new Error('this object has no services: it got no run')
    return this.built
  }

  /** Records the run and the input of this object one time. It throws for another run or input. */
  private keep(origin: Origin): void {
    const known = this.ledger.get<Origin>(originKey)
    if (!known) this.ledger.put(originKey, origin)
    else if (known.run !== origin.run || known.input !== origin.input) throw new Error(`this object belongs to the run ${known.run} with the input ${known.input}`)
  }

  /** Builds the services one time. False for an object that has no run. */
  private async prepare(): Promise<boolean> {
    if (this.built) return true
    const origin = this.ledger.get<Origin>(originKey)
    if (!origin) return false
    this.building ??= (async () => {
      const deps = await this.platform(origin.run)
      const { services } = await swarmServices(await readInput(deps.blobs, origin.input), deps, this.ledger)
      return services
    })()
    try {
      this.built = await this.building
    } finally {
      // After a failure, the next delivery or alarm builds the services again.
      this.building = undefined
    }
    return true
  }

  /** The RPC that starts the run `run` with the input blob `input` on the object of runObject. True also when it had the run. */
  async start(run: string, input: string): Promise<boolean> {
    this.keep({ run, input })
    await this.prepare()
    return this.begin(runObject)
  }

  /** The RPC of a message of the run `run` with the input blob `input`. See `deliver`. */
  async deliverRun(run: unknown, input: unknown, envelope: unknown): Promise<boolean> {
    if (typeof run !== 'string' || typeof input !== 'string') throw new Error('a message needs its run and the blob ID of its input')
    this.keep({ run, input })
    return this.deliver(envelope)
  }

  override async deliver(input: unknown): Promise<boolean> {
    if (!(await this.prepare())) throw new Error('this object has no run: use deliverRun')
    return super.deliver(input)
  }

  override async alarm(): Promise<void> {
    try {
      if (!(await this.prepare())) return
    } catch (error) {
      if (await this.retryWake(error)) await this.ctx.storage.setAlarm(Date.now() + this.retryMs)
      return
    }
    await super.alarm()
  }

  protected override async send(envelope: Envelope): Promise<boolean> {
    const origin = this.ledger.get<Origin>(originKey)
    if (!origin) throw new Error('this object has no run')
    const objects = this.env.UNIT_OBJECTS
    return objects.get(objects.idFromName(objectName(origin.run, envelope.to))).deliverRun(origin.run, origin.input, envelope)
  }
}
