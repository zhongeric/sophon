import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseResearchConfig } from '../src/core/research.ts'
import { memoryChannel } from './support/fixture.ts'
import { notebook, researchConfig, researchInput, researchScript, runResearch, sweepConfig } from './support/research.ts'
import { scriptedDispatch, type Script, type Turn } from './support/scripted-model.ts'
import { tempDir } from './support/temp.ts'

const config = { ...researchConfig, calibration_retry: 'clean', calibration_keep: ['analyze.mjs'] }

test('clean retry requires an explicit list of local files', () => {
  assert.deepEqual(parseResearchConfig(config, 'test').calibration_keep, ['analyze.mjs'])
  for (const calibration_keep of [[], undefined, ['../other'], ['/root'], ['a/../file'], ['.git/config'], ['a','a']]) {
    assert.throws(() => parseResearchConfig({ ...config, calibration_keep }, 'test'), /calibration_keep/)
  }
  assert.throws(() => parseResearchConfig({ ...config, calibration_retry: 'fresh' }, 'test'), /calibration_keep/)
})

test('a clean retry keeps the detector, discards the new scratch script and preserves the original run evidence', { timeout: 180_000 }, async t => {
  const { repo, base } = notebook({ config: { checks: { smoke: 'true' }, research: { ...sweepConfig({ targets: 1 }), ...config } } })
  const original = researchScript()
  const turns: Turn[] = []
  const script: Script = async turn => {
    const reply = await original(turn)
    if (turn.role !== 'builder' || !('cell' in reply)) return reply
    if (turn.request.includes('Build the analysis')) {
      return { cell: "await tools.Write({file_path:'/repo/analysis/hyp-001/search.py',content:'STALE'})\n" + reply.cell.replace('"changes":[', '"changes":[{"path":"analysis/hyp-001/search.py","why":"scratch search"},') }
    }
    return { cell: "text(await tools.Bash({command:'ls /repo/analysis/hyp-001'}))\n" + reply.cell }
  }
  const { result, deps } = await runResearch(repo, tempDir(t, 'clean-retry-'), researchInput(base, 'clean'), {
    channel: memoryChannel({ pick: '/answer\nQ1: a' }).channel,
    dispatch: scriptedDispatch(script, turns),
  })
  assert.equal(result.status, 'ready', result.report)
  const calls = turns.filter(turn => turn.role === 'builder')
  const last = calls.at(-1)!
  assert.match(last.output!, /analyze.mjs/)
  assert.doesNotMatch(last.output!, /search.py|known.txt/)
  assert.ok(deps.ledger.get('session:build.hyp-001.retry'))
  const first = deps.ledger.get<{ result: { head: string; tail: string } }>('step:calibrate.hyp-001.1')!.result
  assert.match(first.tail, /known.txt/)
  assert.ok(await (await deps.branches.view(first.head)).stat('/analysis/hyp-001/search.py'))
  const sweep = deps.ledger.get<{ result: { head: string } }>('step:sweep.hyp-001')!.result
  assert.ok(sweep.head)
  assert.ok(await (await deps.branches.view(sweep.head)).stat('/analysis/hyp-001/notes.md'))
  assert.match(result.report, /Calibration retry: clean/)
})
