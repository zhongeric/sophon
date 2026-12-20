/**
 * Compare the two hosts on the same stage 6 plan. Run from a full Sophon checkout on Node 24.
 * See docs/specs/research-performance.md for the scope of the measurements.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { availableParallelism, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import type { FanOut, InputFile, ScanBoxes, UnitResult } from '../src/core/fanout.ts'
import type { DomainOutputs, PlanUnit } from '../src/core/research-commands.ts'
import type { Ledger } from '../src/core/ledger.ts'

const before = '6721ee80a79cdf7ad9da38ff021a19880a1ff231'
const after = '3bfabf256f1018f3de43b8a38aa38ad3f0cec9ed'
const script = fileURLToPath(import.meta.url)
const sha = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')
const digest = (data: unknown) => sha(JSON.stringify(data))
const prereg = { hypothesis: 'hyp-001', path: 'prereg/hyp-001-v1.md', sha256: sha('Measure masked flux') }
const commit = sha('fixture').slice(0, 40)
const planKey = 'step:calibrate.hyp-001.1.plan'
const samples = 2048
const perUnit = 4

type Shape = 'mixed' | 'unique'
type Phase = 'initial' | 'resume' | 'reopen'
type Plan = { units: PlanUnit[]; fetched: Record<string, DomainOutputs> }
type Case = { root: string; dir: string; phase: Phase; parallel: number }

// The child imports all its Sophon source from the pinned revision. The checkout and dependency install stay in place.
function pin(revision: string) {
  if (revision !== before && revision !== after) throw new Error('unknown revision')
  const root = new URL('../', import.meta.url)
  const source = new URL('src/', root).href
  const loaded = new Set<string>()
  registerHooks({
    load(url, context, next) {
      if (!url.startsWith(source) || !url.endsWith('.ts')) return next(url, context)
      const file = url.slice(root.href.length)
      loaded.add(file)
      const text = execFileSync('git', ['show', revision + ':' + file], { cwd: root, encoding: 'utf8' })
      return { ...next(url, context), source: text }
    },
  })
  return loaded
}

const config: FanOut['config'] = {
  stack: 'Node', checks: {}, research: {
    egress: [], holdout: 'holdout.json', lenses: { survey: ['literature'], skeptic: ['systematics'] },
    guides: 'guides', checklist: 'checklist.md', prereg_sections: ['Known set'],
    commands: {
      plan: 'nb plan {prereg}', fetch: 'nb fetch {prereg} {target}', unit: 'nb unit {prereg} {unit}',
      merge: 'nb merge {prereg} {units}', known: 'nb known {prereg}', inject: 'nb inject {prereg}',
      evaluate: 'nb evaluate {prereg}', reproduce: 'nb reproduce {prereg}',
    },
  },
}

function data(index: number, mask: boolean) {
  const bytes = Buffer.alloc(samples)
  let state = index + 1
  for (let i = 0; i < samples; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    bytes[i] = mask ? Number(state >>> 27 !== 0) : state >>> 24
  }
  return bytes
}

/** Prepare the already-fetched targets once for all arms. A mixed plan uses four recurring detector masks. */
export async function prepareTargets(root: string, count: number, shape: Shape) {
  const { nodeArtifacts } = await import('../src/node/artifacts.ts')
  const store = nodeArtifacts(root)
  const plan: Plan = { units: [], fetched: {} }
  const keep = (index: number, mask: boolean) => store.put(data(index, mask), {
    source: { command: 'nb fetch' }, media_type: 'application/octet-stream', labels: {},
  })
  for (let i = 0; i < count; i++) {
    const targets = Array.from({ length: perUnit }, (_, k) => 'star-' + (i * perUnit + k))
    plan.units.push({ id: 'u' + i, targets, expected_seconds: 1 })
    const outputs = await Promise.all(targets.map(async (target, k) => {
      const index = i * perUnit + k
      return {
        [target + '/flux']: await keep(index, false),
        [target + '/mask']: await keep(shape === 'mixed' ? k : index, true),
      }
    }))
    targets.forEach((target, k) => { plan.fetched[target] = outputs[k]! })
  }
  writeFileSync(join(root, 'plan.json'), JSON.stringify(plan), { flag: 'wx' })
}

// The only simulated service is the scan pool. The host reads, validates and stores real unit outputs.
function scans() {
  const slots = new Map<string, Uint8Array | null>()
  const attempts = new Map<string, number>()
  const ops = { starts: 0, polls: 0, reads: 0, inputBytes: 0, writes: 0, computeWrites: 0, outputReads: 0 }
  const boxes: ScanBoxes = {
    instance: null, maxUnitMs: 60000, pollMs: 0,
    async start(slot, { command, inputs }) {
      const id = /'(u\d+)'$/.exec(command)?.[1]
      assert.ok(id)
      ops.starts++
      const attempt = (attempts.get(id) ?? 0) + 1
      attempts.set(id, attempt)
      if (Number(id.slice(1)) % 32 === 0 && attempt === 1) {
        slots.set(slot, null)
      } else {
        assert.equal(inputs.length, 2 * perUnit)
        const rows = []
        for (let i = 0; i < inputs.length; i += 2) {
          const { path, data: flux } = inputs[i]!
          const mask = inputs[i + 1]!
          assert.equal(mask.path, path.replace('/flux', '/mask'))
          let sum = 0
          let used = 0
          for (let j = 0; j < flux.length; j++) {
            if (!mask.data[j]) continue
            sum += flux[j]!
            used++
          }
          rows.push({ path, sum, used })
        }
        slots.set(slot, Buffer.from(JSON.stringify(rows)))
      }
      return { job: id }
    },
    async poll(slot) {
      ops.polls++
      const data = slots.get(slot)
      assert.notEqual(data, undefined)
      const output = data ? JSON.stringify({ outputs: { 'flux.json': sha(data) } }) : 'retry'
      return { state: 'done', result: { exit_code: data ? 0 : 2, output } }
    },
    async read(slot, path) {
      assert.equal(path, 'flux.json')
      ops.outputReads++
      return slots.get(slot)!
    },
    async kill() { throw new Error('unexpected kill') },
  }
  return { boxes, attempts, ops }
}

/** Run one part of the experiment. Each part starts from the on-disk state. */
export async function researchPhase({ root, dir, phase, parallel }: Case) {
  const { runUnits, unitInputs, unitsFiles, unitConflicts } = await import('../src/core/fanout.ts')
  const { stageLedger } = await import('../src/core/ledger.ts')
  const { PlannedStop } = await import('../src/core/planned-stop.ts')
  const { computeOf } = await import('../src/core/usage.ts')
  const { fileLedger } = await import('../src/node/ledger.ts')
  const { nodeArtifacts } = await import('../src/node/artifacts.ts')
  const inputs = nodeArtifacts(root)
  const artifacts = nodeArtifacts(dir)
  const { boxes, attempts, ops } = scans()
  const path = join(dir, 'state.json')
  const seed = phase === 'initial' ? JSON.parse(readFileSync(join(root, 'plan.json'), 'utf8')) as Plan : undefined
  const started = performance.now()
  const raw = stageLedger(fileLedger(path), () => {})
  const opened = performance.now()
  if (seed) raw.put(planKey, { result: seed })
  const { units, fetched } = raw.get<{ result: Plan }>(planKey)!.result
  const half = Math.floor(units.length / 2)
  let offered = 0
  const ledger: Ledger = {
    ...raw,
    safePoint() {
      if (phase === 'initial' && ++offered > half) throw new PlannedStop('halfway')
    },
    put(key, value) {
      ops.writes++
      if (key === 'compute' || key.startsWith('compute:')) ops.computeWrites++
      raw.put(key, value)
    },
  }
  const fan: FanOut = {
    boxes, ledger, artifacts, parallel, config, runId: 'study', prereg, commit, round: 1, log: () => {},
    inputs: unitInputs(async () => [], fetched, {
      async get(id) {
        const bytes = await inputs.get(id)
        ops.reads++
        ops.inputBytes += bytes?.byteLength ?? 0
        return bytes
      },
    }),
  }
  let results: UnitResult[] = []
  try {
    results = await runUnits(units, fan)
    assert.notEqual(phase, 'initial')
  } catch (error) {
    if (phase !== 'initial' || !(error instanceof PlannedStop)) throw error
  }
  const ran = performance.now()
  const rows = computeOf(ledger)
  const metered = performance.now()
  const files = phase === 'resume' ? await unitsFiles(results, artifacts) : []
  const finished = performance.now()
  const selected = (phase === 'initial' ? units.slice(0, half) : phase === 'resume' ? units.slice(half) : [])
  const trials = (id: string) => Number(id.slice(1)) % 32 === 0 ? 2 : 1
  assert.equal(attempts.size, selected.length)
  for (const { id } of selected) assert.equal(attempts.get(id), trials(id))
  assert.equal(ops.outputReads, selected.length)
  assert.equal(ops.computeWrites, 2 * ops.starts)
  assert.deepEqual(unitConflicts(ledger), [])
  const done = phase === 'initial' ? selected : units
  const expected = done.flatMap(({ id }) => Array.from({ length: trials(id) }, (_, i) => 'unit.hyp-001.1.' + id + '.' + (i + 1)))
  assert.deepEqual(rows.map(row => row.step).sort(), expected.sort())
  assert.ok(rows.every(row => row.instance === null && Number.isFinite(row.seconds) && row.seconds >= 0))
  if (phase !== 'initial') {
    assert.deepEqual(results.map(r => r.id), units.map(u => u.id))
    for (const r of results) {
      assert.equal(r.status, 'done')
      assert.equal(r.attempts, trials(r.id))
    }
  }
  if (phase === 'resume') {
    assert.equal(files.length, units.length + 1)
    results.forEach((r, i) => assert.equal(sha(files[i]!.data), r.outputs['flux.json']))
  }
  if (phase === 'reopen') assert.ok(Object.values(ops).every(count => count === 0))
  return {
    phase, ops, wallMs: finished - started, openMs: opened - started, workMs: ran - opened,
    meterMs: metered - ran, mergeInputsMs: finished - metered,
    computeRows: rows.length, computeDigest: digest(rows.sort((a, b) => a.step.localeCompare(b.step))),
    planDigest: digest({ units, fetched }), resultDigest: digest(results),
    filesDigest: digest(files.map(({ path, data }) => [path, sha(data)])),
    journalBytes: statSync(join(dir, 'state.log.jsonl')).size,
  }
}

type Observation = Awaited<ReturnType<typeof researchPhase>>

// Leave the ledger unchanged. A separate process also flushes its deferred snapshot on exit.
function child(job: Case, revision: string): Observation {
  const output = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, 'phase', revision, JSON.stringify(job)], {
    encoding: 'utf8',
  })
  return JSON.parse(output)
}

function trial(root: string, parallel: number, revision: string) {
  const dir = mkdtempSync(join(root, 'run-'))
  const launch = (phase: Phase) => child({ root, dir, phase, parallel }, revision)
  const start = performance.now()
  const initial = launch('initial')
  const resume = launch('resume')
  const processMs = performance.now() - start
  const reopen = launch('reopen')
  assert.equal(initial.planDigest, resume.planDigest)
  assert.equal(resume.planDigest, reopen.planDigest)
  assert.equal(resume.resultDigest, reopen.resultDigest)
  assert.equal(resume.computeDigest, reopen.computeDigest)
  assert.equal(resume.journalBytes, reopen.journalBytes)
  // Count actual UTF-8 log lines outside the timed run. Do not serialize a second copy in the write path.
  const bytes = readFileSync(join(dir, 'state.log.jsonl'))
  let computeBytes = 0
  let lines = 0
  let offset = 0
  while (offset < bytes.length) {
    const end = bytes.indexOf(10, offset)
    assert.ok(end >= 0)
    if (bytes.toString('utf8', offset, offset + 15) === '{"key":"compute') computeBytes += end + 1 - offset
    lines++
    offset = end + 1
  }
  assert.equal(lines, initial.ops.writes + resume.ops.writes + 1)
  assert.ok(computeBytes > 0 && computeBytes < bytes.length)
  const snapshotBytes = statSync(join(dir, 'state.json')).size
  rmSync(dir, { recursive: true, force: true })
  const wallMs = initial.wallMs + resume.wallMs
  const units = initial.ops.outputReads + resume.ops.outputReads
  return {
    revision, wallMs, processMs, targetsPerSecond: units * perUnit * 1000 / wallMs,
    journalBytes: bytes.length, computeBytes, snapshotBytes, lines,
    reads: initial.ops.reads + resume.ops.reads, inputBytes: initial.ops.inputBytes + resume.ops.inputBytes,
    initial, resume, reopen,
  }
}

type Trial = ReturnType<typeof trial>

export function median(xs: number[]) {
  assert.ok(xs.length)
  const sorted = [...xs].sort((a, b) => a - b)
  return (sorted[Math.floor((sorted.length - 1) / 2)]! + sorted[Math.floor(sorted.length / 2)]!) / 2
}

function summarize(rows: Trial[]) {
  const pick = (read: (r: Trial) => number) => median(rows.map(read))
  return {
    wallMs: pick(r => r.wallMs), targetsPerSecond: pick(r => r.targetsPerSecond), processMs: pick(r => r.processMs),
    initialMs: pick(r => r.initial.wallMs), resumeMs: pick(r => r.resume.wallMs), reopenMs: pick(r => r.reopen.wallMs),
    journalBytes: pick(r => r.journalBytes), computeBytes: pick(r => r.computeBytes), snapshotBytes: pick(r => r.snapshotBytes),
    lines: pick(r => r.lines), reads: pick(r => r.reads), inputBytes: pick(r => r.inputBytes),
    attempts: pick(r => r.resume.computeRows), polls: pick(r => r.initial.ops.polls + r.resume.ops.polls),
  }
}

async function compare(units: number, shape: Shape, parallel: number, repeats: number) {
  const root = mkdtempSync(join(tmpdir(), 'sophon-fanout-'))
  try {
    await prepareTargets(root, units, shape)
    const pairs: {order: string[]; old: Trial; current: Trial}[] = []
    for (let n = 0; n < repeats; n++) {
      const order = n % 2 ? [after, before] : [before, after]
      const rows = order.map(revision => {
        console.error(shape, units, n + 1, revision.slice(0, 7))
        return trial(root, parallel, revision)
      })
      const old = rows.find(r => r.revision === before)!
      const current = rows.find(r => r.revision === after)!
      const reference = pairs[0]?.old ?? old
      for (const row of rows) {
        assert.equal(row.resume.computeRows, reference.resume.computeRows)
        assert.equal(row.resume.planDigest, reference.resume.planDigest)
        assert.equal(row.resume.resultDigest, reference.resume.resultDigest)
        assert.equal(row.resume.filesDigest, reference.resume.filesDigest)
        assert.equal(row.lines, reference.lines)
      }
      assert.equal(old.reads, 2 * units * perUnit)
      assert.equal(current.reads, shape === 'mixed' ? (units + 2) * perUnit : old.reads)
      pairs.push({ order, old, current })
    }
    const old = summarize(pairs.map(pair => pair.old))
    const current = summarize(pairs.map(pair => pair.current))
    return {
      units, targets: units * perUnit, shape, old, current,
      medianPairedSpeedup: median(pairs.map(pair => pair.old.wallMs / pair.current.wallMs)),
      medianPairedReopenSpeedup: median(pairs.map(pair => pair.old.reopen.wallMs / pair.current.reopen.wallMs)),
      pairs,
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    units: { type: 'string', default: '32,256' }, repeats: { type: 'string', default: '3' },
    parallel: { type: 'string', default: '8' }, shape: { type: 'string', default: 'mixed' },
    help: { type: 'boolean' },
  } })
  if (values.help) {
    console.log('node scripts/research-performance.ts [--units 32,256,1024] [--shape mixed|unique] [--parallel 8] [--repeats 3]')
    return
  }
  const sizes = values.units.split(',').map(Number)
  const repeats = Number(values.repeats)
  const parallel = Number(values.parallel)
  const shape = values.shape
  if (!sizes.every(n => Number.isInteger(n) && n >= 2 && n <= 1024)) throw new Error('units must be 2 to 1024')
  if (!Number.isInteger(repeats) || repeats < 1 || !Number.isInteger(parallel) || parallel < 1 || parallel > 32)
    throw new Error('use positive integer repeats and parallelism up to 32')
  if (shape !== 'mixed' && shape !== 'unique') throw new Error('use mixed or unique')
  const results = []
  for (const units of sizes) results.push(await compare(units, shape, parallel, repeats))
  console.log(JSON.stringify({
    before, after, node: process.version, platform: process.platform, arch: process.arch, cpus: availableParallelism(),
    parallel, repeats, perUnit, samples, results,
  }, null, 2))
}

if (process.argv[1] === script) {
  if (process.argv[2] === 'phase') {
    const loaded = pin(process.argv[3]!)
    const row = await researchPhase(JSON.parse(process.argv[4]!))
    for (const path of ['core/fanout', 'core/usage', 'core/ledger', 'node/ledger']) assert.ok(loaded.has('src/' + path + '.ts'))
    console.log(JSON.stringify(row))
  } else await main()
}
