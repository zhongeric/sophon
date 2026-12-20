/**
 * The services of the objects of one swarm run, the logic of each object, and the input of the run as a blob (S2.8 of
 * docs/specs/swarm-workflow.md, step 3). Node builds the services one time, on the ledger of the run, for all objects.
 * On Cloudflare each Durable Object builds its own services on its own ledger, because no object shares memory with
 * another.
 */
import { isProtected } from '../../checks.ts'
import { countJobs } from '../../job-keys.ts'
import type { Ledger } from '../../ledger.ts'
import type { DataStore } from '../../platform.ts'
import { isStrictPath, presentProfiles } from '../../profiles.ts'
import { asker } from '../../questions.ts'
import type { UnitFactory } from '../../unit-host.ts'
import { budgetGate, checkPriced, resolveBudget } from '../../usage.ts'
import { defaultAllowedModels } from '../code-review-loop.ts'
import type { SwarmDeps, SwarmInput } from '../swarm.ts'
import { checks } from './checks.ts'
import { managerPart } from './manager.ts'
import { programPart } from './program.ts'
import { prompts } from './prompts.ts'
import { runFactory } from './run.ts'
import { rootId, runKeys, runObject, sendMessage, type SwarmParts, type SwarmServices, type UnitReport } from './types.ts'
import { unitFactory } from './unit.ts'

/**
 * What the services of an object get from the platform. The ledger, the files of the report, the delivery, the storage
 * measure and the host of the objects belong to the run as a whole, so only swarm() uses them.
 */
export type ServiceDeps = Omit<SwarmDeps, 'ledger' | 'files' | 'deliver' | 'storage' | 'objects'>

/** The services, the budget gate and the budget of the run. swarm() reads the gate for its report. */
export type BuiltServices = { services: SwarmServices; gate: ReturnType<typeof budgetGate>; budget: number | undefined }

/** Default of SwarmDeps.wakeMs (section 4.3). */
export const defaultWakeMs = 60_000

/** A turn that fails on the network asks again for about 40 minutes, so a run outlives a sleep of the machine. */
export const transportWaits = [30_000, 60_000, 120_000, 300_000, 600_000, 600_000, 600_000]

/**
 * The services of the objects of a run on `ledger`: the ledger of the run on Node, or the ledger of the object on
 * Cloudflare. The agent host, the budget, the budget gate, the questions and the job counts use this ledger, and
 * `services.deps.jobs` is the counted pool. It checks no root model and no credential: swarm() does that at the start.
 */
export async function swarmServices(input: SwarmInput, deps: ServiceDeps, ledger: Ledger): Promise<BuiltServices> {
  const counted: ServiceDeps = { ...deps, jobs: countJobs(deps.jobs, ledger) }
  const allowed = input.allowedModels ?? defaultAllowedModels
  const prices = deps.prices ?? {}
  const budget = resolveBudget(ledger, input.budget, input.budgetOverride)
  const recommend = input.config.questions === 'recommended'
  const gate = budgetGate({ channel: deps.channel, ledger, log: deps.log, prices, runId: input.runId })
  const active = await presentProfiles(async (path) => (await deps.base.stat(`/${path}`)) !== null)
  const services: SwarmServices = {
    input,
    deps: counted,
    host: { module: deps.module, store: deps.store, ledger, credentials: deps.credentials, dispatch: deps.dispatch, log: deps.log, beforeTurn: gate.check, clock: deps.clock, transportWaits },
    profiles: active,
    stackGuides: [...new Set(active.flatMap((profile) => profile.guides))],
    rails: { allowedModels: allowed, config: input.config, isProtected: (path) => isProtected(input.config, path), isStrict: (path) => !input.review && isStrictPath(path) },
    priced(models) {
      if (budget !== undefined) checkPriced(models, prices)
    },
    questions: asker(ledger, deps.channel, input.runId, deps.log, { recommend }),
    wakeMs: deps.wakeMs ?? defaultWakeMs,
    checkWindow: deps.checkWindow,
  }
  return { services, gate, budget }
}

/**
 * The logic of each object: runFactory for runObject, and unitFactory for each unit. When the root ends with a report
 * other than done, runObject ends the root, and the root ends the units that still run. They cannot change the result.
 */
export function swarmFactory(): UnitFactory<SwarmServices> {
  const checkParts = { checks }
  const parts: SwarmParts = { prompts, checks, program: programPart(checkParts), manager: managerPart(checkParts) }
  const units = unitFactory(parts)
  const run = runFactory({ prompts })
  return (host) => {
    if (host.id !== runObject) return units(host)
    const logic = run(host)
    return {
      receive(envelope) {
        const before = host.ledger.get(runKeys.end)
        logic.receive(envelope)
        const end = host.ledger.get<UnitReport>(runKeys.end)
        if (before === undefined && end && end.status !== 'done') sendMessage(host, rootId, { type: 'end', reason: 'cancelled' })
      },
      wake: () => logic.wake(),
    }
  }
}

// The input of the run
//
// The input goes to each object as a blob ID, not in the start message of each unit. The start messages and the
// ledgers of the engine stay as they are, and an ID has the same size at each depth, also for a long ask. The blobs are
// in the store of the run already. The ID is the hash of the input, so the input under an ID cannot change in a run.

/** Puts the input of a run in the blobs of the run, and gives its blob ID. */
export async function putInput(blobs: DataStore, input: SwarmInput): Promise<string> {
  return blobs.put(new TextEncoder().encode(JSON.stringify(input)))
}

const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

/** The input of a run from its blob ID. It throws for an unknown ID, and for a blob that is not the input of a swarm run. */
export async function readInput(blobs: DataStore, id: string): Promise<SwarmInput> {
  const bytes = await blobs.get(id)
  if (!bytes) throw new Error(`the blobs of the run have no input ${id}`)
  const value: unknown = JSON.parse(new TextDecoder().decode(bytes))
  const valid =
    isRecord(value) &&
    ['runId', 'ask', 'base', 'baseRef', 'source'].every((key) => typeof value[key] === 'string') &&
    isRecord(value.config) &&
    isRecord(value.models) &&
    isRecord(value.models.root)
  if (!valid) throw new Error(`the blob ${id} is not the input of a swarm run`)
  return value as SwarmInput
}
