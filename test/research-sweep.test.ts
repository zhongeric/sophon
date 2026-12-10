import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { test } from 'node:test'
import type { RepoConfig } from '../src/core/checks.ts'
import type { InputFile, ScanBoxes } from '../src/core/fanout.ts'
import type { Plan } from '../src/core/research-commands.ts'
import type { ResearchConfig } from '../src/core/research.ts'
import { runSweep, type SweepBox, type SweepContext } from '../src/core/research-sweep.ts'
import { SetupFailed } from '../src/core/setup-check.ts'
import { StopError } from '../src/core/stop.ts'
import { research as researchRun } from '../src/core/workflows/research.ts'
import { nodeResearch } from '../src/node/platform.ts'
import { memoryArtifacts } from './support/artifacts.ts'
import { fakePulls } from './support/develop.ts'
import { credentials, memoryChannel, module } from './support/fixture.ts'
import { memoryLedger } from './support/ledger.ts'
import { archive, memoryData, notebook, prices, researchInput, researchScript, sweepConfig } from './support/research.ts'
import { scriptedDispatch, type Turn } from './support/scripted-model.ts'
import { tempDir, type TempOwner } from './support/temp.ts'

const research: ResearchConfig = {
  egress: ['archive.example.org'],
  holdout: 'research/holdout.json',
  lenses: { survey: ['literature'], skeptic: ['systematics'] },
  guides: 'research/guides',
  checklist: 'research/checklist.md',
  prereg_sections: ['Known set'],
  commands: { known: 'nb known {prereg}', inject: 'nb inject {prereg}', evaluate: 'nb evaluate {prereg}', reproduce: 'nb reproduce {prereg}' },
  sweep: { plan: 'nb plan {prereg}', fetch: 'nb fetch {prereg} {target}', unit: 'nb unit {prereg} {unit}', merge: 'nb merge {prereg} {units}', fetch_rate: 5, fetch_parallel: 2 },
}
const config: RepoConfig = { stack: 'Python', checks: {}, research }
const bytes = (text: string) => new TextEncoder().encode(text)
const decode = (data: Uint8Array) => new TextDecoder().decode(data)
const sha = (text: string) => createHash('sha256').update(text).digest('hex')

/** What each attempt of a job does: it passes, exits with code 2, or prints a negative tls_passes. */
type Kind = 'ok' | 'exit' | 'bad-passes'

/**
 * Scan boxes in memory. A fetch writes data/<target>.txt with the text of data(target). A unit writes candidate.txt
 * with its ID and the data of its inputs, and prints tls_passes 1. kinds gives the attempts of a target or a unit.
 */
function fakeBoxes(kinds: Record<string, Kind[]> = {}, data = (target: string) => 'data of ' + target) {
  const started: { slot: string; name: string; egress: boolean; inputs: string[] }[] = []
  const results = new Map<string, { exitCode: number; output: string; files: Map<string, Uint8Array> }>()
  const boxes: ScanBoxes = {
    instance: null,
    maxUnitMs: 60_000,
    pollMs: 1,
    egress: true,
    async start(slot, job) {
      const name = /'([^']*)'$/.exec(job.command)?.[1] ?? ''
      started.push({ slot, name, egress: job.egress === true, inputs: job.inputs.map((file) => file.path) })
      const kind = kinds[name]?.shift() ?? 'ok'
      const files = new Map<string, Uint8Array>()
      let json: Record<string, unknown>
      if (job.command.startsWith('nb fetch ')) {
        const path = 'data/' + name + '.txt'
        files.set(path, bytes(data(name)))
        json = { outputs: { [path]: sha(data(name)) } }
      } else {
        const text = name + ': ' + job.inputs.filter((file) => file.path.startsWith('data/')).map((file) => decode(file.data)).join(', ')
        files.set('candidate.txt', bytes(text))
        json = { outputs: { 'candidate.txt': sha(text) }, tls_passes: kind === 'bad-passes' ? -1 : 1 }
      }
      results.set(slot, kind === 'exit' ? { exitCode: 2, output: 'failed\n', files } : { exitCode: 0, output: JSON.stringify(json) + '\n', files })
      return { job: 'job-' + started.length }
    },
    async poll(slot) {
      const result = results.get(slot)
      return result ? { state: 'done', result: { exit_code: result.exitCode, output: result.output } } : { state: 'missing' }
    },
    async kill() {},
    async read(slot, path) {
      const file = results.get(slot)?.files.get(path)
      if (!file) throw new Error('no file ' + path)
      return file
    },
  }
  return { boxes, started }
}

/**
 * A sweep context over the boxes, with the units on `unitBoxes`, or on the pool of `machines` that the plan names. Its clean box answers plan with the plan, and merge
 * with the done units of units.json.
 */
function context(plan: Plan, boxes: ScanBoxes, unitBoxes = boxes, machines: Record<string, ScanBoxes> = {}) {
  const store = memoryData()
  const artifacts = memoryArtifacts()
  const merges: { files: string[]; units: string[] }[] = []
  const checks: string[] = []
  const notices: string[] = []
  let clock = 0
  const cleanBox = async (key: string, files: InputFile[] = []): Promise<SweepBox> => ({
    id: key,
    async run(command) {
      if (command.startsWith('nb plan ')) return { exit_code: 0, output: JSON.stringify(plan) + '\n' }
      const manifest = files.find((file) => file.path.endsWith('/units.json'))
      const units: { id: string; status: string }[] = manifest ? JSON.parse(decode(manifest.data)).units : []
      merges.push({ files: files.map((file) => file.path), units: units.map((unit) => unit.id) })
      const candidates = units.filter((unit) => unit.status === 'done').map((unit) => ({ unit: unit.id }))
      return { exit_code: 0, output: JSON.stringify({ candidates }) + '\n' }
    },
  })
  const sweep: SweepContext = {
    ledger: memoryLedger(),
    config,
    boxes,
    unitPool: (machine) => (machine === undefined ? unitBoxes : (machines[machine] ?? `the plan names no machine of research.machines: ${machine}`)),
    store,
    artifacts,
    runId: 'run-1',
    commit: 'c0ffee',
    prereg: { hypothesis: 'hyp-001', path: 'prereg/hyp-001-v1.md', sha256: sha('prereg') },
    holdoutTargets: ['ngc-1234'],
    holdoutFile: 'research/holdout.json',
    parallel: 2,
    cleanBox,
    files: async () => [{ path: 'nb.py', data: bytes('print(1)') }],
    check: async () => void checks.push('check'),
    notice: async (seconds, units, machine) => void notices.push(units + ' units of ' + seconds + ' s' + (machine ? ' on ' + machine : '')),
    meter: (_step, _box, run) => run(),
    log: () => {},
    wait: async () => {},
    now: () => (clock += 1),
  }
  return { sweep, store, artifacts, merges, checks, notices }
}

const unitOf = (id: string, targets: string[]) => ({ id, targets, expected_seconds: 10 })
const threeTargets = ['field-a', 'field-b', 'field-c']

test('sweep: a fetch that fails 1 + 3 times fails only the units of its target, and the sweep goes on', async () => {
  const { boxes, started } = fakeBoxes({ 'field-b': ['exit', 'exit', 'exit', 'exit'] })
  const plan = { targets: threeTargets, units: [unitOf('u-a', ['field-a']), unitOf('u-b', ['field-b']), unitOf('u-c', ['field-c'])] }
  const { sweep, artifacts, checks, notices, merges } = context(plan, boxes)
  const result = await runSweep(sweep)
  assert.equal(result.reason, '')
  assert.equal(started.filter((job) => job.name === 'field-b').length, 4)
  assert.deepEqual(result.failedTargets.map((target) => target.target), ['field-b'])
  assert.match(result.failedTargets[0]?.reason ?? '', /4 attempts failed\. The last reason: the fetch exited with code 2/)
  assert.deepEqual(result.failedUnits.map((unit) => unit.id), ['u-b'])
  assert.match(result.failedUnits[0]?.reason ?? '', /^the fetch of field-b failed: 4 attempts failed/)
  assert.equal(started.some((job) => job.name === 'u-b'), false)
  assert.equal(result.retries, 3)
  assert.equal(result.trials, 4)
  assert.deepEqual(checks, ['check', 'check'])
  assert.deepEqual(notices, ['3 units of 30 s'])
  // Only fetch jobs get egress, and fetch slots and unit slots are in different pools.
  for (const job of started) assert.equal(job.egress, !job.name.startsWith('u-'), job.name)
  const pools = (units: boolean) => new Set(started.filter((job) => job.name.startsWith('u-') === units).map((job) => job.slot.split('/')[0] ?? ''))
  assert.ok([...pools(false)].every((pool) => pool.endsWith('-fetch')))
  assert.ok([...pools(true)].every((pool) => pool.endsWith('-sweep')))
  // A unit gets the commit files and the data of its target from the store.
  assert.deepEqual(started.find((job) => job.name === 'u-a')?.inputs, ['nb.py', 'data/field-a.txt'])
  // Merge gets no file of the failed fetch.
  assert.deepEqual(merges[0]?.files, [
    'data/field-a.txt',
    'data/field-c.txt',
    '.agent-factory/units/u-a/candidate.txt',
    '.agent-factory/units/u-c/candidate.txt',
    '.agent-factory/units/units.json',
  ])
  const table = await artifacts.get(result.table ?? '')
  assert.deepEqual(JSON.parse(decode(table ?? new Uint8Array())), { candidates: [{ unit: 'u-a' }, { unit: 'u-c' }] })
})

test('sweep: the trial count adds the targets and tls_passes of done units only, and a bad tls_passes fails the unit', async () => {
  const { boxes, started } = fakeBoxes({ 'u-c': ['bad-passes', 'bad-passes', 'bad-passes', 'bad-passes'] })
  const plan = { targets: threeTargets, units: [unitOf('u-ab', ['field-a', 'field-b']), unitOf('u-c', ['field-c'])] }
  const result = await runSweep(context(plan, boxes).sweep)
  assert.equal(started.filter((job) => job.name === 'u-c').length, 4)
  assert.deepEqual(result.failedUnits.map((unit) => unit.id), ['u-c'])
  assert.match(result.failedUnits[0]?.reason ?? '', /tls_passes/)
  // u-ab has 2 targets and 1 TLS pass. u-c failed, so it adds nothing.
  assert.equal(result.trials, 3)
})

test('sweep: the units run on the unit pool and the fetches on the platform pool, and the unit pool is released after the units', async () => {
  const fetches = fakeBoxes()
  const units = fakeBoxes({ 'u-b': ['exit', 'exit', 'exit', 'exit'] })
  let releases = 0
  const lease: ScanBoxes = { ...units.boxes, egress: false, release: async () => void (releases += 1) }
  const plan = { targets: threeTargets, units: [unitOf('u-a', ['field-a']), unitOf('u-b', ['field-b'])] }
  const result = await runSweep(context(plan, fetches.boxes, lease).sweep)
  assert.equal(result.reason, '')
  assert.deepEqual(new Set(fetches.started.map((job) => job.name)), new Set(threeTargets))
  assert.deepEqual(new Set(units.started.map((job) => job.name)), new Set(['u-a', 'u-b']))
  assert.ok(units.started.every((job) => !job.egress))
  assert.deepEqual(result.failedUnits.map((unit) => unit.id), ['u-b'])
  assert.equal(releases, 1)
})

test('sweep: a plan that names a machine runs its units on that pool, and a machine that the platform cannot give fails the sweep before a fetch', async () => {
  const fetches = fakeBoxes()
  const cpu = fakeBoxes()
  const plan = { targets: threeTargets.slice(0, 2), units: [unitOf('u-a', ['field-a']), unitOf('u-b', ['field-b'])], machine: 'cpu' }
  const placed = context(plan, fetches.boxes, fetches.boxes, { cpu: { ...cpu.boxes, egress: false } })
  const result = await runSweep(placed.sweep)
  assert.equal(result.reason, '')
  assert.deepEqual(new Set(cpu.started.map((job) => job.name)), new Set(['u-a', 'u-b']))
  assert.ok(fetches.started.every((job) => !job.name.startsWith('u-')))
  assert.deepEqual(placed.notices, ['2 units of 20 s on cpu'])
  const unknown = fakeBoxes()
  const refused = await runSweep(context({ ...plan, machine: 'tpu' }, unknown.boxes).sweep)
  assert.equal(refused.reason, 'sweep plan: the plan names no machine of research.machines: tpu')
  assert.deepEqual(unknown.started, [])
})

test('sweep: zero units give an empty table and 0 trials without a fetch or a merge', async () => {
  const { boxes, started } = fakeBoxes()
  const { sweep, artifacts, merges } = context({ targets: [], units: [] }, boxes)
  const result = await runSweep(sweep)
  assert.equal(result.reason, '')
  assert.equal(result.trials, 0)
  assert.equal(result.units, 0)
  assert.deepEqual(started, [])
  assert.deepEqual(merges, [])
  assert.equal(result.table, sha('{"candidates":[]}\n'))
  assert.ok(await artifacts.get(result.table ?? ''))
})

test('sweep: a holdout target fails the sweep before any fetch', async () => {
  const { boxes, started } = fakeBoxes()
  const { sweep, checks, notices } = context({ targets: ['field-a', 'ngc-1234'], units: [unitOf('u-a', ['field-a', 'ngc-1234'])] }, boxes)
  const result = await runSweep(sweep)
  assert.match(result.reason, /^sweep plan: .*ngc-1234/)
  assert.equal(result.table, null)
  assert.deepEqual(started, [])
  assert.deepEqual(checks, [])
  assert.deepEqual(notices, [])
})

test('sweep: merge gets the fetch outputs in target order, then the units directory in unit ID order', async () => {
  const { boxes } = fakeBoxes()
  const plan = { targets: threeTargets, units: [unitOf('u-c', ['field-c']), unitOf('u-a', ['field-a']), unitOf('u-b', ['field-b'])] }
  const { sweep, merges } = context(plan, boxes)
  assert.equal((await runSweep(sweep)).reason, '')
  assert.deepEqual(merges[0]?.units, ['u-a', 'u-b', 'u-c'])
  assert.deepEqual(merges[0]?.files, [
    'data/field-a.txt',
    'data/field-b.txt',
    'data/field-c.txt',
    '.agent-factory/units/u-a/candidate.txt',
    '.agent-factory/units/u-b/candidate.txt',
    '.agent-factory/units/u-c/candidate.txt',
    '.agent-factory/units/units.json',
  ])
})

test('sweep: local merge inputs above 32 MiB pass without a platform limit', async () => {
  const size = 6 * 1024 * 1024
  const { boxes } = fakeBoxes({}, () => 'x'.repeat(size))
  const plan = { targets: threeTargets, units: threeTargets.map((target) => unitOf('u-' + target, [target])) }
  const { sweep, merges } = context(plan, boxes)
  const cleanBox = sweep.cleanBox
  let mergeBytes = 0
  sweep.cleanBox = async (key, files) => {
    if (key.endsWith('.merge')) mergeBytes = (files ?? []).reduce((sum, file) => sum + file.data.length, 0)
    return cleanBox(key, files)
  }
  const result = await runSweep(sweep)
  assert.equal(result.reason, '')
  assert.ok(result.table)
  assert.ok(mergeBytes > 32 * 1024 * 1024)
  assert.equal(merges.length, 1)
  assert.deepEqual(merges[0]?.units, threeTargets.map((target) => 'u-' + target))
})

test('sweep: merge inputs over the limit fail the sweep before the merge box', async () => {
  const { boxes } = fakeBoxes()
  const plan = { targets: threeTargets, units: [unitOf('u-a', ['field-a']), unitOf('u-b', ['field-b']), unitOf('u-c', ['field-c'])] }
  const { sweep, merges } = context(plan, boxes)
  // Each data file has 15 bytes, so the third target puts the total over 30.
  sweep.mergeLimit = 30
  const result = await runSweep(sweep)
  assert.equal(result.reason, 'sweep merge: the merge inputs are over the limit of 30 bytes, with 45 bytes or more')
  assert.equal(result.table, null)
  assert.deepEqual(merges, [])
})

test('sweep: a fetch output at the path of a commit file replaces it at merge', async () => {
  const { boxes } = fakeBoxes()
  const plan = { targets: ['field-a', 'field-b'], units: [unitOf('u-a', ['field-a']), unitOf('u-b', ['field-b'])] }
  const { sweep } = context(plan, boxes)
  sweep.files = async () => [{ path: 'nb.py', data: bytes('print(1)') }, { path: 'data/field-b.txt', data: bytes('old') }]
  const cleanBox = sweep.cleanBox
  let merged: InputFile[] = []
  sweep.cleanBox = async (key, files) => {
    if (key.endsWith('.merge')) merged = files ?? []
    return cleanBox(key, files)
  }
  const result = await runSweep(sweep)
  assert.equal(result.reason, '')
  assert.equal(decode(merged.find((file) => file.path === 'data/field-b.txt')?.data ?? new Uint8Array()), 'data of field-b')
})

test('sweep: a fetch output under a file of the merge checkout fails the sweep before the units, with the target and the path', async () => {
  const { boxes, started } = fakeBoxes()
  const plan = { targets: ['field-a', 'field-b'], units: [unitOf('u-a', ['field-a']), unitOf('u-b', ['field-b'])] }
  const { sweep, merges } = context(plan, boxes)
  sweep.files = async () => [{ path: 'nb.py', data: bytes('print(1)') }, { path: 'data', data: bytes('old') }]
  const result = await runSweep(sweep)
  assert.equal(result.reason, 'sweep merge: fetch field-a declares the output data/field-a.txt, but the merge checkout has a file at data')
  assert.equal(result.table, null)
  assert.deepEqual(merges, [])
  assert.deepEqual(started.filter((job) => job.name.startsWith('u-')), [])
})

test('sweep: two targets with the same data give one object in the data store', async () => {
  const { boxes } = fakeBoxes({}, () => 'the same page')
  const plan = { targets: ['field-a', 'field-b'], units: [unitOf('u-a', ['field-a']), unitOf('u-b', ['field-b'])] }
  const { sweep, store, artifacts } = context(plan, boxes)
  assert.equal((await runSweep(sweep)).reason, '')
  assert.ok(store.objects.has(sha('the same page')))
  // One data file and the candidate file of each unit. The data files never go to the artifacts.
  assert.equal(store.objects.size, 3)
  assert.equal(await artifacts.get(sha('the same page')), null)
})

test('sweep: a second call does not run a finished fetch or unit again', async () => {
  const { boxes, started } = fakeBoxes()
  const plan = { targets: ['field-a', 'field-b'], units: [unitOf('u-a', ['field-a']), unitOf('u-b', ['field-b'])] }
  const { sweep } = context(plan, boxes)
  const first = await runSweep(sweep)
  const count = started.length
  assert.deepEqual(await runSweep(sweep), first)
  assert.equal(started.length, count)
})

type Deps = Awaited<ReturnType<typeof nodeResearch>>

/** Runs the research workflow on a sweep notebook after change(deps), and gives the error and the model turns. */
async function stopsWith(t: TempOwner, runId: string, change: (deps: Deps) => void, config: object = sweepConfig()): Promise<{ error: unknown; turns: Turn[] }> {
  const { repo, base } = notebook({ config: { checks: { smoke: 'true' }, research: config } })
  const turns: Turn[] = []
  const input = researchInput(base, runId)
  const deps = await nodeResearch({
    channel: memoryChannel().channel,
    credentials,
    dispatch: scriptedDispatch(researchScript(), turns),
    env: { ARCHIVE_TOKEN: 'token-1' },
    fetch: archive().fetch,
    input,
    log: () => {},
    module,
    prices,
    pulls: fakePulls().pulls,
    repo,
    reviewChannel: async () => memoryChannel().channel,
    runsDir: tempDir(t, 'factory-sweep-runs-'),
  })
  change(deps)
  try {
    await researchRun(input, deps)
    return { error: null, turns }
  } catch (error) {
    return { error, turns }
  }
}

test('sweep: the setup check runs the setup script of the notebook on a clean checkout and on a scan box with the files of the base (RD12)', { timeout: 120_000 }, async (t) => {
  /** A sweep notebook whose setup is bin/setup.sh, and the run until its first model turn, which throws. */
  const check = async (runId: string, script: string) => {
    const { repo, base } = notebook({ config: { checks: { smoke: 'true' }, setup: 'sh bin/setup.sh', research: sweepConfig() }, committed: { 'bin/setup.sh': script } })
    const input = researchInput(base, runId)
    const deps = await nodeResearch({
      channel: memoryChannel().channel,
      credentials,
      dispatch: async () => Promise.reject(new Error('the first model turn')),
      env: { ARCHIVE_TOKEN: 'token-1' },
      fetch: archive().fetch,
      input,
      log: () => {},
      module,
      prices,
      pulls: fakePulls().pulls,
      repo,
      reviewChannel: async () => memoryChannel().channel,
      runsDir: tempDir(t, 'factory-sweep-runs-'),
    })
    const error = await researchRun(input, deps).then(() => null, (caught: unknown) => caught)
    return { error, checked: deps.ledger.get(`step:setup-check.${base}`) !== undefined, input: deps.ledger.get('input') }
  }
  // The script and the files that it reads are in the checkout and in the scan box, so the run gets to its first turn.
  const passed = await check('c1', 'test -f research/run.mjs\n')
  assert.match(String(passed.error), /the first model turn/)
  assert.equal(passed.checked, true)
  // A scan box has no .git: a setup that needs one fails there, and the run stops before its first turn.
  const failed = await check('c2', 'test -e .git || { echo "no .git in the scan box" >&2; exit 5; }\n')
  assert.ok(failed.error instanceof SetupFailed, String(failed.error))
  assert.match(failed.error.message, /^the setup `sh bin\/setup\.sh` on a scan box failed\..*no \.git in the scan box\n\[host\] the setup exited with code 5$/s)
  assert.equal(failed.checked, false)
  // The input is in the ledger, so that `--run` resumes the run after the fix.
  assert.equal((failed.input as { runId?: string } | undefined)?.runId, 'c2')
})

test('sweep: a sweep config stops at the start without scan boxes, without egress or without a data store', { timeout: 120_000 }, async (t) => {
  const cases: [string, (deps: Deps) => void, RegExp][] = [
    ['s1', (deps) => void delete deps.scanBoxes, /gives no scan boxes for the sweep/],
    ['s2', (deps) => void (deps.scanBoxes &&= { ...deps.scanBoxes, egress: false }), /give no egress to the sweep fetches/],
    ['s3', (deps) => void delete deps.data, /gives no data store for the sweep files/],
  ]
  for (const [runId, change, message] of cases) {
    const { error, turns } = await stopsWith(t, runId, change)
    assert.ok(error instanceof StopError, String(error))
    assert.match(error.message, message)
    assert.equal(turns.length, 0)
  }
})

test('sweep: the Node platform has vast.ai leases only with VAST_API_KEY', { timeout: 120_000 }, async (t) => {
  const { repo, base } = notebook({ config: { checks: { smoke: 'true' }, research: sweepConfig() } })
  const platform = (env: Record<string, string>) =>
    nodeResearch({
      channel: memoryChannel().channel,
      credentials,
      env,
      input: researchInput(base, 's5'),
      log: () => {},
      module,
      prices,
      pulls: fakePulls().pulls,
      repo,
      reviewChannel: async () => memoryChannel().channel,
      runsDir: tempDir(t, 'factory-sweep-runs-'),
    })
  assert.deepEqual((await platform({ ARCHIVE_TOKEN: 'token-1' })).leases, {})
  assert.equal(typeof (await platform({ ARCHIVE_TOKEN: 'token-1', VAST_API_KEY: 'key-1' })).leases?.vast, 'function')
})

test('sweep: a machine of the config on a provider that the platform does not have stops the run at the start, also with no placement', { timeout: 120_000 }, async (t) => {
  const machines = { cpu: { provider: 'vast', gpus: 0, cpus: 16, image: 'ubuntu:24.04', max_usd_per_hour: 0.15 } }
  const { error, turns } = await stopsWith(t, 's6', () => {}, { ...sweepConfig(), machines })
  assert.ok(error instanceof StopError, String(error))
  assert.match(error.message, /research.machines has cpu, a vast lease, but this platform has no vast leases/)
  assert.equal(turns.length, 0)
})

test('sweep: a placement on a lease that the platform does not have stops the run at the start', { timeout: 120_000 }, async (t) => {
  const machines = { gpu: { provider: 'vast', type: 'RTX_4090', image: 'pytorch/pytorch', max_usd_per_hour: 0.6 } }
  const { error, turns } = await stopsWith(t, 's4', () => {}, { ...sweepConfig(), machines, placement: { sweep: 'gpu' } })
  assert.ok(error instanceof StopError, String(error))
  assert.match(error.message, /research.placement.sweep puts jobs on gpu, a vast lease, but this platform has no vast leases/)
  assert.equal(turns.length, 0)
})
