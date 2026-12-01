import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { defaultConfig, runSub, sub } from './support/swarm-sub.ts'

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
