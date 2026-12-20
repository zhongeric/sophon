import { artifactId, isArtifactId } from '../../artifacts.ts'
import { isProtected, repoConfigFile } from '../../checks.ts'
import { countJobs, flattenLayers } from '../../job-keys.ts'
import type { Ledger } from '../../ledger.ts'
import { unionOverlays, type JobPool, type Overlay } from '../../overlay.ts'
import { inScope } from '../../plan.ts'
import { pool } from '../../pool.ts'
import { StopError } from '../../stop.ts'
import type { UnitObjects } from '../../unit-objects.ts'
import { oracleCommands, type Unit } from '../../units.ts'
import type { SwarmDeps, SwarmInput } from '../swarm.ts'
import { directChild, treeRevision, type Assembly } from './evidence.ts'
import { keys, rootId, type ChildEntry, type UnitRecord } from './types.ts'

const limit = 3000
const planKey = 'swarm-stack:manifest'
const resultKey = 'swarm-stack:published'
const digest = (value: unknown) => artifactId(new TextEncoder().encode(JSON.stringify(value)))
const written = (overlay: Overlay) => Object.keys(overlay).filter(path => overlay[path] !== null).sort()

type Part = {
  branch: string
  baseRef: string
  groups: string[]
  files: string[]
  revision: string
  checkedOwners: number
  commands: number
  checks: string
  joined: string[]
}

type Receipt = { number: number; url: string; head: string }

export type DraftPart = {
  branch: string
  baseRef: string
  base: string
  target: string
  targetRef: string
  previous?: string
  changes: Overlay
  manifest: string
  title: string
  body: string
}

/** The only remote action is to publish one draft against its exact predecessor. */
export type SwarmStack = {
  prepare(request: { base: string; baseRef: string; protectedPaths: string[] }): Promise<{ target: string; jobs?: JobPool }>
  publish(draft: DraftPart): Promise<Receipt>
  verify?(branch: string, manifest: string, receipt: Receipt): Promise<void>
}

type Owner = { unit: Unit; changes: Overlay }
type Group = { id: string; changes: Overlay; owners: Owner[] }
type Run = {
  input: SwarmInput
  /** Digest of checked review receipts on the frozen assembly. */
  review?: string
  objects: Pick<UnitObjects, 'ledger'>
  jobs: JobPool
  platform: Pick<SwarmDeps, 'files' | 'ledger' | 'checkWindow' | 'blobs'> & { stack?: SwarmStack }
}

function requireThat(value: unknown, message: string): asserts value {
  if (!value) throw new StopError('Stacked delivery stopped. ' + message)
}

/** Check explicit files before starting and the actual changes after directory expansion. */
export function checkStackSize(owner: string, count: number) {
  requireThat(count <= limit, owner + ' has ' + count + ' paths. Split the work into groups of at most ' + limit + ' files.')
}

/** Reconcile each owner with the copy held by its manager and the final, checked union. */
async function collect({ input, objects, platform }: Run) {
  const root = objects.ledger(rootId)
  const assembly = root.get<Assembly>(keys.assembled)
  const union = root.get<Overlay>(keys.union)
  requireThat(assembly && union && assembly.revision === await treeRevision(input.base, [union]), 'Missing matching assembled evidence.')
  const protectedPaths = new Set([repoConfigFile, ...Object.keys(union)])
  const groups: Group[] = []
  const seen = new Set<string>()
  const visit = (id: string, parent: string | null, group: Group, expected?: ChildEntry) => {
    const ledger = objects.ledger(id)
    const record = ledger.get<UnitRecord>(keys.record)
    requireThat(!seen.has(id) && record?.unit.id === id && record.parent === parent && record.state === 'idle' &&
      record.reports.at(-1)?.status === 'done' && assembly.results[id] === 'pass', 'Missing passing owner ' + id)
    seen.add(id)
    const { unit } = record
    const changes = unit.kind === 'build' ? ledger.get<Overlay>(keys.overlay) ?? {} : ledger.get<Overlay>(keys.union)
    requireThat(changes, 'Missing union for ' + id)
    if (expected) {
      requireThat(expected.last?.status === 'done' && expected.state === 'idle' && expected.union &&
        expected.unit.kind === unit.kind && JSON.stringify(expected.unit.oracle) === JSON.stringify(unit.oracle) &&
        JSON.stringify(expected.unit.scope) === JSON.stringify(unit.scope) &&
        JSON.stringify(flattenLayers([expected.union])) === JSON.stringify(flattenLayers([changes])), 'Mismatched owner ' + id)
      requireThat(Object.keys(changes).every(path => inScope(path, unit.scope)), 'Changes outside the scope of ' + id)
    }
    for (const file of unit.oracle.files) protectedPaths.add(file.replace(/^\/+/, ''))
    group.owners.push({ unit, changes })
    for (const childId of ledger.get<string[]>(keys.children) ?? []) {
      const entry = ledger.get<ChildEntry>(keys.child(childId))
      requireThat(directChild(id, childId) && entry?.unit.id === childId, 'Invalid child of ' + id)
      if (entry.state === 'ended' && entry.ended) continue
      requireThat(entry.union && !entry.ended, 'Missing active child union for ' + childId)
      let childGroup = group
      if (id === rootId) {
        checkStackSize(childId, Object.keys(entry.union).length)
        childGroup = { id: childId, changes: entry.union, owners: [] }
        groups.push(childGroup)
      }
      visit(childId, id, childGroup, entry)
    }
  }
  const interfaces = root.get<Overlay>(keys.overlay) ?? {}
  const frozen = root.get<UnitRecord>(keys.record)?.frozen
  requireThat(frozen && Object.keys(interfaces).every(path => frozen.includes(path) && interfaces[path]) &&
    frozen.every(path => Object.hasOwn(interfaces, path)), 'The root interfaces differ from the frozen files.')
  const first: Group = { id: rootId, changes: interfaces, owners: [] }
  groups.push(first)
  visit(rootId, null, first)
  requireThat(Object.keys(assembly.results).length === seen.size, 'Assembled owners differ from the live units.')
  const joined = unionOverlays(groups.map(group => group.changes))
  requireThat(!joined.conflicts.length && await treeRevision(input.base, [joined.overlay]) === assembly.revision,
    'The root interfaces and subtrees do not partition the checked union.')
  requireThat(Object.keys(union).length, 'There are no files to deliver.')
  await pool(Object.entries(union), platform.checkWindow ?? 8, async ([path, entry]) => {
    requireThat(!isProtected(input.config, path) && !/[\\\x00-\x1f]/.test(path) &&
      !path.split('/').some(p => !p || p === '.' || p === '..' || p.toLowerCase() === '.git'), 'Unsafe file path in the delivery.')
    if (!entry) return
    const bytes = await platform.blobs.get(entry.blob)
    requireThat(bytes && bytes.length === entry.size && await artifactId(bytes) === entry.blob, 'Missing or corrupt blob for ' + path)
  })
  return { groups, assembly, protectedPaths: [...protectedPaths].sort() }
}

/** Check the root and each current owner on the exact tree that this draft will expose. */
async function checkPrefix(run: Run, jobs: JobPool, owners: Owner[], changes: Overlay) {
  const commands = new Map<string, { name: string; command: string; owner: string }>()
  const obligations = []
  for (const { unit, changes: own } of owners) {
    const resolved = oracleCommands(unit.oracle, run.input.config, written(unit.id === rootId ? changes : own))
    if (!resolved.length) return { failed: unit.id + ' has no matching oracle command' }
    obligations.push([unit.id, resolved])
    for (const cmd of resolved) if (!commands.has(cmd.command)) commands.set(cmd.command, { ...cmd, owner: unit.id })
  }
  const results = await pool([...commands.values()], run.platform.checkWindow ?? 8, async ({ name, command, owner }) => {
    const rows = await jobs.run([changes], [{ name, command }], { retry: true })
    const row = rows[0]
    requireThat(rows.length === 1 && row?.name === name && row.command === command &&
      ((row.status === 'pass' && row.exit_code === 0) || (row.status === 'fail' && row.exit_code !== null &&
      Number.isInteger(row.exit_code) && row.exit_code > 0 && row.exit_code < 124)), 'No reliable result for ' + owner + ' ' + name)
    return row.status === 'fail' ? owner + ' failed ' + name + ' (exit ' + row.exit_code + ')' : null
  })
  return { failed: results.find(Boolean), commands: commands.size, checks: await digest(obligations) }
}

async function plan(run: Run, stack: SwarmStack) {
  const { input } = run
  const { groups, assembly, protectedPaths } = await collect(run)
  const { base, baseRef, runId } = input
  const { target, jobs } = await stack.prepare({ base, baseRef, protectedPaths })
  if (input.review) {
    requireThat(run.review && isArtifactId(run.review), 'Missing checked review receipts.')
    requireThat(target === base, 'The reviewed base changed. Review the new base in a new run before publication.')
  }
  requireThat(target && (target === base || jobs), 'A changed base needs its own check pool.')
  const checks = jobs ? countJobs(jobs, run.platform.ledger) : run.jobs
  const owners: Owner[] = []
  const parts: Part[] = []
  let previous = baseRef
  let pending: Group[] = []
  let joined: string[] = []
  const layers: Overlay[] = []
  const lastChange = groups.findLastIndex(group => Object.keys(group.changes).length > 0)
  for (const [index, group] of groups.entries()) {
    pending.push(group)
    owners.push(...group.owners)
    layers.push(group.changes)
    const last = index === groups.length - 1
    if (!last && (index >= lastChange || !Object.keys(group.changes).length)) continue
    const changes = flattenLayers(layers)
    const files = pending.flatMap(item => Object.keys(item.changes)).sort()
    checkStackSize(group.id, files.length)
    const check = await checkPrefix(run, checks, owners, changes)
    if (check.failed) {
      requireThat(!last, 'The complete stack fails on ' + target + '. ' + check.failed)
      joined.push('Through ' + group.id + ' ' + check.failed)
      continue
    }
    requireThat(check.checks && check.commands, 'Missing prefix evidence.')
    const branch = 'factory/' + runId + '-part-' + String(parts.length + 1).padStart(3, '0')
    parts.push({ branch, baseRef: previous, groups: pending.map(item => item.id), files,
      revision: await treeRevision(target, [changes]), checkedOwners: owners.length, commands: check.commands, checks: check.checks, joined })
    previous = branch
    pending = []
    joined = []
  }
  const manifest = {
    version: 1, runId, base, baseRef, target, assembly: assembly.revision,
    ...(input.review ? { review: run.review } : {}),
    owners: groups.flatMap(group => group.owners.map(({ unit }) =>
      ({ id: unit.id, group: group.id, kind: unit.kind, scope: unit.scope, oracle: unit.oracle }))),
    parts,
  }
  return { manifest, sha256: await digest(manifest), union: flattenLayers(layers) }
}

/** Check every prefix before the first push. The same plan and branch names must survive a restart. */
export async function deliverStack(run: Run, title: string, body: string): Promise<Receipt> {
  const { platform: { files, ledger, stack } } = run
  requireThat(stack, 'This platform cannot open stacked drafts.')
  const { manifest, sha256, union } = await plan(run, stack)
  const prior = ledger.get<string>(planKey)
  requireThat(prior === undefined || prior === sha256, 'The delivery plan changed after preparation. Inspect swarm-delivery.json before starting a new run.')
  ledger.put(planKey, sha256)
  const published: Receipt[] = ledger.get<Receipt[]>(resultKey) ?? []
  requireThat(published.length <= manifest.parts.length && (!published.length || prior), 'Unexpected draft receipts.')
  for (const [i, receipt] of published.entries()) {
    requireThat(receipt?.head && receipt.url && Number.isSafeInteger(receipt.number) && receipt.number > 0, 'Invalid stored receipt.')
    await stack.verify?.(manifest.parts[i]!.branch, sha256, receipt)
  }
  const save = () => files.write('swarm-delivery.json', JSON.stringify({ sha256, manifest, published }, null, 2) + '\n')
  save()
  for (const [index, part] of manifest.parts.entries()) {
    if (published[index]) continue
    ledger.safePoint?.()
    const label = '[' + (index + 1) + '/' + manifest.parts.length + '] '
    const header = [
      label + 'Draft for ' + part.groups.join(', ') + '. Review in stack order. Check CI before merging.',
      'This revision passed the oracles of ' + part.checkedOwners + ' owners on ' + manifest.target + '.',
      'Checked revision `' + part.revision + '`. Manifest `' + sha256 + '`.',
      ...part.joined.slice(0, 5).map(line => line.slice(0, 120)), '',
      '## Full swarm run', '',
    ].join('\n')
    const result = await stack.publish({
      branch: part.branch, baseRef: part.baseRef, previous: published.at(-1)?.head,
      base: manifest.base, target: manifest.target, targetRef: manifest.baseRef, manifest: sha256,
      changes: Object.fromEntries(part.files.map(path => [path, union[path]!])),
      title: label + title.slice(0, 220), body: header + '\n' + body,
    })
    requireThat(result.head && result.url && Number.isSafeInteger(result.number) && result.number > 0, 'Invalid draft receipt.')
    published.push(result)
    ledger.put(resultKey, [...published])
    save()
  }
  return published.at(-1)!
}

export function stackSummary(ledger: Ledger): string {
  const drafts = ledger.get<Receipt[]>(resultKey) ?? []
  return ['Drafts in order of review', ...drafts.map((draft, i) => (i + 1) + '. ' + draft.url),
    'See swarm-delivery.json for the owners, files and checks of each draft. Check CI before merging.'].join('\n')
}
