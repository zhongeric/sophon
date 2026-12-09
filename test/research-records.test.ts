import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { research } from '../src/core/workflows/research.ts'
import { fakePulls } from './support/develop.ts'
import { memoryChannel } from './support/fixture.ts'
import { notebook, researchConfig, researchInput, researchScript, runResearch, type ResearchScriptOptions } from './support/research.ts'
import { scriptedDispatch, type Turn } from './support/scripted-model.ts'
import { tempDir, type TempOwner } from './support/temp.ts'

const show = (origin: string, ref: string, path: string) => execFileSync('git', ['--git-dir', origin, 'show', `${ref}:${path}`]).toString()
const branches = (origin: string) => execFileSync('git', ['--git-dir', origin, 'for-each-ref', '--format=%(refname:short)']).toString().split('\n').filter(Boolean)

/** One run on a notebook with research.records, and the merge permission unless `merge` is false. */
async function recordRun(t: TempOwner, runId: string, options: ResearchScriptOptions & { merge?: false; pick?: string } = {}) {
  const config = { checks: { smoke: 'true' }, ...(options.merge === false ? {} : { merge: 'squash' }), research: { ...researchConfig, records: 'research/runs' } }
  const { repo, origin, base } = notebook({ config })
  const turns: Turn[] = []
  const pulls = fakePulls()
  const runs = tempDir(t, 'factory-record-runs-')
  const input = researchInput(base, runId)
  const run = await runResearch(repo, runs, input, {
    channel: memoryChannel({ pick: options.pick ?? '/answer\nQ1: a' }).channel,
    dispatch: scriptedDispatch(researchScript(options), turns),
    pulls,
  })
  return { ...run, origin, turns, input, runs, repo }
}

test('records: a blocked run writes its record with the next step and the frozen prereg, and merges it into the base branch (RD10)', { timeout: 300_000 }, async (t) => {
  const { result, origin, pulls, deps, input } = await recordRun(t, 'rec1', { lowRecall: true })
  assert.equal(result.status, 'blocked', result.report)
  const recordBranch = branches(origin).find((name) => name.startsWith('factory/research-rec1-record-'))
  assert.ok(recordBranch, branches(origin).join(', '))
  const record = show(origin, recordBranch, 'research/runs/rec1.md')
  assert.match(record, /^# Research run rec1: BLOCKED/)
  assert.match(record, /Calibration round 2 of hyp-001 failed \(known recall 0\.6, threshold 0\.9\)/)
  assert.match(record, /## Next step\n\nA later run picks up here\. The branch factory\/research-rec1 \(at [0-9a-f]{12}\) keeps the frozen preregs and the analysis code/)
  assert.match(record, /## prereg\/hyp-001-v\d+\.md\n\n`{5}markdown\n# Prereg/)
  // The record has no usage and no time of a resume, so the same end gives the same record.
  assert.doesNotMatch(record, /## Usage/)
  // The record branch starts at the current base branch, and holds only the record.
  assert.deepEqual(execFileSync('git', ['--git-dir', origin, 'diff', '--name-only', 'main', recordBranch]).toString(), 'research/runs/rec1.md\n')
  // The draft PR of the run branch, then the record PR, which the host marks ready and merges.
  assert.deepEqual(pulls.opened.map((pr) => pr.head), ['factory/research-rec1', recordBranch])
  assert.equal(pulls.merges.length, 1)
  assert.equal(pulls.merges[0]?.method, 'squash')
  assert.match(result.report, /- Record: research\/runs\/rec1\.md, merged into main with https:\/\/github\.com\/acme\/app\/pull\/9/)
  // A resume that ends the same way writes no second record.
  const again = await research(input, deps)
  assert.equal(again.status, 'blocked')
  assert.equal(pulls.opened.length, 2)
  assert.equal(pulls.merges.length, 1)
})

test('records: without the merge permission, the record PR stays open, and the report says so', { timeout: 300_000 }, async (t) => {
  const { result, pulls } = await recordRun(t, 'rec2', { lowRecall: true, merge: false })
  assert.equal(result.status, 'blocked', result.report)
  assert.equal(pulls.opened.length, 2)
  assert.deepEqual(pulls.merges, [])
  assert.match(result.report, /- Record: research\/runs\/rec2\.md, in https:\/\/github\.com\/acme\/app\/pull\/9, not merged: the config gives no merge permission/)
})

test('records: a ready run also writes its record, and each agent gets the records of earlier runs first', { timeout: 300_000 }, async (t) => {
  const { result, origin, turns } = await recordRun(t, 'rec3')
  assert.equal(result.status, 'ready', result.report)
  const recordBranch = branches(origin).find((name) => name.startsWith('factory/research-rec3-record-'))
  assert.ok(recordBranch)
  assert.match(show(origin, recordBranch, 'research/runs/rec3.md'), /^# Research run rec3: READY[\s\S]*## Next step\n\nReview the dossier PR/)
  for (const role of ['intake', 'surveyor', 'generator', 'preregistrar']) {
    const turn = turns.find((item) => item.role === role)
    assert.ok(turn, role)
    assert.match(turn.request, /The records of earlier runs of this notebook: \/repo\/research\/runs\/ \(one file for each run\)\. Read them first\./, role)
  }
})

test('records: a run that stops before a freeze writes a record of its surveys and hypotheses, and pushes no run branch', { timeout: 300_000 }, async (t) => {
  const { result, origin, pulls } = await recordRun(t, 'rec4', { pick: '/answer\nQ1: none' })
  assert.equal(result.status, 'stopped', result.report)
  assert.ok(!branches(origin).includes('factory/research-rec4'))
  const recordBranch = branches(origin).find((name) => name.startsWith('factory/research-rec4-record-'))
  assert.ok(recordBranch)
  const record = show(origin, recordBranch, 'research/runs/rec4.md')
  assert.match(record, /## Hypotheses/)
  assert.match(record, /## Next step\n\nNo prereg froze\. A later run starts from the surveys and the hypotheses above/)
  assert.deepEqual(pulls.opened.map((pr) => pr.head), [recordBranch])
})
