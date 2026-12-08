import assert from 'node:assert/strict'
import { test } from 'node:test'
import { systemClock } from '../src/core/clock.ts'
import type { Ledger } from '../src/core/ledger.ts'
import type { Envelope, Transport } from '../src/core/message-types.ts'
import { runObject, type UnitFactory } from '../src/core/unit-host.ts'
import { objectLedger } from '../src/core/unit-objects.ts'
import { localHost, localUnitObjects } from '../src/node/unit-objects.ts'
import { memoryLedger } from './support/ledger.ts'
import { memoryUnits } from './support/memory-units.ts'
import { manualClock } from './support/swarm-objects.ts'
import { logicKey, logicTree, memoryBlobs, startLogicTree, wrongLogicUnits, type LogicState } from './support/unit-logic.ts'
import { childSizes, startTree, treeKey, treeReceive, treeUnits, wrongUnits, type TreeState } from './support/unit-tree.ts'

type Fault = 'none' | 'lose-first-answer'

/**
 * Runs the scripted tree in one process. Each unit object has its own memory ledger. The run counts the puts of all
 * ledgers (the log rows) and the deliveries between objects (the requests). The fault delivers each message, and then
 * loses the answer of its first delivery.
 */
async function runTree(root: string, size: number, fault: Fault) {
  const ledgers = new Map<string, Ledger>()
  let rows = 0
  let requests = 0
  const lost = new Set<string>()
  const ledgerOf = (id: string): Ledger => {
    let ledger = ledgers.get(id)
    if (!ledger) ledgers.set(id, (ledger = memoryLedger()))
    return ledger
  }
  const objects = localUnitObjects({
    ledger: (id) => {
      const ledger = ledgerOf(id)
      return {
        get: <T>(key: string) => ledger.get<T>(key),
        put(key: string, value: unknown) {
          rows++
          ledger.put(key, value)
        },
      }
    },
    receive: treeReceive,
    transport: (deliver: Transport): Transport => async (envelope: Envelope) => {
      requests++
      const accepted = await deliver(envelope)
      const key = `${envelope.from}>${envelope.to}#${envelope.seq}`
      if (fault === 'lose-first-answer' && !lost.has(key)) {
        lost.add(key)
        throw new Error(`the fault lost the answer to ${key}`)
      }
      return accepted
    },
  })
  assert.equal(await objects.deliver(startTree(root, size)), true)
  await objects.settle()
  const read = (id: string) => ledgers.get(id)?.get<TreeState>(treeKey)
  return { objects, read, units: ledgers.size, rows, requests, lost: lost.size }
}

test('on Node, the root starts its children by messages, and each child sends one report to its parent', async () => {
  const run = await runTree('plain', 100, 'none')
  assert.equal(run.units, 100)
  assert.deepEqual(wrongUnits('plain', 100, run.read), [])
  assert.equal(run.read('plain')?.units, 100)
  // 99 start messages and 99 reports, each delivered one time.
  assert.equal(run.requests, 198)
})

test('on Node, a message that the host delivers two times has one effect', async () => {
  const run = await runTree('twice', 12, 'none')
  assert.equal(await run.objects.deliver(startTree('twice', 12)), true)
  await run.objects.settle()
  assert.deepEqual(wrongUnits('twice', 12, run.read), [])
})

test('on Node, each report has one effect when the first answer of each delivery is lost, and the cost of each unit stays the same at 100 and 1,000 units', async () => {
  const small = await runTree('small', 100, 'lose-first-answer')
  const large = await runTree('large', 1_000, 'lose-first-answer')
  for (const [run, root, size] of [[small, 'small', 100], [large, 'large', 1_000]] as const) {
    assert.equal(run.units, size)
    assert.equal(run.lost, 2 * (size - 1))
    assert.deepEqual(wrongUnits(root, size, run.read), [])
    assert.equal(treeUnits(root, size).length, size)
  }
  for (const measure of ['requests', 'rows'] as const) {
    const [perSmall, perLarge] = [small[measure] / 100, large[measure] / 1_000]
    assert.ok(perLarge <= perSmall * 1.2 && perLarge >= perSmall / 1.2, `${perLarge} ${measure} for each unit at 1,000 units, ${perSmall} at 100 units`)
  }
})

test('on Node, settle stops with an error when the messages stay pending', async () => {
  const ledgers = new Map<string, Ledger>()
  const objects = localUnitObjects({
    ledger: (id) => {
      let ledger = ledgers.get(id)
      if (!ledger) ledgers.set(id, (ledger = memoryLedger()))
      return ledger
    },
    receive: treeReceive,
    transport: () => async () => false,
  })
  assert.equal(await objects.deliver(startTree('stuck', 5)), true)
  await assert.rejects(objects.settle({ rounds: 3 }), /pending/)
})

/**
 * Runs the scripted UnitLogic of unit-logic.ts on the hosts in memory, with both faults: the first answer of each
 * delivery is lost, and the first wake of each unit after its wait throws. It counts the log rows, the requests and
 * the wake-ups. The time moves only when the host sleeps. Thus on a slow machine too, the wake right after a receive
 * comes before the end of the wait, and the count of wake-ups does not change.
 */
async function runLogicTree(root: string, size: number) {
  const ledgers = new Map<string, Ledger>()
  let rows = 0
  let requests = 0
  const lost = new Set<string>()
  const blobs = memoryBlobs()
  const units = memoryUnits({
    factory: logicTree,
    services: { blobs },
    clock: manualClock(),
    retryMs: 10,
    ledger: (id) => {
      let ledger = ledgers.get(id)
      if (!ledger) ledgers.set(id, (ledger = memoryLedger()))
      const own = ledger
      return {
        get: <T>(key: string) => own.get<T>(key),
        put(key: string, value: unknown) {
          rows++
          own.put(key, value)
        },
      }
    },
    transport: (deliver: Transport): Transport => async (envelope: Envelope) => {
      requests++
      const accepted = await deliver(envelope)
      const key = `${envelope.from}>${envelope.to}#${envelope.seq}`
      if (!lost.has(key)) {
        lost.add(key)
        throw new Error(`the fault lost the answer to ${key}`)
      }
      return accepted
    },
  })
  assert.equal(await units.deliver(startLogicTree({ root, size, waitMs: 20, fault: true })), true)
  await units.settle({ timeoutMs: 120_000 })
  const read = (id: string) => ledgers.get(id)?.get<LogicState>(logicKey)
  return { read, blobs: blobs.blobs.size, units: ledgers.size, rows, requests, wakeUps: units.wakeUps(), lost: lost.size }
}

test('on Node, the scripted UnitLogic on hosts in memory: each unit waits with wakeAt, writes its blob and reports one time with faults, and the cost of each unit stays the same at 100 and 1,000 units', { timeout: 300_000 }, async () => {
  const small = await runLogicTree('logic-small', 100)
  const large = await runLogicTree('logic-large', 1_000)
  for (const [run, root, size] of [[small, 'logic-small', 100], [large, 'logic-large', 1_000]] as const) {
    assert.equal(run.units, size)
    assert.equal(run.lost, 2 * (size - 1))
    assert.deepEqual(await wrongLogicUnits(root, size, true, run.read), [])
    assert.equal(run.blobs, size)
    // Each unit has a wake-up at the end of its wait, and one more after the wake that threw.
    assert.ok(run.wakeUps >= 2 * size, `${run.wakeUps} wake-ups for ${size} units`)
  }
  for (const measure of ['requests', 'rows', 'wakeUps'] as const) {
    const [perSmall, perLarge] = [small[measure] / 100, large[measure] / 1_000]
    assert.ok(perLarge <= perSmall * 1.2 && perLarge >= perSmall / 1.2, `${perLarge} ${measure} for each unit at 1,000 units, ${perSmall} at 100 units`)
  }
})

/**
 * The services of a scripted work tree on the host of unit-objects.ts: the size of the tree, the time of the work of
 * each unit, the time that the run object waits before it starts the root, the units whose first wake fails, and the
 * counts of the wakes that run at the same time.
 */
type WorkServices = {
  size: number
  workMs: number
  startAfterMs: number
  failOnce: Set<string>
  running: Map<string, number>
  most: { all: number; one: number }
  worked: string[]
}
/** The state of a unit: its parent, the reports that it waits for, the units of its subtree that reported, and its steps. */
type WorkState = { parent: string; waiting: number; units: number; worked: boolean; reported: boolean }
/** The state of the run object: when it asked for its wake-up, when it started the root, and the report of the root. */
type RunState = { asked: number; started: number | null; units: number | null }
const workKey = 'work'
const runKey = 'run'
const workRoot = 'w'

const workServices = (size: number, options: { failOnce?: string[] } = {}): WorkServices => ({
  size,
  workMs: 10,
  startAfterMs: 50,
  failOnce: new Set(options.failOnce),
  running: new Map(),
  most: { all: 0, one: 0 },
  worked: [],
})

/**
 * The logic of the work tree. The run object asks for a wake-up, and starts the root at that time. A unit starts its
 * children at the start message. Its wake does its work one time, and sends its report when it did its work and each
 * child reported.
 */
const workFactory: UnitFactory<WorkServices> = (host) => {
  const { ledger, services, clock } = host
  const reportWhenDone = () => {
    const state = ledger.get<WorkState>(workKey)
    if (!state || !state.worked || state.waiting > 0 || state.reported) return
    host.send(state.parent, { type: 'report', units: state.units })
    ledger.put(workKey, { ...state, reported: true })
  }
  return {
    receive(envelope) {
      const body = envelope.body as { type?: string; size?: number; units?: number }
      if (host.id === runObject) {
        ledger.put(runKey, { ...ledger.get<RunState>(runKey)!, units: body.units! })
        return
      }
      if (body.type === 'start') {
        const sizes = childSizes(body.size!)
        sizes.forEach((size, index) => host.send(`${host.id}.${index + 1}`, { type: 'start', size }))
        ledger.put(workKey, { parent: envelope.from, waiting: sizes.length, units: 1, worked: false, reported: false } satisfies WorkState)
        return
      }
      const state = ledger.get<WorkState>(workKey)!
      ledger.put(workKey, { ...state, waiting: state.waiting - 1, units: state.units + body.units! })
    },
    async wake() {
      if (host.id === runObject) {
        const state = ledger.get<RunState>(runKey)
        if (!state) {
          ledger.put(runKey, { asked: clock.now(), started: null, units: null } satisfies RunState)
          host.wakeAt(clock.now() + services.startAfterMs)
          return
        }
        if (state.started !== null) return
        if (clock.now() < state.asked + services.startAfterMs) return host.wakeAt(state.asked + services.startAfterMs)
        host.send(workRoot, { type: 'start', size: services.size })
        ledger.put(runKey, { ...state, started: clock.now() })
        return
      }
      const own = (services.running.get(host.id) ?? 0) + 1
      services.running.set(host.id, own)
      const all = [...services.running.values()].reduce((sum, count) => sum + count, 0)
      services.most = { all: Math.max(services.most.all, all), one: Math.max(services.most.one, own) }
      try {
        if (!ledger.get<WorkState>(workKey)!.worked) {
          if (services.failOnce.delete(host.id)) throw new Error(`${host.id}: the scripted failure of its first wake`)
          await clock.sleep(services.workMs)
          services.worked.push(host.id)
          ledger.put(workKey, { ...ledger.get<WorkState>(workKey)!, worked: true })
        }
        reportWhenDone()
      } finally {
        services.running.set(host.id, services.running.get(host.id)! - 1)
      }
    },
  }
}

test('on Node, the host runs the logic of each object: wake-ups at their time, at most parallel wakes, and one wake at a time for each object', async () => {
  const store = memoryLedger()
  let messages = 0
  const services = workServices(40)
  const host = localHost({
    ledger: store,
    transport: (deliver) => async (envelope) => {
      messages++
      return deliver(envelope)
    },
  })
  const objects = host({ factory: workFactory, services, clock: systemClock, parallel: 3 })
  await objects.run()
  const run = objects.ledger(runObject).get<RunState>(runKey)
  assert.ok(run && run.units === 40 && run.started !== null, JSON.stringify(run))
  // The run object started the root only at the time of its wake-up.
  assert.ok(run.started - run.asked >= services.startAfterMs, JSON.stringify(run))
  const ids = treeUnits(workRoot, 40).map((unit) => unit.id)
  assert.deepEqual([...services.worked].sort(), [...ids].sort())
  assert.deepEqual(services.most, { all: 3, one: 1 })
  // 39 starts and 39 reports in the tree, the start of the root and its report to the run object.
  assert.equal(messages, 80)
  for (const id of ids) {
    assert.equal(objectLedger(store, id).get<WorkState>(workKey)?.reported, true, id)
    assert.deepEqual(objects.ledger(id).get(workKey), objectLedger(store, id).get(workKey))
  }
})

test('on Node, a run rejects with the error of a wake, stops, and a new host on the same ledgers completes the run', async () => {
  const store = memoryLedger()
  const services = workServices(12, { failOnce: [`${workRoot}.3`] })
  const first = localHost({ ledger: store })({ factory: workFactory, services, clock: systemClock, parallel: 2 })
  await assert.rejects(first.run(), /the scripted failure of its first wake/)
  assert.equal(first.ledger(runObject).get<RunState>(runKey)?.units, null)
  // After it rejects, the host calls no wake.
  const worked = services.worked.length
  await systemClock.sleep(100)
  assert.equal(services.worked.length, worked)
  const second = localHost({ ledger: store })({ factory: workFactory, services, clock: systemClock, parallel: 2 })
  await second.run()
  assert.equal(second.ledger(runObject).get<RunState>(runKey)?.units, 12)
  // Each unit did its work one time over the two hosts.
  assert.deepEqual([...services.worked].sort(), treeUnits(workRoot, 12).map((unit) => unit.id).sort())
})

test('on Node, the host keeps the state of each object only in the ledger that objectLedger gives', async () => {
  const store = memoryLedger()
  const ledgers = new Map<string, Ledger>()
  const ledgerOf = (id: string) => {
    let ledger = ledgers.get(id)
    if (!ledger) ledgers.set(id, (ledger = memoryLedger()))
    return ledger
  }
  const objects = localHost({ ledger: store, objectLedger: ledgerOf })({ factory: workFactory, services: workServices(5), clock: systemClock, parallel: 4 })
  await objects.run()
  assert.equal(ledgerOf(runObject).get<RunState>(runKey)?.units, 5)
  assert.deepEqual([...ledgers.keys()].sort(), [runObject, ...treeUnits(workRoot, 5).map((unit) => unit.id)].sort())
  assert.deepEqual([...store.entries.keys()].filter((key) => !key.startsWith('host:')), [])
})
