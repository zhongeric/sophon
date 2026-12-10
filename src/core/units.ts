import { quote, type Check, type RepoConfig } from './checks.ts'
import { inScope, overlap } from './plan.ts'
import type { Provider } from './providers.ts'

/** The kinds of unit (section 4.2 of the swarm spec). */
export const unitKinds = ['plan', 'program', 'build'] as const
export type UnitKind = (typeof unitKinds)[number]

/**
 * The check that decides whether a unit passes (section 4.1). Each command is a name that the host resolves from the
 * base config: check:<name>, ci:<name>, or tests, which runs the tests command on `files`. The unit cannot write
 * `files`. `base` is the result of the oracle on the base tree.
 */
export type Oracle = { commands: string[]; files: string[]; base: 'fails' | 'passes' }

export type OracleBaseline = { revision: string; outcome: 'pass' | 'fail' | 'no matching files'; command: string; exit: number | null }

/** One part of the work of a swarm run. The host gives the ID: the ID of the parent, a dot, and a number. */
export type Unit = { baseline?: OracleBaseline; id: string; kind: UnitKind; task: string; scope: string[]; oracle: Oracle; model: string }

/** A unit as an agent proposes it, without the ID. */
export type UnitInput = Omit<Unit, 'id' | 'baseline'>

/** The limits of section 5. The root is at depth 0, and a unit at the depth limit starts no units. */
export const unitLimits = { children: 200, depth: 5, shards: 100_000 }

/** Where the oracle of a program unit runs: on each shard, or one time on the output of all shards (section 4.2). */
export type OracleMode = 'shard' | 'unit'

/**
 * The unit that gets new children: its ID, its scope, its depth (the root is 0), the files that it froze for its
 * children, and the scopes of the children that run. The scope [''] is the whole repository, as for the root.
 * `count` counts all children that it started, also the ended ones. Default: the count of siblings.
 */
export type Parent = { id: string; scope: string[]; depth: number; frozen: string[]; siblings: string[][]; count?: number }

/** What the rails read from the run. */
export type UnitContext = {
  config: RepoConfig
  allowedModels: string[]
  /** True for a path that agents cannot write. */
  isProtected(path: string): boolean
  /**
   * True for a path of the strict loop (D20). In S1, such work stays in the development workflow: a scope cannot name
   * such a path, and the workspace of a unit refuses each write to one.
   */
  isStrict(path: string): boolean
}

const strings = { type: 'array', items: { type: 'string' } }

/** The JSON Schema of one unit in a submit tool. */
export const unitInputSchema = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: [...unitKinds] },
    task: { type: 'string', description: 'What the unit does, its constraints, and how it knows that it is done' },
    scope: { ...strings, description: 'The files and directories that the unit may write, relative to the repository root' },
    oracle: {
      type: 'object',
      properties: {
        commands: { ...strings, description: 'check:<name> or ci:<name> of the repository config, or tests to run the tests command on files' },
        files: { ...strings, description: 'The test files of the oracle, outside the scope of the unit' },
        base: { type: 'string', enum: ['fails', 'passes'], description: 'The result of the oracle on the base tree, before the unit works' },
      },
      required: ['commands', 'files', 'base'],
      additionalProperties: false,
    },
    model: { type: 'string', description: 'A model of the allowed list' },
  },
  required: ['kind', 'task', 'scope', 'oracle', 'model'],
  additionalProperties: false,
}

const relativeError = (path: string) => /^\/|(^|\/)\.\.(\/|$)/.test(path)
const contains = (scope: string[], path: string) => scope.includes('') || inScope(path, scope)

/**
 * The rails of section 5 that a program checks before a unit exists: the scope of each child is inside the scope of
 * its parent, siblings do not share a path, a child cannot write the files that its parent froze or the files of its
 * own oracle, each oracle command resolves from the base config, each model is allowed, and the limits hold. Throws
 * one line for each problem, so that the agent can fix all of them in one turn.
 */
export function checkUnits(parent: Parent, input: unknown, context: UnitContext): Unit[] {
  const units = (Array.isArray(input) ? input : []) as UnitInput[]
  const problems: string[] = []
  if (units.length === 0) problems.push('give at least one unit')
  const count = parent.count ?? parent.siblings.length
  if (count + units.length > unitLimits.children) problems.push(`a unit has at most ${unitLimits.children} children`)
  const depth = parent.depth + 1
  if (depth > unitLimits.depth) problems.push(`this unit is at the depth limit of ${unitLimits.depth}, so it cannot start units`)
  const scopes = [...parent.siblings]
  units.forEach((unit, index) => {
    const name = `unit ${index + 1}`
    const add = (problem: string) => problems.push(`${name}: ${problem}`)
    if (!unitKinds.includes(unit?.kind)) add(`kind must be one of ${unitKinds.join(', ')}`)
    if ((unit?.kind === 'plan' || unit?.kind === 'program') && depth >= unitLimits.depth)
      add(`a ${unit.kind} unit at depth ${depth} cannot have children, because the depth limit is ${unitLimits.depth}`)
    if (typeof unit?.task !== 'string' || !unit.task.trim()) add('task is empty')
    const scope: unknown[] = Array.isArray(unit?.scope) ? unit.scope : []
    if (scope.length === 0 || !scope.every((entry) => typeof entry === 'string' && entry.trim())) add('scope needs at least one path')
    for (const entry of scope.filter((item): item is string => typeof item === 'string' && item.trim() !== '')) {
      if (relativeError(entry)) add(`"${entry}" must be relative to the repository root, without ..`)
      else if (!contains(parent.scope, entry)) add(`"${entry}" is outside the scope of ${parent.id}`)
      else if (context.isProtected(entry)) add(`"${entry}" is a protected path, and the host refuses each write to it`)
      else if (context.isStrict(entry)) add(`"${entry}" is a path of the strict loop (D20), which stays in the development workflow in S1`)
    }
    const paths = scope.filter((item): item is string => typeof item === 'string')
    for (const file of parent.frozen) if (inScope(file, paths)) add(`its scope holds ${file}, which ${parent.id} froze`)
    if (paths.length > 0) {
      if (scopes.some((other) => overlap(other, paths))) add('its scope shares a path with the scope of a sibling')
      scopes.push(paths)
    }
    for (const problem of oracleProblems(unit?.oracle, context.config, paths)) add(problem)
    if (!context.allowedModels.includes(unit?.model)) add(`the model ${String(unit?.model)} is not in the allowed list (${context.allowedModels.join(', ')})`)
  })
  if (problems.length > 0) throw new Error(problems.join('\n'))
  return units.map((unit, index) => ({
    id: `${parent.id}.${count + index + 1}`,
    kind: unit.kind,
    task: unit.task,
    scope: unit.scope,
    oracle: { commands: unit.oracle.commands, files: unit.oracle.files, base: unit.oracle.base },
    model: unit.model,
  }))
}

/**
 * The shards of a program run: lists of files in the scope of the unit, with each file in one shard. Throws one line for
 * each problem, at most 20 of them.
 */
export function checkShards(unit: Pick<Unit, 'id' | 'scope'>, input: unknown, context: Pick<UnitContext, 'isProtected' | 'isStrict'>): string[][] {
  const shards: unknown[] = Array.isArray(input) ? input : []
  const problems: string[] = []
  if (shards.length === 0) problems.push('give at least one shard')
  if (shards.length > unitLimits.shards) problems.push(`a program has at most ${unitLimits.shards} shards`)
  const seen = new Set<string>()
  shards.forEach((shard, index) => {
    const add = (problem: string) => problems.push(`shard ${index + 1}: ${problem}`)
    if (!Array.isArray(shard) || shard.length === 0 || !shard.every((file) => typeof file === 'string' && file.trim())) return add('a shard is a list of one or more files')
    for (const file of shard as string[]) {
      if (relativeError(file)) add(`"${file}" must be relative to the repository root, without ..`)
      else if (!contains(unit.scope, file)) add(`"${file}" is outside the scope of ${unit.id}`)
      else if (context.isProtected(file)) add(`"${file}" is a protected path, and the host refuses each write to it`)
      else if (context.isStrict(file)) add(`"${file}" is a path of the strict loop (D20), which stays in the development workflow in S1`)
      else if (seen.has(file)) add(`"${file}" is also in an earlier shard`)
      seen.add(file)
    }
  })
  if (problems.length > 20) problems.splice(20, problems.length, `and ${problems.length - 20} more problems`)
  if (problems.length > 0) throw new Error(problems.join('\n'))
  return shards as string[][]
}

/**
 * The files of `files` that `output` names, as a relative path or at the end of an absolute one. The oracle of a
 * program in mode unit finds its failed shards with it. A name that is part of a longer name does not count. A base
 * name alone, for example in a list of a check test, counts when no other file of `files` has it.
 */
export function namedFiles(output: string, files: string[]): string[] {
  const escape = (path: string) => path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const named = (name: string, before: string) => output.includes(name) && new RegExp(`(?<![${before}])${escape(name)}(?![\\w-]|\\.\\w)`).test(output)
  const baseName = (file: string) => file.slice(file.lastIndexOf('/') + 1)
  const bases = new Map<string, number>()
  for (const file of files) bases.set(baseName(file), (bases.get(baseName(file)) ?? 0) + 1)
  return files.filter((file) => named(file, '\\w.-') || (bases.get(baseName(file)) === 1 && named(baseName(file), '\\w./-')))
}

/** The problems of an oracle: its commands resolve from the base config, and its files are outside `scope`. */
export function oracleProblems(input: unknown, config: RepoConfig, scope: string[]): string[] {
  const oracle = input as Partial<Oracle> | undefined
  const problems: string[] = []
  const commands: unknown[] = Array.isArray(oracle?.commands) ? oracle.commands : []
  const files: unknown[] = Array.isArray(oracle?.files) ? oracle.files : []
  if (commands.length === 0) problems.push('the oracle needs at least one command')
  for (const command of commands) {
    const problem = typeof command === 'string' ? unknownCommand(command, config, files.length) : 'an oracle command must be a string'
    if (problem) problems.push(problem)
  }
  for (const file of files) {
    if (typeof file !== 'string' || relativeError(file)) problems.push('each oracle file must be a path relative to the repository root, without ..')
    else if (inScope(file, scope)) problems.push(`the oracle file ${file} is in its own scope, and a unit never writes its own check`)
  }
  if (oracle?.base !== 'fails' && oracle?.base !== 'passes') problems.push('oracle.base must be fails or passes')
  return problems
}

/** The provider of a model ID of the allowed list: GPT models run on the Codex harness, Gemini models on Antigravity, the others on Claude. */
export const providerOf = (model: string): Provider => (model.startsWith('gpt-') ? 'codex' : model.startsWith('gemini-') ? 'antigravity' : 'claude')

/** Why an oracle command does not resolve from the base config, or null when it does. */
function unknownCommand(command: string, config: RepoConfig, files: number): string | null {
  if (command === 'tests') {
    if (!config.tests) return 'the oracle command tests needs a tests command in the repository config'
    return files === 0 ? 'the oracle command tests needs files' : null
  }
  const [kind, name = ''] = command.split(/:(.*)/s)
  if (kind === 'check') return name in config.checks ? null : `the oracle command ${command} names no check of the repository config`
  if (kind === 'ci') return config.ci && name in config.ci ? null : `the oracle command ${command} names no ci command of the repository config`
  return `the oracle command ${command} must be check:<name>, ci:<name> or tests`
}

/**
 * The command lines of an oracle. A command with {files} gets the changed files that its pattern matches, and does
 * not run when none match. The tests command gets the oracle files.
 */
export function oracleCommands(oracle: Oracle, config: RepoConfig, changed: string[]): { name: string; command: string }[] {
  const lines: { name: string; command: string }[] = []
  const named = (name: string, check: Check | undefined) => {
    if (check === undefined) throw new Error(`the oracle command ${name} does not resolve`)
    const { command, files } = typeof check === 'string' ? { command: check, files: undefined } : check
    if (!command.includes('{files}')) return lines.push({ name, command })
    const matching = changed.filter((path) => (files ? new RegExp(files).test(path) : true))
    if (matching.length > 0) lines.push({ name, command: command.replace('{files}', matching.map(quote).join(' ')) })
  }
  for (const entry of oracle.commands) {
    if (entry === 'tests') {
      const command = config.tests?.command ?? ''
      if (command.includes('{tests}')) lines.push({ name: 'tests', command: command.replace('{tests}', oracle.files.map(quote).join(' ')) })
      else for (const file of oracle.files) lines.push({ name: `test ${file}`, command: command.replace('{test}', quote(file)) })
    } else {
      const [kind, name = ''] = entry.split(/:(.*)/s)
      named(entry, kind === 'check' ? config.checks[name] : config.ci?.[name])
    }
  }
  return lines
}
