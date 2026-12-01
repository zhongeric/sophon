import assert from 'node:assert/strict'
import { test } from 'node:test'
import { affectedTests } from '../scripts/stage.ts'

const sources = new Map([
  ['src/core/a.ts', 'export const a = 1\n'],
  ['src/core/b.ts', "import { a } from './a.ts'\nexport const b = a\n"],
  ['src/cloudflare/x.ts', 'export const x = 1\n'],
  ['test/support/w.js', "import { x } from '../../src/cloudflare/x.ts'\n"],
  ['test/b.test.ts', "import { b } from '../src/core/b.ts'\n"],
  ['test/w.test.ts', "await startWorker({}, { entry: 'test/support/w.js' })\n"],
  ['test/support/v.wrangler.jsonc', '{ "main": "v-worker.js" }\n'],
  ['test/support/v-worker.js', "import { v } from '../../src/cloudflare/v.ts'\n"],
  ['src/cloudflare/v.ts', 'export const v = 1\n'],
  ['test/v.test.ts', "await startWorker({}, { config: 'test/support/v.wrangler.jsonc' })\n"],
  ['test/other.test.ts', "import { c } from './support/c.ts'\n"],
  ['test/docs.test.ts', "readFileSync('README.md')\n"],
])
const all = ['test/b.test.ts', 'test/docs.test.ts', 'test/other.test.ts', 'test/v.test.ts', 'test/w.test.ts']

test('a change reaches the tests that use it through imports and through the paths that they name', () => {
  assert.deepEqual(affectedTests(['src/core/a.ts'], sources), ['test/b.test.ts'])
  assert.deepEqual(affectedTests(['src/cloudflare/x.ts'], sources), ['test/w.test.ts'])
  // The wrangler config names its entry from its own directory.
  assert.deepEqual(affectedTests(['src/cloudflare/v.ts'], sources), ['test/v.test.ts'])
  assert.deepEqual(affectedTests(['test/other.test.ts'], sources), ['test/other.test.ts'])
  assert.deepEqual(affectedTests(['test/support/c.ts'], sources), ['test/other.test.ts'])
})

test('a change of the toolchain or the config reaches each test, and prose reaches only the docs test', () => {
  for (const file of ['package-lock.json', 'tsconfig.core.json', '.agent-factory.json', 'agents/swarm/plan.md']) assert.deepEqual(affectedTests([file], sources), all, file)
  assert.deepEqual(affectedTests(['README.md'], sources), ['test/docs.test.ts'])
  assert.deepEqual(affectedTests(['docs/specs/swarm-workflow.md', '.github/workflows/ci.yml'], sources), [])
})
