import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { coreSections, freezePrereg } from '../src/core/prereg.ts'
import { parseResearchConfig } from '../src/core/research.ts'
import { trialAssignment, type TrialReceipt } from '../src/core/research-trial.ts'
import { research } from '../src/core/workflows/research.ts'
import { memoryChannel } from './support/fixture.ts'
import { notebook, researchConfig, researchInput, researchScript, runResearch, runScript } from './support/research.ts'
import { scriptedDispatch, type Turn } from './support/scripted-model.ts'
import { tempDir } from './support/temp.ts'

const id = 'prospective-1'
const fixed = { id, seed: '5'.repeat(64) }
const config = { ...researchConfig, calibration_policy: 'detector', calibration_trial: fixed, calibration_keep: ['analyze.mjs'] }

test('a trial must predeclare its ID, seed, detector policy and clean files without choosing a mode', () => {
  assert.deepEqual(parseResearchConfig(config, 'test').calibration_trial, fixed)
  for (const edit of [
    { calibration_policy: 'frozen' }, { calibration_policy: undefined }, { calibration_retry: 'clean' },
    { calibration_keep: undefined }, { calibration_keep: ['../other'] }, { calibration_trial: { id } },
    { calibration_trial: { id, seed: 'short' } }, { calibration_trial: { ...fixed, id: 'n/a' } },
  ]) assert.throws(() => parseResearchConfig({ ...config, ...edit }, 'test'), /calibration_/)
})

const hash = (parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const hypothesis = 'hyp-001'
const frozen = await freezePrereg({
  hypothesis, known_recall: 0.9,
  sections: [...coreSections, 'Holdout'].map(name => ({ name, text: name + ' of ' + hypothesis + '.' })),
}, {}, { version: 2 })

const case_id = hash([hypothesis, frozen.sha256])
const modes = ['resume', 'fresh', 'metrics', 'clean']
const seeds = new Map<string, string>()
// Exercise all four deterministic arms on synthetic data.
for (let i = 0; i < 128; i++) {
  const seed = hash([String(i)])
  const assignment = hash([id, seed, case_id])
  seeds.set(modes[parseInt(assignment[0]!, 16) % 4]!, seed)
}

test('assignment matches independent SHA-256 and spans the four arms', async () => {
  assert.equal(seeds.size, 4)
  for (const [mode, seed] of seeds) {
    const expected = { mode, case_id, assignment: hash([id, seed, case_id]) }
    assert.deepEqual(await trialAssignment(id, seed, hypothesis, frozen.sha256), expected)
  }
})

const script = runScript.slice(0, runScript.indexOf('const reads =')) + `
const prereg_sha256 = sha(readFileSync(prereg))
function gate(command, pass, metrics) {
  const result = command + '.json'
  const data = JSON.stringify({ command, prereg_sha256, pass, ...metrics })
  writeFileSync(result, data)
  return { outputs: { ...output(command), [result]: sha(data) }, reads: ['analysis/' + id + '/analyze.mjs'], gate: { passed: pass, result } }
}
const recall = analysis.recall
const known = { ...gate('known', recall >= 0.9, { threshold: 0.9, recall }), recall }
const inject = gate('inject', !process.env.BOTH, {})
const data = { known, inject, reproduce: { outputs: { ...known.outputs, ...inject.outputs, ...output('analysis') } } }[command]
console.log(JSON.stringify(data))
if (data.gate?.passed === false) process.exitCode = 1
`

for (const mode of ['resume', 'fresh', 'metrics', 'clean', 'both']) {
  test('prospective retry trial ' + mode + ' records assignment, outcome and replay exactly once', { timeout: 180_000 }, async t => {
    const seed = seeds.get(mode === 'both' ? 'resume' : mode)!
    const invoke = (name: string) => (mode === 'both' ? 'BOTH=1 ' : '') + 'node research/trial.mjs ' + name + ' {prereg}'
    const domain = {
      ...config, calibration_trial: { id, seed }, calibration_keep: mode === 'clean' ? ['analyze.mjs', 'missing.py'] : ['analyze.mjs'],
      commands: { ...config.commands, known: invoke('known'), inject: invoke('inject'), reproduce: invoke('reproduce') },
    }
    const { repo, base } = notebook({
      config: { checks: { smoke: 'true' }, research: domain },
      committed: { 'research/trial.mjs': script },
    })
    const input = researchInput(base, 'trial-' + mode)
    const runs = tempDir(t, 'sophon-trial-')
    const turns: Turn[] = []
    const { deps, result } = await runResearch(repo, runs, input, {
      channel: memoryChannel({ pick: '/answer\nQ1: a' }).channel,
      dispatch: scriptedDispatch(researchScript({ lowRecall: mode !== 'resume' }), turns),
    })
    const read = (): TrialReceipt => JSON.parse(readFileSync(join(runs, input.runId, 'trial.json'), 'utf8'))
    const receipt = read()
    assert.equal(receipt.model, input.models.builder.model)
    assert.equal(receipt.experiment, id)
    assert.equal(receipt.seed, seed)
    assert.equal(receipt.cases.length, mode === 'both' ? 0 : 1, result.report)
    if (mode === 'both') return
    const item = receipt.cases[0]!
    assert.equal(item.mode, mode)
    assert.equal(item.case_id, case_id)
    assert.equal(item.recall, 0.5)
    assert.equal(item.threshold, 0.9)
    assert.equal(item.status, mode === 'clean' ? 'blocked' : mode === 'resume' ? 'passed' : 'failed', result.report)
    assert.equal(item.retry_recall, mode === 'clean' ? null : mode === 'resume' ? 0.95 : 0.6)
    assert.equal(item.reproduction, mode === 'resume' ? true : null, result.report)
    if (mode === 'resume') assert.match(item.reproduction_artifact!, /^[0-9a-f]{64}$/)
    if (mode === 'clean') assert.match(item.reason, /missing.py/)
    if (mode === 'metrics') {
      assert.ok(deps.ledger.get('session:build.hyp-001.retry'))
      const output = turns.filter(turn => turn.role === 'builder').map(turn => turn.output).join('\n')
      assert.match(output, /known recall 0\.5 is below the threshold 0\.9/)
      assert.doesNotMatch(output, /known\.json|inject\.json/)
    }
    assert.equal(item.usd, item.model_usd! + item.compute_usd!)
    const before = turns.length
    await research(input, deps)
    assert.deepEqual(read(), receipt)
    assert.equal(turns.length, before)
    deps.domain.config.calibration_trial!.seed = 'a'.repeat(64)
    await assert.rejects(research(input, deps), /trial changed/)
  })
}
