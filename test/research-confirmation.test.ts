import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { artifactId } from '../src/core/artifacts.ts'
import { commandOptions } from '../src/core/checks.ts'
import { runSweepMerge, runSweepPlan } from '../src/core/research-commands.ts'
import { checkConfirmation, type Confirmation } from '../src/core/research-confirmation.ts'
import { researchEgress } from '../src/core/research-steps.ts'
import { parseResearchConfig } from '../src/core/research.ts'
import { research } from '../src/core/workflows/research.ts'
import { memoryChannel } from './support/fixture.ts'
import { notebook, researchConfig, researchInput, researchScript, runResearch, runScript, sweepConfig } from './support/research.ts'
import { scriptedDispatch, type Script, type Turn } from './support/scripted-model.ts'
import { tempDir, type TempOwner } from './support/temp.ts'

const secret = 'only-the-blind-host-can-read-this-sentinel'
const partition = JSON.stringify({ secret, row: 1 })
const sha256 = createHash('sha256').update(partition).digest('hex')
const invoke = (mode: string) => `node research/blind.mjs ${mode} {selection} {holdout}`
const gate = (name: string) => 'node research/gate.mjs ' + name + ' {prereg}'
const confirmation = { sha256, batch_size: 2, max_candidates: 2, reproduce: invoke('reproduce') }
const config = {
  ...sweepConfig({ targets: 3 }),
  calibration_policy: 'frozen',
  commands: { ...researchConfig.commands, known: gate('known'), inject: gate('inject'), reproduce: gate('reproduce'), evaluate: invoke('evaluate') },
  confirmation,
}

test('confirmation requires a pinned partition, bounded batches, verified gates, complete commands and a sweep', () => {
  assert.deepEqual(parseResearchConfig(config, 'test').confirmation, confirmation)
  for (const edit of [
    { sweep: undefined }, { calibration_policy: undefined }, { commands: researchConfig.commands },
    ...[{ sha256: 'none' }, { max_candidates: 0 }, { batch_size: 101 }, { batch_size: 0.1 }, { reproduce: 'cat {selection}' }]
      .map(change => ({ confirmation: { ...confirmation, ...change } })),
  ]) assert.throws(() => parseResearchConfig({ ...config, ...edit }, 'test'), /confirmation|evaluate/)
  assert.equal(parseResearchConfig(researchConfig, 'test').confirmation, undefined)
  assert.ok(!commandOptions({ checks: {}, stack: 'Node', env: ['SOPHON_HOLDOUT_FILE'] }).env.includes('SOPHON_HOLDOUT_FILE'))
})

test('large sweep sidecars bind the complete plan and table, including coverage and byte integrity', async () => {
  const notebook = { checks: {}, stack: 'Node', research: parseResearchConfig(config, 'test') }
  const machine = (name: string, value: unknown, corrupt = false) => {
    const bytes = new TextEncoder().encode(JSON.stringify(value))
    return {
      async run() {
        return { exit_code: 0, output: JSON.stringify({ sweep_sha256: await artifactId(bytes) }) }
      },
      async read(path: string) {
        assert.equal(path, '.sophon-sweep-' + name + '.json')
        return corrupt ? new Uint8Array() : bytes
      },
    }
  }
  const targets = Array.from({ length: 2000 }, (_, i) => 'field-' + i)
  const plan = { targets, units: [{ id: 'group', targets, expected_seconds: 1 }] }
  const table = { candidates: targets.map(target => ({ target })) }
  assert.deepEqual((await runSweepPlan(notebook, machine('plan', plan), 'p')).json, plan)
  assert.deepEqual((await runSweepMerge(notebook, machine('merge', table), 'p', 'u')).json, table)
  assert.match((await runSweepPlan(notebook, machine('plan', plan, true), 'p')).problem!, /hash mismatch/)
  assert.match((await runSweepMerge(notebook, machine('merge', table, true), 'p', 'u')).problem!, /hash mismatch/)
  const partial = { ...plan, targets: [...targets, 'missing'] }
  assert.match((await runSweepPlan(notebook, machine('plan', partial), 'p')).problem!, /every target/)
})

const gateScript = runScript.slice(0, runScript.indexOf('const reads =')) + `
if (process.env.SOPHON_HOLDOUT_FILE) process.exit(9)
const prereg_sha256 = sha(readFileSync(prereg))
function result(command, extra = {}) {
  const result = command + '.json'
  const bytes = JSON.stringify({ command, prereg_sha256, pass: true, ...extra })
  writeFileSync(result, bytes)
  return { outputs: { ...output(command), [result]: sha(bytes) }, gate: { passed: true, result }, reads: ['research/gate.mjs'] }
}
const known = { ...result('known', { threshold: 0.9, recall: 1, total: 2, recovered: 2 }), recall: 1 }
const inject = result('inject')
const response = { known, inject, reproduce: { outputs: { ...known.outputs, ...inject.outputs, ...output('analysis') } } }
console.log(JSON.stringify(response[command]))
`

const blind = `
import { readFileSync, existsSync, chmodSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
const [mode,selectionPath,privatePath] = process.argv.slice(2)
const sha = text => createHash('sha256').update(text).digest('hex')
assert(!existsSync('analysis/hyp-001/analyze.mjs'))
assert(!process.env.SOPHON_HOLDOUT_FILE)
const raw = readFileSync(selectionPath)
const data = readFileSync(privatePath)
const {items,trials,holdout} = JSON.parse(raw)
assert.equal(holdout,sha(data))
const results = items.map(({ hypothesis, prereg, markdown, candidates }) => {
  assert.equal(prereg,sha(markdown))
  const recovered = candidates.filter(c => c.index === JSON.parse(data).row).map(c => c.index)
  if (mode === 'lie') recovered.push(0)
  if (mode === 'mismatch') recovered.length = 0
  const outcome = mode === 'insufficient' ? mode : recovered.length ? 'recovered' : 'excluded'
  return { hypothesis, prereg, outcome, recovered: mode === 'insufficient' ? [] : recovered }
})
if (mode === 'crash') { console.error(data.toString()); process.exit(75) }
if (mode === 'tamper') { chmodSync(selectionPath, 0o600); writeFileSync(selectionPath, 'changed') }
console.log(JSON.stringify({ selection:sha(raw),holdout,trials,results }))
`

function worker(mode: string): Script {
  const original = researchScript()
  return async turn => {
    if (turn.role === 'screener' && turn.output === null) {
      const indexes = /indices ([0-9,]+)\./.exec(turn.request)![1]!.split(',').map(Number)
      const artifact = /Table SHA-256 ([0-9a-f]{64})/.exec(turn.request)![1]!
      const labels = indexes.map(index => ({
        index,
        label: mode === 'all' ? 'keep' : index !== 1 ? 'reject' : turn.provider === 'claude' || mode === 'uncertain' ? 'not sure' : mode === 'null' ? 'reject' : 'keep',
        artifact,
        quote: 'u-field-' + String(index).padStart(3, '0'),
      }))
      return { cell: [
        "try { await tools.Read({file_path:'/repo/research/run.mjs'}); text('REPO LEAK') } catch {}",
        "try { await fetch('https://archive.example.org/'); text('NETWORK LEAK') } catch {}",
        `const labels = ${JSON.stringify(labels)}`,
        "try { await tools.submit_screen({labels:labels.map(row=>({...row,quote:'not a real quote'}))}) } catch (e) { text('Rejected wrong quote: '+e) }",
        "text(await tools.submit_screen({labels}))",
      ].join('\n') }
    }
    const reply = await original(turn)
    if (turn.role !== 'writer' || !('cell' in reply)) return reply
    const result = /location artifact:([a-f0-9]{64}) and this exact evidence string: (\{.*?\})/.exec(turn.request)!
    const row = JSON.parse(result[2]!.replaceAll('\\"', '"'))
    const claim = { statement: 'The host evaluated this shortlist.', location: 'artifact:' + result[1], evidence: JSON.stringify(row) }
    const outcome = mode === 'null' ? 'null' : 'candidate'
    const amended = reply.cell.replace("outcome: 'null'", `outcome: '${outcome}'`).replace('claims: [', `claims: [${JSON.stringify(claim)},`)
    return { cell: amended }
  }
}

// The optional scale proof uses real local scan jobs, 20 groups of 100 distinct synthetic measurements.
const scale = `
import { readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
const [phase,prereg,arg] = process.argv.slice(2)
const sha = text => createHash('sha256').update(text).digest('hex')
const targets = Array.from({length:2000}, (_,i) => 'field-' + i)
const units = Array.from({length:20}, (_,i) => ({
  id:'u-field-' + String(i).padStart(3,'0'),targets:targets.slice(i*100,i*100+100),expected_seconds:1
}))
function emit(data) {
  const text = JSON.stringify(data)
  writeFileSync('.sophon-sweep-' + phase + '.json', text)
  console.log(JSON.stringify({sweep_sha256:sha(text)}))
}
if (phase === 'plan') emit({targets,units})
if (phase === 'unit') {
  const group = units.find(unit=>unit.id===arg)
  for (const target of group.targets) if (readFileSync(target+'.txt','utf8')!==target) process.exit(2)
  const result = JSON.stringify({unit:group.id,targets:group.targets})
  writeFileSync('candidate.json',result)
  console.log(JSON.stringify({outputs:{'candidate.json':sha(result)},tls_passes:1}))
}
if (phase === 'merge') emit({candidates:units.map(unit=>JSON.parse(readFileSync(arg+'/'+unit.id+'/candidate.json')))})
`
const scaleSweep = {
  plan: 'node research/scale.mjs plan {prereg}',
  fetch: `target={target}; printf '%s' "$target" > "$target.txt"; digest=$(sha256sum "$target.txt"); printf '{"outputs":{"%s.txt":"%.64s"}}' "$target" "$digest"`,
  unit: 'node research/scale.mjs unit {prereg} {unit}',
  merge: 'node research/scale.mjs merge {prereg} {units}',
  fetch_parallel: 12,
  fetch_rate: 1000,
}

async function study(t: TempOwner, mode: string) {
  const { repo, base } = notebook({
    config: { checks: { smoke: 'true' }, research: {
      ...config,
      ...(mode === 'scale' ? { sweep: scaleSweep } : {}),
      commands: { ...config.commands, evaluate: invoke(mode) },
      confirmation: { ...confirmation, reproduce: invoke(mode === 'drift' ? 'mismatch' : 'reproduce') },
    } },
    committed: {
      'research/gate.mjs': gateScript, 'research/blind.mjs': blind,
      ...(mode === 'scale' ? { 'research/scale.mjs': scale } : {}),
      ...(mode === 'duplicate' ? { 'private.bin': partition } : {}),
      ...(mode === 'partial' ? { 'research/run.mjs': runScript.replace('const target = arg.slice(2)', "if (arg === 'u-field-002') process.exit(2); const target = arg.slice(2)") } : {}),
    },
  })
  const dir = tempDir(t, 'sophon-blinded-')
  const file = join(dir, 'private')
  writeFileSync(file, mode === 'wrong-hash' ? 'invalid' : partition)
  const env = { ARCHIVE_TOKEN: 'fixture', SOPHON_HOLDOUT_FILE: file }
  const turns: Turn[] = []
  const run = (id: string) => runResearch(repo, join(dir, 'runs'), researchInput(base, id), {
    env,
    channel: memoryChannel({ pick: mode === 'multi' ? '/answer\nQ1: a, c' : '/answer\nQ1: a' }).channel,
    dispatch: scriptedDispatch(worker(mode), turns),
    ...(mode === 'offline' ? { scanBoxes: (local: import('../src/core/fanout.ts').ScanBoxes) => ({
      ...local, async start() { throw new Error('no isolated pool') },
    }) } : {}),
    ...(mode === 'scale' ? { scanBoxes: (local: import('../src/core/fanout.ts').ScanBoxes) => ({ ...local, pollMs: 10 }) } : {}),
  })
  if (mode === 'wrong-hash' || mode === 'duplicate') {
    await assert.rejects(run('wrong'), mode === 'wrong-hash' ? /holdout SHA-256/ : /already in the trusted notebook/)
    assert.equal(turns.length, 0)
  }
  return { input: researchInput(base, mode), turns, run, file }
}

test('screening isolates providers, binds votes and trials, reproduces after review and never reveals again', { timeout: 180_000 }, async t => {
  const { input, turns, run } = await study(t, 'success')
  const { result, deps, pulls } = await run(input.runId)
  assert.equal(result.status, 'ready', result.report)
  const receipt = checkConfirmation(deps.ledger.get('confirmation.hyp-001'))
  assert.equal(receipt.trials, 6)
  assert.equal(receipt.attempt, 1)
  assert.equal(receipt.outcome, 'recovered')
  assert.deepEqual(receipt.recovered, [1])
  assert.ok(receipt.final && receipt.verified)
  assert.equal(pulls.ready.length, 1)
  assert.equal(researchEgress(deps.domain).web_search, false)
  const dossier = new TextDecoder().decode(await (await deps.branches.view(receipt.final)).read('/dossier/hyp-001.md'))
  assert.match(dossier, /Trials: 6/)
  assert.match(dossier, /Holdout test 1 in this notebook clone: recovered/)
  const agents = turns.filter(turn => turn.role === 'screener' && turn.output === null)
  assert.deepEqual(agents.map(turn => turn.provider).sort(), ['claude', 'claude', 'codex'])
  assert.match(agents.find(turn => turn.provider === 'codex')!.request, /indices 1\./)
  assert.doesNotMatch(JSON.stringify(turns), new RegExp(secret))
  const outputs = turns.filter(turn => turn.role === 'screener').map(turn => turn.output).join(' ')
  assert.doesNotMatch(outputs, /REPO LEAK|NETWORK LEAK/)
  assert.match(outputs, /Rejected wrong quote/)
  for (const id of [receipt.selection, receipt.artifact, receipt.verified]) {
    const bytes = await deps.egress.artifacts.get(id)
    assert.ok(bytes)
    assert.equal(await artifactId(bytes), id)
    assert.doesNotMatch(new TextDecoder().decode(bytes), new RegExp(secret))
  }
  const before = turns.length
  assert.equal((await research(input, deps)).status, 'ready')
  await assert.rejects(run('another-run'), /already been reserved/)
  await assert.rejects(research(input, { ...deps, holdoutHost: undefined }), /private holdout host/)
  const artifacts = deps.egress.artifacts
  const lost = await research(input, {
    ...deps, egress: { ...deps.egress, artifacts: { ...artifacts, get: async id => id === receipt.table ? null : artifacts.get(id) } },
  })
  assert.equal(lost.status, 'blocked')
  assert.match(lost.report, /missing or changed confirmation evidence/)
  assert.equal(turns.length, before)
})

test('a notebook without setup must prove that private scan isolation works before spending on models', async t => {
  const { input, run, turns } = await study(t, 'offline')
  await assert.rejects(run(input.runId), /no isolated pool/)
  assert.equal(turns.length, 0)
})

test('a private partition mismatch stops before any model work', async t => { await study(t, 'wrong-hash') })
test('a committed copy of the private partition stops before any model work', async t => { await study(t, 'duplicate') })

test('one frozen selection pools all hypothesis trials before opening the holdout', { timeout: 180_000 }, async t => {
  const { input, run } = await study(t, 'multi')
  const { result, deps } = await run(input.runId)
  assert.equal(result.status, 'ready', result.report)
  const first = checkConfirmation(deps.ledger.get('confirmation.hyp-001'))
  const second = checkConfirmation(deps.ledger.get('confirmation.hyp-003'))
  assert.equal(first.trials, 12)
  assert.equal(second.trials, 12)
  assert.equal(first.attempt, second.attempt)
  assert.equal(first.selection, second.selection)
  assert.equal(first.verified, second.verified)
  assert.notEqual(first.prereg, second.prereg)
})

for (const [mode, matches] of [
  ['uncertain', /uncertain after independent review/],
  ['all', /exceeds the frozen program limit/],
  ['partial', /complete sweep coverage/],
  ['tamper', /changed a frozen input/],
  ['lie', /disagrees with the shortlist/],
  ['insufficient', /was insufficient/],
  ['crash', /exit 75/],
  ['drift', /reproduction disagrees/],
] as const) {
  test('private confirmation fails closed on ' + mode, { timeout: 180_000 }, async t => {
    const { input, run, turns } = await study(t, mode)
    const { result, deps, pulls } = await run(input.runId)
    assert.equal(result.status, mode === 'drift' ? 'failed' : 'blocked', result.report)
    assert.match(result.report, matches)
    assert.equal(pulls.ready.length, 0)
    assert.equal(deps.ledger.get('step:confirmation.verified'), undefined)
    assert.doesNotMatch(result.report, new RegExp(secret))
    const before = turns.length
    if (mode === 'uncertain' || mode === 'all' || mode === 'partial') {
      assert.equal(deps.ledger.get('confirmation.evaluate.reserved'), undefined)
    } else {
      assert.ok(deps.ledger.get('confirmation.evaluate.reserved'))
      if (mode === 'insufficient') assert.equal(deps.ledger.get<Confirmation>('confirmation.hyp-001')!.outcome, 'insufficient')
      assert.equal((await research(input, deps)).status, result.status)
      assert.equal(turns.length, before)
    }
  })
}

test('a calibrated null preserves its holdout decision and an interrupted reservation cannot rerun', { timeout: 180_000 }, async t => {
  const { input, run } = await study(t, 'null')
  const { result, deps } = await run(input.runId)
  assert.equal(result.status, 'ready', result.report)
  const receipt = checkConfirmation(deps.ledger.get('confirmation.hyp-001'))
  assert.equal(receipt.outcome, 'excluded')
  assert.deepEqual(receipt.recovered, [])
  assert.ok(receipt.verified)
  let calls = 0
  const replay = await research(input, {
    ...deps,
    ledger: { ...deps.ledger, get: <T>(key: string) => key === 'step:confirmation.evaluate' ? undefined : deps.ledger.get<T>(key) },
    holdoutHost: { ...deps.holdoutHost!, async execute() { calls++; throw new Error('repeated private command') } },
  })
  assert.equal(replay.status, 'blocked')
  assert.match(replay.report, /interrupted evaluate reservation/)
  assert.equal(calls, 0)
})

const proof = process.env.SOPHON_R2_PROOF
if (proof) test('scale proof on 2,000 offline targets', { timeout: 600_000 }, async t => {
  const { input, run, turns } = await study(t, 'scale')
  const { result, deps } = await run(input.runId)
  // fileLedger coalesces snapshots over 1 MiB for up to one second. Verify persistence before tempDir cleanup.
  await new Promise(resolve => setTimeout(resolve, 1100))
  assert.equal(result.status, 'ready', result.report)
  const receipt = checkConfirmation(deps.ledger.get('confirmation.hyp-001'))
  assert.deepEqual(JSON.parse(readFileSync(join(deps.dir, 'state.json'), 'utf8'))['confirmation.hyp-001'], receipt)
  assert.ok(receipt.verified && receipt.final)
  assert.equal(receipt.trials, 2020)
  const dossier = new TextDecoder().decode(await (await deps.branches.view(receipt.final)).read('/dossier/hyp-001.md'))
  const artifacts: Record<string, string> = {}
  for (const id of [receipt.selection, receipt.artifact, receipt.verified, receipt.table]) {
    const bytes = await deps.egress.artifacts.get(id)
    assert.ok(bytes && await artifactId(bytes) === id)
    artifacts[id] = new TextDecoder().decode(bytes)
  }
  const targets = JSON.parse(artifacts[receipt.table]!).candidates.flatMap((item: { targets: string[] }) => item.targets)
  assert.equal(new Set(targets).size, 2000)
  const screeners = turns.filter(turn => turn.role === 'screener' && turn.output === null).map(turn => turn.provider)
  const data = { synthetic: true, targets: targets.length, screeners, receipt, artifacts, dossier, report: result.report }
  assert.doesNotMatch(JSON.stringify(data), new RegExp(secret))
  writeFileSync(proof, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' })
})
