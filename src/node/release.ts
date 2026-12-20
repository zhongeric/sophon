import { readFileSync, realpathSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { candidate, digest } from '../core/research-release.ts'
import { loadResearchDomain, parseResearchConfig } from '../core/research.ts'
import { nodeArtifacts } from './artifacts.ts'
import { gitTree } from './git.ts'
import { journal, journalPath, notebook, preview, publish, readAt, row, type Notebook } from './research-outreach.ts'

const usage = `./sophon release --repo notebook --run directory --hypothesis hyp-001 [--json]
./sophon release --repo notebook --run directory --hypothesis hyp-001 --submit SHA256 --comment ID [--json]

First inspect the local evidence and exact submission preview. Only --submit can create
a GitHub issue, after verification of the merged PR and an authorized /go comment.
See docs/specs/research-release.md.`

/** Do not use the resumable ledger here. It repairs truncated logs in place. */
export function researchSnapshot(dir: string) {
  const state = row(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')))
  const journal = readFileSync(join(dir, 'state.log.jsonl'), 'utf8')
  if (!journal.endsWith('\n')) throw new Error('incomplete research journal')
  const replay = new Map<string, unknown>()
  for (const line of journal.trimEnd().split('\n')) {
    const { key, value } = row(JSON.parse(line))
    if (typeof key !== 'string' || !key.length || value === undefined) throw new Error('invalid research journal entry')
    replay.set(key, value)
  }
  for (const key of new Set([...Object.keys(state), ...replay.keys()])) {
    if (JSON.stringify(state[key]) !== JSON.stringify(replay.get(key))) throw new Error('run state diverges from its journal at ' + key)
  }
  return { state, journal }
}

/** The exact submitted dossier and prereg must also exist unchanged on the notebook main. */
export async function releaseCandidate(book: Notebook, runDir: string, hypothesis: string) {
  const dir = realpathSync(runDir)
  const { state, journal } = researchSnapshot(dir)
  if (typeof state.repo !== 'string' || realpathSync(state.repo) !== realpathSync(book.dir)) throw new Error('run belongs to another notebook')
  const base = row(state.input).base
  if (typeof base !== 'string') throw new Error('missing run base')
  const config = await readAt(book.dir, base, '.agent-factory.json')
  const { confirmation, ...research } = row(JSON.parse(config).research)
  const holdout = row(confirmation).sha256
  if (typeof holdout !== 'string') throw new Error('missing preregistered confirmation hash')
  const domain = await loadResearchDomain(parseResearchConfig(research, 'run base'), gitTree(book.dir, base).files, 'run base')
  const artifacts = nodeArtifacts(dir)
  const result = await candidate({
    run: basename(dir), hypothesis, state, holdout, checklist: domain.checklist,
    report: readFileSync(join(dir, 'report.md'), 'utf8'),
    read: (commit, path) => readAt(book.dir, commit, path),
    async artifact(id) {
      const bytes = await artifacts.get(id)
      if (!bytes) throw new Error('missing local artifact ' + id)
      return bytes
    },
  }, book.policy)
  if (await readAt(book.dir, book.main, result.dossierPath) !== result.dossier ||
    await readAt(book.dir, book.main, result.path) !== result.prereg)
    throw new Error('the dossier or prereg on main differs from the reviewed revision')
  result.publication.evidence.push(await digest(journal), await digest(config))
  return result
}

export async function merged(book: Notebook, pr: number, head: string) {
  const record = row(await book.api(`repos/${book.policy.repository}/pulls/${pr}`))
  if (record.number !== pr || record.merged !== true || record.draft !== false ||
    row(record.base).ref !== 'main' || row(record.head).sha !== head ||
    row(row(record.head).repo).full_name !== book.policy.repository)
    throw new Error('expected the confirmed PR head merged into notebook main')
}

export async function release(args: string[]) {
  const { values } = parseArgs({ args, options: {
    repo: { type: 'string' }, run: { type: 'string' }, hypothesis: { type: 'string' },
    submit: { type: 'string' }, comment: { type: 'string' },
    json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } })
  if (values.help) return usage
  if (!values.run || !values.hypothesis || (values.submit !== undefined) !== (values.comment !== undefined) ||
    (values.submit !== undefined && !/^[0-9a-f]{64}$/.test(values.submit))) throw new Error(usage)
  const book = await notebook(values.repo ?? '.')
  const result = await releaseCandidate(book, resolve(values.run), values.hypothesis)
  const store = journal(journalPath(book))
  try {
    const plan = await store.plan(result.publication, book, new Date())
    if (!values.submit) return values.json ? JSON.stringify(plan) : 'Local preview. Nothing sent.\n\n' + preview(plan)
    if (plan.scope !== values.submit) throw new Error('submission scope changed. Inspect a new preview')
    await merged(book, result.pr, result.final)
    const receipt = await publish(book, store, plan, Number(values.comment))
    return values.json ? JSON.stringify(receipt) : receipt.url
  } finally {
    store.close()
  }
}

if (fileURLToPath(import.meta.url) === process.argv[1])
  release(process.argv.slice(2)).then(console.log, error => { console.error(error.message); process.exitCode = 1 })
