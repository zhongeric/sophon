import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileLedger } from '../src/node/ledger.ts'
import { memoryLedger } from './support/ledger.ts'
import { tempDir } from './support/temp.ts'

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
