import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  search, verifyRelayCheckpoint, type RelayCheckpoint, type RelayJournal, type SearchHost, type SearchPlan,
} from '../src/core/research-relay.ts'

const plan: SearchPlan = {
  base: '0', reference: 0, margin: 1, width: 2, waves: 4, policy: 'fixed',
  confirmations: 2, budget: 200, costs: { proposal: 2, screen: 1, replay: 1, confirmation: 3 },
}
const host: SearchHost = {
  async propose({ base, slot }) { return { artifact: String(Number(base) + slot + 1) } },
  async screen(artifact) { return Number(artifact) },
  async confirm(artifact) { return [Number(artifact), Number(artifact)] },
}

test('shared, isolated and periodic workers see only their own parent and numeric goal between exchanges', async () => {
  const seen: unknown[] = []
  const recording: SearchHost = {
    ...host,
    async propose(request) {
      seen.push({ ...request })
      const proposal = await host.propose(request)
      request.base = 'changed'
      return proposal
    },
  }
  const shared = await search(plan, host)
  const isolated = await search({ ...plan, sharing: 'isolated' }, recording)
  const periodic = await search({ ...plan, sharing: 'periodic', shareEvery: 2 }, host)
  assert.deepEqual(shared.trials.map(t => t.base), ['0', '0', '2', '2', '4', '4', '6', '6'])
  assert.deepEqual(isolated.trials.map(t => t.base), ['0', '0', '1', '2', '2', '4', '3', '6'])
  assert.deepEqual(periodic.trials.map(t => t.base), ['0', '0', '1', '2', '4', '4', '5', '6'])
  assert.equal(periodic.stats.exchanges, 2)
  assert.deepEqual(seen, isolated.trials.map(({ wave, slot, base, target }) => ({ wave, slot, base, target })))
  assert.deepEqual(isolated.trials.map(t => t.target), [1, 2, 2, 4, 3, 6, 4, 8])
  assert.equal(isolated.verified, '8')
})

const transfer: SearchHost = {
  ...host,
  async propose(request) { return { ...await host.propose(request), technique: 'add' } },
  async replay(_, base) { return String(Number(base) + 1) },
}

test('only a sharing wave can transfer a technique', async () => {
  const bases = ['10', '20']
  const isolated = await search({ ...plan, sharing: 'isolated' }, transfer, bases)
  assert.deepEqual(isolated.transfers, [])
  assert.ok(isolated.trials.every(t => t.source === 'proposal'))
  const periodic = await search({ ...plan, sharing: 'periodic', shareEvery: 2 }, transfer, bases)
  assert.equal(periodic.transfers.length, 1)
  assert.deepEqual(periodic.trials.filter(t => t.source === 'replay').map(t => t.wave), [1, 3])
})

test('reserve the narrow finish and both independent checks before starting any transfer work', async () => {
  const result = await search({ ...plan, width: 4, budget: 24, narrow: true }, transfer, ['10', '20'])
  assert.deepEqual(result.widths, [3, 1])
  assert.equal(result.stop, 'budget')
  assert.equal(result.spent, 24)
  assert.equal(result.confirmations.length, 2)
  assert.equal(result.transfers.length, 0)
  assert.deepEqual((await search({ ...plan, policy: 'adaptive', narrow: false, waves: 1 }, host)).widths, [2])
})

test('charged credits match delivered work with transfers, cache hits and partial waves', async () => {
  for (const budget of [15, 17, 22, 37, 48, 63, 100]) {
    let billed = 0
    const observed: SearchHost = {
      async propose(request) {
        billed += plan.costs.proposal
        return transfer.propose(request)
      },
      async screen(artifact) {
        billed += plan.costs.screen
        return transfer.screen(artifact)
      },
      async replay(name, base) {
        billed += plan.costs.replay
        return transfer.replay!(name, base)
      },
      async confirm(artifact, key) {
        billed += plan.costs.confirmation
        return transfer.confirm(artifact, key)
      },
    }
    const result = await search({ ...plan, budget, cache: true, narrow: true }, observed, ['10', '20'])
    assert.equal(billed, result.spent)
    assert.ok(billed <= budget)
    assert.ok(result.confirmations.every(c => c.checks.length === 2))
  }
})

test('a plateau can start fresh while keeping the best candidate, or end search early', async () => {
  const result = await search({ ...plan, waves: 10, patience: 1, restarts: 1, policy: 'serial' }, {
    ...host, async propose() { return { artifact: '5' } },
  })
  assert.deepEqual(result.trials.map(t => t.base), ['0', '5', '0', '5'])
  assert.equal(result.stats.restarts, 1)
  assert.equal(result.stop, 'plateau')
  assert.equal(result.exploratory, '5')
  assert.equal(result.verified, '5')
  assert.equal(result.confirmations[0]!.confidence, 0.975)
  const invalid = await search({ ...plan, patience: 1 }, { ...host, async screen() { return NaN } })
  assert.equal(invalid.widths.length, plan.waves)
  assert.equal(invalid.stop, 'waves')
  assert.equal(invalid.verified, null)
})

test('opt-in caching joins simultaneous deterministic screens, releases credits and leaves confirmation fresh', async () => {
  let screens = 0
  let checks = 0
  const same: SearchHost = {
    async propose() { return { artifact: '7' } },
    async screen() {
      screens++
      return 7
    },
    async confirm() {
      checks++
      return [7, 7]
    },
  }
  const cached = await search({ ...plan, cache: true }, same)
  assert.equal(screens, 1)
  assert.equal(checks, 2)
  assert.equal(cached.stats.cacheHits, 7)
  assert.equal(cached.stats.savedCredits, 7)
  assert.equal(cached.trials.filter(t => t.cached).length, 7)
  assert.equal(cached.spent, 23)
  const uncached = await search(plan, same)
  assert.equal(screens, 9)
  assert.equal(checks, 4)
  assert.equal(uncached.spent, 30)
  const retry = await search({ ...plan, cache: true }, {
    ...same, async screen() { return ++screens === 10 ? NaN : 7 },
  })
  assert.equal(retry.stats.screens, 2)
  assert.equal(retry.verified, '7')
})

test('tied scores use dispatch order, malformed confirmation and private errors cannot validate a result', async () => {
  let release!: () => void
  const second = new Promise<void>(resolve => { release = resolve })
  const result = await search({ ...plan, waves: 1 }, {
    async propose({ slot }) {
      if (slot) release()
      else await second
      return { artifact: String(slot + 1) }
    },
    async screen() { return 5 },
    async confirm(_, key) {
      if (key.endsWith('-0')) throw new Error('holdout-secret')
      return '55' as unknown as number[]
    },
  })
  assert.equal(result.exploratory, '1')
  assert.equal(result.confirmations[0]!.artifact, '1')
  assert.equal(result.verified, null)
  assert.ok(result.confirmations.every(row => row.checks.every(check => check.error && !check.passed)))
  assert.ok(!JSON.stringify(result).includes('holdout-secret'))
  const failed = await search(plan, { ...host, async screen() { throw new Error('private data path') } })
  assert.ok(!JSON.stringify(failed).includes('private data path'))
  assert.equal(failed.verified, null)
})

function journal() {
  let saved: RelayCheckpoint | undefined
  const store: RelayJournal = {
    identity: 'fixture-1',
    async load() { return saved },
    async save(next) { saved = JSON.parse(JSON.stringify(next)) },
  }
  return store
}

// Lose only the reply, after the adapter has actually used the reservation.
function interrupt(store: RelayJournal, operation: NonNullable<RelayCheckpoint['pending']>['kind']): RelayJournal {
  return {
    ...store,
    async save(next) {
      if ((await store.load())?.pending?.kind === operation && !next.pending) throw new Error('connection lost')
      await store.save(next)
    },
  }
}

test('a failed reservation dispatches nothing and a durable wave resumes with its cached screen', async () => {
  const store = journal()
  let proposals = 0
  let screens = 0
  const observed: SearchHost = {
    ...host,
    async propose() {
      proposals++
      return { artifact: '7' }
    },
    async screen() {
      screens++
      return 7
    },
  }
  const cached = { ...plan, cache: true }
  await assert.rejects(search(cached, observed, [], {
    ...store, async save() { throw new Error('disk full') },
  }), /disk full/)
  assert.equal(proposals, 0)
  await assert.rejects(search(cached, observed, [], {
    ...store,
    async save(next) {
      await store.save(next)
      if (!next.pending) throw new Error('shutdown')
    },
  }), /shutdown/)
  const resumed = await search(cached, observed, [], store)
  assert.equal(screens, 1)
  assert.equal(proposals, 8)
  assert.deepEqual(resumed, await search(cached, observed))
})

test('a lost confirmation is charged, cannot be reopened and never sends data back to search', async () => {
  const store = journal()
  const batches: string[] = []
  let late = false
  const observed: SearchHost = {
    ...host,
    async propose(request) {
      if (batches.length) late = true
      return host.propose(request)
    },
    async confirm(artifact, key) {
      batches.push(key)
      return host.confirm(artifact, key)
    },
  }
  await assert.rejects(search(plan, observed, [], interrupt(store, 'confirmation')), /connection lost/)
  assert.equal((await store.load())!.phase, 'confirm')
  const resumed = await search(plan, observed, [], store)
  assert.equal(resumed.spent, 36)
  assert.equal(resumed.stats.interrupted, 1)
  assert.equal(resumed.confirmations[0]!.passed, false)
  assert.equal(resumed.confirmations[0]!.checks[0]!.error?.includes('interrupted'), true)
  assert.equal(resumed.verified, '7')
  assert.equal((await store.load())!.phase, 'done')
  assert.deepEqual(await search(plan, observed, [], store), resumed)
  assert.equal(late, false)
  assert.equal(batches.length, 4)
  assert.equal(new Set(batches).size, 4)
})

test('an interrupted wave retains the reservation and does not repeat any slots', async () => {
  const store = journal()
  const calls: string[] = []
  const observed: SearchHost = {
    ...host,
    async propose(request) {
      calls.push(request.wave + '/' + request.slot)
      return host.propose(request)
    },
  }
  await assert.rejects(search(plan, observed, [], interrupt(store, 'wave')), /connection lost/)
  const resumed = await search(plan, observed, [], store)
  assert.equal(resumed.spent, 36)
  assert.ok(resumed.trials.slice(0, 2).every(t => t.error && !t.score))
  assert.equal(new Set(calls).size, 8)
  assert.equal(calls.length, 8)
  assert.equal(resumed.verified, '6')
})

test('an interrupted transfer or replay cannot run again in the same wave', async () => {
  for (const kind of ['transfer', 'replay'] as const) {
    const store = journal()
    const bases = ['10', '20']
    const short = { ...plan, waves: 1 }
    let calls = 0
    const observed = {
      ...transfer,
      async replay(name: string, base: string) {
        calls++
        return transfer.replay!(name, base)
      },
    }
    await assert.rejects(search(short, observed, bases, interrupt(store, kind)), /connection lost/)
    const resumed = await search(short, observed, bases, store)
    assert.equal(resumed.stats.interrupted, 1)
    assert.equal(resumed.transfers.length, 1)
    assert.equal(resumed.transfers[0]!.accepted, kind === 'replay')
    assert.equal(calls, kind === 'replay' ? 3 : 2)
    assert.equal(resumed.spent, kind === 'replay' ? 26 : 24)
  }
})

test('a snapshot binds the plan, transfer bases and environment before work or export', async () => {
  const store = journal()
  const bases = ['10', '20']
  const result = await search(plan, host, bases, store)
  const saved = (await store.load())!
  await verifyRelayCheckpoint(saved, plan, bases, store.identity)
  await assert.rejects(search({ ...plan, margin: 2 }, host, bases, store), /does not match/)
  await assert.rejects(search(plan, host, [...bases].reverse(), store), /does not match/)
  await assert.rejects(search(plan, host, bases, { ...store, identity: 'other evaluator' }), /does not match/)
  saved.result.verified = 'forged'
  assert.notEqual(result.verified, 'forged')
  await assert.rejects(verifyRelayCheckpoint(saved, plan, bases, store.identity), /integrity/)
  await assert.rejects(search(plan, host, bases, store), /integrity/)
})

test('reject invalid policy settings and an unrepresentable margin before dispatch', async () => {
  const cases: Partial<SearchPlan>[] = [
    { sharing: 'periodic' }, { sharing: 'isolated', shareEvery: 2 }, { sharing: 'periodic', shareEvery: 0 },
    { patience: 0 }, { patience: 1.5 }, { restarts: 1 }, { restarts: -1 }, { reference: 1e300 },
    { cache: 'true' as unknown as boolean }, { narrow: 1 as unknown as boolean },
  ]
  for (const invalid of cases) await assert.rejects(search({ ...plan, ...invalid }, host))
})
