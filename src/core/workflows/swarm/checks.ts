/**
 * Layers, unions, the gates of a done report, base checks and run_oracle of the swarm engine (S2.5 of
 * docs/specs/swarm-workflow.md). A function with a host reads and writes only the ledger of that host.
 */
import type { FileSystem } from 'nanocode-ts/bash'
import { checkTails, failureText, type CheckResult } from '../../checks.ts'
import { overlayDiff, overlayFileSystem, unionOverlays, type JobOptions, type Overlay, type OverlayEntry } from '../../overlay.ts'
import { inScope } from '../../plan.ts'
import { staticFindings } from '../../profiles.ts'
import { oracleCommands, type Oracle } from '../../units.ts'
import { readOnly } from '../../workspace.ts'
import { unitState, type ChildEntry, type Checks, type ProgramRun, type StartTree, type SwarmServices, type SwarmUnitHost } from './types.ts'

const written = (overlay: Overlay) => Object.keys(overlay).filter((path) => overlay[path] !== null)

/** True when two entries of an overlay give the same path. */
const sameEntry = (a: OverlayEntry | undefined, b: OverlayEntry | undefined) => (a && b ? a.blob === b.blob && a.mode === b.mode : a === b)

const failures = (results: CheckResult[]) => failureText(results.filter((result) => result.status === 'fail')).join('\n')

const layered = (services: SwarmServices, layers: Overlay[]) =>
  readOnly(layers.reduce((tree: FileSystem.FileSystem, layer) => overlayFileSystem(tree, services.deps.blobs, { get: () => layer, set: () => {} }), services.deps.base))

const passedOutside = (run: ProgramRun | undefined, scope: string[]): Overlay =>
  Object.fromEntries(
    (run?.shards ?? [])
      .filter((shard) => shard.status === 'passed')
      .flatMap((shard) => Object.entries(shard.output))
      .filter(([path]) => !inScope(path, scope)),
  )

const outputIn = (run: ProgramRun | undefined, scope: string[]): Overlay =>
  Object.fromEntries((run?.shards ?? []).flatMap((shard) => Object.entries(shard.output)).filter(([path]) => inScope(path, scope)))

/** What a manager gives a child under the siblings: its own overlay (the frozen files of a plan), or the passed shards of a program outside the scope of the child. */
function childLayers(host: SwarmUnitHost, scope: string[], siblings: Overlay): Overlay[] {
  const state = unitState(host.ledger)
  const own = state.record().unit.kind === 'program' ? passedOutside(state.programRun(), scope) : state.overlay()
  return [...state.layers(), own, siblings]
}

/** The changes of the children that reported done: a new child starts on them. */
const doneUnion = (children: ChildEntry[]): Overlay =>
  unionOverlays(children.filter((child) => child.state === 'idle' && child.last?.status === 'done').map((child) => child.union ?? {})).overlay

async function runOracle(services: SwarmServices, oracle: Oracle, layers: Overlay[], changed: string[], options?: JobOptions) {
  const results = await services.deps.jobs.run(layers, oracleCommands(oracle, services.input.config, changed), options)
  return { passed: results.every((result) => result.status !== 'fail'), results }
}

/**
 * An oracle that passes on its start tree cannot show the work of a unit, and one that fails cannot show that nothing
 * broke.
 */
async function baseProblems(services: SwarmServices, starts: StartTree[]): Promise<string[]> {
  const lines = new Map<string, Promise<boolean>>()
  const passes = async ({ oracle, tree, layers, changed }: StartTree) => {
    for (const { name, command } of oracleCommands(oracle, services.input.config, changed)) {
      const key = `${tree}\n${command}`
      let result = lines.get(key)
      if (!result) lines.set(key, (result = services.deps.jobs.run(layers, [{ name, command }]).then((results) => results.every((entry) => entry.status !== 'fail'))))
      if (!(await result)) return false
    }
    return true
  }
  const actual = await Promise.all(starts.map(passes))
  return starts
    .filter(({ oracle }, index) => (actual[index] ? 'passes' : 'fails') !== oracle.base)
    .map(({ name, oracle }) => `${name}: the oracle ${oracle.base === 'fails' ? 'passes' : 'fails'} on its start tree, but base says ${oracle.base}`)
}

/**
 * Its own overlay or the passed shards of its program, and the changes of each child that is not cancelled. Each such
 * child must be done. A program needs a child for each file of a failed shard.
 */
function unionFor(host: SwarmUnitHost): { union: Overlay; problems: string[] } {
  const state = unitState(host.ledger)
  const record = state.record()
  const children = state.live()
  const problems: string[] = []
  if (record.unit.kind === 'plan' && record.frozen === null) problems.push('start your units first')
  for (const child of children) {
    if (child.state === 'running' || !child.last) problems.push(`${child.unit.id} still runs. Wait for its report, or cancel it`)
    else if (child.last.status !== 'done') problems.push(`${child.unit.id} reported ${child.last.status}. Message it, replace it or cancel it`)
  }
  let own = state.overlay()
  if (record.unit.kind === 'program') {
    const run = state.programRun()
    if (!run) problems.push('call run_program first')
    const failed = (run?.shards ?? []).filter((shard) => shard.status === 'failed').flatMap((shard) => shard.files)
    const missing = failed.filter((file) => !children.some((child) => inScope(file, child.unit.scope)))
    if (missing.length > 0) problems.push(`these files of failed shards are in the scope of no unit: ${missing.slice(0, 20).join(', ')}${missing.length > 20 ? `, and ${missing.length - 20} more` : ''}`)
    own = passedOutside(run, children.flatMap((child) => child.unit.scope))
  }
  const { overlay, conflicts } = unionOverlays([own, ...children.map((child) => child.union ?? {})])
  if (conflicts.length > 0) problems.push(`the changes of your units share paths: ${conflicts.join(', ')}`)
  return { union: overlay, problems }
}

/** The children passed the static rules at their own done reports. */
async function checkDone(host: SwarmUnitHost): Promise<Overlay> {
  const { services } = host
  const state = unitState(host.ledger)
  const record = state.record()
  const manager = record.unit.kind !== 'build'
  const below = state.layers()
  const own = state.overlay()
  const { union, problems } = manager ? unionFor(host) : { union: own, problems: [] }
  if (problems.length > 0) throw new Error(['your union is not ready:', ...problems].join('\n'))
  // A program made the passed shards outside its units with its script.
  const made = record.unit.kind === 'program' ? passedOutside(state.programRun(), state.live().flatMap((child) => child.unit.scope)) : own
  const findings = staticFindings(await overlayDiff(layered(services, below), made, services.deps.blobs), written(made), services.profiles)
  if (findings.length > 0)
    throw new Error(['the static rules of the repository refuse these lines:', ...findings.map((finding) => `${finding.location}: ${finding.title}. ${finding.recommendation}. Line: ${finding.evidence}`)].join('\n'))
  const { passed, results } = await runOracle(services, record.unit.oracle, [...below, union], written(union), { retry: true })
  if (!passed) throw new Error(['the oracle fails. Fix the cause, and report again. When you cannot fix it, report failed or blocked.', failures(results)].join('\n'))
  if (manager) state.setUnion(union)
  return union
}

export const checks: Checks = {
  written,
  sameEntry,
  failures,
  layered,
  passedOutside,
  outputIn,
  childLayers,
  doneUnion,
  runOracle,
  baseProblems,
  unionFor,
  checkDone,
  runOracleTool: {
    name: 'run_oracle',
    direction: false,
    async call(host, record) {
      const state = unitState(host.ledger)
      const own = state.overlay()
      return checkTails((await runOracle(host.services, record.unit.oracle, [...state.layers(), own], written(own))).results)
    },
  },
}
