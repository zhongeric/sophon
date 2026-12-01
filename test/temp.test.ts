import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { tempDir } from './support/temp.ts'

test('tempDir makes a directory with the prefix, and its after hook removes the directory with its files', () => {
  const hooks: (() => void)[] = []
  const dir = tempDir({ after: (fn) => hooks.push(fn) }, 'factory-temp-')
  assert.equal(dirname(dir), tmpdir())
  assert.match(basename(dir), /^factory-temp-.+/)
  mkdirSync(join(dir, 'sub'))
  writeFileSync(join(dir, 'sub', 'file'), 'x')
  assert.equal(hooks.length, 1)
  for (const hook of hooks) hook()
  assert.equal(existsSync(dir), false)
})

let made = ''
test('tempDir with a test context keeps the directory while the test runs', (t) => {
  made = tempDir(t, 'factory-temp-')
  writeFileSync(join(made, 'file'), 'x')
  assert.equal(existsSync(join(made, 'file')), true)
})

test('tempDir with a test context removes the directory when that test ends', () => {
  assert.notEqual(made, '')
  assert.equal(existsSync(made), false)
})

test('no test file uses mkdtempSync, so that each test removes its temporary directories', () => {
  const dir = dirname(fileURLToPath(import.meta.url))
  const self = basename(fileURLToPath(import.meta.url))
  const pattern = new RegExp('\\bmkdtemp' + 'Sync\\b')
  const left = readdirSync(dir).filter((name) => name.endsWith('.test.ts') && name !== self && pattern.test(readFileSync(join(dir, name), 'utf8')))
  assert.deepEqual(left, [])
})
