import { boxEnv, type JobState } from '../core/box.ts'
import type { ScanBoxes } from '../core/fanout.ts'
import type { SlotState, Unit } from '../core/scan-slot.ts'
import type { InstanceSpec } from '../core/usage.ts'

/** The instance type of the run boxes and the scan boxes in wrangler.jsonc. */
export const standard4: InstanceSpec = { type: 'standard-4', vcpu: 4, gib: 12, disk_gb: 20 }

/** At most the rollout grace period of the scan boxes in wrangler.jsonc, so that a deploy does not stop a running unit. */
export const maxUnitMs = 60 * 60_000

/** The environment of a unit command: boxEnv and the cache settings of the warm numba cache (containers/scan/Dockerfile). */
export const scanEnv = { ...boxEnv, NUMBA_CACHE_DIR: '/opt/numba-cache', NUMBA_CPU_NAME: 'generic' }

/** The margin of the inactivity timeout after the time limit of the last job. */
const idleMs = 10 * 60_000

/** The timeout covers the job time limit and a margin because no command renews it between polls. */
export function slotInactivityMs(state: SlotState | null): number {
  return (state?.timeoutMs ?? 0) + idleMs
}

/** The RPC methods of one ScanBoxes object (scan.ts). */
export type ScanSlotStub = {
  start(name: string, unit: Unit): Promise<{ job: string }>
  poll(name: string): Promise<JobState>
  kill(name: string): Promise<void>
  read(name: string, path: string): Promise<Uint8Array>
}

/** The part of the SCAN_BOXES namespace that the pool uses, so that Node tests can give a fake one. */
export type ScanNamespace<Id> = { idFromName(name: string): Id; get(id: Id): ScanSlotStub }

/** The error of a container start when all max_instances boxes of the class run. */
const capacityError = /no container instance that can be provided|maximum number of running container instances/i

/**
 * The scan boxes of a research run on Cloudflare: one ScanBoxes object for each slot name. A start that the container
 * capacity refuses is `full`, so that the fan-out waits. Each other error goes to the fan-out as a lost box.
 * The slots have no egress: the outbound HTTP interception of Cloudflare Containers is not in the installed Worker
 * types, so a slot cannot send its requests to the run egress. Thus a sweep config stops at the start (gap RG11).
 */
export function scanPool<Id>(namespace: ScanNamespace<Id>, pollMs = 5_000): ScanBoxes {
  const slot = (name: string) => namespace.get(namespace.idFromName(name))
  return {
    instance: standard4,
    maxUnitMs,
    pollMs,
    egress: false,
    async start(name, { command, inputs, timeoutMs, egress }) {
      if (egress) throw new Error(`the scan slots have no egress, so the job of ${name} cannot start`)
      try {
        return await slot(name).start(name, { argv: ['bash', '-c', command], inputs, timeoutMs })
      } catch (error) {
        if (error instanceof Error && capacityError.test(error.message)) return { full: true }
        throw error
      }
    },
    poll: (name) => slot(name).poll(name),
    kill: (name) => slot(name).kill(name),
    read: (name, path) => slot(name).read(name, path),
  }
}
