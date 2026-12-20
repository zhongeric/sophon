import { MemoryFileSystem } from 'nanocode-ts/bash'
import { artifactId } from '../core/artifacts.ts'
import { isObject } from '../core/config-fields.ts'
import type { Ledger } from '../core/ledger.ts'
import type { Overlay } from '../core/overlay.ts'
import type { DataStore } from '../core/platform.ts'
import type { Answer, Channel, Question } from '../core/questions.ts'
import { untar } from '../core/tar.ts'
import type { SwarmInput } from '../core/workflows/swarm.ts'
import { directChild, treeRevision, type Assembly } from '../core/workflows/swarm/evidence.ts'
import { keys, rootId, runKeys, type SwarmServices, type UserQuestion, type ChildEntry, type UnitRecord } from '../core/workflows/swarm/types.ts'
import { base64, treeWriter } from './trees.ts'

export type Launch = {
  owner: string
  repo: string
  issue: number
  id: string
  model: string
  calls: number
  jobs: number
  image: string
}

export type Frozen = SwarmInput & { archive: string; image: string }

export function swarmTarget(path: string) {
  const match = /^\/swarm\/([\w-]{1,39})\/([A-Za-z0-9_-][\w.-]{0,99})\/([1-9]\d{0,9})\/([A-Za-z0-9_-]{1,48})(?:\/(resume|answer|report|artifact|cancel))?$/.exec(path)
  if (!match) return
  const [, owner, repo, number, id, action] = match
  const target = { owner: owner!.toLowerCase(), repo: repo!.toLowerCase(), issue: Number(number), id: id! }
  return { ...target, action, run: runName(target) }
}

export const runName = (target: Pick<Launch, 'owner' | 'repo' | 'issue' | 'id'>) =>
  target.owner + '/' + target.repo + '#' + target.issue + '/' + target.id

/** Admit explicit work limits only. Per-object USD notices cannot enforce one distributed dollar budget. */
export function limits(body: unknown, fallback: string) {
  if (!isObject(body) || Object.keys(body).some(key => !['model', 'calls', 'jobs'].includes(key)))
    throw new Error('expected an object with only model, calls and jobs')
  const model = body.model === undefined ? fallback : body.model
  if (typeof model !== 'string' || !model.trim()) throw new Error('expected a model ID')
  const bound = (v: unknown, count: number) => {
    if (v === undefined) return count
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1 || v > 10000) throw new Error('limits must be integers from 1 to 10000')
    return v
  }
  return { model, calls: bound(body.calls, 128), jobs: bound(body.jobs, 64) }
}

type Pending = { batch: string; questions: Question[] }

export function openBatch(ledger: Ledger) {
  return (ledger.get<Pending[]>('private:questions') ?? []).find(entry => !ledger.get('private:answers:' + entry.batch))
}

/** Recover a reset between assigning a batch ID and posting the questions. Never infer an answer from a lost post. */
export async function waitForBatch(ledger: Ledger, questions: SwarmServices['questions'], batch: string) {
  const entries = (ledger.get<UserQuestion[]>(runKeys.questions) ?? [])
    .flatMap(q => q.batch === batch && q.id !== null ? [{ ...q.question, id: q.id }] : [])
  if (!ledger.get('posted:' + batch) && !ledger.get('answers:' + batch)) await questions.post(batch, entries)
  const answers = await questions.wait(batch)
  if (!entries.length || entries.some(item => !answers.some(answer => answer.id === item.id))) throw new Error('incomplete answers')
  return answers
}

/** Questions stay on the private admin API. The original question text is part of each answer. */
export function adminChannel(ledger: Ledger): Channel {
  return {
    async post(_id, batch, questions) {
      const entries = ledger.get<Pending[]>('private:questions') ?? []
      if (!entries.some(entry => entry.batch === batch)) ledger.put('private:questions', [...entries, { batch, questions }])
      return { batch, ref: batch, at: new Date().toISOString() }
    },
    async answers({ batch }) {
      return ledger.get<Answer[]>('private:answers:' + batch) ?? null
    },
    where: () => 'the authenticated swarm answer route',
  }
}

export function acceptAnswers(ledger: Ledger, body: unknown): boolean {
  const open = openBatch(ledger)
  if (!open || !isObject(body) || body.batch !== open.batch || !isObject(body.answers)) return false
  const answers = body.answers
  if (Object.keys(body).length !== 2 || Object.keys(answers).length !== open.questions.length) return false
  const reply: Answer[] = []
  for (const q of open.questions) {
    const answer = answers[q.id]
    if (typeof answer !== 'string' || !answer.trim() || answer.length > 4096) return false
    reply.push({ id: q.id, question: q.question, answer, recommended: answer === q.recommendation })
  }
  ledger.put('private:answers:' + open.batch, reply)
  return true
}

/** The archive, inputs and overlays all use one content store, on the run object's own SQLite database. */
export function runBlobs(port: { blobPut(bytes: Uint8Array): Promise<string>; blobGet(id: string): Promise<Uint8Array | null> }): DataStore {
  return {
    put: bytes => port.blobPut(bytes),
    async get(id) {
      const bytes = await port.blobGet(id)
      if (bytes && await artifactId(bytes) !== id) throw new Error('swarm blob integrity check failed')
      return bytes
    },
  }
}

const mib = 1024 * 1024
export function safePath(path: string) {
  if (path.includes('\\') || path.includes('\0') || path.split('/').some(s => !s || s === '.' || s === '..' || s.toLowerCase() === '.git' || s === '__proto__'))
    throw new Error('unsafe path in swarm tree')
}

export async function bounded(body: ReadableStream<Uint8Array>, limit: number) {
  const reader = body.getReader()
  const chunks = []
  let bytes = 0
  for (;;) {
    const chunk = await reader.read()
    if (chunk.done) break
    bytes += chunk.value.byteLength
    if (bytes > limit) {
      await reader.cancel()
      throw new Error('input too large')
    }
    chunks.push(chunk.value)
  }
  const all = new Uint8Array(bytes)
  let at = 0
  for (const part of chunks) {
    all.set(part, at)
    at += part.byteLength
  }
  return all
}

/** Base GitHub archive, gzip-compressed. Refuse links rather than materializing an ambiguous path. */
export async function baseTree(bytes: Uint8Array) {
  const stream = new Blob([new Uint8Array(bytes)]).stream().pipeThrough(new DecompressionStream('gzip') as TransformStream<Uint8Array, Uint8Array>)
  const entries = untar(await bounded(stream, 16 * mib), 1)
  const tree = MemoryFileSystem.create()
  const writer = treeWriter(tree)
  let files = 0
  for (const entry of entries) {
    safePath(entry.path)
    if (entry.type === 'symlink') throw new Error('links are not supported in the swarm base')
    if (entry.type === 'file') {
      if (++files > 20000) throw new Error('too many paths in the swarm base')
      await writer.restore(entry)
    }
  }
  if (!files) throw new Error('empty swarm base')
  return tree
}

export type UnitView = { id: string; children: string[]; complete: boolean; turns: number; state: string; usd?: number }

/** Each manager reads its local child table. The release gate checks each active child on its own object too. */
export function unitView(ledger: Ledger, id: string): UnitView {
  const record = ledger.get<UnitRecord>(keys.record)
  const children: string[] = []
  const seen = new Set<string>()
  let complete = record?.unit.id === id && record.state === 'idle' && !record.ended && record.reports.at(-1)?.status === 'done'
  for (const childId of ledger.get<string[]>(keys.children) ?? []) {
    const entry = ledger.get<ChildEntry>(keys.child(childId))
    if (!directChild(id, childId) || seen.has(childId) || entry?.unit.id !== childId) throw new Error('invalid swarm child table')
    seen.add(childId)
    if (entry.state === 'ended' && entry.ended) continue
    if (entry.ended || entry.state !== 'idle' || entry.last?.status !== 'done' || !entry.union) complete = false
    children.push(childId)
  }
  return { id, complete, children, turns: record?.turns.length ?? 0, state: record?.state ?? 'pending' }
}

/** Deliver only bytes covered by a verified assembled revision. The consumer must apply deletions as well. */
export async function checkedFiles(
  base: string, union: Overlay, assembly: Assembly, units: UnitView[], blobs: DataStore,
) {
  const ids = new Set(units.map(unit => unit.id))
  const active = new Set([rootId, ...units.flatMap(unit => unit.children)])
  if (ids.size !== units.length || ids.size !== active.size || ids.size !== Object.keys(assembly.results).length ||
      units.some(u => !active.has(u.id) || !u.complete || assembly.results[u.id] !== 'pass') ||
      await treeRevision(base, [union]) !== assembly.revision) throw new Error('assembly evidence mismatch')
  let bytes = 0
  const files = []
  for (const [path, entry] of Object.entries(union)) {
    safePath(path)
    if (!entry) {
      files.push({ path, remove: true })
      continue
    }
    const data = await blobs.get(entry.blob)
    if (!data || data.length !== entry.size || await artifactId(data) !== entry.blob) throw new Error('overlay evidence mismatch')
    bytes += data.length
    if (bytes > 8 * mib) throw new Error('result too large for a single download')
    files.push({ path, mode: entry.mode, sha256: entry.blob, base64: base64(data) })
  }
  return { base, revision: assembly.revision, files }
}
