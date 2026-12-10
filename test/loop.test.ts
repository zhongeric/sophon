import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Contracts } from 'nanocode-ts'
import { callBudget, PlannedStop } from '../src/core/planned-stop.ts'
import type { Checker, Repo } from '../src/core/platform.ts'
import { profiles, staticFindings, triage } from '../src/core/profiles.ts'
import type { Signing } from '../src/core/platform.ts'
import { PausedError, type Channel } from '../src/core/questions.ts'
import { StopError } from '../src/core/stop.ts'
import { allowedModelsFrom, codeReviewLoop, defaultAllowedModels, defaultModels, type LoopInput } from '../src/core/workflows/code-review-loop.ts'
import { branchLine, resumeInput } from '../src/node/cli.ts'
import { changedFiles, diff, touchedFiles } from '../src/node/git.ts'
import { fileLedger } from '../src/node/ledger.ts'
import { nodeRun } from '../src/node/platform.ts'
import { credentials, fixed, fixtureRepo, gitSource, lightFixed, loopInput, memoryChannel, module, runLoop, script, scriptFor, withoutKey } from './support/fixture.ts'
import { probeNetwork, requestBytes, scriptedDispatch, webSearch, type Script, type Turn } from './support/scripted-model.ts'
import { tempDir, type TempOwner } from './support/temp.ts'

const runsDir = (t: TempOwner) => tempDir(t, 'factory-runs-')

/** Records each call of the test runner of the checker. With `setupFails`, each call gives a failed setup and runs nothing. */
function testCalls(options: { setupFails?: boolean } = {}) {
  const calls: string[][] = []
  const checker = (real: Checker): Checker => ({
    ...real,
    tests: async (tests) => {
      calls.push(tests)
      if (options.setupFails) return [{ name: 'setup', command: 'npm ci', status: 'fail', exit_code: 1, output: 'npm ERR! setup failed' }]
      return real.tests ? real.tests(tests) : []
    },
  })
  return { calls, checker }
}

const patchOutput = (turns: Turn[]) => turns.filter((turn) => turn.role === 'patch' && turn.output).map((turn) => turn.output).join('\n')

test('a change to an agent prompt takes the strict loop: it reviews, gates, patches, swaps families, checks and passes', async (t) => {
  const repo = fixtureRepo({ strict: true })
  const turns: Turn[] = []
  const result = await runLoop(repo, 'e2e', runsDir(t), { dispatch: scriptedDispatch(probeNetwork(script, 'minimize'), turns) })

  assert.equal(result.pass, true, result.report)
  assert.equal(execFileSync('git', ['show', `${result.branch}:src/math.ts`], { cwd: repo }).toString(), fixed)

  const outputs = (role: string) => turns.filter((turn) => turn.role === role && turn.output).map((turn) => turn.output!).join('\n')
  assert.match(outputs('minimize'), /write refused: .*Read-only file system/)
  assert.match(outputs('minimize'), /rejected: .*evidence \\"return a \* b\\" is not in src\/math.ts/)
  assert.match(outputs('bugs'), /"status\\":\\"fail/)
  assert.match(outputs('patch'), /protected: .*EACCES/)
  assert.match(outputs('patch'), /"status\\":\\"pass/)
  // With a test runner, no agent hears that it has none.
  assert.ok(!turns.some((turn) => turn.request.includes('This run has no run_tests tool')))
  // The review roles have no egress: the cell fetch and the shell fail, and no model request has the web search tool.
  assert.match(outputs('minimize'), /cell fetch: .*network access is off/)
  assert.match(outputs('minimize'), /shell fetch: .*network access is off/)
  assert.ok(!turns.some((turn) => webSearch.test(turn.request)))

  const providers = (role: string) => new Set(turns.filter((turn) => turn.role === role).map((turn) => turn.provider))
  for (const role of ['minimize', 'bugs', 'anti-slop', 'patch', 'questions', 'late-rules', 'intent']) assert.deepEqual(providers(role), new Set(['claude']))
  for (const role of ['rules', 'late-minimize', 'late-bugs']) assert.deepEqual(providers(role), new Set(['codex']))
  assert.ok(!turns.some((turn) => turn.role === 'cleanup'))

  const gateLog = readFileSync(join(result.dir, 'gate-log.txt'), 'utf8')
  assert.match(gateLog, /^TRIAGE path=full reason=not-docs-or-tests loop=strict files=agents\/math\.md,/)
  assert.match(result.report, /^- Triage: `TRIAGE path=full reason=not-docs-or-tests loop=strict /m)
  assert.match(gateLog, /# Step 1 \| model_family=claude\+codex \| minimize=claude-opus-5-5 rules=gpt-6.2-sol bugs=claude-opus-5-5 anti-slop=claude-opus-5-5 patch=claude-opus-5-5 questions=claude-opus-5-5\n/)
  assert.match(gateLog, /# Step 2 \| model_family=codex\+claude \| late-minimize=gpt-6.2-sol late-rules=claude-opus-5-5/)
  assert.match(gateLog, /FINDING bugs-001 \| track=bugs \| severity=critical \| ACTION=keep/)
  assert.match(gateLog, /FINDING min-001 \| track=minimize \| severity=low \| ACTION=keep/)
  assert.match(result.report, /skipped: min-001 \(inlining adds nothing\)/)
  assert.match(result.report, /^- Step 1 findings: host=0, minimize=1, rules=0, bugs=1, anti-slop=0$/m)
  assert.match(result.report, /^- Step 2 gate: kept 0 of 0$/m)
  assert.match(result.report, /^- \[x\] Step 1 and Step 2 ran with context-free reviewers: each reviewer ran in a new session$/m)
  // The fixture has no origin and no usable key, so the host commits unsigned.
  assert.match(result.report, /^- Commits: unsigned \(no GitHub origin\)$/m)
  assert.equal(readFileSync(join(result.dir, 'report.md'), 'utf8'), result.report)

  // Without a budget and prices, the Usage section shows the tokens of each agent and no price.
  assert.match(result.report, /^## Usage$/m)
  assert.match(result.report, /^\| step1\.minimize \| claude-opus-5-5 \| [1-9]\d* \| 0 \| 0 \| [1-9]\d* \| no price \|$/m)
  assert.match(result.report, /^\| \*\*Total\*\* \| {2}\| [1-9]\d* \| 0 \| 0 \| [1-9]\d* \| \$0\.0000 \(2 models without a price\) \|$/m)
  assert.ok(result.usage.tokens.input > 0)

  // A --base run keeps its fix branch for the user (decision 5), and only its worktree goes.
  assert.equal(execFileSync('git', ['rev-parse', result.branch], { cwd: repo }).toString().trim(), result.final)
  assert.ok(!existsSync(join(result.dir, 'tree')))
  assert.deepEqual(result.pruned, { deleted: [], kept: [{ name: result.branch, reason: 'unapplied review fixes' }], failed: [] })
  assert.doesNotMatch(result.report, /## Branches/)
  assert.equal(branchLine(result, repo), `Fixes are on factory/e2e. Apply them with: git -C ${repo} merge --ff-only factory/e2e`)
})

test('a TypeScript change takes the standard loop: bugs, rules and cleanup, the gate, patch, late bugs on the other family, checks and intent', async (t) => {
  const repo = fixtureRepo()
  const turns: Turn[] = []
  const result = await runLoop(repo, 'standard', runsDir(t), { dispatch: scriptedDispatch(probeNetwork(script, 'cleanup'), turns) })

  assert.equal(result.pass, true, result.report)
  assert.equal(execFileSync('git', ['show', `${result.branch}:src/math.ts`], { cwd: repo }).toString(), fixed)
  assert.deepEqual(new Set(turns.map((turn) => turn.role)), new Set(['rules', 'bugs', 'cleanup', 'questions', 'patch', 'late-bugs', 'intent']))
  const outputs = (role: string) => turns.filter((turn) => turn.role === role && turn.output).map((turn) => turn.output!).join('\n')
  assert.match(outputs('cleanup'), /write refused: .*Read-only file system/)
  assert.match(outputs('cleanup'), /cell fetch: .*network access is off/)
  const providers = (role: string) => new Set(turns.filter((turn) => turn.role === role).map((turn) => turn.provider))
  for (const role of ['bugs', 'cleanup', 'patch', 'questions', 'intent']) assert.deepEqual(providers(role), new Set(['claude']))
  for (const role of ['rules', 'late-bugs']) assert.deepEqual(providers(role), new Set(['codex']))
  assert.match(turns.find((turn) => turn.role === 'cleanup')!.request, /Agent role: cleanup/)

  const gateLog = readFileSync(join(result.dir, 'gate-log.txt'), 'utf8')
  assert.match(gateLog, /^TRIAGE path=full reason=not-docs-or-tests loop=standard files=src\/math\.ts,test\/sub\.test\.ts profiles=docs\n/)
  assert.match(gateLog, /# Step 1 \| model_family=codex\+claude \| rules=gpt-6.2-sol bugs=claude-opus-5-5 cleanup=claude-opus-5-5 patch=claude-opus-5-5 questions=claude-opus-5-5\n/)
  assert.match(gateLog, /FINDING clean-001 \| track=cleanup \| severity=low \| ACTION=keep/)
  assert.match(gateLog, /# Late bugs \| model_family=codex \| late-bugs=gpt-6.2-sol\n/)
  assert.doesNotMatch(gateLog, /# Step 2/)

  assert.match(result.report, /^- Triage: `TRIAGE path=full reason=not-docs-or-tests loop=standard files=src\/math\.ts,test\/sub\.test\.ts profiles=docs`$/m)
  assert.match(result.report, /^- Step 1 findings: host=0, rules=0, bugs=1, cleanup=1$/m)
  assert.match(result.report, /^- Step 1 patch: commit [0-9a-f]{12}; applied: bugs-001 \(sub returns a - b\); skipped: clean-001 \(inlining adds nothing\)$/m)
  assert.match(result.report, /^- Late bugs gate: kept 0 of 0\n- Late bugs patch: nothing to apply$/m)
  assert.doesNotMatch(result.report, /Step 2/)
  assert.match(result.report, /^- \[x\] Step 1 and the late bugs pass ran with context-free reviewers: each reviewer ran in a new session$/m)
  assert.match(result.report, /^- \[x\] The late bugs pass used another model family: /m)
  assert.match(result.report, /^\| step1\.cleanup \| claude-opus-5-5 \| [1-9]\d* \|/m)
  assert.match(result.report, /^## Intent$/m)
})

test('a pass with from reviews only the changes after it, and the checks and the intent check read the whole change (D22)', async (t) => {
  const repo = fixtureRepo()
  const run = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' }).toString().trim()
  const base = run('merge-base', 'main', 'feature')
  const from = run('rev-parse', 'feature')
  // The repair after the earlier pass changes only src/math.ts.
  writeFileSync(join(repo, 'src/math.ts'), `${readFileSync(join(repo, 'src/math.ts'), 'utf8')}\nexport const zero = 0\n`)
  run('-c', 'commit.gpgsign=false', 'commit', '-q', '-am', 'repair')
  const head = run('rev-parse', 'feature')
  const checked: string[][] = []
  const turns: Turn[] = []
  const result = await runLoop(repo, 'scoped', runsDir(t), {
    checker: (real) => ({
      ...real,
      checks: (files) => {
        checked.push([...files].sort())
        return real.checks(files)
      },
    }),
    dispatch: scriptedDispatch(script, turns),
    from,
  })

  assert.equal(result.pass, true, result.report)
  assert.match(readFileSync(join(result.dir, 'gate-log.txt'), 'utf8'), /^TRIAGE path=full reason=not-docs-or-tests loop=standard files=src\/math\.ts /)
  const request = (role: string) => turns.find((turn) => turn.role === role)?.request ?? ''
  for (const role of ['rules', 'bugs', 'cleanup']) {
    assert.ok(request(role).includes(`from ${from.slice(0, 12)} to ${head.slice(0, 12)}`), role)
    assert.match(request(role), /This pass reviews only the changes after an earlier review pass of this change\./, role)
  }
  assert.ok(request('intent').includes(`- Final diff: /review/diff.patch, from ${base.slice(0, 12)} to `))
  assert.deepEqual(checked, [['docs/current.md', 'src/math.ts', 'test/sub.test.ts']])
  assert.match(result.report, new RegExp(`^- Reviewed: ${from.slice(0, 12)}\\.\\.${head.slice(0, 12)}, the changes after an earlier pass \\(the change starts at ${base.slice(0, 12)}\\)$`, 'm'))
})

test('--full sends a TypeScript change to the strict loop', async (t) => {
  const repo = fixtureRepo()
  const input = { ...(await loopInput(repo, 'full')), full: true }
  const turns: Turn[] = []
  const dispatch = scriptedDispatch((turn) => {
    if (turn.role === 'questions' && turn.output === null) return { cell: "await tools.submit_questions({ questions: [], changeType: 'mechanical' })" }
    return script(turn)
  }, turns)
  const result = await runLoop(repo, 'full', runsDir(t), { dispatch, input })

  assert.equal(result.pass, true, result.report)
  for (const role of ['minimize', 'rules', 'bugs', 'anti-slop', 'late-minimize', 'late-rules', 'late-bugs']) assert.ok(turns.some((turn) => turn.role === role), `${role} did not run`)
  assert.ok(!turns.some((turn) => turn.role === 'cleanup'))
  assert.match(result.report, /^- Triage: `TRIAGE path=full reason=full-asked loop=strict profiles=/m)
  assert.match(result.report, /^- Step 2 gate: kept 0 of 0$/m)
})

test('a resumed run whose triage record has no loop, from before D20, runs the strict loop', async (t) => {
  const repo = fixtureRepo()
  const dir = runsDir(t)
  const { channel, replies } = memoryChannel({ ask: null })
  await assert.rejects(runLoop(repo, 'old-triage', dir, { channel, dispatch: scriptedDispatch(script, []) }), PausedError)
  const ledger = fileLedger(join(dir, 'old-triage', 'state.json'))
  const recorded = ledger.get<{ result: Record<string, unknown> }>('step:triage')
  assert.ok(recorded)
  assert.equal(recorded.result.loop, 'standard')
  const { loop: _loop, ...old } = recorded.result
  ledger.put('step:triage', { result: old })
  const intake = ledger.get<{ result: { questions: unknown[] } }>('step:step1.questions')!
  ledger.put('step:step1.questions', { result: intake.result.questions })

  replies.ask = '/answer recommended'
  const turns: Turn[] = []
  const result = await runLoop(repo, 'old-triage', dir, { channel, dispatch: scriptedDispatch(script, turns) })
  assert.equal(result.pass, true, result.report)
  for (const role of ['minimize', 'anti-slop', 'late-minimize', 'late-rules', 'late-bugs']) assert.ok(turns.some((turn) => turn.role === role), `${role} did not run`)
  // The resume reuses the rules and bugs reviews of the first call, and runs no cleanup reviewer.
  for (const role of ['rules', 'bugs', 'cleanup']) assert.ok(!turns.some((turn) => turn.role === role), `${role} ran again`)
  assert.match(result.report, /^- Triage: `TRIAGE path=full reason=not-docs-or-tests loop=strict /m)
  assert.match(result.report, /^- Step 1 findings: host=0, minimize=1, rules=0, bugs=1, anti-slop=0$/m)
  assert.match(result.report, /^- Step 2 gate: kept 0 of 0$/m)
})

test('the host refuses a patch log while a targeted test fails, and accepts it after the fix', async (t) => {
  const repo = fixtureRepo()
  const turns: Turn[] = []
  const result = await runLoop(repo, 'break-first', runsDir(t), { dispatch: scriptedDispatch(scriptFor({ tests: true, breakFirst: true }), turns) })

  assert.equal(result.pass, true, result.report)
  assert.equal(execFileSync('git', ['show', `${result.branch}:src/math.ts`], { cwd: repo }).toString(), fixed)
  const output = patchOutput(turns)
  assert.match(output, /refused: .*the targeted tests of your edits failed \(test\/add\.test\.ts, test\/sub\.test\.ts\)\. Fix the cause and submit again\. When you cannot fix it, revert your edit and list the finding in skipped with the reason\./)
  assert.match(output, /--- tests \(exit code 1\) ---/)
  assert.match(output, /3 !== 2/)
  assert.doesNotMatch(output, /FAILING PATCH ACCEPTED/)
  assert.match(output, /checks: syntax=skipped smoke=pass/)
  assert.ok(turns.some((turn) => turn.role === 'patch' && turn.request.includes('the host runs the targeted tests of the files that you changed')))
  assert.match(result.report, /Step 1 patch: commit [0-9a-f]{12}; applied: bugs-001 \(sub returns a - b\); skipped: clean-001 \(inlining adds nothing\)$/m)
})

test('a failed setup at the patch gate accepts the log, and the report says that the targeted tests did not run', async (t) => {
  const repo = fixtureRepo()
  const { calls, checker } = testCalls({ setupFails: true })
  const result = await runLoop(repo, 'gate-setup', runsDir(t), { checker, dispatch: scriptedDispatch(script, []) })

  assert.equal(result.pass, true, result.report)
  assert.equal(execFileSync('git', ['show', `${result.branch}:src/math.ts`], { cwd: repo }).toString(), fixed)
  assert.ok(calls.some((tests) => tests.join(' ') === 'test/add.test.ts test/sub.test.ts'), JSON.stringify(calls))
  assert.match(result.report, /Step 1 patch: commit [0-9a-f]{12}; applied: bugs-001 .*; targeted tests did not run: the setup failed$/m)
})

test('a patch agent that changed no files submits without a gate run', async (t) => {
  const { calls, checker } = testCalls()
  const result = await runLoop(fixtureRepo(), 'no-edits', runsDir(t), { checker, dispatch: scriptedDispatch(scriptFor({ rejectBug: true, tests: true }), []) })

  // Only the run_tests call of the bugs reviewer reaches the test runner.
  assert.deepEqual(calls, [['test/sub.test.ts']])
  assert.match(result.report, /Step 1 patch: no commit; applied: none; skipped: bugs-001 \(callers depend on the sum\); clean-001 \(inlining adds nothing\)$/m)
})

/** The loop input of the fixture with tests off and with the ci commands of `ci`. */
async function ciInput(repo: string, runId: string, ci: Record<string, string>): Promise<LoopInput> {
  const input = await loopInput(repo, runId)
  return { ...input, config: { ...input.config, tests: null, ci } }
}

const subCi = { sub: 'env -u NODE_TEST_CONTEXT node --test test/sub.test.ts' }

/** Records the files of each ci call of the checker. With `setupFails`, each call gives a failed setup and runs nothing. */
function ciCalls(options: { setupFails?: boolean } = {}) {
  const calls: string[][] = []
  const checker = (real: Checker): Checker => ({
    ...real,
    ci: async (changed) => {
      calls.push(changed)
      if (options.setupFails) return [{ name: 'setup', command: 'npm ci', status: 'fail', exit_code: 1, output: 'npm ERR! setup failed' }]
      if (!real.ci) throw new Error('the checker of the ci input has no ci')
      return real.ci(changed)
    },
  })
  return { calls, checker }
}

test('with ci and no tests, the host refuses a patch log while a ci command fails, and accepts it after the fix', async (t) => {
  const repo = fixtureRepo()
  const turns: Turn[] = []
  const { calls, checker } = ciCalls()
  const input = await ciInput(repo, 'ci-break-first', subCi)
  const result = await runLoop(repo, 'ci-break-first', runsDir(t), { input, checker, dispatch: scriptedDispatch(scriptFor({ tests: false, breakFirst: true }), turns) })

  assert.equal(result.pass, true, result.report)
  assert.equal(execFileSync('git', ['show', `${result.branch}:src/math.ts`], { cwd: repo }).toString(), fixed)
  const output = patchOutput(turns)
  assert.match(output, /refused: .*the ci commands failed \(ci sub\)\. Fix the cause and submit again\./)
  assert.match(output, /--- ci sub \(exit code 1\) ---/)
  assert.match(output, /3 !== 2/)
  assert.doesNotMatch(output, /FAILING PATCH ACCEPTED/)
  assert.deepEqual(calls, [['src/math.ts'], ['src/math.ts']])
  assert.ok(turns.some((turn) => turn.role === 'patch' && turn.request.includes('When you submit, the host runs the ci commands of the repository, and refuses the log while one fails.')))
  assert.match(result.report, /Step 1 patch: commit [0-9a-f]{12}; applied: bugs-001 \(sub returns a - b\); skipped: clean-001 \(inlining adds nothing\)$/m)
  // On Node, the final checks also run ci.
  assert.match(result.report, /ci sub/)
  assert.deepEqual(result.failedChecks, [])
})

test('a patch agent that changed no files runs no ci', async (t) => {
  const repo = fixtureRepo()
  const { calls, checker } = ciCalls()
  const input = await ciInput(repo, 'ci-no-edits', subCi)
  const result = await runLoop(repo, 'ci-no-edits', runsDir(t), { input, checker, dispatch: scriptedDispatch(scriptFor({ rejectBug: true, tests: false }), []) })

  assert.deepEqual(calls, [])
  assert.match(result.report, /Step 1 patch: no commit; applied: none; skipped: bugs-001 \(callers depend on the sum\); clean-001 \(inlining adds nothing\)$/m)
})

test('a ci command that fails in the final checks gives the failed check with the start and the end of its output', async (t) => {
  const repo = fixtureRepo()
  const command = `node -e "console.log('START ' + 'filler '.repeat(1000)); console.log('the cause is at the end'); process.exit(1)"`
  const input = await ciInput(repo, 'ci-final-fail', { long: command })
  const result = await runLoop(repo, 'ci-final-fail', runsDir(t), { input, dispatch: scriptedDispatch(scriptFor({ rejectBug: true, tests: false }), []) })

  assert.equal(result.pass, false, result.report)
  assert.deepEqual(result.criteria.find((criterion) => criterion.name === 'Checks green')?.detail, 'failed: ci long')
  assert.deepEqual(result.failedChecks?.map(({ name, command }) => ({ name, command })), [{ name: 'ci long', command }])
  const output = result.failedChecks?.[0]?.output ?? ''
  assert.ok(output.length < 4_100, String(output.length))
  assert.match(output, /^START filler/)
  assert.match(output, /the cause is at the end\n$/)
  assert.match(output, /\n[^\n]*\d+[^\n]*\n/)
  assert.deepEqual(fileLedger(join(result.dir, 'state.json')).get<{ failedChecks: unknown }>('result')?.failedChecks, result.failedChecks)
})

test('a failed setup at the ci gate accepts the log, and the report says that the tests did not run', async (t) => {
  const repo = fixtureRepo()
  const { calls, checker } = ciCalls({ setupFails: true })
  const input = await ciInput(repo, 'ci-setup', subCi)
  const result = await runLoop(repo, 'ci-setup', runsDir(t), { input, checker, dispatch: scriptedDispatch(scriptFor({ tests: false }), []) })

  assert.equal(result.pass, true, result.report)
  assert.equal(execFileSync('git', ['show', `${result.branch}:src/math.ts`], { cwd: repo }).toString(), fixed)
  assert.deepEqual(calls, [['src/math.ts']])
  assert.match(result.report, /Step 1 patch: commit [0-9a-f]{12}; applied: bugs-001 .*; targeted tests did not run: the setup failed$/m)
})

test('a patch agent that reverts its edit after a refusal, because the targeted test fails at the base, can skip the finding', async (t) => {
  const { calls, checker } = testCalls()
  const base = fixed.replace('a - b', 'a + b')
  const revert: Script = (turn) =>
    turn.role === 'patch' && turn.output === null
      ? {
          cell: [
            `await tools.Write({ file_path: '/repo/src/math.ts', content: ${JSON.stringify(`// sub\n${base}`)} })`,
            `try { await tools.submit_patch_log({ applied: [{ id: 'bugs-001', change: 'commented sub' }], skipped: [{ id: 'clean-001', reason: 'inlining adds nothing' }] }); text('FAILING PATCH ACCEPTED') } catch (error) { text('refused: ' + error) }`,
            `await tools.Write({ file_path: '/repo/src/math.ts', content: ${JSON.stringify(base)} })`,
            `await tools.submit_patch_log({ applied: [], skipped: [{ id: 'bugs-001', reason: 'test/sub.test.ts fails at the base' }, { id: 'clean-001', reason: 'inlining adds nothing' }] })`,
          ].join('\n'),
        }
      : script(turn)
  const turns: Turn[] = []
  const result = await runLoop(fixtureRepo(), 'revert', runsDir(t), { checker, dispatch: scriptedDispatch(revert, turns) })

  assert.match(patchOutput(turns), /refused: .*the targeted tests of your edits failed \(test\/add\.test\.ts, test\/sub\.test\.ts\)/)
  assert.doesNotMatch(patchOutput(turns), /FAILING PATCH ACCEPTED/)
  // The bugs reviewer and the first submit reach the test runner. The reverted edit does not count at the second submit.
  assert.deepEqual(calls, [['test/sub.test.ts'], ['test/add.test.ts', 'test/sub.test.ts']])
  assert.match(result.report, /Step 1 patch: no commit; applied: none; skipped: bugs-001 \(test\/sub\.test\.ts fails at the base\); clean-001 \(inlining adds nothing\)$/m)
})

test('a patch agent that reverses a directory rename after a failed test can skip without another gate run', async (t) => {
  const { calls, checker } = testCalls()
  const revert: Script = (turn) =>
    turn.role === 'patch' && turn.output === null
      ? {
          cell: [
            `text(JSON.stringify(await tools.Bash({ command: 'mv src moved' })))`,
            `try { await tools.submit_patch_log({ applied: [{ id: 'bugs-001', change: 'moved src' }], skipped: [{ id: 'clean-001', reason: 'inlining adds nothing' }] }); text('FAILING PATCH ACCEPTED') } catch (error) { text('refused: ' + error) }`,
            `text(JSON.stringify(await tools.Bash({ command: 'mv moved src' })))`,
            `await tools.submit_patch_log({ applied: [], skipped: [{ id: 'bugs-001', reason: 'test/sub.test.ts fails at the base' }, { id: 'clean-001', reason: 'inlining adds nothing' }] })`,
          ].join('\n'),
        }
      : script(turn)
  const turns: Turn[] = []
  const result = await runLoop(fixtureRepo(), 'revert-directory', runsDir(t), { checker, dispatch: scriptedDispatch(revert, turns) })

  assert.match(patchOutput(turns), /refused: .*the targeted tests of your edits failed \(test\/add\.test\.ts, test\/sub\.test\.ts\)/)
  assert.doesNotMatch(patchOutput(turns), /FAILING PATCH ACCEPTED/)
  assert.deepEqual(calls, [['test/sub.test.ts'], ['test/add.test.ts', 'test/sub.test.ts']])
  assert.match(result.report, /Step 1 patch: no commit; applied: none; skipped: bugs-001 \(test\/sub\.test\.ts fails at the base\); clean-001 \(inlining adds nothing\)$/m)
})

const hasBranch = (repo: string, name: string) => {
  try {
    execFileSync('git', ['rev-parse', '--verify', `refs/heads/${name}`], { cwd: repo, stdio: 'pipe' })
    return true
  } catch {
    return false
  }
}

test('a shipped run deletes its fix branch as applied, without a read of the PR state', async (t) => {
  const repo = fixtureRepo()
  const input = { ...(await loopInput(repo, 'ship')), pr: 7, ship: { pr: 7, headRef: 'feature' } }
  const calls: string[] = []
  const stub = (real: Repo): Repo => ({
    ...real,
    ship: async ({ pr, headRef }) => {
      calls.push(`ship ${pr} ${headRef}`)
    },
    pullState: async () => {
      calls.push('pullState')
      return 'open'
    },
    deleteBranch: async () => {
      calls.push('deleteBranch')
      await real.deleteBranch()
    },
  })
  const result = await runLoop(repo, 'ship', runsDir(t), { dispatch: scriptedDispatch(script, []), input, repo: stub })

  assert.equal(result.pass, true, result.report)
  assert.deepEqual(calls, ['ship 7 feature', 'deleteBranch'])
  assert.equal(hasBranch(repo, 'factory/ship'), false)
  assert.ok(!existsSync(join(result.dir, 'tree')))
  assert.match(result.report, /^## Branches\n\n- deleted factory\/ship \(applied\)$/m)
  assert.equal(branchLine(result, repo), 'Deleted factory/ship: applied by --ship.')
})

test('a failed run whose PR closed deletes its fix branch as stranded', async (t) => {
  const repo = fixtureRepo()
  const input = { ...(await loopInput(repo, 'closed')), pr: 7 }
  const dispatch = scriptedDispatch(scriptFor({ rejectBug: true, tests: true }), [])
  const result = await runLoop(repo, 'closed', runsDir(t), { dispatch, input, repo: (real) => ({ ...real, pullState: async () => 'closed' }) })

  assert.equal(result.pass, false)
  assert.equal(hasBranch(repo, 'factory/closed'), false)
  assert.match(result.report, /^- deleted factory\/closed \(stranded\)$/m)
  assert.equal(branchLine(result, repo), 'Deleted factory/closed: the PR closed without a merge.')
})

test('a resumed run whose fix branch the prune deleted returns its result without a git call', async (t) => {
  const repo = fixtureRepo()
  const dir = runsDir(t)
  const input = { ...(await loopInput(repo, 'ended')), pr: 7 }
  const closed = (real: Repo): Repo => ({ ...real, pullState: async () => 'closed' })
  const first = await runLoop(repo, 'ended', dir, { dispatch: scriptedDispatch(scriptFor({ rejectBug: true, tests: true }), []), input, repo: closed })
  assert.equal(hasBranch(repo, 'factory/ended'), false)
  assert.ok(first.failedChecks.length > 0)

  const turns: Turn[] = []
  const second = await runLoop(repo, 'ended', dir, { dispatch: scriptedDispatch(script, turns), input, repo: closed })
  assert.deepEqual(second, first)
  assert.deepEqual(turns, [])

  // An older ended record has no failedChecks field.
  const ledger = fileLedger(join(first.dir, 'state.json'))
  const recorded = ledger.get<Record<string, unknown>>('ended')
  assert.ok(recorded)
  const { failedChecks: _failedChecks, ...old } = recorded
  ledger.put('ended', old)
  const third = await runLoop(repo, 'ended', dir, { dispatch: scriptedDispatch(script, turns), input, repo: closed })
  assert.deepEqual(third, { ...first, failedChecks: [] })
  assert.deepEqual(third.failedChecks, [])
  assert.deepEqual(turns, [])
})

test('a failed delete is a note in the report, and the run still passes', async (t) => {
  const repo = fixtureRepo()
  const input = { ...(await loopInput(repo, 'refused-delete')), pr: 7 }
  const stub = (real: Repo): Repo => ({
    ...real,
    pullState: async () => 'merged',
    deleteBranch: async () => {
      throw new Error('remote: permission denied')
    },
  })
  const result = await runLoop(repo, 'refused-delete', runsDir(t), { dispatch: scriptedDispatch(script, []), input, repo: stub })

  assert.equal(result.pass, true, result.report)
  assert.deepEqual(result.pruned?.failed, [{ name: 'factory/refused-delete', reason: 'remote: permission denied' }])
  assert.match(result.report, /^## Branches\n\n- not deleted factory\/refused-delete: remote: permission denied$/m)
  assert.equal(hasBranch(repo, 'factory/refused-delete'), true)
  assert.ok(!existsSync(join(result.dir, 'tree')))
})

/** USD per million tokens: each scripted model call (8 input and 4 output tokens) costs $0.012. */
const testPrices = {
  'claude-opus-5-5': { input: 1000, cached_input: 100, cache_write: 1000, output: 1000 },
  'gpt-6.2-sol': { input: 1000, cached_input: 100, cache_write: 1000, output: 1000 },
}

test('the budget is a guideline: at the budget and at each doubling, the run posts a notice, asks nothing, and finishes', async (t) => {
  const repo = fixtureRepo()
  const turns: Turn[] = []
  const { channel, posted, notices } = memoryChannel()
  const result = await runLoop(repo, 'budget', runsDir(t), { budget: 0.025, channel, dispatch: scriptedDispatch(script, turns), prices: testPrices })
  assert.equal(posted.filter((entry) => entry.batch.startsWith('budget.')).length, 0)
  assert.ok(notices.length >= 1, JSON.stringify(notices))
  // The step 1 reviewers run at the same time, so the first notice can be at two times the budget or more.
  assert.match(notices[0] ?? '', /of its budget of \$0\.0250\. The budget is a guideline, so the run continues to its end\. The next notice comes at \$0\.(0500|1000|2000)\./)
  const spends = notices.map((text) => Number(/^The run spent about \$([\d.]+)/.exec(text)?.[1]))
  assert.deepEqual(spends, [...spends].sort((a, b) => a - b))
  // Far over the budget, the patch agents still run, and the run gives its verdict.
  assert.ok(turns.some((turn) => turn.role === 'patch'))
  assert.ok(result.usage.usd >= 0.05)
  assert.match(result.report, /^# Code review loop: PASS/)
  assert.match(result.report, /^Budget: \$0\.0250\. Spent: \$0\.\d{4}\.$/m)
  assert.equal(readFileSync(join(result.dir, 'report.md'), 'utf8'), result.report)
})

test('a budget with a configured model without its own price and without the default price stops the run before any work', async (t) => {
  const repo = fixtureRepo()
  const turns: Turn[] = []
  await assert.rejects(
    runLoop(repo, 'unpriced', runsDir(t), { budget: 5, dispatch: scriptedDispatch(script, turns), prices: { 'gpt-6.2-sol': testPrices['gpt-6.2-sol'] } }),
    (error: unknown) => error instanceof StopError && /no price for: claude-opus-5-5$/.test(error.message),
  )
  assert.equal(turns.length, 0)
})

test('a docs and tests only change takes the light loop: host findings, one reviewer that fixes, checks', async (t) => {
  const repo = fixtureRepo({ light: true })
  const turns: Turn[] = []
  const result = await runLoop(repo, 'light', runsDir(t), { dispatch: scriptedDispatch(script, turns) })

  assert.equal(result.pass, true, result.report)
  assert.deepEqual([...new Set(turns.map((turn) => `${turn.role}:${turn.provider}`))], ['light:claude'])
  const show = (path: string) => execFileSync('git', ['show', `${result.branch}:${path}`], { cwd: repo }).toString()
  assert.deepEqual([show('docs/v2.md'), show('test/Vault.t.sol')], [lightFixed.docs, lightFixed.test])
  const lightOutput = turns.filter((turn) => turn.output).map((turn) => turn.output).join('\n')
  assert.match(lightOutput, /code refused: .*EACCES/)
  assert.match(lightOutput, /checks: syntax=skipped smoke=pass/)

  const gateLog = readFileSync(join(result.dir, 'gate-log.txt'), 'utf8')
  assert.match(gateLog, /^TRIAGE path=light reason=docs-or-tests-only profiles=solidity,solidity-support,docs\n/)
  assert.match(gateLog, /# Light \| model_family=claude \| light=claude-opus-5-5/)
  assert.match(gateLog, /FINDING host-001 \| track=rules \| severity=low \| ACTION=keep/)
  assert.match(gateLog, /FINDING host-002 \| track=rules \| severity=low \| ACTION=keep/)
  assert.match(result.report, /^# Code review loop \(light\): PASS/)
  assert.match(result.report, /Light review: commit [0-9a-f]{12}; applied: host-001 \(wrote for example\); host-002 .*; other fixes: docs\/v2.md:1/)
  assert.doesNotMatch(result.report, /## Intent/)
})

test('triage sees deleted files and the old path of a rename, so a docs change that removes code takes the full loop', async () => {
  const repo = fixtureRepo({ light: true })
  const run = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' })
  run('rm', '-q', 'test/add.test.ts')
  run('mv', 'src/math.ts', 'docs/math.md')
  run('-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'remove code')

  assert.deepEqual((await changedFiles(repo, 'main', 'HEAD')).sort(), ['docs/math.md', 'docs/v2.md', 'test/Vault.t.sol'])
  const touched = (await touchedFiles(repo, 'main', 'HEAD')).sort()
  assert.deepEqual(touched, ['docs/math.md', 'docs/v2.md', 'src/math.ts', 'test/Vault.t.sol', 'test/add.test.ts'])
  const result = await triage(touched, async (path) => existsSync(join(repo, path)), false)
  assert.deepEqual([result.path, result.reason, result.files], ['full', 'not-docs-or-tests', ['src/math.ts', 'test/add.test.ts']])
})

test('a resumed run does not repeat finished steps', async (t) => {
  const repo = fixtureRepo()
  const dir = runsDir(t)
  const down: Channel = { ...memoryChannel().channel, answers: async () => { throw new Error('the channel is down') } }
  const first: Turn[] = []
  await assert.rejects(runLoop(repo, 'resume', dir, { channel: down, dispatch: scriptedDispatch(script, first) }), /the channel is down/)
  assert.ok(first.some((turn) => turn.role === 'bugs'))

  const second: Turn[] = []
  const result = await runLoop(repo, 'resume', dir, { dispatch: scriptedDispatch(script, second) })
  assert.equal(result.pass, true)
  for (const role of ['rules', 'bugs', 'cleanup']) assert.ok(!second.some((turn) => turn.role === role), `${role} ran again`)
  assert.ok(second.some((turn) => turn.role === 'patch'))
})

test('a planned stop on a strict path waits for the parallel questions agent', async (t) => {
  const repo = fixtureRepo({ strict: true })
  const input = await loopInput(repo, 'stop')
  const run = await nodeRun({ config: input.config, runId: 'stop', runsDir: runsDir(t), source: gitSource(repo) })
  const reviewed = () => ['rules', 'bugs', 'minimize', 'anti-slop'].every((id) => run.ledger.get(`step:step1.${id}`) !== undefined)
  // Each turn of step 1 fits in the budget until the step 1 reviewers finished. Then the budget is spent, so the step 1
  // host check stops the run.
  const ledger = callBudget(run.ledger, { budgetMs: 600_000, startedAt: 0, now: () => (reviewed() ? 700_000 : 0) })
  const scripted = scriptedDispatch(scriptFor({ tests: false }), [])
  // The questions agent answers only after the reviewers finished.
  const dispatch: Contracts.RuntimeOptions['dispatch'] = async (request, signal, timing) => {
    // A stream body can be read one time, so the scripted model gets the bytes.
    const body = await requestBytes(request.body)
    if (/Agent role: questions/.test(new TextDecoder().decode(body))) while (!reviewed()) await new Promise((resolve) => setTimeout(resolve, 10))
    return scripted({ ...request, body }, signal, timing)
  }
  await assert.rejects(
    codeReviewLoop(input, { ...run, ledger, channel: memoryChannel().channel, credentials, dispatch, log: () => {}, module }),
    (error: unknown) => error instanceof PlannedStop && run.ledger.get('step:step1.questions') !== undefined,
  )
  assert.equal(run.ledger.get('step:step1.host'), undefined)
})

test('a signing check that stops ends the run before the freeze and before any model call', async (t) => {
  const repo = fixtureRepo()
  const dir = runsDir(t)
  const turns: Turn[] = []
  const signing = (node: Signing): Signing => ({ ...node, check: async () => { throw new StopError('Cannot read the signature rules of branch feature') } })
  await assert.rejects(runLoop(repo, 'signing-stop', dir, { dispatch: scriptedDispatch(script, turns), signing }), /Cannot read the signature rules of branch feature/)
  assert.equal(turns.length, 0)
  assert.equal(existsSync(join(dir, 'signing-stop', 'tree')), false)
  assert.equal(fileLedger(join(dir, 'signing-stop', 'state.json')).get('step:freeze'), undefined)
})

test('a resumed run uses the recorded signing answer and does not check again', async (t) => {
  const repo = fixtureRepo()
  const dir = runsDir(t)
  const checks: string[][] = []
  const signing = (node: Signing): Signing => ({ ...node, check: async (branches) => (checks.push(branches), node.check(branches)) })
  const { channel, replies } = memoryChannel({ ask: null })
  const input = { ...(await loopInput(repo, 'signing-resume')), headRef: 'feature' }
  await assert.rejects(runLoop(repo, 'signing-resume', dir, { channel, dispatch: scriptedDispatch(script, []), input, signing }), PausedError)
  assert.deepEqual(checks, [['feature']])

  replies.ask = '/answer recommended'
  const result = await runLoop(repo, 'signing-resume', dir, { channel, dispatch: scriptedDispatch(script, []), input, signing })
  assert.equal(result.pass, true, result.report)
  assert.deepEqual(checks, [['feature']])
  assert.match(result.report, /^- Commits: unsigned \(no GitHub origin\)$/m)
})

test('a paused run without a recorded light model resumes with the default model', async (t) => {
  const repo = fixtureRepo()
  const dir = runsDir(t)
  const { channel, replies } = memoryChannel({ ask: null })
  await assert.rejects(runLoop(repo, 'old-models', dir, { channel, dispatch: scriptedDispatch(script, []) }), PausedError)
  const ledger = fileLedger(join(dir, 'old-models', 'state.json'))
  const recorded = ledger.get<LoopInput>('input')
  assert.ok(recorded)
  const { light: _light, ...oldModels } = recorded.models
  ledger.put('input', { ...recorded, models: oldModels })
  ledger.put('git', gitSource(repo))

  replies.ask = '/answer recommended'
  const { input, source } = resumeInput(dir, 'old-models')
  assert.deepEqual(input.models.light, defaultModels.light)
  assert.deepEqual(source, gitSource(repo))
  const result = await runLoop(repo, 'old-models', dir, { channel, dispatch: scriptedDispatch(script, []), input })
  assert.equal(result.pass, true, result.report)
  assert.deepEqual(fileLedger(join(dir, 'old-models', 'state.json')).get<LoopInput>('input')?.models.light, defaultModels.light)
})

test('host git returns raw Unicode paths in diffs and file lists', async () => {
  const repo = fixtureRepo({ light: true })
  mkdirSync(join(repo, 'café'))
  writeFileSync(join(repo, 'café/.env'), 'SECRET=value\n')
  writeFileSync(join(repo, 'docs/café.log'), 'log\n')
  writeFileSync(join(repo, 'docs/café.md'), 'e.g. a cafe\n')
  execFileSync('git', ['add', '-A'], { cwd: repo })
  execFileSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'Unicode paths'], { cwd: repo })
  const changed = await changedFiles(repo, 'main', 'HEAD')
  const touched = await touchedFiles(repo, 'main', 'HEAD')
  for (const path of ['café/.env', 'docs/café.log', 'docs/café.md']) {
    assert.ok(changed.includes(path), JSON.stringify(changed))
    assert.ok(touched.includes(path), JSON.stringify(touched))
  }
  const findings = staticFindings(await diff(repo, 'main', 'HEAD'), changed, profiles)
  assert.ok(findings.some((finding) => finding.location === 'café/.env:1' && finding.severity === 'high'))
  assert.ok(findings.some((finding) => finding.location === 'docs/café.log:1'))
  assert.ok(findings.some((finding) => finding.location === 'docs/café.md:1' && finding.trigger.includes('docs-latin')))
})

test('a run that crashed right after a patch commit keeps that commit when it resumes', async (t) => {
  const repo = fixtureRepo()
  const dir = runsDir(t)
  await runLoop(repo, 'crash', dir, { dispatch: scriptedDispatch(script, []) })

  // Forget every step from the step 1 patch on, as if the host died after the commit and before the record.
  const path = join(dir, 'crash', 'state.json')
  const state = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  const keys = Object.keys(state)
  for (const key of keys.slice(keys.indexOf('step:step1.gate') + 1)) if (key.startsWith('step:') || key === 'result') delete state[key]
  writeFileSync(path, JSON.stringify(state))
  // The ledger applies its log over the file at open, so the edited file is the state only without the log.
  rmSync(join(dir, 'crash', 'state.log.jsonl'))

  // The patch log was accepted before the crash, so the resumed step runs no agent and no gate.
  const { calls, checker } = testCalls()
  const turns: Turn[] = []
  const result = await runLoop(repo, 'crash', dir, { checker, dispatch: scriptedDispatch(script, turns) })
  assert.equal(result.pass, true)
  assert.deepEqual(calls, [])
  assert.ok(!turns.some((turn) => turn.role === 'patch'))
  assert.match(result.report, /Step 1 patch: commit [0-9a-f]{12}/)
  assert.equal(execFileSync('git', ['show', `${result.branch}:src/math.ts`], { cwd: repo }).toString(), fixed)
})

test('the loop stops before any work when step 2 does not swap families', async (t) => {
  const repo = fixtureRepo()
  const input = await loopInput(repo, 'same-family')
  input.models = { ...defaultModels, step2: { ...defaultModels.step2, 'late-rules': { provider: 'codex', model: 'gpt-6.2-sol' } } }
  const turns: Turn[] = []
  await assert.rejects(runLoop(repo, 'same-family', runsDir(t), { dispatch: scriptedDispatch(script, turns), input }), /step 2 late-rules and step 1 rules both use codex/)
  assert.equal(turns.length, 0)
})

test('the user answers the open questions before the gate, and decides the findings that need a decision', async (t) => {
  const repo = fixtureRepo()
  const turns: Turn[] = []
  const { channel, posted } = memoryChannel({ ask: '/answer\nQ1: b', 'step1.gate': '/answer\nQ1: fix it, and keep add() as it is' })
  const result = await runLoop(repo, 'decide', runsDir(t), { channel, dispatch: scriptedDispatch(scriptFor({ holdBug: true, tests: true }), turns) })

  assert.equal(result.pass, true, result.report)
  assert.deepEqual(posted.map((entry) => entry.batch), ['ask', 'step1.gate'])
  assert.match(posted[1]!.questions[0]!.question, /^bugs-001 at src\/math.ts:6: Subtract b in sub. Fix it\?$/)
  assert.match(posted[1]!.questions[0]!.why, /^Should sub throw on a negative result\?/)
  const patchOutput = turns.filter((turn) => turn.role === 'patch' && turn.output).map((turn) => turn.output).join('\n')
  // The tool output reaches the script JSON-encoded twice, so newlines and quotes arrive escaped.
  assert.match(patchOutput, /May sub return a negative number\?(\\)+n  Answer: No, throw an error/)
  assert.match(patchOutput, /ACTION=keep reason=user_decision note=(\\)+"fix it, and keep add\(\) as it is/)
  assert.match(result.report, /## Your decisions\n\n- May sub return a negative number\? \*\*No, throw an error\*\*/)
})

test('with the standing answers of the repository, the open questions and the held findings take the recommendation, and nothing is posted', async (t) => {
  const repo = fixtureRepo()
  const turns: Turn[] = []
  const { channel, posted } = memoryChannel({ ask: null, 'step1.gate': null })
  const base = await loopInput(repo, 'standing')
  const input = { ...base, config: { ...base.config, questions: 'recommended' as const } }
  const result = await runLoop(repo, 'standing', runsDir(t), { channel, input, dispatch: scriptedDispatch(scriptFor({ holdBug: true, tests: true }), turns) })

  assert.equal(result.pass, true, result.report)
  assert.deepEqual(posted, [])
  assert.match(result.report, /## Your decisions\n\n- May sub return a negative number\? \*\*.+\*\* \(recommended\)/)
  assert.match(result.report, /bugs-001 at src\/math\.ts:6: Subtract b in sub\. Fix it\? \*\*.+\*\* \(recommended\)/)
})

test('a run without answers pauses, and resumes without asking again or repeating the reviewers', async (t) => {
  const repo = fixtureRepo()
  const dir = runsDir(t)
  const { channel, posted, replies } = memoryChannel({ ask: null })
  const first: Turn[] = []
  await assert.rejects(
    runLoop(repo, 'pause', dir, { channel, dispatch: scriptedDispatch(script, first) }),
    (error: unknown) => error instanceof PausedError && /memory:ask/.test(error.message),
  )
  assert.ok(!first.some((turn) => turn.role === 'patch'))

  replies.ask = '/answer recommended'
  const second: Turn[] = []
  const result = await runLoop(repo, 'pause', dir, { channel, dispatch: scriptedDispatch(script, second) })
  assert.equal(result.pass, true)
  assert.equal(posted.length, 1)
  for (const role of ['questions', 'rules', 'bugs', 'cleanup']) assert.ok(!second.some((turn) => turn.role === role), `${role} ran again`)
})

test('the loop stops before any work when a model is outside the allowed list', async (t) => {
  const repo = fixtureRepo()
  const input = await loopInput(repo, 'not-allowed')
  input.models = { ...defaultModels, step1: { ...defaultModels.step1, cleanup: { provider: 'claude', model: 'claude-sonnet-5-5' } } }
  const turns: Turn[] = []
  await assert.rejects(runLoop(repo, 'not-allowed', runsDir(t), { dispatch: scriptedDispatch(script, turns), input }), /outside the allowed list .*claude-sonnet-5-5/)
  assert.equal(turns.length, 0)
})

test('ALLOWED_MODELS replaces the allowed list', async (t) => {
  assert.deepEqual(allowedModelsFrom(undefined), defaultAllowedModels)
  assert.deepEqual(allowedModelsFrom(' , '), defaultAllowedModels)
  const repo = fixtureRepo()
  const input = await loopInput(repo, 'allowed-setting')
  input.models = { ...defaultModels, step1: { ...defaultModels.step1, cleanup: { provider: 'claude', model: 'claude-sonnet-5-5' } } }
  input.allowedModels = allowedModelsFrom('claude-sonnet-5-5, claude-opus-5-5')
  const turns: Turn[] = []
  await assert.rejects(
    runLoop(repo, 'allowed-setting', runsDir(t), { dispatch: scriptedDispatch(script, turns), input }),
    /outside the allowed list \(claude-sonnet-5-5, claude-opus-5-5\): gpt-6\.2-sol$/,
  )
  assert.equal(turns.length, 0)
})

test('the run does not accept the rejection of a critical finding: no question to the user, and the criterion fails', async (t) => {
  const { channel, posted } = memoryChannel()
  const result = await runLoop(fixtureRepo(), 'refused', runsDir(t), { channel, dispatch: scriptedDispatch(scriptFor({ rejectBug: true, tests: true }), []) })
  const criterion = result.criteria.find((entry) => entry.name === 'No critical or high finding left unapplied without your OK')!
  assert.deepEqual(posted.map((entry) => entry.batch), ['ask'])
  assert.deepEqual([criterion.ok, criterion.detail, result.pass], [false, 'the rejection of bugs-001 is not accepted', false])
  assert.match(result.report, /## Decisions the run made\n\n- The patch agent did not apply bugs-001 \(critical\) at src\/math\.ts:6: Subtract b in sub\. Accept that\? \*\*Do not accept\*\*/)
  assert.doesNotMatch(result.report.split('## Decisions the run made')[0]!, /did not apply bugs-001/)
})

test('a resumed ledger from before D11, where the user accepted the rejection of a critical finding, keeps that OK', async (t) => {
  const repo = fixtureRepo()
  const dir = runsDir(t)
  const dispatch = () => scriptedDispatch(scriptFor({ rejectBug: true, tests: true }), [])
  await runLoop(repo, 'accepted', dir, { dispatch: dispatch() })

  // Rewrite the ledger as a run from before D11: the questions have no level, and the user accepted the rejection.
  type Entry = { id: string; question: string }
  const path = join(dir, 'accepted', 'state.json')
  const state = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  const key = Object.keys(state).find((name) => /^answers:.*\.rejections$/.test(name))
  assert.ok(key)
  const accepted = (state[key] as Entry[]).map(({ id, question }) => ({ id, question, answer: 'Accept the rejection', recommended: false }))
  const questionsKey = key.replace(/^answers:/, 'questions:')
  state[key] = accepted
  state[questionsKey] = (state[questionsKey] as Record<string, unknown>[]).map(({ level: _level, rule: _rule, ...question }) => question)
  state['decisions'] = [...(state['decisions'] as Entry[]).filter((entry) => !accepted.some((answer) => answer.question === entry.question)), ...accepted]
  writeFileSync(path, JSON.stringify(state, null, 2))
  rmSync(join(dir, 'accepted', 'state.log.jsonl'))

  const { channel, posted } = memoryChannel()
  const result = await runLoop(repo, 'accepted', dir, { channel, dispatch: dispatch() })
  const criterion = result.criteria.find((entry) => entry.name === 'No critical or high finding left unapplied without your OK')!
  assert.deepEqual(posted, [])
  assert.deepEqual([criterion.ok, criterion.detail], [true, 'you accepted the rejection of bugs-001'])
  assert.match(result.report.split('## Decisions the run made')[0]!, /- The patch agent did not apply bugs-001 .*\*\*Accept the rejection\*\*\n/)
})

test('a run with only run questions asks nothing and lists them as decisions that the run made', async (t) => {
  const { channel, posted } = memoryChannel()
  const result = await runLoop(fixtureRepo(), 'run-only', runsDir(t), { channel, dispatch: scriptedDispatch(scriptFor({ runQuestion: true, tests: true }), []) })
  assert.equal(result.pass, true, result.report)
  assert.deepEqual(posted, [])
  assert.match(result.report, /## Your decisions\n\n- none asked\n\n## Decisions the run made\n\n- May sub return a negative number\? \*\*Yes, return -2\*\* \(recommended\)/)
})

/** Lines `export const <name><i> = <i>` for i from 0, with some values replaced. */
const constants = (name: string, count: number, replace: Record<number, number> = {}) =>
  Array.from({ length: count }, (_, i) => `export const ${name}${i} = ${replace[i] ?? i}\n`).join('')

/**
 * A repository whose feature branch adds about 800 lines in two directories, so that two bugs reviewers split it. Each
 * directory has a test that imports its file.
 */
function largeRepo(t: TempOwner): string {
  const repo = tempDir(t, 'factory-large-')
  const run = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' })
  const write = (path: string, content: string) => {
    mkdirSync(join(repo, path, '..'), { recursive: true })
    writeFileSync(join(repo, path), content)
  }
  run('init', '-q', '-b', 'main')
  run('config', 'user.email', 'test@example.com')
  run('config', 'user.name', 'Test')
  withoutKey(repo)
  write(
    '.agent-factory.json',
    JSON.stringify({
      stack: 'TypeScript',
      checks: { smoke: 'node -e "process.exit(0)"' },
      tests: { pattern: '\\.test\\.ts$', command: 'env -u NODE_TEST_CONTEXT node --test {tests}' },
    }),
  )
  write('src/alpha/a.ts', constants('a', 1))
  write('src/beta/b.ts', constants('b', 1))
  const imports = (name: string, dir: string) =>
    `import assert from 'node:assert/strict'\nimport { test } from 'node:test'\nimport { ${name}0 } from '../src/${dir}/${name}.ts'\n\ntest('${name}0', () => assert.equal(${name}0, 0))\n`
  write('test/alpha.test.ts', imports('a', 'alpha'))
  write('test/beta.test.ts', imports('b', 'beta'))
  write('src/util.ts', 'export const util = 1\n')
  run('add', '-A')
  run('-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'base')
  run('checkout', '-q', '-b', 'feature')
  write('src/alpha/a.ts', constants('a', 400))
  write('src/beta/b.ts', constants('b', 400))
  write('src/util.ts', 'export const util = 2\n')
  run('add', '-A')
  run('-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'add constants')
  return repo
}

const largeFixed = {
  alpha: constants('a', 400, { 2: 22 }),
  alphaFinal: constants('a', 400, { 2: 22, 3: 33 }),
  beta: constants('b', 400, { 2: 22, 4: 44 }),
  util: 'export const util = 3\n',
}

/**
 * The agents of the large change. Each bugs reviewer reports a bug in its own directory. The patch agent of the
 * beta findings needs a file of the alpha agent, so it defers that finding to the agent that runs after them.
 */
const largeScript: Script = ({ role, output, request }) => {
  if (output !== null) return { text: 'done' }
  const findings = (list: unknown[]) => `await tools.submit_findings({ findings: ${JSON.stringify(list)} })`
  const at = (location: string, evidence: string, severity: string) => ({ location, evidence, severity, title: 'Fix the value', trigger: 'import', impact: 'wrong value', recommendation: 'fix it' })
  const write = (path: string, content: string) => `await tools.Write({ file_path: '/repo/${path}', content: ${JSON.stringify(content)} })`
  const log = (applied: string[], deferred: { id: string; reason: string }[] = []) =>
    `await tools.submit_patch_log({ applied: ${JSON.stringify(applied.map((id) => ({ id, change: 'fixed' })))}, skipped: [], deferred: ${JSON.stringify(deferred)} })`
  switch (role) {
    case 'bugs':
      if (request.includes('src/alpha/a.ts')) return { cell: findings([at('src/alpha/a.ts:3', 'export const a2 = 2', 'high')]) }
      return { cell: findings([at('src/beta/b.ts:3', 'export const b2 = 2', 'medium')]) }
    case 'cleanup':
      return { cell: findings([at('src/beta/b.ts:5', 'export const b4 = 4', 'info'), at('src/util.ts:1', 'export const util = 2', 'info')]) }
    case 'questions':
      return { cell: 'await tools.submit_questions({ questions: [] })' }
    case 'intent':
      return { cell: `await tools.submit_verdict({ satisfied: true, gaps: [], summary: 'the constants are correct' })` }
    case 'patch':
      if (request.includes('Apply the deferred findings'))
        return { cell: [write('src/alpha/a.ts', largeFixed.alphaFinal), `await tools.submit_patch_log({ applied: [{ id: 'bugs-002', change: 'fixed a3' }], skipped: [] })`].join('\n') }
      if (request.includes('bugs-001')) return { cell: [write('src/alpha/a.ts', largeFixed.alpha), log(['bugs-001'])].join('\n') }
      if (request.includes('bugs-002'))
        return {
          cell: [
            write('src/beta/b.ts', largeFixed.beta),
            `try { ${write('src/alpha/a.ts', 'x')}; text('OTHER AGENT FILE WRITTEN') } catch (error) { text('refused: ' + error) }`,
            log(['clean-001'], [{ id: 'bugs-002', reason: 'b2 also needs a3 in src/alpha/a.ts' }]),
          ].join('\n'),
        }
      return { cell: [write('src/util.ts', largeFixed.util), log(['clean-002'])].join('\n') }
    default:
      return { cell: findings([]) }
  }
}

test('a mechanical replacement across large files gets one whole-diff reviewer and final checks', async (t) => {
  const repo = largeRepo(t)
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo }).toString().trim()
  const from = git('rev-parse', 'HEAD')
  for (const path of ['src/alpha/a.ts', 'src/beta/b.ts']) {
    const file = join(repo, path)
    writeFileSync(file, readFileSync(file, 'utf8').replaceAll(' = ', '  = '))
  }
  git('-c', 'commit.gpgsign=false', 'commit', '-qam', 'align assignments')
  const turns: Turn[] = []
  const dispatch = scriptedDispatch((turn) => {
    if (turn.output === null && turn.role === 'questions') return { cell: "await tools.submit_questions({ questions: [], changeType: 'mechanical' })" }
    if (turn.output === null && turn.role === 'bugs') return { cell: 'await tools.submit_findings({ findings: [] })' }
    return largeScript(turn)
  }, turns)
  const result = await runLoop(repo, 'mechanical', runsDir(t), { from, dispatch })
  assert.equal(result.pass, true, result.report)
  const first = turns.filter((turn) => turn.output === null)
  assert.deepEqual(first.map((turn) => turn.role), ['questions', 'bugs', 'intent'])
  assert.doesNotMatch(first[1]!.request, /Your files, /)
  assert.match(result.report, /TRIAGE path=full reason=mechanical loop=mechanical/)
  assert.match(result.report, /Checks green: smoke=pass/)
})

test('a small change to a public contract takes the architectural route before any reviewer starts', async (t) => {
  const turns: Turn[] = []
  const dispatch = scriptedDispatch((turn) => {
    if (turn.output === null && turn.role === 'questions') return { cell: "await tools.submit_questions({ questions: [], changeType: 'architectural' })" }
    return script(turn)
  }, turns)
  const result = await runLoop(fixtureRepo(), 'architecture', runsDir(t), { dispatch })
  assert.equal(result.pass, true, result.report)
  assert.equal(turns[0]!.role, 'questions')
  assert.ok(turns.some((turn) => turn.role === 'bugs' && turn.request.includes('Trace changed contracts across components')))
  assert.match(result.report, /TRIAGE path=full reason=architectural loop=strict/)
  for (const role of ['rules', 'bugs', 'minimize', 'anti-slop', 'late-rules', 'intent']) assert.ok(turns.some((turn) => turn.role === role), role)
})

test('a large change splits the bugs review across reviewers, and patch agents work on separate files at the same time', async (t) => {
  const repo = largeRepo(t)
  const turns: Turn[] = []
  const { calls, checker } = testCalls()
  const result = await runLoop(repo, 'large', runsDir(t), { checker, dispatch: scriptedDispatch(largeScript, turns) })
  assert.equal(result.pass, true, result.report)

  // Two bugs reviewers, each with its share of the diff, and their findings in one list.
  const first = (role: string) => turns.filter((turn) => turn.role === role && turn.output === null)
  const bugs = first('bugs')
  assert.equal(bugs.length, 2)
  assert.ok(bugs.some((turn) => /Your files, 2 of the 3 files of the change: src\/alpha\/a\.ts, src\/util\.ts\./.test(turn.request)))
  assert.ok(bugs.some((turn) => /Your files, 1 of the 3 files of the change: src\/beta\/b\.ts\./.test(turn.request)))
  assert.match(result.report, /Step 1 findings: host=0, rules=0, bugs=2, cleanup=2$/m)
  const gateLog = readFileSync(join(result.dir, 'gate-log.txt'), 'utf8')
  assert.match(gateLog, /FINDING bugs-001 \| track=bugs \| severity=high/)
  assert.match(gateLog, /FINDING bugs-002 \| track=bugs \| severity=medium/)

  // Three patch agents at the same time: alpha, beta with its info finding, and the other info finding. Then one for the deferred finding.
  assert.equal(first('patch').length, 4)
  assert.match(turns.filter((turn) => turn.role === 'patch' && turn.output).map((turn) => turn.output).join('\n'), /refused: .*EACCES/)
  assert.match(result.report, /Step 1 patch: commit [0-9a-f]{12} \(3 patch agents at the same time, then one for bugs-002\); applied: bugs-001 \(fixed\); clean-001 \(fixed\); clean-002 \(fixed\); bugs-002 \(fixed a3\)/)
  const show = (path: string) => execFileSync('git', ['show', `${result.branch}:${path}`], { cwd: repo }).toString()
  assert.deepEqual([show('src/alpha/a.ts'), show('src/beta/b.ts'), show('src/util.ts')], [largeFixed.alphaFinal, largeFixed.beta, largeFixed.util])
  // Each patch agent gates only the tests of its own files: alpha, beta, nothing for util, and alpha for the deferred finding.
  assert.deepEqual(calls.map((tests) => tests.join(' ')).sort(), ['test/alpha.test.ts', 'test/alpha.test.ts', 'test/beta.test.ts'])
  assert.deepEqual(fileLedger(join(result.dir, 'state.json')).get('groups:step1.patch'), [
    { ids: ['bugs-001'], files: ['src/alpha/a.ts'] },
    { ids: ['bugs-002', 'clean-001'], files: ['src/beta/b.ts'] },
    { ids: ['clean-002'], files: ['src/util.ts'] },
  ])
})
