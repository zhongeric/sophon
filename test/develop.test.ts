import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Signing } from '../src/core/platform.ts'
import { PausedError } from '../src/core/questions.ts'
import { StopError } from '../src/core/stop.ts'
import { defaultModels } from '../src/core/workflows/code-review-loop.ts'
import { defaultDevelopModels, develop, developModels, type DevelopDeps, type DevelopModels, type ReviewRequest } from '../src/core/workflows/develop.ts'
import { resumeInput } from '../src/node/develop.ts'
import { git, gitBranches, worktreePath } from '../src/node/git.ts'
import { ghPullRequests } from '../src/node/github.ts'
import { fileLedger } from '../src/node/ledger.ts'
import { nodeDevelop } from '../src/node/platform.ts'
import { developInput, developScript, developRepo, fakePulls, mergeCommit, plan, planTurn, runDevelop, scopeQuestion, scriptedReview, sources, spec } from './support/develop.ts'
import { credentials, memoryChannel, module } from './support/fixture.ts'
import { probeNetwork, scriptedDispatch, webSearch, type Script, type Turn } from './support/scripted-model.ts'
import { tempDir, type TempOwner } from './support/temp.ts'
import { visible, visibleLines, visibleWords } from './support/visible.ts'

const runsDir = (t: TempOwner) => tempDir(t, 'factory-runs-')
/** The turns of the planner session and of the spec agent, in order: 'intake' and 'plan' are the two turns of the planner (D19). */
const planningTurns = (turns: Turn[]) =>
  turns.filter((turn) => turn.output === null && (turn.role === 'planner' || turn.role === 'spec')).map((turn) => (turn.role === 'spec' ? 'spec' : planTurn(turn.request) ? 'plan' : 'intake'))

test('develop: a resume fills a missing step1.cleanup model and keeps the recorded models', async (t) => {
  const { repo } = developRepo()
  const dir = runsDir(t)
  const input = await developInput(repo, 'old-models')
  const { cleanup: _cleanup, ...step1 } = input.models.review.step1
  const recorded = {
    ...input,
    models: {
      develop: { ...input.models.develop, builder: { ...input.models.develop.builder, thinking: 'low' as const } },
      review: { ...input.models.review, step1: { ...step1, patch: { ...step1.patch, thinking: 'low' as const } } },
    },
  }
  const ledger = fileLedger(join(dir, input.runId, 'state.json'))
  ledger.put('input', recorded)
  ledger.put('repo', repo)

  const resumed = resumeInput(dir, input.runId)
  assert.equal(resumed.repo, repo)
  assert.deepEqual(resumed.input, {
    ...recorded,
    models: {
      ...recorded.models,
      review: { ...recorded.models.review, step1: { ...recorded.models.review.step1, cleanup: defaultModels.step1.cleanup } },
    },
  })
})

test('developModels: drops a stale intake override and keeps spec, planner and builder', () => {
  const builder = { provider: 'codex', model: 'gpt-6.2-sol' } as const
  const stale = { builder, intake: { provider: 'claude', model: 'not-allowed' } } as Partial<DevelopModels>
  assert.deepEqual(developModels(stale), { ...defaultDevelopModels, builder })
})

test('develop: intake, plan, parallel builders on their own branches, draft PR, a CI repair, the review loop, a ready PR', { timeout: 120_000 }, async (t) => {
  const { repo, origin } = developRepo()
  const turns: Turn[] = []
  const { channel, posted } = memoryChannel()
  const github = fakePulls([false, true])
  const prices = { 'claude-opus-5-5': { input: 1000, cached_input: 100, cache_write: 1000, output: 1000 }, 'gpt-6.2-sol': { input: 1000, cached_input: 100, cache_write: 1000, output: 1000 } }
  const result = await runDevelop(repo, runsDir(t), { channel, dispatch: scriptedDispatch(probeNetwork(developScript(), 'builder'), turns), prices, pulls: github.pulls, runId: 'dev' })

  assert.equal(result.status, 'ready', result.report)
  assert.equal(result.branch, 'factory/dev-add-sub-mul')

  // The intake turn raised no user question, so the run took its recommendations for the ask and the route, and asked nothing (D11).
  assert.deepEqual(posted, [])
  const first = (role: string) => turns.findIndex((turn) => turn.role === role)
  assert.ok(first('planner') < first('builder'))
  // One planner session with two turns, the intake and the plan, and no intake session and no spec stage (D19).
  assert.deepEqual(planningTurns(turns), ['intake', 'plan'])
  assert.ok(!turns.some((turn) => turn.role === 'intake'))
  const ledger = fileLedger(join(result.dir, 'state.json'))
  assert.ok(ledger.get('session:plan'))
  assert.equal(ledger.get('session:intake'), undefined)
  assert.ok(ledger.get('report:plan:intake') && ledger.get('report:plan:task'))
  assert.match(result.report, /^- Route: plan, 1 review loop pass./m)
  // The development and review roles have no egress: the cell fetch and the shell of a builder fail, and no model request
  // has the web search tool.
  const probes = turns.filter((turn) => turn.role === 'builder' && turn.output).map((turn) => turn.output).join('\n')
  assert.match(probes, /cell fetch: .*network access is off/)
  assert.match(probes, /shell fetch: .*network access is off/)
  assert.ok(!turns.some((turn) => webSearch.test(turn.request)))

  // sub and mul built in the same wave, the tests after both. Each builder could write only its own files.
  const builds = turns.filter((turn) => turn.role === 'builder' && turn.output === null).map((turn) => /Build task ([a-z]+)|Repair round/.exec(turn.request)?.[1] ?? 'repair')
  assert.deepEqual(builds.slice(0, 2).sort(), ['mul', 'sub'])
  assert.deepEqual(builds.slice(2), ['tests', 'repair'])
  const outputs = turns.filter((turn) => turn.role === 'builder' && turn.output).map((turn) => turn.output).join('\n')
  assert.match(outputs, /scope refused: .*EACCES/)
  assert.match(outputs, /checkpoint refused:.*test\/run.log:1: Remove test\/run.log from the change/)
  assert.doesNotMatch(outputs, /SCOPE WRITE ALLOWED|LOG COMMITTED/)
  // The host ran the targeted tests at submit and refused the log with the wrong expectation, with the end of the failed output.
  assert.match(outputs, /submit refused: .*the targeted tests failed \(test\/ops\.test\.ts\).*--- tests \(exit code 1\) ---.*sub and mul/)
  assert.doesNotMatch(outputs, /FAILING LOG ACCEPTED/)

  // The PR is the run's branch, pushed without force. The first CI was red, the repair made it green.
  const show = (path: string) => execFileSync('git', ['--git-dir', origin, 'show', `factory/dev-add-sub-mul:${path}`]).toString()
  assert.deepEqual([show('src/sub.ts'), show('src/mul.ts'), show('test/ops.test.ts')], [sources.sub, sources.mul, sources.test(6)])
  assert.throws(() => execFileSync('git', ['--git-dir', origin, 'cat-file', '-e', 'factory/dev-add-sub-mul:test/run.log'], { stdio: 'pipe' }))
  assert.equal(github.state.opened.length, 1)
  assert.equal(github.state.opened[0]!.title, 'Add sub and mul')
  assert.match(github.state.opened[0]!.body, /<details><summary>.*<\/summary>\n\nagent-factory run `dev` .* opened this draft PR\.[\s\S]*# Ask\n\n> Add sub and mul next to add, with tests\.[\s\S]*## Done looks like[\s\S]*<\/details>$/)
  assert.equal(visible(github.state.opened[0]!.body).trim(), plan.smallest_change)
  assert.ok(visibleWords(github.state.opened[0]!.body) <= 150)
  assert.equal(github.state.shas.length, 2)
  assert.deepEqual(github.state.ready, [9])

  // The review loop reviewed the frozen package: the ask, the decisions and the plan.
  assert.ok(turns.some((turn) => turn.role === 'intent'))
  const review = JSON.parse(readFileSync(join(result.dir, '..', 'dev-review-1', 'state.json'), 'utf8')) as { input: { ask: string } }
  assert.match(review.input.ask, /^Add sub and mul next to add, with tests\.\n\n## Decisions the run made\n\n- Is this the ask\?[\s\S]*## Non-goals\n\n- No division/)
  assert.match(github.state.opened[0]!.body, /# Decisions the run made\n\n- Is this the ask\? Correct it in your own words if it is not\. \*\*Yes, go on\*\*/)
  assert.doesNotMatch(github.state.opened[0]!.body, /# Decisions of the user/)

  assert.match(result.report, /^# Development run: READY/)
  // origin is a local bare repository, so the host commits unsigned, also without a usable key.
  assert.match(result.report, /^- Commits: unsigned \(no GitHub origin\)$/m)
  assert.ok(visibleLines(result.report).length <= 10, result.report)
  assert.match(visible(result.report), /^PR: \S+$/m)
  assert.doesNotMatch(visible(result.report), /^- \[/m)
  assert.match(result.report, /^- \[x\] Every task built: sub, mul, tests$/m)
  assert.doesNotMatch(result.report, /- \[ \]/)
  assert.match(result.report, /- Pass 1: PASS, `TRIAGE path=full reason=not-docs-or-tests/)
  assert.match(result.report, /^- \[x\] Ask confirmed: the run took the recommendations of the intake agent/m)
  assert.match(result.report, /## Your decisions\n\n- none asked\n\n## Decisions the run made\n\n- Is this the ask\? Correct it in your own words if it is not\. \*\*Yes, go on\*\* \(recommended\)/)
  assert.equal(github.state.comments.length, 1)

  // Without the merge permission, the host does not merge and does not delete the branch.
  assert.match(result.report, /^Ready for your review\. You merge\.$/m)
  assert.deepEqual(github.state.merges, [])
  assert.equal(result.merge, null)
  assert.doesNotMatch(github.state.opened[0]!.body, /Closes/)
  await git(origin, 'rev-parse', '--verify', 'refs/heads/factory/dev-add-sub-mul')

  // The open PR keeps the development branch. The task branches and the review fix branch are gone, and so are the worktrees.
  await git(repo, 'show-ref', '--verify', '--quiet', 'refs/heads/factory/dev-add-sub-mul')
  assert.equal(existsSync(worktreePath(join(result.dir, 'branches'), 'factory/dev-add-sub-mul')), false)
  for (const name of ['factory/task-dev-sub', 'factory/task-dev-mul', 'factory/task-dev-tests', 'factory/dev-review-1'])
    await assert.rejects(git(repo, 'show-ref', '--verify', '--quiet', `refs/heads/${name}`), name)
  assert.match(result.report, /^- deleted factory\/dev-review-1 \(applied\)$/m)
  assert.doesNotMatch(result.report, /deleted factory\/dev-add-sub-mul/)

  // The Usage section: the development agents, the review pass with the USD of all its agents, and the total.
  assert.match(result.report, /^## Usage$/m)
  assert.match(result.report, /^\| plan \| claude-opus-5-5 \| [1-9]\d* \| 0 \| 0 \| [1-9]\d* \| \$0\.\d{4} \|$/m)
  assert.doesNotMatch(result.report, /^\| intake \|/m)
  assert.match(result.report, /^\| review\.1 \| review loop \| [1-9]\d* \| 0 \| 0 \| [1-9]\d* \| \$0\.\d{4} \|$/m)
  assert.match(result.report, /^\| \*\*Total\*\* \| {2}\| [1-9]\d* \| 0 \| 0 \| [1-9]\d* \| \$\d+\.\d+ \|$/m)
  assert.doesNotMatch(result.report, /^Budget:/m)
})

test('develop: a docs-only change gets its first review pass while CI runs on the build, and the final CI checks the head after the pass (D14)', { timeout: 120_000 }, async (t) => {
  const { repo } = developRepo()
  const order: string[] = []
  const github = fakePulls([true])
  const pulls = { ...github.pulls, ci: (sha: string) => (order.push('ci'), github.pulls.ci(sha)) }
  const requests: ReviewRequest[] = []
  const passes = scriptedReview([[]], requests)
  const review: DevelopDeps['review'] = (request) => (order.push('review'), passes(request))
  const docsPlan = { ...plan, smallest_change: 'A README.', done: [{ check: 'The README explains add clearly', command: 'grep add README.md', evidence: { owner: '@parent', kind: 'review' as const, reason: 'Review the coverage of the examples.' } }], tasks: [{ id: 'readme', title: 'Write the README', work: 'Write README.md.', files: ['README.md'], depends_on: [] }] }
  const summary = 'README.md says what the project does'
  const script: Script = (turn) => {
    if (turn.output !== null) return { text: 'done' }
    if (turn.role === 'planner' && planTurn(turn.request)) return { cell: `await tools.submit_plan(${JSON.stringify(docsPlan)})` }
    if (turn.role === 'builder')
      return {
        cell: [
          `await tools.Write({ file_path: '/repo/README.md', content: '# Math\\n\\nadd() adds two numbers.\\n' })`,
          `await tools.checkpoint({ message: 'write the README' })`,
          `await tools.submit_build_log(${JSON.stringify({ summary, changes: [{ path: 'README.md', why: summary }], tests: [], blocked: '' })})`,
        ].join('\n'),
      }
    return developScript()(turn)
  }
  const result = await runDevelop(repo, runsDir(t), { dispatch: scriptedDispatch(script, []), pulls, review, runId: 'docs' })

  assert.equal(result.status, 'ready', result.report)
  // The pass reviewed the build before the host read any CI, and the CI of that head is the final CI.
  assert.deepEqual(order.slice(0, 2), ['review', 'ci'])
  assert.equal(requests.length, 1)
  assert.deepEqual(github.state.shas, [requests[0]!.head])
  assert.match(result.report, /^- \[x\] CI green on the head: /m)
})

test('develop: with the merge permission, the host merges the ready PR at the checked head and deletes the branches of the run', { timeout: 120_000 }, async (t) => {
  const { repo, origin } = developRepo(undefined, { merge: 'squash' })
  const dir = runsDir(t)
  // The prune deletes the local branch after the merge, so the head is read at the merge.
  let head = ''
  const github = fakePulls([false, true], {
    merge: () => {
      head = execFileSync('git', ['rev-parse', 'refs/heads/factory/dev-add-sub-mul'], { cwd: repo }).toString().trim()
      return { merged: true, sha: mergeCommit }
    },
  })
  const input = await developInput(repo, 'merged', { issue: 12 })
  const result = await runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), []), input, pulls: github.pulls, runId: 'merged' })

  assert.equal(result.status, 'ready', result.report)
  assert.deepEqual(github.state.ready, [9])
  assert.equal(github.state.shas.at(-1), head)
  assert.deepEqual(github.state.merges, [{ pr: 9, method: 'squash', sha: head }])
  assert.match(github.state.opened[0]!.body, /^Closes #12\n\n/)
  assert.match(github.state.opened[0]!.body, /<details><summary>.*<\/summary>\n\nagent-factory run `merged` .* opened this draft PR\. .*\n\n# Ask\n/)
  assert.deepEqual(result.merge, { method: 'squash', sha: mergeCommit })
  assert.match(result.report, new RegExp(`^Merged by the host \\(squash\\): ${mergeCommit}\\.$`, 'm'))
  assert.equal(github.state.comments.length, 1)
  assert.ok(github.state.comments[0]!.includes(`Merged by the host (squash): ${mergeCommit}.`))
  assert.deepEqual(fileLedger(join(result.dir, 'state.json')).get('result'), { status: 'ready', pr: result.pr, branch: result.branch, merge: result.merge })
  // The remote branch and the local branches of the run are gone. The Branches section in the details lists each one time.
  await assert.rejects(git(origin, 'rev-parse', '--verify', 'refs/heads/factory/dev-add-sub-mul'))
  for (const name of ['factory/dev-add-sub-mul', 'factory/merged-review-1', 'factory/task-merged-sub', 'factory/task-merged-mul', 'factory/task-merged-tests'])
    await assert.rejects(git(repo, 'show-ref', '--verify', '--quiet', `refs/heads/${name}`), name)
  assert.match(result.report, /^- deleted factory\/dev-add-sub-mul \(merged\)$/m)
  assert.match(result.report, /^- deleted factory\/merged-review-1 \(applied\)$/m)
  assert.equal(result.report.match(/factory\/dev-add-sub-mul \(merged\)/g)?.length, 1)
  assert.ok(result.report.indexOf('<details>') < result.report.indexOf('## Branches'), result.report)
  assert.ok(result.report.indexOf('## Branches') < result.report.indexOf('</details>'), result.report)

  // A resumed run does not merge again and posts no new comment.
  const again = await runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), []), input, pulls: github.pulls, runId: 'merged' })
  assert.equal(again.report, result.report)
  assert.deepEqual(again.merge, result.merge)
  assert.equal(github.state.merges.length, 1)
  assert.equal(github.state.comments.length, 1)
})

test('develop: a refused merge and a merge error leave the PR ready with the reason, and a resumed run does not merge again', { timeout: 240_000 }, async (t) => {
  const cases = [
    { reason: 'Pull Request is not mergeable', merge: () => ({ merged: false as const, reason: 'Pull Request is not mergeable', kind: 'other' as const }) },
    {
      reason: 'socket hang up',
      merge: () => {
        throw new Error('socket hang up')
      },
    },
  ]
  for (const { reason, merge } of cases) {
    const { repo, origin } = developRepo(undefined, { merge: 'rebase' })
    const dir = runsDir(t)
    const github = fakePulls([false, true], { merge })
    const result = await runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), []), pulls: github.pulls, runId: 'refused' })
    assert.equal(result.status, 'ready', result.report)
    assert.deepEqual(github.state.ready, [9])
    assert.equal(github.state.merges.length, 1)
    assert.equal(github.state.merges[0]!.method, 'rebase')
    assert.equal(result.merge, null)
    assert.match(result.report, new RegExp(`^Not merged: ${reason}\\. The PR stays ready for your review\\. You merge\\.$`, 'm'))
    await git(origin, 'rev-parse', '--verify', 'refs/heads/factory/dev-add-sub-mul')

    const again = await runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), []), pulls: github.pulls, runId: 'refused' })
    assert.equal(again.report, result.report)
    assert.equal(github.state.merges.length, 1, reason)
    assert.equal(github.state.comments.length, 1, reason)
  }
})

test('develop: a merge whose branch delete fails keeps the run merged and notes the branch', { timeout: 120_000 }, async (t) => {
  const { repo } = developRepo(undefined, { merge: 'merge' })
  const github = fakePulls([false, true], {
    merge: () => {
      // origin goes away after the merge, so the branch delete fails.
      execFileSync('git', ['remote', 'set-url', 'origin', join(repo, 'absent.git')], { cwd: repo })
      return { merged: true, sha: mergeCommit }
    },
  })
  const result = await runDevelop(repo, runsDir(t), { dispatch: scriptedDispatch(developScript(), []), pulls: github.pulls, runId: 'undeleted' })
  assert.equal(result.status, 'ready', result.report)
  assert.deepEqual(result.merge, { method: 'merge', sha: mergeCommit })
  assert.match(result.report, new RegExp(`^Merged by the host \\(merge\\): ${mergeCommit}\\. The host did not delete the branch factory/dev-add-sub-mul: .+\\.$`, 'm'))
  // The prune cannot reach origin either: each failed delete is a line of the Branches section, and the note does not repeat in it.
  assert.match(result.report, /^- not deleted factory\/undeleted-review-1: .+$/m)
  assert.doesNotMatch(result.report, /deleted factory\/dev-add-sub-mul/)
})

test('develop: a user question of the intake turn pauses the run before the plan turn, and the run resumes in the same session without asking again or repeating the intake', { timeout: 120_000 }, async (t) => {
  const { repo } = developRepo()
  const dir = runsDir(t)
  const { channel, posted, replies } = memoryChannel({ intake: null })
  // One dispatch for both runs: its tool_use IDs go on counting, as the IDs of a real model do not repeat in a session.
  const turns: Turn[] = []
  const dispatch = scriptedDispatch(developScript({ askScope: true }), turns)
  await assert.rejects(runDevelop(repo, dir, { channel, dispatch, pulls: fakePulls().pulls, runId: 'pause' }), (error: unknown) => error instanceof PausedError)
  const first = [...turns]
  // The pause comes after the intake turn of the planner session and before its plan turn.
  assert.deepEqual(planningTurns(first), ['intake'])
  const session = fileLedger(join(dir, 'pause', 'state.json')).get<string>('session:plan')
  assert.ok(session)
  // The user question goes to the user with the confirmation of the ask. The other route questions are run questions.
  assert.deepEqual(posted.map((entry) => entry.batch), ['intake'])
  assert.deepEqual(posted[0]!.questions.map((question) => [question.id, question.question, question.level, question.rule]), [
    ['Q1', scopeQuestion.question, 'user', 'scope'],
    ['Q2', 'Is this the ask? Correct it in your own words if it is not.', 'user', 'scope'],
  ])
  assert.equal(posted[0]!.questions[1]!.why, 'Adds sub() and mul() next to add(), with tests.')

  replies.intake = '/answer recommended'
  const result = await runDevelop(repo, dir, { channel, dispatch, pulls: fakePulls().pulls, runId: 'pause' })
  assert.equal(result.status, 'ready', result.report)
  const second = turns.slice(first.length)
  assert.equal(posted.length, 1)
  // The resume runs only the plan turn, in the same session, so its request holds the prompt of the intake turn.
  assert.deepEqual(planningTurns(second), ['plan'])
  assert.equal(fileLedger(join(result.dir, 'state.json')).get('session:plan'), session)
  assert.ok(second.find((turn) => turn.role === 'planner')!.request.includes('Read this new ask and the repository.'))
  assert.match(result.report, /^- \[x\] Ask confirmed: you answered the intake questions$/m)
  assert.match(result.report, /## Your decisions\n\n- Add div too\? \*\*No, only sub and mul\*\* \(recommended\)\n- Is this the ask\? Correct it in your own words if it is not\. \*\*Yes, go on\*\* \(recommended\)\n\n## Decisions the run made\n\n- How many review loop passes\?/)
})

test('develop: a hotfix takes the recommendation of every question, and marks only the run questions as decided by the run', { timeout: 120_000 }, async (t) => {
  const { repo } = developRepo()
  const { channel, posted } = memoryChannel({ intake: null })
  const input = { ...(await developInput(repo, 'hotfix')), hotfix: true }
  const result = await runDevelop(repo, runsDir(t), { channel, dispatch: scriptedDispatch(developScript({ askScope: true, blockSub: true }), []), input, pulls: fakePulls().pulls, runId: 'hotfix' })
  assert.equal(result.status, 'blocked', result.report)
  assert.deepEqual(posted, [])
  assert.match(result.report, /## Your decisions\n\n- Add div too\? \*\*No, only sub and mul\*\* \(recommended\)\n- Is this the ask\? Correct it in your own words if it is not\. \*\*Yes, go on\*\* \(recommended\)\n\n## Decisions the run made\n\n- How many review loop passes\?/)
})

test('develop: with the spec option, the spec stage runs between the two turns of the planner session, and the plan turn reads the spec', { timeout: 120_000 }, async (t) => {
  const { repo } = developRepo()
  const turns: Turn[] = []
  const input = { ...(await developInput(repo, 'spec')), spec: true }
  const result = await runDevelop(repo, runsDir(t), { dispatch: scriptedDispatch(developScript({ blockSub: true }), turns), input, pulls: fakePulls().pulls, runId: 'spec' })
  assert.equal(result.status, 'blocked', result.report)
  assert.deepEqual(planningTurns(turns), ['intake', 'spec', 'plan'])
  assert.equal(readFileSync(join(result.dir, 'spec.md'), 'utf8'), spec.spec)
  const output = turns.filter((turn) => turn.role === 'planner' && turn.output).map((turn) => turn.output).join('\n')
  assert.match(output, /spec\.md: [\s\S]*sub may return a negative number/)
  assert.match(result.report, /^- Route: spec, then plan, 1 review loop pass\./m)
  assert.match(result.report, /## Decisions the run made\n\n- Is this the ask\?.*\n- How many review loop passes\?.*\n- May sub return a negative number\? \*\*Yes\*\*/)
})

test('develop: a ledger from before D19 resumes with its recorded intake and spec answer, runs the spec stage, and runs no intake turn', { timeout: 120_000 }, async (t) => {
  const { repo } = developRepo()
  const dir = runsDir(t)
  // The intake session of a run before D19 recorded `larger`, and its batch had the spec route question with other IDs.
  const intake = { title: 'Add sub and mul', summary: 'Adds sub() and mul() next to add(), with tests.', slug: 'add-sub-mul', larger: true, passes: 1, reason: 'Two small functions.', questions: [] }
  const answers = [
    { id: 'Q1', question: 'Is this the ask? Correct it in your own words if it is not.', answer: 'Yes, go on', recommended: true, decidedBy: 'run' },
    { id: 'Q2', question: 'Write a spec before the plan?', answer: 'Write a spec first', recommended: true, decidedBy: 'run' },
    { id: 'Q3', question: 'How many review loop passes?', answer: 'Two passes', recommended: false, decidedBy: 'run' },
  ]
  const ledger = fileLedger(join(dir, 'pre-d19', 'state.json'))
  ledger.put('step:intake', { result: intake })
  ledger.put('answers:intake', answers)
  ledger.put('decisions', answers)
  const turns: Turn[] = []
  const result = await runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript({ blockSub: true }), turns), pulls: fakePulls().pulls, runId: 'pre-d19' })
  assert.equal(result.status, 'blocked', result.report)
  assert.deepEqual(planningTurns(turns), ['spec', 'plan'])
  assert.match(result.report, /^- Route: spec, then plan, 2 review loop passes\./m)
})

test('develop: with the standing answers of the repository, the run takes every recommendation and posts no question', { timeout: 120_000 }, async (t) => {
  const { repo } = developRepo()
  const { channel, posted } = memoryChannel({ intake: null })
  const base = await developInput(repo, 'standing')
  const input = { ...base, config: { ...base.config, questions: 'recommended' as const } }
  const result = await runDevelop(repo, runsDir(t), { channel, dispatch: scriptedDispatch(developScript({ askScope: true, blockSub: true }), []), input, pulls: fakePulls().pulls, runId: 'standing' })
  assert.equal(result.status, 'blocked', result.report)
  assert.deepEqual(posted, [])
  assert.match(result.report, /## Your decisions\n\n- Add div too\? \*\*No, only sub and mul\*\* \(recommended\)/)
})

test('develop: CI that another branch ran on the same commit does not count until the push gets CI of its own', { timeout: 120_000 }, async (t) => {
  const { repo } = developRepo()
  const github = fakePulls([false, true], { stale: true })
  const result = await runDevelop(repo, runsDir(t), { dispatch: scriptedDispatch(developScript(), []), pulls: github.pulls, runId: 'stale' })
  assert.equal(result.status, 'ready', result.report)
  assert.ok(Object.values(github.state.looks).every((looks) => looks >= 2), JSON.stringify(github.state.looks))
})

test('develop: a run without CI blocks, and the resumed run with CI posts its new report on the PR', { timeout: 120_000 }, async (t) => {
  const { repo } = developRepo()
  const dir = runsDir(t)
  // The first commit with CI is red and the fix makes it green, as in the first test: the review then passes.
  const github = fakePulls([false, true])
  github.state.noCi = true
  const first = await runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), []), pulls: github.pulls, runId: 'no-ci' })
  assert.equal(first.status, 'blocked', first.report)
  assert.ok(first.resume)
  assert.match(first.resume, /^No CI ran on [0-9a-f]{12}\./)
  assert.ok(first.report.includes(first.resume))
  // A resumable stop is not the end of the run: the development branch and its worktree stay.
  await git(repo, 'show-ref', '--verify', '--quiet', 'refs/heads/factory/dev-add-sub-mul')
  assert.ok(existsSync(worktreePath(join(first.dir, 'branches'), 'factory/dev-add-sub-mul')))
  assert.doesNotMatch(first.report, /^## Branches$/m)

  github.state.noCi = false
  const second = await runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), []), pulls: github.pulls, runId: 'no-ci' })
  assert.equal(second.status, 'ready', second.report)
  assert.equal(second.resume, null)
  assert.deepEqual(
    github.state.comments.map((comment) => comment.split('\n')[0]),
    ['# Development run: BLOCKED', '# Development run: READY'],
  )
  assert.equal(fileLedger(join(second.dir, 'state.json')).get('commented'), second.report)

  const third = await runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), []), pulls: github.pulls, runId: 'no-ci' })
  assert.equal(third.report, second.report)
  assert.equal(github.state.comments.length, 2)
})

test('develop: the planner sees the protected paths, the host refuses a plan that writes them, and the corrected plan runs', { timeout: 120_000 }, async (t) => {
  const { repo } = developRepo({
    stack: 'TypeScript',
    checks: { smoke: 'node -e "process.exit(0)"' },
    tests: { pattern: '\\.test\\.ts$', command: 'env -u NODE_TEST_CONTEXT node --test {tests}' },
    protect: ['wrangler.jsonc'],
  })
  const turns: Turn[] = []
  const script = developScript()
  const protectedPlan = { ...plan, tasks: plan.tasks.map((task) => (task.id === 'sub' ? { ...task, files: [...task.files, 'wrangler.jsonc', '.agent-factory.json'] } : task)) }
  const result = await runDevelop(repo, runsDir(t), {
    runId: 'protected-plan',
    pulls: fakePulls([false, true]).pulls,
    dispatch: scriptedDispatch((turn) => {
      if (turn.role !== 'planner' || turn.output !== null || !planTurn(turn.request)) return script(turn)
      return {
        cell: [
          `try { await tools.submit_plan(${JSON.stringify(protectedPlan)}); text('PROTECTED PLAN ACCEPTED') } catch (error) { text('plan refused: ' + error) }`,
          `await tools.submit_plan(${JSON.stringify(plan)})`,
        ].join('\n'),
      }
    }, turns),
  })
  assert.equal(result.status, 'ready', result.report)
  const planner = turns.filter((turn) => turn.role === 'planner' && planTurn(turn.request))
  assert.ok(planner[0]!.request.includes('Protected paths, which no task may write: .agent-factory.json, wrangler.jsonc'))
  const output = planner.map((turn) => turn.output ?? '').join('\n')
  // The output is JSON, so the quotes in the refusal can be escaped.
  assert.match(output, /plan refused:.*task \W*sub\W*: \W*wrangler\.jsonc\W* is a protected path/)
  assert.match(output, /task \W*sub\W*: \W*\.agent-factory\.json\W* is a protected path/)
  assert.doesNotMatch(output, /PROTECTED PLAN ACCEPTED/)
})

test('develop: the host refuses a plan that puts a targeted test of a task in another task, and the corrected plan runs', { timeout: 120_000 }, async (t) => {
  const { repo } = developRepo()
  const turns: Turn[] = []
  const script = developScript()
  const task = (id: string, files: string[]) => ({ id, title: id, work: `Build ${id}.`, files, depends_on: [] })
  const splitPlan = { ...plan, tasks: [task('math', ['src/math.ts']), task('add-test', ['test/add.test.ts'])] }
  const result = await runDevelop(repo, runsDir(t), {
    runId: 'split-plan',
    pulls: fakePulls([false, true]).pulls,
    dispatch: scriptedDispatch((turn) => {
      if (turn.role !== 'planner' || turn.output !== null || !planTurn(turn.request)) return script(turn)
      return {
        cell: [
          `try { await tools.submit_plan(${JSON.stringify(splitPlan)}); text('SPLIT PLAN ACCEPTED') } catch (error) { text('plan refused: ' + error) }`,
          `await tools.submit_plan(${JSON.stringify(plan)})`,
        ].join('\n'),
      }
    }, turns),
  })
  assert.equal(result.status, 'ready', result.report)
  const output = turns
    .filter((turn) => turn.role === 'planner')
    .map((turn) => turn.output ?? '')
    .join('\n')
  // The output is JSON, so the quotes in the refusal can be escaped.
  assert.match(output, /plan refused:.*task \W*math\W*: its targeted test test\/add\.test\.ts is in task \W*add-test\W*\. Put them in one task\./)
  assert.doesNotMatch(output, /SPLIT PLAN ACCEPTED/)
})

test('develop: a blocked builder stops the run with the reason, before any PR', { timeout: 120_000 }, async (t) => {
  const { repo } = developRepo(undefined, { merge: 'squash' })
  const github = fakePulls()
  const result = await runDevelop(repo, runsDir(t), { dispatch: scriptedDispatch(developScript({ blockSub: true }), []), pulls: github.pulls, runId: 'blocked' })
  assert.equal(result.status, 'blocked')
  assert.match(result.report, /Task sub is blocked: sub needs a package that is not installed/)
  assert.equal(github.state.opened.length, 0)
  assert.deepEqual(github.state.merges, [])
  // Without a PR, the branches of the blocked run are stranded.
  for (const name of ['factory/dev-add-sub-mul', 'factory/task-blocked-sub', 'factory/task-blocked-mul'])
    await assert.rejects(git(repo, 'show-ref', '--verify', '--quiet', `refs/heads/${name}`), name)
  assert.match(result.report, /^- deleted factory\/dev-add-sub-mul \(stranded\)$/m)
  assert.match(result.report, /^- deleted factory\/task-blocked-sub \(stranded\)$/m)
})

test('develop: a signing stop after the plan ends the run before any builder and before any commit on the run branch', { timeout: 120_000 }, async (t) => {
  const { repo } = developRepo()
  const turns: Turn[] = []
  const checked: string[][] = []
  const signing = (node: Signing): Signing => ({
    check: async (branches) => (checked.push(branches), node.check(branches)),
    apply: async () => {
      throw new StopError('Branch factory/dev-add-sub-mul requires signed commits (required by Protect main)')
    },
  })
  await assert.rejects(
    runDevelop(repo, runsDir(t), { dispatch: scriptedDispatch(developScript(), turns), pulls: fakePulls().pulls, runId: 'signing-stop', signing }),
    /requires signed commits \(required by Protect main\)/,
  )
  assert.deepEqual(checked, [['factory/dev-add-sub-mul']])
  assert.ok(turns.some((turn) => turn.role === 'planner'))
  assert.ok(!turns.some((turn) => turn.role === 'builder'))
  await assert.rejects(git(repo, 'show-ref', '--verify', '--quiet', 'refs/heads/factory/dev-add-sub-mul'))
})

test('develop: a review pass uses the signing answer of the development branch and does not check again', { timeout: 120_000 }, async (t) => {
  const { repo } = developRepo()
  const dir = runsDir(t)
  const checked: string[][] = []
  const record = { origin: true, branches: [{ branch: 'factory/dev-add-sub-mul', rulesets: [], classic: 'none' as const }], mode: 'unsigned' as const }
  const signing = (node: Signing): Signing => ({ ...node, check: async (branches) => (checked.push(branches), record) })
  const result = await runDevelop(repo, dir, { dispatch: scriptedDispatch(developScript(), []), pulls: fakePulls([false, true]).pulls, runId: 'signing-pass', signing })
  assert.equal(result.status, 'ready', result.report)
  assert.deepEqual(checked, [['factory/dev-add-sub-mul']])
  assert.deepEqual(fileLedger(join(dir, 'signing-pass-review-1', 'state.json')).get('step:signing'), { result: record })
})

test('develop: a test command writes outside the task scope, checkpoint refuses, and the builder submits a blocked log', { timeout: 120_000 }, async (t) => {
  const { repo } = developRepo({
    stack: 'TypeScript',
    checks: { smoke: 'node -e "process.exit(0)"' },
    tests: { pattern: '\\.test\\.ts$', command: `node -e "require('node:fs').writeFileSync('generated.txt', 'from tests')" {tests}` },
  })
  const turns: Turn[] = []
  const script = developScript()
  const github = fakePulls()
  const result = await runDevelop(repo, runsDir(t), {
    runId: 'scope',
    keep: true,
    pulls: github.pulls,
    dispatch: scriptedDispatch((turn) => {
      if (turn.role !== 'builder' || turn.output !== null || !turn.request.includes('Build task sub:')) return script(turn)
      return {
        cell: [
          `text(JSON.stringify(await tools.run_tests({ tests: ['test/add.test.ts'] })))`,
          `try { await tools.checkpoint({ message: 'test output' }); text('OUTSIDE COMMITTED') } catch (error) { text(String(error)) }`,
          `try { await tools.submit_build_log({ summary: 'done', changes: [], tests: [], blocked: '' }); text('DIRTY LOG ACCEPTED') } catch (error) { text(String(error)) }`,
          `await tools.submit_build_log({ summary: 'not built', changes: [], tests: ['test/add.test.ts'], blocked: 'The test command wrote generated.txt outside the task scope' })`,
        ].join('\n'),
      }
    }, turns),
  })
  assert.equal(result.status, 'blocked', result.report)
  assert.equal(result.resume, null)
  assert.match(result.report, /Task sub is blocked: The test command wrote generated.txt outside the task scope/)
  assert.equal(github.state.opened.length, 0)
  const output = turns.filter((turn) => turn.role === 'builder').map((turn) => turn.output ?? '').join('\n')
  assert.match(output, /checkpoint refused:.*outside the files of the task.*generated\.txt/)
  assert.match(output, /checkpoint first: uncommitted changes in generated\.txt/)
  assert.doesNotMatch(output, /OUTSIDE COMMITTED|DIRTY LOG ACCEPTED/)
  const tree = worktreePath(join(result.dir, 'branches'), 'factory/task-scope-sub')
  assert.equal(readFileSync(join(tree, 'generated.txt'), 'utf8'), 'from tests')
  await assert.rejects(git(tree, 'cat-file', '-e', 'HEAD:generated.txt'))
})

test('develop: checkpoint refuses an out-of-scope file type change from a test command', { timeout: 120_000 }, async (t) => {
  const { repo } = developRepo({
    stack: 'TypeScript',
    checks: { smoke: 'node -e "process.exit(0)"' },
    tests: { pattern: '\\.test\\.ts$', command: `node -e "const fs = require('node:fs'); fs.unlinkSync('src/math.ts'); fs.symlinkSync('sub.ts', 'src/math.ts')" {tests}` },
  })
  const original = (await git(repo, 'rev-parse', 'main')).trim()
  const turns: Turn[] = []
  const script = developScript()
  const github = fakePulls()
  const result = await runDevelop(repo, runsDir(t), {
    runId: 'type-change',
    keep: true,
    pulls: github.pulls,
    dispatch: scriptedDispatch((turn) => {
      if (turn.role !== 'builder' || turn.output !== null || !turn.request.includes('Build task sub:')) return script(turn)
      return {
        cell: [
          `await tools.Write({ file_path: '/repo/src/sub.ts', content: ${JSON.stringify(sources.sub)} })`,
          `text(JSON.stringify(await tools.run_tests({ tests: ['test/add.test.ts'] })))`,
          `try { await tools.checkpoint({ message: 'add sub' }); text('TYPE CHANGE COMMITTED') } catch (error) { text(String(error)) }`,
          `await tools.submit_build_log({ summary: 'not built', changes: [], tests: ['test/add.test.ts'], blocked: 'The test command changed the type of src/math.ts outside the task scope' })`,
        ].join('\n'),
      }
    }, turns),
  })
  assert.equal(result.status, 'blocked', result.report)
  assert.match(result.report, /Task sub is blocked: The test command changed the type of src\/math\.ts outside the task scope/)
  assert.equal(github.state.opened.length, 0)
  const output = turns.filter((turn) => turn.role === 'builder').map((turn) => turn.output ?? '').join('\n')
  assert.match(output, /checkpoint refused:.*outside the files of the task.*src\/math\.ts/)
  assert.doesNotMatch(output, /TYPE CHANGE COMMITTED/)
  const tree = worktreePath(join(result.dir, 'branches'), 'factory/task-type-change-sub')
  assert.equal(readlinkSync(join(tree, 'src/math.ts')), 'sub.ts')
  assert.equal((await git(tree, 'rev-parse', 'HEAD')).trim(), original)
  assert.equal(await git(tree, 'show', 'HEAD:src/math.ts'), readFileSync(join(repo, 'src/math.ts'), 'utf8'))
  await assert.rejects(git(tree, 'cat-file', '-e', 'HEAD:src/sub.ts'))
})

test('develop: a branch that exists only on origin gets a new suffix', { timeout: 120_000 }, async (t) => {
  const { repo, origin } = developRepo()
  const original = (await git(repo, 'rev-parse', 'main')).trim()
  await git(repo, 'push', 'origin', 'main:refs/heads/factory/dev-add-sub-mul')
  await assert.rejects(git(repo, 'show-ref', '--verify', '--quiet', 'refs/heads/factory/dev-add-sub-mul'))
  const github = fakePulls([false, true])
  const result = await runDevelop(repo, runsDir(t), { dispatch: scriptedDispatch(developScript(), []), pulls: github.pulls, runId: 'remote-branch' })
  assert.equal(result.status, 'ready', result.report)
  assert.equal(result.branch, 'factory/dev-add-sub-mul-2')
  assert.equal(github.state.opened[0]?.head, result.branch)
  assert.equal((await git(origin, 'rev-parse', 'refs/heads/factory/dev-add-sub-mul')).trim(), original)
  assert.equal((await git(origin, 'show', 'factory/dev-add-sub-mul-2:src/sub.ts')), sources.sub)
})

test('develop: a task starts when a builder is free, not when the tasks that started with it end', { timeout: 120_000 }, async (t) => {
  const { repo } = developRepo()
  let divStarted = () => {}
  const started = new Promise<void>((resolve) => {
    divStarted = resolve
  })
  const tasks = ['sub', 'mul', 'div'].map((id) => ({ id, title: `Add ${id}`, work: `Build ${id}.`, files: [`src/${id}.ts`], depends_on: [] }))
  const build = (id: string) =>
    [
      `await tools.Write({ file_path: '/repo/src/${id}.ts', content: 'export const ${id} = 1\\n' })`,
      `await tools.checkpoint({ message: 'add ${id}' })`,
      `await tools.submit_build_log(${JSON.stringify({ summary: `${id} works`, changes: [{ path: `src/${id}.ts`, why: `${id} works` }], tests: [], blocked: '' })})`,
    ].join('\n')
  const script: Script = async (turn) => {
    if (turn.output !== null) return { text: 'done' }
    if (turn.role === 'planner' && planTurn(turn.request)) return { cell: `await tools.submit_plan(${JSON.stringify({ ...plan, tasks })})` }
    if (turn.role !== 'builder') return developScript()(turn)
    const id = /Build task ([a-z]+)/.exec(turn.request)?.[1] ?? ''
    if (id === 'div') divStarted()
    // sub ends only after div starts. If div waited for sub, the run would not end.
    if (id === 'sub') await started
    return { cell: build(id) }
  }
  const input = { ...(await developInput(repo, 'pool')), parallel: 2 }
  const result = await runDevelop(repo, runsDir(t), { dispatch: scriptedDispatch(script, []), input, pulls: fakePulls([true]).pulls, review: scriptedReview([[]], []), runId: 'pool' })

  assert.equal(result.status, 'ready', result.report)
  assert.match(result.report, /^- \[x\] Plan with its four parts: 3 tasks, at most 2 at the same time$/m)
  assert.match(result.report, /^- \[x\] Every task built: sub, mul, div$/m)
})

test('develop: an error in a build waits for the other running builds', { timeout: 120_000 }, async (t) => {
  const { repo } = developRepo()
  const input = await developInput(repo, 'wave-stop')
  const github = fakePulls()
  const deps = await nodeDevelop({
    channel: memoryChannel().channel,
    ci: { pollMs: 10, startMs: 1_000, waitMs: 5_000 },
    credentials,
    dispatch: scriptedDispatch(developScript(), []),
    input,
    log: () => {},
    module,
    pulls: github.pulls,
    repo,
    reviewChannel: async () => memoryChannel().channel,
    runsDir: runsDir(t),
  })
  const created: string[] = []
  let release = () => {}
  const createSibling = new Promise<void>((resolve) => { release = resolve })
  let stopped = () => {}
  const firstStopped = new Promise<void>((resolve) => { stopped = resolve })
  let settled = false
  const running = develop(input, {
    ...deps,
    branches: {
      ...deps.branches,
      async branch(name, from) {
        if (name === 'factory/task-wave-stop-mul') await createSibling
        const branch = await deps.branches.branch(name, from)
        if (!name.startsWith('factory/task-wave-stop-')) return branch
        created.push(name)
        if (name === 'factory/task-wave-stop-sub') {
          stopped()
          throw new StopError('stopped in a build wave')
        }
        throw new Error('sibling failed after the stop')
      },
    },
  }).finally(() => {
    settled = true
  })
  await firstStopped
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(settled, false)
  release()
  await assert.rejects(running, (error: unknown) => error instanceof StopError && error.message === 'stopped in a build wave')
  assert.deepEqual(created.sort(), ['factory/task-wave-stop-mul', 'factory/task-wave-stop-sub'])
  for (const task of ['sub', 'mul']) assert.equal(deps.ledger.get(`step:build.${task}`), undefined)
  assert.equal(github.state.opened.length, 0)
})

test('Node branches: an origin error is not an absent branch', async (t) => {
  const { repo } = developRepo()
  await git(repo, 'remote', 'set-url', 'origin', join(repo, 'absent.git'))
  await assert.rejects(gitBranches(repo, runsDir(t)).exists('factory/dev-new'))
})

test('Node branches: a merge conflict aborts and leaves a clean worktree at the original head', async (t) => {
  const { repo } = developRepo()
  const dir = runsDir(t)
  const branches = gitBranches(repo, dir)
  const target = await branches.branch('target', 'main')
  const source = await branches.branch('source', 'main')
  for (const branch of [target, source]) {
    await branch.tree.write('/src/math.ts', new TextEncoder().encode(`export const name = '${branch.name}'\n`))
    await branch.commit(`change ${branch.name}`)
  }
  const before = await target.head()
  await assert.rejects(target.merge(await source.head(), 'conflict'))
  assert.equal(await target.head(), before)
  const tree = worktreePath(dir, target.name)
  assert.equal(await git(tree, 'status', '--porcelain'), '')
  await assert.rejects(git(tree, 'rev-parse', '--verify', 'MERGE_HEAD'))
  assert.equal(readFileSync(join(tree, 'src/math.ts'), 'utf8'), "export const name = 'target'\n")
})

test('Node GitHub: failureLog returns a link when gh fails', async (t) => {
  const dir = runsDir(t)
  writeFileSync(join(dir, 'gh'), '#!/bin/sh\nprintf "log expired" >&2\nexit 1\n', { mode: 0o755 })
  const path = process.env.PATH
  process.env.PATH = `${dir}:${path ?? ''}`
  try {
    const pulls = ghPullRequests(dir, 'main')
    const job = { name: 'CI', run: 12, url: 'https://ci.example/12', created: new Date().toISOString(), done: true, ok: false }
    assert.equal(await pulls.failureLog(job), 'No log: see https://ci.example/12 (gh run view: log expired)')
    assert.equal(await pulls.failureLog({ ...job, run: null }), 'No log: see https://ci.example/12')
  } finally {
    if (path === undefined) delete process.env.PATH
    else process.env.PATH = path
  }
})

test('Node GitHub: failureLog keeps a not ok block far from the end of a long log, and the end', async (t) => {
  const dir = runsDir(t)
  const passes = (from: number, count: number) => Array.from({ length: count }, (_, index) => `test\tRun npm test\tok ${from + index} - a test passes\n`).join('')
  const failure = 'test\tRun npm test\tnot ok 793 - the runs keep their invariants\ntest\tRun npm test\t  seed: 4242\n'
  const log = `${passes(1, 100)}${failure}${passes(794, 400)}test\tRun npm test\t# fail 1\n`
  writeFileSync(join(dir, 'log'), log)
  writeFileSync(join(dir, 'gh'), `#!/bin/sh\ncat "${join(dir, 'log')}"\n`, { mode: 0o755 })
  const path = process.env.PATH
  process.env.PATH = `${dir}:${path ?? ''}`
  try {
    const job = { name: 'CI', run: 12, url: 'https://ci.example/12', created: new Date().toISOString(), done: true, ok: false }
    // watchCi writes this text to /review/ci-failure.txt.
    const text = await ghPullRequests(dir, 'main').failureLog(job)
    assert.ok(log.indexOf(failure) < log.length - text.length)
    assert.ok(text.startsWith(failure))
    assert.ok(text.endsWith('# fail 1\n'))
    assert.ok(text.length <= 6_000)
  } finally {
    if (path === undefined) delete process.env.PATH
    else process.env.PATH = path
  }
})

test('Node GitHub: open tries again after an error of GitHub, and finds a PR that a failed create made', async (t) => {
  const dir = runsDir(t)
  const calls = join(dir, 'calls')
  const gh = (script: string) => writeFileSync(join(dir, 'gh'), `#!/bin/sh\necho "$1 $2" >> "${calls}"\n${script}\n`, { mode: 0o755 })
  const path = process.env.PATH
  process.env.PATH = `${dir}:${path ?? ''}`
  const waits: number[] = []
  const pulls = ghPullRequests(dir, 'main', { sleep: async (ms) => void waits.push(ms) })
  const lines = () => readFileSync(calls, 'utf8').split('\n').filter(Boolean)
  try {
    // The first create fails, and the second makes the PR.
    const made = join(dir, 'made')
    gh(`case "$1 $2" in
"pr list") printf '[]' ;;
"pr create") if [ -e "${made}" ]; then echo https://github.com/acme/app/pull/7; else touch "${made}"; echo 'GraphQL: Something went wrong' >&2; exit 1; fi ;;
esac`)
    assert.deepEqual(await pulls.open({ head: 'factory/x', title: 't', body: 'b' }), { number: 7, url: 'https://github.com/acme/app/pull/7' })
    assert.deepEqual(lines(), ['pr list', 'pr create', 'pr list', 'pr create'])
    assert.deepEqual(waits, [5_000])

    // A create that fails after it made the PR: the next attempt finds it.
    writeFileSync(calls, '')
    const listed = join(dir, 'listed')
    gh(`case "$1 $2" in
"pr list") if [ -e "${listed}" ]; then printf '[{"number":8,"url":"https://github.com/acme/app/pull/8"}]'; else printf '[]'; fi ;;
"pr create") touch "${listed}"; echo 'HTTP 502' >&2; exit 1 ;;
esac`)
    assert.deepEqual(await pulls.open({ head: 'factory/y', title: 't', body: 'b' }), { number: 8, url: 'https://github.com/acme/app/pull/8' })
    assert.deepEqual(lines(), ['pr list', 'pr create', 'pr list'])

    // After three failed attempts, the error goes to the caller.
    gh(`echo 'GraphQL: Something went wrong' >&2\nexit 1`)
    await assert.rejects(pulls.open({ head: 'factory/z', title: 't', body: 'b' }), /Something went wrong/)
    assert.deepEqual(waits, [5_000, 5_000, 5_000, 10_000])
  } finally {
    if (path === undefined) delete process.env.PATH
    else process.env.PATH = path
  }
})

test('Node GitHub: rerunFailedJobs posts the rerun of the failed jobs, and a 403 of gh is a refusal result', async (t) => {
  const dir = runsDir(t)
  const calls = join(dir, 'calls')
  const gh = (script: string) => writeFileSync(join(dir, 'gh'), `#!/bin/sh\necho "$*" >> "${calls}"\n${script}\n`, { mode: 0o755 })
  const path = process.env.PATH
  process.env.PATH = `${dir}:${path ?? ''}`
  try {
    const pulls = ghPullRequests(dir, 'main')
    gh(`printf '%s' '{}'`)
    assert.deepEqual(await pulls.rerunFailedJobs(12), { started: true })
    assert.deepEqual(readFileSync(calls, 'utf8').split('\n').filter(Boolean), ['api repos/{owner}/{repo}/actions/runs/12/rerun-failed-jobs --method POST'])

    // Without Actions write, GitHub refuses with 403: a result, not an error.
    gh(`printf 'gh: Resource not accessible by integration (HTTP 403)' >&2\nexit 1`)
    assert.deepEqual(await pulls.rerunFailedJobs(12), {
      started: false,
      reason: 'gh api repos/{owner}/{repo}/actions/runs/12/rerun-failed-jobs: gh: Resource not accessible by integration (HTTP 403)',
    })

    // A primary or secondary rate limit also answers 403, but it is an error, as in the Worker.
    gh(`printf 'gh: API rate limit exceeded for installation ID 1. (HTTP 403)' >&2\nexit 1`)
    await assert.rejects(pulls.rerunFailedJobs(12), /API rate limit exceeded/)
    gh(`printf 'gh: You have exceeded a secondary rate limit. (HTTP 403)' >&2\nexit 1`)
    await assert.rejects(pulls.rerunFailedJobs(12), /secondary rate limit/)

    gh(`printf 'gh: Not Found (HTTP 404)' >&2\nexit 1`)
    await assert.rejects(pulls.rerunFailedJobs(12), /HTTP 404/)
  } finally {
    if (path === undefined) delete process.env.PATH
    else process.env.PATH = path
  }
})

test('Node GitHub: merge calls the merge API at the head in one call, and a refusal of gh goes to the core step', async (t) => {
  const dir = runsDir(t)
  const calls = join(dir, 'calls')
  const gh = (script: string) => writeFileSync(join(dir, 'gh'), `#!/bin/sh\necho "$*" >> "${calls}"\n${script}\n`, { mode: 0o755 })
  const logged = () => readFileSync(calls, 'utf8').split('\n').filter(Boolean)
  const path = process.env.PATH
  process.env.PATH = `${dir}:${path ?? ''}`
  try {
    const pulls = ghPullRequests(dir, 'main')
    gh(`printf '%s' '{"sha":"abc123","merged":true,"message":"Pull Request successfully merged"}'`)
    assert.deepEqual(await pulls.merge(9, { method: 'squash', sha: 'f00d' }), { merged: true, sha: 'abc123' })
    // The answer gives the merge commit, so no later call can turn a merged PR into a refusal.
    assert.deepEqual(logged(), ['api repos/{owner}/{repo}/pulls/9/merge --method PUT -f merge_method=squash -f sha=f00d'])

    gh(`printf '%s' '{"merged":false,"message":"Pull Request is not mergeable"}'`)
    assert.deepEqual(await pulls.merge(9, { method: 'merge', sha: 'f00d' }), { merged: false, reason: 'Pull Request is not mergeable', kind: 'other' })

    // gh gives the HTTP status only in its error text. A 409 is a stale refusal, a result and not an error.
    gh(`printf 'gh: Conflict (HTTP 409)' >&2\nexit 1`)
    assert.deepEqual(await pulls.merge(9, { method: 'merge', sha: 'f00d' }), {
      merged: false,
      reason: 'gh api repos/{owner}/{repo}/pulls/9/merge: gh: Conflict (HTTP 409)',
      kind: 'stale',
    })

    // A base branch that requires a merge queue: the API refuses, and the host never calls gh pr merge, which can queue the PR.
    gh(`printf 'gh: Changes must be made through the merge queue (HTTP 405)' >&2\nexit 1`)
    await assert.rejects(pulls.merge(9, { method: 'rebase', sha: 'f00d' }), {
      message: 'gh api repos/{owner}/{repo}/pulls/9/merge: gh: Changes must be made through the merge queue (HTTP 405)',
    })
    assert.deepEqual(logged().filter((line) => !line.startsWith('api ')), [])

    // A resumed run: GitHub refuses the merge of a PR that it already merged at the head, and the host reads the merge.
    gh(`case "$*" in *merge*) printf 'gh: Pull Request is not mergeable (HTTP 405)' >&2; exit 1;; esac
printf '%s' '{"merged":true,"merge_commit_sha":"abc123","head":{"sha":"f00d"}}'`)
    assert.deepEqual(await pulls.merge(9, { method: 'squash', sha: 'f00d' }), { merged: true, sha: 'abc123' })
    assert.deepEqual(logged().slice(-2), ['api repos/{owner}/{repo}/pulls/9/merge --method PUT -f merge_method=squash -f sha=f00d', 'api repos/{owner}/{repo}/pulls/9'])
  } finally {
    if (path === undefined) delete process.env.PATH
    else process.env.PATH = path
  }
})
