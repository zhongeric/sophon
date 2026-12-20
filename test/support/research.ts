import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Contracts } from 'nanocode-ts'
import { artifactId, isArtifactId } from '../../src/core/artifacts.ts'
import type { Branches, DataStore } from '../../src/core/platform.ts'
import { coreSections } from '../../src/core/prereg.ts'
import type { Channel } from '../../src/core/questions.ts'
import type { ScanBoxes } from '../../src/core/fanout.ts'
import type { LeaseProviders } from '../../src/core/machines.ts'
import type { Prices } from '../../src/core/usage.ts'
import { defaultResearchModels, research, type ResearchDeps, type ResearchInput } from '../../src/core/workflows/research.ts'
import { localMachine } from '../../src/node/machine.ts'
import { nodeResearch } from '../../src/node/platform.ts'
import { localScanBoxes } from '../../src/node/scan-boxes.ts'
import { fakePulls } from './develop.ts'
import { credentials, memoryChannel, module } from './fixture.ts'
import type { Script, Turn } from './scripted-model.ts'
import { processTempDir } from './temp.ts'

export const holdoutPrefix = 'https://archive.example.org/holdout/'
export const lenses = ['literature', 'catalogs']
export const earlierPrereg = '# Prereg hyp-001 v1\n\nFrozen by an earlier run.\n'

export const researchConfig = {
  egress: ['archive.example.org'],
  holdout: 'research/holdout.json',
  lenses: { survey: lenses, skeptic: ['systematics'] },
  guides: 'research/guides',
  checklist: 'research/checklist.md',
  prereg_sections: ['Holdout'],
  commands: {
    known: 'node research/run.mjs known {prereg}',
    inject: 'node research/run.mjs inject {prereg}',
    evaluate: 'node research/run.mjs evaluate {prereg}',
    analyze: 'node research/run.mjs analyze {prereg}',
    reproduce: 'node research/run.mjs reproduce {prereg}',
  },
  credentials: { 'archive.example.org': { header: 'x-api-key', secret: 'ARCHIVE_TOKEN' } },
}

/** The research config with the fan-out commands of runScript next to known and inject. */
export const fanOutConfig = {
  ...researchConfig,
  commands: {
    ...researchConfig.commands,
    plan: 'node research/run.mjs plan {prereg}',
    fetch: 'node research/run.mjs fetch {prereg} {target}',
    unit: 'node research/run.mjs unit {prereg} {unit}',
    merge: 'node research/run.mjs merge {prereg} {units}',
  },
}

/** The research config with a sweep over `targets` fixture targets. `holdout` adds the holdout target to the plan. */
export function sweepConfig(options: { targets?: number; holdout?: boolean; fetchRate?: number } = {}) {
  const plan = `node research/run.mjs sweep-plan {prereg} ${options.targets ?? 3}${options.holdout ? ' holdout' : ''}`
  return {
    ...researchConfig,
    sweep: {
      plan,
      fetch: 'node research/run.mjs sweep-fetch {prereg} {target}',
      unit: 'node research/run.mjs sweep-unit {prereg} {unit}',
      merge: 'node research/run.mjs sweep-merge {prereg} {units}',
      fetch_rate: options.fetchRate ?? 1000,
    },
  }
}

/**
 * The domain commands of the notebook. It finds analysis/<id>/ from the prereg file name, writes the rows of
 * analysis/<id>/analyze.mjs to out/<id>/, and prints its working directory, then the last-line JSON with their SHA-256.
 * analyze gives no output when the module exports analyzes = false. READS gives the reads of known and inject, as a
 * comma list. With OMIT_ANALYSIS, reproduce does not give the analysis output.
 *
 * The fan-out commands give the same known and inject files: plan gives the units known, inject-1 and inject-2 on the
 * targets field-a and field-b, with the machine of research/plan-machine when the notebook has it, fetch writes data/<target>.txt and runs/<id>/data/<target>.manifest.json, each unit checks
 * its data file and that the holdout file is absent, and writes a part of the rows. merge exits with code 2 when the
 * manifest of a plan target is absent or is not the fetched one, else it joins the parts into out/<id>/known.txt and
 * inject.txt.
 *
 * The sweep commands: sweep-plan gives the targets field-000 to field-<N - 1>, and one unit u-<target> for each target.
 * sweep-fetch gets the archive page of its target through AGENT_FACTORY_EGRESS and writes data/<target>.txt.
 * sweep-unit checks its data file and that the holdout file is absent, writes candidate.txt and prints tls_passes 1.
 * sweep-merge exits with code 2 when a done unit has no data file. Else it gives one candidate for each done unit, in
 * the order of units.json.
 */
export const runScript = `import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const [command, prereg, arg, option] = process.argv.slice(2)
const id = /(hyp-\\d+)-v\\d+\\.md$/.exec(prereg)[1]
const analysis = await import(pathToFileURL(resolve('analysis', id, 'analyze.mjs')).href)
const sha = (text) => createHash('sha256').update(text).digest('hex')
const output = (name) => {
  const path = 'out/' + id + '/' + name + '.txt'
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, analysis.rows(name))
  return { [path]: sha(analysis.rows(name)) }
}
const reads = process.env.READS ? { reads: process.env.READS.split(',') } : {}
const targets = ['field-a', 'field-b']
const units = [{ id: 'known', targets: ['field-a'], expected_seconds: 60 }, { id: 'inject-1', targets: ['field-a'], expected_seconds: 60 }, { id: 'inject-2', targets: ['field-b'], expected_seconds: 60 }]
const half = (text, index) => (index === 0 ? text.slice(0, Math.floor(text.length / 2)) : text.slice(Math.floor(text.length / 2)))
const written = (path, text) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
  return { [path]: sha(text) }
}
console.log(command + ' of ' + id + ' in ' + process.cwd())
const dataManifest = (target) => 'runs/' + id + '/data/' + target + '.manifest.json'
if (command === 'plan') console.log(JSON.stringify({ targets, units, ...(existsSync('research/plan-machine') ? { machine: readFileSync('research/plan-machine', 'utf8').trim() } : {}) }))
else if (command === 'fetch') console.log(JSON.stringify({ outputs: { ...written('data/' + arg + '.txt', 'data of ' + arg), ...written(dataManifest(arg), JSON.stringify({ target: arg })) } }))
else if (command === 'unit') {
  const unit = units.find((entry) => entry.id === arg)
  const target = unit.targets[0]
  if (existsSync('research/holdout.json') || readFileSync('data/' + target + '.txt', 'utf8') !== 'data of ' + target) process.exit(1)
  const text = arg === 'known' ? analysis.rows('known') : half(analysis.rows('inject'), arg === 'inject-1' ? 0 : 1)
  console.log(JSON.stringify({ outputs: written('part.txt', text) }))
} else if (command === 'merge') {
  if (targets.some((target) => !existsSync(dataManifest(target)) || readFileSync(dataManifest(target), 'utf8') !== JSON.stringify({ target }))) process.exit(2)
  const manifest = JSON.parse(readFileSync(arg + '/units.json', 'utf8'))
  if (manifest.units.some((unit) => unit.status !== 'done')) process.exit(1)
  const part = (unit) => readFileSync(arg + '/' + unit + '/part.txt', 'utf8')
  const known = { recall: analysis.recall, outputs: written('out/' + id + '/known.txt', part('known')) }
  console.log(JSON.stringify({ known, inject: { outputs: written('out/' + id + '/inject.txt', part('inject-1') + part('inject-2')) } }))
} else if (command === 'sweep-plan') {
  const targets = Array.from({ length: Number(arg) }, (_, index) => 'field-' + String(index).padStart(3, '0'))
  if (option === 'holdout') targets.push('ngc-1234')
  console.log(JSON.stringify({ targets, units: targets.map((target) => ({ id: 'u-' + target, targets: [target], expected_seconds: 10 })) }))
} else if (command === 'sweep-fetch') {
  const response = await fetch(process.env.AGENT_FACTORY_EGRESS + '/archive.example.org/fields/' + arg)
  const text = await response.text()
  if (!response.ok) {
    console.log(text)
    process.exit(1)
  }
  console.log(JSON.stringify({ outputs: written('data/' + arg + '.txt', text) }))
} else if (command === 'sweep-unit') {
  const target = arg.slice(2)
  const data = existsSync('data/' + target + '.txt') ? readFileSync('data/' + target + '.txt', 'utf8') : ''
  if (existsSync('research/holdout.json') || !data.includes('/fields/' + target + ':')) process.exit(1)
  console.log(JSON.stringify({ outputs: written('candidate.txt', target + ' ' + data), tls_passes: 1 }))
} else if (command === 'sweep-merge') {
  const manifest = JSON.parse(readFileSync(arg + '/units.json', 'utf8'))
  const done = manifest.units.filter((unit) => unit.status === 'done')
  if (done.some((unit) => !existsSync('data/' + unit.id.slice(2) + '.txt'))) process.exit(2)
  console.log(JSON.stringify({ candidates: done.map((unit) => ({ unit: unit.id, text: readFileSync(arg + '/' + unit.id + '/candidate.txt', 'utf8') })) }))
} else if (command === 'known') console.log(JSON.stringify({ recall: analysis.recall, outputs: output('known'), ...reads }))
else if (command === 'inject') console.log(JSON.stringify({ outputs: output('inject'), ...reads }))
else if (command === 'analyze') console.log(JSON.stringify({ outputs: analysis.analyzes === false ? {} : output('analysis') }))
else console.log(JSON.stringify({ outputs: { ...output('known'), ...output('inject'), ...(process.env.OMIT_ANALYSIS ? {} : output('analysis')) } }))
`

export const prices: Prices = {
  'claude-opus-5-5': { input: 1000, cached_input: 100, cache_write: 1000, output: 1000 },
  'gpt-6.2-sol': { input: 1000, cached_input: 100, cache_write: 1000, output: 1000 },
}

/**
 * A notebook with a research config on main, a bare origin with main, and prereg/hyp-001-v1.md from an earlier run.
 * The working copy has an uncommitted holdout without a refuse list, and the files of `uncommitted`.
 * `config` replaces the config on main, and main also has the files of `committed`.
 */
export function notebook(options: { config?: Record<string, unknown>; committed?: Record<string, string>; uncommitted?: Record<string, string> } = {}): { repo: string; origin: string; base: string } {
  const dir = processTempDir('factory-notebook-')
  const origin = join(dir, 'origin.git')
  const repo = join(dir, 'repo')
  const write = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(repo, path, '..'), { recursive: true })
      writeFileSync(join(repo, path), text)
    }
  }
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  mkdirSync(repo)
  const run = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' }).toString()
  run('init', '-q', '-b', 'main')
  run('config', 'user.email', 'test@example.com')
  run('config', 'user.name', 'Test')
  run('config', 'commit.gpgsign', 'false')
  write({
    '.agent-factory.json': JSON.stringify(options.config ?? { checks: { smoke: 'true' }, research: researchConfig }),
    'research/holdout.json': JSON.stringify({ refuse: [holdoutPrefix], targets: ['ngc-1234'] }),
    'research/checklist.md': '- Check the known set\n- Check the holdout\n',
    'research/guides/method.md': 'METHOD GUIDE: cite the archive.\n',
    'research/run.mjs': runScript,
    'prereg/hyp-001-v1.md': earlierPrereg,
    ...options.committed,
  })
  run('add', '-A')
  run('commit', '-q', '-m', 'notebook')
  run('remote', 'add', 'origin', origin)
  run('push', '-q', 'origin', 'main')
  write({ 'research/holdout.json': JSON.stringify({ refuse: [], targets: ['changed-target'] }), ...options.uncommitted })
  return { repo, origin, base: run('rev-parse', 'HEAD').trim() }
}

/** A DataStore in memory. `objects` maps each ID to its bytes. */
export function memoryData(): DataStore & { objects: Map<string, Uint8Array> } {
  const objects = new Map<string, Uint8Array>()
  return {
    objects,
    async put(bytes) {
      const id = await artifactId(bytes)
      if (!objects.has(id)) objects.set(id, new Uint8Array(bytes))
      return id
    },
    get: async (id) => {
      const bytes = isArtifactId(id) ? objects.get(id) : undefined
      return bytes ? new Uint8Array(bytes) : null
    },
  }
}

export const pageText = (path: string) => `Archive page ${path}: dwarf galaxies stay quiet in the deep fields.`

/** The archive: a fetch that records each URL with its x-api-key header, and answers with a text page. */
export function archive() {
  const fetched: { url: string; key: string | null }[] = []
  const fetcher = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init)
    fetched.push({ url: request.url, key: request.headers.get('x-api-key') })
    return new Response(pageText(new URL(request.url).pathname), { headers: { 'content-type': 'text/plain' } })
  }
  return { fetch: fetcher as typeof fetch, fetched }
}

const intake = { title: 'Quiet dwarf galaxies', summary: 'Search the deep fields for quiet dwarf galaxies.', slug: 'quiet-dwarfs', questions: [] }

const hypothesis = (title: string, data: string, test: string) => ({
  title,
  statement: `${title} exist in the deep fields.`,
  why_missed: 'Past searches cut faint sources.',
  data,
  test,
  kill_criterion: 'No excess over the calibrated null.',
  cost: 'One day of compute.',
})

/** The list of each generator family. The second item of codex has the data and the test of the first item of claude. */
export const generated = {
  claude: [hypothesis('Quiet dwarfs', 'the deep field catalog', 'a stacked light curve test'), hypothesis('Old streams', 'the stream catalog', 'a velocity test')],
  codex: [hypothesis('Hidden pairs', 'the pair catalog', 'a separation test'), hypothesis('Quiet dwarf galaxies', 'The deep field  catalog', 'A stacked light curve test')],
}

const submit = (tool: string, input: unknown) => `await tools.${tool}(${JSON.stringify(input)})\ntext('submitted')`

/**
 * The cell of a surveyor: it fetches the page of its lens through the egress, tries the holdout, and submits a survey
 * for each quote, in order or with `parallel` all at once. A rejected submit shows in the output.
 */
function surveyCell(lens: string, quotes: string[], parallel = false): string {
  return [
    `const response = await fetch('https://archive.example.org/papers/${lens}')`,
    `const id = response.headers.get('x-artifact-id')`,
    `try { await fetch('${holdoutPrefix}targets.csv'); text('HOLDOUT FETCHED') } catch (error) { text('holdout refused: ' + error) }`,
    `const survey = (evidence) => ({ summary: 'The archive of ${lens} says that dwarf galaxies stay quiet.', claims: [{ statement: 'Dwarf galaxies stay quiet.', location: 'artifact:' + id, evidence }] })`,
    ...(parallel
      ? [
          `const results = await Promise.allSettled(${JSON.stringify(quotes)}.map((quote) => tools.submit_survey(survey(quote))))`,
          `for (const result of results) text(result.status === 'fulfilled' ? 'survey accepted' : 'survey refused: ' + result.reason)`,
        ]
      : quotes.map((quote) => `try { await tools.submit_survey(survey(${JSON.stringify(quote)})); text('survey accepted') } catch (error) { text('survey refused: ' + error) }`)),
  ].join('\n')
}

/**
 * analysis/<id>/analyze.mjs with its known recall. With `unstable`, the rows include the working directory, so a
 * reproduction on a clean checkout gives other hashes. Without `analyzes`, analyze gives no output.
 */
const analysisModule = (recall: number, unstable: boolean, analyzes: boolean) =>
  [
    `export const recall = ${recall}`,
    `export const rows = (command) => command + ' rows'${unstable ? " + ' in ' + process.cwd()" : ''}`,
    ...(analyzes ? [] : ['export const analyzes = false']),
    '',
  ].join('\n')

/** The turn of the builder: the first build, or a fix turn after a failed calibration or analysis. */
type BuilderTurn = 'build' | 'calibration' | 'analysis'

/**
 * The builder: its first turn writes the analysis with a known recall of 0.5, under the threshold 0.9. Its calibration
 * fix turn shows the calibration failure, and writes a recall of 0.95, or 0.6 with `lowRecall`. With `analysisFix`, that
 * analysis gives no output, and the analysis fix turn shows the analysis failure and writes a recall of 0.96 with an
 * analysis output. With `noAnalysis`, no turn gives an analysis output.
 */
function builderCell(id: string, turn: BuilderTurn, options: ResearchScriptOptions): string {
  if (options.blockBuilder) return submit('submit_build_log', { summary: 'not built', changes: [], tests: [], blocked: 'the analysis needs a catalog that is not in the notebook' })
  const path = `/repo/analysis/${id}/analyze.mjs`
  // The analysis fix gives another recall, so that its file always changes.
  const recall = turn === 'build' ? 0.5 : turn === 'analysis' ? 0.96 : options.lowRecall ? 0.6 : 0.95
  const analyzes = !options.noAnalysis && (turn === 'analysis' || !options.analysisFix)
  return [
    ...(turn === 'build' ? [] : [`text(await tools.Read({ file_path: '/review/${turn}-failure.txt' }))`, `await tools.Read({ file_path: '${path}' })`]),
    `await tools.Write({ file_path: '${path}', content: ${JSON.stringify(analysisModule(recall, options.unstable ?? false, analyzes))} })`,
    `await tools.checkpoint({ message: 'recall ${recall}' })`,
    submit('submit_build_log', {
      summary: `analysis with recall ${recall}`,
      changes: [{ path: `analysis/${id}/analyze.mjs`, why: 'the analysis' }],
      tests: [],
      blocked: '',
    }),
  ].join('\n')
}

/** The analyst: it tries the domain commands, writes a note in its scope, and concedes the objection of the skeptic. */
const analystCell = (id: string, twoObjections: boolean) =>
  [
    `await tools.Read({ file_path: '/repo/research/run.mjs' })`,
    `try { await tools.Write({ file_path: '/repo/research/run.mjs', content: 'x' }); text('ANALYST WRITE ALLOWED') } catch (error) { text('analyst write refused: ' + error) }`,
    `await tools.Write({ file_path: '/repo/analysis/${id}/notes.md', content: 'The recall comes from the known set only.\\n' })`,
    submit('submit_responses', { addressed: [], conceded: (twoObjections ? ['obj-001', 'obj-002'] : ['obj-001']).map((id) => ({ id, reason: 'The known set is small.' })) }),
  ].join('\n')

/** Reads the measurement file of the inject command and the output file of the analysis. */
const readMeasurement = [
  `const calibration = JSON.stringify(await tools.Read({ file_path: '/review/calibration.md' }))`,
  `const inject = /Output file [^:]+inject.txt: artifact:([0-9a-f]{64})/.exec(calibration)[1]`,
  `const analyzed = /Analysis output file [^:]+analysis.txt: artifact:([0-9a-f]{64})/.exec(calibration)[1]`,
  `text(await tools.Read({ file_path: '/artifacts/' + inject }))`,
  `text(await tools.Read({ file_path: '/artifacts/' + analyzed }))`,
].join('\n')

/** The writer cites the measurement file of the inject command and the output file of the analysis. */
const writerCell = () =>
  [
    readMeasurement,
    `await tools.submit_dossier({ outcome: 'null', summary: 'No quiet dwarf galaxies over the calibrated null.', claims: [{ statement: 'The inject command produced measurement rows.', location: 'artifact:' + inject, evidence: 'inject rows' }, { statement: 'The analysis produced its rows.', location: 'artifact:' + analyzed, evidence: 'analysis rows' }], checklist: [{ item: 'Check the known set', status: 'not_tested' }, { item: 'Check the holdout', status: 'not_tested' }], completeness: [inject, analyzed], false_positives: [inject], coverage: 'The deep fields only.', trials: 1, reproduce: 'node research/run.mjs reproduce' })`,
    `text('submitted')`,
  ].join('\n')

const objection = (id: string) => ({
  lens: 'systematics',
  location: `analysis/${id}/analyze.mjs:1`,
  title: 'Calibrate on more than the known set',
  trigger: 'The recall comes from one known set.',
  impact: 'The recall can be too high.',
  severity: 'high',
  evidence: 'export const recall',
  recommendation: 'Add a second known set.',
})

export type ResearchScriptOptions = {
  failLens?: string
  parallelLens?: string
  noHypotheses?: boolean
  /** The builder submits a blocked log. */
  blockBuilder?: boolean
  /** The fix turn of the builder keeps the known recall under the threshold. */
  lowRecall?: boolean
  /** The rows of the analysis include the working directory. */
  unstable?: boolean
  /** The analysis of the calibration fix gives no output, and the analysis fix turn of the builder fixes it. */
  analysisFix?: boolean
  /** No analysis gives an output. */
  noAnalysis?: boolean
  twoObjections?: boolean
}

const badQuote = 'a quote that the page does not have'
const goodQuote = 'dwarf galaxies stay quiet'

/**
 * The research roles. The literature surveyor fixes a rejected survey on its second try. The surveyor of `failLens`
 * submits a bad quote two times. The surveyor of `parallelLens` submits two bad quotes and a good quote at once.
 * With `noHypotheses`, both generators submit an empty list. Each skeptic objects one time, and the late skeptics do not.
 * The review roles of the dossier PR find nothing.
 */
export function researchScript(options: ResearchScriptOptions = {}): Script {
  return (turn: Turn) => {
    if (turn.output !== null) return { text: 'done' }
    if (turn.role === 'intake') return { cell: submit('submit_research_intake', intake) }
    if (turn.role === 'surveyor') {
      const lens = /Survey the lens \\"([a-z-]+)\\"/.exec(turn.request)?.[1] ?? 'unknown'
      if (lens === options.parallelLens) return { cell: surveyCell(lens, [badQuote, badQuote, goodQuote], true) }
      const quotes = lens === options.failLens ? [badQuote, badQuote] : lens === 'literature' ? [badQuote, goodQuote] : [goodQuote]
      return { cell: surveyCell(lens, quotes) }
    }
    if (turn.role === 'generator') {
      const list = options.noHypotheses ? [] : turn.provider === 'claude' ? generated.claude : generated.codex
      return { cell: submit('submit_hypotheses', { hypotheses: list }) }
    }
    if (turn.role === 'preregistrar') {
      const id = /prereg of (hyp-\d+)/.exec(turn.request)?.[1] ?? 'unknown'
      const sections = [...coreSections, 'Holdout'].map((name) => ({ name, text: `${name} of ${id}.` }))
      return { cell: submit('submit_prereg', { hypothesis: id, sections, known_recall: 0.9 }) }
    }
    const id = /(?:analysis|round \d+) of (hyp-\d+)/.exec(turn.request)?.[1] ?? 'unknown'
    if (turn.role === 'builder') {
      const kind = turn.request.includes('Analysis round 1 of') ? 'analysis' : turn.request.includes('Calibration round 1 of') ? 'calibration' : 'build'
      return { cell: builderCell(id, kind, options) }
    }
    if (turn.role === 'skeptic') return {
      cell: [
        readMeasurement,
        `await tools.submit_objections({ objections: ${JSON.stringify(options.twoObjections ? [objection(id), { ...objection(id), title: 'Check the measurement rows' }] : [objection(id)])}.map(objection => ({ ...objection, location: 'artifact:' + analyzed, evidence: 'analysis rows' })) })`,
      ].join('\n'),
    }
    if (turn.role === 'late-skeptic') return { cell: submit('submit_objections', { objections: [] }) }
    if (turn.role === 'analyst') return { cell: analystCell(id, options.twoObjections ?? false) }
    if (turn.role === 'writer') return { cell: writerCell() }
    if (turn.role === 'questions') return { cell: submit('submit_questions', { questions: [] }) }
    if (turn.role === 'intent') return { cell: submit('submit_verdict', { satisfied: true, gaps: [], summary: 'The dossier answers the program.' }) }
    if (turn.role === 'unknown') return { text: 'done' }
    return { cell: submit('submit_findings', { findings: [] }) }
  }
}

export function researchInput(base: string, runId: string, overrides: Partial<ResearchInput> = {}): ResearchInput {
  return { runId, program: 'Find quiet dwarf galaxies in the deep fields.', base, baseRef: 'main', source: 'notebook on main', models: defaultResearchModels, ...overrides }
}

/**
 * Runs the research workflow on the notebook with the archive fetch, the prices, the archive secret and, by default,
 * fake pull requests. The review questions of the dossier PR go to a channel that takes every recommendation.
 */
export async function runResearch(
  repo: string,
  runsDir: string,
  input: ResearchInput,
  options: {
    channel: Channel
    dispatch: Contracts.RuntimeOptions['dispatch']
    fetch?: typeof fetch
    env?: Record<string, string>
    pulls?: ReturnType<typeof fakePulls>
    /** Replaces the code review loop of the dossier PR. */
    review?: ResearchDeps['review']
    /** Wraps the local scan boxes, for example to lose a unit. */
    scanBoxes?: (local: ScanBoxes) => ScanBoxes
    /** The lease providers of the run, which can use the local scan boxes. */
    leases?: (local: ScanBoxes) => LeaseProviders
    /** Wraps the branches of the notebook, for example with the rules of another platform. */
    branches?: (local: Branches) => Branches
    log?: (line: string) => void
  },
) {
  const pulls = options.pulls ?? fakePulls()
  const deps = await nodeResearch({
    // Synthetic partitions and trusted fixture commands only. The CLI never supplies this factory.
    privateScans: localScanBoxes,
    privateMachine: tree => ({
      setup: localMachine(tree),
      seal: async () => ({
        run: (command, options) => localMachine(tree).run(command, { ...options, env: ['PATH'] }),
      }),
      release: async () => {},
    }),
    channel: options.channel,
    credentials,
    dispatch: options.dispatch,
    env: options.env ?? { ARCHIVE_TOKEN: 'token-1' },
    fetch: options.fetch ?? archive().fetch,
    input,
    log: options.log ?? (() => {}),
    module,
    prices,
    pulls: pulls.pulls,
    repo,
    reviewChannel: async () => memoryChannel().channel,
    runsDir,
  })
  if (options.review) deps.review = options.review
  if (options.leases && deps.scanBoxes) deps.leases = options.leases(deps.scanBoxes)
  if (options.scanBoxes && deps.scanBoxes) deps.scanBoxes = options.scanBoxes(deps.scanBoxes)
  if (options.branches) deps.branches = options.branches(deps.branches)
  return { deps, pulls: pulls.state, result: await research(input, deps) }
}
