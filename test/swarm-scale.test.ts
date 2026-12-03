import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { treeRun, type ScaleRun } from './support/swarm-scale.ts'

const perUnit = (run: ScaleRun) => run.reads / run.units
const messagesPerUnit = (run: ScaleRun) => run.messages / run.units

test('the scheduler reads the ledger about as many times for each unit at 1,000 units as at 100 units', async () => {
  // Each plan unit has 32 build units in both runs, so only the size of the tree changes.
  const small = await treeRun(3, 32)
  const large = await treeRun(30, 32)
  for (const [run, units, files] of [[small, 100, 96], [large, 991, 960]] as const) {
    assert.equal(run.result.status, 'ready', run.result.report)
    assert.equal(run.units, units)
    assert.equal(run.delivered.length, files)
    assert.deepEqual(run.crossWrites, [], 'no object writes a key of the ledger of another object')
  }
  assert.deepEqual(small.delivered.slice(0, 2), ['src/p1/f1.ts', 'src/p1/f10.ts'])
  const message = `${perUnit(large).toFixed(1)} reads for each unit at ${large.units} units, ${perUnit(small).toFixed(1)} at ${small.units} units`
  assert.ok(perUnit(large) <= 1.5 * perUnit(small), message)
})

test('a tree of 10,000 units holds at most 10 KB of heap for each unit, and its time and its messages for each unit stay near those at 1,000 units', async () => {
  // Each plan unit has 100 build units in both runs, so only the size of the tree changes.
  const small = await treeRun(10, 100)
  const large = await treeRun(100, 100)
  for (const [run, units, files] of [[small, 1_011, 1_000], [large, 10_101, 10_000]] as const) {
    assert.equal(run.result.status, 'ready', run.result.report)
    assert.equal(run.units, units)
    assert.equal(run.delivered.length, files)
    assert.deepEqual(run.crossWrites, [], 'no object writes a key of the ledger of another object')
    assert.ok(run.messages > 0, 'the unit objects send messages')
  }
  const messages = `${messagesPerUnit(large).toFixed(2)} messages for each unit at ${large.units} units, ${messagesPerUnit(small).toFixed(2)} at ${small.units} units`
  assert.ok(messagesPerUnit(large) <= 1.2 * messagesPerUnit(small), messages)
  const kb = (run: ScaleRun) => run.peakHeap / run.units / 1024
  const ms = (run: ScaleRun) => run.ms / run.units
  const heap = `${kb(large).toFixed(1)} KB of heap for each unit at ${large.units} units, ${kb(small).toFixed(1)} KB at ${small.units} units`
  assert.ok(kb(large) <= 10, heap)
  const time = `${ms(large).toFixed(2)} ms for each unit at ${large.units} units, ${ms(small).toFixed(2)} ms at ${small.units} units`
  assert.ok(ms(large) <= 1.5 * ms(small), time)
})

/**
 * The JSON line of `node scripts/scale.ts --units <n> --json`: one run of the scripted swarm on the SQLite ledger of a
 * run directory. `depth` is the depth of the deepest units (the root is at depth 0), `status` the status of the swarm
 * result, `ms` the wall time, `peakHeap` the peak heap of the process in bytes, and `rows` and `bytes` the rows and
 * the bytes of the ledger at the end of the run.
 */
type ScaleRow = { units: number; depth: number; status: string; ms: number; peakHeap: number; rows: number; bytes: number; messages: number }

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

/** Runs scripts/scale.ts in a process of its own, with a new temporary directory of the system, which must be empty at the end. */
async function scaleScript(units: number): Promise<ScaleRow> {
  const tmp = mkdtempSync(join(tmpdir(), 'factory-scale-script-'))
  try {
    const args = ['--disable-warning=ExperimentalWarning', 'scripts/scale.ts', '--units', String(units), '--json']
    const env = { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp }
    const { stdout } = await promisify(execFile)(process.execPath, args, { cwd: repoRoot, env, maxBuffer: 64 * 1024 * 1024 })
    assert.deepEqual(readdirSync(tmp), [], 'scripts/scale.ts deletes its temporary directory')
    const line = stdout.trim().split('\n').at(-1) ?? ''
    return JSON.parse(line) as ScaleRow
  } finally {
    rmSync(tmp, { force: true, recursive: true })
  }
}

test('scripts/scale.ts runs a tree of depth 3 on the SQLite ledger, with the same time, ledger rows and messages for each unit at 10,000 units as at 1,000 units', async () => {
  const small = await scaleScript(1_000)
  const large = await scaleScript(10_000)
  for (const [run, units] of [[small, 1_000], [large, 10_000]] as const) {
    assert.equal(run.status, 'ready', `the run of ${units} units ends with a done root`)
    assert.equal(run.depth, 3)
    assert.ok(run.units >= 0.8 * units && run.units <= 1.2 * units, `${run.units} units for --units ${units}`)
    assert.ok(run.rows > 0 && run.bytes > 0 && run.messages > 0 && run.peakHeap > 0 && run.ms > 0, JSON.stringify(run))
  }
  const within = (measure: 'ms' | 'rows' | 'messages', label: string, factor: number) => {
    const per = (run: ScaleRow) => run[measure] / run.units
    const message = `${per(large).toFixed(3)} ${label} for each unit at ${large.units} units, ${per(small).toFixed(3)} at ${small.units} units`
    assert.ok(per(large) <= factor * per(small), message)
  }
  // Other test files run at the same time, so the wall time gets the bound of the test above. The counts are exact.
  within('ms', 'ms', 1.5)
  within('rows', 'ledger rows', 1.2)
  within('messages', 'messages', 1.2)
  const heap = `a peak heap of ${(large.peakHeap / 2 ** 20).toFixed(1)} MB at ${large.units} units, ${(small.peakHeap / 2 ** 20).toFixed(1)} MB at ${small.units} units`
  assert.ok(large.peakHeap <= 2 * small.peakHeap, heap)
})
