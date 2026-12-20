import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { memoryChannel } from './support/fixture.ts'
import { notebook, researchConfig, researchInput, researchScript, runResearch, sweepConfig } from './support/research.ts'
import { scriptedDispatch } from './support/scripted-model.ts'
import { tempDir } from './support/temp.ts'

const channel = () => memoryChannel({ pick: '/answer\nQ1: a' }).channel

test('a missing detector file blocks a clean retry before the new session', async t => {
  const research = { ...researchConfig, calibration_retry: 'clean', calibration_keep: ['missing.py'] }
  const { repo, base } = notebook({ config: { checks: { smoke: 'true' }, research } })
  const { result, deps } = await runResearch(repo, tempDir(t, 'missing-file-'), researchInput(base, 'missing'), {
    channel: channel(), dispatch: scriptedDispatch(researchScript(), []),
  })
  assert.equal(result.status, 'blocked', result.report)
  assert.match(result.report, /missing\.py/)
  assert.equal(deps.ledger.get('session:build.hyp-001.retry'), undefined)
})

test('a review change after the sweep cannot publish a stale candidate table as ready', async t => {
  const research = sweepConfig({ targets: 1 })
  const { repo, base } = notebook({ config: { checks: { smoke: 'true' }, research } })
  const { result, pulls } = await runResearch(repo, tempDir(t, 'review-edit-'), researchInput(base, 'edit'), {
    channel: channel(), dispatch: scriptedDispatch(researchScript(), []),
    async review({ runId, head }) {
      const dir = join(tempDir(t, 'review-'), 'tree')
      const branch = 'factory/' + runId
      execFileSync('git', ['worktree', 'add', '-q', '-b', branch, dir, head], { cwd: repo })
      writeFileSync(join(dir, 'analysis/hyp-001/new.py'), 'print(42)')
      const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
      git('add', '-A')
      git('commit', '-q', '-m', 'review change')
      const usage = { tokens: { input: 0, cached: 0, cache_write: 0, output: 0 }, usd: 0, unpriced: [] }
      return { pass: true, criteria: [], branch, final: git('rev-parse', 'HEAD'), report: 'Review', usage, stopped: false, failedChecks: [] }
    },
  })
  assert.equal(result.status, 'failed', result.report)
  assert.match(result.report, /table is stale/)
  assert.deepEqual(pulls.ready, [])
})
