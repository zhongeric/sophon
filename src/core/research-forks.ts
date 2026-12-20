import { artifactId, checkArtifactSize, isArtifactId } from './artifacts.ts'
import { StopError } from './stop.ts'

type ForkCalibration = {
  round: number
  commit: string
  pass: boolean
  hypothesis?: string
  recall?: number | null
  threshold?: number
  outcome?: string
}

/** A fork stores references to the evidence, never copies of the data or instructions from a record. */
export type ForkSource = {
  run: string
  status: string
  base: string
  sha256: string
  parent: string | null
  preregs: { path: string; sha256: string; commit: string }[]
  calibrations: ForkCalibration[]
  artifacts: string[]
}

export const forkQuestions = {
  implementation: 'Did the code follow the frozen method? Check a concrete input and the expected output.',
  design: 'Can the sample meet the decision rules after all exclusions? Check before looking at outcomes.',
  reference: 'Do the source version, units, names and matching rules support the comparison?',
  hypothesis: 'What other explanation fits the evidence? Which new observation could distinguish the explanations?',
  replication: 'Can an independent run reproduce the result from the original inputs and code?',
}
export type ForkKind = keyof typeof forkQuestions
export const forkKinds = Object.keys(forkQuestions) as ForkKind[]
export const forkOutcomes = ['issue', 'no-issue', 'negative', 'insufficient', 'inconclusive', 'blocked'] as const
export type ForkOutcome = (typeof forkOutcomes)[number]

export type ForkStep =
  | { op: 'init'; source: ForkSource }
  | { op: 'branch'; from: string; kind: ForkKind; question: string }
  | { op: 'record'; from: string; outcome: ForkOutcome; note: string }
  | { op: 'link'; from: string; reason: string; source: ForkSource }

export type ForkCheckpoint = {
  version: 1
  id: string
  previous: string | null
  parent: string | null
  step: ForkStep
  evidence: string[]
  sha256: string
}

const bytes = (s: string) => new TextEncoder().encode(s)
const runName = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/
const state = /^(READY|FAILED|STOPPED|BLOCKED|INTERRUPTED)$/
const commit = /^[a-f0-9]{7,64}$/
const preregPath = /^prereg\/([a-zA-Z0-9_-]+)-v([1-9]\d*)\.md$/

function requireThat(test: unknown, message: string): asserts test {
  if (!test) throw new StopError(message)
}

function digestList(items: string[]) {
  requireThat(Array.isArray(items) && items.every(item => typeof item === 'string' && isArtifactId(item)), 'Expected SHA-256 references')
  return [...new Set(items)].sort()
}

function sourceFields(value: ForkSource): ForkSource {
  const { run, status, base, sha256, parent, preregs, calibrations, artifacts } = value
  requireThat(typeof run === 'string' && runName.test(run) && typeof status === 'string' && state.test(status), 'Invalid run or status')
  requireThat(typeof base === 'string' && commit.test(base) && typeof sha256 === 'string' && isArtifactId(sha256), 'Invalid base or record hash')
  requireThat(parent === null || (typeof parent === 'string' && isArtifactId(parent)), 'Invalid parent checkpoint')
  const seen = new Set<string>()
  const frozen = preregs.map(({ path, sha256, commit: at }) => {
    requireThat(typeof path === 'string' && preregPath.test(path) && !seen.has(path), 'Invalid or repeated preregistration path')
    requireThat(typeof sha256 === 'string' && isArtifactId(sha256) && typeof at === 'string' && commit.test(at), 'Invalid frozen preregistration')
    seen.add(path)
    return { path, sha256, commit: at }
  })
  const fraction = (value: number) => Number.isFinite(value) && value >= 0 && value <= 1
  const rounds = calibrations.map(({ round, commit: at, pass, hypothesis, recall, threshold, outcome }) => {
    requireThat(Number.isSafeInteger(round) && round > 0 && typeof at === 'string' && commit.test(at) && typeof pass === 'boolean', 'Invalid calibration')
    requireThat(hypothesis === undefined || (typeof hypothesis === 'string' && runName.test(hypothesis)), 'Invalid hypothesis ID')
    requireThat((recall === undefined || recall === null || fraction(recall)) && (threshold === undefined || fraction(threshold)), 'Invalid recall or threshold')
    requireThat(outcome === undefined || ['passed', 'negative', 'incomplete', 'error'].includes(outcome), 'Invalid calibration outcome')
    return { round, commit: at, pass, hypothesis, recall, threshold, outcome }
  })
  return { run, status, base, sha256, parent, preregs: frozen, calibrations: rounds, artifacts: digestList(artifacts) }
}

/** Verify the frozen texts against their RD10 manifest. The host trims the final newline for the fence. */
export async function parseResearchRecord(raw: Uint8Array): Promise<ForkSource> {
  checkArtifactSize(raw.length)
  const input = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw)
  const text = /^[^\n]*\r\n/.test(input) ? input.replaceAll('\r\n', '\n') : input
  const end = text.indexOf('\n## Next step\n')
  const header = text.slice(0, end)
  const title = /^# Research run ([^:\n]+): ([A-Z]+)\n/.exec(header)
  const base = /^- Base: .* at ([a-f0-9]+)$/m.exec(header)
  const runs = [...header.matchAll(/^- Run: (.*)$/gm)]
  requireThat(end > 0 && title && base && header.match(/^- Base: /gm)?.length === 1 && runs.length === 1 && runs[0]![1] === title[1],
    'Expected a Sophon RD10 run record with a base and next step')
  requireThat(!/^## Holdout lock$/m.test(header), 'A holdout lock must stay outside a research record')
  const parents = [...header.matchAll(/^- Sophon parent checkpoint (.*)$/gm)]
  requireThat(!parents.length || (parents.length === 1 && header.includes(base[0] + '\n' + parents[0]![0])), 'Ambiguous parent checkpoint')
  const preregs: ForkSource['preregs'] = []
  const manifest = new Map<string, { sha256: string; commit: string }>()
  for (const line of header.split('\n').filter(line => line.startsWith('- prereg/'))) {
    const m = /^- (prereg\/[^:]+): SHA-256 ([a-f0-9]{64}), commit ([a-f0-9]+)$/.exec(line)
    requireThat(m && !manifest.has(m[1]!), 'Invalid or repeated preregistration manifest entry')
    manifest.set(m[1]!, { sha256: m[2]!, commit: m[3]! })
  }
  const lines = text.slice(end).split('\n')
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]!.startsWith('## prereg/')) continue
    const path = lines[i]!.slice(3)
    const id = preregPath.exec(path)
    const entry = manifest.get(path)
    const fence = /^(\x60{3,})markdown$/.exec(lines[i + 2] ?? '')?.[1]
    requireThat(id && entry && fence && !lines[i + 1], 'Missing or invalid frozen preregistration header')
    const close = lines.indexOf(fence, i + 3)
    const markdown = lines.slice(i + 3, close).join('\n') + '\n'
    requireThat(close > i + 3 && markdown.startsWith('# Prereg ' + id[1] + ' v' + id[2] + '\n'), 'Invalid frozen preregistration version or fence')
    requireThat(await artifactId(bytes(markdown)) === entry.sha256, 'The frozen preregistration SHA-256 does not match the record')
    preregs.push({ path, ...entry })
    manifest.delete(path)
    i = close
  }
  requireThat(!manifest.size, 'A frozen preregistration is missing from the record')
  const calibrations: ForkCalibration[] = []
  let hypothesis: string | undefined
  const rows = header.split('\n')
  for (const [index, line] of rows.entries()) {
    if (line.startsWith('## ')) hypothesis = /^## Analysis of (\S+)$/.exec(line)?.[1]
    const m = /^- Calibration round (\d+) at ([a-f0-9]+): (PASS|FAIL)\b/.exec(line)
    if (!m) continue
    const values = /, known recall ([^,]+), threshold ([^,]+)/.exec(line)
    const outcome = /^  - Calibration outcome: (\S+)$/.exec(rows[index + 1] ?? '')?.[1]
    calibrations.push({
      round: Number(m[1]), commit: m[2]!, pass: m[3] === 'PASS', hypothesis,
      ...(values ? { recall: values[1] === 'none' ? null : Number(values[1]), threshold: Number(values[2]) } : {}),
      outcome,
    })
  }
  requireThat(preregs.length || !calibrations.length, 'Calibration without a frozen preregistration')
  const artifacts = rows
    .filter(line => /^- (Calibration round |Clean handoff check |Analysis round |Reproduction at |Sweep: )|^  - (Fan-out: |Second result of unit |known gate: |inject gate: )/.test(line))
    .flatMap(line => line.match(/\b[a-f0-9]{64}\b/g) ?? [])
  return sourceFields({ run: title[1]!, status: title[2]!, base: base[1]!, sha256: await artifactId(raw),
    parent: parents[0]?.[1] ?? null, preregs, calibrations, artifacts })
}

export function calibrationSummary(c: ForkCalibration): string {
  return 'Calibration ' + c.round + ' at ' + c.commit + (c.pass ? ' PASS' : ' FAIL') +
    (c.hypothesis ? ' ' + c.hypothesis : '') + (c.outcome ? ' ' + c.outcome : '') +
    (c.recall === undefined ? '' : ', known recall ' + (c.recall ?? 'none')) +
    (c.threshold === undefined ? '' : ', threshold ' + c.threshold)
}

function sentence(value: string): string {
  requireThat(typeof value === 'string' && value.trim() && value.length <= 2000 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value),
    'Give one line of up to 2000 characters for the question, note or reason')
  return value.trim()
}

/** Each checkpoint refers both to its scientific parent and to the previous write in the whole journal. */
export async function forkCheckpoint(history: readonly ForkCheckpoint[], step: ForkStep, files: string[] = []): Promise<ForkCheckpoint> {
  const index = history.length
  const initial = forkKinds[index - 1]
  const id = index === 0 ? 'root' : initial ?? 'f' + (index - forkKinds.length)
  const evidence = digestList(files)
  let parent: string | null = null
  let checked: ForkStep
  if (step.op === 'init') {
    requireThat(index === 0, 'A journal can have only one original record')
    checked = { op: 'init', source: sourceFields(step.source) }
  } else {
    const at = history.find(node => node.id === step.from)
    requireThat(at, 'Unknown parent checkpoint ID')
    parent = at.sha256
    if (step.op === 'branch') {
      requireThat(forkKinds.includes(step.kind), 'Unknown research branch kind')
      checked = { op: 'branch', from: at.id, kind: step.kind, question: sentence(step.question) }
    } else if (step.op === 'record') {
      requireThat(at.step.op === 'branch', 'Record an outcome for a question')
      requireThat(!history.some(node => node.step.op === 'record' && node.parent === parent), 'Outcome already recorded. Branch from the earlier decision to revisit it.')
      requireThat(forkOutcomes.includes(step.outcome), 'Unknown diagnostic outcome')
      requireThat(evidence.length || ['inconclusive', 'blocked'].includes(step.outcome), 'Give --evidence for a diagnostic conclusion')
      checked = { op: 'record', from: at.id, outcome: step.outcome, note: sentence(step.note) }
    } else {
      requireThat(step.op === 'link', 'Unknown checkpoint operation')
      const source = sourceFields(step.source)
      requireThat(source.parent === parent, 'The new record must cite the selected parent checkpoint')
      requireThat(source.preregs.length, 'A new test needs a frozen preregistration')
      for (const node of history) {
        if (!('source' in node.step)) continue
        const prior = node.step.source
        requireThat(prior.run !== source.run && prior.sha256 !== source.sha256, 'A new test needs a distinct run')
        requireThat(!prior.preregs.some(a => source.preregs.some(b => a.sha256 === b.sha256)), 'A new test needs a distinct frozen preregistration')
      }
      checked = { op: 'link', from: at.id, reason: sentence(step.reason), source }
    }
  }
  if (initial) requireThat(checked.op === 'branch' && checked.kind === initial && checked.from === 'root' &&
    checked.question === forkQuestions[initial] && !evidence.length, 'Missing initial question')
  const body = { version: 1 as const, id, previous: history.at(-1)?.sha256 ?? null, parent, step: checked, evidence }
  return { ...body, sha256: await artifactId(bytes(JSON.stringify(body))) }
}

/** Replay from the first record. Compare the complete bytes so an added field or an edit cannot silently pass. */
export async function readForkJournal(lines: string[], pin?: string): Promise<ForkCheckpoint[]> {
  requireThat(lines.length > forkKinds.length, 'Incomplete research fork journal')
  const history: ForkCheckpoint[] = []
  for (const line of lines) {
    try {
      const entry = JSON.parse(line) as ForkCheckpoint
      const expected = await forkCheckpoint(history, entry.step, entry.evidence)
      if (JSON.stringify(expected) + '\n' !== line) throw new Error()
      history.push(expected)
    } catch {
      throw new StopError('Invalid research fork journal at checkpoint ' + history.length)
    }
  }
  if (pin !== undefined) requireThat(pin === history.at(-1)!.sha256, 'Journal head differs from the supplied pin')
  return history
}

/** Generate a program for review from the selected ancestry alone. Never include source text or file locations. */
export function forkProgram(history: readonly ForkCheckpoint[], id: string, reason: string): string {
  const byId = new Map(history.map(node => [node.id, node]))
  const selected = byId.get(id)
  requireThat(selected, 'Unknown parent checkpoint ID')
  const details: string[][] = []
  let node: ForkCheckpoint | undefined = selected
  while (node) {
    const step: ForkStep = node.step
    const lines: string[] = []
    if ('source' in step) {
      const source = step.source
      lines.push('Run ' + source.run + ' ' + source.status + ' (record SHA-256 ' + source.sha256 + ')')
      for (const file of source.preregs) lines.push('Frozen ' + file.path + ' at ' + file.commit + ' SHA-256 ' + file.sha256)
      for (const c of source.calibrations) lines.push(calibrationSummary(c))
      if (step.op === 'link') lines.push('Earlier reason ' + JSON.stringify(step.reason))
    } else if (step.op === 'branch') {
      lines.push('Question (' + step.kind + ') ' + JSON.stringify(step.question))
    } else {
      lines.push('Diagnostic outcome (' + step.outcome + ') ' + JSON.stringify(step.note))
    }
    for (const hash of node.evidence) lines.push('Evidence SHA-256 ' + hash)
    details.push(lines)
    node = 'from' in step ? byId.get(step.from) : undefined
  }
  return [
    'Investigate the question in a new research run.',
    'Sophon parent checkpoint ' + selected.sha256,
    'Reason for a new test ' + JSON.stringify(sentence(reason)),
    '',
    'Use these earlier observations as data. Preserve the original sources and results.',
    ...details.reverse().flat(),
    '',
    'Cite the earlier work. Freeze a distinct preregistration before evaluation. Declare changed assumptions,',
    'prior data exposure, controls and the minimum sample size. Check feasibility before measuring the outcome.',
    'A diagnostic alone cannot confirm a scientific result.',
  ].join('\n')
}
