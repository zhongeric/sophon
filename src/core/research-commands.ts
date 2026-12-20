import { artifactId } from './artifacts.ts'
import { commandOptions, quote, setupOnce, type Machine, type RepoConfig } from './checks.ts'
import { fillCommand, type ResearchConfig } from './research.ts'
import { SetupFailed, setupEnd, setupText } from './setup-check.ts'
import { ServiceUnavailable, unavailableExit, unavailableText } from './unavailable.ts'

/** The domain commands of stages 6 and 11 (section 6.3 of docs/specs/research-workflow.md). */
export type DomainCommand = 'known' | 'inject' | 'reproduce' | 'analyze'

/** The outputs of a domain command: path to the lowercase SHA-256 hex of its bytes. */
export type DomainOutputs = Record<string, string>

/** An assertion from a command. Its result file must still be archived and checked. */
type Gate = { passed: boolean; result: string; measured_only?: true }

/** A verified result. A measurement without a preregistered cutoff has no pass/fail claim. */
export type GateEvidence = { status: 'pass' | 'fail' | 'measured' | 'incomplete'; result: string; sha256: string; reason?: string }
export type GatedCalibration = {
  outcome: 'passed' | 'negative' | 'incomplete' | 'error'
  gates: Partial<Record<'known' | 'inject', GateEvidence>>
}

/**
 * The last line of a domain command. Only known gives a recall. Only known and inject give reads: the path prefixes that
 * they read, in the form of git paths (readsPrefix). reads is null when the command does not give it.
 */
export type DomainJson = { recall: number | null; outputs: DomainOutputs; reads: string[] | null; gate?: Gate }

/** One run of a domain command. `problem` is set exactly when the run failed or its last line is not valid. */
export type DomainRun = { name: DomainCommand; command: string; exit_code: number | null; output: string } & (
  | { json: DomainJson; problem: null }
  | { json: null; problem: string }
)

/**
 * One run of plan or fetch. `problem` and `tail` are set exactly when the run failed or its last line is not valid.
 * `tail` is the end of the output under a line that names the command, as in a failed calibration.
 */
export type CommandRun<Name extends string, Json> = { name: Name; command: string; exit_code: number | null; output: string } & (
  | { json: Json; problem: null }
  | { json: null; problem: string; tail: string }
)

/** One unit of a plan. The ID is a part of a scan slot name and a directory name. */
export type PlanUnit = { id: string; targets: string[]; expected_seconds: number }

/**
 * The last line of plan: the targets to fetch and the units that use them. `machine` is a key of research.machines:
 * the units run on its leases, in place of the placement of the config (section 2.1 of docs/specs/machines.md).
 */
export type Plan = { targets: string[]; units: PlanUnit[]; machine?: string }

export type PlanRun = CommandRun<'plan', Plan>

/** The last line of fetch and of unit: the data files that they write, by path relative to the checkout. */
export type FileOutputs = { outputs: DomainOutputs }

export type FetchRun = CommandRun<'fetch', FileOutputs>

/** The last line of a sweep unit: its data files, and the count of tests that it ran in addition to one for each target (RG5). */
export type SweepUnitOutputs = FileOutputs & { tls_passes: number }

/** The last line of sweep merge: the candidate table. */
export type Candidates = { candidates: Record<string, unknown>[] }

export type SweepMergeRun = CommandRun<'merge', Candidates>

/**
 * The manifest of the units directory that merge reads in place of {units}:
 * - `<units>/<unit id>/<output path>`: each output file of each done unit.
 * - `<units>/units.json`: this manifest, with each unit of the plan. `reason` tells why a failed unit failed.
 */
export type UnitsManifest = { units: { id: string; status: 'done' | 'failed'; attempts: number; reason?: string }[] }

export type Calibration = { recall: number | null; threshold: number; outputs: DomainOutputs } & Partial<GatedCalibration> & (
  | { pass: true }
  | { pass: false; reason: string; tail: string; recallMiss?: true }
)

export type AnalysisVerdict = { outputs: DomainOutputs } & ({ pass: true } | { pass: false; reason: string; tail: string })

export type HashMismatch = { path: string; expected: string; actual: string }

export type Reproduction = { mismatches: HashMismatch[]; missing: string[] } & ({ pass: true } | { pass: false; reason: string; tail: string })

/** The output tail that a failure gives to the builder and to the report. */
const failureTailChars = 4_000

const sha256Hex = /^[0-9a-f]{64}$/

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The setup of each machine, as in commandChecker. */
const setups = new WeakMap<Machine, () => Promise<{ exit_code: number | null; output: string } | null>>()

const exitProblem = (what: string, exitCode: number | null) =>
  exitCode === null ? `${what} did not finish: it timed out or the host stopped it` : `${what} exited with code ${exitCode}`

/**
 * A reads prefix in the form of git paths, so that needsRecalibration can compare it with changed paths: no leading
 * slash and no empty, . or .. segments. It is null when it is not a string, is the repository root, or is outside it.
 */
function readsPrefix(item: unknown): string | null {
  if (typeof item !== 'string') return null
  const parts = item.trim().split('/')
  const segments: string[] = []
  for (const part of parts) {
    if (part === '' || part === '.') continue
    if (part !== '..') segments.push(part)
    else if (segments.pop() === undefined) return null
  }
  if (segments.length === 0) return null
  return ['', '.', '..'].includes(parts.at(-1)!) ? `${segments.join('/')}/` : segments.join('/')
}

type Parsed<Json> = { json: Json; problem: null } | { json: null; problem: string }

/** Parses the last non-empty line of the output as a JSON object with `parse`, which puts each problem into `problems`. */
function parseLastLine<Json>(name: string, output: string, parse: (value: Record<string, unknown>, problems: string[]) => Json): Parsed<Json> {
  const line = output.split('\n').map((item) => item.trim()).filter((item) => item !== '').at(-1)
  if (line === undefined) return { json: null, problem: `${name} printed nothing, but its last line must be a JSON object` }
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    return { json: null, problem: `the last line of ${name} is not JSON` }
  }
  if (!isObject(value)) return { json: null, problem: `the last line of ${name} is not a JSON object` }
  const problems: string[] = []
  const json = parse(value, problems)
  if (problems.length > 0) return { json: null, problem: `the last line of ${name}: ${problems.join(', ')}` }
  return { json, problem: null }
}

/**
 * The outputs of a last line. With `files`, each path must also be relative to the checkout without . or .. segments,
 * because the host writes the file at that path.
 */
function parseOutputs(value: unknown, problems: string[], files = false): DomainOutputs {
  const outputs: DomainOutputs = {}
  if (!isObject(value)) problems.push('outputs must be an object of path to SHA-256 hex')
  else
    for (const [path, hash] of Object.entries(value)) {
      if (path.trim() === '') problems.push('an output path is empty')
      else if (files && (path.includes('\\') || path.split('/').some((segment) => ['', '.', '..'].includes(segment))))
        problems.push(`the output path ${path} must be relative, with / and without empty, . or .. segments`)
      else if (typeof hash !== 'string' || !sha256Hex.test(hash.toLowerCase())) problems.push(`the hash of ${path} is not SHA-256 hex`)
      else outputs[path] = hash.toLowerCase()
    }
  return outputs
}

function gatedPath(path: string): boolean {
  return !/[\\\u0000-\u001f]/.test(path) && !/^[a-z]:/i.test(path) &&
    path.split('/').every(part => !['', '.', '..', '.git', '__proto__'].includes(part.toLowerCase()))
}

/** The DomainJson of one object by the contract of the command. Each problem goes into `problems`. */
function domainJson(name: DomainCommand, value: Record<string, unknown>, problems: string[], gated = false): DomainJson {
  let recall: number | null = null
  if (name === 'known') {
    if (typeof value.recall === 'number' && Number.isFinite(value.recall) && value.recall >= 0 && value.recall <= 1) recall = value.recall
    else problems.push('recall must be a number from 0 to 1')
  }
  let reads: string[] | null = null
  if ((name === 'known' || name === 'inject') && value.reads !== undefined) {
    const items: (string | null)[] = Array.isArray(value.reads) ? value.reads.map(readsPrefix) : [null]
    const prefixes = items.filter((item): item is string => item !== null)
    if (prefixes.length < items.length) problems.push('reads must be a list of non-empty path prefixes in the repository')
    else if (gated && prefixes.some((path, index) => path !== (value.reads as string[])[index] || !gatedPath(path.replace(/\/$/, ''))))
      problems.push('reads must be canonical repository paths')
    else reads = prefixes
  }
  const json: DomainJson = { recall, outputs: parseOutputs(value.outputs, problems, gated), reads }
  if (gated) {
    if (isObject(value.outputs) && Object.keys(value.outputs).some(path => !gatedPath(path))) problems.push('unsafe calibration output path')
    const gate = value.gate
    if (!isObject(gate) || typeof gate.passed !== 'boolean' || typeof gate.result !== 'string' || !Object.hasOwn(json.outputs, gate.result))
      problems.push('gate needs a boolean passed and a result path in outputs')
    else if (gate.measured_only !== undefined && !(name === 'inject' && gate.measured_only === true && gate.passed))
      problems.push('only a successful inject measurement can declare measured_only')
    else json.gate = { passed: gate.passed, result: gate.result, ...(gate.measured_only ? { measured_only: true } : {}) }
  }
  return json
}

const unitId = /^[A-Za-z0-9_-]{1,64}$/

/**
 * A list of non-empty strings without repeats, or null with the problem in `problems`. A name with spaces at a
 * start or an end is refused, because the holdout check compares exact names (RG1).
 */
function names(value: unknown, key: string, problems: string[]): string[] | null {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string' && item.trim() !== '')) {
    problems.push(`${key} must be a list of non-empty strings`)
    return null
  }
  const padded = value.filter((item) => item !== item.trim())
  if (padded.length > 0) {
    problems.push(`${key} has names with spaces at the start or the end: ${padded.map((item) => JSON.stringify(item)).join(', ')}`)
    return null
  }
  const repeated = value.filter((item, index) => value.indexOf(item) !== index)
  if (repeated.length > 0) problems.push(`${key} repeats ${[...new Set(repeated)].join(', ')}`)
  return value
}

/** The Plan of the last line of plan. Each problem goes into `problems`. */
function planJson(value: Record<string, unknown>, problems: string[]): Plan {
  const targets = names(value.targets, 'targets', problems) ?? []
  const units: PlanUnit[] = []
  const ids = new Set<string>()
  if (!Array.isArray(value.units)) problems.push('units must be a list')
  else
    for (const [index, item] of value.units.entries()) {
      const at = `units[${index}]`
      if (!isObject(item)) {
        problems.push(`${at} must be an object`)
        continue
      }
      const { id, expected_seconds: seconds } = item
      if (typeof id !== 'string' || !unitId.test(id)) problems.push(`${at}.id must match ${unitId.source}, because it is a part of a scan slot name and a directory name`)
      else if (ids.has(id)) problems.push(`${at}.id repeats the unit ID ${id}`)
      else ids.add(id)
      const unitTargets = names(item.targets, `${at}.targets`, problems)
      const unknown = (unitTargets ?? []).filter((target) => !targets.includes(target))
      if (unknown.length > 0) problems.push(`${at}.targets has ${unknown.join(', ')}, which is not in targets`)
      if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) problems.push(`${at}.expected_seconds must be a finite positive number`)
      if (typeof id === 'string' && unitTargets !== null && typeof seconds === 'number') units.push({ id, targets: unitTargets, expected_seconds: seconds })
    }
  if (value.machine === undefined) return { targets, units }
  if (typeof value.machine !== 'string' || !unitId.test(value.machine)) {
    problems.push(`machine must be the name of a machine of research.machines, not ${JSON.stringify(value.machine)}`)
    return { targets, units }
  }
  return { targets, units, machine: value.machine }
}

/** The FileOutputs of the last line of fetch or unit. Each problem goes into `problems`. */
const fileOutputs = (value: Record<string, unknown>, problems: string[]): FileOutputs => ({ outputs: parseOutputs(value.outputs, problems, true) })

/** Parses the last line of a unit on a scan box. The caller checks the exit code first. */
export const parseUnitOutput = (output: string): Parsed<FileOutputs> => parseLastLine('unit', output, fileOutputs)

/** Parses the last line of a sweep fetch on a scan box. The caller checks the exit code first. */
export const parseSweepFetchOutput = (output: string): Parsed<FileOutputs> => parseLastLine('fetch', output, fileOutputs)

/** Parses the last line of a sweep unit on a scan box. The caller checks the exit code first. */
export const parseSweepUnitOutput = (output: string): Parsed<SweepUnitOutputs> =>
  parseLastLine('unit', output, (value, problems) => {
    const passes = value.tls_passes
    if (typeof passes !== 'number' || !Number.isSafeInteger(passes) || passes < 0) problems.push('tls_passes must be an integer of 0 or more')
    return { ...fileOutputs(value, problems), tls_passes: typeof passes === 'number' ? passes : 0 }
  })

/** The candidate table of the last line of sweep merge. Each problem goes into `problems`. */
function candidatesJson(value: Record<string, unknown>, problems: string[]): Candidates {
  const items = value.candidates
  if (!Array.isArray(items)) {
    problems.push('candidates must be a list of JSON objects')
    return { candidates: [] }
  }
  const candidates: Record<string, unknown>[] = []
  for (const [index, item] of items.entries()) {
    if (isObject(item)) candidates.push(item)
    else problems.push(`candidates[${index}] must be a JSON object`)
  }
  return { candidates }
}

/** The known part and the inject part of the last line of merge, each by the contract of that command. */
function mergeParts(value: Record<string, unknown>, problems: string[], gated: boolean): Record<'known' | 'inject', DomainJson> {
  const part = (name: 'known' | 'inject'): DomainJson => {
    const given = value[name]
    if (!isObject(given)) {
      problems.push(`${name} must be an object`)
      return { recall: null, outputs: {}, reads: null }
    }
    const own: string[] = []
    const json = domainJson(name, given, own, gated)
    problems.push(...own.map((item) => `in ${name}, ${item}`))
    return json
  }
  return { known: part('known'), inject: part('inject') }
}

/** The analyze command of a hypothesis with its {prereg} placeholder: the config command, else the fixed entry point in analysis/<id>/. */
export function analyzeCommand(research: ResearchConfig, hypothesis: string): string {
  return research.commands.analyze ?? `python ${quote(`analysis/${hypothesis}/analyze.py`)} {prereg}`
}

/**
 * Runs one domain command of the notebook for one frozen prereg on a machine. analyze also takes the hypothesis ID. The environment is that of the checks. The
 * timeout is that of research.timeouts for the command, else that of the checks. The setup of the config runs before the first command on each machine, and a failed setup fails the command.
 */
export async function runDomainCommand(
  config: RepoConfig,
  machine: Machine,
  ...args: [name: Exclude<DomainCommand, 'analyze'>, preregPath: string] | [name: 'analyze', preregPath: string, hypothesis: string]
): Promise<DomainRun> {
  if (!config.research) throw new Error('the notebook has no research config')
  const [name, preregPath] = args
  const template = args[0] === 'analyze' ? analyzeCommand(config.research, args[2]) : config.research.commands[args[0]]
  const command = template.replaceAll('{prereg}', quote(preregPath))
  const { exit_code, output, problem } = await runOnMachine(config, machine, name, command)
  const gated = config.research.calibration_policy !== undefined && (name === 'known' || name === 'inject')
  if (problem !== null && !(gated && exit_code === 1)) return { name, command, exit_code, output, json: null, problem }
  return { name, command, exit_code, output, ...parseLastLine(name, output, (value, problems) => {
    const json = domainJson(name, value, problems, gated)
    if (json.gate && json.gate.passed !== (exit_code === 0)) problems.push('gate disagrees with exit code')
    return json
  }) }
}

/**
 * Runs the setup one time for each machine, then the command with the check environment and the timeout of
 * research.timeouts for `name`, else that of the checks. `problem` is set when the command failed. A failed setup
 * throws SetupFailed (RD12), and a command that exits with unavailableExit throws ServiceUnavailable (RD11), so that
 * the step does not end.
 */
async function runOnMachine(config: RepoConfig, machine: Machine, name: DomainCommand | 'plan' | 'fetch' | 'merge', command: string) {
  const options = commandOptions(config)
  let setup = setups.get(machine)
  if (!setup) {
    setup = setupOnce(config, (setupCommand) => machine.run(setupCommand, options))
    setups.set(machine, setup)
  }
  const failed = await setup()
  if (failed) throw new SetupFailed(setupText('a clean checkout', config.setup ?? '', setupEnd(failed.exit_code), failed.output))
  const { exit_code, output } = await machine.run(command, { ...options, timeoutMs: config.research?.timeouts?.[name] ?? options.timeoutMs })
  if (exit_code === unavailableExit) throw new ServiceUnavailable(unavailableText(name, output))
  // A fetch only downloads: over its time limit, its service is slow, so the run waits as after exit 75 (RD11).
  if (name === 'fetch' && exit_code === null) throw new ServiceUnavailable(`fetch did not finish in its time limit: a service that it needs is slow${output.trim() ? ` (${output.trim().split('\n').slice(-2).join(' ').slice(-300)})` : ''}`)
  return { exit_code, output, problem: exit_code === 0 ? null : exitProblem(name, exit_code) }
}

/** The command of a stage 6 fan-out or of the stage 7 sweep, or an error when the config does not have it. */
function fanOutTemplate(config: RepoConfig, name: 'plan' | 'fetch' | 'unit' | 'merge', source: 'commands' | 'sweep' = 'commands'): string {
  const template = source === 'sweep' ? config.research?.sweep?.[name] : config.research?.commands[name]
  if (template === undefined) throw new Error(`the research config has no ${source === 'sweep' ? 'sweep ' : ''}${name} command`)
  return template
}

/** Runs plan for one frozen prereg on a machine, as runDomainCommand runs a domain command. Zero units is a valid plan. */
export async function runPlan(config: RepoConfig, machine: Machine, preregPath: string): Promise<PlanRun> {
  const command = fillCommand(fanOutTemplate(config, 'plan'), { prereg: quote(preregPath) })
  return lastLineRun('plan', command, await runOnMachine(config, machine, 'plan', command), planJson)
}

/** Runs fetch for one target of the plan on a machine, as runDomainCommand runs a domain command. */
export async function runFetch(config: RepoConfig, machine: Machine, preregPath: string, target: string): Promise<FetchRun> {
  const command = fillCommand(fanOutTemplate(config, 'fetch'), { prereg: quote(preregPath), target: quote(target) })
  return lastLineRun('fetch', command, await runOnMachine(config, machine, 'fetch', command), fileOutputs)
}

type SweepMachine = Machine & { read?(path: string): Promise<Uint8Array> }

/** A large sweep may print only a digest. Read a fixed checkout-relative file and check its bytes before parsing. */
async function sweepOutput(config: RepoConfig, machine: SweepMachine, name: 'plan' | 'merge', command: string) {
  const ran = await runOnMachine(config, machine, name, command)
  if (ran.problem !== null || !config.research?.confirmation) return ran
  const line = parseLastLine(name, ran.output, value => value)
  if (!line.json || !Object.hasOwn(line.json, 'sweep_sha256')) return ran
  const path = `.sophon-sweep-${name}.json`
  const digest = line.json.sweep_sha256
  if (Object.keys(line.json).length !== 1 || typeof digest !== 'string' || !sha256Hex.test(digest) || !machine.read)
    return { ...ran, problem: `invalid or unsupported sweep_sha256 for ${path}` }
  try {
    const bytes = await machine.read(path)
    if (await artifactId(bytes) !== digest) return { ...ran, problem: `hash mismatch for ${path}` }
    const json: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes))
    if (isObject(json)) return { ...ran, output: ran.output.trimEnd() + '\n' + JSON.stringify(json) }
  } catch {
    // A missing or malformed file is an operational failure, never an empty sweep.
  }
  return { ...ran, problem: `missing or invalid sweep JSON at ${path}` }
}

/** Runs the sweep plan for one frozen prereg on a machine, as runPlan. */
export async function runSweepPlan(config: RepoConfig, machine: SweepMachine, preregPath: string): Promise<PlanRun> {
  const command = fillCommand(fanOutTemplate(config, 'plan', 'sweep'), { prereg: quote(preregPath) })
  return lastLineRun('plan', command, await sweepOutput(config, machine, 'plan', command), (value, problems) => {
    const plan = planJson(value, problems)
    if (config.research?.confirmation) {
      const covered = new Set(plan.units.flatMap(unit => unit.targets))
      if (plan.targets.some(target => !covered.has(target)) || plan.units.some(unit => !unit.targets.length))
        problems.push('confirmation requires every target to be tested and every unit to have targets')
    }
    return plan
  })
}

/** The shell command of the sweep fetch of one target on a scan box, as unitCommand. */
export function sweepFetchCommand(config: RepoConfig, preregPath: string, target: string): string {
  return fillCommand(fanOutTemplate(config, 'fetch', 'sweep'), { prereg: quote(preregPath), target: quote(target) })
}

/** The shell command of one sweep unit on a scan box, as unitCommand. */
export function sweepUnitCommand(config: RepoConfig, preregPath: string, unit: string): string {
  return fillCommand(fanOutTemplate(config, 'unit', 'sweep'), { prereg: quote(preregPath), unit: quote(unit) })
}

/** Runs the sweep merge on a machine, with {units} as the path of the units directory (UnitsManifest). */
export async function runSweepMerge(config: RepoConfig, machine: SweepMachine, preregPath: string, unitsDir: string): Promise<SweepMergeRun> {
  const command = fillCommand(fanOutTemplate(config, 'merge', 'sweep'), { prereg: quote(preregPath), units: quote(unitsDir) })
  return lastLineRun('merge', command, await sweepOutput(config, machine, 'merge', command), candidatesJson)
}

/** A CommandRun from a finished command and the parser of its last line. */
function lastLineRun<Name extends 'plan' | 'fetch' | 'merge', Json>(
  name: Name,
  command: string,
  ran: { exit_code: number | null; output: string; problem: string | null },
  parse: (value: Record<string, unknown>, problems: string[]) => Json,
): CommandRun<Name, Json> {
  const run = { name, command, exit_code: ran.exit_code, output: ran.output }
  const parsed = ran.problem === null ? parseLastLine(name, ran.output, parse) : { json: null, problem: ran.problem }
  return parsed.problem === null ? { ...run, json: parsed.json, problem: null } : { ...run, json: null, problem: parsed.problem, tail: tails([run]) }
}

/**
 * The shell command of one unit on a scan box. The setup of the config does not run: a scan box has no network, and
 * the scan image holds the packages. The caller gives the timeout of the unit.
 */
export function unitCommand(config: RepoConfig, preregPath: string, unit: string): string {
  return fillCommand(fanOutTemplate(config, 'unit'), { prereg: quote(preregPath), unit: quote(unit) })
}

/**
 * Runs merge on a machine, with {units} as the path of the units directory (UnitsManifest). Its last line has a known
 * part and an inject part, each by the contract of that command. The result is a known run and an inject run of the
 * same command, exit code and output, for calibrationVerdict. When merge fails, both runs fail with its problem.
 */
export async function runMerge(config: RepoConfig, machine: Machine, preregPath: string, unitsDir: string): Promise<{ known: DomainRun; inject: DomainRun }> {
  const command = fillCommand(fanOutTemplate(config, 'merge'), { prereg: quote(preregPath), units: quote(unitsDir) })
  const { exit_code, output, problem } = await runOnMachine(config, machine, 'merge', command)
  const gated = config.research?.calibration_policy !== undefined
  const parsed = problem === null || (gated && exit_code === 1) ? parseLastLine('merge', output, (value, problems) => {
    const parts = mergeParts(value, problems, gated)
    if (gated && (parts.known.gate?.passed && parts.inject.gate?.passed) !== (exit_code === 0))
      problems.push('combined gates disagree with exit code')
    return parts
  }) : { json: null, problem }
  const run = (name: 'known' | 'inject'): DomainRun =>
    parsed.problem === null ? { name, command, exit_code, output, json: parsed.json[name], problem: null } : { name, command, exit_code, output, json: null, problem: parsed.problem }
  return { known: run('known'), inject: run('inject') }
}

/** The tails of the runs, about failureTailChars together, each under a line that names its command. */
function tails(runs: { name: string; command: string; exit_code: number | null; output: string }[]): string {
  const chars = Math.floor(failureTailChars / Math.max(runs.length, 1))
  return runs.map((run) => `--- ${run.name}: ${run.command} (exit code ${run.exit_code})\n${run.output.slice(-chars)}`).join('\n')
}

/** Read only the result bytes already checked against the declared SHA-256 and archived by the host. */
export function gateEvidence(run: DomainRun, bytes: Uint8Array, preregSha256: string, threshold: number): GateEvidence {
  const gate = run.json?.gate
  if (!gate || !run.json || (run.name !== 'known' && run.name !== 'inject')) throw new Error('missing calibration gate')
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes))
  if (!isObject(value) || value.command !== run.name || value.prereg_sha256 !== preregSha256)
    throw new Error('result does not identify this command and frozen prereg SHA-256')
  if (gate.measured_only ? value.pass !== undefined : value.pass !== gate.passed)
    throw new Error('result pass disagrees with gate')
  const receipt = { result: gate.result, sha256: run.json.outputs[gate.result]! }
  const failed = value.failed_units
  if (failed !== undefined && (!Array.isArray(failed) || failed.some(id => typeof id !== 'string' || !unitId.test(id))))
    throw new Error('invalid failed_units list')
  if (run.name === 'known') {
    if (value.threshold !== threshold || value.recall !== run.json.recall || run.json.recall === null)
      throw new Error('result disagrees with the frozen threshold or reported recall')
    // Counts, when present, distinguish zero eligible cases from a measured zero. Recheck
    // the unrounded ratio before trusting a reported recall rounded to six decimals.
    if (value.counts !== undefined && !isObject(value.counts)) throw new Error('invalid known counts')
    const counts = value.counts
    const topLevel = value.total !== undefined || value.recovered !== undefined
    if (topLevel && (counts?.matched !== undefined || counts?.passed !== undefined))
      throw new Error('ambiguous known counts')
    const total = topLevel ? value.total : counts?.matched
    const recovered = topLevel ? value.recovered : counts?.passed
    if (total !== undefined || recovered !== undefined) {
      if (typeof total !== 'number' || typeof recovered !== 'number' || !Number.isSafeInteger(total) ||
        !Number.isSafeInteger(recovered) || total < recovered || recovered < 0) throw new Error('invalid known counts')
      if (total === 0) {
        if (gate.passed || value.recall !== 0) throw new Error('invalid known result without eligible cases')
        return { ...receipt, status: 'incomplete', reason: 'no eligible known cases' }
      }
      const recall = recovered / total
      if (Math.abs(recall - run.json.recall) > 0.0000005 + Number.EPSILON || gate.passed !== (recall >= threshold))
        throw new Error('known counts disagree with the reported recall or gate')
    }
    if (gate.passed !== (run.json.recall >= threshold)) throw new Error('known gate disagrees with recall and threshold')
  }
  if (Array.isArray(failed) && failed.length > 0)
    return { ...receipt, status: 'incomplete', reason: `failed units in ${run.name} result: ${failed.join(', ')}` }
  return { ...receipt, status: gate.measured_only ? 'measured' : gate.passed ? 'pass' : 'fail' }
}

/**
 * With a calibration policy both commands need a verified result and all planned units must complete.
 * The legacy contract checks command success, output hashes and recall alone.
 */
export function calibrationVerdict(
  known: DomainRun,
  inject: DomainRun,
  threshold: number,
  evidence?: { gates: GatedCalibration['gates']; incomplete?: string },
): Calibration {
  const recall = known.json?.recall ?? null
  const outputs: DomainOutputs = { ...known.json?.outputs }
  const conflicts: string[] = []
  for (const [path, hash] of Object.entries(inject.json?.outputs ?? {})) {
    if (Object.hasOwn(outputs, path) && outputs[path] !== hash) conflicts.push(path)
    outputs[path] = hash
  }
  const checked = evidence !== undefined || !!known.json?.gate || !!inject.json?.gate
  const gates = evidence?.gates ?? {}
  const error = (reason: string, runs = [known, inject]): Calibration => ({
    pass: false, recall, threshold, outputs, reason, tail: tails(runs),
    ...(checked ? { outcome: 'error', gates } : {}),
  })
  const failed = [known, inject].filter((run) => run.problem !== null)
  if (failed.length > 0) return error(failed.map((run) => run.problem).join('\n'), failed)
  // With no outputs, the reproduction compares no hash and always passes.
  if (Object.keys(outputs).length === 0)
    return error('known and inject give no outputs, but the reproduction needs at least one path to SHA-256 hex')
  if (conflicts.length > 0)
    return error(`known and inject give different hashes for ${conflicts.join(', ')}`)
  if (checked) {
    if (!gates.known || !gates.inject || !known.json?.gate || !inject.json?.gate || recall === null)
      return error('calibration needs verified known and inject results')
    for (const [receipt, gate] of [[gates.known, known.json.gate], [gates.inject, inject.json.gate]] as const) {
      const expected = gate.measured_only ? 'measured' : gate.passed ? 'pass' : 'fail'
      if (receipt.result !== gate.result || receipt.sha256 !== outputs[gate.result] ||
        (receipt.status === 'incomplete' ? !receipt.reason : receipt.status !== expected))
        return error('calibration receipt disagrees with command or output hash')
    }
    const incomplete = [evidence?.incomplete, gates.known.reason, gates.inject.reason].filter(Boolean)
    if (incomplete.length) return { ...error(incomplete.join('\n')), outcome: 'incomplete' }
    const reasons = [
      ...(recall < threshold ? [`the known recall ${recall} is below the threshold ${threshold}`] : []),
      ...(gates.inject.status === 'fail' ? ['the injection gate failed'] : []),
    ]
    if (reasons.length > 0) return {
      ...error(reasons.join('\n')), outcome: 'negative', ...(recall < threshold ? { recallMiss: true } : {}),
    }
    return { pass: true, recall, threshold, outputs, outcome: 'passed', gates }
  }
  if (recall === null || recall < threshold) {
    const reason = `the known recall ${recall} is below the threshold ${threshold}`
    return { pass: false, recall, threshold, outputs, ...(recall === null ? {} : { recallMiss: true }), reason, tail: tails([known]) }
  }
  return { pass: true, recall, threshold, outputs }
}

/**
 * The verdict of one analysis: it passes when analyze gives valid JSON with at least one output, and no output path is a
 * calibration output with a different hash.
 */
export function analysisVerdict(run: DomainRun, calibrationOutputs: DomainOutputs): AnalysisVerdict {
  if (run.problem !== null) return { pass: false, outputs: {}, reason: run.problem, tail: tails([run]) }
  const outputs = run.json.outputs
  if (Object.keys(outputs).length === 0) return { pass: false, outputs, reason: 'analyze gives no output', tail: tails([run]) }
  const conflicts = Object.entries(outputs)
    .filter(([path, hash]) => calibrationOutputs[path] !== undefined && calibrationOutputs[path] !== hash)
    .map(([path]) => path)
  if (conflicts.length > 0)
    return { pass: false, outputs, reason: `analyze and the calibration give different hashes for ${conflicts.join(', ')}`, tail: tails([run]) }
  return { pass: true, outputs }
}

/**
 * Tells if a calibration must run again after a change. `changed` holds changed file paths, or directories that end
 * with /. It is true when known or inject gives no reads, or when a reads prefix matches a changed path: the path starts
 * with the prefix, or the prefix is in a changed directory.
 */
export function needsRecalibration(knownReads: string[] | null, injectReads: string[] | null, changed: string[]): boolean {
  if (knownReads === null || injectReads === null) return true
  return [...knownReads, ...injectReads].some((prefix) =>
    changed.some((path) => path.startsWith(prefix) || (path.endsWith('/') && prefix.startsWith(path))),
  )
}

/** Compares the reproduce outputs with the outputs of the final calibration. Paths that only reproduce gives do not count. */
export function compareReproduction(expected: DomainOutputs, reproduce: DomainRun): Reproduction {
  if (reproduce.problem !== null) return { pass: false, mismatches: [], missing: [], reason: reproduce.problem, tail: tails([reproduce]) }
  const actual = reproduce.json.outputs
  const mismatches: HashMismatch[] = []
  const missing: string[] = []
  for (const [path, hash] of Object.entries(expected)) {
    const found = actual[path]
    if (found === undefined) missing.push(path)
    else if (found !== hash) mismatches.push({ path, expected: hash, actual: found })
  }
  if (mismatches.length === 0 && missing.length === 0) return { pass: true, mismatches, missing }
  const reason = [
    ...mismatches.map(({ path, expected: want, actual: got }) => `${path}: expected ${want}, reproduce gave ${got}`),
    ...missing.map((path) => `${path}: reproduce gave no hash`),
  ].join('\n')
  return { pass: false, mismatches, missing, reason, tail: tails([reproduce]) }
}

/** The threshold of a frozen prereg: its line "Known recall: <n>" that freezePrereg writes. */
export function preregThreshold(markdown: string): number {
  const match = /^Known recall: (.*)$/m.exec(markdown)
  const value = match ? Number(match[1]!.trim()) : Number.NaN
  if (match === null || match[1]!.trim() === '' || !Number.isFinite(value) || value < 0 || value > 1)
    throw new Error('the frozen prereg has no line "Known recall: <n>" with a number from 0 to 1')
  return value
}
