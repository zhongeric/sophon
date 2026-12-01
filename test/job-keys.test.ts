import assert from 'node:assert/strict'
import { test } from 'node:test'
import { countJobs, flattenLayers, jobCounts, jobKey, type Job } from '../src/core/job-keys.ts'
import type { Ledger } from '../src/core/ledger.ts'
import type { JobOptions, JobPool, JobResult } from '../src/core/overlay.ts'

const entry = (blob: string, mode = 0o644) => ({ blob, mode, size: 1 })
const job: Job = {
  base: 'b'.repeat(40),
  layers: [{ 'a.txt': entry('1'.repeat(64)), 'b.txt': entry('2'.repeat(64)) }],
  command: 'npm test',
  image: 'host',
  setup: 'npm ci',
  env: ['PATH', 'HOME'],
  timeoutMs: 60_000,
}

/** A ledger in memory, as a resumed run reads it again. */
function memoryLedger(): Ledger {
  const values = new Map<string, unknown>()
  return { get: <T>(key: string) => values.get(key) as T | undefined, put: (key, value) => void values.set(key, structuredClone(value)) }
}

test('the same tree from other layers gives the same key', async () => {
  const key = await jobKey(job)
  assert.match(key, /^[0-9a-f]{64}$/)
  const stacked: Job = { ...job, layers: [{ 'b.txt': entry('2'.repeat(64)) }, { 'a.txt': entry('9'.repeat(64)) }, { 'a.txt': entry('1'.repeat(64)) }] }
  assert.equal(await jobKey(stacked), key)
  assert.equal(await jobKey({ ...job, layers: [{ 'b.txt': entry('2'.repeat(64)), 'a.txt': entry('1'.repeat(64)) }] }), key)
  assert.equal(await jobKey({ ...job, env: ['HOME', 'PATH', 'HOME'] }), key)
  assert.deepEqual(Object.keys(flattenLayers(stacked.layers)), ['a.txt', 'b.txt'])
  assert.deepEqual(flattenLayers([{ 'a.txt': entry('1'.repeat(64)) }, { 'a.txt': null }]), { 'a.txt': null })
})

test('each input of a job changes its key', async () => {
  const key = await jobKey(job)
  const changed: Job[] = [
    { ...job, base: 'c'.repeat(40) },
    { ...job, layers: [...job.layers, { 'a.txt': null }] },
    { ...job, layers: [{ ...job.layers[0], 'a.txt': entry('1'.repeat(64), 0o755) }] },
    { ...job, command: 'npm run check' },
    { ...job, image: `sha256:${'e'.repeat(64)}` },
    { ...job, setup: undefined },
    { ...job, env: ['PATH'] },
    { ...job, timeoutMs: 30_000 },
    { ...job, outputs: ['a.txt'] },
  ]
  const keys = await Promise.all(changed.map(jobKey))
  for (const [index, each] of keys.entries()) assert.notEqual(each, key, `input ${index}`)
  assert.equal(new Set(keys).size, keys.length)
  assert.equal(await jobKey({ ...job, outputs: ['b.txt', 'a.txt'] }), await jobKey({ ...job, outputs: ['a.txt', 'b.txt'] }))
})

test('the counts of the jobs stay in the ledger, also for a new pool after a resume, and the options go to the pool', async () => {
  const seen: (JobOptions | undefined)[] = []
  const result = (command: string, marks: Partial<JobResult> = {}): JobResult => ({ name: 'tests', command, status: 'pass', exit_code: 0, output: '', ...marks })
  const pool: JobPool = {
    async run(_, commands, options) {
      seen.push(options)
      return commands.map(({ command }) => result(command, command === 'kept' ? { kept: true } : command === 'flaky' ? { flaky: true } : {}))
    },
    async transform(_, { command }, __, options) {
      seen.push(options)
      return { result: result(command, { kept: true }), overlay: {} }
    },
  }
  const ledger = memoryLedger()
  assert.deepEqual(jobCounts(ledger), { jobs: 0, kept: 0, flaky: [] })
  const counted = countJobs(pool, ledger)
  const results = await counted.run([], [{ name: 'a', command: 'kept' }, { name: 'b', command: 'flaky' }, { name: 'c', command: 'new' }], { retry: true })
  assert.deepEqual(results.map((each) => each.command), ['kept', 'flaky', 'new'])
  await counted.transform([], { name: 'script', command: 'script' }, ['a.txt'])
  assert.deepEqual(jobCounts(ledger), { jobs: 4, kept: 2, flaky: ['flaky'] })
  assert.deepEqual(seen, [{ retry: true }, undefined])

  const resumed = countJobs(pool, ledger)
  await resumed.run([], [{ name: 'b', command: 'flaky' }, { name: 'a', command: 'kept' }])
  assert.deepEqual(jobCounts(ledger), { jobs: 6, kept: 3, flaky: ['flaky'] })
})
