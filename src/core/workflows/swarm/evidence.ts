import { FileSystem } from 'nanocode-ts/bash'
import { artifactId } from '../../artifacts.ts'
import { cutOutput } from '../../checks.ts'
import { flattenLayers, type JobCounts } from '../../job-keys.ts'
import type { Overlay } from '../../overlay.ts'
import { oracleCommands, unitLimits, type Unit } from '../../units.ts'
import { checkPool, keys, unitState, type SwarmUnitHost } from './types.ts'

type Command = { name: string; command: string }
type Obligation = { owner: string; files: string[]; commands: Command[]; manager: boolean; manifest?: string }
type Manifest = { frozen: string[]; children: Obligation[] }
/** Counts across completed root checks. The latest rejection stays visible after recovery. */
export type AssemblyStats = {
  attempts: number
  failedAttempts: number
  repeatedRevision: number
  owners: number
  failedOwners: number
  commands: number
  submitted: number
  lastFailure: { revision: string; count: number; owners: string[] } | null
}
export type Assembly = { revision: string; results: Record<string, string>; stats?: AssemblyStats }

/** Fixed-size check metrics for the watch and the report. Omit command text and outputs. */
export function checkMetrics(counts: JobCounts | undefined, assembly: Omit<Assembly, 'results'> | undefined) {
  return {
    jobs: { total: counts?.jobs ?? 0, kept: counts?.kept ?? 0, flakyCommands: counts?.flaky.length ?? 0 },
    assembly: assembly?.stats ? { revision: assembly.revision, ...assembly.stats, shared: assembly.stats.commands - assembly.stats.submitted } : null,
  }
}

const repoPath = (path: string) => FileSystem.normalize('/' + path).replace(/^\/+/, '')
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value))

export function treeRevision(base: string, layers: Overlay[]): Promise<string> {
  return artifactId(bytes([base, flattenLayers(layers)]))
}

/** Each owner has one parent and one position in its table. This also bounds recursion through stored manifests. */
export function directChild(parent: string, id: string): boolean {
  if (typeof id !== 'string' || !id.startsWith(parent + '.') || parent.split('.').length > unitLimits.depth) return false
  const suffix = id.slice(parent.length + 1)
  return /^[1-9]\d*$/.test(suffix) && Number(suffix) <= unitLimits.children
}

function validManifest(owner: string, value: Manifest): boolean {
  const strings = (items: unknown) => Array.isArray(items) && items.every((item) => typeof item === 'string')
  if (!strings(value?.frozen) || !Array.isArray(value.children) || value.children.length > unitLimits.children) return false
  const seen = new Set<string>()
  for (const child of value.children) {
    if (!directChild(owner, child?.owner) || seen.has(child.owner) || !strings(child.files) || typeof child.manager !== 'boolean') return false
    if (child.manifest !== undefined && (!child.manager || typeof child.manifest !== 'string')) return false
    if (!Array.isArray(child.commands) || child.commands.some((cmd) => typeof cmd?.name !== 'string' || typeof cmd.command !== 'string' || !cmd.command.trim())) return false
    seen.add(child.owner)
  }
  return true
}

async function readManifest(owner: string, id: string, data: Uint8Array): Promise<Manifest | undefined> {
  if (await artifactId(data) !== id) return
  try {
    const manifest = JSON.parse(new TextDecoder().decode(data)) as Manifest
    return validManifest(owner, manifest) ? manifest : undefined
  } catch {
    return undefined
  }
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
    children: state.children().flatMap((id) => {
      const child = state.child(id)
      if (!child || child.unit.id !== id) throw new Error(`Missing child record for ${id}`)
      if (child.state === 'ended') return []
      if (!child.union) throw new Error(`Missing union for ${child.unit.id}. Message this unit to report again.`)
      return [obligation(child.unit, child.union, child.manifest)]
    }),
  }
  if (!validManifest(record.unit.id, manifest)) throw new Error(`Invalid child evidence for ${record.unit.id}`)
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
      if (!entry.manifest || !data) {
        results[entry.owner] = 'Missing descendant checks. Message this manager to report again.'
        return
      }
      children = await readManifest(entry.owner, entry.manifest, data)
      if (!children) {
        results[entry.owner] = 'Invalid descendant checks. Message this manager to report again.'
        return
      }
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
  // Keep one short verdict per command, even if a passing check emits a large log.
  const observed = new Map<string, string>()
  await checkPool(host.services, [...jobs.values()], async (cmd) => {
    const rows = await deps.jobs.run([union], [cmd], { retry: true })
    const [row] = rows
    if (rows.length === 1 && row?.name === cmd.name && row.command === cmd.command)
      observed.set(cmd.command, row.status === 'pass' && row.exit_code === 0 ? 'pass' : `${cmd.command} (exit ${row.exit_code ?? 'none'}) ${cutOutput(row.output, 500)}`)
  })
  let issued = 0
  for (const [owner, commands] of owners) {
    issued += commands.length
    results[owner] = 'pass'
    for (const { command } of commands) {
      const result = observed.get(command)
      if (result === 'pass') continue
      results[owner] = result ?? `No result for ${command}`
      break
    }
  }
  const failed = Object.entries(results).filter(([, status]) => status !== 'pass')
  const previous = host.ledger.get<Assembly>(keys.assembled)
  const prior = previous?.stats
  const stats: AssemblyStats = {
    attempts: (prior?.attempts ?? 0) + 1,
    failedAttempts: (prior?.failedAttempts ?? 0) + Number(failed.length > 0),
    repeatedRevision: (prior?.repeatedRevision ?? 0) + Number(previous?.revision === revision),
    owners: Object.keys(results).length,
    failedOwners: failed.length,
    commands: (prior?.commands ?? 0) + issued,
    submitted: (prior?.submitted ?? 0) + jobs.size,
    lastFailure: failed.length ? { revision, count: failed.length, owners: failed.slice(0, 10).map(([owner]) => owner) } : prior?.lastFailure ?? null,
  }
  host.ledger.put(keys.assembled, { revision, results, stats } satisfies Assembly)
  if (failed.length) {
    // Repeated failures of one shared command must leave room for independent faults.
    const groups = new Map<string, string[]>()
    for (const [owner, detail] of failed) {
      const ids = groups.get(detail)
      if (ids) ids.push(owner)
      else groups.set(detail, [owner])
    }
    const details = [...groups].slice(0, 10).map(([detail, ids]) => `${ids.slice(0, 5).join(', ')}${ids.length > 5 ? ` and ${ids.length - 5} more` : ''}: ${detail}`)
    throw new Error([`the oracle fails. Missing passing evidence on the assembled tree (${failed.length}). Fix the cause and report again.`, ...details].join('\n'))
  }
}
