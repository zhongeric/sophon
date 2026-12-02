import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Overlay } from '../src/core/overlay.ts'
import { type Manager, type SwarmParts, type UnitModule, unitState } from '../src/core/workflows/swarm/types.ts'
import { envelope, fakeHost, overlay, unitOf } from './support/swarm-objects.ts'

// The module loads at run time, so that the typecheck passes before the module exists.
const path = '../src/core/workflows/swarm/unit.ts'
const { unitFactory } = (await import(path)) as UnitModule

/** Parts that fail at use, with a manager that records endChildren and receive. */
function parts() {
  const calls: string[] = []
  const fail = new Proxy({}, { get: (_target, key) => () => assert.fail(`this test calls no ${String(key)}`) })
  const manager: Manager = {
    tools: () => [],
    receive: (_host, from, message) => void calls.push(`receive ${from} ${message.type}`),
    endChildren: (_host, reason) => void calls.push(`end children ${reason}`),
    waits: () => false,
    pendingReports: () => [],
    markDelivered: () => {},
    subtreeSummary: () => ({ units: 1, states: [], usd: 0, questions: 0 }),
  }
  const prompts = new Proxy({}, { get: (_target, key) => (key === 'summaryText' ? () => 'summary' : assert.fail(`this test calls no prompts.${String(key)}`)) })
  return { calls, parts: { prompts, checks: fail, program: fail, manager } as SwarmParts }
}

const start = (layers: Overlay[] = [], first: Overlay = {}) => ({
  type: 'start' as const,
  unit: unitOf('r.1', 'plan', ['src']),
  depth: 1,
  layers,
  overlay: first,
  manager: { id: 'r', kind: 'plan' as const, task: 'Plan the run.', frozen: ['src/types.ts'] },
})

test('a start makes the record of the unit, with its layers and its first overlay', () => {
  const { host, ledger } = fakeHost('r.1')
  const layers = [overlay({ 'src/types.ts': 'types' })]
  const first = overlay({ 'src/a.ts': 'a' })
  unitFactory(parts().parts)(host).receive(envelope('r', 'r.1', start(layers, first)))
  const state = unitState(ledger)
  const current = state.record()
  assert.equal(current.unit.id, 'r.1')
  assert.equal(current.parent, 'r')
  assert.equal(current.depth, 1)
  assert.equal(current.state, 'running')
  assert.equal(current.received, 1)
  assert.equal(current.manager?.task, 'Plan the run.')
  assert.deepEqual(state.layers(), layers)
  assert.deepEqual(state.overlay(), first)
})

test('a second start of the same unit has no effect', () => {
  const { host, ledger } = fakeHost('r.1')
  const logic = unitFactory(parts().parts)(host)
  logic.receive(envelope('r', 'r.1', start()))
  logic.receive(envelope('r', 'r.1', { ...start([overlay({ 'x.ts': 'x' })]), depth: 3 }))
  assert.equal(unitState(ledger).record().depth, 1)
  assert.deepEqual(unitState(ledger).layers(), [])
})

test('a text from the manager goes to the inbox, counts as received, and makes the unit run', () => {
  const { host, ledger } = fakeHost('r.1')
  const logic = unitFactory(parts().parts)(host)
  logic.receive(envelope('r', 'r.1', start()))
  unitState(ledger).update((current) => ({ ...current, state: 'idle' }))
  logic.receive(envelope('r', 'r.1', { type: 'inbox', text: 'Use the name sub.' }))
  const current = unitState(ledger).record()
  assert.deepEqual(current.inbox, ['Use the name sub.'])
  assert.equal(current.received, 2)
  assert.equal(current.state, 'running')
})

test('an end ends the unit and its children', () => {
  const { host, ledger } = fakeHost('r.1')
  const { calls, parts: given } = parts()
  const logic = unitFactory(given)(host)
  logic.receive(envelope('r', 'r.1', start()))
  logic.receive(envelope('r', 'r.1', { type: 'end', reason: 'replaced' }))
  const current = unitState(ledger).record()
  assert.equal(current.state, 'ended')
  assert.equal(current.ended, 'replaced')
  assert.deepEqual(calls, ['end children cancelled'])
})

test('a new version of frozen files replaces the layer at its index', () => {
  const { host, ledger } = fakeHost('r.1')
  const logic = unitFactory(parts().parts)(host)
  logic.receive(envelope('r', 'r.1', start([overlay({ 'README.md': 'base' }), overlay({ 'src/types.ts': 'v1' }), {}])))
  logic.receive(envelope('r', 'r.1', { type: 'version', plan: 'r', version: 2, index: 1, layer: overlay({ 'src/types.ts': 'v2' }), failure: null }))
  assert.deepEqual(unitState(ledger).layers(), [overlay({ 'README.md': 'base' }), overlay({ 'src/types.ts': 'v2' }), {}])
})

test('a message of a child goes to the manager part', () => {
  const { host } = fakeHost('r.1')
  const { calls, parts: given } = parts()
  const logic = unitFactory(given)(host)
  logic.receive(envelope('r', 'r.1', start()))
  logic.receive(envelope('r.1.1', 'r.1', { type: 'status', active: false, received: 1, summary: null }))
  assert.deepEqual(calls, ['receive r.1.1 status'])
})
