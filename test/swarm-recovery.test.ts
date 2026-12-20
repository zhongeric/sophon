import assert from 'node:assert/strict'
import { test } from 'node:test'
import { objectLedger } from '../src/core/unit-objects.ts'
import { swarm, type SwarmDeps } from '../src/core/workflows/swarm.ts'
import { checks } from '../src/core/workflows/swarm/checks.ts'
import { treeRevision, verifyUnion, type Assembly } from '../src/core/workflows/swarm/evidence.ts'
import { managerPart } from '../src/core/workflows/swarm/manager.ts'
import { keys, runKeys, runObject, unitState } from '../src/core/workflows/swarm/types.ts'
import { credentials, memoryChannel, module } from './support/fixture.ts'
import { memoryLedger } from './support/ledger.ts'
import { memoryData } from './support/research.ts'
import { childEntry, fakeHost, fakeServices, overlay, record, report, summary, unitOf } from './support/swarm-objects.ts'
import { passingPool } from './support/swarm-script.ts'

function nested() {
  const blobs = memoryData()
  const services = fakeServices()
  const { host, ledger } = fakeHost('r', { ...services, deps: { ...services.deps, blobs, jobs: passingPool } })
  const state = unitState(ledger)
  state.putRecord(record(unitOf('r', 'plan'), { frozen: [] }))
  state.setChildren(['r.1'])
  const install = (manifest: string) => state.putChild('r.1', childEntry(unitOf('r.1', 'plan'), {
    state: 'idle', last: report('done'), union: {}, manifest, reports: 1, active: false, seen: 1,
  }))
  const store = (value: unknown) => blobs.put(new TextEncoder().encode(JSON.stringify(value)))
  return { host, state, blobs, install, store }
}

test('a newer report without a manifest clears the prior evidence and blocks assembly', async () => {
  const { host, state, install, store } = nested()
  install(await store({ frozen: [], children: [] }))
  await verifyUnion(host, {})
  managerPart({ checks }).receive(host, 'r.1', {
    type: 'report', index: 1, report: report('done'), active: false, received: 1, summary: summary(), union: {},
  })
  assert.equal(state.child('r.1')?.manifest, undefined)
  await assert.rejects(verifyUnion(host, {}), /Missing descendant checks/)
})

test('the root refuses malformed, duplicate, foreign and corrupted descendant evidence', async () => {
  const { host, blobs, install, store } = nested()
  const leaf = { owner: 'r.1.1', files: [], manager: false, commands: [{ name: 'check:smoke', command: 'true' }] }
  for (const value of [
    { frozen: [] },
    { frozen: [], children: [leaf, leaf] },
    { frozen: [], children: [{ ...leaf, owner: 'r.2.1' }] },
    { frozen: [], children: [{ ...leaf, owner: 'r.1.1.1' }] },
    { frozen: [], children: [{ ...leaf, commands: [{}] }] },
  ]) {
    install(await store(value))
    await assert.rejects(verifyUnion(host, {}), /Invalid descendant checks/)
  }
  const id = await store({ frozen: [], children: [leaf] })
  install(id)
  await verifyUnion(host, {})
  assert.equal(host.ledger.get<Assembly>(keys.assembled)?.results[leaf.owner], 'pass')
  blobs.objects.set(id, new TextEncoder().encode(JSON.stringify({ frozen: [], children: [] })))
  await assert.rejects(verifyUnion(host, {}), /Invalid descendant checks/)
})

/** A restart after the root finished, before the PR step. No jobs, model calls or Git operations. */
async function resumeFixture() {
  const ledger = memoryLedger()
  const services = fakeServices()
  const root = objectLedger(ledger, 'r')
  const child = objectLedger(ledger, 'r.1')
  const done = report('done')
  objectLedger(ledger, runObject).put(runKeys.end, done)
  const leaf = unitOf('r.1')
  root.put(keys.record, record(unitOf('r', 'plan'), { reports: [done], state: 'idle', frozen: [] }))
  root.put(keys.children, ['r.1', 'r.2'])
  root.put(keys.child('r.1'), childEntry(leaf, { state: 'idle', last: done, active: false, seen: 1, union: {} }))
  root.put(keys.child('r.2'), childEntry(unitOf('r.2'), { state: 'ended', ended: 'replaced' }))
  child.put(keys.record, record(leaf, { reports: [done], state: 'idle' }))
  root.put(keys.union, {})
  const assembly = { revision: await treeRevision(services.input.base, [{}]), results: { r: 'pass', 'r.1': 'pass' } }
  root.put(keys.assembled, assembly)
  let deliveries = 0
  const deps: SwarmDeps = {
    ...services.deps, module, credentials, ledger, channel: memoryChannel().channel,
    files: { write() {}, append() {}, exists: () => false },
    objects: () => ({ run: async () => {}, ledger: (id) => objectLedger(ledger, id) }),
    async deliver() {
      deliveries++
      return { number: 1, url: 'https://example.org/1' }
    },
  }
  return { root, child, assembly, deliveries: () => deliveries, resume: () => swarm(services.input, deps) }
}

test('a resumed delivery requires the recorded union and a matching assembled revision', async () => {
  const { root, assembly, deliveries, resume } = await resumeFixture()
  root.put(keys.union, undefined)
  await assert.rejects(resume, /matching assembled evidence/)
  root.put(keys.union, overlay({ 'src/a.ts': 'stale' }))
  await assert.rejects(resume, /matching assembled evidence/)
  root.put(keys.union, {})
  root.put(keys.assembled, undefined)
  await assert.rejects(resume, /matching assembled evidence/)
  assert.equal(deliveries(), 0)
  root.put(keys.assembled, assembly)
  assert.equal((await resume()).status, 'ready')
  assert.equal((await resume()).status, 'ready')
  assert.equal(deliveries(), 1)
})

test('a resumed delivery needs passing evidence and a done report for exactly the live owners', async () => {
  const { root, child, assembly, deliveries, resume } = await resumeFixture()
  for (const results of [{ r: 'pass' }, { ...assembly.results, 'r.1': 'failed' }, { ...assembly.results, 'r.2': 'pass' }]) {
    root.put(keys.assembled, { ...assembly, results })
    await assert.rejects(resume, /cannot deliver/)
  }
  root.put(keys.assembled, assembly)
  child.put(keys.record, undefined)
  await assert.rejects(resume, /missing done report/)
  assert.equal(deliveries(), 0)
})
