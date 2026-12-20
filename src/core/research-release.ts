import { artifactId, isArtifactId } from './artifacts.ts'
import { checkDossier } from './claims.ts'
import { preregThreshold } from './research-commands.ts'

const encoder = new TextEncoder()
export const digest = (text: string) => artifactId(encoder.encode(text))

export type Outreach = {
  repository: string
  approval_issue: number
  approvers: string[]
  interests: string[]
  submission?: string
}

export type Issue = { title: string; body: string }
export type Publication = {
  action: 'digest' | 'proposal' | 'submission'
  key: string
  target: string
  evidence: string[]
  issue: Issue
}
export type Request = Publication & {
  version: 1
  repository: string
  policy: string
  approvalIssue: number
  created: string
}

type Row = Record<string, unknown>

function requireThat(ok: unknown, problem: string): asserts ok {
  if (!ok) throw new Error(problem)
}

function object(value: unknown, label: string): Row {
  requireThat(value && typeof value === 'object' && !Array.isArray(value), `missing or invalid ${label}`)
  return value as Row
}

function strings(value: unknown, label: string): string[] {
  requireThat(Array.isArray(value) && value.every(item => typeof item === 'string' && item.trim() === item && item.length > 0), `invalid ${label}`)
  return value
}

const login = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/
const repoName = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,99}$/
const sha = (value: unknown): value is string => typeof value === 'string' && isArtifactId(value)
const revision = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value)
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0

/** This policy comes only from the notebook's trusted main branch. No run can nominate its approver. */
export function outreachPolicy(input: unknown): Outreach {
  const value = object(input, 'outreach policy')
  requireThat(Object.keys(value).every(key => ['repository', 'approval_issue', 'approvers', 'interests', 'submission'].includes(key)), 'unknown outreach setting')
  const { repository, approval_issue, submission } = value
  const approvers = strings(value.approvers, 'approvers')
  const interests = strings(value.interests ?? [], 'interests')
  requireThat(typeof repository === 'string' && repoName.test(repository) && positive(approval_issue), 'expected repository and approval_issue')
  requireThat(submission === undefined || (typeof submission === 'string' && repoName.test(submission)), 'submission must be a GitHub repository')
  requireThat(approvers.length && approvers.every(name => login.test(name)), 'expected approved GitHub logins')
  requireThat(interests.length <= 100 && interests.every(term => term.length <= 100), 'too many or long interests')
  return { repository, approval_issue, approvers, interests, submission }
}

/** Bind the exact UTF-8 POST body, route, action, evidence and trusted policy before any approval. */
export async function prepare(publication: Publication, policy: Outreach, pin: string, now: Date) {
  const target = publication.action === 'submission' ? policy.submission : policy.repository
  requireThat(publication.target === target && sha(pin), 'destination or policy mismatch')
  requireThat(publication.evidence.length && publication.evidence.every(sha), 'missing evidence')
  const { title, body } = publication.issue
  requireThat(title.trim() && !/[\r\n]/.test(title) && title.length <= 240 && body.trim() && encoder.encode(body).length <= 60_000, 'issue title or body outside limits')
  const request: Request = {
    ...publication, version: 1, repository: policy.repository, policy: pin,
    approvalIssue: policy.approval_issue, created: now.toISOString(),
  }
  return { request, scope: await digest(JSON.stringify(request)) }
}

/** Accept only a fresh unedited human comment read directly from the GitHub API. */
export async function approval(
  request: Request, scope: string, policy: Outreach, pin: string, id: number, comment: unknown, now: Date,
) {
  requireThat(sha(scope) && scope === await digest(JSON.stringify(request)), 'scope does not match the prepared request')
  requireThat(request.version === 1 && request.repository === policy.repository && request.policy === pin &&
    request.approvalIssue === policy.approval_issue &&
    request.target === (request.action === 'submission' ? policy.submission : policy.repository), 'outreach policy changed')
  const row = object(comment, 'GitHub comment')
  const user = object(row.user, 'GitHub user')
  const expected = `https://api.github.com/repos/${policy.repository}/issues/${policy.approval_issue}`
  requireThat(positive(id) && row.id === id && row.issue_url === expected && user.type === 'User' &&
    typeof user.login === 'string' && policy.approvers.includes(user.login), 'untrusted approval source')
  requireThat(row.body === '/go ' + scope, 'expected an exact /go comment for this scope')
  const issued = Date.parse(request.created)
  const at = Date.parse(String(row.created_at))
  requireThat(row.created_at === row.updated_at && issued <= at && at <= now.getTime() && now.getTime() - issued <= 7 * 86400_000, 'edited, expired or stale approval')
  return { id, login: user.login, created: String(row.created_at), scope }
}

export type ReleaseInput = {
  run: string
  hypothesis: string
  report: string
  state: Record<string, unknown>
  checklist: string[]
  holdout: string
  read(commit: string, path: string): Promise<string>
  artifact(id: string): Promise<Uint8Array>
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** Recheck local scientific evidence, including the links between blinded selection, results and final verification. */
export async function candidate(input: ReleaseInput, policy: Outreach) {
  const { state, run, hypothesis, report } = input
  requireThat(policy.submission, 'the base policy has no submission destination')
  requireThat(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(run) && /^hyp-[0-9]+$/.test(hypothesis), 'invalid run or hypothesis')
  const step = (key: string) => object(state['step:' + key], key).result
  const start = object(state.input, 'run input')
  const end = object(state.result, 'run result')
  const review = object(step('review.1'), 'review')
  const pr = object(end.pr, 'dossier PR')
  requireThat(start.runId === run && revision(start.base) && start.baseRef === 'main' &&
    report.startsWith('# Research run: READY\n') && report === state.commented && end.status === 'ready' &&
    step('ready') === true && review.pass === true && positive(pr.number) &&
    pr.url === `https://github.com/${policy.repository}/pull/${pr.number}`, 'a reviewed ready dossier PR is required')
  const frozen = object(step('freeze.' + hypothesis), 'freeze')
  const path = `prereg/${hypothesis}-v${frozen.version}.md`
  requireThat(frozen.hypothesis === hypothesis && positive(frozen.version) && frozen.path === path && revision(frozen.commit) && sha(frozen.sha256) &&
    Array.isArray(end.frozen) && end.frozen.some(item => same(item, frozen)), 'missing frozen prereg')
  const confirmation = object(state['confirmation.' + hypothesis], 'confirmation')
  const { final, head, selection, holdout, trials, artifact, verified, attempt } = confirmation
  requireThat(confirmation.version === 1 && confirmation.run === run && confirmation.base === start.base &&
    confirmation.hypothesis === hypothesis && confirmation.prereg === frozen.sha256 && revision(head) && revision(final) &&
    confirmation.outcome === 'recovered' && sha(selection) && sha(artifact) && sha(verified) && sha(holdout) &&
    holdout === input.holdout && positive(attempt) && positive(trials), 'a verified recovered holdout confirmation is required')
  requireThat(step('push.' + final) === final, 'the confirmed dossier was not pushed')
  requireThat(revision(review.head) && revision(review.final) &&
    (review.head === review.final ? review.head : step('merge.review.1')) === final, 'wrong final review revision')
  const prereg = await input.read(final, path)
  requireThat(await digest(prereg) === frozen.sha256 && await input.read(frozen.commit, path) === prereg, 'prereg changed')
  const reproduction = object(step('reproduce.' + hypothesis + '.' + final), 'reproduction')
  requireThat(reproduction.pass === true && reproduction.head === final && same(reproduction.missing, []) &&
    same(reproduction.mismatches, []), 'clean reproduction failed or missing')
  const evidence = new Set([frozen.sha256, holdout, await digest(report)])
  const bytes = async (id: unknown) => {
    requireThat(sha(id), 'expected an evidence SHA-256')
    const data = await input.artifact(id)
    requireThat(await artifactId(data) === id, 'artifact hash mismatch: ' + id)
    evidence.add(id)
    return data
  }
  const json = async (id: unknown) => object(JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(await bytes(id))), 'evidence')
  const latest = (stage: string) => {
    const prefix = 'step:' + stage + '.' + hypothesis + '.'
    const rounds = Object.keys(state).filter(key => key.startsWith(prefix) && /^[1-9][0-9]*$/.test(key.slice(prefix.length)))
    const last = Math.max(...rounds.map(key => Number(key.slice(prefix.length))))
    const value = object(step(stage + '.' + hypothesis + '.' + last), stage)
    requireThat(value.pass === true && value.round === last, 'last ' + stage + ' failed')
    return value
  }
  const calibration = latest('calibrate')
  const analysis = latest('analysis')
  requireThat(calibration.threshold === preregThreshold(prereg) && typeof calibration.recall === 'number' &&
    calibration.recall >= calibration.threshold && calibration.recall <= 1 &&
    (!calibration.outcome || calibration.outcome === 'passed'), 'invalid calibration evidence')
  const reproduceText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(await bytes(reproduction.artifact))
  const outputs = object(JSON.parse(reproduceText.trim().split('\n').at(-1)!).outputs, 'reproduction outputs')
  for (const record of [calibration, analysis]) {
    const expected = Object.entries(object(record.outputs, 'experiment outputs'))
    requireThat(expected.length, 'missing experiment outputs')
    for (const [file, id] of expected) {
      requireThat(outputs[file] === id, 'changed or missing reproduction output ' + file)
      await bytes(id)
    }
  }
  const plan = await json(selection)
  const results = await json(artifact)
  const proof = await json(verified)
  for (const item of [plan, proof])
    requireThat(item.version === 1 && item.run === run && item.base === start.base && item.head === head, 'wrong confirmation revision')
  for (const item of [plan, results, proof])
    requireThat(item.holdout === holdout && item.trials === trials, 'inconsistent holdout or trial count')
  requireThat(proof.final === final && proof.artifact === artifact && proof.selection === selection && proof.attempt === attempt &&
    results.selection === selection, 'broken verification chain')
  const one = (rows: unknown, label: string) => {
    requireThat(Array.isArray(rows), 'missing ' + label)
    const found = rows.map(row => object(row, label)).filter(row => row.hypothesis === hypothesis)
    requireThat(found.length === 1 && found[0]!.prereg === frozen.sha256, 'wrong or duplicate ' + label)
    return found[0]!
  }
  const frozenHashes = end.frozen.map(item => object(item, 'frozen set').sha256)
  for (const entries of [plan.items, results.results]) {
    requireThat(Array.isArray(entries) && entries.length === frozenHashes.length, 'incomplete confirmation program')
    const hashes = entries.map(item => object(item, 'confirmed hypothesis').prereg)
    requireThat(new Set(hashes).size === hashes.length && frozenHashes.every(hash => sha(hash) && hashes.includes(hash)),
      'confirmation does not cover every prereg')
  }
  const chosen = one(plan.items, 'selection')
  const result = one(results.results, 'outcome')
  const table = await json(confirmation.table)
  const { candidates } = table
  const kept = chosen.candidates
  const recovered = result.recovered
  requireThat(chosen.markdown === prereg && chosen.table === confirmation.table &&
    Array.isArray(candidates) && Array.isArray(kept) && result.outcome === 'recovered' &&
    Array.isArray(recovered) && recovered.length && new Set(recovered).size === recovered.length && same(recovered, confirmation.recovered) &&
    recovered.every(index => Number.isSafeInteger(index) && index >= 0 && index < candidates.length &&
      kept.some(row => row.index === index && same(row.row, candidates[index]))), 'no matching recovered candidate')
  const labels = chosen.labels
  requireThat(Array.isArray(labels) && recovered.every(index => {
    const label = labels.findLast(vote => vote.index === index)
    return label?.label === 'keep' && label.artifact === confirmation.table && typeof label.quote === 'string' &&
      label.quote.trim() && JSON.stringify(candidates[index]).includes(label.quote)
  }), 'missing screen evidence for a recovered candidate')
  const checked = await checkDossier(step('writer.' + hypothesis), {
    artifact: bytes, read: file => input.read(final, file),
  }, input.checklist)
  const location = 'artifact:' + artifact
  const quote = JSON.stringify({ hypothesis, prereg: frozen.sha256, outcome: 'recovered', recovered })
  requireThat(checked.claims.some(claim => claim.location === location && claim.evidence.trim() === quote),
    'the dossier has no verified claim for the confirmed candidate')
  const dossierPath = `dossier/${hypothesis}.md`
  const dossier = await input.read(final, dossierPath)
  requireThat(checked.outcome === 'candidate' && dossier.startsWith(`# Dossier ${hypothesis}\n\n- Outcome: candidate\n`) &&
    dossier.includes('- Trials: ' + trials + '\n') && dossier.includes('recovered (' + location + ')') &&
    dossier.includes('artifact:' + selection) && dossier.includes('artifact:' + confirmation.table) &&
    dossier.includes(checked.summary.trim()) && checked.claims.every(claim =>
      dossier.includes(claim.statement.trim() + ' (' + claim.location + ': "' + claim.evidence.trim() + '")')),
    'the dossier does not support a candidate submission')
  for (const match of dossier.matchAll(/artifact:([a-f0-9]{64})/g)) if (!evidence.has(match[1]!)) await bytes(match[1])
  const dossierId = await digest(dossier)
  evidence.add(dossierId)
  const link = `https://github.com/${policy.repository}/blob/${final}/`
  const issue = {
    title: `Research candidate from ${policy.repository} · ${run} / ${hypothesis}`,
    body: [
      `[Reviewed dossier](${link}${dossierPath}) · [Preregistration](${link}${path}) · [Notebook review](${pr.url})`, '',
      `Recovered candidate indexes (zero based) in the frozen table: ${recovered.join(', ')}.`,
      `Program trials: ${trials}. Holdout attempt: ${attempt}.`, '',
      'SHA-256 evidence', '', `- Dossier ${dossierId}`, `- Preregistration ${frozen.sha256}`,
      `- Candidate table ${confirmation.table}`, `- Selection ${selection}`, `- Confirmation ${artifact}`, `- Verification ${verified}`,
    ].join('\n'),
  }
  const publication: Publication = {
    action: 'submission', target: policy.submission, key: `submission/${run}/${hypothesis}`,
    issue, evidence: [...evidence].sort(),
  }
  return { publication, final, pr: pr.number, dossierPath, dossier, path, prereg }
}
