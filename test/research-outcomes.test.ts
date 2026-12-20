import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { artifactId } from '../src/core/artifacts.ts'
import type { Machine, RepoConfig } from '../src/core/checks.ts'
import * as commands from '../src/core/research-commands.ts'
import { parseResearchConfig } from '../src/core/research.ts'
import { research } from '../src/core/workflows/research.ts'
import { memoryChannel } from './support/fixture.ts'
import { fanOutConfig, notebook, researchConfig, researchInput, researchScript, runResearch, runScript, sweepConfig } from './support/research.ts'
import { scriptedDispatch, type Script, type Turn } from './support/scripted-model.ts'
import { tempDir, type TempOwner } from './support/temp.ts'

const { calibrationVerdict, gateEvidence, runDomainCommand, runMerge } = commands
const config: RepoConfig = { stack: 'Python', checks: {}, research: { ...fanOutConfig, calibration_policy: 'frozen' } }
const machine = (exit_code: number | null, json: unknown): Machine => ({
  run: async () => ({ exit_code, output: JSON.stringify(json) }),
})
const digest = 'f'.repeat(64)
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))
const known = { recall: 0.5, outputs: { 'known.json': digest }, gate: { passed: false, result: 'known.json' } }
const inject = { outputs: { 'inject.json': digest }, gate: { passed: true, result: 'inject.json' } }
const merge = { known, inject }

test('a calibration policy opts into structured gate verification only for calibration commands', async () => {
  for (const calibration_policy of ['frozen', 'detector'])
    assert.equal(parseResearchConfig({ ...researchConfig, calibration_policy }, 'test').calibration_policy, calibration_policy)
  assert.throws(() => parseResearchConfig({ ...researchConfig, calibration_policy: 'guess' }, 'test'), /calibration_policy/)
  const legacy = { ...config, research: fanOutConfig }
  assert.match((await runMerge(legacy, machine(1, merge), 'prereg', 'units')).known.problem!, /exited with code 1/)
  for (const cfg of [legacy, config])
    assert.match((await runDomainCommand(cfg, machine(1, known), 'reproduce', 'prereg')).problem!, /exited with code 1/)
  for (const code of [0, 2, null]) assert.ok((await runMerge(config, machine(code, merge), 'prereg', 'units')).known.problem)
  for (const invalid of [
    { ...known, gate: undefined },
    { ...known, gate: { ...known.gate, passed: 'false' } },
    { ...known, gate: { ...known.gate, result: 'missing' } },
    { ...known, gate: { ...known.gate, measured_only: true } },
    { ...known, reads: ['../outside'] },
    { ...known, outputs: { ...known.outputs, '../file': digest } },
  ]) assert.ok((await runMerge(config, machine(1, { known: invalid, inject }), 'prereg', 'units')).known.problem)
  const parsed = await runMerge(config, machine(1, merge), 'prereg', 'units')
  assert.equal(parsed.known.problem, null)
  assert.equal(parsed.inject.problem, null)
  assert.equal(calibrationVerdict(parsed.known, parsed.inject, 0.9).outcome, 'error', 'stdout alone cannot certify the result')
})

test('serial gates require consistent exit, prereg, measurements, eligibility and cutoff', async () => {
  const run = await runDomainCommand(config, machine(1, known), 'known', 'prereg')
  assert.equal(run.problem, null)
  assert.ok((await runDomainCommand(config, machine(0, known), 'known', 'prereg')).problem)
  const file = { command: 'known', prereg_sha256: digest, recall: 0.5, threshold: 0.9, pass: false }
  const verify = (edit: object) => gateEvidence(run, bytes({ ...file, ...edit }), digest, 0.9)
  assert.equal(verify({}).status, 'fail')
  assert.equal(verify({ failed_units: ['u1'] }).status, 'incomplete')
  for (const invalid of [
    { recall: 0.4 }, { threshold: 0.8 }, { pass: true }, { pass: 0 },
    { prereg_sha256: 'a'.repeat(64) }, { command: 'inject' }, { failed_units: true },
    { total: 1, recovered: 0 }, { counts: { matched: 2, passed: 2 } },
  ]) assert.throws(() => verify(invalid))
  const zero = await runDomainCommand(config, machine(1, { ...known, recall: 0 }), 'known', 'prereg')
  assert.equal(gateEvidence(zero, bytes({ ...file, total: 0, recovered: 0, recall: 0 }), digest, 0.9).status, 'incomplete')
  const measured = { ...inject, gate: { ...inject.gate, measured_only: true } }
  const injection = await runDomainCommand(config, machine(0, measured), 'inject', 'prereg')
  const result = { command: 'inject', prereg_sha256: digest }
  assert.equal(gateEvidence(injection, bytes(result), digest, 0.9).status, 'measured')
  assert.throws(() => gateEvidence(injection, bytes({ ...result, pass: false }), digest, 0.9))
  assert.ok((await runDomainCommand(config, machine(1, measured), 'inject', 'prereg')).problem)
})

// Small local detector with immutable thresholds. Keep its result files separate from the fixture measurement rows.
const command = `
const [name, path] = process.argv.slice(2)
const mode = process.env.SCENARIO
const prereg_sha256 = sha(readFileSync(path))
const shared = 'analysis/hyp-002/analyze.mjs'
const recall = mode === 'cross' ? (id === 'hyp-001' && existsSync(shared) ? 0.5 : 1) : ['injection', 'lost'].includes(mode) ? 1 : analysis.recall
const declaration = mode === 'cross' ? shared : mode === 'unrelated' ? 'research/run.mjs' : 'analysis/' + id + '/analyze.mjs'
function result(command, pass, metrics) {
  const result = command + '.json'
  const file = JSON.stringify({ command, prereg_sha256, pass, ...metrics })
  writeFileSync(result, file)
  const hash = mode === 'corrupt' && command === 'known' ? sha('different') : sha(file)
  return { outputs: { ...output(command), [result]: hash }, gate: { passed: pass, result }, reads: [declaration] }
}
const known = { ...result('known', recall >= 0.9, { threshold: 0.9, recall }), recall }
const inject = result('inject', !['injection', 'both'].includes(mode), mode === 'partial' ? { failed_units: ['missing'] } : {})
const response = { known, inject, merge: { known, inject }, reproduce: { outputs: { ...known.outputs, ...inject.outputs, ...output('analysis') } } }
console.log(JSON.stringify(response[name]))
if (name === 'merge' ? !(known.gate.passed && inject.gate.passed) : response[name].gate?.passed === false) process.exitCode = 1
`
const gateScript = runScript.slice(0, runScript.indexOf('const reads =')) + command

type Receipt = {
  head: string
  outcome: string
  recall: number | null
  threshold: number
  gates: Record<string, { status: string; result: string; sha256: string }>
}

async function calibrated(t: TempOwner, mode: string, policy: 'frozen' | 'detector', fanout = false) {
  const invoke = (name: string) => `SCENARIO=${mode} node research/gate.mjs ${name} {prereg}`
  const commands = {
    ...(fanout ? fanOutConfig : researchConfig).commands,
    known: invoke('known'), inject: invoke('inject'), reproduce: invoke('reproduce'),
    ...(fanout ? { merge: invoke('merge') + ' {units}' } : {}),
  }
  const domain = { ...sweepConfig({ targets: 1 }), commands, calibration_policy: policy }
  const { repo, base } = notebook({
    config: { checks: { smoke: 'true' }, research: domain },
    committed: {
      'research/gate.mjs': gateScript,
      ...(mode === 'lost' ? { 'research/run.mjs': runScript.replace("if (command === 'unit') {", "if (command === 'unit') { if (arg === 'inject-1') process.exit(2)") } : {}),
    },
  })
  const turns: Turn[] = []
  const runs = tempDir(t, 'sophon-gates-')
  const input = researchInput(base, mode, { program: 'Study dwarf galaxies.\nSophon parent checkpoint ' + digest })
  const run = await runResearch(repo, runs, input, {
    channel: memoryChannel({ pick: mode === 'cross' ? '/answer\nQ1: a, b' : '/answer\nQ1: a' }).channel,
    dispatch: scriptedDispatch(researchScript(), turns),
  })
  const saved = run.deps.ledger.get<{ result: Receipt }>('step:calibrate.hyp-001.1')!.result
  const record = readFileSync(join(runs, mode, 'record.md'), 'utf8')
  return { ...run, saved, record, turns, input }
}

for (const [mode, expectedKnown, expectedInject] of [
  ['injection', 'pass', 'fail'], ['both', 'fail', 'fail'], ['known', 'fail', 'pass'],
] as const) {
  test(`frozen ${mode} negative keeps both gate receipts, blocks sweep and forks reasoning without a fix`, { timeout: 180_000 }, async t => {
    const { result, saved, deps, record, input, turns } = await calibrated(t, mode, 'frozen', mode !== 'known')
    assert.equal(result.status, 'blocked', result.report)
    assert.equal(saved.outcome, 'negative')
    assert.equal(saved.recall, mode === 'injection' ? 1 : 0.5)
    assert.equal(saved.threshold, 0.9)
    assert.equal(saved.gates.known!.status, expectedKnown)
    assert.equal(saved.gates.inject!.status, expectedInject)
    assert.equal(deps.ledger.get('step:build.hyp-001.fix-1'), undefined)
    assert.equal(deps.ledger.get('step:analysis.hyp-001.1'), undefined)
    assert.equal(deps.ledger.get('step:sweep.hyp-001'), undefined)
    for (const gate of Object.values(saved.gates)) assert.ok(record.includes(gate.sha256))
    assert.match(record, /## Next step[\s\S]*forks.ts init/)
    assert.match(record, new RegExp('- Base: .*\\n- Sophon parent checkpoint ' + digest))
    const frozen = result.frozen[0]!
    const original = await deps.branches.view(saved.head)
    assert.equal(await artifactId(await original.read('/' + frozen.path)), frozen.sha256)
    const count = turns.length
    const replay = await research(input, deps)
    assert.equal(replay.status, 'blocked')
    assert.equal(turns.length, count, 'resume must preserve the original failed calibration')
    await assert.rejects(research({ ...input, program: 'different question' }, deps), /program or base changed/)
    assert.equal(deps.ledger.get<{ program: string }>('input')!.program, input.program)
  })
}

for (const [mode, outcome, reason] of [
  ['corrupt', 'error', /does not match SHA-256/],
  ['partial', 'incomplete', /failed units in inject/],
  ['unrelated', 'negative', /no writable detector/],
] as const) {
  test(`detector ${mode} cannot justify a calibration edit`, { timeout: 180_000 }, async t => {
    const { result, saved, deps } = await calibrated(t, mode, 'detector')
    assert.equal(result.status, 'blocked', result.report)
    assert.equal(saved.outcome, outcome)
    assert.match(result.report, reason)
    assert.equal(deps.ledger.get('step:build.hyp-001.fix-1'), undefined)
    assert.equal(deps.ledger.get('step:sweep.hyp-001'), undefined)
  })
}

test('a successful merge cannot hide a failed calibration unit', { timeout: 180_000 }, async t => {
  const { result, saved, deps } = await calibrated(t, 'lost', 'frozen', true)
  assert.equal(result.status, 'blocked', result.report)
  assert.equal(saved.outcome, 'incomplete')
  assert.equal(saved.gates.known!.status, 'pass')
  assert.equal(saved.gates.inject!.status, 'pass')
  assert.match(result.report, /failed units: inject-1/)
  assert.equal(deps.ledger.get('step:sweep.hyp-001'), undefined)
})

test('a later hypothesis that invalidates an earlier gate blocks all sweeps', { timeout: 180_000 }, async t => {
  const { result, saved, deps, record } = await calibrated(t, 'cross', 'frozen')
  assert.equal(saved.outcome, 'passed')
  assert.equal(result.status, 'blocked', result.report)
  assert.match(result.report, /Calibration round 2 of hyp-001 failed .* before the sweep/)
  assert.match(record, /## Next step[\s\S]*forks.ts init/)
  for (const id of ['hyp-001', 'hyp-002']) assert.equal(deps.ledger.get('step:sweep.' + id), undefined)
})

test('a detector that declares the scoped file may repair once, then must pass both gates and reproduce', { timeout: 180_000 }, async t => {
  const { result, saved, deps, turns } = await calibrated(t, 'repair', 'detector')
  assert.equal(result.status, 'ready', result.report)
  assert.equal(saved.outcome, 'negative')
  assert.equal(deps.ledger.get<{ result: Receipt }>('step:calibrate.hyp-001.2')!.result.outcome, 'passed')
  const fix = turns.find(turn => turn.role === 'builder' && turn.request.includes('Calibration round 1 of'))
  assert.match(fix!.request, /demonstrable implementation error/)
  assert.doesNotMatch(fix!.request, /known recall gets to the threshold/)
  assert.match(result.report, /Reproduction .* PASS/)
})

test('a clean handoff that silently changes the measured recall never reaches the worker', { timeout: 180_000 }, async t => {
  const original = researchScript()
  const script: Script = async turn => {
    const reply = await original(turn)
    if (turn.role !== 'builder' || !turn.request.includes('Build the analysis') || !('cell' in reply)) return reply
    return { cell: "await tools.Write({file_path:'/repo/analysis/hyp-001/dependency',content:'needed'})\n" +
      reply.cell.replace('"changes":[', '"changes":[{"path":"analysis/hyp-001/dependency","why":"model input"},') }
  }
  const research = { ...researchConfig, calibration_retry: 'clean', calibration_keep: ['analyze.mjs'] }
  const detector = runScript.replace('recall: analysis.recall, outputs: output', "recall: existsSync('analysis/hyp-001/dependency') ? analysis.recall : 0.1, outputs: output")
  const { repo, base } = notebook({ config: { checks: { smoke: 'true' }, research }, committed: { 'research/run.mjs': detector } })
  const { deps, result } = await runResearch(repo, tempDir(t, 'sophon-handoff-'), researchInput(base, 'handoff'), {
    channel: memoryChannel({ pick: '/answer\nQ1: a' }).channel,
    dispatch: scriptedDispatch(script, []),
  })
  assert.equal(result.status, 'blocked', result.report)
  assert.match(result.report, /Clean handoff check .* mismatch/)
  assert.equal(deps.ledger.get<{ result: Receipt }>('step:handoff.hyp-001.verify')!.result.recall, 0.1)
  assert.equal(deps.ledger.get('session:build.hyp-001.retry'), undefined)
})
