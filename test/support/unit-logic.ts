/**
 * A scripted UnitLogic (src/core/unit-host.ts) for the tests of the hosts of S2.8 in docs/specs/swarm-workflow.md, the
 * same on Node and on Cloudflare. It is the tree of unit-tree.ts, but each unit also waits with `wakeAt`, then writes
 * one blob to the store that the objects of the run share, and then reports to its manager.
 */
import { artifactId } from '../../src/core/artifacts.ts'
import type { Envelope } from '../../src/core/message-types.ts'
import type { DataStore } from '../../src/core/platform.ts'
import type { UnitFactory } from '../../src/core/unit-host.ts'
import { childSizes, host, treeUnits, type TreeState } from './unit-tree.ts'

/** The services that the objects of a run share. */
export type LogicServices = { blobs: DataStore }

/** The ledger key of the state of a unit. */
export const logicKey = 'logic:unit'

/**
 * The state of one unit: the state of unit-tree.ts, and also the time after which it writes its blob, the fault, the
 * ID of its blob (null before the write) and its report. With `fault`, the first `wake` after `due` throws and sets
 * `failed`. A done unit that is not the root has `reported`. The root reports to no unit.
 */
export type LogicState = TreeState & { due: number; waitMs: number; fault: boolean; failed: boolean; blob: string | null; reported: boolean }

/** A tree of `size` units under `root`. Each unit waits `waitMs` after its start. With `fault`, the first wake of each unit after its wait throws. */
export type LogicStart = { root: string; size: number; waitMs: number; fault: boolean }

/** The first message: the host starts a tree. The ID of the root has no dot. */
export function startLogicTree({ root, size, waitMs, fault }: LogicStart): Envelope {
  return { from: host, to: root, seq: 1, body: { type: 'start', size, waitMs, fault } }
}

/** The bytes of the blob of a unit. */
export function blobBytes(id: string): Uint8Array {
  return new TextEncoder().encode(`the blob of ${id}`)
}

/** The scripted logic. A child of unit `r.2` has the ID `r.2.1`, `r.2.2` and so on. */
export const logicTree: UnitFactory<LogicServices> = (unit) => {
  const read = () => unit.ledger.get<LogicState>(logicKey)
  // The report and the put of the state are in one synchronous step.
  const record = (state: LogicState): void => {
    if (state.blob !== null && state.waiting === 0 && !state.reported && state.parent !== host) {
      unit.send(state.parent, { type: 'report', units: state.units })
      state = { ...state, reported: true }
    }
    unit.ledger.put(logicKey, state)
  }
  return {
    receive(envelope) {
      const body = envelope.body
      if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error(`${unit.id}: the body ${JSON.stringify(body)} is not an object`)
      const { type, size, units, waitMs, fault } = body
      const state = read()
      if (type === 'start' && typeof size === 'number' && typeof waitMs === 'number' && typeof fault === 'boolean') {
        const sizes = childSizes(size)
        sizes.forEach((child, index) => unit.send(`${unit.id}.${index + 1}`, { type: 'start', size: child, waitMs, fault }))
        const due = unit.clock.now() + waitMs
        record({ parent: envelope.from, waiting: sizes.length, units: 1, starts: (state?.starts ?? 0) + 1, reports: state?.reports ?? 0, due, waitMs, fault, failed: false, blob: null, reported: false })
        return
      }
      if (type === 'report' && typeof units === 'number') {
        if (!state) throw new Error(`${unit.id}: a report came before the start`)
        record({ ...state, waiting: state.waiting - 1, units: state.units + units, reports: state.reports + 1 })
        return
      }
      throw new Error(`${unit.id}: the body ${JSON.stringify(body)} is not a message of the tree`)
    },
    async wake() {
      const state = read()
      if (!state || state.blob !== null) return
      if (unit.clock.now() < state.due) {
        unit.wakeAt(state.due)
        return
      }
      if (state.fault && !state.failed) {
        unit.ledger.put(logicKey, { ...state, failed: true })
        throw new Error(`${unit.id}: the scripted fault of wake`)
      }
      const blob = await unit.services.blobs.put(blobBytes(unit.id))
      // A message can come during the put, so read the state again.
      const current = read()
      if (current && current.blob === null) record({ ...current, blob })
    },
  }
}

/** A blob store in memory, with its map as `blobs`. */
export function memoryBlobs(): DataStore & { blobs: Map<string, Uint8Array> } {
  const blobs = new Map<string, Uint8Array>()
  return {
    blobs,
    async put(bytes) {
      const id = await artifactId(bytes)
      blobs.set(id, bytes.slice())
      return id
    },
    get: async (id) => blobs.get(id)?.slice() ?? null,
  }
}

/**
 * The units whose state does not show one effect for each message, the fault, the right blob and one report, with
 * their state, for an assertion message.
 */
export async function wrongLogicUnits(root: string, size: number, fault: boolean, read: (id: string) => LogicState | null | undefined): Promise<string[]> {
  const wrong: string[] = []
  for (const { id, size: units, children } of treeUnits(root, size)) {
    const state = read(id)
    const blob = await artifactId(blobBytes(id))
    const right =
      state &&
      state.starts === 1 &&
      state.reports === children &&
      state.waiting === 0 &&
      state.units === units &&
      state.fault === fault &&
      state.failed === fault &&
      state.blob === blob &&
      state.reported === (id !== root)
    if (!right) wrong.push(`${id}: ${JSON.stringify(state)}`)
  }
  return wrong
}
