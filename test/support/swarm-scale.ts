/** Scripted swarm runs with no model, for the scheduler cost of section 13 of docs/specs/swarm-workflow.md. */
import { join } from 'node:path'
import type { Contracts } from 'nanocode-ts'
import { MemoryFileSystem } from 'nanocode-ts/bash'
import type { AgentHost, AgentSpec, runTurn } from '../../src/core/agent.ts'
import type { Ledger } from '../../src/core/ledger.ts'
import type { JobPool, JobResult, Overlay } from '../../src/core/overlay.ts'
import { defaultAllowedModels } from '../../src/core/workflows/code-review-loop.ts'
import { defaultSwarmModels, swarm, type SwarmDeps, type SwarmInput, type SwarmResult } from '../../src/core/workflows/swarm.ts'
import type { HostObjects } from '../../src/core/unit-objects.ts'
import { sqliteStore } from '../../src/node/platform.ts'
import { localHost } from '../../src/node/unit-objects.ts'
import { credentials, memoryChannel, module } from './fixture.ts'
import { heapAfterGc } from './heap.ts'
import { memoryLedger } from './ledger.ts'
import { memoryData } from './research.ts'
import { processTempDir } from './temp.ts'

/** What a scripted turn gets: the unit, the request and the prompt of the turn, the host tools of the unit, and its workspace. */
export type ScriptedTurn = {
  id: string
  /** task for the first turn of the unit, then turn-2, turn-3 and so on. */
  request: string
  prompt: string
  /** Calls a host tool of the unit, as its agent does. A refused call throws. */
  call(tool: string, input?: Record<string, unknown>): Promise<unknown>
  /** Writes a file in the workspace of the unit. The path is relative to the repository root. */
  write(path: string, content: string): Promise<void>
}

/**
 * Turns with the signature of runTurn that run `script` in place of a model. As in runTurn, the tool that ends the turn
 * writes its output under `turn.key`, and a recorded output returns at once.
 */
export function scriptedTurns(script: (turn: ScriptedTurn) => Promise<void>): typeof runTurn {
  return async <T>(
    host: AgentHost,
    spec: AgentSpec,
    prompt: string,
    tool: string,
    turn: { request: string; key: string; signal?: AbortSignal } = { request: 'task', key: `output:${spec.id}` },
  ): Promise<T> => {
    const recorded = host.ledger.get<T>(turn.key)
    if (recorded !== undefined) return recorded
    if (turn.signal?.aborted) throw new Error(`${spec.id}: the host stopped the turn`)
    // The script is the agent of the unit, not a subagent (SD14). The tools read only this field of the context.
    const context = { subagent: null } as unknown as Contracts.ToolCallContext
    await script({
      id: spec.id,
      request: turn.request,
      prompt,
      call: async (name, input = {}) => {
        const handler = spec.tools[name]
        if (!handler) throw new Error(`${spec.id} has no tool ${name}`)
        return handler.call(input, context)
      },
      write: async (path, content) => {
        await spec.workspace.write(`/repo/${path}`, content)
      },
    })
    const output = host.ledger.get<T>(turn.key)
    if (output === undefined) throw new Error(`${spec.id} did not call ${tool}`)
    return output
  }
}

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

const passed = (command: { name: string; command: string }): JobResult => ({ name: command.name, command: command.command, status: 'pass', exit_code: 0, output: '' })

/** A job pool that runs nothing: each command passes, and a script changes no file. */
export const passingPool: JobPool = {
  run: async (_layers, commands) => commands.map(passed),
  transform: async (_layers, command) => ({ result: passed(command), overlay: {} }),
}

const range = (count: number) => Array.from({ length: count }, (_, index) => index + 1)

/**
 * The script of a tree run: the root r starts `plans` plan units r.i, and each plan unit starts `builds` build units
 * r.i.j. A build unit writes src/pi/fj.ts and reports done. A manager waits while one of its units can still report,
 * and then reports done.
 */
export function treeScript(plans: number, builds: number): (turn: ScriptedTurn) => Promise<void> {
  const model = 'claude-opus-5-5'
  const oracle = { base: 'passes', commands: ['check:smoke'], files: [] }
  return async (turn) => {
    const [, plan, file] = turn.id.split('.')
    if (file !== undefined) {
      await turn.write(`src/p${plan}/f${file}.ts`, `export const f${file} = ${file}\n`)
      await turn.call('report', { status: 'done', summary: `wrote f${file}` })
      return
    }
    if (turn.request === 'task') {
      const units =
        plan === undefined
          ? range(plans).map((index) => ({ kind: 'plan', model, oracle, scope: [`src/p${index}`], task: `Write the files of src/p${index}.` }))
          : range(builds).map((index) => ({ kind: 'build', model, oracle, scope: [`src/p${plan}/f${index}.ts`], task: `Write src/p${plan}/f${index}.ts.` }))
      await turn.call('start', { frozen: [], units, ...(plan === undefined ? { oracle } : {}) })
      await turn.call('wait_reports')
      return
    }
    try {
      await turn.call('wait_reports')
    } catch {
      await turn.call('report', { status: 'done', summary: 'Each unit is done.', ...(plan === undefined ? { title: 'Write the files' } : {}) })
    }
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
  // The deps give `objects`, as SwarmDeps does with the unit objects (S2.5).
  const deps = {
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
  } satisfies Omit<SwarmDeps, 'objects'> & { objects: HostObjects }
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
