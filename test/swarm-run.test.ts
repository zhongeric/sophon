import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type RunModule, runKeys, type StartBody, type UserQuestion } from '../src/core/workflows/swarm/types.ts'
import { envelope, fakeHost, report, summary, userQuestion } from './support/swarm-objects.ts'

// The module loads at run time, so that the typecheck passes before the module exists.
const path = '../src/core/workflows/swarm/run.ts'
const { runFactory } = (await import(path)) as RunModule

const prompts = { summaryText: () => 'summary' }

test('the run object starts the root one time', async () => {
  const { host, sent, ledger } = fakeHost('run')
  await runFactory({ prompts })(host).wake()
  await runFactory({ prompts })(host).wake()
  assert.equal(sent.length, 1)
  assert.equal(sent[0]?.to, 'r')
  const body = sent[0]?.body as StartBody
  assert.equal(body.type, 'start')
  assert.equal(body.unit.id, 'r')
  assert.equal(body.unit.kind, 'plan')
  assert.deepEqual(body.unit.scope, [''])
  assert.equal(body.unit.model, 'claude-opus-5-5')
  assert.equal(body.depth, 0)
  assert.deepEqual(body.layers, [])
  assert.equal(body.manager, null)
  assert.equal(ledger.get(runKeys.started), true)
})

test('a done report of the root is the end of the run', () => {
  const { host, ledger } = fakeHost('run')
  const done = { ...report('done', 'Adds sub.'), title: 'Add sub' }
  runFactory({ prompts })(host).receive(envelope('r', 'run', { type: 'report', report: done, index: 0, union: {}, active: false, received: 1, summary: summary() }))
  assert.deepEqual(ledger.get(runKeys.end), done)
})

test('a user question goes to the queue of the run one time, with each unit that asked it', () => {
  const { host, ledger } = fakeHost('run')
  const logic = runFactory({ prompts })(host)
  logic.receive(envelope('r', 'run', { type: 'question', unit: 'r.1', report: 0, question: userQuestion }))
  logic.receive(envelope('r', 'run', { type: 'question', unit: 'r.2', report: 1, question: { ...userQuestion, id: 'q7' } }))
  const queue = ledger.get<UserQuestion[]>(runKeys.questions) ?? []
  assert.equal(queue.length, 1)
  assert.deepEqual(
    queue[0]?.askers.map(({ unit, report, id }) => ({ unit, report, id })),
    [
      { unit: 'r.1', report: 0, id: 'q1' },
      { unit: 'r.2', report: 1, id: 'q7' },
    ],
  )
  assert.equal(queue[0]?.answer, null)
})
