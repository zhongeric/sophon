import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { wrongLogicUnits, type LogicState } from './support/unit-logic.ts'
import { treeUnits, wrongUnits, type TreeState } from './support/unit-tree.ts'
import { startWorker, until } from './support/wrangler.ts'

type View = { requests: number; rows: number; pending: number; tree: TreeState | null }

let worker: Awaited<ReturnType<typeof startWorker>>
const call = async (method: string, body: unknown) => {
  const response = await fetch(`${worker.url}/${method}`, { body: JSON.stringify(body), headers: { 'content-type': 'application/json' }, method: 'POST' })
  assert.equal(response.status, 200, `${await response.clone().text()}\nworker:\n${worker.output().slice(-4000)}`)
  return response.json()
}

/** The view of each unit object, 100 objects in each request. */
async function views(ids: string[]): Promise<Map<string, View>> {
  const result = new Map<string, View>()
  for (let start = 0; start < ids.length; start += 100) {
    const batch = ids.slice(start, start + 100)
    const list = (await call('views', { ids: batch })) as View[]
    batch.forEach((id, index) => result.set(id, list[index]!))
  }
  return result
}

/** Starts a tree, waits until its root has the reports of all units, and gives the view of each unit object. */
async function runTree(root: string, size: number) {
  assert.deepEqual(await call('start', { root, size }), { accepted: true })
  await until(
    async () => {
      const [view] = (await call('views', { ids: [root] })) as View[]
      return view?.tree?.units === size ? view : undefined
    },
    240_000,
    () => `the root ${root} did not get the reports of ${size} units\nworker:\n${worker.output().slice(-4000)}`,
  )
  const ids = treeUnits(root, size).map((unit) => unit.id)
  // The last delivery can wait for the retry of its lost answer after the root has its count.
  return until(
    async () => {
      const all = await views(ids)
      return [...all.values()].every((view) => view.pending === 0) ? all : undefined
    },
    60_000,
    () => `messages of the tree ${root} stayed pending`,
  )
}

before(async () => {
  worker = await startWorker({ LOSE_FIRST_ANSWER: 'true' }, { config: 'test/support/unit-objects.wrangler.jsonc' })
})

after(async () => {
  await worker?.stop()
})

/**
 * The Worker of the scripted UnitLogic (unit-logic.ts), with its own config. POST /start with a LogicStart starts a
 * tree. POST /views with { ids } gives a LogicView for each unit object. POST /blobs with { ids } tells for each blob ID
 * whether the store of the run has it. With LOSE_FIRST_ANSWER=true, the first answer of each delivery is lost.
 */
let logicWorker: Awaited<ReturnType<typeof startWorker>>
/** The deliveries that the object got, the rows of its ledger log, its pending messages, its alarm calls, and its state. */
type LogicView = { requests: number; rows: number; pending: number; alarms: number; state: LogicState | null }

const callLogic = async (method: string, body: unknown) => {
  const response = await fetch(`${logicWorker.url}/${method}`, { body: JSON.stringify(body), headers: { 'content-type': 'application/json' }, method: 'POST' })
  assert.equal(response.status, 200, `${await response.clone().text()}\nworker:\n${logicWorker.output().slice(-4000)}`)
  return response.json()
}

/** The answer of the logic Worker for each item, 100 items in each request. */
async function batches<T>(method: string, items: string[]): Promise<T[]> {
  const result: T[] = []
  for (let start = 0; start < items.length; start += 100) result.push(...((await callLogic(method, { ids: items.slice(start, start + 100) })) as T[]))
  return result
}

/** Starts a tree of the scripted logic, waits until its root is done and no message is pending, and gives the view of each unit object. */
async function runLogicTree(root: string, size: number): Promise<Map<string, LogicView>> {
  assert.deepEqual(await callLogic('start', { root, size, waitMs: 100, fault: true }), { accepted: true })
  await until(
    async () => {
      const [view] = (await callLogic('views', { ids: [root] })) as LogicView[]
      return view?.state?.units === size && view.state.blob !== null ? view : undefined
    },
    240_000,
    () => `the root ${root} did not get the reports of ${size} units\nworker:\n${logicWorker.output().slice(-4000)}`,
  )
  const ids = treeUnits(root, size).map((unit) => unit.id)
  return until(
    async () => {
      const list = await batches<LogicView>('views', ids)
      return list.every((view) => view.pending === 0) ? new Map(ids.map((id, index) => [id, list[index]!])) : undefined
    },
    60_000,
    () => `messages of the tree ${root} stayed pending`,
  )
}

before(async () => {
  logicWorker = await startWorker({ LOSE_FIRST_ANSWER: 'true' }, { config: 'test/support/unit-logic.wrangler.jsonc' })
})

after(async () => {
  await logicWorker?.stop()
})

test('on Cloudflare, each report of a tree of unit objects has one effect when the first answer of each delivery is lost, and the cost of each unit stays the same at 100 and 1,000 units', { timeout: 600_000 }, async () => {
  const runs: { requests: number; rows: number }[] = []
  for (const [root, size] of [['small', 100], ['large', 1_000]] as const) {
    const all = await runTree(root, size)
    assert.deepEqual(wrongUnits(root, size, (id) => all.get(id)?.tree), [])
    const sum = (measure: 'requests' | 'rows') => [...all.values()].reduce((total, view) => total + view[measure], 0)
    // Each start message and each report goes two times: the fault loses the answer of the first delivery. The root also gets the start of the host.
    assert.ok(sum('requests') >= 4 * (size - 1) + 1, `${sum('requests')} requests for ${size} units`)
    runs.push({ requests: sum('requests') / size, rows: sum('rows') / size })
  }
  const [small, large] = runs
  for (const measure of ['requests', 'rows'] as const) {
    const [perSmall, perLarge] = [small![measure], large![measure]]
    assert.ok(perLarge <= perSmall * 1.2 && perLarge >= perSmall / 1.2, `${perLarge} ${measure} for each unit at 1,000 units, ${perSmall} at 100 units`)
  }
})

test('on Cloudflare, Durable Objects host the scripted UnitLogic: each unit waits with wakeAt, writes its blob and reports one time with faults, and the cost of each unit stays the same at 100 and 1,000 units', { timeout: 600_000 }, async () => {
  const runs: { requests: number; rows: number; alarms: number }[] = []
  for (const [root, size] of [['logic-small', 100], ['logic-large', 1_000]] as const) {
    const all = await runLogicTree(root, size)
    assert.deepEqual(await wrongLogicUnits(root, size, true, (id) => all.get(id)?.state), [])
    const blobs = [...all.values()].map((view) => view.state?.blob ?? '')
    assert.equal((await batches<boolean>('blobs', blobs)).filter((found) => !found).length, 0, `blobs of the tree ${root} are not in the store`)
    const sum = (measure: 'requests' | 'rows' | 'alarms') => [...all.values()].reduce((total, view) => total + view[measure], 0)
    // Each start message and each report goes two times: the fault loses the answer of the first delivery. The root also gets the start of the host.
    assert.ok(sum('requests') >= 4 * (size - 1) + 1, `${sum('requests')} requests for ${size} units`)
    // Each unit has an alarm at the end of its wait, and a later one after the wake that threw.
    assert.ok(sum('alarms') >= 2 * size, `${sum('alarms')} alarms for ${size} units`)
    runs.push({ requests: sum('requests') / size, rows: sum('rows') / size, alarms: sum('alarms') / size })
  }
  const [small, large] = runs
  for (const measure of ['requests', 'rows', 'alarms'] as const) {
    const [perSmall, perLarge] = [small![measure], large![measure]]
    // The timers decide how many extra alarms a unit gets while it waits, so only their growth counts.
    const fewer = measure === 'alarms' || perLarge >= perSmall / 1.2
    assert.ok(perLarge <= perSmall * 1.2 && fewer, `${perLarge} ${measure} for each unit at 1,000 units, ${perSmall} at 100 units`)
  }
})
