import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type Checks, type ManagerModule, unitState } from '../src/core/workflows/swarm/types.ts'
import { childEntry, fakeHost, overlay, record, report, summary, unitOf, userQuestion } from './support/swarm-objects.ts'

// The module loads at run time, so that the typecheck passes before the module exists.
const path = '../src/core/workflows/swarm/manager.ts'
const { managerPart } = (await import(path)) as ManagerModule
// The receive side of the manager needs no checks. A test that calls a check fails.
const manager = managerPart({ checks: new Proxy({}, { get: () => () => assert.fail('no checks in this test') }) as Checks })

/** A manager r.1 with the children r.1.1 and r.1.2, which run. */
function plan(id = 'r.1') {
  const fake = fakeHost(id)
  const state = unitState(fake.ledger)
  state.putRecord(record(unitOf(id, 'plan', ['src']), { state: 'idle', frozen: [] }))
  const ids: [string, string] = [`${id}.1`, `${id}.2`]
  state.setChildren(ids)
  for (const child of ids) state.putChild(child, childEntry(unitOf(child)))
  return { ...fake, state, ids }
}

test('a report of a child goes to the table of the manager, and waits there for a turn', () => {
  const { host, state, ids } = plan()
  const union = overlay({ 'src/r.1.2.ts': 'two' })
  manager.receive(host, ids[1], { type: 'report', report: report('done'), index: 0, union, active: false, received: 1, summary: summary() })
  const entry = state.child(ids[1])
  assert.equal(entry?.reports, 1)
  assert.deepEqual(entry?.last, report('done'))
  assert.deepEqual(entry?.union, union)
  assert.equal(entry?.state, 'idle')
  assert.equal(entry?.seen, 1)
  assert.deepEqual(manager.pendingReports(host), [{ child: unitOf(ids[1]), report: report('done') }])
  manager.markDelivered(host, [ids[1]])
  assert.deepEqual(manager.pendingReports(host), [])
  assert.equal(state.child(ids[1])?.reports, 1)
})

test('the pending reports come in the order of the children', () => {
  const { host, ids } = plan()
  manager.receive(host, ids[1], { type: 'report', report: report('done', 'second'), index: 0, union: null, active: false, received: 1, summary: summary() })
  manager.receive(host, ids[0], { type: 'report', report: report('failed', 'first'), index: 0, union: null, active: false, received: 1, summary: summary() })
  assert.deepEqual(
    manager.pendingReports(host).map(({ child }) => child.id),
    ids,
  )
})

test('a manager waits while a live child can still report', () => {
  const { host, ids } = plan()
  assert.equal(manager.waits(host), true)
  for (const id of ids) manager.receive(host, id, { type: 'report', report: report('done'), index: 0, union: null, active: false, received: 1, summary: summary() })
  assert.equal(manager.waits(host), false)
  manager.receive(host, ids[0], { type: 'status', active: true, received: 1, summary: null })
  assert.equal(manager.waits(host), true)
})

test('a report with a user question sends the question to the manager of the manager', () => {
  const { host, sent, ids } = plan()
  manager.receive(host, ids[0], { type: 'report', report: report('blocked', 'I need a name.', [userQuestion]), index: 0, union: null, active: true, received: 1, summary: summary() })
  assert.deepEqual(sent, [{ to: 'r', body: { type: 'question', unit: ids[0], report: 0, question: userQuestion } }])
})

test('a question from below goes on up, and the root sends it to the run object', () => {
  const { host, sent } = plan('r')
  const question = { type: 'question' as const, unit: 'r.1.1', report: 2, question: userQuestion }
  manager.receive(host, 'r.1', question)
  assert.deepEqual(sent, [{ to: 'run', body: question }])
})

test('an answer for a unit below goes to the next child on the way, and counts as a message to that child', () => {
  const { host, sent, state } = plan('r')
  const answer = { type: 'answer' as const, unit: 'r.2.1', report: 0, id: 'q1', question: 'Which name?', answer: 'sub' }
  manager.receive(host, 'run', answer)
  assert.deepEqual(sent, [{ to: 'r.2', body: answer }])
  assert.equal(state.child('r.2')?.sent, 2)
  assert.equal(state.child('r.2')?.state, 'running')
})

test('a report of a child of the root clears the count of blocked reports of the root', () => {
  const { host, state } = plan('r')
  state.update((current) => ({ ...current, blocked: 2 }))
  manager.receive(host, 'r.1', { type: 'report', report: report('failed'), index: 0, union: null, active: false, received: 1, summary: summary() })
  assert.equal(state.record().blocked, 0)
})

test('end children sends an end to each live child and marks it ended', () => {
  const { host, sent, state, ids } = plan()
  state.putChild(ids[0], childEntry(unitOf(ids[0]), { state: 'ended', ended: 'replaced' }))
  manager.endChildren(host, 'cancelled')
  assert.deepEqual(sent, [{ to: ids[1], body: { type: 'end', reason: 'cancelled' } }])
  assert.equal(state.child(ids[1])?.state, 'ended')
  assert.equal(state.child(ids[1])?.ended, 'cancelled')
  assert.equal(manager.waits(host), false)
})

test('the summary of a subtree adds the summaries of the children to the unit itself', () => {
  const { host, ids } = plan()
  manager.receive(host, ids[0], { type: 'report', report: report('done'), index: 0, union: null, active: false, received: 1, summary: summary([['done', 3]], 0.5, 1) })
  manager.receive(host, ids[1], { type: 'status', active: true, received: 1, summary: summary([['running', 2]], 0.25) })
  const total = manager.subtreeSummary(host)
  assert.equal(total.units, 6)
  assert.equal(total.questions, 1)
  assert.deepEqual(new Map(total.states).get('done'), 3)
  assert.deepEqual(new Map(total.states).get('running'), 2)
})

test('only a plan gets the interfaces tool', () => {
  const names = (kind: 'plan' | 'program') => manager.tools(kind).map((tool) => tool.name)
  assert.ok(names('plan').includes('interfaces'))
  assert.ok(!names('program').includes('interfaces'))
  for (const name of ['start', 'message', 'replace', 'cancel', 'answer', 'wait_reports'] as const) assert.ok(names('program').includes(name), name)
})

