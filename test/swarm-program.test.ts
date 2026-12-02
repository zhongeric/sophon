import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Checks, ProgramModule, ProgramRun } from '../src/core/workflows/swarm/types.ts'
import { overlay } from './support/swarm-objects.ts'

// The module loads at run time, so that the typecheck passes before the module exists.
const path = '../src/core/workflows/swarm/program.ts'
const { programPart } = (await import(path)) as ProgramModule
// Only runScript and the tool use checks. These tests give a stub, so that they do not need checks.ts.
const program = programPart({ checks: new Proxy({}, { get: () => () => assert.fail('no checks in this test') }) as Checks })

const shard = (files: string[], status: 'passed' | 'failed', failure = '') => ({ files, status, failure, output: overlay(Object.fromEntries(files.map((file) => [file, `${file}-blob`]))) })

test('the program report counts the shards, and gives each failed shard with its files and its failure', () => {
  const run: ProgramRun = { number: 2, command: 'node .program/run.ts', mode: 'shard', failure: '', shards: [shard(['a.ts'], 'passed'), shard(['b.ts', 'c.ts'], 'failed', 'b fails')] }
  assert.deepEqual(program.programReport(run), { run: 2, shards: 2, passed: 1, failed: 1, failed_shards: [{ shard: 2, files: ['b.ts', 'c.ts'], failure: 'b fails' }] })
})

test('the program report gives at most 50 failed shards, and the numbers of the others', () => {
  const shards = Array.from({ length: 60 }, (_, index) => shard([`f${index}.ts`], 'failed', 'x'.repeat(3_000)))
  const report = program.programReport({ number: 1, command: 'run', mode: 'shard', failure: '', shards })
  assert.equal(report.failed_shards.length, 50)
  assert.equal(report.failed_shards[0]?.failure.length, 2_000)
  assert.deepEqual(report.more_failed_shards, Array.from({ length: 10 }, (_, index) => 51 + index))
})

test('the program report tells a failure of the oracle that names no file of a shard', () => {
  const report = program.programReport({ number: 1, command: 'run', mode: 'unit', failure: 'tsc: 3 errors', shards: [shard(['a.ts'], 'passed')] })
  assert.equal(report.failed, 0)
  assert.ok(report.failure?.includes('tsc: 3 errors'), report.failure)
})

test('the output of a run is the union of the output of all shards', () => {
  const run: ProgramRun = { number: 1, command: 'run', mode: 'shard', failure: '', shards: [shard(['a.ts'], 'passed'), shard(['b.ts'], 'failed', 'b')] }
  assert.deepEqual(program.outputOf(run), overlay({ 'a.ts': 'a.ts-blob', 'b.ts': 'b.ts-blob' }))
  assert.deepEqual(program.outputOf(undefined), {})
})
