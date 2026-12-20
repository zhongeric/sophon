import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { coalescedRanges, journal, restore, snapshot } from '../src/node/replay-store.ts'
import { tempDir } from './support/temp.ts'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')

test('a stale writer cannot publish, and a receipt survives restart', (t) => {
  const path = join(tempDir(t, 'replay-'), 'state.sqlite')
  const db = journal(DatabaseSync, path, 8 << 20, sha)
  const key = sha('key')
  const decision = { action: 'test', key }
  const result = { source: sha('source'), output: sha('value'), status: 'complete', validated: true }
  try {
    assert.ok(db.claim('a', 'one', 10, 0))
    assert.equal(db.claim('a', 'two', 10, 5), false)
    assert.ok(db.claim('a', 'three', 10, 11))
    assert.throws(() => db.finish('a', 'one', 'u', decision, result, 12), /stale/)
    assert.throws(() => db.finish('a', 'three', 'u', decision, result, 12, undefined, 'bad'), /mismatch/)
    assert.equal(db.receipt(key), null)
    db.finish('a', 'three', 'u', decision, result, 13, undefined, 'value')
  } finally {
    db.close()
  }
  const saved = journal(DatabaseSync, path, 8 << 20, sha, true)
  try {
    assert.deepEqual(saved.receipt(key), result)
    assert.equal(saved.get(result.output), 'value')
    assert.equal(saved.history('a').length, 1)
    assert.deepEqual(saved.history('a', 1), [])
  } finally {
    saved.close()
  }
})

test('overlapping requests share one read but verify each slice', async () => {
  const db = journal(DatabaseSync, ':memory:', 8 << 20, sha)
  const data = 'abcdef'
  const read = coalescedRanges<string>(db, sha, s => s, s => s, async () => {})
  let calls = 0
  const request = async (_: string, first: number, last: number) => {
    calls++
    return { status: 206, range: `bytes ${first}-${last}/6`, body: data.slice(first, last + 1) }
  }
  const spec = (first: number, last: number) => ({
    source: 'object', revision: 'v1', total: data.length, first, last,
    digest: sha(data.slice(first, last + 1)), mirrors: ['test'],
  })
  try {
    const batch = () => Promise.all([read(spec(0, 3), request), read(spec(2, 5), request)])
    assert.deepEqual(await batch(), ['abcd', 'cdef'])
    assert.deepEqual(await batch(), ['abcd', 'cdef'])
    assert.equal(calls, 1)
    await assert.rejects(read({ ...spec(0, 3), digest: sha('wrong') }, request), /integrity/)
  } finally {
    db.close()
  }
})

test('an incremental snapshot needs the prior objects and detects corruption', () => {
  const a = snapshot({ x: 'initial' }, sha)
  const b = snapshot({ y: 'initial', z: 'changed' }, sha, a.objects)
  assert.equal(b.used, 7)
  assert.throws(() => restore(b, b.root, sha), /object/)
  assert.equal(restore(b, b.root, sha, a.objects).y, 'initial')
  a.objects[sha('initial')] = 'other'
  assert.throws(() => restore(b, b.root, sha, a.objects), /object/)
})
