import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { containerBox } from '../src/cloudflare/box.ts'
import type { Box, BoxResult } from '../src/core/box.ts'
import type { ScanBoxes } from '../src/core/fanout.ts'
import type { MachineSpec } from '../src/core/machines.ts'
import { leaseEndMs, leaseIdleMs, offerQuery, parseLeaseLabel, rankOffers, vastLeases, watchdogScript } from '../src/node/leases.ts'
import { SetupFailed } from '../src/core/setup-check.ts'
import { sshBox } from '../src/node/ssh.ts'
import { VastRefused, type VastApi, type VastCreate, type VastInstance, type VastOffer } from '../src/node/vast.ts'
import { localContainer } from './support/container.ts'
import { tempDir, type TempOwner } from './support/temp.ts'

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes)
const gpu: MachineSpec = { provider: 'vast', type: 'RTX_4090', gpus: 1, count: 1, image: 'pytorch/pytorch', disk_gb: 40, max_usd_per_hour: 0.6 }
const offer = (id: number, usd: number): VastOffer => ({ id, dph_total: usd, gpu_name: 'RTX 4090', num_gpus: 1 })

/**
 * A vast.ai account in memory. An instance runs after `boot` looks at it ('never': it never runs). `offers` gives the
 * answer of each search, and the last one again. With `network.offline`, each search and each call of an instance
 * fails, as when the host has lost its network.
 */
function fakeVast(options: { offers?: VastOffer[][]; boot?: number | 'never'; instances?: VastInstance[]; refuse?: number[]; lose?: number[] } = {}) {
  const instances = new Map<number, VastInstance & { looks: number }>((options.instances ?? []).map((item) => [item.id, { ...item, looks: 0 }]))
  const searches = [...(options.offers ?? [[offer(7, 0.31), offer(8, 0.45)]])]
  const record = { queries: [] as Record<string, unknown>[], created: [] as { offer: number; body: VastCreate }[], labels: [] as [number, string][], destroyed: [] as number[], keys: [] as string[] }
  let next = 100
  const network = { offline: false }
  const reach = () => {
    if (network.offline) throw new Error('vast.ai GET /api/v0/instances/ failed: fetch failed')
  }
  const api: VastApi = {
    async offers(query) {
      if (network.offline) throw new Error('vast.ai GET /api/v0/bundles/ failed: fetch failed')
      record.queries.push(query)
      return (searches.length > 1 ? searches.shift() : searches[0]) ?? []
    },
    async create(offerId, body) {
      if (options.refuse?.includes(offerId)) throw new VastRefused(`vast.ai PUT /api/v0/asks/${offerId}/ answered HTTP 400: no_such_ask`)
      const id = next++
      instances.set(id, { id, label: body.label, actual_status: 'loading', looks: 0 })
      record.created.push({ offer: offerId, body })
      // A lost answer: vast.ai rented, and the host does not know it.
      if (options.lose?.includes(offerId)) throw new Error(`vast.ai PUT /api/v0/asks/${offerId}/ failed: fetch failed`)
      return id
    },
    async show(id) {
      reach()
      const instance = instances.get(id)
      if (!instance) return null
      instance.looks += 1
      if (options.boot !== 'never' && instance.looks > (options.boot ?? 1))
        Object.assign(instance, { actual_status: 'running', public_ipaddr: '203.0.113.9', ports: { '22/tcp': [{ HostPort: String(40_000 + id) }] }, ssh_host: 'ssh5.vast.ai', ssh_port: 20_000 + id })
      return { ...instance }
    },
    async list() {
      return [...instances.values()]
    },
    async label(id, label) {
      reach()
      record.labels.push([id, label])
      const instance = instances.get(id)
      if (instance) instance.label = label
    },
    async destroy(id) {
      reach()
      record.destroyed.push(id)
      instances.delete(id)
    },
    async attachSsh(_id, key) {
      record.keys.push(key)
    },
  }
  return { api, instances, record, network }
}

/** What the test changes on the machines of its leases. */
type LeaseState = { fail?: boolean; running?: boolean; unprepared?: boolean; skewMs?: number; envs?: Record<string, string>[] }

/**
 * The machine of a lease in a local directory: the commands of the box run here. The preparation needs root, so this
 * machine answers it with the PATH of this process, or with the failure of a watchdog that does not run (`unprepared`).
 * A job runs to its end at its start, without setsid, so that the test also runs on macOS. `fail` makes each job call
 * throw, as a lost machine does.
 */
function localLease(root: string, state: LeaseState, now: () => number): Box {
  const box = containerBox(localContainer(root), { inactivityMs: 60_000, onStart: () => {} })
  const jobs = new Map<string, BoxResult>()
  const check = () => {
    if (state.fail) throw new Error('ssh: connect to host 203.0.113.9 port 40100: Connection refused')
  }
  return {
    ...box,
    async exec(argv, options) {
      // The clock of the machine: the clock of the test, `skewMs` ahead.
      if (argv[0] === 'date') return { exit_code: 0, output: `${Math.floor((now() + (state.skewMs ?? 0)) / 1000)}\n` }
      if (argv[0] === 'bash' && argv[2]?.includes('useradd'))
        return state.unprepared ? { exit_code: 1, output: 'the watchdog did not read the label in 3 minutes' } : { exit_code: 0, output: `PATH=${process.env.PATH}\n` }
      return box.exec(argv, options)
    },
    async startJob(id, argv, { cwd, env }) {
      check()
      state.envs?.push(env)
      const result = spawnSync(argv[0] ?? '', argv.slice(1), { cwd: join(root, cwd), env, encoding: 'utf8' })
      jobs.set(id, { exit_code: result.status, output: `${result.stdout}${result.stderr}` })
    },
    async pollJob(id) {
      check()
      if (state.running) return { state: 'running' }
      const result = jobs.get(id)
      return result ? { state: 'done', result } : { state: 'missing' }
    },
    async killJob(id) {
      check()
      jobs.delete(id)
    },
  }
}

/** The leases of run-1 over a fake account and local machines, with a clock that each wait moves. */
function leases(t: TempOwner, vast: ReturnType<typeof fakeVast>, state: LeaseState = {}) {
  const dir = tempDir(t, 'factory-leases-')
  const clock = { now: 1_800_000_000_000 }
  const lines: string[] = []
  const targets: string[] = []
  const pool = vastLeases({
    runId: 'run-1',
    api: vast.api,
    identity: async () => ({ key: join(dir, 'key'), knownHosts: join(dir, 'known_hosts'), publicKey: 'ssh-ed25519 AAAAtest agent-factory lease' }),
    log: (line) => void lines.push(line),
    box: (target) => {
      targets.push(`${target.host}:${target.port}`)
      return localLease(join(dir, `machine-${target.port}`), state, () => clock.now)
    },
    now: () => clock.now,
    wait: async (ms) => {
      clock.now += ms
      await new Promise((resolve) => setImmediate(resolve))
    },
  })
  return { pool, clock, lines, targets }
}

const unit = (command: string) => ({ inputs: [{ path: 'in.txt', data: new TextEncoder().encode('input') }], command, timeoutMs: 60_000 })

/** Starts the unit until the pool has a lease for it, and gives the job. */
async function started(boxes: ScanBoxes, slot: string, job: ReturnType<typeof unit>): Promise<{ job: string }> {
  for (let tries = 0; tries < 2_000; tries++) {
    const result = await boxes.start(slot, job)
    if ('job' in result) return result
    await new Promise((resolve) => setImmediate(resolve))
  }
  throw new Error('the pool gave no lease')
}

test('leases: a pool rents the cheapest offer under its price, with the watchdog, the label and the key of the run, and runs a unit on it', async (t) => {
  const vast = fakeVast()
  const { pool, targets, lines } = leases(t, vast)
  const boxes = pool('gpu', { ...gpu, setup: 'true' })
  assert.equal(boxes.instance?.type, 'vast:1xRTX_4090')
  assert.equal(boxes.egress, false)
  // The first start rents in the background, and the fan-out waits.
  assert.deepEqual(await boxes.start('run-1-sweep/lane_0', unit('true')), { full: true })
  await started(boxes, 'run-1-sweep/lane_0', unit('cat in.txt > out.txt && echo \'{"outputs": {}}\''))
  const polled = await boxes.poll('run-1-sweep/lane_0')
  assert.equal(polled.state, 'done')
  assert.equal(polled.state === 'done' && polled.result.exit_code, 0)
  assert.equal(decode(await boxes.read('run-1-sweep/lane_0', 'out.txt')), 'input')
  const query = vast.record.queries[0]
  assert.deepEqual(query?.gpu_name, { eq: 'RTX 4090' })
  assert.deepEqual(query?.dph_total, { lte: 0.6 })
  assert.deepEqual(query?.order, [['dph_total', 'asc']])
  assert.equal(query?.cuda_max_good, undefined)
  assert.deepEqual(offerQuery({ ...gpu, cuda: 13 }).cuda_max_good, { gte: 13 })
  const created = vast.record.created[0]
  assert.equal(created?.offer, 7)
  assert.equal(created?.body.image, 'pytorch/pytorch')
  assert.equal(created?.body.runtype, 'ssh_direc ssh_proxy')
  assert.equal(parseLeaseLabel(created?.body.label)?.runId, 'run-1')
  assert.match(created?.body.onstart ?? '', /af-watchdog\.sh/)
  // The first end time of the file is on the clock of the machine.
  assert.match(created?.body.onstart ?? '', /"\$\(\( \$\(date \+%s\) \+ 1800 \)\)" > \/root\/af-end/)
  assert.deepEqual(vast.record.keys, ['ssh-ed25519 AAAAtest agent-factory lease'])
  // The direct SSH port answers, so the pool does not try the proxy.
  assert.deepEqual(targets, ['203.0.113.9:40100'])
  assert.ok(lines.some((line) => /rented the vast\.ai instance 100 of offer 7 at \$0\.310/.test(line)), lines.join('\n'))
  // A release gives the lease back, and the next start rents again.
  await boxes.release?.()
  assert.deepEqual(vast.record.destroyed, [100])
  assert.deepEqual(await boxes.start('run-1-sweep/lane_0', unit('true')), { full: true })
})

test('leases: a slot that waits rents one lease, however often it starts, and two slots rent two', async (t) => {
  const vast = fakeVast({ boot: 'never' })
  const { pool } = leases(t, vast)
  const boxes = pool('gpu', { ...gpu, count: 8 })
  for (let start = 0; start < 5; start++) assert.deepEqual(await boxes.start('p/lane_0', unit('true')), { full: true })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(vast.record.created.length, 1)
  assert.deepEqual(await boxes.start('p/lane_1', unit('true')), { full: true })
  assert.deepEqual(await boxes.start('p/lane_1', unit('true')), { full: true })
  for (let tries = 0; tries < 100 && vast.record.created.length < 2; tries++) await new Promise((resolve) => setImmediate(resolve))
  assert.equal(vast.record.created.length, 2)
  await boxes.release?.()
})

test('leases: a create whose answer is lost fails the lease, and asks for no second offer', async (t) => {
  const vast = fakeVast({ lose: [7] })
  const { pool } = leases(t, vast)
  const boxes = pool('gpu', gpu)
  let error: unknown
  for (let tries = 0; tries < 2_000 && error === undefined; tries++) {
    await boxes.start('p/lane_0', unit('true')).then(
      () => new Promise((resolve) => setImmediate(resolve)),
      (caught: unknown) => void (error = caught),
    )
  }
  assert.match(String(error), /the lease gpu-1 failed: .*fetch failed/)
  // The instance of the lost answer has the label and the watchdog of the run, so it ends at its end time.
  assert.deepEqual(vast.record.created.map((item) => item.offer), [7])
})

test('leases: two slots that wait at one time ask for two offers, and a lease of an earlier fan-out serves no new slot', async (t) => {
  const vast = fakeVast({ boot: 'never' })
  const { pool } = leases(t, vast)
  const boxes = pool('gpu', { ...gpu, count: 3 })
  assert.deepEqual(await boxes.start('p/lane_0', unit('true')), { full: true })
  assert.deepEqual(await boxes.start('p/lane_1', unit('true')), { full: true })
  for (let tries = 0; tries < 100 && vast.record.created.length < 2; tries++) await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(vast.record.created.map((item) => item.offer), [7, 8])
  // After a release, the two leases still boot, and the first slot of the next fan-out rents its own.
  await boxes.release?.()
  assert.deepEqual(await boxes.start('q/lane_0', unit('true')), { full: true })
  for (let tries = 0; tries < 100 && vast.record.created.length < 3; tries++) await new Promise((resolve) => setImmediate(resolve))
  assert.equal(vast.record.created.length, 3)
})

test('leases: an offer that vast.ai refuses at the create goes to the next offer', async (t) => {
  const vast = fakeVast({ refuse: [7] })
  const { pool, lines } = leases(t, vast)
  const boxes = pool('gpu', gpu)
  await started(boxes, 'p/lane_0', unit('true'))
  assert.deepEqual(vast.record.created.map((item) => item.offer), [8])
  assert.ok(lines.some((line) => /The offer 7 was refused: .*no_such_ask/.test(line)), lines.join('\n'))
})

test('leases: a CPU machine rents the lowest price for each core of any GPU, never a disk, and its jobs see no GPU', async (t) => {
  const cpu: MachineSpec = { provider: 'vast', gpus: 0, cpus: 16, ram_gb: 16, count: 1, image: 'ubuntu:24.04', disk_gb: 40, max_usd_per_hour: 0.2 }
  const query = offerQuery(cpu)
  assert.deepEqual(query.num_gpus, { gte: 1 })
  assert.equal(query.gpu_name, undefined)
  assert.deepEqual(query.cpu_cores_effective, { gte: 16 })
  assert.deepEqual(query.cpu_ram, { gte: 16 * 1024 })
  const offers: VastOffer[] = [
    { id: 1, dph_total: 0.011, num_gpus: 0, resource_type: 'disk', cpu_cores_effective: 256 },
    { id: 2, dph_total: 0.38, num_gpus: 1, gpu_name: 'RTX 4090', resource_type: 'gpu', cpu_cores_effective: 16 },
    { id: 3, dph_total: 0.11, num_gpus: 1, gpu_name: 'RTX 3070', resource_type: 'gpu', cpu_cores_effective: 36 },
    { id: 4, dph_total: 0.057, num_gpus: 1, gpu_name: 'GTX 1070', resource_type: 'gpu', cpu_cores_effective: 28 },
    { id: 5, dph_total: 0.022, num_gpus: 1, gpu_name: 'GTX 1060', resource_type: 'gpu', cpu_cores_effective: 12 },
    { id: 6, dph_total: 0.114, num_gpus: 1, gpu_name: 'Tesla T4', resource_type: 'gpu', cpu_cores_effective: 36 },
  ]
  // Per core: 4 ($0.0020), 3 ($0.0031), 6 ($0.0032), 2 ($0.0238). The disk and the offer of 12 cores do not count.
  assert.deepEqual(rankOffers(cpu, offers).map((item) => item.id), [4, 3, 6])
  assert.deepEqual(rankOffers(gpu, offers.filter((item) => item.id !== 2)).map((item) => item.id), [3, 4, 5, 6])
  const vast = fakeVast({ offers: [offers] })
  const state: LeaseState = { envs: [] }
  const boxes = leases(t, vast, state).pool('cpu', cpu)
  assert.equal(boxes.instance?.type, 'vast:cpu16')
  await started(boxes, 'p/lane_0', unit('true'))
  assert.deepEqual(vast.record.created.map((item) => item.offer), [4])
  assert.equal(state.envs?.[0]?.CUDA_VISIBLE_DEVICES, '')
})

test('leases: a pool with no offer fails each start with SetupFailed and the reason, and a release lets it rent again', async (t) => {
  const vast = fakeVast({ offers: [[offer(9, 0.9)]] })
  const { pool } = leases(t, vast)
  const boxes = pool('gpu', gpu)
  assert.deepEqual(await boxes.start('p/lane_0', unit('true')), { full: true })
  let error: unknown
  for (let tries = 0; tries < 2_000 && error === undefined; tries++) {
    await boxes.start('p/lane_0', unit('true')).catch((caught: unknown) => void (error = caught))
    await new Promise((resolve) => setImmediate(resolve))
  }
  assert.match(String(error), /the lease gpu-1 failed: vast\.ai has no offer of 1 x RTX_4090 at most \$0\.6 for each hour/)
  // The machine of the config is the setup of the run, not a result of a unit (RD12).
  assert.ok(error instanceof SetupFailed)
  assert.deepEqual(vast.record.created, [])
  await boxes.release?.()
  assert.deepEqual(await boxes.start('p/lane_0', unit('true')), { full: true })
})

test('leases: an instance that does not run in 20 minutes goes back, and the pool rents the next offer', async (t) => {
  const vast = fakeVast({ boot: 'never' })
  const { pool, clock, lines } = leases(t, vast)
  const boxes = pool('gpu', gpu)
  const start = clock.now
  assert.deepEqual(await boxes.start('p/lane_0', unit('true')), { full: true })
  for (let tries = 0; tries < 5_000 && vast.record.created.length < 2; tries++) await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(vast.record.created.map((item) => item.offer), [7, 8])
  assert.deepEqual(vast.record.destroyed, [100])
  assert.ok(clock.now - start >= 20 * 60_000)
  // While the instance boots, the host moves its end time.
  assert.ok(vast.record.labels.some(([id]) => id === 100))
  assert.ok(lines.some((line) => /rented the vast\.ai instance 101 of offer 8/.test(line)), lines.join('\n'))
})

test('leases: before the first lease, the pool destroys the leases of this run and each lease past its end time', async (t) => {
  const now = 1_800_000_000_000
  const label = (run: string, endMs: number) => `af-lease ${run} gpu end=${endMs / 1000}`
  const vast = fakeVast({
    instances: [
      { id: 1, label: label('run-1', now + leaseEndMs) },
      { id: 2, label: label('run-0', now - 1000) },
      { id: 3, label: label('run-2', now + leaseEndMs) },
      { id: 4, label: 'ecdsafail clean=abc' },
    ],
  })
  const { pool } = leases(t, vast)
  const boxes = pool('gpu', gpu)
  await started(boxes, 'p/lane_0', unit('true'))
  assert.deepEqual(vast.record.destroyed, [1, 2])
  assert.ok([3, 4].every((id) => vast.instances.has(id)))
})

test('leases: the end time moves while a job runs, and a failed poll counts as running until three in a row end the lease', async (t) => {
  const vast = fakeVast()
  // The clock of this machine is 11 minutes ahead, as on a vast.ai host of the live test.
  const state: LeaseState = { running: true, skewMs: 11 * 60_000 }
  const { pool, clock, lines } = leases(t, vast, state)
  const boxes = pool('gpu', gpu)
  await started(boxes, 'p/lane_0', unit('sleep 1'))
  const moves = vast.record.labels.length
  clock.now += 11 * 60_000
  assert.deepEqual(await boxes.poll('p/lane_0'), { state: 'running' })
  assert.equal(vast.record.labels.length, moves + 1)
  const endMs = parseLeaseLabel(vast.record.labels.at(-1)?.[1])?.endMs ?? 0
  assert.ok(Math.abs(endMs - (clock.now + leaseEndMs + 11 * 60_000)) <= 1000, String(endMs - clock.now))
  assert.ok(lines.some((line) => /the clock of the machine is 660 s off/.test(line)), lines.join('\n'))
  state.fail = true
  assert.deepEqual(await boxes.poll('p/lane_0'), { state: 'running' })
  assert.deepEqual(await boxes.poll('p/lane_0'), { state: 'running' })
  assert.deepEqual(vast.record.destroyed, [])
  assert.deepEqual(await boxes.poll('p/lane_0'), { state: 'missing' })
  assert.deepEqual(vast.record.destroyed, [100])
  assert.ok(lines.some((line) => /poll 2 of p\/lane_0 failed, so the job counts as running: .*Connection refused/.test(line)), lines.join('\n'))
})

test('leases: in the tail of a fan-out, a lease with no job for 5 minutes ends, and a lease with a job stays', async (t) => {
  const vast = fakeVast()
  const state: LeaseState = {}
  const { pool, clock } = leases(t, vast, state)
  const boxes = pool('gpu', { ...gpu, count: 2 })
  await started(boxes, 'p/lane_0', unit('true'))
  await started(boxes, 'p/lane_1', unit('true'))
  assert.equal((await boxes.poll('p/lane_0')).state, 'done')
  state.running = true
  clock.now += leaseIdleMs - 1000
  assert.deepEqual(await boxes.poll('p/lane_1'), { state: 'running' })
  assert.deepEqual(vast.record.destroyed, [])
  clock.now += 2000
  assert.deepEqual(await boxes.poll('p/lane_1'), { state: 'running' })
  assert.deepEqual(vast.record.destroyed, [100])
  assert.ok(vast.instances.has(101))
})

test('leases: when the host loses its network, a failed poll counts as running until the end time, and a job lives through a short outage', async (t) => {
  const vast = fakeVast()
  const state: LeaseState = { running: true }
  const { pool, clock } = leases(t, vast, state)
  const boxes = pool('gpu', gpu)
  await started(boxes, 'p/lane_0', unit('sleep 1'))
  // An outage of 20 minutes: SSH and the API fail, and the polls go on as running.
  state.fail = true
  vast.network.offline = true
  for (let poll = 0; poll < 5; poll++) {
    assert.deepEqual(await boxes.poll('p/lane_0'), { state: 'running' })
    clock.now += 4 * 60_000
  }
  // The network comes back before the end time: the job is still there, and the end time moves again.
  state.fail = false
  vast.network.offline = false
  const moves = vast.record.labels.length
  assert.deepEqual(await boxes.poll('p/lane_0'), { state: 'running' })
  assert.equal(vast.record.labels.length, moves + 1)
  // A second outage past the end time: the watchdog ends the lease, so the host ends it too.
  state.fail = true
  vast.network.offline = true
  clock.now += leaseEndMs + 60_000
  assert.deepEqual(await boxes.poll('p/lane_0'), { state: 'missing' })
})

test('leases: a pool that had a lease waits through a long outage: a failed rent fails no start, and the pool rents again after 5 minutes', async (t) => {
  const vast = fakeVast()
  const state: LeaseState = { running: true }
  const { pool, clock } = leases(t, vast, state)
  const boxes = pool('gpu', gpu)
  await started(boxes, 'p/lane_0', unit('sleep 1'))
  // An outage past the end time: the lease ends, and the rent for the next slot fails.
  state.fail = true
  vast.network.offline = true
  clock.now += leaseEndMs + 60_000
  assert.deepEqual(await boxes.poll('p/lane_0'), { state: 'missing' })
  for (let tries = 0; tries < 200; tries++) {
    assert.deepEqual(await boxes.start('p/p_2', unit('true')), { full: true })
    await new Promise((resolve) => setImmediate(resolve))
  }
  assert.deepEqual(vast.record.created.length, 1)
  // The network comes back. After the wait of a failed rent, the slot gets a new lease.
  state.fail = false
  vast.network.offline = false
  clock.now += 5 * 60_000
  await started(boxes, 'p/p_2', unit('true'))
  assert.deepEqual(vast.record.created.length, 2)
})

test('leases: a lease that cannot kill its job ends, and the next start rents a new lease, so the fan-out does not wait for ever', async (t) => {
  const vast = fakeVast()
  const state: LeaseState = { running: true }
  const { pool } = leases(t, vast, state)
  const boxes = pool('gpu', gpu)
  await started(boxes, 'p/lane_0', unit('sleep 1'))
  state.fail = true
  assert.deepEqual(await boxes.poll('p/lane_0'), { state: 'running' })
  await boxes.kill('p/lane_0')
  assert.deepEqual(vast.record.destroyed, [100])
  assert.deepEqual(await boxes.poll('p/lane_0'), { state: 'missing' })
  state.fail = false
  await started(boxes, 'p/p_2', unit('true'))
  assert.deepEqual(vast.record.created.length, 2)
})

test('leases: a start that fails keeps its lease until the kill, so no second job shares its GPUs', async (t) => {
  const vast = fakeVast()
  const state: LeaseState = {}
  const { pool } = leases(t, vast, state)
  const boxes = pool('gpu', gpu)
  await started(boxes, 'p/lane_0', unit('true'))
  assert.equal((await boxes.poll('p/lane_0')).state, 'done')
  state.fail = true
  await assert.rejects(boxes.start('p/lane_0', unit('true')), /Connection refused/)
  state.fail = false
  // The pool has one lease of count 1, and the failed start still holds it.
  assert.deepEqual(await boxes.start('p/lane_1', unit('true')), { full: true })
  await boxes.kill('p/lane_0')
  assert.ok('job' in (await boxes.start('p/lane_1', unit('true'))))
  assert.equal(vast.record.created.length, 1)
})

test('leases: a machine whose watchdog does not run goes back, and a lease that the pool releases while it boots ends', async (t) => {
  const unprepared = fakeVast()
  const { pool } = leases(t, unprepared, { unprepared: true })
  const boxes = pool('gpu', gpu)
  let error: unknown
  for (let tries = 0; tries < 2_000 && error === undefined; tries++) {
    await boxes.start('p/lane_0', unit('true')).then(
      () => new Promise((resolve) => setImmediate(resolve)),
      (caught: unknown) => void (error = caught),
    )
  }
  assert.match(String(error), /the preparation of the machine failed: the watchdog did not read the label/)
  assert.deepEqual(unprepared.record.destroyed, [100])
  const booting = fakeVast({ boot: 'never' })
  const second = leases(t, booting).pool('gpu', gpu)
  assert.deepEqual(await second.start('p/lane_0', unit('true')), { full: true })
  for (let tries = 0; tries < 100 && booting.record.created.length === 0; tries++) await new Promise((resolve) => setImmediate(resolve))
  await second.release?.()
  for (let tries = 0; tries < 100 && booting.record.destroyed.length === 0; tries++) await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(booting.record.destroyed, [100])
  assert.equal(booting.record.created.length, 1)
})

test('leases: a job on a lease with a user runs as that user, in the directory that the user owns', async () => {
  const remotes: string[] = []
  const box = sshBox(
    async (remote) => {
      remotes.push(remote)
      return { code: 0, output: '' }
    },
    { root: '/work', user: 'job' },
  )
  await box.exec(['printf', "it's"], { cwd: 'scan/p/s', env: { HOME: '/home/job', PATH: '/usr/bin' }, timeoutMs: 5_000 })
  assert.equal(remotes[0], "mkdir -p -- '/work' && cd -- '/work/scan/p/s' && exec env -i 'HOME=/home/job' 'PATH=/usr/bin' timeout -k 10 5 'printf' 'it'\\''s'")
  await box.startJob('job-1', ['bash', '-c', 'nb unit'], { cwd: 'scan/p/s', env: { HOME: '/home/job' }, timeoutMs: 60_000 })
  assert.match(remotes[1] ?? '', /cd -- '\/work\/scan\/p\/s' && exec env -i 'HOME=\/home\/job' timeout -k 10 60 'chown' '-R' 'job:job' '--' '\.'$/)
  assert.match(remotes[2] ?? '', /'setpriv' '--reuid=job' '--regid=job' '--init-groups' '--' 'bash' '-c' 'nb unit'$/)
})

/** Runs the loop of the watchdog with a fake curl that answers with `label`, until `done` exists or it has run `looks` times. */
async function watchdog(t: TempOwner, label: string, looks: number): Promise<{ deleted: boolean; gets: number }> {
  const dir = tempDir(t, 'factory-watchdog-')
  const loop = /<<'WATCHDOG'\n([\s\S]*?)\nWATCHDOG/.exec(watchdogScript(leaseEndMs / 1000))?.[1]
  assert.ok(loop)
  const curl = join(dir, 'curl')
  writeFileSync(
    curl,
    [
      '#!/bin/bash',
      `case "$*" in *DELETE*) touch "${dir}/deleted"; exit 0 ;; esac`,
      `echo get >> "${dir}/gets"`,
      `[ "$(wc -l < "${dir}/gets")" -ge ${looks} ] && touch "${dir}/done"`,
      `printf '%s' '{"instances": {"id": 5, "label": "${label}", "actual_status": "running"}}'`,
    ].join('\n'),
  )
  chmodSync(curl, 0o755)
  const child = spawn('bash', ['-c', loop], { env: { PATH: `${dir}:${process.env.PATH}`, CONTAINER_API_KEY: 'k', CONTAINER_ID: '5', AF_WATCHDOG_SECONDS: '0' }, stdio: 'ignore' })
  t.after(() => child.kill('SIGKILL'))
  for (let tries = 0; tries < 400 && !existsSync(join(dir, 'deleted')) && !existsSync(join(dir, 'done')); tries++) await new Promise((resolve) => setTimeout(resolve, 25))
  child.kill('SIGKILL')
  return { deleted: existsSync(join(dir, 'deleted')), gets: existsSync(join(dir, 'gets')) ? readFileSync(join(dir, 'gets'), 'utf8').trim().split('\n').length : 0 }
}

test('leases: the watchdog destroys its instance after the end time of its label, and not before', async (t) => {
  const past = Math.floor(Date.now() / 1000) - 60
  const future = Math.floor(Date.now() / 1000) + 3600
  assert.equal((await watchdog(t, `af-lease run-1 gpu end=${past}`, 50)).deleted, true)
  const kept = await watchdog(t, `af-lease run-1 gpu end=${future}`, 3)
  assert.equal(kept.deleted, false)
  assert.ok(kept.gets >= 3)
})
