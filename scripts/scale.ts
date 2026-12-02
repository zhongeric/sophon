/**
 * A scripted swarm run of about `--units` units on the SQLite ledger of a run directory, with no model and no job, for
 * the scheduler cost of section 13 of docs/specs/swarm-workflow.md (S2.9). It prints one row of the table of section
 * 16.2. With --json, the last line is the same row as JSON. Run it on Node:
 *
 *   node --disable-warning=ExperimentalWarning scripts/scale.ts --units 10000 [--json]
 */
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { MemoryFileSystem } from 'nanocode-ts/bash'
import type { Ledger } from '../src/core/ledger.ts'
import type { Credentials } from '../src/core/providers.ts'
import type { Channel } from '../src/core/questions.ts'
import { defaultAllowedModels } from '../src/core/workflows/code-review-loop.ts'
import { defaultSwarmModels, swarm, type SwarmInput } from '../src/core/workflows/swarm.ts'
import { dirDataStore } from '../src/node/data-dir.ts'
import { swarmLedger } from '../src/node/ledger.ts'
import { sqliteStore } from '../src/node/platform.ts'
import { localHost } from '../src/node/unit-objects.ts'
import { heapAfterGc } from '../test/support/heap.ts'
import { fanoutScript, passingPool, scriptedTurns } from '../test/support/swarm-script.ts'

const { values } = parseArgs({ options: { units: { type: 'string' }, json: { type: 'boolean', default: false } } })
const wanted = Number(values.units)
if (!Number.isInteger(wanted) || wanted < 15) throw new Error('give --units <n>, an integer of 15 or more')

/**
 * Three levels of units under the root, so that each manager has at most 200 units (section 5). The first two levels
 * have the cube root of n units each, and the last level gives the count of units nearest to n.
 */
const fanout = Math.round(Math.cbrt(wanted))
const fanouts = [fanout, fanout, Math.max(1, Math.round((wanted - 1 - fanout - fanout * fanout) / (fanout * fanout)))]
const units = fanouts.reduce((sum, _, index) => sum + fanouts.slice(0, index + 1).reduce((product, count) => product * count, 1), 1)

/** At a put, at most one time in each 250 ms, the ledger samples the heap after a GC. The run time does not include the GCs. */
function sampled(ledger: Ledger): Ledger & { sample(): void; peak(): number; gcMs(): number } {
  let peak = 0
  let gcMs = 0
  let last = performance.now()
  const sample = () => {
    const start = performance.now()
    peak = Math.max(peak, heapAfterGc())
    last = performance.now()
    gcMs += last - start
  }
  return {
    get: <T>(key: string) => ledger.get<T>(key),
    put(key, value) {
      ledger.put(key, value)
      if (performance.now() - last >= 250) sample()
    },
    sample,
    peak: () => peak,
    gcMs: () => gcMs,
  }
}

const channel: Channel = {
  post: async () => {
    throw new Error('a scripted run asks no question')
  },
  answers: async () => null,
  where: () => 'nowhere',
}
const credentials: Credentials = { claude: { endpoint: 'https://api.anthropic.com/v1/messages', subscription: false, headers: () => [] } }

const dir = mkdtempSync(join(tmpdir(), 'factory-scale-'))
try {
  const store = swarmLedger(dir)
  const ledger = sampled(store)
  let messages = 0
  const input: SwarmInput = {
    allowedModels: defaultAllowedModels,
    ask: 'Write one file for each build unit.',
    base: 'scripted-base',
    baseRef: 'main',
    config: { stack: 'TypeScript', checks: { smoke: 'true' } },
    models: defaultSwarmModels,
    runId: `scale-${units}`,
    source: 'a scripted tree',
  }
  let delivered = 0
  ledger.sample()
  const started = performance.now()
  const result = await swarm(input, {
    module: await WebAssembly.compile(readFileSync(fileURLToPath(import.meta.resolve('nanocode-ts/nanocode_wasm.wasm')))),
    ledger,
    files: { write() {}, append() {}, exists: () => false },
    store: sqliteStore(join(dir, 'agents.sqlite'), join(dir, 'agents')),
    guides: { read: () => '', mounts: {} },
    credentials,
    dispatch: async () => {
      throw new Error('a scripted run sends no model request')
    },
    channel,
    base: MemoryFileSystem.create({ files: { '/README.md': '# Scale\n' } }),
    blobs: dirDataStore(join(dir, 'blobs')),
    jobs: passingPool,
    async deliver(delivery) {
      delivered = Object.keys(delivery.layers[0] ?? {}).length
      return { number: 1, url: 'https://github.com/example/scale/pull/1' }
    },
    wakeMs: 0,
    turn: scriptedTurns(fanoutScript(fanouts, { files: true })),
    log: () => {},
    objects: localHost({
      ledger,
      transport: (deliver) => async (envelope) => {
        messages += 1
        return deliver(envelope)
      },
    }),
  })
  const ms = performance.now() - started - ledger.gcMs()
  ledger.sample()
  store.close()
  const db = new DatabaseSync(join(dir, 'state.sqlite'), { readOnly: true })
  const rows = Number(db.prepare('SELECT count(*) AS rows FROM puts').get()?.rows ?? 0)
  db.close()
  const size = (name: string) => {
    try {
      return statSync(join(dir, name)).size
    } catch {
      return 0
    }
  }
  const bytes = size('state.sqlite') + size('state.sqlite-wal')
  const row = { units, depth: fanouts.length, status: result.status, ms: Math.round(ms), peakHeap: ledger.peak(), rows, bytes, messages }
  if (result.status !== 'ready') console.error(result.report)
  if (delivered !== units - 1 - fanouts[0]! - fanouts[0]! * fanouts[1]!) console.error(`the PR has ${delivered} files`)
  const mb = (value: number) => (value / 2 ** 20).toFixed(1)
  console.log(
    `| ${units} | ${row.depth} | ${(ms / 1000).toFixed(1)} s | ${(ms / units).toFixed(2)} ms | ${mb(row.peakHeap)} MB | ${(row.peakHeap / units / 1024).toFixed(2)} KB | ${(rows / units).toFixed(1)} | ${Math.round(bytes / units)} B | ${(messages / units).toFixed(2)} |`,
  )
  if (values.json) console.log(JSON.stringify(row))
} finally {
  rmSync(dir, { force: true, recursive: true })
}
