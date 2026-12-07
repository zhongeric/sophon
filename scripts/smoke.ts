import { resolve } from 'node:path'
import { reviewRoles, type ModelChoice } from '../src/core/roles.ts'
import { review, type RunContext } from '../src/core/steps.ts'
import { credential } from '../src/node/credentials.ts'
import { nodeRun } from '../src/node/platform.ts'
import { fixtureRepo, gitSource, loopInput, module } from '../test/support/fixture.ts'

// Runs one live bugs reviewer against the test fixture: on Opus 5.5 signed with the nc Claude login, or with
// --codex-plan on Sol 6.2 signed with the Codex CLI login.
const codex = process.argv.includes('--codex-plan')
const model: ModelChoice = codex ? { provider: 'codex', model: 'gpt-6.2-sol', thinking: 'low' } : { provider: 'claude', model: 'claude-opus-5-5', thinking: 'low' }
const repo = fixtureRepo()
const input = await loopInput(repo, `smoke-${Date.now()}`)
const run = await nodeRun({ config: input.config, runId: input.runId, runsDir: resolve('runs'), source: gitSource(repo) })
const frozen = await run.repo.freeze()
const context: RunContext = {
  host: {
    module,
    store: run.store,
    ledger: run.ledger,
    credentials: codex ? { codex: credential('codex', { codexPlan: true }) } : { claude: credential('claude', { claudePlan: true }) },
    log: (line) => console.log('[log]', line),
  },
  repo: run.repo,
  frozen,
  config: input.config,
  ask: input.ask,
  stack: 'TypeScript',
  stackGuides: [],
  guides: run.guides,
  tests: run.checker.tests,
}
const started = Date.now()
const findings = await review(context, 'smoke.bugs', reviewRoles.bugs, model, { from: frozen.base, to: frozen.head }, '')
console.log(JSON.stringify({ seconds: (Date.now() - started) / 1000, findings, report: run.ledger.get('report:smoke.bugs:task') }, null, 1))
