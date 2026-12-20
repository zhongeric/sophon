import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { boxEnv, type Box } from '../core/box.ts'
import { errorMessage } from '../core/errors.ts'
import type { ScanBoxes } from '../core/fanout.ts'
import { describeMachine, machineInstance, type LeasePool, type MachineSpec } from '../core/machines.ts'
import { scanSlot, type SlotState } from '../core/scan-slot.ts'
import { SetupFailed } from '../core/setup-check.ts'
import { sshBox, sshRun, type SshIdentity, type SshTarget } from './ssh.ts'
import { VastRefused, type VastApi, type VastInstance, type VastOffer } from './vast.ts'

/** The end time of a lease is at most this far after its last move (CD6). */
export const leaseEndMs = 30 * 60_000
/** The host moves the end time of a lease this often, from its create to its end. */
const moveMs = 10 * 60_000
/** A ready lease with no job for this long ends: no unit of the fan-out waits for it. */
export const leaseIdleMs = 5 * 60_000
/** An instance that does not answer over SSH in this time goes back, and the pool tries the next offer. */
const bootMs = 20 * 60_000
const showMs = 15_000
/** After a failed rent, the pool rents again only after this time. */
const rentRetryMs = 5 * 60_000
/** The offers that one rent tries before it fails. */
const rentTries = 3
/** The offers that one rent asks for at most. vast.ai refuses an offer that someone rented after the search. */
const offerTries = 8
/** After this many failed calls in a row to a lease, the pool ends it, and its jobs are missing. */
const errorLimit = 3
const setupTimeoutMs = 60 * 60_000
/** A lease has no platform limit. A unit gets the smallest of 3 times its expected time and research.timeouts.unit. */
const leaseMaxUnitMs = 24 * 60 * 60_000
const leasePollMs = 10_000
const minReliability = 0.98

/** The directory of the jobs on a lease, and the user that runs them (MG4). */
const leaseRoot = '/work'
const jobUser = 'job'

/**
 * On a shared PID namespace a fork per process can exceed the cleanup timeout. Bound the argument list,
 * ignore entries that disappeared and check ownership again before signalling a matching PID.
 */
export const stopLeaseJobs = [
  'stat -c %u /proc/self >/dev/null || exit 1',
  'processes=(/proc/[0-9]*)',
  'for ((i=0; i<${#processes[@]}; i+=512)); do',
  '  while read -r path owner; do',
  `    [[ "$owner" == ${jobUser} && "$path" =~ ^/proc/[1-9][0-9]*$ ]] || continue`,
  `    [[ "$(stat -c %U -- "$path" 2>/dev/null)" == ${jobUser} ]] || continue`,
  '    kill -KILL "${path#/proc/}" 2>/dev/null || true',
  '  done < <(stat -c "%n %U" -- "${processes[@]:i:512}" 2>/dev/null)',
  'done',
].join('\n')

export const leaseLabelPrefix = 'af-lease'
const defaultPath = '/usr/local/nvidia/bin:/usr/local/cuda/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'

/**
 * The onstart script of a lease (CD6 and CD11 of docs/specs/campaign-workflow.md). A watchdog reads the end time each
 * minute: the larger of the end= of the instance label and of /root/af-end, which the host moves. After the end time,
 * it destroys the instance with the instance key of the container. After each read of the label, it writes the time
 * to /root/af-watchdog.ok, which the host checks before the lease is ready. Only root can read the key and /root.
 * The launch script of vast.ai installs SSH with apt-get at the same time, so the watchdog gets curl in the
 * background, after a pause and again until it installs, and the onstart script ends at once. The first end time of
 * the file is `seconds` after the start on the clock of the machine, which can differ from the clock of the host.
 */
export function watchdogScript(seconds: number): string {
  const loop = [
    'key=$CONTAINER_API_KEY id=$CONTAINER_ID',
    '[ -n "$key" ] || key=$(tr "\\0" "\\n" < /proc/1/environ | sed -n "s/^CONTAINER_API_KEY=//p")',
    '[ -n "$id" ] || id=$(tr "\\0" "\\n" < /proc/1/environ | sed -n "s/^CONTAINER_ID=//p")',
    'url="https://console.vast.ai/api/v0/instances/$id/"',
    'for try in $(seq 30); do command -v curl > /dev/null && break; sleep 20; { apt-get update -qq && apt-get install -y -qq curl; } > /dev/null 2>&1; done',
    'while true; do',
    '  end=$(curl -fsS -m 30 -H "Authorization: Bearer $key" "$url?owner=me" | grep -o \'"label": *"[^"]*"\' | head -n 1 | sed -n \'s/.* end=\\([0-9][0-9]*\\).*/\\1/p\')',
    '  case "$end" in ""|*[!0-9]*) end=0 ;; esac',
    '  [ "$end" -gt 0 ] && date +%s > /root/af-watchdog.ok',
    '  file=$(cat /root/af-end 2>/dev/null)',
    '  case "$file" in ""|*[!0-9]*) file=0 ;; esac',
    '  [ "$file" -gt "$end" ] && end=$file',
    '  if [ "$(date +%s)" -gt "$end" ]; then curl -fsS -m 30 -X DELETE -H "Authorization: Bearer $key" "$url"; fi',
    '  sleep "${AF_WATCHDOG_SECONDS:-60}"',
    'done',
  ].join('\n')
  return [
    '#!/bin/bash',
    `printf '%s\\n' "$(( $(date +%s) + ${Math.ceil(seconds)} ))" > /root/af-end`,
    `cat > /root/af-watchdog.sh <<'WATCHDOG'\n${loop}\nWATCHDOG`,
    'chmod 700 /root/af-watchdog.sh',
    'nohup setsid bash /root/af-watchdog.sh >> /root/af-watchdog.log 2>&1 < /dev/null &',
    'printf "%s\\n" "$!" > /root/af-watchdog.pid',
  ].join('\n')
}

/** The label of a lease: the run, the machine name and the end time in seconds since the epoch. */
export const leaseLabel = (runId: string, name: string, endMs: number) => `${leaseLabelPrefix} ${runId} ${name} end=${Math.ceil(endMs / 1000)}`

/** The run and the end time in ms of a lease label, or null for the label of another instance. */
export function parseLeaseLabel(label: string | null | undefined): { runId: string; name: string; endMs: number } | null {
  const match = new RegExp(`^${leaseLabelPrefix} (\\S+) (\\S+) end=(\\d+)$`).exec(label ?? '')
  return match ? { runId: match[1] ?? '', name: match[2] ?? '', endMs: Number(match[3]) * 1000 } : null
}

/**
 * The query of the cheapest offers of a kind of machine, as `vastai search offers` makes it. vast.ai has no compute
 * offer without a GPU (an offer with 0 GPUs is a disk), so a CPU machine asks for 1 or more GPUs of any name, and
 * rankOffers puts the lowest price for each core first.
 */
export function offerQuery(machine: MachineSpec): Record<string, unknown> {
  const cpu = machine.gpus === 0
  return {
    verified: { eq: true },
    external: { eq: false },
    rentable: { eq: true },
    rented: { eq: false },
    num_gpus: cpu ? { gte: 1 } : { eq: machine.gpus },
    ...(machine.type === undefined ? {} : { gpu_name: { eq: machine.type.replaceAll('_', ' ') } }),
    ...(machine.cpus === undefined ? {} : { cpu_cores_effective: { gte: machine.cpus } }),
    ...(machine.ram_gb === undefined ? {} : { cpu_ram: { gte: machine.ram_gb * 1024 } }),
    disk_space: { gte: machine.disk_gb },
    dph_total: { lte: machine.max_usd_per_hour },
    reliability: { gte: minReliability },
    ...(machine.cuda === undefined ? {} : { cuda_max_good: { gte: machine.cuda } }),
    order: [['dph_total', 'asc']],
    type: 'on-demand',
    limit: cpu ? 200 : 10,
    allocated_storage: machine.disk_gb,
  }
}

/**
 * The offers that a lease of the machine can rent, the first one first: compute offers only, at most the price of the
 * machine, and for a CPU machine the lowest price for each core first, then the most cores.
 */
export function rankOffers(machine: MachineSpec, offers: VastOffer[]): VastOffer[] {
  const usable = offers.filter((offer) => offer.resource_type !== 'disk' && (offer.num_gpus ?? 1) >= 1 && offer.dph_total <= machine.max_usd_per_hour)
  if (machine.gpus !== 0) return usable
  const cores = (offer: VastOffer) => offer.cpu_cores_effective ?? 0
  const perCore = (offer: VastOffer) => (cores(offer) > 0 ? offer.dph_total / cores(offer) : Number.POSITIVE_INFINITY)
  return usable.filter((offer) => cores(offer) >= (machine.cpus ?? 1)).sort((a, b) => perCore(a) - perCore(b) || cores(b) - cores(a))
}

/** The SSH addresses of a running instance: the direct port first, then the vast.ai proxy, as deploy/cluster.sh of ECDSA.fail. */
export function sshTargets(instance: VastInstance): SshTarget[] {
  const targets: SshTarget[] = []
  const direct = Number(instance.ports?.['22/tcp']?.[0]?.HostPort)
  // One alias for both paths: they reach the same container, and a later instance at the same address has its own key.
  const alias = `vast-${instance.id}`
  if (instance.public_ipaddr && Number.isSafeInteger(direct) && direct > 0) targets.push({ host: instance.public_ipaddr, port: direct, user: 'root', alias })
  if (instance.ssh_host && instance.ssh_port) targets.push({ host: instance.ssh_host, port: instance.ssh_port, user: 'root', alias })
  return targets
}

/**
 * The SSH identity of the leases of a run in `dir`: a key without a passphrase that ssh-keygen makes at the first
 * lease, and the file of host keys. A resume uses the same key.
 */
export function leaseIdentity(dir: string): () => Promise<SshIdentity & { publicKey: string }> {
  let made: Promise<SshIdentity & { publicKey: string }> | undefined
  return () =>
    (made ??= (async () => {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const key = join(dir, 'id_ed25519')
      if (!existsSync(key)) await promisify(execFile)('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'agent-factory lease', '-f', key])
      return { key, knownHosts: join(dir, 'known_hosts'), publicKey: readFileSync(`${key}.pub`, 'utf8').trim() }
    })())
}

/** What the vast.ai leases of a run need. `box` makes the machine of a lease, over SSH by default. Tests give a local machine. */
export type VastLeaseOptions = {
  runId: string
  api: VastApi
  identity: () => Promise<SshIdentity & { publicKey: string }>
  log(line: string): void
  box?: (target: SshTarget, identity: SshIdentity) => Box
  now?: () => number
  wait?: (ms: number) => Promise<void>
}

/**
 * The vast.ai lease pools of a run (section 4 of docs/specs/machines.md). Before the first lease, the host destroys
 * each lease of this run from an earlier process, whose jobs are lost, and each lease of any run past its end time.
 */
export function vastLeases(options: VastLeaseOptions): LeasePool {
  let cleaned: Promise<void> | undefined
  const cleanUp = () =>
    (cleaned ??= (async () => {
      const now = (options.now ?? Date.now)()
      for (const instance of await options.api.list()) {
        const label = parseLeaseLabel(instance.label)
        if (label === null || (label.runId !== options.runId && label.endMs > now)) continue
        const why = label.runId === options.runId ? 'a lease of an earlier process of this run' : 'past its end time'
        try {
          await options.api.destroy(instance.id)
          options.log(`lease: destroyed the vast.ai instance ${instance.id} (${instance.label}), ${why}`)
        } catch (error) {
          options.log(`lease: the destroy of the vast.ai instance ${instance.id} (${why}) failed: ${errorMessage(error)}`)
        }
      }
    })().catch((error: unknown) => {
      cleaned = undefined
      throw error
    }))
  return (name, machine) => leasePool(name, machine, options, cleanUp)
}

/** One lease. `job` is the slot of the job that runs on it. `generation` is the release count at its rent. */
type Lease = {
  tag: string
  id?: number
  state: 'renting' | 'ready' | 'ended'
  box?: Box
  env: Record<string, string>
  job?: string
  movedAt: number
  started: number
  errors: number
  /** The clock of the machine less the clock of the host, in ms. A vast.ai host can be minutes off. */
  skewMs: number
  /** The end time of the last move that the watchdog can read, on the clock of the host. */
  endsAt: number
  /** The last answer of the vast.ai API about the lease, and the first of the failed polls in a row. */
  answeredAt?: number
  failingSince?: number
  generation: number
  /** The time since the lease has no job, while it is ready. */
  idleSince?: number
  timer?: ReturnType<typeof setInterval>
  noticed?: true
}

/** The pool released a lease while it started. */
class ReleasedError extends Error {}

function leasePool(name: string, machine: MachineSpec, options: VastLeaseOptions, cleanUp: () => Promise<void>): ScanBoxes {
  const now = options.now ?? Date.now
  const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const leases: Lease[] = []
  /** The offers that the rents of this fan-out asked for, so that two rents do not ask for the same offer. */
  const claimed = new Set<number>()
  /**
   * The slots that wait for a lease. A start rents only while fewer leases start than slots wait, because the fan-out
   * starts a waiting slot again at each poll, and each of those starts is the same need.
   */
  const waiting = new Set<string>()
  const slots = new Map<string, Lease>()
  const states = new Map<string, SlotState | null>()
  let rented = 0
  let generation = 0
  let retryAt = 0
  let broken: string | undefined
  /** A lease of the pool got ready, so its machine and its offers work: a later failed rent is an outage. */
  let worked = false

  const slotOf = (lease: Lease, slot: string) =>
    scanSlot(lease.box!, { read: () => states.get(slot) ?? null, save: (state) => void states.set(slot, state) }, slot, { env: lease.env, maxUnitMs: leaseMaxUnitMs })

  /**
   * Moves the end time of the lease to leaseEndMs from now, in the label and in /root/af-end, each one apart, so that
   * one failure does not stop the other. Only when both fail does the next call try again at once. It never throws.
   */
  const move = async (lease: Lease) => {
    const at = now()
    if (lease.id === undefined || lease.state === 'ended' || at - lease.movedAt < moveMs) return
    // The watchdog compares the end time with the clock of the machine.
    const end = at + leaseEndMs + lease.skewMs
    const file = async () => {
      if (!lease.box) throw new Error('the machine does not answer yet')
      const written = await lease.box.exec(['bash', '-c', 'printf "%s\\n" "$1" > /root/af-end', 'bash', String(Math.ceil(end / 1000))], { cwd: '', env: boxEnv, timeoutMs: 60_000 })
      if (written.exit_code !== 0) throw new Error(written.output.slice(-300))
    }
    const [label, written] = await Promise.allSettled([options.api.label(lease.id, leaseLabel(options.runId, name, end)), file()])
    if (label.status === 'fulfilled') lease.answeredAt = now()
    if (label.status === 'fulfilled' || written.status === 'fulfilled') {
      lease.movedAt = at
      lease.endsAt = at + leaseEndMs
    }
    else options.log(`lease ${lease.tag}: the move of its end time failed: ${errorMessage(label.reason)}`)
    if (machine.expected_hours !== undefined && !lease.noticed && now() - lease.started > machine.expected_hours * 3_600_000) {
      lease.noticed = true
      options.log(`lease ${lease.tag}: runs longer than its expected_hours of ${machine.expected_hours}`)
    }
  }

  const end = async (lease: Lease, reason: string) => {
    if (lease.state === 'ended') return
    lease.state = 'ended'
    clearInterval(lease.timer)
    for (const [slot, owner] of slots) if (owner === lease) slots.delete(slot)
    const index = leases.indexOf(lease)
    if (index !== -1) leases.splice(index, 1)
    if (lease.id !== undefined) {
      try {
        await options.api.destroy(lease.id)
      } catch (error) {
        options.log(`lease ${lease.tag}: the destroy of instance ${lease.id} failed, so its watchdog ends it: ${errorMessage(error)}`)
      }
    }
    options.log(`lease ${lease.tag}: ended ${reason}`)
  }

  /** Counts a failed call to a lease. After errorLimit in a row, the lease ends, and the result is true. */
  const failed = async (lease: Lease, error: unknown): Promise<boolean> => {
    lease.errors += 1
    if (lease.errors < errorLimit) return false
    await end(lease, `after ${errorLimit} failed calls: ${errorMessage(error)}`)
    return true
  }

  /** Stops each process of the job user. One lease runs one job, so nothing of an earlier job shares its GPUs (MD6). */
  const stopJobs = async (lease: Lease) => {
    const stopped = await lease.box!.exec(['bash', '-c', stopLeaseJobs], { cwd: '', env: boxEnv, timeoutMs: 60_000 })
    if (stopped.exit_code !== 0) throw new Error(`the stop of the processes of ${jobUser} failed: ${stopped.output.slice(-300)}`)
  }

  /** Ends a ready lease that has had no job for leaseIdleMs, so that the tail of a fan-out does not pay for it. */
  const reap = async (lease: Lease) => {
    if (lease.state === 'ready' && lease.job === undefined && lease.idleSince !== undefined && now() - lease.idleSince > leaseIdleMs)
      await end(lease, `after ${leaseIdleMs / 60_000} minutes with no job`)
  }

  /** Binds a job slot to a lease, or frees the lease of the slot. */
  const bind = (lease: Lease, slot: string | undefined) => {
    lease.job = slot
    lease.idleSince = slot === undefined ? now() : undefined
  }

  const checkReleased = (lease: Lease) => {
    if (lease.generation !== generation) throw new ReleasedError()
  }

  /** Waits until the instance runs and answers over SSH, and gives its machine, or null after bootMs. */
  const boot = async (lease: Lease, identity: SshIdentity): Promise<Box | null> => {
    const make = options.box ?? ((target: SshTarget) => sshBox(sshRun(target, identity), { root: leaseRoot, user: jobUser }))
    const deadline = now() + bootMs
    while (now() < deadline) {
      checkReleased(lease)
      await move(lease)
      const instance = await options.api.show(lease.id!)
      if (instance === null) return null
      if (instance.actual_status === 'running') {
        for (const target of sshTargets(instance)) {
          const box = make(target, identity)
          const before = now()
          const probe = await box.exec(['date', '+%s'], { cwd: '', env: boxEnv, timeoutMs: 30_000 })
          if (probe.exit_code !== 0) continue
          const seconds = Number(/^(\d{9,})$/m.exec(probe.output)?.[1])
          if (Number.isSafeInteger(seconds)) lease.skewMs = seconds * 1000 - Math.round((before + now()) / 2)
          if (Math.abs(lease.skewMs) > 60_000) options.log(`lease ${lease.tag}: the clock of the machine is ${Math.round(lease.skewMs / 1000)} s off, so its end times move by that much`)
          return box
        }
      }
      await wait(showMs)
    }
    return null
  }

  /**
   * Makes the job user and the job directory, checks that the watchdog has read the label (principle 3), reads the
   * PATH of the image for the jobs, and runs the setup of the machine.
   */
  const prepare = async (lease: Lease, box: Box) => {
    const script = [
      'set -e',
      `id -u ${jobUser} > /dev/null 2>&1 || useradd -m -s /bin/bash ${jobUser}`,
      `mkdir -p ${leaseRoot} && chmod 755 ${leaseRoot}`,
      'command -v setpriv > /dev/null',
      'for second in $(seq 120); do [ -s /root/af-watchdog.ok ] && break; sleep 5; done',
      '[ -s /root/af-watchdog.ok ] || { echo "the watchdog did not read the label in 10 minutes: the image needs bash, setsid and curl, or apt-get to install curl"; exit 1; }',
      'tr "\\0" "\\n" < /proc/1/environ | grep -E "^(PATH|LD_LIBRARY_PATH)=" || true',
    ].join('\n')
    const prepared = await box.exec(['bash', '-c', script], { cwd: '', env: boxEnv, timeoutMs: 12 * 60_000 })
    if (prepared.exit_code !== 0) throw new Error(`the preparation of the machine failed: ${prepared.output.slice(-2000)}`)
    const image = (variable: string) => new RegExp(`^${variable}=(.*)$`, 'm').exec(prepared.output)?.[1]
    const library = image('LD_LIBRARY_PATH')
    // A CPU machine has a GPU that its jobs do not pay for: CUDA sees no device, so a job cannot use it by mistake.
    const hidden: Record<string, string> = machine.gpus === 0 ? { CUDA_VISIBLE_DEVICES: '' } : {}
    lease.env = { HOME: `/home/${jobUser}`, LANG: 'C.UTF-8', PATH: image('PATH') ?? defaultPath, ...(library ? { LD_LIBRARY_PATH: library } : {}), ...hidden }
    if (machine.setup === undefined) return
    checkReleased(lease)
    const started = now()
    const setup = await box.exec(['bash', '-c', machine.setup], { cwd: '', env: { ...lease.env, HOME: '/root' }, timeoutMs: setupTimeoutMs })
    options.log(`lease ${lease.tag}: setup ${setup.exit_code === 0 ? 'pass' : 'fail'} in ${now() - started} ms`)
    if (setup.exit_code !== 0) throw new Error(`the setup of ${name} failed: ${setup.output.slice(-2000)}`)
  }

  /**
   * Rents a lease in the background. From the create to the end, a timer moves its end time, also during a long setup
   * or output read. A failure ends the lease, and with no other lease, each later start of the pool fails.
   */
  const rent = async (lease: Lease) => {
    try {
      await cleanUp()
      const identity = await options.identity()
      const tried = new Set<number>()
      let last = ''
      let boots = 0
      for (let attempt = 1; attempt <= offerTries && boots < rentTries; attempt++) {
        checkReleased(lease)
        const offer = rankOffers(machine, await options.api.offers(offerQuery(machine))).find((item) => !tried.has(item.id) && !claimed.has(item.id))
        if (offer === undefined) throw new Error(`vast.ai has no offer of ${describeMachine(machine)} at most $${machine.max_usd_per_hour} for each hour${last ? `. ${last}` : ''}`)
        tried.add(offer.id)
        claimed.add(offer.id)
        const endAt = now() + leaseEndMs
        try {
          lease.id = await options.api.create(offer.id, {
            image: machine.image,
            disk: machine.disk_gb,
            label: leaseLabel(options.runId, name, endAt),
            onstart: watchdogScript(leaseEndMs / 1000),
            runtype: 'ssh_direc ssh_proxy',
            env: {},
          })
        } catch (error) {
          // Someone else can rent the offer between the search and the create. Then the next offer goes. Any other
          // failure can come after vast.ai rented, so the lease fails, and the watchdog ends what vast.ai rented.
          if (!(error instanceof VastRefused)) throw error
          claimed.delete(offer.id)
          last = `The offer ${offer.id} was refused: ${errorMessage(error)}`
          options.log(`lease ${lease.tag}: ${last}`)
          continue
        }
        boots += 1
        lease.movedAt = now()
        lease.endsAt = endAt
        // Half the move time, so that a tick that comes a little early does not skip a move.
        lease.timer = setInterval(() => void reap(lease).then(() => move(lease)), moveMs / 2)
        lease.timer.unref()
        options.log(`lease ${lease.tag}: rented the vast.ai instance ${lease.id} of offer ${offer.id} at $${offer.dph_total.toFixed(3)} for each hour`)
        await options.api.attachSsh(lease.id, identity.publicKey)
        const box = await boot(lease, identity)
        if (box === null) {
          last = `The instance ${lease.id} did not answer over SSH in ${bootMs / 60_000} minutes`
          clearInterval(lease.timer)
          await options.api.destroy(lease.id)
          lease.id = undefined
          continue
        }
        lease.box = box
        await prepare(lease, box)
        checkReleased(lease)
        if (lease.state === 'ended') return
        lease.state = 'ready'
        worked = true
        bind(lease, undefined)
        options.log(`lease ${lease.tag}: ready`)
        return
      }
      throw new Error(`no offer started after ${boots} boots and ${tried.size} offers. ${last}`)
    } catch (error) {
      if (error instanceof ReleasedError) return void (await end(lease, 'because the pool was released while it started'))
      const reason = `the lease ${lease.tag} failed: ${errorMessage(error)}`
      await end(lease, reason)
      retryAt = now() + rentRetryMs
      // An outage of the host or of vast.ai must not use the attempts of the units, so only a pool that never had a
      // lease fails its starts.
      if (leases.length === 0 && !worked) broken = reason
    }
  }

  return {
    instance: machineInstance(machine),
    maxUnitMs: leaseMaxUnitMs,
    pollMs: leasePollMs,
    egress: false,
    async start(slot, unit) {
      if (unit.egress) throw new Error(`a lease has no host egress, so the job of ${slot} cannot start`)
      // A pool that never had a lease cannot give this machine: the setup of the run, not a failed unit (RD12).
      if (broken !== undefined) throw new SetupFailed(broken)
      const bound = slots.get(slot)
      const lease = bound?.state === 'ready' && (bound.job === undefined || bound.job === slot) ? bound : leases.find((item) => item.state === 'ready' && item.job === undefined)
      if (lease === undefined) {
        waiting.add(slot)
        // A lease that starts for an earlier fan-out ends at its next step, so it serves no slot of this one.
        const renting = leases.filter((item) => item.state === 'renting' && item.generation === generation).length
        if (renting < waiting.size && leases.length < machine.count && now() >= retryAt) {
          rented += 1
          const fresh: Lease = { tag: `${name}-${rented}`, state: 'renting', env: {}, movedAt: 0, started: now(), errors: 0, skewMs: 0, endsAt: 0, generation }
          leases.push(fresh)
          void rent(fresh)
        }
        return { full: true }
      }
      waiting.delete(slot)
      slots.set(slot, lease)
      bind(lease, slot)
      try {
        await move(lease)
        await stopJobs(lease)
        const started = await slotOf(lease, slot).start({ inputs: unit.inputs, argv: ['bash', '-c', unit.command], timeoutMs: unit.timeoutMs })
        lease.errors = 0
        return started
      } catch (error) {
        // The job can run after the error, so the lease stays on this slot until the kill of the fan-out ends the job.
        await failed(lease, error)
        throw error
      }
    },
    /**
     * A failed poll counts as a running job. The lease ends, and its job is missing, after errorLimit failures in a row
     * while the vast.ai API answers, because then the machine is lost. When the API does not answer either, the host
     * has lost its network: the job runs on, so the host waits until the end time, after which the watchdog ends it.
     */
    async poll(slot) {
      const lease = slots.get(slot)
      if (lease?.state !== 'ready') return { state: 'missing' }
      let state
      try {
        state = await slotOf(lease, slot).poll()
        lease.errors = 0
        lease.failingSince = undefined
      } catch (error) {
        lease.errors += 1
        lease.failingSince ??= now()
        let instance: VastInstance | null | undefined
        try {
          instance = await options.api.show(lease.id!)
          lease.answeredAt = now()
        } catch {
          // The API does not answer either: the host has lost its network.
        }
        if (instance === null) {
          await end(lease, 'because vast.ai has no such instance any more')
          return { state: 'missing' }
        }
        await move(lease)
        const lost = lease.errors >= errorLimit && (lease.answeredAt ?? 0) >= lease.failingSince
        if (lost || now() >= lease.endsAt) {
          await end(lease, `after ${lease.errors} failed polls: ${errorMessage(error)}`)
          return { state: 'missing' }
        }
        options.log(`lease ${lease.tag}: poll ${lease.errors} of ${slot} failed, so the job counts as running: ${errorMessage(error)}`)
        return { state: 'running' }
      }
      await move(lease)
      if (state.state !== 'running' && lease.job === slot) bind(lease, undefined)
      for (const other of [...leases]) await reap(other)
      return state
    },
    /** A lease that cannot stop its job ends, so that no second job shares its GPUs (MD6). */
    async kill(slot) {
      waiting.delete(slot)
      const lease = slots.get(slot)
      if (lease?.state !== 'ready') return
      try {
        await slotOf(lease, slot).kill()
        await stopJobs(lease)
      } catch (error) {
        return void (await end(lease, `because the kill of ${slot} failed: ${errorMessage(error)}`))
      }
      if (lease.job === slot) bind(lease, undefined)
    },
    async read(slot, path) {
      const lease = slots.get(slot)
      if (lease?.state !== 'ready') throw new Error(`the lease of the slot ${slot} ended`)
      await move(lease)
      try {
        return await slotOf(lease, slot).read(path)
      } catch (error) {
        await failed(lease, error)
        throw error
      }
    },
    /** After a fan-out, no job of the pool runs, so each lease ends, and a lease that starts ends when it is ready. */
    async release() {
      generation += 1
      broken = undefined
      retryAt = 0
      waiting.clear()
      // The offers of this fan-out can be rentable again after their leases end.
      claimed.clear()
      for (const lease of [...leases]) if (lease.state === 'ready') await end(lease, 'after the jobs of its fan-out')
    },
  }
}
