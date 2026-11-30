import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileLedger } from '../src/node/ledger.ts'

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
