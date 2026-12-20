import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { forks } from '../src/node/forks.ts'
import { investigate } from '../src/node/investigate.ts'
import { credentials } from './support/fixture.ts'
import { scriptedDispatch, type Turn } from './support/scripted-model.ts'
import { processTempDir } from './support/temp.ts'

const cli = fileURLToPath(new URL('../sophon', import.meta.url))
test('one entry point works outside the repo and displays no credentials', () => {
  const cwd = processTempDir('sophon-doctor-')
  const env = { PATH: process.env.PATH, HOME: cwd, OPENAI_API_KEY: 'private-fixture' }
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { cwd, env, encoding: 'utf8' })
  assert.match(run('--help').stdout, /investigate/)
  const doctor = run('doctor', '--json')
  assert.equal(doctor.status, 0, doctor.stderr)
  assert.doesNotMatch(doctor.stdout + doctor.stderr, /private-fixture/)
  assert.ok(JSON.parse(doctor.stdout).models.some((m: { apiKey: boolean }) => m.apiKey))
  assert.match(run('forks', '--help').stdout, /handoff/)
  assert.notEqual(run('constructor').status, 0)
  assert.notEqual(run('forks', 'status', 'absent').status, 0)
})

function record() {
  const dir = processTempDir('investigate-')
  const src = join(dir, 'source.md')
  const brief = join(dir, 'brief.txt')
  writeFileSync(src, '# Research run test-1: BLOCKED\n- Run: test-1\n- Base: main at 1234567\n\n## Next step\nSecret-story\n')
  writeFileSync(brief, 'An observation required 30 objects. At most 24 can qualify.')
  return { src, dir, journal: join(dir, 'forks'), brief }
}

test('five private sessions can only add questions to pinned branches', async () => {
  const { src, dir, journal, brief } = record()
  const { head } = JSON.parse(await forks(['init', src, journal, '--json']))
  const turns: Turn[] = []
  const transport = { credential: credentials.claude!, dispatch: scriptedDispatch(turn => {
    if (!turn.output) return { cell: "text(await tools.Read({file_path:'/repo/brief.txt'}))" }
    if (turn.output.includes('24 can qualify')) return { cell: "text(await tools.suggest({question:'Check-" + turn.role + "?'}))" }
    return { text: 'done' }
  }, turns) }
  assert.equal(JSON.parse(await investigate([journal, '--json'], transport)).maxCalls, 30)
  assert.equal(turns.length, 0)
  const out = join(dir, 'receipts')
  const args = [journal, '--live', '--model', 'claude-opus-5-5', '--brief', brief, '--out', out, '--pin', head, '--append', '--json']
  const report = JSON.parse(await investigate(args, transport))
  assert.equal(report.results.length, 5)
  assert.equal(new Set(turns.map(t => t.role)).size, 5)
  for (const turn of turns) {
    assert.doesNotMatch(turn.request.replaceAll('Check-' + turn.role, ''), /Secret-story|Check-(design|reference|implementation|hypothesis|replication)/)
  }
  const after = JSON.parse(await forks(['verify', journal, '--pin', report.head, '--source', src, '--json']))
  assert.equal(after.checkpoints.length, 11)
  for (const row of after.checkpoints.slice(6)) {
    assert.equal(row.step.op, 'branch')
    assert.equal(row.step.from, row.step.kind)
    assert.equal(row.evidence.length, 1)
    await forks(['verify', journal, '--evidence', join(out, row.step.kind + '.json')])
  }
  await assert.rejects(investigate(args, transport), /pin/)
  assert.equal(JSON.parse(readFileSync(join(out, 'summary.json'), 'utf8')).head, report.head)
})

test('failed suggestions keep usage receipts and never mark a question answered', async () => {
  const { src, journal, dir, brief } = record()
  const initial = await forks(['init', src, journal, '--json'])
  const out = join(dir, 'failed')
  const transport = { credential: credentials.claude!, dispatch: scriptedDispatch(() => ({ text: 'no' }), []) }
  const args = [journal, '--live', '--model', 'claude-opus-5-5', '--brief', brief, '--out', out, '--append', '--kind', 'design', '--max-turns', '1']
  await assert.rejects(investigate(args, transport), /1 agent failed/)
  assert.equal(JSON.parse(readFileSync(join(out, 'design.json'), 'utf8')).usage.calls, 1)
  assert.equal(await forks(['status', journal, '--json']), initial)
})

test('an investigation can branch from a selected result without sharing its siblings', async () => {
  const { src, dir, journal, brief } = record()
  await forks(['init', src, journal])
  await forks(['record', journal, 'design', 'insufficient', '--note', 'sample-limit', '--evidence', brief])
  await forks(['record', journal, 'implementation', 'blocked', '--note', 'private-sibling'])
  const turns: Turn[] = []
  const transport = { credential: credentials.claude!, dispatch: scriptedDispatch(turn => turn.output ? { text: 'ok' } : {
    cell: "text(await tools.suggest({question:'Which prior fields overlap?'}))",
  }, turns) }
  await investigate([journal, '--from', 'f1', '--kind', 'reference', '--live', '--model', 'claude-opus-5-5', '--brief', brief,
    '--out', join(dir, 'follow'), '--append'], transport)
  assert.match(turns[0]!.request, /sample-limit/)
  assert.doesNotMatch(turns[0]!.request, /private-sibling/)
  const history = JSON.parse(await forks(['status', journal, '--json'])).checkpoints
  assert.equal(history.at(-1).step.from, 'f1')
  assert.equal(history.at(-1).step.kind, 'reference')
  await assert.rejects(investigate([journal, '--from', 'missing']), /Unknown parent/)
})
