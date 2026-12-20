import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { artifactId } from '../src/core/artifacts.ts'
import type { JobPool, Overlay } from '../src/core/overlay.ts'
import { objectLedger } from '../src/core/unit-objects.ts'
import { checkStackSize, deliverStack, stackSummary, type DraftPart, type SwarmStack } from '../src/core/workflows/swarm/delivery.ts'
import { treeRevision } from '../src/core/workflows/swarm/evidence.ts'
import { keys, type ChildEntry } from '../src/core/workflows/swarm/types.ts'
import { git } from '../src/node/git.ts'
import { nodeSwarmStack } from '../src/node/swarm-delivery.ts'
import { memoryLedger } from './support/ledger.ts'
import { memoryData } from './support/research.ts'
import { childEntry, fakeServices, record, report, unitOf } from './support/swarm-objects.ts'
import { passingPool } from './support/swarm-script.ts'
import { tempDir, type TempOwner } from './support/temp.ts'

async function fixture(base = 'base') {
  const ledger = memoryLedger()
  const input = { ...fakeServices().input, base }
  const objects = { ledger: (id: string) => objectLedger(ledger, id) }
  const root = objects.ledger('r')
  const blobs = memoryData()
  const make = async (name: string): Promise<Overlay> => {
    const bytes = new TextEncoder().encode('contents of ' + name)
    return { [name]: { blob: await blobs.put(bytes), mode: 0o644, size: bytes.length } }
  }
  const done = report('done')
  const finished = { state: 'idle' as const, reports: [done] }
  const interfaces = await make('shared.ts')
  const unit = unitOf('r', 'plan', [''])
  root.put(keys.record, record(unit, { ...finished, frozen: ['shared.ts'] }))
  root.put(keys.overlay, interfaces)
  root.put(keys.children, ['r.1', 'r.2', 'r.3'])
  const union = { ...interfaces }
  const results: Record<string, string> = { r: 'pass' }
  for (const id of ['r.1', 'r.2']) {
    const path = 'src/' + id + '.ts'
    const child = unitOf(id)
    if (id === 'r.2') child.oracle = { commands: ['tests'], files: ['test/second.test.ts'], base: 'passes' }
    const changes = await make(path)
    root.put(keys.child(id), childEntry(child, { state: 'idle', active: false, last: done, union: changes }))
    objects.ledger(id).put(keys.record, record(child, finished))
    objects.ledger(id).put(keys.overlay, changes)
    Object.assign(union, changes)
    results[id] = 'pass'
  }
  root.put(keys.child('r.3'), childEntry(unitOf('r.3'), { state: 'ended', ended: 'replaced' }))
  root.put(keys.union, union)
  root.put(keys.assembled, { revision: await treeRevision(base, [union]), results })
  const published: DraftPart[] = []
  const stack: SwarmStack = {
    prepare: async () => ({ target: base }),
    async publish(draft) {
      published.push(draft)
      return { number: published.length, url: 'https://example.org/' + published.length, head: 'sha' + published.length }
    },
  }
  let text = ''
  const files = {
    write(name: string, data: string) {
      assert.equal(name, 'swarm-delivery.json')
      text = data
    },
    append() {},
    exists: () => false,
  }
  const run = { input, jobs: passingPool, objects, platform: { ledger, files, stack, blobs } }
  return { run, root, ledger, results, union, blobs, published, output: () => JSON.parse(text),
    deliver: () => deliverStack(run, 'New API', 'Reviewed by the build team.') }
}

test('SD11 puts the interfaces first, checks each prefix with its owners and records a reproducible manifest', async () => {
  const { run, published, deliver, output, ledger } = await fixture()
  const commands: string[] = []
  run.jobs = { ...passingPool, async run(layers, jobs) {
    commands.push(Object.keys(layers[0]!).length + ' ' + jobs[0]!.name)
    return passingPool.run(layers, jobs)
  } }
  const target = await deliver()
  assert.equal(target.number, 3)
  assert.deepEqual(commands, ['1 check:typecheck', '2 check:typecheck', '3 check:typecheck', '3 tests'])
  assert.deepEqual(published.map(d => Object.keys(d.changes)), [['shared.ts'], ['src/r.1.ts'], ['src/r.2.ts']])
  assert.deepEqual(published.map(d => d.baseRef), ['main', published[0]!.branch, published[1]!.branch])
  assert.ok(published.every(d => d.body.includes('Reviewed by the build team.')))
  const { manifest, sha256 } = output()
  assert.equal(sha256, await artifactId(new TextEncoder().encode(JSON.stringify(manifest))))
  assert.deepEqual(manifest.parts.map((p: { checkedOwners: number }) => p.checkedOwners), [1, 2, 3])
  assert.match(stackSummary(ledger), /example.org\/3/)
  await deliver()
  assert.equal(published.length, 3)
  assert.equal(output().sha256, sha256)
})

test('SG9 joins a failing prefix and never publishes a failing full stack or missing result', async () => {
  const failed = (from: number): JobPool => ({ ...passingPool, async run(layers, jobs) {
    return Object.keys(layers[0]!).length !== from ? passingPool.run(layers, jobs) :
      jobs.map(job => ({ ...job, status: 'fail', exit_code: 1, output: 'Needs the second subtree.' }))
  } })
  const one = await fixture()
  one.run.jobs = failed(2)
  await one.deliver()
  assert.deepEqual(one.output().manifest.parts[1].groups, ['r.1', 'r.2'])
  assert.match(one.published[1]!.body, /Through r.1 r failed check:typecheck/)
  const two = await fixture()
  two.run.jobs = failed(3)
  await assert.rejects(two.deliver, /complete stack fails/)
  two.run.jobs = { ...passingPool, run: async () => [] }
  await assert.rejects(two.deliver, /No reliable result/)
  assert.equal(two.published.length, 0)
})

test('SG7 and ownership checks stop an oversized, incomplete or displaced subtree before any draft', async () => {
  checkStackSize('r.1', 3000)
  const { run, root, results, union, published, deliver } = await fixture()
  const key = keys.child('r.1')
  const entry = root.get<ChildEntry>(key)!
  root.put(key, { ...entry, union: Object.fromEntries(Array.from({ length: 3001 }, (_, n) => ['f' + n, null])) })
  await assert.rejects(deliver, /3000 files/)
  root.put(key, entry)
  root.put(keys.assembled, { revision: await treeRevision(run.input.base, [union]), results: { ...results, 'r.1': 'failed' } })
  await assert.rejects(deliver, /Missing passing owner/)
  root.put(keys.assembled, { revision: await treeRevision(run.input.base, [union]), results })
  run.objects.ledger('r.1').put(keys.overlay, {})
  await assert.rejects(deliver, /Mismatched owner/)
  assert.equal(published.length, 0)
})

test('partial publication locks the plan and blocks a different target on resume', async () => {
  const { run, deliver, published, output } = await fixture()
  const open = run.platform.stack.publish
  run.platform.stack.publish = async draft => {
    if (draft.previous) throw new Error('interrupted')
    return open(draft)
  }
  await assert.rejects(deliver, /interrupted/)
  assert.equal(output().published.length, 1)
  run.platform.stack.publish = open
  run.platform.stack.prepare = async () => ({ target: 'advanced', jobs: passingPool })
  await assert.rejects(deliver, /plan changed/)
  assert.equal(published.length, 1)
})

async function repository(t: TempOwner) {
  const dir = tempDir(t, 'swarm-delivery-')
  const repo = join(dir, 'repo')
  const origin = join(dir, 'origin.git')
  await git(dir, 'init', '--bare', '-b', 'main', origin)
  await git(dir, 'init', '-b', 'main', repo)
  const local = (...args: string[]) => git(repo, ...args).then(s => s.trim())
  await local('config', 'user.name', 'Test')
  await local('config', 'user.email', 'test@example.org')
  await local('config', 'commit.gpgsign', 'false')
  await local('remote', 'add', 'origin', origin)
  const advance = async (path: string) => {
    await writeFile(join(repo, path), 'base change')
    await local('add', '--', path)
    await local('commit', '-m', 'base changes')
    await local('push', 'origin', 'main')
    return local('rev-parse', 'HEAD')
  }
  const base = await advance('original')
  return { base, repo, origin, advance, local }
}

test('SG10 and D16 merge upstream locally, recheck the new base and recover the same stack after a lost PR response', async t => {
  const { base, repo, origin, advance, local } = await repository(t)
  const { run, blobs, ledger, deliver, output } = await fixture(base)
  const target = await advance('dependency.lock')
  const refs = new Map<string, { number: number; url: string }>()
  const checks: number[] = []
  let lost = true
  run.jobs = { ...passingPool, run: async () => { throw new Error('Used the old job pool') } }
  run.platform.stack = nodeSwarmStack({ repo, blobs, ledger,
    pool(checked) {
      assert.equal(checked, target)
      return { ...passingPool, async run(layers, commands) {
        checks.push(Object.keys(layers[0]!).length)
        return passingPool.run(layers, commands)
      } }
    },
    pulls(baseRef) {
      return { async open({ head }) {
        const existing = refs.get(head)
        if (existing) return existing
        assert.equal(baseRef, [...refs.keys()].at(-1) ?? 'main')
        const pr = { number: refs.size + 1, url: 'https://example.org/' + head }
        refs.set(head, pr)
        if (lost && refs.size === 2) {
          lost = false
          throw new Error('lost response')
        }
        return pr
      } }
    },
  })
  await assert.rejects(deliver, /lost response/)
  assert.deepEqual(checks, [1, 2, 3, 3])
  const key = output().sha256
  assert.equal(output().published.length, 1)
  const branches = [...refs.keys()]
  const before = await local('rev-parse', branches[1]!)
  assert.equal((await deliver()).number, 3)
  assert.equal(await local('rev-parse', branches[1]!), before)
  assert.equal(output().sha256, key)
  const [first, second, third] = output().published
  const parents = (id: string) => local('show', '--no-patch', '--format=%P', id)
  const [original, merged] = (await parents(first.head)).split(' ')
  assert.equal(merged, target)
  assert.equal(await parents(original!), base)
  assert.equal(await parents(second.head), first.head)
  assert.equal(await parents(third.head), second.head)
  assert.equal((await git(origin, 'show', third.head + ':dependency.lock')).trim(), 'base change')
  assert.equal((await git(origin, 'show', third.head + ':src/r.2.ts')).trim(), 'contents of src/r.2.ts')
  assert.equal(await local('rev-parse', 'main'), target)
  assert.equal((await git(origin, 'rev-parse', 'main')).trim(), target)
  assert.equal(await local('status', '--porcelain'), '')
  assert.equal(refs.size, 3)
})

test('SG10 rejects moved config or oracle paths, a corrupted blob and an unrelated existing branch', async t => {
  const { base, repo, advance, local } = await repository(t)
  const { run, blobs, ledger, deliver, union } = await fixture(base)
  const stack = nodeSwarmStack({ repo, blobs, ledger, pool: () => passingPool,
    pulls: () => ({ open: async () => { throw new Error('unexpected publication') } }),
  })
  run.platform.stack = stack
  const blob = union['shared.ts']!.blob
  const bytes = blobs.objects.get(blob)!
  blobs.objects.set(blob, new Uint8Array(bytes.length))
  await assert.rejects(deliver, /Missing or corrupt blob/)
  blobs.objects.set(blob, bytes)
  await local('branch', 'factory/swarm-test-part-001', base)
  await assert.rejects(deliver, /already exists/)
  await advance('.agent-factory.json')
  await assert.rejects(deliver, /config or oracle path/)
  await advance('oracle.ts')
  await assert.rejects(stack.prepare({ base, baseRef: 'main', protectedPaths: ['oracle.ts'] }), /oracle.ts/)
})
