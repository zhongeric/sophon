import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseRepoConfig } from '../src/core/checks.ts'
import type { ScanBoxes } from '../src/core/fanout.ts'
import { describeMachine, machineInstance, researchPools, type LeasePool, type MachineSpec } from '../src/core/machines.ts'
import type { ResearchConfig } from '../src/core/research.ts'
import { StopError } from '../src/core/stop.ts'
import { machineCostOf } from '../src/core/usage.ts'
import { fanOutConfig, sweepConfig } from './support/research.ts'

const source = '.agent-factory.json on main'
const gpu = { provider: 'vast', type: 'RTX_4090', image: 'pytorch/pytorch:2.5.1-cuda12.4-cudnn9-runtime', max_usd_per_hour: 0.6 }
const research = (patch: Record<string, unknown>) => parseRepoConfig(JSON.stringify({ stack: 'Python', research: { ...sweepConfig(), ...fanOutConfig, sweep: sweepConfig().sweep, ...patch } }), source).research

function rejects(patch: Record<string, unknown>, key: string, problem: RegExp) {
  assert.throws(
    () => research(patch),
    (error: unknown) => {
      assert.ok(error instanceof StopError, String(error))
      assert.ok(error.message.startsWith(`${source}: ${key} `), error.message)
      assert.match(error.message, problem)
      return true
    },
  )
}

test('research.machines fills in the defaults, and the campaign field reads the same shape', () => {
  const expected: MachineSpec = { provider: 'vast', type: 'RTX_4090', gpus: 1, count: 1, image: gpu.image, disk_gb: 40, max_usd_per_hour: 0.6 }
  assert.deepEqual(research({ machines: { gpu } })?.machines, { gpu: expected })
  const campaign = parseRepoConfig(
    JSON.stringify({
      stack: 'Python',
      campaign: {
        artifact: ['circuit/'],
        evaluator: ['eval/'],
        objective: { name: 'qubits', goal: 'min', margin: 1 },
        gates: ['check:build'],
        tiers: [{ name: 'screen', command: 'q {seed}' }, { name: 'accept', command: 'a {seed}', machine: 'gpu' }],
        machines: { gpu: { ...gpu, gpus: 8, count: 2, setup: 'pip install numpy', expected_hours: 2 } },
      },
    }),
    source,
  ).campaign
  assert.deepEqual(campaign?.machines, { gpu: { ...expected, gpus: 8, count: 2, setup: 'pip install numpy', expected_hours: 2 } })
})

test('research.machines refuses an unknown provider, a bad GPU name, a bad image and a missing price', () => {
  rejects({ machines: [] }, 'research.machines', /must be an object/)
  rejects({ machines: { 'g p u': gpu } }, 'research.machines["g p u"]', /letters, digits/)
  rejects({ machines: { gpu: { ...gpu, provider: 'runpod' } } }, 'research.machines["gpu"].provider', /must be one of vast/)
  rejects({ machines: { gpu: { ...gpu, type: 'RTX 4090; rm -rf /' } } }, 'research.machines["gpu"].type', /GPU name of an offer/)
  rejects({ machines: { gpu: { ...gpu, image: 'my image' } } }, 'research.machines["gpu"].image', /without spaces/)
  rejects({ machines: { gpu: { ...gpu, max_usd_per_hour: undefined } } }, 'research.machines["gpu"].max_usd_per_hour', /more than 0/)
  rejects({ machines: { gpu: { ...gpu, gpus: 1.5 } } }, 'research.machines["gpu"].gpus', /integer of 0 or more/)
  rejects({ machines: { gpu: { ...gpu, setup: 'pip install {pkg}' } } }, 'research.machines["gpu"].setup', /permits no placeholder/)
  rejects({ machines: { gpu: { ...gpu, region: 'eu' } } }, 'research.machines["gpu"].region', /not a known key/)
  rejects({ machines: { gpu: { ...gpu, cuda: 0 } } }, 'research.machines["gpu"].cuda', /more than 0/)
  assert.equal(research({ machines: { gpu: { ...gpu, cuda: 13 } } })?.machines?.gpu?.cuda, 13)
})

test('research.placement names a machine, and each group needs its commands', () => {
  assert.deepEqual(research({ machines: { gpu }, placement: { sweep: 'gpu', unit: 'gpu' } })?.placement, { unit: 'gpu', sweep: 'gpu' })
  rejects({ machines: { gpu }, placement: { sweep: 'tpu' } }, 'research.placement.sweep', /names no machine of research.machines: "tpu"/)
  rejects({ placement: { unit: 'gpu' } }, 'research.placement.unit', /names no machine/)
  rejects({ machines: { gpu }, placement: { fetch: 'gpu' } }, 'research.placement.fetch', /not a known key/)
  const noSweep = { ...fanOutConfig, machines: { gpu }, placement: { sweep: 'gpu' } }
  assert.throws(() => parseRepoConfig(JSON.stringify({ stack: 'Python', research: noSweep }), source), /research.placement.sweep places the stage 7 units, but the config has no research.sweep/)
  const noFanOut = { ...sweepConfig(), machines: { gpu }, placement: { unit: 'gpu' } }
  assert.throws(() => parseRepoConfig(JSON.stringify({ stack: 'Python', research: noFanOut }), source), /research.placement.unit places the stage 6 units, but research.commands has no plan, fetch, unit and merge/)
})

const pool = (name: string): ScanBoxes => ({
  instance: { type: name },
  maxUnitMs: 1,
  pollMs: 1,
  start: async () => ({ full: true }),
  poll: async () => ({ state: 'missing' }),
  kill: async () => {},
  read: async () => new Uint8Array(),
})

test('the pools of a research run: the platform pool by default, and one lease pool for each placed machine', () => {
  const platform = pool('platform')
  const config = research({ machines: { gpu, big: { ...gpu, gpus: 8 } }, placement: { unit: 'gpu', sweep: 'gpu' } }) as ResearchConfig
  const made: string[] = []
  const vast: LeasePool = (name, machine) => {
    made.push(name)
    return pool(`${name} ${machine.gpus}`)
  }
  const placed = researchPools(config, platform, { vast })
  // One pool for both groups, and none for a machine without a placement.
  assert.deepEqual(made, ['gpu'])
  assert.equal(placed.unit, placed.sweep)
  assert.equal(placed.unit?.instance?.type, 'gpu 1')
  assert.deepEqual(placed.leases(), [placed.unit])
  // A plan can name a machine that the placement does not: the pool comes at that call, one time.
  const big = placed.machine('big')
  assert.equal(typeof big === 'string' ? big : big.instance?.type, 'big 8')
  assert.equal(placed.machine('big'), big)
  assert.deepEqual(made, ['gpu', 'big'])
  assert.equal(placed.machine('tpu'), 'the plan names no machine of research.machines: tpu')
  const plain = researchPools(research({}) as ResearchConfig, platform, { vast })
  assert.equal(plain.unit, platform)
  assert.equal(plain.sweep, platform)
  assert.deepEqual(plain.leases(), [])
  assert.match(String(researchPools(research({ machines: { gpu } }) as ResearchConfig, platform, {}).machine('gpu')), /a vast lease, but this platform has no vast leases/)
  assert.throws(() => researchPools(config, platform, {}), (error: unknown) => error instanceof StopError && /a vast lease, but this platform has no vast leases/.test(error.message))
})

test('a CPU machine has gpus 0 and cpus, and no GPU name or CUDA version', () => {
  const cpu = { provider: 'vast', gpus: 0, cpus: 32, image: 'ubuntu:24.04', max_usd_per_hour: 0.15 }
  const parsed = research({ machines: { cpu: { ...cpu, ram_gb: 32 } } })?.machines?.cpu
  assert.deepEqual(parsed, { provider: 'vast', gpus: 0, cpus: 32, ram_gb: 32, count: 1, image: 'ubuntu:24.04', disk_gb: 40, max_usd_per_hour: 0.15 })
  assert.ok(parsed)
  assert.equal(machineInstance(parsed).type, 'vast:cpu32')
  assert.equal(machineInstance(parsed).vcpu, 32)
  assert.equal(describeMachine(parsed), 'a CPU machine of 32 or more cores')
  rejects({ machines: { cpu: { ...cpu, cpus: undefined } } }, 'research.machines["cpu"].cpus', /necessary for a machine with gpus 0/)
  rejects({ machines: { cpu: { ...cpu, type: 'RTX_4090' } } }, 'research.machines["cpu"].type', /a machine with gpus 0 has no GPU/)
  rejects({ machines: { cpu: { ...cpu, cuda: 13 } } }, 'research.machines["cpu"].cuda', /needs a GPU/)
  rejects({ machines: { cpu: { ...cpu, gpus: -1 } } }, 'research.machines["cpu"].gpus', /0 or more/)
  rejects({ machines: { gpu: { ...gpu, type: undefined } } }, 'research.machines["gpu"].type', /non-empty string/)
})

test('a lease meters as provider:GPUsxGPU, at MACHINE_PRICES or else at its highest price', () => {
  const instance = machineInstance({ provider: 'vast', type: 'RTX_4090', gpus: 2, count: 1, image: 'i', disk_gb: 40, max_usd_per_hour: 0.8 })
  assert.equal(instance.type, 'vast:2xRTX_4090')
  const rows = [{ step: 'unit', instance, seconds: 1800 }]
  assert.deepEqual(machineCostOf(rows, {}), { usd: 0.4, unpriced: [] })
  assert.deepEqual(machineCostOf(rows, { 'vast:2xRTX_4090': 0.5 }), { usd: 0.25, unpriced: [] })
})
