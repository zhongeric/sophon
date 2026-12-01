import type { Ledger } from '../../src/core/ledger.ts'

/**
 * A ledger in memory for tests, with its map as `entries`. A put keeps a copy and a get gives a new copy, as the file
 * ledger and the SQL ledger give values from JSON. `entries` gives the start values.
 */
export function memoryLedger(entries: Record<string, unknown> = {}): Ledger & { entries: Map<string, unknown> } {
  const map = new Map(Object.entries(entries).map(([key, value]) => [key, structuredClone(value)] as const))
  return {
    entries: map,
    get: <T>(key: string) => (map.has(key) ? (structuredClone(map.get(key)) as T) : undefined),
    put: (key, value) => void map.set(key, structuredClone(value)),
  }
}
