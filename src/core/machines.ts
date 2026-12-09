import { command, isObject, nonEmptyString, object, type Fail } from './config-fields.ts'
import type { ScanBoxes } from './fanout.ts'
import type { ResearchConfig } from './research.ts'
import { StopError } from './stop.ts'
import type { InstanceSpec } from './usage.ts'

/** The providers of leases (section 4 of docs/specs/machines.md). */
export const leaseProviders = ['vast'] as const
export type LeaseProvider = (typeof leaseProviders)[number]

/**
 * A kind of machine in the machines field of a research or a campaign config (section 2 of docs/specs/machines.md),
 * with its defaults filled in. `type` is the GPU of the offer, with _ for a space, as in `RTX_4090`. A machine with
 * `gpus` 0 is a CPU machine: its jobs use no GPU, it has no `type`, and `cpus` is the least count of CPU cores of its
 * offers. vast.ai rents no compute without a GPU, so a CPU machine takes the offer with the lowest price for each core,
 * whatever its GPU, and hides the GPU from its jobs. `count` is the most leases of the kind at one time.
 * `max_usd_per_hour` is the highest price of one lease.
 */
export type MachineSpec = {
  provider: LeaseProvider
  type?: string
  gpus: number
  /** The least CPU cores that a lease gets (cpu_cores_effective of vast.ai). Necessary for a CPU machine. */
  cpus?: number
  /** The least memory of a lease in GB. */
  ram_gb?: number
  count: number
  image: string
  disk_gb: number
  max_usd_per_hour: number
  /** A shell command that runs one time on each lease, before its first job, with the network. */
  setup?: string
  /** A lease that runs longer than this gets one notice. */
  expected_hours?: number
  /** The lowest CUDA version that the driver of an offer supports, for example 13 for numba-cuda[cu13]. */
  cuda?: number
}

/** The job groups of a research run that a placement can put on a lease: the stage 6 units and the stage 7 units. */
export const researchJobGroups = ['unit', 'sweep'] as const
export type ResearchJobGroup = (typeof researchJobGroups)[number]

/** The machine of each job group of a research run. A group without a machine runs on the platform pool. */
export type ResearchPlacement = Partial<Record<ResearchJobGroup, string>>

export const defaultMachineGpus = 1
export const defaultMachineCount = 1
export const defaultMachineDiskGb = 40

const machineKeys = ['provider', 'type', 'gpus', 'cpus', 'ram_gb', 'count', 'image', 'disk_gb', 'max_usd_per_hour', 'setup', 'expected_hours', 'cuda']
const namePattern = /^[A-Za-z0-9_-]{1,64}$/
const gpuPattern = /^[A-Za-z0-9][A-Za-z0-9_. -]{0,63}$/
const imagePattern = /^[^\s]{1,255}$/

const positive = (value: unknown, key: string, fail: Fail): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fail(key, 'must be a finite number more than 0')

const count = (value: unknown, key: string, fail: Fail): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : fail(key, 'must be an integer of 1 or more')

const gpuCount = (value: unknown, key: string, fail: Fail): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : fail(key, 'must be an integer of 0 or more (0 for a CPU machine)')

/** Parses the machines field of a research or a campaign config at `key`, and fills in the defaults. */
export function parseMachines(value: unknown, key: string, fail: Fail): Record<string, MachineSpec> {
  if (!isObject(value)) return fail(key, 'must be an object of machine name to { provider, type, image, max_usd_per_hour, ... }')
  const parsed: Record<string, MachineSpec> = {}
  for (const [name, entry] of Object.entries(value)) {
    const at = `${key}[${JSON.stringify(name)}]`
    if (!namePattern.test(name)) fail(at, `must be 1 to 64 letters, digits, _ or -: ${JSON.stringify(name)}`)
    const entries = object(entry, at, machineKeys, fail)
    const provider = nonEmptyString(entries.provider, `${at}.provider`, fail)
    if (!(leaseProviders as readonly string[]).includes(provider)) fail(`${at}.provider`, `must be one of ${leaseProviders.join(', ')}: ${JSON.stringify(provider)}`)
    const gpus = entries.gpus === undefined ? defaultMachineGpus : gpuCount(entries.gpus, `${at}.gpus`, fail)
    const image = nonEmptyString(entries.image, `${at}.image`, fail)
    if (!imagePattern.test(image)) fail(`${at}.image`, `must be a Docker image name without spaces: ${JSON.stringify(image)}`)
    const machine: MachineSpec = {
      provider: provider as LeaseProvider,
      gpus,
      count: entries.count === undefined ? defaultMachineCount : count(entries.count, `${at}.count`, fail),
      image,
      disk_gb: entries.disk_gb === undefined ? defaultMachineDiskGb : positive(entries.disk_gb, `${at}.disk_gb`, fail),
      max_usd_per_hour: positive(entries.max_usd_per_hour, `${at}.max_usd_per_hour`, fail),
    }
    if (entries.setup !== undefined) machine.setup = command(entries.setup, `${at}.setup`, [], fail)
    if (entries.expected_hours !== undefined) machine.expected_hours = positive(entries.expected_hours, `${at}.expected_hours`, fail)
    if (entries.cuda !== undefined) machine.cuda = positive(entries.cuda, `${at}.cuda`, fail)
    if (entries.cpus !== undefined) machine.cpus = count(entries.cpus, `${at}.cpus`, fail)
    if (entries.ram_gb !== undefined) machine.ram_gb = positive(entries.ram_gb, `${at}.ram_gb`, fail)
    if (gpus === 0) {
      // A CPU machine never rents a GPU, so nothing of it names one.
      if (entries.type !== undefined) fail(`${at}.type`, 'is the GPU of an offer, but a machine with gpus 0 has no GPU')
      if (machine.cuda !== undefined) fail(`${at}.cuda`, 'needs a GPU, but the machine has gpus 0')
      if (machine.cpus === undefined) fail(`${at}.cpus`, 'is necessary for a machine with gpus 0: the least CPU cores of a lease')
    } else {
      const type = nonEmptyString(entries.type, `${at}.type`, fail)
      if (!gpuPattern.test(type)) fail(`${at}.type`, `must be the GPU name of an offer, for example RTX_4090: ${JSON.stringify(type)}`)
      machine.type = type
    }
    parsed[name] = machine
  }
  return parsed
}

/**
 * Parses research.placement. Each value names a key of `machines`, and each group needs its commands (`has`): `unit`
 * the fan-out commands of stage 6, `sweep` the research.sweep commands of stage 7.
 */
export function parsePlacement(
  value: unknown,
  key: string,
  context: { machines: Record<string, MachineSpec>; has: Record<ResearchJobGroup, boolean> },
  fail: Fail,
): ResearchPlacement {
  const entries = object(value, key, [...researchJobGroups], fail)
  const needs: Record<ResearchJobGroup, string> = {
    unit: 'places the stage 6 units, but research.commands has no plan, fetch, unit and merge',
    sweep: 'places the stage 7 units, but the config has no research.sweep',
  }
  const placement: ResearchPlacement = {}
  for (const group of researchJobGroups) {
    if (entries[group] === undefined) continue
    const name = nonEmptyString(entries[group], `${key}.${group}`, fail)
    if (!Object.hasOwn(context.machines, name)) fail(`${key}.${group}`, `names no machine of research.machines: ${JSON.stringify(name)}`)
    if (!context.has[group]) fail(`${key}.${group}`, needs[group])
    placement[group] = name
  }
  return placement
}

/**
 * The meter size of a lease: the provider, the GPUs and the GPU name, for example `vast:1xRTX_4090`, or the provider and
 * the least cores of a CPU machine, for example `vast:cpu32`, as the key of MACHINE_PRICES. Without that key, the meter
 * uses `max_usd_per_hour`, the highest price that the lease can have.
 */
export function machineInstance(machine: MachineSpec): InstanceSpec {
  const cpus = machine.cpus === undefined ? {} : { vcpu: machine.cpus }
  const type = machine.gpus === 0 ? `${machine.provider}:cpu${machine.cpus}` : `${machine.provider}:${machine.gpus}x${machine.type}`
  return { type, gpus: machine.gpus, ...cpus, disk_gb: machine.disk_gb, usd_per_hour: machine.max_usd_per_hour }
}

/** The kind of the offers of a machine in words, for example "1 x RTX_4090" or "a CPU machine of 32 or more cores". */
export const describeMachine = (machine: MachineSpec): string =>
  machine.gpus === 0 ? `a CPU machine of ${machine.cpus} or more cores` : `${machine.gpus} x ${machine.type}`

/** A pool of leases of one kind of machine, by its name in the config. A platform gives one for each provider that it has. */
export type LeasePool = (name: string, machine: MachineSpec) => ScanBoxes

/** The lease providers of a platform. */
export type LeaseProviders = Partial<Record<LeaseProvider, LeasePool>>

/**
 * The pools of the jobs of a research run: `unit` for the stage 6 units and `sweep` for the stage 7 units, the platform
 * pool or a lease pool. `leases` holds each lease pool one time. A placement on a provider that the platform does not
 * have stops the run at the start (section 3 of docs/specs/machines.md). `machine` gives the pool of a machine that a
 * plan names (section 2.1), or the reason that the platform cannot give it.
 */
export type ResearchPools = { unit?: ScanBoxes; sweep?: ScanBoxes; leases(): ScanBoxes[]; machine(name: string): ScanBoxes | string }

export function researchPools(research: ResearchConfig, platform: ScanBoxes | undefined, providers: LeaseProviders): ResearchPools {
  const leases = new Map<string, ScanBoxes>()
  const machinePool = (name: string, where: string): ScanBoxes | string => {
    const machine = Object.hasOwn(research.machines ?? {}, name) ? research.machines?.[name] : undefined
    if (machine === undefined) return `${where} names no machine of research.machines: ${name}`
    const lease = providers[machine.provider]
    if (lease === undefined) return `${where} puts jobs on ${name}, a ${machine.provider} lease, but this platform has no ${machine.provider} leases (MG1 of docs/specs/machines.md)`
    let made = leases.get(name)
    if (made === undefined) {
      made = lease(name, machine)
      leases.set(name, made)
    }
    return made
  }
  const pool = (group: ResearchJobGroup): ScanBoxes | undefined => {
    const name = research.placement?.[group]
    if (name === undefined) return platform
    const made = machinePool(name, `research.placement.${group}`)
    if (typeof made === 'string') throw new StopError(made)
    return made
  }
  return { unit: pool('unit'), sweep: pool('sweep'), leases: () => [...leases.values()], machine: (name) => machinePool(name, 'the plan') }
}
