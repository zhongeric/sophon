import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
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
