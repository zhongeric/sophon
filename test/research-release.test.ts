import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { approval, candidate, digest, outreachPolicy, prepare, type ReleaseInput } from '../src/core/research-release.ts'
import { nodeArtifacts } from '../src/node/artifacts.ts'
import { git } from '../src/node/git.ts'
import { merged, release, releaseCandidate, researchSnapshot } from '../src/node/release.ts'
import { journal, publish, type Notebook } from '../src/node/research-outreach.ts'
import { notebook, sweepConfig } from './support/research.ts'
import { tempDir } from './support/temp.ts'

const repository = 'owner/lab'
const policy = outreachPolicy({ repository, approval_issue: 7, approvers: ['scientist'], submission: 'society/inbox' })
const run = 'research-20261220-100000'
const hypothesis = 'hyp-001'
const base = 'a'.repeat(40)
const final = 'b'.repeat(40)
const head = 'c'.repeat(40)
const holdout = '1'.repeat(64)
const pin = '2'.repeat(64)
const now = new Date('2026-12-20T11:00:00Z')
const tick = new Date('2026-12-20T11:00:02Z')
const step = (result: unknown) => ({ result })
const markdown = '# Prereg hyp-001 v1\nKnown recall: 0.8\n'
const identity = { holdout, trials: 10 }

async function fixture(
  change?: 'quote' | 'index' | 'reproduction' | 'prereg' | 'wrong final' | 'wrong table' | 'no claims' | 'uncited' | 'unlisted' | 'foreign freeze',
  revisions = { base, final, head },
) {
  const { base, final, head } = revisions
  const runAndBase = { version: 1, run, base, head }
  const data = new Map<string, Uint8Array>()
  const save = async (item: unknown) => {
    const text = JSON.stringify(item) + '\n'
    const id = await digest(text)
    data.set(id, Buffer.from(text))
    return id
  }
  const prereg = await digest(markdown)
  const path = 'prereg/hyp-001-v1.md'
  const frozen = { hypothesis, path, version: 1, commit: base, sha256: prereg }
  const description = 'red dwarf star'
  const row = { designation: description }
  const table = await save({ candidates: [row] })
  const selection = await save({
    ...runAndBase, ...identity,
    items: [{
      hypothesis, prereg, markdown, table, trials: 10,
      labels: [{ index: 0, artifact: table, label: 'keep', quote: change === 'quote' ? 'no such quote' : description }],
      candidates: [{ index: 0, row: change === 'wrong table' ? {} : row }],
    }],
  })
  const recovered = change === 'index' ? [1] : [0]
  const result = { hypothesis, prereg, outcome: 'recovered', recovered }
  const artifact = await save({ ...identity, selection, results: [result] })
  const receipt = { ...runAndBase, ...identity, selection, artifact, final, attempt: 1 }
  const verified = await save({ ...receipt, final: change === 'wrong final' ? base : final })
  const confirmation = { ...receipt, ...result, table, verified }
  const known = await save({ recovered: 9 })
  const inject = await save({ completeness: 0.8 })
  const analysis = await save({ candidate: description })
  const replay = await save({ outputs: { known, inject, analysis: change === 'reproduction' ? table : analysis } })
  const claims = [{ statement: 'A candidate', location: 'artifact:' + analysis, evidence: description }]
  if (change !== 'uncited') claims.push({ statement: 'Recovered', location: 'artifact:' + artifact, evidence: JSON.stringify(result) })
  const writer = {
    outcome: 'candidate', summary: description, claims: change === 'no claims' ? [] : claims,
    checklist: [{ item: 'artifact check', status: 'ruled_out', evidence: description, location: 'artifact:' + analysis }],
    completeness: [inject], false_positives: [inject], coverage: 'One field', trials: 10, reproduce: 'python -m domains reproduce',
  }
  const report = '# Research run: READY\n'
  const state = {
    input: { runId: run, base, baseRef: 'main' },
    result: { frozen: change === 'foreign freeze' ? [frozen, {}] : [frozen], status: 'ready', pr: { number: 6, url: 'https://github.com/' + repository + '/pull/6' } },
    commented: report,
    'step:ready': step(true),
    'step:review.1': step({ head: final, final, pass: true }),
    'step:freeze.hyp-001': step(frozen),
    'step:writer.hyp-001': step(writer),
    'step:calibrate.hyp-001.1': step({ pass: true, round: 1, threshold: 0.8, recall: 0.9, outputs: { known, inject } }),
    'step:analysis.hyp-001.1': step({ pass: true, round: 1, outputs: { analysis } }),
    ['step:push.' + final]: step(final),
    ['step:reproduce.hyp-001.' + final]: step({ head: final, pass: true, missing: [], mismatches: [], artifact: replay }),
    'confirmation.hyp-001': confirmation,
  }
  const input: ReleaseInput = {
    run, hypothesis, holdout, state, report, checklist: ['artifact check'],
    async read(commit, file) {
      if (file === path) return change === 'prereg' && commit === final ? markdown + ' ' : markdown
      if (file === 'dossier/hyp-001.md') return [
        '# Dossier hyp-001', '', '- Outcome: candidate', '- Trials: 10',
        '- Holdout test 1 in this notebook clone: recovered (artifact:' + artifact + ')',
        '- Sweep table: artifact:' + table, '- Screening and frozen selection: artifact:' + selection, description,
        ...claims.slice(0, change === 'unlisted' ? 1 : undefined).map(item => item.statement + ' (' + item.location + ': "' + item.evidence + '")'),
      ].join('\n')
      throw new Error('unexpected path ' + file)
    },
    async artifact(id) {
      const bytes = data.get(id)
      if (!bytes) throw new Error('missing artifact ' + id)
      return bytes
    },
  }
  return { input, confirmation, data, writer, analysis }
}

test('R3 builds an exact release from a frozen, reproduced, reviewed and confirmed candidate', async () => {
  assert.match(await release(['-h']), /--submit/)
  await assert.rejects(release(['--approval', '/go']), /Unknown option/)
  const { input, data } = await fixture()
  const result = await candidate(input, policy)
  assert.equal(result.final, final)
  assert.equal(result.pr, 6)
  assert.equal(result.publication.target, 'society/inbox')
  assert.match(result.publication.issue.body, /Program trials: 10/)
  assert.match(result.publication.issue.body, /Holdout attempt: 1/)
  for (const id of data.keys()) assert.ok(result.publication.evidence.includes(id), id)
  assert.doesNotMatch(result.publication.issue.body, /red dwarf star|Known recall|private|localhost/)
})

test('release previews the private confirmation protocol pinned to the run base, ignoring working tree edits', async t => {
  const sweep = sweepConfig()
  const research = {
    ...sweep, calibration_policy: 'frozen',
    commands: { ...sweep.commands, evaluate: 'evaluate {selection} {holdout}' },
    confirmation: { sha256: holdout, batch_size: 2, max_candidates: 2, reproduce: 'replay {selection} {holdout}' },
  }
  const config = { checks: { smoke: 'true' }, research }
  const { repo, base } = notebook({
    config,
    committed: { 'research/checklist.md': '- artifact check\n', 'prereg/hyp-001-v1.md': markdown },
    uncommitted: { '.agent-factory.json': '{}' },
  })
  // The dossier binds the selection and result. The reproduction receipt also binds the subsequent dossier commit.
  const selection = await fixture(undefined, { base, head: base, final })
  const path = 'dossier/hyp-001.md'
  mkdirSync(join(repo, 'dossier'))
  writeFileSync(join(repo, path), await selection.input.read(base, path))
  await git(repo, 'add', path)
  await git(repo, 'commit', '-q', '-m', 'synthetic dossier')
  const main = (await git(repo, 'rev-parse', 'HEAD')).trim()
  const { input, data, confirmation } = await fixture(undefined, { base, head: base, final: main })
  const dir = join(tempDir(t, 'release-'), run)
  mkdirSync(dir)
  const state = { ...input.state, repo }
  writeFileSync(join(dir, 'state.json'), JSON.stringify(state))
  writeFileSync(join(dir, 'state.log.jsonl'), Object.entries(state).map(([key, value]) => JSON.stringify({ key, value }) + '\n').join(''))
  writeFileSync(join(dir, 'report.md'), input.report)
  const artifacts = nodeArtifacts(dir)
  for (const bytes of data.values())
    await artifacts.put(bytes, { source: { command: 'fixture' }, media_type: 'application/json', labels: {} })
  const book: Notebook = { dir: repo, policy, main, pin, config: '', async api() { throw new Error('unexpected API call') } }
  const result = await releaseCandidate(book, dir, hypothesis)
  assert.equal(result.final, main)
  assert.ok(result.publication.evidence.includes(confirmation.verified))
  assert.ok(result.publication.evidence.includes(await digest(JSON.stringify(config))))
})

test('release refuses incomplete, stale or inconsistent evidence at each link', async () => {
  for (const problem of ['quote', 'index', 'reproduction', 'prereg', 'wrong final', 'wrong table', 'no claims', 'uncited', 'unlisted', 'foreign freeze'] as const)
    await assert.rejects(candidate((await fixture(problem)).input, policy))
  for (const outcome of ['insufficient', 'inconsistent', 'excluded']) {
    const { input, confirmation } = await fixture()
    Object.assign(confirmation, { outcome })
    await assert.rejects(candidate(input, policy), /verified recovered/)
  }
  for (const missing of ['step:ready', 'step:review.1', 'step:writer.hyp-001', 'confirmation.hyp-001', 'step:reproduce.hyp-001.' + final]) {
    const { input } = await fixture()
    delete input.state[missing]
    await assert.rejects(candidate(input, policy))
  }
  const { input, data, analysis } = await fixture()
  data.set(analysis, Buffer.from('revised measurements'))
  await assert.rejects(candidate(input, policy), /hash mismatch/)
  const second = await fixture()
  second.input.state['step:calibrate.hyp-001.2'] = step({ pass: false, round: 2 })
  await assert.rejects(candidate(second.input, policy), /calibrate failed/)
  const third = await fixture()
  Object.assign(third.confirmation, { verified: null })
  await assert.rejects(candidate(third.input, policy), /verified recovered/)
})

function comment(scope: string) {
  return {
    id: 99, issue_url: 'https://api.github.com/repos/owner/lab/issues/7', user: { login: 'scientist', type: 'User' },
    created_at: tick.toISOString(), updated_at: tick.toISOString(), body: '/go ' + scope,
  }
}

test('only a fresh authenticated exact /go on the approval issue counts', async () => {
  const { publication } = await candidate((await fixture()).input, policy)
  const { request, scope } = await prepare(publication, policy, pin, now)
  const valid = comment(scope)
  assert.equal((await approval(request, scope, policy, pin, 99, valid, tick)).login, 'scientist')
  for (const wrong of [
    { id: 98 }, { user: { login: 'scientist', type: 'Bot' } }, { user: { login: 'other', type: 'User' } },
    { body: '/go' }, { body: valid.body + '\nextra' }, { body: '/go ' + '0'.repeat(64) },
    { issue_url: valid.issue_url + '8' }, { updated_at: '2026-12-20T12:00:00Z' },
    { created_at: '2020-01-01', updated_at: '2020-01-01' },
  ]) await assert.rejects(approval(request, scope, policy, pin, 99, { ...valid, ...wrong }, tick))
  await assert.rejects(approval(request, scope, policy, pin, 99, valid, new Date('2027-01-01')), /expired/)
  await assert.rejects(approval(request, scope, policy, holdout, 99, valid, tick), /policy/)
  await assert.rejects(approval({ ...request, target: 'other/repo' }, scope, policy, pin, 99, valid, tick), /scope/)
  await assert.rejects(approval({ ...request, issue: { ...request.issue, body: 'changed' } }, scope, policy, pin, 99, valid, tick), /scope/)
})

test('delivery checks the live branch, permission and merged PR and claims a scope once across a lost reply', async t => {
  const dir = tempDir(t, 'outreach-')
  const store = journal(dir)
  const { publication } = await candidate((await fixture()).input, policy)
  const writes: unknown[] = []
  let changed = true
  let permission = 'read'
  const book: Notebook = {
    dir, policy, main: final, pin, config: '',
    async api(path, issue) {
      if (issue) {
        writes.push({ path, issue })
        throw new Error('lost reply')
      }
      if (path.endsWith('/commits/main')) return { sha: changed ? base : final }
      if (path.endsWith('/pulls/6')) return {
        merged: true, draft: false, number: 6, base: { ref: 'main' }, head: { sha: changed ? base : final, repo: { full_name: repository } },
      }
      if (path.endsWith('/permission')) return { permission }
      if (path.endsWith('/issues/comments/99')) return comment(plan.scope)
      throw new Error('unexpected API call ' + path)
    },
  }
  const plan = await store.plan(publication, book, now)
  await assert.rejects(merged(book, 6, final), /confirmed PR/)
  await assert.rejects(publish(book, store, plan, 99, () => tick), /main/)
  changed = false
  await merged(book, 6, final)
  await assert.rejects(publish(book, store, plan, 99, () => tick), /write access/)
  assert.deepEqual(writes, [])
  permission = 'write'
  await assert.rejects(publish(book, store, plan, 99, () => tick), /lost reply/)
  store.close()
  const again = journal(dir)
  await assert.rejects(publish(book, again, plan, 99, () => tick), /already claimed/)
  assert.deepEqual(writes, [{ path: 'repos/society/inbox/issues', issue: publication.issue }])
  again.close()
})

test('a truncated or edited journal fails without a repair or an external write', t => {
  const dir = tempDir(t, 'release-')
  const path = join(dir, 'state.log.jsonl')
  const journal = JSON.stringify({ key: 'a', value: 1 }) + '\n'
  writeFileSync(join(dir, 'state.json'), '{"a":1}')
  writeFileSync(path, journal)
  assert.deepEqual(researchSnapshot(dir), { state: { a: 1 }, journal })
  writeFileSync(path, journal + '{')
  assert.throws(() => researchSnapshot(dir), /incomplete/)
  assert.equal(readFileSync(path, 'utf8'), journal + '{')
  writeFileSync(path, journal.replace('1', '2'))
  assert.throws(() => researchSnapshot(dir), /diverges/)
})

test('standing permissions and arbitrary routes are not a research approval policy', () => {
  const value = { repository, approval_issue: 7, approvers: ['owner'] }
  for (const wrong of [{ submit: 'standing' }, { submission: '../outside' }, { approvers: [] }, { submission: 'https://example.org' }])
    assert.throws(() => outreachPolicy({ ...value, ...wrong }))
})
