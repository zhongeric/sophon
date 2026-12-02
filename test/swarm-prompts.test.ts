import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { PromptsModule, ToolName } from '../src/core/workflows/swarm/types.ts'
import { fakeServices, record, report, summary, unitOf, userQuestion } from './support/swarm-objects.ts'

// The module loads at run time, so that the typecheck passes before the module exists.
const path = '../src/core/workflows/swarm/prompts.ts'
const { prompts } = (await import(path)) as PromptsModule

test('prompts give a definition for each tool of a unit', () => {
  const names: ToolName[] = ['start', 'message', 'replace', 'cancel', 'answer', 'interfaces', 'wait_reports', 'report', 'run_oracle', 'run_program']
  assert.deepEqual(Object.keys(prompts.toolDefinitions).sort(), [...names].sort())
})

test('the summary text gives the units, their states, the spend and the open user questions', () => {
  assert.equal(prompts.summaryText(summary([['done', 2], ['running', 1]], 1.5, 1)), '3 units: 2 done, 1 running; spend $1.50; 1 open user questions')
  assert.equal(prompts.summaryText({ ...summary([['running', 1]]), usd: undefined }), '1 units: 1 running; spend no price')
})

test('the unit text gives the task, the scope, the oracle, and the manager with its frozen files and task', () => {
  const manager = { id: 'r', kind: 'plan' as const, task: 'Plan the run.', frozen: ['src/types.ts'] }
  const text = prompts.unitText(record(unitOf('r.1'), { manager }))
  for (const part of ['# Unit r.1', 'The task of r.1.', 'src/r.1.ts', 'check:typecheck', 'src/types.ts', 'Plan the run.']) assert.ok(text.includes(part), part)
})

test('the first prompt of the root tells it to plan the run, and gives the models', () => {
  const text = prompts.firstPrompt(record(unitOf('r', 'plan', [''])), ['claude-opus-5-5', 'claude-fable-5-2'])
  assert.ok(text.startsWith('Plan and direct this swarm run.'), text)
  assert.ok(text.includes('claude-opus-5-5, claude-fable-5-2'), text)
})

test('the first prompt of a unit names its kind and its ID', () => {
  for (const kind of ['plan', 'program', 'build'] as const) {
    const text = prompts.firstPrompt(record(unitOf('r.2', kind)), ['claude-opus-5-5'])
    assert.ok(text.startsWith(`Do your ${kind} unit r.2 of this swarm run.`), text)
  }
})

test('a later prompt gives the inbox, then each report of a child with its questions', () => {
  const text = prompts.nextPrompt(record(unitOf('r', 'plan', ['']), { inbox: ['Use the name sub.'] }), [
    { child: unitOf('r.1'), report: report('done', 'Wrote sub.') },
    { child: unitOf('r.2'), report: report('blocked', 'I need a name.', [userQuestion]) },
  ])
  for (const part of ['Use the name sub.', 'r.1', 'Wrote sub.', 'r.2', 'I need a name.', 'Which name?']) assert.ok(text.includes(part), part)
  assert.ok(text.indexOf('Use the name sub.') < text.indexOf('Wrote sub.'), text)
})

test('the oracle command list gives each check, each CI check and the tests command', () => {
  const config = { ...fakeServices().input.config, ci: { check: 'npm run check' } }
  assert.equal(prompts.oracleCommandList(config), 'check:typecheck  npm run check\nci:check  npm run check\ntests  node --test {tests} (on the files of the oracle)')
})
