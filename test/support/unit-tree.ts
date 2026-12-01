/**
 * A scripted tree of unit objects for the tests of the messages between them (section 6 of
 * docs/specs/swarm-workflow.md), the same on Node and on Cloudflare. The root starts its children by messages, and each
 * unit sends one report to its parent when all of its children reported.
 */
import type { Envelope, Receive, UnitContext } from '../../src/core/message-types.ts'

/** The sender of the first message. It is not a unit object, so the root records its count in place of a report. */
export const host = 'host'
/** The most children of one unit. */
export const fanout = 10
/** The ledger key of the state of a unit in the tree. */
export const treeKey = 'tree:unit'

/**
 * The state of one unit: its parent, the reports that it waits for, the units of its subtree that reported (itself
 * included), and the count of the effects of start messages and of report messages. Each message has one effect, so a
 * done unit has one start, one report from each child, and the size of its subtree in `units`.
 */
export type TreeState = { parent: string; waiting: number; units: number; starts: number; reports: number }

/** The sizes of the subtrees of the children of a unit whose subtree has `size` units. */
export function childSizes(size: number): number[] {
  const rest = size - 1
  const count = Math.min(fanout, rest)
  return Array.from({ length: count }, (_, index) => Math.floor(rest / count) + (index < rest % count ? 1 : 0))
}

/** Each unit of a tree of `size` units under `root`, the root first: its ID, the size of its subtree, and its count of children. */
export function treeUnits(root: string, size: number): { id: string; size: number; children: number }[] {
  const units: { id: string; size: number; children: number }[] = []
  const visit = (id: string, size: number): void => {
    const sizes = childSizes(size)
    units.push({ id, size, children: sizes.length })
    sizes.forEach((child, index) => visit(`${id}.${index + 1}`, child))
  }
  visit(root, size)
  return units
}

/** The first message: the host starts a tree of `size` units. The ID of the root has no dot. */
export function startTree(root: string, size: number): Envelope {
  return { from: host, to: root, seq: 1, body: { type: 'start', size } }
}

function record(unit: UnitContext, state: TreeState): void {
  if (state.waiting === 0 && state.parent !== host) unit.send(state.parent, { type: 'report', units: state.units })
  unit.ledger.put(treeKey, state)
}

/** The effect of a message in the scripted tree. A child of unit `r.2` has the ID `r.2.1`, `r.2.2` and so on. */
export const treeReceive: Receive = (unit, envelope) => {
  const body = envelope.body
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error(`${unit.id}: the body ${JSON.stringify(body)} is not an object`)
  const { type, size, units } = body
  const state = unit.ledger.get<TreeState>(treeKey)
  if (type === 'start' && typeof size === 'number') {
    const sizes = childSizes(size)
    sizes.forEach((child, index) => unit.send(`${unit.id}.${index + 1}`, { type: 'start', size: child }))
    record(unit, { parent: envelope.from, waiting: sizes.length, units: 1, starts: (state?.starts ?? 0) + 1, reports: state?.reports ?? 0 })
    return
  }
  if (type === 'report' && typeof units === 'number') {
    if (!state) throw new Error(`${unit.id}: a report came before the start`)
    record(unit, { ...state, waiting: state.waiting - 1, units: state.units + units, reports: state.reports + 1 })
    return
  }
  throw new Error(`${unit.id}: the body ${JSON.stringify(body)} is not a message of the tree`)
}

/** The units whose state does not show one effect for each message, with their state, for an assertion message. */
export function wrongUnits(root: string, size: number, read: (id: string) => TreeState | null | undefined): string[] {
  return treeUnits(root, size).flatMap(({ id, size, children }) => {
    const state = read(id)
    const right = state && state.starts === 1 && state.reports === children && state.waiting === 0 && state.units === size
    return right ? [] : [`${id}: ${JSON.stringify(state)}`]
  })
}
