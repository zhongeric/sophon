import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { JobResult } from '../src/core/overlay.ts'
import { swarm } from '../src/core/workflows/swarm.ts'
import { runSub } from './support/swarm-sub.ts'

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
