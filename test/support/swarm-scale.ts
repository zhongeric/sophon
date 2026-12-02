/** Scripted swarm runs with no model, for the scheduler cost of section 13 of docs/specs/swarm-workflow.md. */
import { join } from 'node:path'
import { MemoryFileSystem } from 'nanocode-ts/bash'
import type { Ledger } from '../../src/core/ledger.ts'
import type { Overlay } from '../../src/core/overlay.ts'
import { defaultAllowedModels } from '../../src/core/workflows/code-review-loop.ts'
import { defaultSwarmModels, swarm, type SwarmDeps, type SwarmInput, type SwarmResult } from '../../src/core/workflows/swarm.ts'
import type { HostObjects } from '../../src/core/unit-objects.ts'
import { sqliteStore } from '../../src/node/platform.ts'
import { localHost } from '../../src/node/unit-objects.ts'
import { credentials, memoryChannel, module } from './fixture.ts'
import { heapAfterGc } from './heap.ts'
import { memoryLedger } from './ledger.ts'
import { memoryData } from './research.ts'
import { passingPool, scriptedTurns, treeScript } from './swarm-script.ts'
import { processTempDir } from './temp.ts'

export { passingPool, scriptedTurns, treeScript, type ScriptedTurn } from './swarm-script.ts'

const range = (count: number) => Array.from({ length: count }, (_, index) => index + 1)

/**
 * A ledger in memory that counts its reads. At a put, at most one time in each `sampleMs`, it samples the heap after a
 * GC: `peak` gives the largest sample, and `gcMs` the time of the samples.
 */
export function countingLedger(sampleMs = 100): Ledger & { reads(): number; sample(): void; peak(): number; gcMs(): number } {
  const ledger = memoryLedger()
  let reads = 0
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
    get: <T>(key: string) => {
      reads += 1
      return ledger.get<T>(key)
    },
    put: (key, value) => {
      ledger.put(key, value)
      if (performance.now() - last >= sampleMs) sample()
    },
    reads: () => reads,
    sample,
    peak: () => peak,
    gcMs: () => gcMs,
  }
}

/**
 * A view of `store` for the objects of a run. `objectLedger(id)` is the ledger of the object `id`, and `crossWrites` gives
 * each key of the ledger of an object that a put changed through another ledger, for example through the ledger of
 * its manager or through the store.
 */
export function ownedLedgers(store: Ledger): { store: Ledger; objectLedger(id: string): Ledger; crossWrites: string[] } {
  const prefix = 'object:'
  let owner: string | null = null
  const crossWrites: string[] = []
  const guarded: Ledger = {
    get: <T>(key: string) => store.get<T>(key),
    put(key, value) {
      if (key.startsWith(prefix)) {
        const id = key.slice(prefix.length, key.indexOf(':', prefix.length))
        if (id !== owner && crossWrites.length < 20) crossWrites.push(key)
      }
      store.put(key, value)
    },
  }
  return {
    store: guarded,
    crossWrites,
    objectLedger(id) {
      const own = `${prefix}${id}:`
      return {
        get: <T>(key: string) => store.get<T>(own + key),
        put(key, value) {
          const before = owner
          owner = id
          try {
            guarded.put(own + key, value)
          } finally {
            owner = before
          }
        },
      }
    },
  }
}

/**
 * The result of a tree run: the swarm result, the count of units, the reads of the ledger, the messages between the
 * unit objects, the keys of the ledger of an object that another ledger wrote, and the delivered files.
 * `peakHeap` is the largest heap after a GC, less the heap before the run, in bytes. `ms` is the wall time of the run
 * without the time of the GCs.
 */
export type ScaleRun = { result: SwarmResult; units: number; reads: number; messages: number; crossWrites: string[]; delivered: string[]; peakHeap: number; ms: number }

/**
 * A swarm run of `treeScript` with scripted turns, a counted ledger in memory that samples the heap, the unit objects
 * on that ledger with a counted transport, a job pool that runs nothing and wakeMs 0. A model request fails at once, so the run fails when the engine does not use the scripted turns.
 */
export async function treeRun(plans: number, builds: number): Promise<ScaleRun> {
  const dir = processTempDir('factory-scale-')
  const ledger = countingLedger()
  const owned = ownedLedgers(ledger)
  let messages = 0
  const objects: HostObjects = localHost({
    ledger: owned.store,
    objectLedger: owned.objectLedger,
    transport: (deliver) => async (envelope) => {
      messages += 1
      return deliver(envelope)
    },
  })
  const files: Record<string, string> = { '/README.md': '# Scale\n' }
  for (const index of range(plans)) files[`/src/p${index}/index.ts`] = 'export {}\n'
  let delivered: Overlay = {}
  const input: SwarmInput = {
    allowedModels: defaultAllowedModels,
    ask: 'Write one file for each build unit.',
    base: 'scripted-base',
    baseRef: 'main',
    config: { stack: 'TypeScript', checks: { smoke: 'true' } },
    models: defaultSwarmModels,
    runId: `scale-${plans}x${builds}`,
    source: 'a scripted tree',
  }
  const deps: SwarmDeps = {
    module,
    ledger: owned.store,
    files: { write() {}, append() {}, exists: () => false },
    store: sqliteStore(join(dir, 'agents.sqlite'), join(dir, 'agents')),
    guides: { read: () => '', mounts: {} },
    credentials,
    dispatch: async () => {
      throw new Error('a scripted run sends no model request')
    },
    channel: memoryChannel().channel,
    base: MemoryFileSystem.create({ files }),
    blobs: memoryData(),
    jobs: passingPool,
    async deliver(delivery) {
      delivered = delivery.layers[0] ?? {}
      return { number: 1, url: 'https://github.com/example/scale/pull/1' }
    },
    wakeMs: 0,
    turn: scriptedTurns(treeScript(plans, builds)),
    log: () => {},
    objects,
  }
  const before = heapAfterGc()
  const started = performance.now()
  const result = await swarm(input, deps)
  ledger.sample()
  const ms = performance.now() - started - ledger.gcMs()
  return {
    result,
    units: 1 + plans + plans * builds,
    reads: ledger.reads(),
    messages,
    crossWrites: owned.crossWrites,
    delivered: Object.keys(delivered).sort(),
    peakHeap: Math.max(0, ledger.peak() - before),
    ms,
  }
}
