import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileLedger, sqliteLedger, swarmLedger } from '../src/node/ledger.ts'
import { heapAfterGc } from './support/heap.ts'
import { memoryLedger } from './support/ledger.ts'
import { tempDir, type TempOwner } from './support/temp.ts'

test('the file ledger appends each put to the log beside it, also after a resume, and the file keeps the last values', (t) => {
  const dir = tempDir(t, 'factory-ledger-')
  const first = fileLedger(join(dir, 'state.json'))
  first.put('attempts', 1)
  first.put('step:intake', { result: 'a' })
  const resumed = fileLedger(join(dir, 'state.json'))
  resumed.put('attempts', 2)
  assert.equal(resumed.get('attempts'), 2)
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')), { attempts: 2, 'step:intake': { result: 'a' } })
  const log = readFileSync(join(dir, 'state.log.jsonl'), 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line))
  assert.deepEqual(log, [
    { key: 'attempts', value: 1 },
    { key: 'step:intake', value: { result: 'a' } },
    { key: 'attempts', value: 2 },
  ])
})

test('the file ledger writes a small state to the file at each put', (t) => {
  const path = join(tempDir(t, 'factory-ledger-'), 'state.json')
  const ledger = fileLedger(path)
  for (let count = 1; count <= 3; count += 1) {
    ledger.put('count', count)
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { count })
  }
})

test('the file ledger writes a large state to the file at most one time in each second, and the log keeps each put', async (t) => {
  const dir = tempDir(t, 'factory-ledger-')
  const path = join(dir, 'state.json')
  const ledger = fileLedger(path)
  const big = 'x'.repeat(1_100_000)
  ledger.put('count', 0)
  ledger.put('big', big)
  for (let count = 1; count <= 20; count += 1) ledger.put('count', count)
  assert.equal(ledger.get('count'), 20)
  assert.notEqual(JSON.parse(readFileSync(path, 'utf8')).count, 20)
  const log = readFileSync(join(dir, 'state.log.jsonl'), 'utf8').trimEnd().split('\n')
  assert.equal(log.length, 22)
  assert.deepEqual(JSON.parse(log.at(-1)!), { key: 'count', value: 20 })
  assert.equal(fileLedger(path).get('count'), 20)
  await new Promise((resolve) => setTimeout(resolve, 1_500))
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { count: 20, big })
})

test('a new file ledger applies each line of the log over an old file, and reads the file only when it has no log', (t) => {
  const dir = tempDir(t, 'factory-ledger-')
  const path = join(dir, 'state.json')
  writeFileSync(path, JSON.stringify({ attempts: 1, input: 'ask' }))
  const lines = [
    { key: 'attempts', value: 1 },
    { key: 'step:intake', value: { result: 'a' } },
    { key: 'attempts', value: 2 },
    { key: 'attempts', value: 3 },
  ]
  writeFileSync(join(dir, 'state.log.jsonl'), lines.map((line) => `${JSON.stringify(line)}\n`).join(''))
  const resumed = fileLedger(path)
  assert.equal(resumed.get('attempts'), 3)
  assert.deepEqual(resumed.get('step:intake'), { result: 'a' })
  assert.equal(resumed.get('input'), 'ask')
  const other = join(dir, 'other.json')
  writeFileSync(other, JSON.stringify({ attempts: 7 }))
  assert.equal(fileLedger(other).get('attempts'), 7)
})

test('the memory ledger starts with the start entries, keeps a copy at each put and gives a new copy at each get', () => {
  const start = { attempts: 1, 'step:intake': { result: ['a'] } }
  const ledger = memoryLedger(start)
  start['step:intake'].result.push('b')
  assert.deepEqual(ledger.get('step:intake'), { result: ['a'] })
  const value = { result: ['c'] }
  ledger.put('step:plan', value)
  value.result.push('d')
  const got = ledger.get<{ result: string[] }>('step:plan')
  assert.deepEqual(got, { result: ['c'] })
  got?.result.push('e')
  assert.deepEqual(ledger.get('step:plan'), { result: ['c'] })
  assert.notEqual(ledger.get('step:plan'), ledger.get('step:plan'))
  assert.equal(ledger.get('missing'), undefined)
  assert.deepEqual([...ledger.entries.keys()], ['attempts', 'step:intake', 'step:plan'])
  assert.equal(ledger.entries.get('attempts'), 1)
})

const sqlitePaths = (t: TempOwner) => {
  const dir = tempDir(t, 'factory-ledger-')
  return { path: join(dir, 'state.sqlite'), view: join(dir, 'state.json') }
}

test('a new SQLite ledger on the same file gives the same values, and a get gives a new copy', (t) => {
  const { path, view } = sqlitePaths(t)
  const first = sqliteLedger(path, { view })
  first.put('attempts', 1)
  const value = { result: ['a'] }
  first.put('step:intake', value)
  value.result.push('b')
  first.put('attempts', 2)
  const got = first.get<{ result: string[] }>('step:intake')
  assert.deepEqual(got, { result: ['a'] })
  got?.result.push('c')
  assert.deepEqual(first.get('step:intake'), { result: ['a'] })
  assert.equal(first.get('missing'), undefined)
  first.close()
  const second = sqliteLedger(path, { view })
  assert.equal(second.get('attempts'), 2)
  assert.deepEqual(second.get('step:intake'), { result: ['a'] })
  assert.equal(second.get('missing'), undefined)
  second.put('attempts', 3)
  second.close()
  const third = sqliteLedger(path, { view })
  assert.equal(third.get('attempts'), 3)
  third.close()
})

test('the SQLite ledger keeps each put in the table puts, also after a resume, and the last value of each key in the table state', (t) => {
  const { path, view } = sqlitePaths(t)
  const first = sqliteLedger(path, { view })
  first.put('attempts', 1)
  first.put('step:intake', { result: 'a' })
  first.close()
  const resumed = sqliteLedger(path, { view })
  resumed.put('attempts', 2)
  resumed.close()
  const db = new DatabaseSync(path, { readOnly: true })
  const rows = (query: string) => db.prepare(query).all().map((row) => ({ key: String(row.key), value: JSON.parse(String(row.value)) as unknown }))
  assert.deepEqual(rows('SELECT key, value FROM puts ORDER BY rowid'), [
    { key: 'attempts', value: 1 },
    { key: 'step:intake', value: { result: 'a' } },
    { key: 'attempts', value: 2 },
  ])
  assert.deepEqual(rows('SELECT key, value FROM state ORDER BY key'), [
    { key: 'attempts', value: 2 },
    { key: 'step:intake', value: { result: 'a' } },
  ])
  db.close()
})

test('the SQLite ledger writes the view at most one time in each second while the state is under 1 MB, then stops and logs one line with the path of the store', async (t) => {
  const { path, view } = sqlitePaths(t)
  const lines: string[] = []
  const ledger = sqliteLedger(path, { view, log: (line) => lines.push(line) })
  ledger.put('count', 1)
  assert.deepEqual(JSON.parse(readFileSync(view, 'utf8')), { count: 1 })
  ledger.put('count', 2)
  ledger.put('count', 3)
  assert.notEqual(JSON.parse(readFileSync(view, 'utf8')).count, 3)
  await new Promise((resolve) => setTimeout(resolve, 1_500))
  assert.deepEqual(JSON.parse(readFileSync(view, 'utf8')), { count: 3 })
  ledger.put('count', 4)
  ledger.close()
  assert.deepEqual(JSON.parse(readFileSync(view, 'utf8')), { count: 4 })

  const resumed = sqliteLedger(path, { view, log: (line) => lines.push(line) })
  assert.equal(lines.length, 0)
  resumed.put('big', 'x'.repeat(1_100_000))
  resumed.put('count', 5)
  resumed.close()
  assert.deepEqual(JSON.parse(readFileSync(view, 'utf8')), { count: 4 })
  assert.equal(lines.length, 1)
  assert.ok(lines[0]?.includes(path), lines[0])
})

test('the SQLite ledger keeps at most a fixed count of values in memory, so its heap does not grow with the count of keys', (t) => {
  const { path, view } = sqlitePaths(t)
  const ledger = sqliteLedger(path, { view, cache: 100, log: () => {} })
  // A state above 1 MB stops the view, so that the puts below do not write it.
  ledger.put('big', 'x'.repeat(1_100_000))
  const value = (index: number) => ({ index, text: `${index}:`.padEnd(4_000, 'x') })
  const fill = (from: number, to: number) => {
    for (let index = from; index < to; index += 1) {
      ledger.put(`key:${index}`, value(index))
      assert.equal(ledger.get<{ index: number }>(`key:${index}`)?.index, index)
    }
  }
  fill(0, 1_000)
  const before = heapAfterGc()
  // 10,000 more values of 4 KB: 40 MB when the store keeps them in memory.
  fill(1_000, 11_000)
  const growth = heapAfterGc() - before
  assert.ok(growth < 4_000_000, `the heap grew by ${Math.round(growth / 1_000)} KB for 10,000 keys`)
  assert.deepEqual(ledger.get('key:5'), value(5))
  assert.deepEqual(ledger.get('key:10999'), value(10_999))
  ledger.close()
  const reopened = sqliteLedger(path, { view })
  assert.deepEqual(reopened.get('key:7'), value(7))
  reopened.close()
})

test('a swarm run keeps its ledger in SQLite, and a run from before keeps its state.json', (t) => {
  const fresh = tempDir(t, 'factory-ledger-')
  const ledger = swarmLedger(fresh)
  ledger.put('input', { ask: 'a' })
  ledger.close()
  assert.equal(existsSync(join(fresh, 'state.sqlite')), true)
  assert.deepEqual(JSON.parse(readFileSync(join(fresh, 'state.json'), 'utf8')), { input: { ask: 'a' } })
  const resumed = swarmLedger(fresh)
  assert.deepEqual(resumed.get('input'), { ask: 'a' })
  resumed.close()

  const old = tempDir(t, 'factory-ledger-')
  writeFileSync(join(old, 'state.json'), JSON.stringify({ input: { ask: 'old' } }))
  const kept = swarmLedger(old)
  assert.deepEqual(kept.get('input'), { ask: 'old' })
  kept.put('step', 1)
  kept.close()
  assert.equal(existsSync(join(old, 'state.sqlite')), false)
  assert.deepEqual(JSON.parse(readFileSync(join(old, 'state.json'), 'utf8')), { input: { ask: 'old' }, step: 1 })
})
