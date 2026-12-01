import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { errorMessage } from '../src/core/errors.ts'

test('errorMessage gives the message of an Error', () => {
  assert.equal(errorMessage(new Error('boom')), 'boom')
  assert.equal(errorMessage(new TypeError('bad type')), 'bad type')
  assert.equal(errorMessage(new Error('')), '')
})

test('errorMessage gives String(value) for other values', () => {
  assert.equal(errorMessage('text'), 'text')
  assert.equal(errorMessage(42), '42')
  assert.equal(errorMessage(null), 'null')
  assert.equal(errorMessage(undefined), 'undefined')
  assert.equal(errorMessage({ message: 'not an Error' }), '[object Object]')
})

test('no file under src/ builds the error text by hand', () => {
  const old = 'error instanceof Error ? error.message : String(error)'
  const src = new URL('../src/', import.meta.url)
  const files = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((path) => /\.(ts|js)$/.test(path))
  assert.ok(files.length > 0)
  const copies = files.filter((path) => readFileSync(new URL(path, src), 'utf8').includes(old))
  assert.deepEqual(copies, [], `use errorMessage from src/core/errors.ts in: ${copies.join(', ')}`)
})
