import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Ledger } from '../src/core/ledger.ts'
import type { Envelope, Transport } from '../src/core/message-types.ts'
import { localUnitObjects } from '../src/node/unit-objects.ts'
import { memoryLedger } from './support/ledger.ts'
import { startTree, treeKey, treeReceive, treeUnits, wrongUnits, type TreeState } from './support/unit-tree.ts'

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
