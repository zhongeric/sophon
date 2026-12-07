/** A fake host of one unit object of the swarm engine, for the unit tests of the modules in src/core/workflows/swarm/. */
import { MemoryFileSystem } from 'nanocode-ts/bash'
import type { Clock } from '../../src/core/clock.ts'
import type { Envelope, Json } from '../../src/core/message-types.ts'
import type { Overlay } from '../../src/core/overlay.ts'
import type { Question } from '../../src/core/questions.ts'
import type { Unit } from '../../src/core/units.ts'
import type { ChildEntry, SwarmMessage, SwarmServices, SwarmUnitHost, UnitRecord, UnitReport, UnitSummary } from '../../src/core/workflows/swarm/types.ts'
import { memoryLedger } from './ledger.ts'

export type Sent = { to: string; body: SwarmMessage }

/** A clock whose time moves only by \`advance\`. */
export function manualClock(start = 1_000_000): Clock & { advance(ms: number): void } {
  let now = start
  let next = 0
  return {
    now: () => now,
    sleep: async (ms) => {
      now += ms
    },
    uuid: () => `uuid-${++next}`,
    every: () => () => {},
    advance(ms) {
      now += ms
    },
  }
}

/**
 * The services of a test run. Only the fields that a test gives are real. The rest throw at use, so that a test sees
 * each field that a module reads.
 */
export function fakeServices(given: Partial<SwarmServices> = {}): SwarmServices {
  const missing = (name: string) => () => {
    throw new Error(`the test gives no services.${name}`)
  }
  const config = { stack: 'TypeScript', checks: { typecheck: 'npm run check' }, tests: { pattern: '^test/[^/]+\\.test\\.ts$', command: 'node --test {tests}' } }
  const base: SwarmServices = {
    input: {
      ask: 'Add sub and mul.',
      base: 'base',
      baseRef: 'main',
      source: 'a test',
      config,
      models: { root: { provider: 'claude', model: 'claude-opus-5-5' } },
      allowedModels: ['claude-opus-5-5', 'claude-fable-5-2'],
      runId: 'swarm-test',
    } as SwarmServices['input'],
    // status is optional: without it, the units show no live status, as on Cloudflare.
    deps: new Proxy({ base: MemoryFileSystem.create({ files: { '/README.md': '# Test\n' } }), status: undefined } as Record<string, unknown>, {
      get: (target, key) => (key in target ? target[key as string] : missing(`deps.${String(key)}`)),
    }) as unknown as SwarmServices['deps'],
    host: { ledger: memoryLedger(), log: () => {} } as unknown as SwarmServices['host'],
    profiles: [],
    stackGuides: [],
    rails: { config, allowedModels: ['claude-opus-5-5', 'claude-fable-5-2'], isProtected: () => false, isStrict: () => false },
    priced: () => {},
    questions: missing('questions') as unknown as SwarmServices['questions'],
    wakeMs: 0,
  }
  return { ...base, ...given }
}

/** A host of the object \`id\` with a ledger in memory. \`sent\` keeps each message that the logic sends, and \`wakes\` each wakeAt. */
export function fakeHost(id: string, services: SwarmServices = fakeServices(), clock = manualClock()) {
  const ledger = memoryLedger()
  const sent: Sent[] = []
  const wakes: number[] = []
  const host: SwarmUnitHost = {
    id,
    ledger,
    send: (to: string, body: Json) => void sent.push({ to, body: structuredClone(body) as unknown as SwarmMessage }),
    wakeAt: (at: number) => void wakes.push(at),
    clock,
    services,
  }
  return { host, ledger, sent, wakes, clock }
}

let seq = 0
/** An envelope of \`message\` from \`from\` to \`to\`, with a new sequence number. */
export const envelope = (from: string, to: string, message: SwarmMessage): Envelope => ({ from, to, seq: ++seq, body: message as unknown as Json })

export const oracle = { commands: ['check:typecheck'], files: [], base: 'passes' as const }

export const unitOf = (id: string, kind: Unit['kind'] = 'build', scope = [`src/${id}.ts`]): Unit => ({ id, kind, task: `The task of ${id}.`, scope, oracle, model: 'claude-opus-5-5' })

export const report = (status: UnitReport['status'], summary = `${status} summary`, questions: Question[] = []): UnitReport => ({ status, summary, questions })

export const summary = (states: [string, number][] = [['done', 1]], usd: number | undefined = 0, questions = 0): UnitSummary => ({
  units: states.reduce((sum, [, count]) => sum + count, 0),
  states,
  usd,
  questions,
})

export const userQuestion: Question = { id: 'q1', question: 'Which name?', why: 'The API changes.', options: ['sub', 'minus'], recommendation: 'sub', level: 'user', rule: 'decision' }

export function record(unit: Unit, change: Partial<UnitRecord> = {}): UnitRecord {
  return {
    unit,
    parent: unit.id === 'r' ? null : unit.id.slice(0, unit.id.lastIndexOf('.')),
    depth: unit.id.split('.').length - 1,
    state: 'running',
    turns: [],
    reports: [],
    inbox: [],
    received: 1,
    asked: [],
    manager: null,
    frozen: null,
    refused: 0,
    starts: 0,
    ...change,
  }
}

export function childEntry(unit: Unit, change: Partial<ChildEntry> = {}): ChildEntry {
  return { unit, depth: unit.id.split('.').length - 1, state: 'running', reports: 0, last: null, pending: [], union: null, siblings: {}, active: true, sent: 1, seen: 0, summary: null, ...change }
}

/** An overlay entry of a blob name. Tests that read no content need no real blob. */
export const entry = (blob: string) => ({ blob, size: blob.length, mode: 0o644 })

export const overlay = (paths: Record<string, string | null>): Overlay => Object.fromEntries(Object.entries(paths).map(([path, blob]) => [path, blob === null ? null : entry(blob)]))
