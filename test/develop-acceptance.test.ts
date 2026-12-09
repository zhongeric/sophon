import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import { MemoryFileSystem } from 'nanocode-ts/bash'
import { checkRevision, parseAcceptance, verifyAcceptance, type AcceptanceCase } from '../src/core/acceptance.ts'
import type { ReviewRequest } from '../src/core/workflows/develop.ts'
import type { CheckResult } from '../src/core/checks.ts'
import { developInput, developRepo, developScript, fakePulls, plan, planTurn, runDevelop, scriptedReview, sources } from './support/develop.ts'
import { scriptedDispatch } from './support/scripted-model.ts'
import { tempDir } from './support/temp.ts'

const item: AcceptanceCase = {
  path: 'test/frozen.test.ts', failText: 'subtraction is missing or wrong', passText: 'subtraction works',
  source: `import { existsSync } from 'node:fs'
import assert from 'node:assert/strict'
const sub = existsSync(new URL('../src/sub.ts', import.meta.url)) ? (await import('../src/sub.ts')).sub : undefined
if (sub?.(7) !== 7) {
  console.log('subtraction is missing or wrong')
  assert.fail('sub(7) must return 7')
}
console.log('subtraction works')
`,
}

test('acceptance needs the expected test outcome and its own diagnostic', async () => {
  assert.throws(() => parseAcceptance({ ...item, path: '../test/a.ts' }))
  const result: CheckResult = { command: 'run', exit_code: 1, name: 'tests', output: item.failText, status: 'fail' }
  const run = (row: CheckResult, phase: 'base' | 'candidate' = 'base') => verifyAcceptance(item, phase, 'revision', async () => [row])
  assert.ok((await run(result)).ok)
  for (const change of [{ name: 'setup' }, { status: 'skipped' as const }, { exit_code: null }, { output: 'syntax error at console.log("subtraction is missing or wrong")' }])
    assert.equal((await run({ ...result, ...change })).ok, false)
  const passing = { ...result, status: 'pass' as const, exit_code: 0 }
  assert.equal((await run(passing)).ok, false)
  assert.equal((await run(passing, 'candidate')).ok, false)
  assert.ok((await run({ ...passing, output: '# subtraction works' }, 'candidate')).ok)
})

test('a candidate with a missing or modified test cannot get a pass', async () => {
  const tree = MemoryFileSystem.create({ files: { '/test/README': '' } })
  const run = () => checkRevision(item, 'candidate', 'revision', tree, async () => assert.fail('a modified case ran'))
  assert.match((await run()).detail, /missing/)
  await tree.write('/' + item.path, new TextEncoder().encode("console.log('subtraction works')"), false)
  const changed = await run()
  assert.equal(changed.ok, false)
  assert.match(changed.detail, /differs from the frozen case/)
})

test('develop keeps the case, repairs the failing candidate, and gates ready on the new head', { timeout: 120_000 }, async (t) => {
  const { repo, origin } = developRepo()
  const input = { ...(await developInput(repo, 'accept-repair')), acceptance: item }
  const github = fakePulls([true])
  const result = await runDevelop(repo, tempDir(t, 'factory-acceptance-'), {
    input, runId: input.runId, pulls: github.pulls, remoteCommits: true, review: scriptedReview([[]], []),
    dispatch: scriptedDispatch(developScript({ reproduce: { test: item.path, fix: sources.subOfOne } }), []),
  })
  assert.equal(result.status, 'ready', result.report)
  assert.match(result.report, /Base `[a-f0-9]+` — expected failure/)
  assert.match(result.report, /Candidate `[a-f0-9]+` — gate failed/)
  assert.match(result.report, /Candidate `[a-f0-9]+` — pass/)
  assert.deepEqual(github.state.ready, [9])
  assert.equal(execFileSync('git', ['show', `${result.branch}:${item.path}`], { cwd: origin, encoding: 'utf8' }), item.source)
})

test('a green baseline ends before intake, builds, or a PR', async (t) => {
  const { repo } = developRepo()
  const input = { ...(await developInput(repo, 'accept-green')), acceptance: { ...item, source: "console.log('subtraction works')\n" } }
  const github = fakePulls([])
  const result = await runDevelop(repo, tempDir(t, 'factory-acceptance-'), {
    input, runId: input.runId, pulls: github.pulls, dispatch: () => { throw new Error('unexpected agent call') },
  })
  assert.equal(result.status, 'failed')
  assert.match(result.report, /Base `[a-f0-9]+` — gate failed \(exit 0\)/)
  assert.deepEqual(github.state.opened, [])
})

test('the planner assigns feature and compatibility cases, and both pass on the repaired SHA', { timeout: 120_000 }, async (t) => {
  const { repo } = developRepo()
  const input = await developInput(repo, 'planned-evidence')
  const keep = {
    path: 'test/frozen-add.test.ts', failText: 'addition changed', passText: 'addition preserved',
    source: "import { add } from '../src/math.ts'\nif (add(2, 3) !== 5) { console.log('addition changed'); throw Error() }\nconsole.log('addition preserved')\n",
  }
  const done = [
    { check: 'An omitted operand defaults to zero', command: 'test subtraction', evidence: { kind: 'case', owner: 'sub', base: 'fails', test: item } },
    { check: 'Addition still works', command: 'test addition', evidence: { kind: 'case', owner: '@parent', base: 'passes', test: keep } },
  ]
  const script = developScript({ reproduce: { test: item.path, fix: sources.subOfOne } })
  const requests: ReviewRequest[] = []
  const result = await runDevelop(repo, tempDir(t, 'factory-plan-evidence-'), {
    input, runId: input.runId, pulls: fakePulls([true]).pulls, remoteCommits: true, review: scriptedReview([[]], requests),
    dispatch: scriptedDispatch((turn) =>
      turn.role === 'planner' && turn.output === null && planTurn(turn.request)
        ? { cell: `await tools.submit_plan(${JSON.stringify({ ...plan, done })})` }
        : script(turn), []),
  })
  assert.equal(result.status, 'ready', result.report)
  assert.match(result.report, /D1\*\* An omitted operand defaults to zero \(sub\)[^]*?base `[^\x60]+` — expected failure[^]*?candidate `[^\x60]+` — gate failed/)
  assert.match(result.report, /D2\*\* Addition still works \(@parent\)[^]*?base `[^\x60]+` — pass/)
  const passing = [...result.report.matchAll(/candidate `([a-f0-9]+)` — pass/g)].map((match) => match[1])
  assert.ok(passing.length >= 3)
  assert.equal(passing[0], passing.at(-1))
  assert.doesNotMatch(result.report, /Passing evidence missing/)
  assert.deepEqual(requests[0]?.acceptancePaths, [item.path, keep.path])
})
