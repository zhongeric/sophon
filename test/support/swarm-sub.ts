/** A swarm run with one build unit that adds src/sub.ts, for the tests of the jobs of a run. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { flattenLayers } from '../../src/core/job-keys.ts'
import type { Ledger } from '../../src/core/ledger.ts'
import type { JobPool, Overlay } from '../../src/core/overlay.ts'
import { defaultAllowedModels } from '../../src/core/workflows/code-review-loop.ts'
import { unitRecord } from '../../src/core/workflows/swarm-units.ts'
import { defaultSwarmModels, swarm, type SwarmInput } from '../../src/core/workflows/swarm.ts'
import { loadRepoConfig, nodeSwarm } from '../../src/node/platform.ts'
import { developRepo, fakePulls } from './develop.ts'
import { credentials, memoryChannel, module } from './fixture.ts'
import { scriptedDispatch, type Script, type Turn } from './scripted-model.ts'

export const sub = 'export function sub(a: number, b: number): number {\n  return a - b\n}\n'
const subTest = "import assert from 'node:assert/strict'\nimport { test } from 'node:test'\nimport { sub } from '../src/sub.ts'\n\ntest('sub', () => assert.equal(sub(5, 3), 2))\n"
const testsCommand = 'env -u NODE_TEST_CONTEXT node --test {tests}'
export const defaultConfig = { stack: 'TypeScript', checks: { smoke: 'node -e "process.exit(0)"' }, tests: { pattern: '\\.test\\.ts$', command: testsCommand } }

const call = (tool: string, input: unknown = {}) => `text(JSON.stringify(await tools.${tool}(${JSON.stringify(input)})))`
const write = (path: string, content: string) => `await tools.Write({ file_path: '/repo/${path}', content: ${JSON.stringify(content)} })`
const idOf = (turn: Turn) => (turn.role === 'root' ? 'r' : (/Do your \w+ unit (r(?:\.\d+)+)/.exec(turn.request)?.[1] ?? '?'))

async function until(condition: () => boolean, ms = 60_000) {
  const end = Date.now() + ms
  while (!condition()) {
    if (Date.now() > end) throw new Error('the condition did not hold in time')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/**
 * A run with one build unit r.1 that writes src/sub.ts, calls run_oracle, and reports done. `wrap` gets the pool of
 * the platform and gives the pool that the run uses.
 */
export async function runSub(options: { config?: Record<string, unknown>; unitCommands?: string[]; wrap?: (pool: JobPool) => JobPool } = {}) {
  const { repo, origin } = developRepo(options.config ?? defaultConfig)
  const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
  let ledger: Ledger | undefined
  const record = (id: string) => (ledger ? unitRecord(ledger, id) : undefined)
  const turns: Turn[] = []
  const files = ['test/sub.test.ts']
  const unit = { kind: 'build', model: 'claude-opus-5-5', oracle: { base: 'fails', commands: options.unitCommands ?? ['tests'], files }, scope: ['src/sub.ts'], task: 'Add sub in src/sub.ts.' }
  const start = { frozen: files, oracle: { base: 'fails', commands: ['tests'], files }, units: [unit] }
  const script: Script = async (turn) => {
    const id = idOf(turn)
    const step = record(id)?.turns.length ?? 0
    if (id === 'r') {
      if (turn.output !== null) {
        if (step === 1) await until(() => record('r.1')?.state === 'idle' && (record('r.1')?.reports.length ?? 0) >= 1)
        return { text: 'ok' }
      }
      if (step === 1) return { cell: [write('test/sub.test.ts', subTest), call('start', start), call('wait_reports')].join('\n') }
      return { cell: call('report', { status: 'done', summary: 'Adds sub.', title: 'Add sub' }) }
    }
    if (turn.output !== null) return { text: 'done' }
    return { cell: [write('src/sub.ts', sub), `text('ORACLE ' + JSON.stringify(await tools.run_oracle({})) + '\\n')`, call('report', { status: 'done', summary: 'wrote sub' })].join('\n') }
  }
  const input: SwarmInput = {
    allowedModels: defaultAllowedModels,
    ask: 'Add sub next to add.',
    base,
    baseRef: 'main',
    config: await loadRepoConfig(repo),
    models: defaultSwarmModels,
    runId: 'swarm-1',
    source: repo,
  }
  const made = await nodeSwarm({ channel: memoryChannel().channel, credentials, dispatch: scriptedDispatch(script, turns), input, log: () => {}, module, pulls: fakePulls().pulls, repo, runsDir: mkdtempSync(join(tmpdir(), 'factory-swarm-')) })
  const deps = { ...made, jobs: options.wrap ? options.wrap(made.jobs) : made.jobs, wakeMs: 0 }
  ledger = deps.ledger
  const show = (path: string) => execFileSync('git', ['--git-dir', origin, 'show', `factory/swarm-1:${path}`], { encoding: 'utf8', stdio: 'pipe' })
  const result = await swarm(input, deps)
  assert.equal(result.status, 'ready', result.report)
  return { deps, input, result, show }
}

/** True when the layers give a tree with src/sub.ts. */
export const hasSub = (layers: Overlay[]) => flattenLayers(layers)['src/sub.ts'] != null
