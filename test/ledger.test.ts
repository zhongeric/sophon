import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileLedger } from '../src/node/ledger.ts'
import { memoryLedger } from './support/ledger.ts'

test('the file ledger appends each put to the log beside it, also after a resume, and the file keeps the last values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-ledger-'))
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
