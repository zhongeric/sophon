import type { ScanBoxes } from '../core/fanout.ts'
import { parseContainerPrices, type ContainerPrices, type InstanceSpec } from '../core/usage.ts'
import type { JobState } from './box.ts'
import { maxUnitMs, type Unit } from './scan-slot.ts'

/** The instance type of the run boxes and the scan boxes in wrangler.jsonc. */
export const standard4: InstanceSpec = { type: 'standard-4', vcpu: 4, gib: 12, disk_gb: 20 }

/** The published prices of Cloudflare Containers. The free allowance and the active-CPU billing are not in the estimate. */
export const defaultContainerPrices: ContainerPrices = { vcpu_second: 0.00002, gib_second: 0.0000025, disk_gb_second: 0.00000007 }

/** The container prices of the Worker: CONTAINER_PRICES when it is set, else the default prices. An invalid setting stops the run. */
export const workerContainerPrices = (setting: string | undefined): ContainerPrices => parseContainerPrices(setting) ?? defaultContainerPrices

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
