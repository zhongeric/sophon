import assert from 'node:assert/strict'
import { test } from 'node:test'
import { hasSub, runSub, sub } from './support/swarm-sub.ts'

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
