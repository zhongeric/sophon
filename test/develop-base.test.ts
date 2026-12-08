import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { test } from 'node:test'
import { hasConflictMarkers } from '../src/core/merge.ts'
import { PausedError } from '../src/core/questions.ts'
import { develop, type ReviewRequest } from '../src/core/workflows/develop.ts'
import { git } from '../src/node/git.ts'
import { fileLedger } from '../src/node/ledger.ts'
import { developInput, developScript, developRepo, fakePulls, mergeCommit, pauseAtCi, pushBase, runDevelop, scriptedReview, sources } from './support/develop.ts'
import { parents } from './support/base-merge.ts'
import { scriptedDispatch, type Turn } from './support/scripted-model.ts'
import { tempDir, type TempOwner } from './support/temp.ts'

const runsDir = (t: TempOwner) => tempDir(t, 'factory-runs-')

/** The rounds of the repair turns, in order. A repair turn is the first request of a turn with a repair prompt. */
const repairRounds = (turns: Turn[]) =>
  turns.filter((turn) => turn.role === 'builder' && turn.output === null).flatMap((turn) => [...turn.request.matchAll(/Repair round (\d+) of/g)].at(-1)?.[1] ?? [])
/** What the fixer read in /review/repair.txt, in order. */
const repairTexts = (turns: Turn[]) => turns.filter((turn) => turn.role === 'builder' && turn.output?.includes('repair.txt: ')).map((turn) => turn.output ?? '')

test('develop: a base that moves without a conflict, also on a file of the change, gets a merge commit and CI again, no new review pass, and the run merges the new head', { timeout: 240_000 }, async (t) => {
  const { repo, origin } = developRepo(undefined, { merge: 'squash' })
  const dir = runsDir(t)
  const github = fakePulls([true])
  const requests: ReviewRequest[] = []
  const review = scriptedReview([[]], requests)
  const input = await developInput(repo, 'base-clean')
  // The base adds src/sub.ts as the builder does, so the merge brings a file of the change without a conflict.
  const base = pushBase(origin, { 'docs/base.md': '# Base\n', 'src/sub.ts': sources.sub })
  // The run pauses at the CI of the base merge. The resume replays the base check and merges the base no second time.
  await assert.rejects(runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), []), input, pulls: pauseAtCi(github.pulls, 2), review, runId: 'base-clean' }), PausedError)
  const turns: Turn[] = []
  const result = await runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), turns), input, pulls: github.pulls, review, runId: 'base-clean' })
  assert.equal(result.status, 'ready', result.report)
  assert.deepEqual(turns, [])

  // One base merge with two parents, CI on its head, and the merge at that head. A clean merge gets no review pass (D22).
  assert.equal(github.state.shas.length, 2)
  const [built, head] = github.state.shas as [string, string]
  assert.deepEqual(parents(origin, head), [built, base])
  assert.deepEqual(github.state.merges, [{ pr: 9, method: 'squash', sha: head }])
  assert.deepEqual(result.merge, { method: 'squash', sha: mergeCommit })
  assert.deepEqual(requests.map((request) => [request.head, request.base]), [[built, input.base]])
  const ledger = fileLedger(join(dir, 'base-clean', 'state.json'))
  assert.deepEqual(ledger.get('step:base-check.1'), { result: { point: 'ready', base, moved: true, merge: { files: ['docs/base.md', 'src/sub.ts'], conflicts: [] } } })
  for (const key of ['step:base-check.2', 'step:base-check.3', `ci:ci.head.${head}`]) assert.ok(ledger.get(key), key)
  assert.equal(ledger.get('step:base-check.4'), undefined)
  assert.match(result.report, new RegExp(`^## Base merges\\n\\n- Before ready: ${base.slice(0, 12)}, clean\\. Files: docs/base\\.md, src/sub\\.ts\\n`, 'm'))
  assert.match(result.report, new RegExp(`^## Merge tries\\n\\n- Try 1: merged as ${mergeCommit}\\n`, 'm'))
  assert.match(result.report, /^- \[x\] CI green on the head: /m)
  assert.match(result.report, /^- \[x\] Review loop PASS on the head, at least 1 pass: pass 1: PASS$/m)

  // A resume of the finished run makes no new base merge and no new merge call, also when the base moved again.
  pushBase(origin, { 'docs/later.md': '# Later\n' })
  const again = await runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), []), input, pulls: github.pulls, review, runId: 'base-clean' })
  assert.equal(again.report, result.report)
  assert.equal(github.state.merges.length, 1)
  assert.equal(github.state.shas.length, 2)
})

test('develop: a base merge with a conflict on a file of the change gets a repair round, a new review pass, and the run merges', { timeout: 240_000 }, async (t) => {
  const { repo, origin } = developRepo(undefined, { merge: 'squash' })
  const dir = runsDir(t)
  const github = fakePulls([true])
  const requests: ReviewRequest[] = []
  const review = scriptedReview([[], []], requests)
  const theirs = 'export function sub(a: number, b: number): number {\n  return -(b - a)\n}\n'
  const base = pushBase(origin, { 'src/sub.ts': theirs, 'docs/base.md': '# Base\n' })
  const turns: Turn[] = []
  const script = developScript({ resolved: { 'src/sub.ts': sources.sub } })
  const result = await runDevelop(repo, dir, { dispatch: scriptedDispatch(script, turns), pulls: github.pulls, review, runId: 'base-conflict' })
  assert.equal(result.status, 'ready', result.report)

  // One repair round of the shared budget, with the base merge as its cause and the files that conflict.
  const at = base.slice(0, 12)
  assert.deepEqual(repairRounds(turns), ['1'])
  assert.ok(turns.some((turn) => turn.role === 'builder' && /The files that conflict: src\/sub\.ts\..*remove the conflict markers/s.test(turn.request)))
  assert.match(repairTexts(turns)[0] ?? '', new RegExp(`# The merge of the base ${at} has conflicts.*- src/sub\\.ts`, 's'))
  assert.match(result.report, new RegExp(`^- Round 1, base merge: ${at} conflicts in src/sub\\.ts\\. repair 1: the conflicts of the base merge are resolved$`, 'm'))
  assert.match(result.report, new RegExp(`^- Before ready: ${at}, conflict in src/sub\\.ts\\. Files: docs/base\\.md, src/sub\\.ts$`, 'm'))

  // The head is the merge commit of the fixer, with two parents and no conflict markers. A new review pass reviewed it from the new merge base.
  assert.equal(github.state.shas.length, 2)
  const [built, head] = github.state.shas as [string, string]
  assert.deepEqual(parents(origin, head), [built, base])
  const show = (path: string) => execFileSync('git', ['--git-dir', origin, 'show', `${head}:${path}`]).toString()
  assert.equal(show('src/sub.ts'), sources.sub)
  assert.equal(hasConflictMarkers(show('src/sub.ts')), false)
  assert.equal(show('docs/base.md'), '# Base\n')
  assert.deepEqual(requests.map((request) => [request.head, request.base]), [[built, (await developInput(repo, 'x')).base], [head, base]])
  // The changes after the first pass hold the base changes of the merge, so the new pass reviews the whole change (D22).
  assert.deepEqual(requests.map((request) => request.from), [undefined, undefined])
  assert.match(result.report, /^- \[x\] Review loop PASS on the head, at least 1 pass: pass 1: PASS, pass 2: PASS$/m)
  assert.deepEqual(github.state.merges, [{ pr: 9, method: 'squash', sha: head }])
  assert.deepEqual(result.merge, { method: 'squash', sha: mergeCommit })
})

test('develop: a base merge whose fixer keeps its side of the conflict gets the merge commit with the tree of the head, and the run merges', { timeout: 240_000 }, async (t) => {
  const { repo, origin } = developRepo(undefined, { merge: 'squash' })
  const github = fakePulls([true])
  const review = scriptedReview([[], []], [])
  const base = pushBase(origin, { 'src/sub.ts': 'export function sub(a: number, b: number): number {\n  return -(b - a)\n}\n' })
  const script = developScript({ resolved: { 'src/sub.ts': sources.sub } })
  const result = await runDevelop(repo, runsDir(t), { dispatch: scriptedDispatch(script, []), pulls: github.pulls, review, runId: 'base-keep' })
  assert.equal(result.status, 'ready', result.report)

  const [built, head] = github.state.shas as [string, string]
  assert.deepEqual(parents(origin, head), [built, base])
  const tree = (sha: string) => execFileSync('git', ['--git-dir', origin, 'rev-parse', `${sha}^{tree}`]).toString().trim()
  assert.equal(tree(head), tree(built))
  assert.deepEqual(github.state.merges, [{ pr: 9, method: 'squash', sha: head }])
})

test('develop: in a base merge with a conflict, the static rules skip the files that the base brings', { timeout: 240_000 }, async (t) => {
  const { repo, origin } = developRepo(undefined, { merge: 'squash' })
  const github = fakePulls([true])
  const review = scriptedReview([[], []], [])
  // A .log file breaks a static rule. The base brings it, so the checkpoint of the fixer does not refuse it.
  const base = pushBase(origin, { 'src/sub.ts': 'export function sub(a: number, b: number): number {\n  return -(b - a)\n}\n', 'notes/base.log': 'base\n' })
  const script = developScript({ resolved: { 'src/sub.ts': 'export const sub = (a: number, b: number) => a - b\n' } })
  const result = await runDevelop(repo, runsDir(t), { dispatch: scriptedDispatch(script, []), pulls: github.pulls, review, runId: 'base-rules' })
  assert.equal(result.status, 'ready', result.report)

  const [built, head] = github.state.shas as [string, string]
  assert.deepEqual(parents(origin, head), [built, base])
  assert.equal(execFileSync('git', ['--git-dir', origin, 'show', `${head}:notes/base.log`]).toString(), 'base\n')
})

test('develop: CI red only on the merge with a moved base gets the base merge before the repair round, the fixer reproduces the failure, and the run merges', { timeout: 240_000 }, async (t) => {
  const { repo, origin } = developRepo(undefined, { merge: 'squash' })
  const dir = runsDir(t)
  const github = fakePulls([false, true])
  const requests: ReviewRequest[] = []
  const review = scriptedReview([[], []], requests)
  const input = await developInput(repo, 'base-repair')
  // The base test imports src/sub.ts, which only the branch has, so the failure exists only on the merge with the base.
  const base = pushBase(origin, { 'test/base.test.ts': sources.baseTest })
  const script = developScript({ reproduce: { test: 'test/base.test.ts', fix: sources.subOfOne } })
  // The run pauses at the CI of the repair, after its review pass. The resume replays the base check and the round.
  const first: Turn[] = []
  await assert.rejects(runDevelop(repo, dir, { dispatch: scriptedDispatch(script, first), input, pulls: pauseAtCi(github.pulls, 2), review, runId: 'base-repair' }), PausedError)
  const second: Turn[] = []
  const result = await runDevelop(repo, dir, { dispatch: scriptedDispatch(script, second), input, pulls: github.pulls, review, runId: 'base-repair' })
  assert.equal(result.status, 'ready', result.report)
  assert.deepEqual(result.merge, { method: 'squash', sha: mergeCommit })
  assert.deepEqual(second, [])

  // One repair round, after the base merge. The fixer reproduced the failure on the merged tree, then fixed it.
  const at = base.slice(0, 12)
  assert.deepEqual(repairRounds(first), ['1'])
  const output = first.filter((turn) => turn.role === 'builder' && turn.output).map((turn) => turn.output).join('\n')
  assert.match(output, /before the fix: .*status\W+fail/)
  assert.match(output, /after the fix: .*status\W+pass/)
  const prompt = first.find((turn) => turn.role === 'builder' && turn.output === null && /Repair round 1 of/.test(turn.request))?.request ?? ''
  assert.match(prompt, /The cause: CI, CI \(pull_request\) failed on [0-9a-f]{12}\./)
  assert.match(prompt, new RegExp(`- The host merged the base ${at} into the branch before this round\\. The files of the merge: test/base\\.test\\.ts\\.`))
  assert.match(prompt, /Fix the cause, not the check\./)
  assert.match(repairTexts(first)[0] ?? '', new RegExp(`# CI failed on .*# The host merged the base ${at} into the branch before this round.*- test/base\\.test\\.ts`, 's'))

  // The head of the repair is the fix on the merge commit of the built head and the base. The merge goes to that head.
  assert.equal(github.state.shas.length, 2)
  const [built, head] = github.state.shas
  assert.ok(built)
  assert.ok(head)
  const [baseMerge] = parents(origin, head)
  assert.ok(baseMerge)
  assert.deepEqual(parents(origin, baseMerge), [built, base])
  assert.deepEqual(github.state.merges, [{ pr: 9, method: 'squash', sha: head }])
  execFileSync('git', ['--git-dir', origin, 'merge-base', '--is-ancestor', baseMerge, head])
  assert.equal(execFileSync('git', ['--git-dir', origin, 'show', `${head}:src/sub.ts`]).toString(), sources.subOfOne)
  // The first pass reviewed the built head from the old base, and the pass of the repair the head from the new merge base.
  assert.deepEqual(requests.map((request) => [request.head, request.base]), [[built, input.base], [head, base]])

  const ledger = fileLedger(join(dir, 'base-repair', 'state.json'))
  assert.deepEqual(ledger.get('step:base-check.repair.1'), {
    result: { point: 'repair', round: 1, base, moved: true, merge: { files: ['test/base.test.ts'], conflicts: [] } },
  })
  for (const key of ['step:base-check.1', 'step:base-check.2']) assert.equal(ledger.get<{ result: { moved: boolean } }>(key)?.result.moved, false, key)
  for (const key of ['step:base-check.repair.2', 'step:base-check.3', 'step:finish-merge.repair.1', 'step:repair.2']) assert.equal(ledger.get(key), undefined, key)
  assert.match(result.report, new RegExp(`^## Base merges\\n\\n- Before repair round 1: ${at}, clean\\. Files: test/base\\.test\\.ts\\n\\n`, 'm'))
  assert.match(result.report, /^- Round 1, CI: CI \(pull_request\) failed on [0-9a-f]{12}\. repair 1: sub of one number$/m)
})

test('develop: a conflict of the base merge before a CI repair round joins that round, and the run merges', { timeout: 240_000 }, async (t) => {
  const { repo, origin } = developRepo(undefined, { merge: 'squash' })
  const github = fakePulls([false, true])
  const requests: ReviewRequest[] = []
  const review = scriptedReview([[], []], requests)
  const input = await developInput(repo, 'base-repair-conflict')
  const base = pushBase(origin, { 'src/sub.ts': 'export function sub(a: number, b: number): number {\n  return -(b - a)\n}\n', 'docs/base.md': '# Base\n' })
  const turns: Turn[] = []
  const script = developScript({ resolved: { 'src/sub.ts': sources.sub } })
  const dir = runsDir(t)
  const result = await runDevelop(repo, dir, { dispatch: scriptedDispatch(script, turns), input, pulls: github.pulls, review, runId: 'base-repair-conflict' })
  assert.equal(result.status, 'ready', result.report)
  assert.deepEqual(result.merge, { method: 'squash', sha: mergeCommit })

  // One repair round with the CI cause and the files that conflict.
  const at = base.slice(0, 12)
  assert.deepEqual(repairRounds(turns), ['1'])
  const prompt = turns.find((turn) => turn.role === 'builder' && turn.output === null && /Repair round 1 of/.test(turn.request))?.request ?? ''
  assert.match(prompt, /The cause: CI, CI \(pull_request\) failed on [0-9a-f]{12}\./)
  assert.match(prompt, /- The CI logs: \/review\/ci-failure\.txt/)
  assert.match(prompt, /- The files that conflict: src\/sub\.ts\./)
  assert.match(prompt, new RegExp(`- The host merged the base ${at} into the branch before this round\\. The files of the merge: docs/base\\.md, src/sub\\.ts\\.`))
  assert.match(prompt, /remove the conflict markers\. Then fix the cause, not the check\./)
  assert.match(repairTexts(turns)[0] ?? '', /# CI failed on .*The files that conflict: src\/sub\.ts\. The merge is in progress\./s)

  // The head is the merge commit of the fixer, with no conflict markers.
  assert.equal(github.state.shas.length, 2)
  const [built, head] = github.state.shas
  assert.ok(built)
  assert.ok(head)
  assert.deepEqual(parents(origin, head), [built, base])
  const show = (path: string) => execFileSync('git', ['--git-dir', origin, 'show', `${head}:${path}`]).toString()
  assert.equal(show('src/sub.ts'), sources.sub)
  assert.equal(hasConflictMarkers(show('src/sub.ts')), false)
  assert.equal(show('docs/base.md'), '# Base\n')
  assert.deepEqual(requests.map((request) => [request.head, request.base]), [[built, input.base], [head, base]])
  assert.deepEqual(github.state.merges, [{ pr: 9, method: 'squash', sha: head }])
  assert.deepEqual(fileLedger(join(dir, 'base-repair-conflict', 'state.json')).get('step:finish-merge.repair.1'), { result: [] })
  assert.match(result.report, new RegExp(`^- Round 1, CI: CI \\(pull_request\\) failed on ${built.slice(0, 12)}\\. repair 1: the conflicts of the base merge are resolved$`, 'm'))
  assert.match(result.report, new RegExp(`^- Before repair round 1: ${at}, conflict in src/sub\\.ts\\. Files: docs/base\\.md, src/sub\\.ts$`, 'm'))
})

test('develop: when the base merge before a CI repair round fixes the failure and the fixer blocks, the host pushes the merge commit, CI passes, and the run merges', { timeout: 240_000 }, async (t) => {
  const { repo, origin } = developRepo(undefined, { merge: 'squash' })
  const dir = runsDir(t)
  const github = fakePulls([false, true])
  const requests: ReviewRequest[] = []
  const review = scriptedReview([[]], requests)
  const input = await developInput(repo, 'base-fixes')
  const base = pushBase(origin, { 'docs/base.md': '# Base\n' })
  const turns: Turn[] = []
  const result = await runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript({ blockRepair: 1 }), turns), input, pulls: github.pulls, review, runId: 'base-fixes' })
  assert.equal(result.status, 'ready', result.report)
  assert.deepEqual(result.merge, { method: 'squash', sha: mergeCommit })
  assert.deepEqual(repairRounds(turns), ['1'])

  // The pushed head of the round is the merge commit of the built head and the base, without a change of the fixer.
  assert.equal(github.state.shas.length, 2)
  const [built, head] = github.state.shas
  assert.ok(built)
  assert.ok(head)
  assert.deepEqual(parents(origin, head), [built, base])
  // The rerun of the red CI comes before the round and fails.
  assert.deepEqual(github.state.reruns, [1])
  // The pass reviewed the built head. The clean base merge of the round needs no pass (D22).
  assert.deepEqual(requests.map((request) => [request.head, request.base]), [[built, input.base]])
  assert.deepEqual(github.state.merges, [{ pr: 9, method: 'squash', sha: head }])
  assert.deepEqual(fileLedger(join(dir, 'base-fixes', 'state.json')).get('step:blocked.1'), { result: true })
  assert.match(result.report, /^- Round 1, CI: CI \(pull_request\) failed on [0-9a-f]{12}\. Blocked: the failure does not occur here$/m)
})

test('develop: a conflicted CI repair skips unchanged task-scoped base files but checks fixer edits', { timeout: 240_000 }, async (t) => {
  const { repo, origin } = developRepo(undefined, { merge: 'squash' })
  const github = fakePulls([false, true])
  const input = await developInput(repo, 'base-repair-rules')
  const base = pushBase(origin, {
    'src/sub.ts': 'export function sub(a: number, b: number): number {\n  return -(b - a)\n}\n',
    'test/base.log': 'base\n',
    'test/base.test.ts': sources.baseTest,
  })
  const fixed = sources.baseTest.replace('sub(5)', 'sub(5, 0)')
  const log = {
    summary: 'resolve the conflict and fix the base test',
    changes: ['src/sub.ts', 'test/base.test.ts'].map((path) => ({ path, why: 'repair CI' })),
    tests: ['test/base.test.ts'],
    blocked: '',
  }
  const turns: Turn[] = []
  const script = developScript()
  const result = await runDevelop(repo, runsDir(t), {
    input, pulls: github.pulls, review: scriptedReview([[], []], []), runId: 'base-repair-rules',
    dispatch: scriptedDispatch((turn) => {
      if (turn.role !== 'builder' || turn.output !== null || !/Repair round 1 of/.test(turn.request)) return script(turn)
      return {
        cell: [
          `await tools.Write({ file_path: '/repo/src/sub.ts', content: ${JSON.stringify(sources.sub)} })`,
          `await tools.Write({ file_path: '/repo/test/base.log', content: 'fixer edit' })`,
          `try { await tools.checkpoint({ message: 'edit the base log' }); text('BASE LOG EDIT COMMITTED') } catch (error) { text(String(error)) }`,
          `await tools.Write({ file_path: '/repo/test/base.log', content: 'base\\n' })`,
          `await tools.Write({ file_path: '/repo/test/base.test.ts', content: ${JSON.stringify(fixed.replace(', 5)', ', 6)'))} })`,
          `await tools.checkpoint({ message: 'resolve the conflict and edit the base test' })`,
          `try { await tools.submit_build_log(${JSON.stringify(log)}); text('FAILING BASE TEST ACCEPTED') } catch (error) { text(String(error)) }`,
          `await tools.Write({ file_path: '/repo/test/base.test.ts', content: ${JSON.stringify(fixed)} })`,
          `await tools.checkpoint({ message: 'fix the base test' })`,
          `try { await tools.submit_build_log(${JSON.stringify({ ...log, changes: log.changes.slice(0, 1) })}); text('MISSING BASE EDIT ACCEPTED') } catch (error) { text(String(error)) }`,
          `await tools.submit_build_log(${JSON.stringify(log)})`,
        ].join('\n'),
      }
    }, turns),
  })
  assert.equal(result.status, 'ready', result.report)
  assert.deepEqual(result.merge, { method: 'squash', sha: mergeCommit })
  assert.deepEqual(repairRounds(turns), ['1'])
  const output = turns.filter((turn) => turn.role === 'builder' && /Repair round 1 of/.test(turn.request)).map((turn) => turn.output ?? '').join('\n')
  assert.match(output, /checkpoint refused:.*test\/base.log:1: Remove test\/base.log from the change/)
  assert.match(output, /the targeted tests failed \([^)]*test\/base.test.ts[^)]*\)/)
  assert.match(output, /list every changed file in changes: missing test\/base.test.ts/)
  assert.doesNotMatch(output, /BASE LOG EDIT COMMITTED|FAILING BASE TEST ACCEPTED|MISSING BASE EDIT ACCEPTED/)
  const head = github.state.shas.at(-1) ?? ''
  execFileSync('git', ['--git-dir', origin, 'merge-base', '--is-ancestor', base, head])
  assert.equal(execFileSync('git', ['--git-dir', origin, 'show', `${head}:test/base.log`]).toString(), 'base\n')
  assert.equal(execFileSync('git', ['--git-dir', origin, 'show', `${head}:test/base.test.ts`]).toString(), fixed)
})

test('develop: a resumed ledger with a repair round from before the base check of CI repairs merges no base under that round', { timeout: 240_000 }, async (t) => {
  const { repo, origin } = developRepo()
  const dir = runsDir(t)
  const github = fakePulls([false, true])
  const review = scriptedReview([[], []], [])
  const input = await developInput(repo, 'old-repair')
  await assert.rejects(runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), []), input, pulls: pauseAtCi(github.pulls, 2), review, runId: 'old-repair' }), PausedError)
  const path = join(dir, 'old-repair', 'state.json')
  const ledger = fileLedger(path)
  assert.equal(ledger.get<{ result: { moved: boolean } }>('step:base-check.repair.1')?.result.moved, false)
  // A ledger from before the check has round 1 without it. The base moves before the resume.
  ledger.put('step:base-check.repair.1', undefined)
  const base = pushBase(origin, { 'docs/base.md': '# Base\n' })
  const turns: Turn[] = []
  const result = await runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), turns), input, pulls: github.pulls, review, runId: 'old-repair' })
  assert.equal(result.status, 'ready', result.report)
  assert.deepEqual(repairRounds(turns), [])
  assert.equal(fileLedger(path).get('step:base-check.repair.1'), undefined)
  // The check before ready merges the base.
  assert.match(result.report, new RegExp(`^## Base merges\\n\\n- Before ready: ${base.slice(0, 12)}, clean\\. Files: docs/base\\.md\\n\\n`, 'm'))
})

test('develop: a merge that GitHub refuses as stale gets a base check, CI again and a second try, and the report lists both tries', { timeout: 240_000 }, async (t) => {
  const { repo, origin } = developRepo(undefined, { merge: 'squash' })
  const dir = runsDir(t)
  const stale = 'Base branch was modified. Review and try the merge again.'
  // The base moves at the first merge call, so GitHub refuses it.
  let base = ''
  const github = fakePulls([true], {
    merge: () => {
      if (base) return { merged: true, sha: mergeCommit }
      base = pushBase(origin, { 'docs/base.md': '# Base\n' })
      return { merged: false, reason: stale, kind: 'stale' }
    },
  })
  const requests: ReviewRequest[] = []
  const review = scriptedReview([[]], requests)
  const result = await runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), []), pulls: github.pulls, review, runId: 'stale' })
  assert.equal(result.status, 'ready', result.report)
  assert.deepEqual(result.merge, { method: 'squash', sha: mergeCommit })

  assert.equal(github.state.shas.length, 2)
  const [built, head] = github.state.shas as [string, string]
  assert.deepEqual(parents(origin, head), [built, base])
  assert.deepEqual(github.state.merges.map((call) => call.sha), [built, head])
  assert.equal(requests.length, 1)
  const ledger = fileLedger(join(dir, 'stale', 'state.json'))
  for (const key of ['step:merge', 'step:merge.2', `ci:ci.head.${head}`]) assert.ok(ledger.get(key), key)
  assert.equal((ledger.get<{ result: { point: string } }>('step:base-check.3'))?.result.point, 'merge')
  assert.match(result.report, new RegExp(`^- Before the merge: ${base.slice(0, 12)}, clean\\. Files: docs/base\\.md$`, 'm'))
  assert.match(result.report, new RegExp(`^## Merge tries\\n\\n- Try 1: refused \\(stale\\): ${stale.replace(/\./g, '\\.')}\\n- Try 2: merged as ${mergeCommit}\\n`, 'm'))

  const again = await runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), []), pulls: github.pulls, review, runId: 'stale' })
  assert.equal(again.report, result.report)
  assert.equal(github.state.merges.length, 2)
})

test('develop: a resume after a review pass with fixes and a base merge replays the head of each push and ends ready', { timeout: 240_000 }, async (t) => {
  const { repo, origin } = developRepo()
  const dir = runsDir(t)
  const github = fakePulls([true])
  const requests: ReviewRequest[] = []
  const scripted = scriptedReview([[]], requests)
  // The review pass makes a fix commit on the head, so that CI checks the fixed head before the base merge.
  const review: typeof scripted = async (request) => {
    const result = await scripted(request)
    const fixed = execFileSync('git', ['commit-tree', '--no-gpg-sign', '-m', 'review fix', '-p', request.head, `${request.head}^{tree}`], {
      cwd: repo,
      env: { ...process.env, GIT_AUTHOR_NAME: 'Review', GIT_AUTHOR_EMAIL: 'review@example.com', GIT_COMMITTER_NAME: 'Review', GIT_COMMITTER_EMAIL: 'review@example.com' },
    }).toString().trim()
    return { ...result, final: fixed }
  }
  const input = await developInput(repo, 'base-resume')
  const base = pushBase(origin, { 'docs/base.md': '# Base\n' })
  // The run pauses at the CI of the base merge, the second commit with CI. The pass of the built head did not wait for CI.
  await assert.rejects(runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), []), input, pulls: pauseAtCi(github.pulls, 2), review, runId: 'base-resume' }), PausedError)
  const turns: Turn[] = []
  const result = await runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), turns), input, pulls: github.pulls, review, runId: 'base-resume' })
  assert.equal(result.status, 'ready', result.report)
  assert.deepEqual(turns, [])

  // The resume ran no second review pass and no second base merge. The head is the merge of the fixed head and the base.
  assert.equal(requests.length, 1)
  assert.equal(github.state.shas.length, 2)
  const built = requests[0]!.head
  const [fixed, head] = github.state.shas as [string, string]
  assert.deepEqual(parents(origin, fixed), [built])
  assert.deepEqual(parents(origin, head), [fixed, base])
  const ledger = fileLedger(join(dir, 'base-resume', 'state.json'))
  assert.deepEqual(ledger.get('step:head.review.1'), { result: fixed })
  assert.deepEqual(ledger.get('step:head.base.1'), { result: head })
  assert.deepEqual(github.state.ready, [9])
})

test('develop: a resumed run with review passes from before D14 ends failed, does not repair, and does not mark the PR ready or merge', { timeout: 240_000 }, async (t) => {
  const { repo } = developRepo(undefined, { merge: 'squash' })
  const dir = runsDir(t)
  const github = fakePulls([false, true])
  const requests: ReviewRequest[] = []
  const review = scriptedReview([[]], requests)
  // The run pauses before the repair loop. The ledger then gets a pre-D14 red CI, a CI-fix round and a PASS.
  const pulls = { ...github.pulls, open: async () => { throw new PausedError('before the repair loop') } }
  await assert.rejects(runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), []), pulls, review, runId: 'old-ledger' }), PausedError)
  const ledger = fileLedger(join(dir, 'old-ledger', 'state.json'))
  const old = 'a'.repeat(40)
  const job = { name: 'CI (pull_request)', run: 1, url: 'https://ci.example/old', created: new Date().toISOString(), done: true, ok: false }
  ledger.put('ci:ci.build.0', { sha: old, state: 'fail', jobs: [job], failures: 'no test of mul(2, 3)' })
  ledger.put('step:ci-fix.1', { result: { summary: 'mul(2, 3) is 6', changes: [], tests: [], blocked: '' } })
  ledger.put('step:review.1', { result: { pass: true, head: old, final: old, branch: 'factory/review', report: '- Triage: `TRIAGE path=full`', failed: [] } })

  const turns: Turn[] = []
  const result = await runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), turns), pulls: github.pulls, review, runId: 'old-ledger' })
  assert.equal(result.status, 'failed', result.report)
  assert.match(result.report, /The review passes of this run are from before D14 and did not review the repair commits\. Start a new run\. The PR stays draft\./)
  assert.deepEqual(repairRounds(turns), [])
  assert.equal(requests.length, 0)
  assert.equal(fileLedger(join(dir, 'old-ledger', 'state.json')).get('step:repair.1'), undefined)
  assert.deepEqual(github.state.ready, [])
  assert.deepEqual(github.state.merges, [])
  assert.equal(result.merge, null)
})

test('develop: a pre-D14 CI-fix without a review enters the repair loop and resumes after a new review', { timeout: 240_000 }, async (t) => {
  const { repo } = developRepo()
  const dir = runsDir(t)
  const github = fakePulls([false, true])
  const requests: ReviewRequest[] = []
  const review = scriptedReview([[{ name: 'Checks green', ok: false, detail: 'no test checks mul(2, 3)' }], [], []], requests)
  const pulls = { ...github.pulls, open: async () => { throw new PausedError('before the repair loop') } }
  await assert.rejects(runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), []), pulls, review, runId: 'old-ci-fix' }), PausedError)
  const path = join(dir, 'old-ci-fix', 'state.json')
  const ledger = fileLedger(path)
  ledger.put('step:ci-fix.1', { result: { summary: 'mul(2, 3) is 6', changes: [], tests: [], blocked: '' } })
  assert.equal(ledger.get('repair-workflow'), undefined)
  assert.equal(ledger.get('step:review.1'), undefined)

  // The new loop repairs the failed pass 1, records pass 2 of the repair, and pauses at the first CI, which is red.
  const first: Turn[] = []
  await assert.rejects(runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), first), pulls: pauseAtCi(github.pulls, 1), review, runId: 'old-ci-fix' }), PausedError)
  assert.deepEqual(repairRounds(first), ['1'])
  const paused = fileLedger(path)
  assert.equal(paused.get('repair-workflow'), true)
  for (const key of ['step:ci-fix.1', 'step:review.1', 'step:repair.1', 'step:review.2']) assert.ok(paused.get(key), key)
  assert.deepEqual(requests.map((request) => request.runId), ['old-ci-fix-review-1', 'old-ci-fix-review-2'])

  // The resume repairs the red CI, and pass 3 reviews that round.
  const second: Turn[] = []
  const result = await runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), second), pulls: github.pulls, review, runId: 'old-ci-fix' })
  assert.equal(result.status, 'ready', result.report)
  assert.deepEqual(repairRounds(second), ['2'])
  assert.ok(!second.some((turn) => /Build task/.test(turn.request)))
  assert.deepEqual(requests.map((request) => request.runId), ['old-ci-fix-review-1', 'old-ci-fix-review-2', 'old-ci-fix-review-3'])
  assert.notEqual(requests[1]!.head, requests[0]!.head)
  assert.equal(requests[2]!.head, github.state.shas.at(-1))
  assert.equal(fileLedger(path).get('step:repair.3'), undefined)
  assert.deepEqual(github.state.ready, [9])
})
