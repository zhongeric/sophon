import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { JobResult } from '../src/core/overlay.ts'
import { swarm } from '../src/core/workflows/swarm.ts'
import { defaultConfig, hasSub, runSub, sub } from './support/swarm-sub.ts'

test('the engine asks the pool to run a failed key again only for a done report, not for base checks or run_oracle', async () => {
  const calls: { sub: boolean; retry: boolean }[] = []
  const run = await runSub({
    wrap: (pool) => ({
      run(layers, commands, options) {
        calls.push({ sub: hasSub(layers), retry: options?.retry === true })
        return pool.run(layers, commands, options)
      },
      transform: (layers, command, files, options) => pool.transform(layers, command, files, options),
    }),
  })
  assert.equal(run.show('src/sub.ts'), sub)
  const base = calls.filter((each) => !each.sub)
  const changed = calls.filter((each) => each.sub)
  assert.ok(base.length > 0)
  assert.ok(base.every((each) => !each.retry), JSON.stringify(calls))
  // run_oracle first, then the done report of r.1, then the done report of the root.
  assert.ok(changed.length >= 3, JSON.stringify(calls))
  assert.equal(changed[0]!.retry, false)
  assert.ok(changed.slice(1).every((each) => each.retry), JSON.stringify(calls))
})

test('a flaky check fails at run_oracle, passes when the done report runs it again, and the report names it', async () => {
  const marker = join(mkdtempSync(join(tmpdir(), 'factory-flaky-')), 'failed')
  const flaky = `if test -e src/sub.ts && test ! -e ${marker}; then touch ${marker}; exit 1; fi`
  const config = { ...defaultConfig, checks: { flaky } }
  const run = await runSub({ config, unitCommands: ['check:flaky', 'tests'] })
  assert.equal(run.show('src/sub.ts'), sub)
  const escaped = flaky.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  assert.match(run.result.report, new RegExp(`^\\| Flaky commands \\| \`${escaped}\` \\|$`, 'm'))
  assert.match(run.result.report, /^\| Jobs that the pool answers from its results \| [1-9]\d* of [1-9]\d* \|$/m)
})

test('the report gives the jobs that the pool answered from its results, of all jobs, and names each flaky command, also after a resume', async () => {
  const flakyLine = `env -u NODE_TEST_CONTEXT node --test 'test/sub.test.ts'`
  const seen = new Set<string>()
  let jobs = 0
  let kept = 0
  const mark = (results: JobResult[]) =>
    results.map((result) => {
      const marked: JobResult = { ...result, kept: seen.has(result.command), flaky: result.command === flakyLine && result.status === 'pass' }
      seen.add(result.command)
      jobs++
      if (marked.kept) kept++
      return marked
    })
  const run = await runSub({
    wrap: (pool) => ({
      run: async (layers, commands, options) => mark(await pool.run(layers, commands, options)),
      transform: async (layers, command, files, options) => {
        const done = await pool.transform(layers, command, files, options)
        return { ...done, result: mark([done.result])[0]! }
      },
    }),
  })
  assert.ok(kept > 0 && kept < jobs, `${kept} of ${jobs}`)
  assert.match(run.result.report, new RegExp(`^\\| Jobs that the pool answers from its results \\| ${kept} of ${jobs} \\|$`, 'm'))
  assert.match(run.result.report, /^\| Flaky commands \| `env -u NODE_TEST_CONTEXT node --test 'test\/sub\.test\.ts'` \|$/m)
  assert.doesNotMatch(run.result.report, /Not measured: the pool keeps no results/)
  const again = await swarm(run.input, run.deps)
  assert.equal(again.status, 'ready')
  assert.match(again.report, new RegExp(`^\\| Jobs that the pool answers from its results \\| ${kept} of ${jobs} \\|$`, 'm'))
})

test('a run with no flaky command says none', async () => {
  const run = await runSub()
  assert.match(run.result.report, /^\| Flaky commands \| none \|$/m)
  assert.match(run.result.report, /^\| Jobs that the pool answers from its results \| [1-9]\d* of [1-9]\d* \|$/m)
})
