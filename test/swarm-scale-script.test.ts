import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { tempDir } from './support/temp.ts'

/**
 * The JSON line of `node scripts/scale.ts --units <n> --json`: one run of the scripted swarm on the SQLite ledger of a
 * run directory. `depth` is the depth of the deepest units (the root is at depth 0), `status` the status of the swarm
 * result, `ms` the wall time, `peakHeap` the peak heap of the process in bytes, and `rows` and `bytes` the rows and
 * the bytes of the ledger at the end of the run.
 */
type ScaleRow = { units: number; depth: number; status: string; ms: number; peakHeap: number; rows: number; bytes: number; messages: number }

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

/** Runs scripts/scale.ts in a process of its own, with a new temporary directory of the system, which must be empty at the end. */
async function scaleScript(t: TestContext, units: number): Promise<ScaleRow> {
  const tmp = tempDir(t, 'factory-scale-script-')
  const args = ['--disable-warning=ExperimentalWarning', 'scripts/scale.ts', '--units', String(units), '--json']
  const env = { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp }
  const { stdout } = await promisify(execFile)(process.execPath, args, { cwd: repoRoot, env, maxBuffer: 64 * 1024 * 1024 })
  assert.deepEqual(readdirSync(tmp), [], 'scripts/scale.ts deletes its temporary directory')
  const line = stdout.trim().split('\n').at(-1) ?? ''
  return JSON.parse(line) as ScaleRow
}

test('scripts/scale.ts runs a tree of depth 3 on the SQLite ledger, with the same time, ledger rows and messages for each unit at 10,000 units as at 1,000 units', async (t) => {
  const small = await scaleScript(t, 1_000)
  const large = await scaleScript(t, 10_000)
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
  // Other test files run at the same time, so the wall time gets the bound of the time test of swarm-scale.test.ts.
  // The counts are exact.
  within('ms', 'ms', 1.5)
  within('rows', 'ledger rows', 1.2)
  within('messages', 'messages', 1.2)
  const heap = `a peak heap of ${(large.peakHeap / 2 ** 20).toFixed(1)} MB at ${large.units} units, ${(small.peakHeap / 2 ** 20).toFixed(1)} MB at ${small.units} units`
  assert.ok(large.peakHeap <= 2 * small.peakHeap, heap)
})
