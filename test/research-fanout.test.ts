import assert from 'node:assert/strict'
import { symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { ScanBoxes } from '../src/core/fanout.ts'
import type { Ledger } from '../src/core/ledger.ts'
import { machineInstance } from '../src/core/machines.ts'
import { runDomainCommand } from '../src/core/research-commands.ts'
import { research } from '../src/core/workflows/research.ts'
import { git } from '../src/node/git.ts'
import { nodeResearch } from '../src/node/platform.ts'
import { fakePulls } from './support/develop.ts'
import { credentials, memoryChannel, module } from './support/fixture.ts'
import { archive, fanOutConfig, notebook, prices, researchInput, researchScript, runResearch, sweepConfig } from './support/research.ts'
import { scriptedDispatch, type Turn } from './support/scripted-model.ts'
import { tempDir, type TempOwner } from './support/temp.ts'

const runsDir = (t: TempOwner) => tempDir(t, 'factory-fanout-runs-')
const config = { checks: { smoke: 'true' }, research: fanOutConfig }

type Round = { head: string; pass: boolean; reason?: string; outputs: Record<string, string>; fanout?: { retries: number; fetch: string[]; units: { id: string; status: string; attempts: number }[] } }

/** The local scan boxes, but the first poll of the first attempt of inject-2 kills the job and tells that the box lost it. */
function losing(local: ScanBoxes): ScanBoxes {
  let first: string | undefined
  let lost = false
  return {
    ...local,
    pollMs: 20,
    async start(slot, unit) {
      if (first === undefined && unit.command.endsWith("'inject-2'")) first = slot
      return local.start(slot, unit)
    },
    async poll(slot) {
      if (lost || slot !== first) return local.poll(slot)
      lost = true
      await local.kill(slot)
      return { state: 'missing' }
    },
  }
}

const calibrations = (ledger: Ledger): Round[] => {
  const rounds: Round[] = []
  for (let round = 1; ; round++) {
    const recorded = ledger.get<{ result: Round }>(`step:calibrate.hyp-001.${round}`)
    if (!recorded) return rounds
    rounds.push(recorded.result)
  }
}

test('research fan-out: a lost unit starts again, and merge gets the fetch outputs and gives the hashes of known and inject', { timeout: 300_000 }, async (t) => {
  const { repo, base } = notebook({ config })
  const { channel, notices } = memoryChannel({ pick: '/answer\nQ1: a' })
  const { result, deps } = await runResearch(repo, runsDir(t), researchInput(base, 'f1'), { channel, dispatch: scriptedDispatch(researchScript(), []), scanBoxes: losing })
  assert.equal(result.status, 'ready', result.report)
  const rounds = calibrations(deps.ledger)
  assert.equal(rounds[0]?.fanout?.retries, 1)
  assert.deepEqual(rounds[0]?.fanout?.units.filter((unit) => unit.status === 'failed'), [])
  assert.deepEqual(rounds[0]?.fanout?.units.map((unit) => [unit.id, unit.attempts]), [['known', 1], ['inject-1', 1], ['inject-2', 2]])
  const final = rounds.at(-1)
  assert.equal(final?.pass, true)
  // One known and one inject of the same notebook on a clean checkout of the same head give the same files.
  const [frozen] = deps.ledger.get<{ path: string }[]>('frozen') ?? []
  assert.ok(final && frozen)
  const box = await deps.cleanBox(final.head, 'check')
  const known = await runDomainCommand(deps.config, box, 'known', frozen.path)
  const inject = await runDomainCommand(deps.config, box, 'inject', frozen.path)
  assert.deepEqual(final.outputs, { ...known.json?.outputs, ...inject.json?.outputs })
  assert.match(result.report, /- Calibration round 1 at [0-9a-f]{12}: FAIL[^\n]*\n {2}- Fan-out: plan output [0-9a-f]{64}, 3 units, 1 retries, no failed unit/)
  assert.match(result.report, /\| calibrate\.hyp-001\.1\.plan \| local \|/)
  assert.match(result.report, /\| calibrate\.hyp-001\.1\.merge \| local \|/)
  assert.match(result.report, /\| unit\.hyp-001\.1\.inject-2\.2 \| local \|/)
  assert.ok(notices.some((text) => /, has 3 units of 180 expected seconds\.$/.test(text)), notices.join('\n'))
})

test('research fan-out: research.placement.unit runs the units on the lease pool, meters them at its price and releases it after each round', { timeout: 300_000 }, async (t) => {
  const machines = { gpu: { provider: 'vast', type: 'RTX_4090', image: 'pytorch/pytorch', max_usd_per_hour: 0.72 } }
  const { repo, base } = notebook({ config: { ...config, research: { ...fanOutConfig, machines, placement: { unit: 'gpu' } } } })
  const { channel } = memoryChannel({ pick: '/answer\nQ1: a' })
  const leased: string[] = []
  const platform: string[] = []
  let releases = 0
  const { result, deps } = await runResearch(repo, runsDir(t), researchInput(base, 'f5'), {
    channel,
    dispatch: scriptedDispatch(researchScript(), []),
    // The lease pool runs its units on the local machine, as a lease of the RTX 4090 kind.
    leases: (local) => ({
      vast: (name, machine) => ({
        ...local,
        instance: machineInstance(machine),
        start: (slot, unit) => {
          leased.push(`${name} ${slot}`)
          return local.start(slot, unit)
        },
        release: async () => void (releases += 1),
      }),
    }),
    scanBoxes: (local) => ({
      ...local,
      start: (slot, unit) => {
        platform.push(slot)
        return local.start(slot, unit)
      },
    }),
  })
  assert.equal(result.status, 'ready', result.report)
  const rounds = calibrations(deps.ledger)
  assert.ok(leased.length >= 3 && leased.every((start) => start.startsWith('gpu ')), leased.join('\n'))
  assert.deepEqual(platform, [])
  assert.equal(releases, rounds.length)
  // 0.72 USD for each hour of the highest price, without MACHINE_PRICES.
  assert.match(result.report, /\| unit\.hyp-001\.1\.known\.1 \| vast:1xRTX_4090 \| \d+ \| \$\d/)
})

test('research fan-out: a plan that names a CPU machine runs its units there and not on the placed GPU machine', { timeout: 300_000 }, async (t) => {
  const machines = {
    gpu: { provider: 'vast', type: 'RTX_4090', image: 'pytorch/pytorch', max_usd_per_hour: 0.72 },
    cpu: { provider: 'vast', gpus: 0, cpus: 32, image: 'ubuntu:24.04', max_usd_per_hour: 0.15 },
  }
  const { repo, base } = notebook({ config: { ...config, research: { ...fanOutConfig, machines, placement: { unit: 'gpu' } } }, committed: { 'research/plan-machine': 'cpu' } })
  const { channel, notices } = memoryChannel({ pick: '/answer\nQ1: a' })
  const leased: string[] = []
  const { result } = await runResearch(repo, runsDir(t), researchInput(base, 'f6'), {
    channel,
    dispatch: scriptedDispatch(researchScript(), []),
    leases: (local) => ({
      vast: (name, machine) => ({
        ...local,
        instance: machineInstance(machine),
        start: (slot, unit) => {
          leased.push(name)
          return local.start(slot, unit)
        },
      }),
    }),
  })
  assert.equal(result.status, 'ready', result.report)
  assert.ok(leased.length >= 3 && leased.every((name) => name === 'cpu'), leased.join(', '))
  assert.match(result.report, /\| unit\.hyp-001\.1\.known\.1 \| vast:cpu32 \|/)
  assert.ok(notices.some((text) => / expected seconds on cpu\.$/.test(text)), notices.join('\n'))
})

test('research fan-out: a plan that names a machine that the platform cannot give fails the round before a fetch', { timeout: 300_000 }, async (t) => {
  const { repo, base } = notebook({ config, committed: { 'research/plan-machine': 'tpu' } })
  const { channel } = memoryChannel({ pick: '/answer\nQ1: a' })
  const { deps } = await runResearch(repo, runsDir(t), researchInput(base, 'f7'), { channel, dispatch: scriptedDispatch(researchScript(), []) })
  const [first] = calibrations(deps.ledger)
  assert.equal(first?.pass, false)
  assert.equal(first?.reason, 'plan: the plan names no machine of research.machines: tpu')
  assert.deepEqual(first?.fanout?.fetch, [])
})

test('research fan-out: a fetch output at the path of a commit file replaces it at merge', { timeout: 300_000 }, async (t) => {
  const { repo, base } = notebook({ config, committed: { 'runs/hyp-001/data/field-a.manifest.json': 'stale' } })
  const { channel } = memoryChannel({ pick: '/answer\nQ1: a' })
  const { result, deps } = await runResearch(repo, runsDir(t), researchInput(base, 'f4'), { channel, dispatch: scriptedDispatch(researchScript(), []) })
  assert.equal(result.status, 'ready', result.report)
  assert.equal(calibrations(deps.ledger).at(-1)?.pass, true)
})

for (const scenario of [
  { name: 'calibration', research: fanOutConfig, alias: 'runs/hyp-001/data/field-a.manifest.json' },
  { name: 'sweep', research: sweepConfig(), alias: 'data/field-000.txt' },
]) {
  test(`research fan-out: ${scenario.name} merge replaces a committed file alias without writing through it`, { timeout: 300_000 }, async (t) => {
    const original = join(scenario.alias, '..', 'stale.txt')
    const { repo } = notebook({ config: { checks: { smoke: 'true' }, research: scenario.research }, committed: { [original]: 'stale' } })
    symlinkSync('stale.txt', join(repo, scenario.alias))
    await git(repo, 'add', '--', scenario.alias)
    await git(repo, 'commit', '-m', 'file alias')
    const base = (await git(repo, 'rev-parse', 'HEAD')).trim()
    const { channel } = memoryChannel({ pick: '/answer\nQ1: a' })
    const { result, deps } = await runResearch(repo, runsDir(t), researchInput(base, `alias-${scenario.name}`), { channel, dispatch: scriptedDispatch(researchScript(), []) })
    assert.equal(result.status, 'ready', result.report)
    assert.equal(calibrations(deps.ledger).at(-1)?.pass, true)

    const data = new TextEncoder().encode('replacement')
    const box = await deps.cleanBox(base, 'check-alias', [{ path: scenario.alias, data }])
    assert.deepEqual(await box.read(scenario.alias), data)
    assert.deepEqual(await box.read(original), new TextEncoder().encode('stale'))
    assert.equal((await box.run(`test ! -L '${scenario.alias}'`, { env: [], timeoutMs: 10_000 })).exit_code, 0)
    await assert.rejects(deps.cleanBox(base, 'check-parent', [{ path: `${scenario.alias}/child`, data }]), /goes through the symlink/)
  })
}

test('research fan-out: a budget runs past intake and counts only the model cost, with no compute cost in the cap question or the notices', { timeout: 120_000 }, async (t) => {
  const { repo, base } = notebook({ config })
  const input = researchInput(base, 'f2', { budget: 40 })
  const { channel, notices, posted } = memoryChannel({ pick: '/answer\nQ1: None' })
  const turns: Turn[] = []
  const { result } = await runResearch(repo, runsDir(t), input, { channel, dispatch: scriptedDispatch(researchScript(), turns) })
  // The run goes past intake to the pick, where the user picks no hypothesis.
  assert.equal(result.status, 'stopped', result.report)
  assert.ok(turns.some((turn) => turn.role === 'surveyor'))
  const cap = posted.find((post) => post.batch === 'intake')?.questions.find((question) => question.rule === 'spend')
  assert.ok(cap)
  assert.doesNotMatch(cap.why, /container.prices?|compute cost/i)
  assert.ok(!notices.some((text) => /container.prices?|compute cost/i.test(text)), notices.join('\n'))
})

test('research fan-out: with MACHINE_PRICES, the report gives the USD of each metered command on a run box (C0.1)', { timeout: 300_000 }, async (t) => {
  const { repo, base } = notebook({ config })
  const input = researchInput(base, 'f4')
  const { channel } = memoryChannel({ pick: '/answer\nQ1: a' })
  const deps = await nodeResearch({
    channel,
    credentials,
    dispatch: scriptedDispatch(researchScript(), []),
    env: { ARCHIVE_TOKEN: 'token-1' },
    fetch: archive().fetch,
    input,
    log: () => {},
    module,
    prices,
    pulls: fakePulls().pulls,
    repo,
    reviewChannel: async () => memoryChannel().channel,
    runsDir: runsDir(t),
  })
  const standard4 = { type: 'standard-4', vcpu: 4, gib: 12 }
  const result = await research(input, { ...deps, compute: { runBox: standard4 }, machinePrices: { 'standard-4': 0.36 } })
  assert.equal(result.status, 'ready', result.report)
  assert.match(result.report, /^\| Step \| Instance \| Seconds \| USD \|$/m)
  assert.match(result.report, /^\| calibrate\.hyp-001\.1\.plan \| standard-4 \| \d+ \| \$\d+\.\d{2,4} \|$/m)
  assert.match(result.report, /^\| \*\*Total\*\* \| {2}\| \d+ \| \$\d+\.\d{2,4} \|$/m)
})

test('research fan-out: a plan that runs again on a new copy adds its seconds to the compute meter', { timeout: 300_000 }, async (t) => {
  const { repo, base } = notebook({ config })
  const runs = runsDir(t)
  const input = researchInput(base, 'f3')
  const { channel } = memoryChannel({ pick: '/answer\nQ1: a' })
  const deps = await nodeResearch({
    channel,
    credentials,
    dispatch: scriptedDispatch(researchScript(), []),
    env: { ARCHIVE_TOKEN: 'token-1' },
    fetch: archive().fetch,
    input,
    log: () => {},
    module,
    prices,
    pulls: fakePulls().pulls,
    repo,
    reviewChannel: async () => memoryChannel().channel,
    runsDir: runs,
  })
  // The first fetch stops the call after plan finished, so the plan step is not recorded and runs again on resume.
  let stopped = false
  const cleanBox = deps.cleanBox
  deps.cleanBox = async (commit, key, files) => {
    const box = await cleanBox(commit, key, files)
    return {
      ...box,
      async run(command, options) {
        if (!stopped && command.includes(' fetch ')) {
          stopped = true
          throw new Error('interrupted after plan')
        }
        return box.run(command, options)
      },
    }
  }
  await assert.rejects(research(input, deps), /interrupted after plan/)
  const { result, deps: resumed } = await runResearch(repo, runs, input, { channel, dispatch: scriptedDispatch(researchScript(), []) })
  assert.equal(result.status, 'ready', result.report)
  const entries = Object.values(resumed.ledger.get<{ entries: Record<string, { step: string; endedAt?: number }> }>('compute')?.entries ?? {})
  const plans = entries.filter((entry) => entry.step === 'calibrate.hyp-001.1.plan')
  assert.equal(plans.length, 2)
  assert.ok(plans.every((entry) => entry.endedAt !== undefined))
})
