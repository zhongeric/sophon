import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { PausedError } from '../src/core/questions.ts'
import { develop, type DevelopDeps, type ReviewRequest } from '../src/core/workflows/develop.ts'
import { fileLedger } from '../src/node/ledger.ts'
import { developScript, developRepo, fakePulls, mergeCommit, pauseAtCi, runDevelop, scriptedReview } from './support/develop.ts'
import { scriptedDispatch, type Turn } from './support/scripted-model.ts'
import { tempDir, type TempOwner } from './support/temp.ts'
import { visible, visibleLines } from './support/visible.ts'

const runsDir = (t: TempOwner) => tempDir(t, 'factory-runs-')
/** The rounds of the repair turns, in order. A repair turn is the first request of a turn with a repair prompt. */
const repairRounds = (turns: Turn[]) =>
  turns.filter((turn) => turn.role === 'builder' && turn.output === null).flatMap((turn) => [...turn.request.matchAll(/Repair round (\d+) of/g)].at(-1)?.[1] ?? [])
/** What the fixer read in /review/repair.txt, in order. */
const repairTexts = (turns: Turn[]) => turns.filter((turn) => turn.role === 'builder' && turn.output?.includes('repair.txt: ')).map((turn) => turn.output ?? '')

/** A box check that failed in the final checks of a review pass. The config runs it again with a command that passes. */
const flakySmoke = { name: 'smoke', command: 'node -e "process.exit(0)"', output: 'EADDRINUSE: address already in use' }

test('develop: CI red two times gets two repair rounds, each with a review pass before its CI, and a resume in the middle repeats no round', { timeout: 240_000 }, async (t) => {
  const { repo } = developRepo()
  const dir = runsDir(t)
  const github = fakePulls([false, false, true])
  // The run pauses at the CI of the first repair, after the pass of the build, round 1 and the pass of round 1.
  const first: Turn[] = []
  await assert.rejects(runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), first), pulls: pauseAtCi(github.pulls, 2), runId: 'red-ci' }), PausedError)
  assert.deepEqual(repairRounds(first), ['1'])
  // No pass waited for CI: the passes of the build and of round 1 ran before the host read their CI.
  const paused = fileLedger(join(dir, 'red-ci', 'state.json'))
  assert.deepEqual([paused.get('step:review.1') !== undefined, paused.get('step:review.2') !== undefined, paused.get('step:review.3')], [true, true, undefined])
  assert.match(repairTexts(first)[0] ?? '', /# CI failed on [0-9a-f]{12}.*- CI \(pull_request\): https:\/\/ci\.example\//s)
  // A CI cause has no failed checks of a review pass, so the fixer gets no /review/check-failure.txt.
  assert.doesNotMatch(repairTexts(first)[0] ?? '', /check-failure/)
  assert.ok(!first.some((turn) => turn.role === 'builder' && /The output of the failed checks: \/review\/check-failure\.txt/.test(turn.request)))

  const second: Turn[] = []
  const result = await runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), second), pulls: github.pulls, runId: 'red-ci' })
  assert.equal(result.status, 'ready', result.report)
  // The resumed run did not repeat the build, round 1 or a pass. Only round 2 got a new pass.
  assert.deepEqual(repairRounds(second), ['2'])
  assert.ok(!second.some((turn) => /Build task/.test(turn.request)))
  assert.ok(second.some((turn) => turn.role === 'intent'))
  assert.equal(github.state.shas.length, 3)
  const ledger = fileLedger(join(dir, 'red-ci', 'state.json'))
  for (const key of ['step:repair.1', 'step:repair.2', 'step:review.1', 'step:review.2', 'step:review.3', ...github.state.shas.map((sha) => `ci:ci.head.${sha}`)]) assert.ok(ledger.get(key), key)
  for (const key of ['step:repair.3', 'step:review.4']) assert.equal(ledger.get(key), undefined, key)
  assert.match(result.report, /^- Round 1, CI: CI \(pull_request\) failed on [0-9a-f]{12}\. repair 1: mul\(2, 3\) is 6$/m)
  assert.match(result.report, /^- Round 2, CI: CI \(pull_request\) failed on [0-9a-f]{12}\. repair 2: mul\(2, 3\) is 6$/m)
  assert.match(result.report, /^- \[x\] Review loop PASS on the head, at least 1 pass: pass 1: PASS, pass 2: PASS, pass 3: PASS$/m)
  assert.ok(visibleLines(result.report).length <= 10, result.report)
})

test('develop: a failed intent check gets a repair round and a second review pass before CI, and a resume in the middle repeats no round', { timeout: 240_000 }, async (t) => {
  const { repo } = developRepo()
  const dir = runsDir(t)
  const github = fakePulls([true])
  const requests: ReviewRequest[] = []
  const intentGap = { name: 'Intent reviewer affirms the original ask', ok: false, detail: 'no test checks mul(2, 3)' }
  const review = scriptedReview([[intentGap], []], requests)
  // The run pauses at the first CI that it reads: the CI of the repair, after review pass 1, repair round 1 and review pass 2.
  const first: Turn[] = []
  await assert.rejects(runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), first), pulls: pauseAtCi(github.pulls, 1), review, runId: 'intent' }), PausedError)
  assert.deepEqual(repairRounds(first), ['1'])
  assert.deepEqual(requests.map((request) => request.runId), ['intent-review-1', 'intent-review-2'])
  const read = repairTexts(first)[0] ?? ''
  assert.match(read, /# Review pass 1 failed on [0-9a-f]{12}.*- Intent reviewer affirms the original ask: no test checks mul\(2, 3\)/s)
  assert.doesNotMatch(read, /Checks green/)
  assert.ok(!first.some((turn) => turn.role === 'builder' && /The CI logs: \/review\/ci-failure\.txt/.test(turn.request)))

  const second: Turn[] = []
  const result = await runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), second), pulls: github.pulls, review, runId: 'intent' })
  assert.equal(result.status, 'ready', result.report)
  assert.deepEqual(repairRounds(second), [])
  // The second pass reviewed the head of the repair, and only the changes after the head of the first pass (D22).
  assert.deepEqual(requests.map((request) => request.runId), ['intent-review-1', 'intent-review-2'])
  assert.notEqual(requests[1]!.head, requests[0]!.head)
  assert.equal(requests[1]!.head, github.state.shas.at(-1))
  assert.deepEqual(requests.map((request) => request.from), [undefined, requests[0]!.head])
  assert.match(result.report, new RegExp(`^- Pass 2: PASS, \`TRIAGE path=full\`, the changes after ${requests[0]!.head.slice(0, 12)}, no fixes$`, 'm'))
  const ledger = fileLedger(join(dir, 'intent', 'state.json'))
  for (const key of ['step:repair.1', 'step:review.2', `ci:ci.head.${requests[1]!.head}`]) assert.ok(ledger.get(key), key)
  for (const key of ['step:repair.2', 'step:review.3']) assert.equal(ledger.get(key), undefined, key)
  assert.match(result.report, /^- \[x\] Review loop PASS on the head, at least 1 pass: pass 1: FAIL, pass 2: PASS$/m)
  assert.match(result.report, /^- Round 1, review pass 1: failed: Intent reviewer affirms the original ask\. repair 1: mul\(2, 3\) is 6$/m)
  assert.deepEqual(github.state.ready, [9])
})

test('develop: a ci command that fails in the final checks of a review pass gives the fixer the start and the end of its output, and the run merges', { timeout: 240_000 }, async (t) => {
  // The ci command fails while the flag exists and test/rounds.txt does not. The bugs reviewer creates the flag after the
  // builders submit, so only the final checks of pass 1 fail.
  const flag = join(tempDir(t, 'factory-flag-'), 'flag')
  const output = `console.log('the start' + ' of the output'); console.log('filler line\\n'.repeat(500)); console.log('the cause: test/rounds.txt is missing')`
  const command = `if [ -e '${flag}' ] && [ ! -e test/rounds.txt ]; then node -e "${output}"; exit 1; fi`
  const config = { stack: 'TypeScript', checks: { smoke: 'node -e "process.exit(0)"' }, tests: { pattern: '\\.test\\.ts$', command: 'env -u NODE_TEST_CONTEXT node --test {tests}' }, ci: { test: command } }
  const { repo } = developRepo(config, { merge: 'squash' })
  const github = fakePulls([true])
  const turns: Turn[] = []
  const result = await runDevelop(repo, runsDir(t), { dispatch: scriptedDispatch(developScript({ checkFlag: flag }), turns), pulls: github.pulls, runId: 'check-failure' })

  assert.equal(result.status, 'ready', result.report)
  assert.deepEqual(result.merge, { method: 'squash', sha: mergeCommit })
  assert.deepEqual(repairRounds(turns), ['1'])
  const read = repairTexts(turns)[0] ?? ''
  assert.match(read, /# Review pass 1 failed on [0-9a-f]{12}.*- Checks green: failed: ci test.*The output of the failed checks: \/review\/check-failure\.txt/s)
  assert.ok(turns.some((turn) => turn.role === 'builder' && turn.request.includes('- The output of the failed checks: /review/check-failure.txt')))
  // The fixer read the start and the end of the output, cut as the submit gate cuts it.
  const checkFailure = turns.find((turn) => turn.role === 'builder' && turn.output?.includes('check-failure.txt: '))?.output ?? ''
  assert.match(checkFailure, /--- ci test: if \[ -e .*the cause: test\/rounds\.txt is missing/s)
  assert.match(checkFailure, /the start of the output/)
  assert.match(result.report, /^- \[x\] Review loop PASS on the head, at least 1 pass: pass 1: FAIL, pass 2: PASS$/m)
  assert.match(result.report, /^- Round 1, review pass 1: failed: Checks green\. repair 1: mul\(2, 3\) is 6$/m)
})

test('develop: a box check that fails one time in a review pass and passes on the rerun uses no repair round, and the run merges', { timeout: 240_000 }, async (t) => {
  const { repo } = developRepo(undefined, { merge: 'squash' })
  const dir = runsDir(t)
  const github = fakePulls([true])
  const requests: ReviewRequest[] = []
  const turns: Turn[] = []
  const review = scriptedReview([{ checks: [flakySmoke] }], requests)
  const result = await runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), turns), pulls: github.pulls, review, runId: 'flaky-check' })

  assert.equal(result.status, 'ready', result.report)
  assert.deepEqual(result.merge, { method: 'squash', sha: mergeCommit })
  assert.deepEqual(repairRounds(turns), [])
  // The pass counts as passed, so no second pass ran.
  assert.equal(requests.length, 1)
  assert.deepEqual(github.state.reruns, [])
  const head = github.state.shas.at(-1) ?? ''
  assert.ok(fileLedger(join(dir, 'flaky-check', 'state.json')).get(`step:rerun.check.smoke.${head}`))
  assert.match(result.report, new RegExp(`^## Reruns\n\n- smoke on ${head.slice(0, 12)}: flaky$`, 'm'))
  assert.match(result.report, /^- \[x\] Review loop PASS on the head, at least 1 pass: pass 1: PASS$/m)
})

test('develop: a GitHub CI that fails one time and passes on the rerun sends one rerun request, uses no repair round, and the run merges', { timeout: 240_000 }, async (t) => {
  const { repo } = developRepo(undefined, { merge: 'squash' })
  const github = fakePulls([false], { rerun: ['pass'] })
  const turns: Turn[] = []
  const result = await runDevelop(repo, runsDir(t), { dispatch: scriptedDispatch(developScript(), turns), pulls: github.pulls, review: scriptedReview([[]], []), runId: 'flaky-ci' })

  assert.equal(result.status, 'ready', result.report)
  assert.deepEqual(result.merge, { method: 'squash', sha: mergeCommit })
  assert.deepEqual(repairRounds(turns), [])
  assert.deepEqual(github.state.reruns, [1])
  assert.equal(github.state.shas.length, 1)
  const head = (github.state.shas[0] ?? '').slice(0, 12)
  assert.match(result.report, new RegExp(`^## Reruns\n\n- CI \\(pull_request\\) on ${head}: flaky$`, 'm'))
  assert.match(result.report, new RegExp(`^- \\[x\\] CI green on the head: ${head}: CI \\(pull_request\\)=pass$`, 'm'))
})

test('develop: a fixer that blocks gets a rerun of the failed box check, and the next round gets the cause without the flaky check', { timeout: 240_000 }, async (t) => {
  const { repo } = developRepo(undefined, { merge: 'squash' })
  const github = fakePulls([true])
  const requests: ReviewRequest[] = []
  const intentGap = { name: 'Intent reviewer affirms the original ask', ok: false, detail: 'no test checks mul(2, 3)' }
  const review = scriptedReview([{ failed: [intentGap], checks: [flakySmoke] }, []], requests)
  const turns: Turn[] = []
  const result = await runDevelop(repo, runsDir(t), { dispatch: scriptedDispatch(developScript({ blockRepair: 1 }), turns), pulls: github.pulls, review, runId: 'blocked-flaky' })

  assert.equal(result.status, 'ready', result.report)
  assert.deepEqual(result.merge, { method: 'squash', sha: mergeCommit })
  assert.deepEqual(repairRounds(turns), ['1', '2'])
  // Only round 2 read its cause: the intent gap without the flaky check.
  const read = repairTexts(turns)
  assert.equal(read.length, 1)
  assert.match(read[0] ?? '', /- Intent reviewer affirms the original ask: no test checks mul\(2, 3\)/)
  assert.doesNotMatch(read[0] ?? '', /Checks green|check-failure/)
  const second = turns.find((turn) => turn.role === 'builder' && turn.output === null && /Repair round 2 of/.test(turn.request))?.request ?? ''
  assert.doesNotMatch(second.slice(second.lastIndexOf('Repair round')), /check-failure/)
  assert.equal(requests.length, 2)
  // The box check ran again on the head of pass 1, which CI never read.
  const head = requests[0]!.head.slice(0, 12)
  assert.match(result.report, new RegExp(`^## Reruns\n\n- smoke on ${head}: flaky$`, 'm'))
  assert.match(result.report, /^- Round 1, review pass 1: failed: Checks green, Intent reviewer affirms the original ask\. Blocked: the failure does not occur here$/m)
  assert.match(result.report, /^- Round 2, review pass 1: failed: Intent reviewer affirms the original ask\. repair 2: mul\(2, 3\) is 6$/m)
})

test('develop: a rerun that GitHub refuses with 403 is in the report, and the repair round runs as before', { timeout: 240_000 }, async (t) => {
  const { repo } = developRepo()
  const github = fakePulls([false, true], { rerun: [403] })
  const turns: Turn[] = []
  // The pass of the build, then the pass of the repair.
  const result = await runDevelop(repo, runsDir(t), { dispatch: scriptedDispatch(developScript(), turns), pulls: github.pulls, review: scriptedReview([[], []], []), runId: 'refused-rerun' })

  assert.equal(result.status, 'ready', result.report)
  assert.deepEqual(github.state.reruns, [1])
  assert.deepEqual(repairRounds(turns), ['1'])
  const head = (github.state.shas[0] ?? '').slice(0, 12)
  assert.match(result.report, new RegExp(`^- CI \\(pull_request\\) on ${head}: refused by GitHub \\(Resource not accessible by integration\\)$`, 'm'))
  assert.match(result.report, new RegExp(`^- Round 1, CI: CI \\(pull_request\\) failed on ${head}\\. repair 1: mul\\(2, 3\\) is 6$`, 'm'))
})

test('develop: a resume after a rerun request waits for the new attempt and sends no second request', { timeout: 240_000 }, async (t) => {
  const { repo } = developRepo()
  const dir = runsDir(t)
  const github = fakePulls([false], { rerun: ['pass'] })
  // The first look at CI after the rerun request pauses the run, as when the new attempt is slow.
  const pulls = {
    ...github.pulls,
    async ci(sha: string) {
      if (github.state.reruns.length > 0) throw new PausedError(`waiting for CI on ${sha.slice(0, 12)}`)
      return github.pulls.ci(sha)
    },
  }
  await assert.rejects(runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), []), pulls, review: scriptedReview([[]], []), runId: 'rerun-resume' }), PausedError)
  assert.deepEqual(github.state.reruns, [1])

  const turns: Turn[] = []
  const result = await runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), turns), pulls: github.pulls, review: scriptedReview([[]], []), runId: 'rerun-resume' })
  assert.equal(result.status, 'ready', result.report)
  assert.deepEqual(github.state.reruns, [1])
  assert.deepEqual(repairRounds(turns), [])
  assert.match(result.report, /^- CI \(pull_request\) on [0-9a-f]{12}: flaky$/m)
})

test('develop: a review that fails 6 times ends failed after 5 repair rounds, does not merge, and a resume starts no round 6', { timeout: 300_000 }, async (t) => {
  const { repo } = developRepo(undefined, { merge: 'squash' })
  const dir = runsDir(t)
  const github = fakePulls([true])
  const requests: ReviewRequest[] = []
  const failing = (pass: number) => [{ name: 'Checks green', ok: false, detail: `failed: tests (pass ${pass})` }]
  const review = scriptedReview([1, 2, 3, 4, 5, 6].map(failing), requests)
  // No pass passes, so the run reads no CI. It pauses at review pass 4, after repair round 3.
  let paused = false
  const pausing: DevelopDeps['review'] = async (request) => {
    if (!paused && requests.length === 3) {
      paused = true
      throw new PausedError('waiting for review pass 4')
    }
    return review(request)
  }
  const first: Turn[] = []
  await assert.rejects(runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), first), pulls: github.pulls, review: pausing, runId: 'failing' }), PausedError)
  assert.deepEqual(repairRounds(first), ['1', '2', '3'])
  assert.equal(requests.length, 3)

  const second: Turn[] = []
  const result = await runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), second), pulls: github.pulls, review, runId: 'failing' })
  assert.equal(result.status, 'failed', result.report)
  assert.deepEqual(repairRounds(second), ['4', '5'])
  assert.deepEqual(requests.map((request) => request.runId), [1, 2, 3, 4, 5, 6].map((pass) => `failing-review-${pass}`))
  assert.match(repairTexts(second)[1] ?? '', /- Checks green: failed: tests \(pass 5\)/)
  const ledger = fileLedger(join(dir, 'failing', 'state.json'))
  for (const key of ['step:repair.5', 'step:review.6']) assert.ok(ledger.get(key), key)
  for (const key of ['step:repair.6', 'step:review.7']) assert.equal(ledger.get(key), undefined, key)
  assert.deepEqual(github.state.shas, [])
  assert.match(result.report, /^The run used its 5 repair rounds\. The last cause: review pass 6, failed: Checks green\. The PR stays draft\.$/m)
  assert.match(result.report, /^- Round 5, review pass 5: failed: Checks green\. repair 5: mul\(2, 3\) is 6$/m)
  assert.doesNotMatch(result.report, /^- Round 6/m)
  // A failed run with the merge permission is not ready and does not merge.
  assert.ok(visibleLines(result.report).length <= 10, result.report)
  assert.match(visible(result.report), /^- \[ \] Review loop PASS on the head, at least 1 pass: pass 1: FAIL, .*pass 6: FAIL$/m)
  assert.doesNotMatch(visible(result.report), /^- \[x\]/m)
  assert.deepEqual(github.state.merges, [])
  assert.deepEqual(github.state.ready, [])
  assert.equal(result.merge, null)

  // A resume after the end starts no round 6 and runs no review pass.
  const third: Turn[] = []
  const again = await runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), third), pulls: github.pulls, review, runId: 'failing' })
  assert.equal(again.status, 'failed', again.report)
  assert.equal(again.report, result.report)
  assert.ok(!third.some((turn) => turn.role === 'builder'))
  assert.equal(requests.length, 6)
  assert.equal(fileLedger(join(dir, 'failing', 'state.json')).get('step:repair.6'), undefined)
  assert.deepEqual(github.state.merges, [])
})

test('develop: a refused rejection of a high finding goes to the fixer with the report of the review pass', { timeout: 240_000 }, async (t) => {
  const { repo } = developRepo()
  const github = fakePulls([true])
  const requests: ReviewRequest[] = []
  const refused = { name: 'No critical or high finding left unapplied without your OK', ok: false, detail: 'the rejection of bugs-001 is not accepted' }
  const skipped = '- bugs-001 (high): mul(2, 3) is not tested, test/ops.test.ts:1. Expect 6 from mul(2, 3). Skipped: out of scope.'
  const scripted = scriptedReview([[refused], []], requests)
  const review: typeof scripted = async (request) => ({ ...(await scripted(request)), report: `- Triage: \`TRIAGE path=full\`\n\n## Skipped\n\n${skipped}\n` })
  // The fixer also reads /review/review-report.md before its repair.
  const script = developScript()
  const turns: Turn[] = []
  const dispatch = scriptedDispatch((turn) => {
    const reply = script(turn)
    if (turn.role !== 'builder' || turn.output !== null || !/Repair round/.test(turn.request) || !('cell' in reply)) return reply
    return { cell: `text('review-report.md: ' + await tools.Read({ file_path: '/review/review-report.md' }))\n${reply.cell}` }
  }, turns)
  const result = await runDevelop(repo, runsDir(t), { dispatch, pulls: github.pulls, review, runId: 'refused-rejection' })
  assert.equal(result.status, 'ready', result.report)
  assert.deepEqual(repairRounds(turns), ['1'])
  const read = repairTexts(turns)[0] ?? ''
  assert.match(read, /- No critical or high finding left unapplied without your OK: the rejection of bugs-001 is not accepted/)
  assert.doesNotMatch(read, /The report of the pass: \/review\/review-report\.md/)
  assert.match(read, /review-report\.md: .*bugs-001 \(high\): mul\(2, 3\) is not tested, test\/ops\.test\.ts:1\. Expect 6 from mul\(2, 3\)\. Skipped: out of scope\./s)
  assert.ok(turns.some((turn) => turn.role === 'builder' && /The report of the review pass, with the findings that the patch agents skipped: \/review\/review-report\.md/.test(turn.request)))
  assert.equal(requests.length, 2)
})
