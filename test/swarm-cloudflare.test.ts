import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { startWorker, until } from './support/wrangler.ts'

/**
 * The Worker of test/support/swarm-objects.wrangler.jsonc: the swarm engine in one Durable Object for each unit, with
 * the scripted turns of treeScript (test/support/swarm-script.ts), a job pool where each command passes, and blobs in
 * its R2 binding. With LOSE_FIRST_ANSWER=true, the first answer of each delivery between objects is lost.
 *
 * - POST /start with { run, plans, builds } starts the run `run` of treeScript(plans, builds). It answers { accepted: true }.
 * - POST /views with { run, ids } gives a SwarmView for each object ID of the run, for example 'run', 'r' or 'r.1.2'.
 * - An error gives HTTP 500 with its message.
 */
let worker: Awaited<ReturnType<typeof startWorker>>

/**
 * One object of a run: the deliveries that it got, the rows of its ledger log, its pending messages, its alarm calls,
 * the state of its unit record (null for 'run' and for an object with no record), the status of the end of the run
 * (only on 'run', else null), and the paths of its union (null when it has no union).
 */
type SwarmView = { requests: number; rows: number; pending: number; alarms: number; state: string | null; end: string | null; union: string[] | null }

const call = async (method: string, body: unknown) => {
  const response = await fetch(`${worker.url}/${method}`, { body: JSON.stringify(body), headers: { 'content-type': 'application/json' }, method: 'POST' })
  assert.equal(response.status, 200, `${await response.clone().text()}\nworker:\n${worker.output().slice(-4000)}`)
  return response.json()
}

const range = (count: number) => Array.from({ length: count }, (_, index) => index + 1)

/** The object IDs of a run of treeScript(plans, builds): runObject, the root, its plan units and their build units. */
const objectIds = (plans: number, builds: number) => ['run', 'r', ...range(plans).flatMap((plan) => [`r.${plan}`, ...range(builds).map((build) => `r.${plan}.${build}`)])]

/** The view of each object, 100 objects in each request. */
async function views(run: string, ids: string[]): Promise<Map<string, SwarmView>> {
  const result = new Map<string, SwarmView>()
  for (let start = 0; start < ids.length; start += 100) {
    const batch = ids.slice(start, start + 100)
    const list = (await call('views', { run, ids: batch })) as SwarmView[]
    batch.forEach((id, index) => result.set(id, list[index]!))
  }
  return result
}

/** Starts a run, waits until runObject has the end of the root and no message is pending, and gives the view of each object. */
async function runTree(run: string, plans: number, builds: number): Promise<Map<string, SwarmView>> {
  assert.deepEqual(await call('start', { run, plans, builds }), { accepted: true })
  await until(
    async () => {
      const [view] = (await call('views', { run, ids: ['run'] })) as SwarmView[]
      return view?.end ?? undefined
    },
    480_000,
    () => `the run ${run} did not end\nworker:\n${worker.output().slice(-4000)}`,
  )
  const ids = objectIds(plans, builds)
  // The last delivery can wait for the retry of its lost answer after the run has its end.
  return until(
    async () => {
      const all = await views(run, ids)
      return [...all.values()].every((view) => view.pending === 0) ? all : undefined
    },
    60_000,
    () => `messages of the run ${run} stayed pending`,
  )
}

before(async () => {
  worker = await startWorker({ LOSE_FIRST_ANSWER: 'true' }, { config: 'test/support/swarm-objects.wrangler.jsonc' })
})

after(async () => {
  await worker?.stop()
})

test('on Cloudflare, the swarm engine runs a scripted tree in one Durable Object for each unit with faults, its root ends done with one file for each build unit, and the cost of each unit stays the same at 100 and 1,000 units', { timeout: 1_200_000 }, async () => {
  const runs: { requests: number; rows: number; alarms: number }[] = []
  // Each plan unit has 32 build units in both runs, so only the size of the tree changes.
  for (const [run, plans, builds] of [['swarm-small', 3, 32], ['swarm-large', 30, 32]] as const) {
    const all = await runTree(run, plans, builds)
    const units = 1 + plans + plans * builds
    assert.equal(all.size, units + 1)
    assert.equal(all.get('run')?.end, 'done', `the run ${run} ended ${all.get('run')?.end}`)
    const union = all.get('r')?.union ?? []
    assert.equal(union.length, plans * builds, `the union of the root of ${run} has ${union.length} files`)
    assert.deepEqual(union.filter((path) => !/^src\/p\d+\/f\d+\.ts$/.test(path)), [])
    assert.deepEqual(objectIds(plans, builds).filter((id) => id !== 'run' && !all.get(id)?.state), [], `units of ${run} with no record`)
    const sum = (measure: 'requests' | 'rows' | 'alarms') => [...all.values()].reduce((total, view) => total + view[measure], 0)
    // Each unit gets its start message two times: the fault loses the answer of the first delivery.
    assert.ok(sum('requests') >= 2 * units, `${sum('requests')} requests for ${units} units`)
    runs.push({ requests: sum('requests') / units, rows: sum('rows') / units, alarms: sum('alarms') / units })
  }
  const [small, large] = runs
  for (const measure of ['requests', 'rows', 'alarms'] as const) {
    const [perSmall, perLarge] = [small![measure], large![measure]]
    const line = `${perLarge.toFixed(2)} ${measure} for each unit at 991 units, ${perSmall.toFixed(2)} at 100 units`
    console.log(line)
    // The timers decide how many extra alarms a unit gets while it waits, so only their growth counts.
    const fewer = measure === 'alarms' || perLarge >= perSmall / 1.2
    assert.ok(perLarge <= perSmall * 1.2 && fewer, line)
  }
})
