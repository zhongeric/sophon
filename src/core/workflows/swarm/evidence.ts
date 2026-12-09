import { FileSystem } from 'nanocode-ts/bash'
import { artifactId } from '../../artifacts.ts'
import { cutOutput, type CheckResult } from '../../checks.ts'
import { flattenLayers } from '../../job-keys.ts'
import type { Overlay } from '../../overlay.ts'
import { oracleCommands, type Unit } from '../../units.ts'
import { keys, unitState, type SwarmUnitHost } from './types.ts'

type Command = { name: string; command: string }
type Obligation = { owner: string; files: string[]; commands: Command[]; manager: boolean; manifest?: string }
type Manifest = { frozen: string[]; children: Obligation[] }
export type Assembly = { revision: string; results: Record<string, string> }

const repoPath = (path: string) => FileSystem.normalize('/' + path).replace(/^\/+/, '')
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))

export function treeRevision(base: string, layers: Overlay[]): Promise<string> {
  return artifactId(bytes([base, flattenLayers(layers)]))
}

/** Each manager sends one blob ID. Only the host reads descendant checks, when the root tries to finish. */
export async function verifyUnion(host: SwarmUnitHost, union: Overlay): Promise<void> {
  const { deps, input } = host.services
  const state = unitState(host.ledger)
  const record = state.record()
  const obligation = (unit: Unit, changes: Overlay, manifest?: string): Obligation => ({
    owner: unit.id,
    files: unit.oracle.files.map(repoPath),
    commands: oracleCommands(unit.oracle, input.config, Object.keys(changes).filter((path) => changes[path] !== null)),
    manager: unit.kind !== 'build',
    ...(manifest ? { manifest } : {}),
  })
  const manifest: Manifest = {
    frozen: (record.frozen ?? []).map(repoPath),
    children: state.live().map((child) => obligation(child.unit, child.union ?? {}, child.manifest)),
  }
  if (record.parent !== null) {
    host.ledger.put(keys.manifest, await deps.blobs.put(bytes(manifest)))
    return
  }

  const revision = await treeRevision(input.base, [union])
  const results: Assembly['results'] = {}
  const jobs = new Map<string, Command>()
  const owners = new Map<string, Command[]>()
  const collect = async (entry: Obligation, frozen: Set<string>, children?: Manifest): Promise<void> => {
    if (entry.manager && !children) {
      const data = entry.manifest && await deps.blobs.get(entry.manifest)
      if (!data) {
        results[entry.owner] = 'Missing descendant checks. Message this manager to report again.'
        return
      }
      children = JSON.parse(new TextDecoder().decode(data)) as Manifest
    }
    const allowed = children?.frozen.length ? new Set([...frozen, ...children.frozen]) : frozen
    // An oracle file can change through an explicit interface version from its owner or an ancestor.
    const unsafe = entry.files.find((path) => Object.hasOwn(union, path) && (!allowed.has(path) || !union[path]))
    if (unsafe) results[entry.owner] = `Oracle file removed or changed outside a frozen interface: ${unsafe}`
    else if (!entry.commands.length) results[entry.owner] = 'No command matched the assembled changes.'
    else {
      owners.set(entry.owner, entry.commands)
      for (const command of entry.commands) jobs.set(command.command, command)
    }
    for (const child of children?.children ?? []) await collect(child, allowed)
  }
  await collect(obligation(record.unit, union), new Set(), manifest)
  const observed = new Map<string, CheckResult>()
  const pending = jobs.values()
  async function worker() {
    for (const cmd of pending) {
      const [row] = await deps.jobs.run([union], [cmd], { retry: true })
      if (row?.name === cmd.name && row.command === cmd.command) observed.set(cmd.command, row)
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, jobs.size) }, worker))
  for (const [owner, commands] of owners) {
    results[owner] = 'pass'
    for (const { command } of commands) {
      const row = observed.get(command)
      if (row?.status === 'pass' && row.exit_code === 0) continue
      results[owner] = row ? `${command} (exit ${row.exit_code ?? 'none'}) ${cutOutput(row.output, 500)}` : `No result for ${command}`
      break
    }
  }
  host.ledger.put(keys.assembled, { revision, results } satisfies Assembly)
  const failed = Object.entries(results).filter(([, status]) => status !== 'pass')
  if (failed.length) {
    const details = failed.slice(0, 10).map(([owner, detail]) => `${owner}: ${detail}`)
    throw new Error([`the oracle fails. Missing passing evidence on the assembled tree (${failed.length}). Fix the cause and report again.`, ...details].join('\n'))
  }
}
