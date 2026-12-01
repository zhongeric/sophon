import type { Contracts } from 'nanocode-ts'
import type { FileSystem } from 'nanocode-ts/bash'
import { runTurn, type AgentHost, type AgentSpec, type HostTools } from '../agent.ts'
import { checkTails, failureText, isProtected, quote, type CheckResult, type RepoConfig } from '../checks.ts'
import { systemClock } from '../clock.ts'
import { errorMessage } from '../errors.ts'
import type { Ledger } from '../ledger.ts'
import { overlayDiff, overlayFileSystem, unionOverlays, type JobOptions, type Overlay, type OverlayEntry, type OverlayState } from '../overlay.ts'
import { inScope } from '../plan.ts'
import { isStrictPath, staticFindings, type Profile } from '../profiles.ts'
import { checkQuestions, PausedError, questionsSchema, type asker, type Question } from '../questions.ts'
import { instructions, swarmRoles, type ModelChoice, type Role } from '../roles.ts'
import { checkShards, checkUnits, namedFiles, oracleCommands, oracleProblems, providerOf, unitInputSchema, unitLimits, type Oracle, type OracleMode, type Unit, type UnitContext } from '../units.ts'
import { agentUsage, BudgetStop, costOf, formatUsd, priceOf, usageOf, type UsageRow } from '../usage.ts'
import { allowFiles, createWorkspace, guard, readOnly } from '../workspace.ts'
import type { SwarmDeps, SwarmInput } from './swarm.ts'

/**
 * What every agent of one swarm run shares. `profiles` are the profiles of the base tree, whose static rules each done
 * report passes. `slots` runs at most `parallel` agent turns at the same time. `priced` refuses a model without a
 * price in a run with a budget. `questions` asks the user.
 */
export type SwarmContext = {
  input: SwarmInput
  deps: SwarmDeps
  host: AgentHost
  profiles: Profile[]
  stackGuides: string[]
  rails: UnitContext
  slots: <T>(run: () => Promise<T>) => Promise<T>
  priced(models: string[]): void
  questions: ReturnType<typeof asker>
  /** A manager gets a turn for the reports of its children at most one time in each wakeMs (section 4.3). */
  wakeMs: number
}

export const rootId = 'r'

/** The log gets the summary of the tree at most one time in each summaryMs (section 6). */
const summaryMs = 10_000

/**
 * The summary of a subtree (sections 6 and 10.2): its units, the count of its units in each state, its spend in USD,
 * and its open user questions. `usd` is undefined when a unit of the subtree used a model without a price.
 */
export type UnitSummary = { units: number; states: [string, number][]; usd: number | undefined; questions: number }

export const summaryText = (summary: UnitSummary) =>
  `${summary.units} units: ${summary.states.map(([state, count]) => `${count} ${state}`).join(', ')}; spend ${summary.usd === undefined ? 'no price' : formatUsd(summary.usd)}${summary.questions > 0 ? `; ${summary.questions} open user questions` : ''}`

/** The directory of the script of a program unit. The jobs of the script get it, and delivery does not. */
const programDir = '.program'

/** The result that a unit sends to its manager (section 4.3). The root also gives the title of the PR with done. */
export type UnitReport = { status: 'done' | 'failed' | 'blocked'; summary: string; questions: Question[]; title?: string }

/** One agent turn of a unit. The record keeps its prompt, so that a resumed run gives the turn the same prompt. */
type TurnRecord = { request: string; prompt: string; at: number; done: boolean }

/**
 * The state of one unit in the ledger, under unit:<id>. Each change is one put of the whole record, so a reset never
 * keeps half of a change. A manager gets each report of a child one time: `delivered` counts the reports that its
 * turns got. A child is in the tree when its manager lists it.
 */
export type UnitRecord = {
  unit: Unit
  parent: string | null
  depth: number
  /** running: a turn runs or must start. idle: the unit waits for a message, an answer or a report. */
  state: 'running' | 'idle' | 'ended'
  ended?: 'cancelled' | 'replaced'
  turns: TurnRecord[]
  reports: UnitReport[]
  /** Messages and answers for the next turn. */
  inbox: string[]
  children: string[]
  delivered: Record<string, number>
  /** A plan unit: the files that it froze at its first start, or null before that start. */
  frozen: string[] | null
  /** A plan unit: the version of its frozen files. The first start gives version 1, and each `interfaces` call the next. */
  version?: number
  /** The root: its blocked reports with questions in a row, with no change of the run between them (section 4.6). */
  blocked?: number
  /** The changes of the siblings that were done when the unit started. It reads them, for example to fix a union. */
  siblings: Overlay
  /** The done reports that the host refused, and the accepted starts: measurements of section 13. */
  refused: number
  starts: number
}

/** How a turn ends: the agent waits for reports, or reports to its manager. */
type TurnEnd = { wait: true } | { report: UnitReport }

/** One shard of a program run: its files, the changes of the script to them, and why the shard failed. */
type ShardRun = { files: string[]; status: 'passed' | 'failed'; output: Overlay; failure: string }

/**
 * The last script run of a program unit. `failure` is a failure of the oracle that names no file of a shard. The run
 * then shows no failed shard, and the union of the program must pass its oracle all the same.
 */
export type ProgramRun = { number: number; command: string; mode: OracleMode; shards: ShardRun[]; failure: string }

/** A user question of the run, with each unit that asked it. The host asks it one time (section 10.1). */
type UserQuestion = {
  question: Omit<Question, 'id'>
  askers: { unit: string; report: number; id: string; delivered: boolean }[]
  batch: string | null
  id: string | null
  answer: string | null
}

export const unitRecord = (ledger: Ledger, id: string) => ledger.get<UnitRecord>(`unit:${id}`)
const newRecord = (unit: Unit, parent: string | null, depth: number, siblings: Overlay): UnitRecord => ({
  unit,
  parent,
  depth,
  state: 'running',
  turns: [],
  reports: [],
  inbox: [],
  children: [],
  delivered: {},
  frozen: null,
  siblings,
  refused: 0,
  starts: 0,
})
export const programRun = (ledger: Ledger, id: string) => ledger.get<ProgramRun>(`program-run:${id}`)
const endKey = (id: string, request: string) => `end:${id}:${request}`

export const overlayState = (ledger: Ledger, id: string): OverlayState => ({
  get: () => ledger.get<Overlay>(`overlay:${id}`) ?? {},
  set: (overlay) => ledger.put(`overlay:${id}`, overlay),
})
/** The draft of a plan after its first start: the new content of its frozen files. Only the plan reads it (section 4.6). */
const draftState = (ledger: Ledger, id: string) => overlayState(ledger, `${id}/draft`)

/** The changes of a unit for its manager: the overlay of a build unit, or the union of a manager at its done report. */
export const unionOf = (ledger: Ledger, record: UnitRecord): Overlay =>
  record.unit.kind === 'build' ? overlayState(ledger, record.unit.id).get() : (ledger.get<Overlay>(`union:${record.unit.id}`) ?? {})

/** Each unit of the tree, the root first, each manager before its children. */
export function treeOf(ledger: Ledger): UnitRecord[] {
  const walk = (id: string): UnitRecord[] => {
    const record = unitRecord(ledger, id)
    return record ? [record, ...record.children.flatMap(walk)] : []
  }
  return walk(rootId)
}

/** The paths that an overlay writes, for the commands with {files}. Removed paths are not files. */
export const written = (overlay: Overlay) => Object.keys(overlay).filter((path) => overlay[path] !== null)

/** True when two entries of an overlay give the same path. */
const sameEntry = (a: OverlayEntry | undefined, b: OverlayEntry | undefined) => (a && b ? a.blob === b.blob && a.mode === b.mode : a === b)

/** The root ends the run when it reports blocked with questions this many times in a row, with no change between them (section 4.6). */
const blockedLimit = 3

/** A path that an agent gives, relative to the repository root. */
const repoPath = (path: string) => path.replace(/^\/repo\//, '').replace(/^\/+/, '')

const strings = { type: 'array', items: { type: 'string' } }
const unitRef = { type: 'string', description: 'The ID of one of your units, for example r.2' }
const noInput = { type: 'object', properties: {}, additionalProperties: false }
const failures = (results: CheckResult[]) => failureText(results.filter((result) => result.status === 'fail')).join('\n')
const firstLine = (error: unknown) => errorMessage(error).split('\n')[0]!

const reportQuestions = {
  ...questionsSchema,
  items: {
    ...questionsSchema.items,
    properties: {
      ...questionsSchema.items.properties,
      level: { ...questionsSchema.items.properties.level, description: 'D11: user only for a choice that only the user can make (its rule). Your manager answers a run question.' },
    },
  },
}

const startTool: Contracts.HostTool = {
  name: 'start',
  description:
    'Start units as your children. The host checks the rails of each unit, and runs each oracle on the start tree of the unit to compare it with its base value. It refuses the call and lists each problem when one fails. ' +
    'The first start of a plan unit freezes the files that it wrote: give them in frozen. After it, the plan writes only these files, in a draft, and gives them a new version with interfaces. The first start of the root also gives the root oracle.',
  parameters: {
    type: 'object',
    properties: {
      units: { type: 'array', items: unitInputSchema },
      frozen: { ...strings, description: 'A plan unit, at its first start: each file that you wrote in /repo for your units, relative to the repository root' },
      oracle: { ...unitInputSchema.properties.oracle, description: 'The root only, at its first start: the checks that show that the whole change works' },
    },
    required: ['units'],
    additionalProperties: false,
  },
}

const messageTool: Contracts.HostTool = {
  name: 'message',
  description: 'Give one of your units a new turn with your text. A unit that runs gets the text when its turn ends.',
  parameters: { type: 'object', properties: { unit: unitRef, text: { type: 'string' } }, required: ['unit', 'text'], additionalProperties: false },
}

const replaceTool: Contracts.HostTool = {
  name: 'replace',
  description:
    'Stop one of your units and its children, and start a new unit in its place: the same kind, scope and oracle, with a new ID. ' +
    'Give a model or a task to change them. With keep, a build unit starts from the changes of the unit that it replaces.',
  parameters: {
    type: 'object',
    properties: { unit: unitRef, model: { type: 'string' }, task: { type: 'string' }, keep: { type: 'boolean' } },
    required: ['unit', 'keep'],
    additionalProperties: false,
  },
}

const cancelTool: Contracts.HostTool = {
  name: 'cancel',
  description: 'Stop one of your units and its children. Their changes do not go into your union.',
  parameters: { type: 'object', properties: { unit: unitRef }, required: ['unit'], additionalProperties: false },
}

const answerTool: Contracts.HostTool = {
  name: 'answer',
  description: 'Answer the run questions of the last report of one of your units. The unit gets a new turn with the answers. The host asks the user each user question.',
  parameters: {
    type: 'object',
    properties: {
      unit: unitRef,
      answers: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, answer: { type: 'string' } }, required: ['id', 'answer'], additionalProperties: false } },
    },
    required: ['unit', 'answers'],
    additionalProperties: false,
  },
}

const interfacesTool: Contracts.HostTool = {
  name: 'interfaces',
  description:
    'Give a new version of the files that you froze. After your first start, your writes to these files go to a draft that only you read. This tool makes the draft the new version for your units. ' +
    'Each unit that reported done runs its oracle again on it. A failure comes to you as a failed report of that unit. The host refuses the call when the draft changes nothing.',
  parameters: { type: 'object', properties: { reason: { type: 'string', description: 'Why the frozen files change' } }, required: ['reason'], additionalProperties: false },
}

const waitTool: Contracts.HostTool = {
  name: 'wait_reports',
  description: 'End this turn. The host starts your next turn with the reports of your units, at most one time in each minute, or with a message.',
  parameters: noInput,
}

const reportTool: Contracts.HostTool = {
  name: 'report',
  description:
    'End this turn and send your result to your manager. With done, the host first runs your oracle: on your changes, or for a manager on the union of the changes of its units. It refuses the report while the oracle fails. ' +
    'With blocked, give the questions that you need answered. With failed, give the reason in summary. The root gives the title of the PR with done.',
  parameters: {
    type: 'object',
    properties: {
      status: { type: 'string', enum: ['done', 'failed', 'blocked'] },
      summary: { type: 'string', description: 'What you did, or why you failed or are blocked' },
      questions: reportQuestions,
      title: { type: 'string', description: 'The root only, with done: the title of the PR, as the recent commit titles of the repository write it' },
    },
    required: ['status', 'summary'],
    additionalProperties: false,
  },
}

const runOracleTool: Contracts.HostTool = {
  name: 'run_oracle',
  description: 'Run the oracle of your unit on its start tree with your changes. It gives the name, the status and the end of the output of each command.',
  parameters: noInput,
}

const runProgramTool: Contracts.HostTool = {
  name: 'run_program',
  description:
    'Run your script on each shard, then your oracle, and get the failed shards in one report. Each run starts from the base tree with the frozen files and your files in .program/. ' +
    'The command runs at the repository root, and {files} gets the files of the shard. The host keeps only the changes of the script to the files of each shard. ' +
    'With mode shard, the oracle runs on each shard, with the files of the shard in {files}. With mode unit, it runs one time on the output of all shards, and a shard fails when the output of a failed command names one of its files. ' +
    'After the run, /repo shows its output. The host refuses a run while one of your units is not cancelled.',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'For example: node .program/codemod.mjs {files}' },
      shards: { type: 'array', items: strings, description: 'Lists of files in your scope, relative to the repository root. Each file is in one shard' },
      mode: { type: 'string', enum: ['shard', 'unit'] },
    },
    required: ['command', 'shards', 'mode'],
    additionalProperties: false,
  },
}

/** Runs at most `size` calls at the same time. The others wait in order. */
export function limiter(size: number): <T>(run: () => Promise<T>) => Promise<T> {
  if (!Number.isInteger(size) || size < 1) throw new Error(`the limit must be an integer of 1 or more, not ${size}`)
  let active = 0
  const waiting: (() => void)[] = []
  return async (run) => {
    if (active < size) active += 1
    else await new Promise<void>((resolve) => waiting.push(resolve))
    try {
      return await run()
    } finally {
      const next = waiting.shift()
      if (next) next()
      else active -= 1
    }
  }
}

/** The oracle commands of the config, for the agents that write oracles. */
function oracleCommandList(config: RepoConfig): string {
  const command = (check: RepoConfig['checks'][string]) => (typeof check === 'string' ? check : check.command)
  return [
    ...Object.entries(config.checks).map(([name, check]) => `check:${name}  ${command(check)}`),
    ...Object.entries(config.ci ?? {}).map(([name, check]) => `ci:${name}  ${command(check)}`),
    ...(config.tests ? [`tests  ${config.tests.command} (on the files of the oracle)`] : []),
  ].join('\n')
}

/** An oracle and the tree that it starts on: its layers, and the files of {files}. Same `tree` names give same layers. */
type StartTree = { name: string; oracle: Oracle; tree: string; layers: Overlay[]; changed: string[] }

/**
 * The units of one swarm run and their scheduler (section 4.3). Each agent directs only its own children with tools
 * that the host checks (SD1). The host starts the turns: the first turn of each new unit, a turn for each message or
 * answer, and for a manager one turn with all reports that wait. `run` ends when the root ends with a report.
 */
export function unitTree(context: SwarmContext) {
  const { input, deps } = context
  const { ledger, blobs } = deps
  const clock = context.host.clock ?? systemClock
  const get = (id: string): UnitRecord => {
    const record = unitRecord(ledger, id)
    if (!record) throw new Error(`no unit ${id}`)
    return record
  }
  const put = (record: UnitRecord) => {
    ledger.put(`unit:${record.unit.id}`, record)
    track(record)
  }
  const update = (id: string, change: (record: UnitRecord) => UnitRecord) => put(change(get(id)))
  const live = (record: UnitRecord) => record.children.map(get).filter((child) => child.state !== 'ended')

  // The scheduler waits on `changed`. Each change of the tree resolves it, and a new one takes its place.
  let resolveChanged = () => {}
  let changed = new Promise<void>((resolve) => (resolveChanged = resolve))
  const kick = () => {
    const resolve = resolveChanged
    changed = new Promise<void>((next) => (resolveChanged = next))
    resolve()
  }
  /** The abort of each turn that has its slot. A queued or idle unit has no entry. */
  const aborts = new Map<string, AbortController>()

  // Layers and unions

  const passedOutside = (programId: string, scope: string[]): Overlay =>
    Object.fromEntries(
      (programRun(ledger, programId)?.shards ?? [])
        .filter((shard) => shard.status === 'passed')
        .flatMap((shard) => Object.entries(shard.output))
        .filter(([path]) => !inScope(path, scope)),
    )
  /** What a manager gives a child under its overlay: the frozen files of a plan, or the passed shards of a program outside the scope of the child. */
  const childLayer = (parent: UnitRecord, scope: string[]): Overlay =>
    parent.unit.kind === 'program' ? passedOutside(parent.unit.id, scope) : overlayState(ledger, parent.unit.id).get()
  const layersOf = (record: UnitRecord): Overlay[] => {
    if (!record.parent) return []
    const parent = get(record.parent)
    return [...layersOf(parent), childLayer(parent, record.unit.scope), record.siblings]
  }
  /** The changes of the children that reported done: a new child starts on them. */
  const doneChildren = (record: UnitRecord): Overlay =>
    unionOverlays(live(record).filter((child) => child.state === 'idle' && child.reports.at(-1)?.status === 'done').map((child) => unionOf(ledger, child))).overlay
  /** The output of the last run of a program for the files of `scope`: the start of a build unit there. */
  const outputIn = (programId: string, scope: string[]): Overlay =>
    Object.fromEntries((programRun(ledger, programId)?.shards ?? []).flatMap((shard) => Object.entries(shard.output)).filter(([path]) => inScope(path, scope)))
  const layered = (layers: Overlay[]) =>
    readOnly(layers.reduce((tree: FileSystem.FileSystem, layer) => overlayFileSystem(tree, blobs, { get: () => layer, set: () => {} }), deps.base))

  /** `options.retry` only where a failure refuses a done report or fails a shard (D14, SG3). */
  async function runOracle(oracle: Oracle, layers: Overlay[], changed: string[], options?: JobOptions) {
    const results = await deps.jobs.run(layers, oracleCommands(oracle, input.config, changed), options)
    return { passed: results.every((result) => result.status !== 'fail'), results }
  }

  /**
   * The oracles that do not give their base value on their start trees, one line each. An oracle that passes on its
   * start tree cannot show the work of a unit, and one that fails cannot show that nothing broke. Same command lines on
   * the same tree run one time.
   */
  async function baseProblems(starts: StartTree[]): Promise<string[]> {
    const lines = new Map<string, Promise<boolean>>()
    const passes = async ({ oracle, tree, layers, changed }: StartTree) => {
      for (const { name, command } of oracleCommands(oracle, input.config, changed)) {
        const key = `${tree}\n${command}`
        let result = lines.get(key)
        if (!result) lines.set(key, (result = deps.jobs.run(layers, [{ name, command }]).then((results) => results.every((entry) => entry.status !== 'fail'))))
        if (!(await result)) return false
      }
      return true
    }
    const actual = await Promise.all(starts.map(passes))
    return starts
      .filter(({ oracle }, index) => (actual[index] ? 'passes' : 'fails') !== oracle.base)
      .map(({ name, oracle }) => `${name}: the oracle ${oracle.base === 'fails' ? 'passes' : 'fails'} on its start tree, but base says ${oracle.base}`)
  }

  /**
   * The union of a manager (section 4.4): its own overlay or the passed shards of its program, and the changes of each
   * child that is not cancelled. Each such child must be done. A program needs a child for each file of a failed shard.
   */
  function unionFor(record: UnitRecord): { union: Overlay; problems: string[] } {
    const children = live(record)
    const problems: string[] = []
    if (record.unit.kind === 'plan' && record.frozen === null) problems.push('start your units first')
    for (const child of children) {
      const last = child.reports.at(-1)
      if (child.state === 'running' || !last) problems.push(`${child.unit.id} still runs. Wait for its report, or cancel it`)
      else if (last.status !== 'done') problems.push(`${child.unit.id} reported ${last.status}. Message it, replace it or cancel it`)
    }
    let own = overlayState(ledger, record.unit.id).get()
    if (record.unit.kind === 'program') {
      const run = programRun(ledger, record.unit.id)
      if (!run) problems.push('call run_program first')
      const failed = (run?.shards ?? []).filter((shard) => shard.status === 'failed').flatMap((shard) => shard.files)
      const missing = failed.filter((file) => !children.some((child) => inScope(file, child.unit.scope)))
      if (missing.length > 0) problems.push(`these files of failed shards are in the scope of no unit: ${missing.slice(0, 20).join(', ')}${missing.length > 20 ? `, and ${missing.length - 20} more` : ''}`)
      own = passedOutside(record.unit.id, children.flatMap((child) => child.unit.scope))
    }
    const { overlay, conflicts } = unionOverlays([own, ...children.map((child) => unionOf(ledger, child))])
    if (conflicts.length > 0) problems.push(`the changes of your units share paths: ${conflicts.join(', ')}`)
    return { union: overlay, problems }
  }

  // The view of the scheduler (section 13): each put of a unit record updates it, so that no step walks the tree.

  /**
   * The sums of a subtree. `unpriced` counts its units with a model without a price. `questions` counts, for each open
   * user question by its index in the queue, the askers in the subtree.
   */
  type Sums = { units: number; states: Map<string, number>; usd: number; unpriced: number; questions: Map<number, number> }

  /**
   * What the scheduler keeps in memory for one unit. `pending` counts the reports of its live children that its turns did
   * not get. `active` counts the units of its subtree that can still send a report, through units that did not end, and
   * `below` is the same count without the unit itself. `shown` is its state in the summary. `cost` and `unpriced` give
   * the spend of its own agent, and `sums` the summary of its subtree.
   */
  type UnitNode = {
    parent: string | null
    children: string[]
    state: UnitRecord['state']
    ended?: string
    manager: boolean
    inbox: number
    reports: number
    last?: UnitReport['status']
    delivered: Record<string, number>
    at: number
    pending: number
    below: number
    active: number
    shown: string
    cost: number
    unpriced: boolean
    sums: Sums
  }
  const nodes = new Map<string, UnitNode>()
  /** The units to visit in the next pass of the scheduler. */
  const marked = new Set<string>()
  /** The units whose last report changed, for syncQuestions. */
  const reported = new Set<string>()
  /** When each idle manager gets its next turn for the reports that wait. */
  const wakes = new Map<string, number>()
  /** The units that wait for the answer of a user question, with the indexes of their open questions in the queue. */
  let asked = new Map<string, Set<number>>()
  const prices = deps.prices ?? {}

  /** Changes the sums of the unit and of each manager above it. The depth of the tree limits the steps. */
  function upward(id: string, change: (sums: Sums) => void) {
    for (let node = nodes.get(id); node; node = node.parent === null ? undefined : nodes.get(node.parent)) change(node.sums)
  }
  const add = <K>(counts: Map<K, number>, key: K, change: number) => {
    const count = (counts.get(key) ?? 0) + change
    if (count === 0) counts.delete(key)
    else counts.set(key, count)
  }
  const countQuestion = (id: string, index: number, change: number) => upward(id, (sums) => add(sums.questions, index, change))

  /** Gives the unit the spend of its usage row, and the change to each subtree above it. A unit with no row costs 0. */
  function charge(id: string, row: UsageRow | undefined) {
    const node = nodes.get(id)
    if (!node) return
    const price = row && priceOf(prices, row.model)
    const cost = row && price ? costOf(row.tokens, price) : 0
    const unpriced = row !== undefined && price === undefined
    const usd = cost - node.cost
    const missing = Number(unpriced) - Number(node.unpriced)
    node.cost = cost
    node.unpriced = unpriced
    if (usd !== 0 || missing !== 0)
      upward(id, (sums) => {
        sums.usd += usd
        sums.unpriced += missing
      })
  }

  /** The summary of the subtree of a unit, from the view. Undefined for a unit that the view does not have. */
  function summaryOf(id: string): UnitSummary | undefined {
    const sums = nodes.get(id)?.sums
    if (!sums) return undefined
    return { units: sums.units, states: [...sums.states], usd: sums.unpriced > 0 ? undefined : sums.usd, questions: sums.questions.size }
  }

  const unreadOf = (parent: UnitNode, id: string, child: UnitNode | undefined) => (child && child.state !== 'ended' ? Math.max(0, child.reports - (parent.delivered[id] ?? 0)) : 0)

  /** Computes the state of one unit from its node, and gives a change of its active count to its manager. */
  function refresh(id: string) {
    const node = nodes.get(id)
    if (!node) return
    const self = node.state === 'running' || node.inbox > 0 || node.pending > 0 || asked.has(id)
    const active = node.state === 'ended' ? 0 : (self ? 1 : 0) + node.below
    const state = node.state === 'ended' ? (node.ended ?? 'ended') : node.state === 'running' ? 'running' : node.manager && node.below > 0 ? 'waiting' : (node.last ?? 'waiting')
    if (state !== node.shown) {
      const before = node.shown
      upward(id, (sums) => {
        if (before) add(sums.states, before, -1)
        add(sums.states, state, 1)
      })
      node.shown = state
    }
    if (node.state === 'idle' && node.pending > 0) wakes.set(id, node.at + context.wakeMs)
    else wakes.delete(id)
    const change = active - node.active
    node.active = active
    const parent = node.parent === null ? undefined : nodes.get(node.parent)
    if (change !== 0 && parent && node.parent !== null) {
      parent.below += change
      refresh(node.parent)
    }
  }

  /** Updates the view for a record that the ledger got. It marks the unit, and its manager when the unit adds a report. */
  function track(record: UnitRecord) {
    const id = record.unit.id
    const old = nodes.get(id)
    const node: UnitNode = {
      parent: record.parent,
      children: record.children,
      state: record.state,
      ...(record.ended ? { ended: record.ended } : {}),
      manager: isManager(record),
      inbox: record.inbox.length,
      reports: record.reports.length,
      ...(record.reports.length > 0 ? { last: record.reports.at(-1)!.status } : {}),
      delivered: record.delivered,
      at: record.turns.at(-1)?.at ?? 0,
      pending: 0,
      below: old?.below ?? 0,
      active: old?.active ?? 0,
      shown: old?.shown ?? '',
      cost: old?.cost ?? 0,
      unpriced: old?.unpriced ?? false,
      sums: old?.sums ?? { units: 0, states: new Map(), usd: 0, unpriced: 0, questions: new Map() },
    }
    for (const child of record.children) node.pending += unreadOf(node, child, nodes.get(child))
    nodes.set(id, node)
    if (!old) {
      upward(id, (sums) => (sums.units += 1))
      for (const index of asked.get(id) ?? []) countQuestion(id, index, 1)
    }
    marked.add(id)
    if (node.reports !== (old?.reports ?? 0)) reported.add(id)
    const parent = record.parent === null ? undefined : nodes.get(record.parent)
    if (parent && record.parent !== null && parent.children.includes(id)) {
      parent.pending += unreadOf(parent, id, node) - unreadOf(parent, id, old)
      if (node.reports > (old?.reports ?? 0)) marked.add(record.parent)
    }
    refresh(id)
    if (record.parent !== null) refresh(record.parent)
  }

  /** True when a child of the unit that did not end can send a report: it runs, has a turn to start, waits for the user, or has a child that can. */
  const waits = (id: string) => {
    const node = nodes.get(id)
    return node !== undefined && node.state !== 'ended' && node.below > 0
  }

  // Questions

  const userQuestions = () => ledger.get<UserQuestion[]>('user-questions') ?? []
  /** Each write of the user questions goes here, so that the view knows the units that wait for the user. */
  function putQuestions(queue: UserQuestion[]) {
    ledger.put('user-questions', queue)
    showQuestions(queue)
  }
  function showQuestions(queue: UserQuestion[]) {
    const before = asked
    asked = new Map()
    queue.forEach((entry, index) => {
      if (entry.answer === null) for (const { unit } of entry.askers) asked.set(unit, (asked.get(unit) ?? new Set()).add(index))
    })
    for (const id of new Set([...before.keys(), ...asked.keys()])) {
      const old = before.get(id)
      const now = asked.get(id)
      for (const index of old ?? []) if (!now?.has(index)) countQuestion(id, index, -1)
      for (const index of now ?? []) if (!old?.has(index)) countQuestion(id, index, 1)
      if (!old !== !now) refresh(id)
    }
  }

  /** Puts the user questions of the last reports in the queue, one time each, and gives each answer to each unit that asked. */
  function syncQuestions() {
    const queue = userQuestions().map((entry) => ({ ...entry, askers: [...entry.askers] }))
    let dirty = false
    const ids = [...reported]
    reported.clear()
    for (const record of ids.map(get)) {
      const index = record.reports.length - 1
      const last = record.reports[index]
      if (record.state === 'ended' || last?.status !== 'blocked') continue
      for (const question of last.questions.filter((entry) => entry.level === 'user')) {
        if (queue.some((entry) => entry.askers.some((asker) => asker.unit === record.unit.id && asker.report === index && asker.id === question.id))) continue
        const { id, ...text } = question
        const asker = { unit: record.unit.id, report: index, id, delivered: false }
        const same = queue.find((entry) => entry.question.rule === question.rule && entry.question.question.trim() === question.question.trim())
        if (same) same.askers.push(asker)
        else queue.push({ question: text, askers: [asker], batch: null, id: null, answer: null })
        dirty = true
      }
    }
    // A reset between the inbox and the queue gives a unit the answer two times, which does no harm.
    for (const entry of queue) {
      if (entry.answer === null) continue
      entry.askers = entry.askers.map((asker) => {
        if (asker.delivered) return asker
        const record = get(asker.unit)
        if (record.state !== 'ended') put({ ...record, inbox: [...record.inbox, `The user answered your question ${asker.id} ("${entry.question.question}"): ${entry.answer}`] })
        dirty = true
        return { ...asker, delivered: true }
      })
    }
    if (dirty) putQuestions(queue)
  }

  let asking: Promise<void> | null = null
  let paused: string | null = null
  let failure: { error: unknown } | undefined
  // After a poll without answers, the next poll waits until a turn ends, so that the scheduler does not spin.
  let turnsEnded = 0
  let polledAt = -1
  /** Posts the new user questions as one batch, then waits for the answers of each open batch, one batch at a time. */
  function askUser() {
    if (asking || (paused && turnsEnded === polledAt)) return
    const queue = userQuestions()
    const open = queue.filter((entry) => entry.answer === null)
    if (open.length === 0) return
    asking = (async () => {
      if (open.some((entry) => entry.batch === null)) {
        const batch = `swarm-${new Set(queue.map((entry) => entry.batch).filter(Boolean)).size + 1}`
        let count = 0
        putQuestions(queue.map((entry) => (entry.batch === null ? { ...entry, batch, id: `Q${++count}` } : entry)))
        const posted = userQuestions().filter((entry) => entry.batch === batch)
        await context.questions.post(batch, posted.map((entry) => ({ ...entry.question, id: entry.id! })))
      }
      for (const batch of [...new Set(userQuestions().filter((entry) => entry.answer === null).map((entry) => entry.batch!))]) {
        const answers = await context.questions.wait(batch)
        putQuestions(userQuestions().map((entry) => (entry.batch === batch ? { ...entry, answer: answers.find((answer) => answer.id === entry.id)?.answer ?? entry.question.recommendation } : entry)))
      }
      paused = null
    })()
      .catch((error) => {
        if (error instanceof PausedError) {
          paused = error.message
          polledAt = turnsEnded
        } else failure ??= { error }
      })
      .finally(() => {
        asking = null
        kick()
      })
  }

  // Turns

  /** The reports of the children that the turns of a manager did not get yet. */
  function pending(record: UnitRecord): { child: UnitRecord; report: UnitReport }[] {
    return live(record).flatMap((child) => child.reports.slice(record.delivered[child.unit.id] ?? 0).map((report) => ({ child, report })))
  }

  const roleOf = (record: UnitRecord): Role => (record.parent === null ? swarmRoles.root : swarmRoles[record.unit.kind])
  const isManager = (record: UnitRecord) => record.unit.kind !== 'build'

  function unitText(record: UnitRecord): string {
    const { unit } = record
    const parent = record.parent ? get(record.parent) : null
    const write = { plan: 'you can write before your first start (after it, only your frozen files, with interfaces)', program: 'your script can change', build: 'you can write' }[unit.kind]
    return [
      `# Unit ${unit.id}`,
      '',
      unit.task,
      '',
      `- Your scope, the only files that ${write}: ${unit.scope.join(', ')}`,
      `- Your oracle: ${unit.oracle.commands.join(', ')}${unit.oracle.files.length > 0 ? `, on ${unit.oracle.files.join(', ')}` : ''}`,
      `- Your manager: ${parent?.unit.id ?? 'none'}. You can read the files that it froze, and cannot change them: ${parent?.frozen?.join(', ') || 'none'}`,
      ...(parent?.unit.kind === 'program' ? [`- Your scope starts with the output of the script of ${parent.unit.id}. It did not pass the oracle of the program.`] : []),
      ...(parent ? ['', `## The task of ${parent.unit.id}`, '', parent.unit.task] : []),
    ].join('\n')
  }

  function firstPrompt(record: UnitRecord): string {
    const { unit } = record
    const models = `- The models for units: ${context.rails.allowedModels.join(', ')}`
    if (record.parent === null)
      return [
        'Plan and direct this swarm run. Nobody has planned or written code yet.',
        '',
        '- The ask: /review/ask.md',
        '- The repository: /repo, at the base commit. Before your first start, write here only the files that the units share.',
        '- The oracle commands: /review/oracle-commands.txt',
        models,
        '',
        'Call start with the root oracle, the files that you froze and your units, then call wait_reports. Later turns give you the reports of your units. When the work is done, call report with done and the title of the PR.',
      ].join('\n')
    const head = [`Do your ${unit.kind} unit ${unit.id} of this swarm run.`, '', '- Your unit: /review/unit.md', '- The ask: /review/ask.md']
    if (unit.kind === 'plan')
      return [
        ...head,
        '- The repository: /repo. Before your first start, write in your scope only the files that your units share.',
        '- The oracle commands: /review/oracle-commands.txt',
        models,
        '',
        'Call start with the files that you froze and your units, then call wait_reports. When your units are done, call report.',
      ].join('\n')
    if (unit.kind === 'program')
      return [
        ...head,
        `- The repository: /repo, with the frozen files and the output of your last run. You can write only in /repo/${programDir}/.`,
        '- The oracle commands: /review/oracle-commands.txt',
        models,
        '',
        `Write your script in /repo/${programDir}/. Use run_program to run it on your shards. Start build units for the failed shards, then call wait_reports. When the work is done, call report.`,
      ].join('\n')
    return [...head, '', 'Edit the files of your scope in /repo. Use run_oracle while you work. Then call report.'].join('\n')
  }

  function reportLines(child: UnitRecord, report: UnitReport): string[] {
    return [
      `- ${child.unit.id} (${child.unit.kind}, ${child.unit.model}, ${child.unit.scope.join(', ')}): ${report.status}. ${report.summary}`,
      ...report.questions.map(
        (question) =>
          `  - ${question.id} (${question.level}): ${question.question} Options: ${question.options.join(' | ')}. Recommendation: ${question.recommendation}.${question.level === 'user' ? ' The host asks the user.' : ''}`,
      ),
    ]
  }

  function nextPrompt(record: UnitRecord, reports: { child: UnitRecord; report: UnitReport }[]): string {
    const end = isManager(record) ? 'Direct your units, then call wait_reports, or call report.' : 'Then call report.'
    return [
      ...(record.inbox.length > 0 ? ['## Messages', '', ...record.inbox.map((text) => `- ${text}`), ''] : []),
      ...(reports.length > 0 ? ['## Reports of your units', '', ...reports.flatMap(({ child, report }) => reportLines(child, report)), ''] : []),
      end,
    ].join('\n')
  }

  /** The turn that the unit must run now: an unfinished turn, or a new one. Null when the unit waits. */
  function nextTurn(id: string, now: number): TurnRecord | null {
    const record = get(id)
    if (record.state === 'ended') return null
    const last = record.turns.at(-1)
    if (last && !last.done) return last
    if (!last) {
      const turn = { request: 'task', prompt: firstPrompt(record), at: now, done: false }
      put({ ...record, state: 'running', turns: [turn] })
      return turn
    }
    const due = (nodes.get(id)?.pending ?? 0) > 0 && now >= last.at + context.wakeMs
    if (record.inbox.length === 0 && !due) return null
    const reports = pending(record)
    const delivered = { ...record.delivered }
    for (const { child } of reports) delivered[child.unit.id] = child.reports.length
    const turn = { request: `turn-${record.turns.length + 1}`, prompt: nextPrompt(record, reports), at: now, done: false }
    put({ ...record, state: 'running', inbox: [], delivered, turns: [...record.turns, turn] })
    return turn
  }

  /** Records the end of a turn. The root takes the recommendation of each of its run questions at once (D11). */
  function finishTurn(id: string, request: string, end: TurnEnd) {
    const record = get(id)
    if (record.turns.find((turn) => turn.request === request)?.done !== false) return
    const turns = record.turns.map((turn) => (turn.request === request ? { ...turn, done: true } : turn))
    if (record.state === 'ended' || !('report' in end)) {
      put({ ...record, turns, state: record.state === 'ended' ? 'ended' : 'idle' })
      return
    }
    const { report } = end
    const answers =
      record.parent === null && report.status === 'blocked'
        ? report.questions.filter((question) => question.level === 'run').map((question) => `The host took the recommendation of ${question.id} ("${question.question}"): ${question.recommendation}`)
        : []
    const blocked = record.parent === null ? { blocked: report.status === 'blocked' && report.questions.length > 0 ? (record.blocked ?? 0) + 1 : 0 } : {}
    put({ ...record, turns, state: 'idle', reports: [...record.reports, report], inbox: [...record.inbox, ...answers], ...blocked })
    if (record.parent !== null) settle()
  }

  /** A change of the run ends a row of blocked reports of the root (section 4.6). */
  function settle() {
    const root = unitRecord(ledger, rootId)
    if (root && (root.blocked ?? 0) > 0) put({ ...root, blocked: 0 })
  }

  /** Stops a unit and its subtree. A turn that runs stops at its next step, and its tools refuse each call. */
  function endSubtree(id: string, reason: 'cancelled' | 'replaced') {
    const record = get(id)
    for (const child of record.children) if (get(child).state !== 'ended') endSubtree(child, 'cancelled')
    put({ ...record, state: 'ended', ended: reason })
    aborts.get(id)?.abort()
  }


  // Tools

  /** The unit of a tool call. Only the agent of the unit directs or reports, never its subagents (SD14). */
  function caller(id: string, call: Contracts.ToolCallContext, direction = true): UnitRecord {
    if (direction && call.subagent) throw new Error('only the agent of the unit calls this tool, not its subagents (SD14)')
    const record = get(id)
    if (record.state === 'ended') throw new Error(`the manager of ${id} ${record.ended === 'replaced' ? 'replaced' : 'cancelled'} it. Stop your work`)
    return record
  }
  function childOf(record: UnitRecord, child: unknown): UnitRecord {
    if (typeof child !== 'string' || !record.children.includes(child)) throw new Error(`${String(child)} is not one of your units: ${record.children.join(', ') || 'none'}`)
    const found = get(child)
    if (found.state === 'ended') throw new Error(`${child} is ${found.ended}`)
    return found
  }
  /** Ends the current turn of the unit, one time. The key is the key of runTurn, so a resumed turn returns it. */
  function endTurn(record: UnitRecord, end: TurnEnd) {
    const turn = record.turns.at(-1)
    if (!turn || turn.done || ledger.get(endKey(record.unit.id, turn.request)) !== undefined) throw new Error('this turn already ended')
    ledger.put(endKey(record.unit.id, turn.request), end)
    return { accepted: true }
  }

  async function start(record: UnitRecord, args: { units?: unknown; frozen?: unknown; oracle?: unknown }) {
    const { unit } = record
    const problems: string[] = []
    const overlay = overlayState(ledger, unit.id).get()
    const first = unit.kind === 'plan' && record.frozen === null
    const given = Array.isArray(args.frozen) ? args.frozen.filter((path): path is string => typeof path === 'string').map(repoPath) : null
    let frozen = record.frozen ?? []
    if (first) {
      if (!given) problems.push('frozen is required at your first start: each file that you wrote, or an empty list')
      for (const path of given ?? []) if (!written(overlay).includes(path)) problems.push(`frozen: ${path} is not a file that you wrote`)
      for (const path of Object.keys(overlay)) if (!given?.includes(path)) problems.push(`you changed ${path}, which is not in frozen. A plan writes only the files that its units share`)
      frozen = given ?? []
    } else if (given && given.length > 0 && (unit.kind !== 'plan' || given.some((path) => !frozen.includes(path)))) {
      problems.push(unit.kind === 'plan' ? `you froze your files at your first start: ${frozen.join(', ') || 'none'}` : 'only a plan unit freezes files')
    }
    const rootOracle = record.parent === null && first ? (args.oracle as Oracle) : undefined
    if (rootOracle) problems.push(...oracleProblems(rootOracle, input.config, []).map((problem) => `root ${problem}`))
    else if (record.parent === null && first) problems.push('oracle is required at the first start of the root')
    else if (args.oracle !== undefined) problems.push('only the root gives an oracle, at its first start')
    const run = programRun(ledger, unit.id)
    if (unit.kind === 'program' && !run) problems.push('call run_program before you start units')
    let units: Unit[] = []
    try {
      units = checkUnits({ id: unit.id, scope: unit.scope, depth: record.depth, frozen, siblings: live(record).map((child) => child.unit.scope), count: record.children.length }, args.units, context.rails)
    } catch (error) {
      problems.push(...(error as Error).message.split('\n'))
    }
    // A program manages only the build units of its failed shards (section 4.2).
    if (unit.kind === 'program')
      units.forEach((child, index) => {
        if (child.kind !== 'build') problems.push(`unit ${index + 1}: a program unit starts only build units`)
      })
    if (problems.length > 0) throw new Error(problems.join('\n'))
    context.priced(units.map((child) => child.model))
    // Each child starts on the layers of the manager, with the output of the script as its first overlay under a program.
    const siblings = doneChildren(record)
    const below = [...layersOf(record), ...(unit.kind === 'program' ? [] : [overlay])]
    const layersFor = (child: Unit) => [...below, ...(unit.kind === 'program' ? [passedOutside(unit.id, child.scope)] : []), siblings]
    const startOf = (child: Unit) => (unit.kind === 'program' ? outputIn(unit.id, child.scope) : {})
    for (const file of new Set([...(rootOracle?.files ?? []), ...units.flatMap((child) => child.oracle.files)]))
      if (!(await layered(below).stat(`/${file}`))) problems.push(`the oracle file ${file} is not in the base tree or in the frozen files`)
    if (problems.length > 0) throw new Error(problems.join('\n'))
    const wrong = await baseProblems([
      ...(rootOracle ? [{ name: 'the root oracle', oracle: rootOracle, tree: unit.id, layers: below, changed: [] }] : []),
      ...units.map((child, index) => {
        const begin = startOf(child)
        return { name: `unit ${index + 1}`, oracle: child.oracle, tree: unit.kind === 'program' ? child.id : unit.id, layers: [...layersFor(child), begin], changed: written(begin) }
      }),
    ])
    if (wrong.length > 0) throw new Error(wrong.join('\n'))
    // The children first: until the manager lists them, they are not in the tree.
    for (const child of units) {
      const begin = startOf(child)
      if (Object.keys(begin).length > 0) overlayState(ledger, child.id).set(begin)
      put(newRecord(child, unit.id, record.depth + 1, siblings))
    }
    update(unit.id, (current) => ({
      ...current,
      unit: rootOracle ? { ...current.unit, oracle: rootOracle } : current.unit,
      frozen: unit.kind === 'plan' ? frozen : current.frozen,
      children: [...current.children, ...units.map((child) => child.id)],
      starts: current.starts + 1,
    }))
    kick()
    return { started: units.map((child) => ({ id: child.id, kind: child.kind, scope: child.scope })) }
  }

  function replace(record: UnitRecord, args: { unit?: unknown; model?: unknown; task?: unknown; keep?: unknown }) {
    const old = childOf(record, args.unit)
    const model = typeof args.model === 'string' && args.model ? args.model : old.unit.model
    const task = typeof args.task === 'string' && args.task.trim() ? args.task : old.unit.task
    if (!context.rails.allowedModels.includes(model)) throw new Error(`the model ${model} is not in the allowed list (${context.rails.allowedModels.join(', ')})`)
    if (args.keep === true && old.unit.kind !== 'build') throw new Error('only a build unit keeps the changes of the unit that it replaces')
    if (record.children.length >= unitLimits.children) throw new Error(`a unit has at most ${unitLimits.children} children`)
    context.priced([model])
    const unit: Unit = { ...old.unit, id: `${record.unit.id}.${record.children.length + 1}`, task, model }
    const begin = args.keep === true ? overlayState(ledger, old.unit.id).get() : record.unit.kind === 'program' ? outputIn(record.unit.id, unit.scope) : {}
    endSubtree(old.unit.id, 'replaced')
    if (Object.keys(begin).length > 0) overlayState(ledger, unit.id).set(begin)
    put(newRecord(unit, record.unit.id, old.depth, doneChildren(record)))
    update(record.unit.id, (current) => ({ ...current, children: [...current.children, unit.id] }))
    kick()
    return { replaced: old.unit.id, started: unit.id }
  }

  function answer(record: UnitRecord, args: { unit?: unknown; answers?: unknown }) {
    const child = childOf(record, args.unit)
    const last = child.reports.at(-1)
    const asked = last?.status === 'blocked' ? last.questions.filter((question) => question.level === 'run') : []
    const answers = (Array.isArray(args.answers) ? args.answers : []) as { id?: unknown; answer?: unknown }[]
    if (answers.length === 0) throw new Error('give at least one answer')
    const lines = answers.map((entry) => {
      const question = asked.find((each) => each.id === entry.id)
      if (!question) throw new Error(`${String(entry.id)} is not a run question of the last report of ${child.unit.id}: ${asked.map((each) => each.id).join(', ') || 'none'}`)
      if (typeof entry.answer !== 'string' || !entry.answer.trim()) throw new Error(`the answer of ${question.id} is empty`)
      return `Your manager answered ${question.id} ("${question.question}"): ${entry.answer}`
    })
    update(child.unit.id, (current) => ({ ...current, inbox: [...current.inbox, ...lines] }))
    kick()
    return { answered: answers.length }
  }

  /**
   * Makes the draft of a plan the next version of its frozen files (section 4.6). Each child that reported done runs its
   * oracle again on the new version, as at its done report. A failure adds a failed report of the child.
   */
  async function interfaces(record: UnitRecord, args: { reason?: unknown }) {
    const { unit, frozen } = record
    if (frozen === null) throw new Error('call start first. interfaces gives a new version of the files that you froze at your first start')
    if (typeof args.reason !== 'string' || !args.reason.trim()) throw new Error('reason is empty')
    const own = overlayState(ledger, unit.id)
    const current = own.get()
    const changes = Object.entries(draftState(ledger, unit.id).get()).filter(([path, entry]) => !sameEntry(current[path], entry))
    if (changes.length === 0) throw new Error(`your draft changes none of the files that you froze: ${frozen.join(', ') || 'none'}. Write their new content in /repo first`)
    // A removed file that only the plan wrote leaves the overlay.
    const below = layered(layersOf(record))
    const next = { ...current }
    for (const [path, entry] of changes)
      if (entry === null && !(await below.stat(`/${path}`))) delete next[path]
      else next[path] = entry
    own.set(next)
    draftState(ledger, unit.id).set({})
    const version = (record.version ?? 1) + 1
    update(unit.id, (each) => ({ ...each, version }))
    const files = changes.map(([path]) => path).sort()
    const reason = args.reason.trim().split('\n')[0]!
    const done = live(get(unit.id)).filter((child) => child.state === 'idle' && child.reports.at(-1)?.status === 'done')
    const runs = await Promise.all(
      done.map(async (child) => {
        const changed = unionOf(ledger, child)
        return { child, ...(await runOracle(child.unit.oracle, [...layersOf(child), changed], written(changed), { retry: true })) }
      }),
    )
    for (const { child, passed, results } of runs) {
      const now = get(child.unit.id)
      if (passed || now.state !== 'idle' || now.reports.length !== child.reports.length) continue
      const summary = `the oracle fails on version ${version} of the files that ${unit.id} froze (${reason}).\n${failures(results)}`
      put({ ...now, reports: [...now.reports, { status: 'failed', summary, questions: [] }] })
      settle()
    }
    kick()
    const ids = (pass: boolean) => runs.filter((each) => each.passed === pass).map((each) => each.child.unit.id)
    return { version, files, passed: ids(true), failed: ids(false) }
  }

  /**
   * The gates of a done report: the union of a manager, the static rules of the profiles on the changes that the unit
   * made itself, and the oracle of the unit. The children passed the static rules at their own done reports.
   */
  async function checkDone(record: UnitRecord) {
    const below = layersOf(record)
    const own = overlayState(ledger, record.unit.id).get()
    const { union, problems } = isManager(record) ? unionFor(record) : { union: own, problems: [] }
    if (problems.length > 0) throw new Error(['your union is not ready:', ...problems].join('\n'))
    // A program made the passed shards outside its units with its script.
    const made = record.unit.kind === 'program' ? passedOutside(record.unit.id, live(record).flatMap((child) => child.unit.scope)) : own
    const findings = staticFindings(await overlayDiff(layered(below), made, blobs), written(made), context.profiles)
    if (findings.length > 0)
      throw new Error(['the static rules of the repository refuse these lines:', ...findings.map((finding) => `${finding.location}: ${finding.title}. ${finding.recommendation}. Line: ${finding.evidence}`)].join('\n'))
    const { passed, results } = await runOracle(record.unit.oracle, [...below, union], written(isManager(record) ? union : own), { retry: true })
    if (!passed) throw new Error(['the oracle fails. Fix the cause, and report again. When you cannot fix it, report failed or blocked.', failures(results)].join('\n'))
    if (isManager(record)) ledger.put(`union:${record.unit.id}`, union)
  }

  async function report(record: UnitRecord, args: { status?: unknown; summary?: unknown; questions?: unknown; title?: unknown }) {
    const status = args.status
    if (status !== 'done' && status !== 'failed' && status !== 'blocked') throw new Error('status must be done, failed or blocked')
    if (typeof args.summary !== 'string' || !args.summary.trim()) throw new Error('summary is empty')
    const questions = args.questions === undefined ? [] : checkQuestions({ questions: args.questions })
    if (questions.length > 0 && status !== 'blocked') throw new Error('only a blocked report has questions')
    const title = typeof args.title === 'string' ? args.title.trim() : ''
    if (record.parent === null && status === 'done' && !title) throw new Error('the root gives the title of the PR with done')
    if (status === 'done')
      try {
        await checkDone(record)
      } catch (error) {
        update(record.unit.id, (current) => ({ ...current, refused: current.refused + 1 }))
        throw error
      }
    return endTurn(record, { report: { status, summary: args.summary.trim(), questions, ...(title ? { title } : {}) } })
  }


  /** Runs the script on each shard, then the oracle of the program on the output (section 4.2). */
  async function runScript(record: UnitRecord, request: { command: string; mode: OracleMode; shards: string[][] }): Promise<Omit<ProgramRun, 'number'>> {
    const { command, mode } = request
    const { oracle } = record.unit
    const below = layersOf(record)
    const script = overlayState(ledger, `${record.unit.id}/script`).get()
    const scripted = await Promise.all(
      request.shards.map(async (files): Promise<ShardRun> => {
        const { result, overlay } = await deps.jobs.transform([...below, script], { name: 'script', command: command.replaceAll('{files}', files.map(quote).join(' ')) }, files, { retry: true })
        const failed = result.status === 'fail'
        return { files, status: failed ? 'failed' : 'passed', output: overlay, failure: failed ? `the script failed\n${failures([result])}` : '' }
      }),
    )
    // The files of {files}: each file of the shard that the script did not remove.
    const present = (shard: ShardRun) => shard.files.filter((file) => shard.output[file] !== null)
    if (mode === 'shard') {
      const shards = await Promise.all(
        scripted.map(async (shard): Promise<ShardRun> => {
          if (shard.status === 'failed') return shard
          const { passed, results } = await runOracle(oracle, [...below, shard.output], present(shard), { retry: true })
          return passed ? shard : { ...shard, status: 'failed', failure: `the oracle failed\n${failures(results)}` }
        }),
      )
      return { command, mode, shards, failure: '' }
    }
    // Mode unit: one oracle run on the output of all shards. A failed command fails the shards whose files its output names.
    const ran = scripted.filter((shard) => shard.status === 'passed')
    if (ran.length === 0) return { command, mode, shards: scripted, failure: '' }
    const files = ran.flatMap((shard) => shard.files)
    const { results } = await runOracle(oracle, [...below, unionOverlays(ran.map((shard) => shard.output)).overlay], ran.flatMap(present), { retry: true })
    const failed = results.filter((result) => result.status === 'fail')
    const named = failed.map((result) => new Set(namedFiles(result.output, files)))
    const shards = scripted.map((shard): ShardRun => {
      if (shard.status === 'failed') return shard
      const lines = failed.flatMap((result, index) =>
        shard.files.some((file) => named[index]!.has(file)) ? [`--- ${result.name} ---`, ...result.output.split('\n').filter((line) => namedFiles(line, shard.files).length > 0).slice(0, 20)] : [],
      )
      return lines.length > 0 ? { ...shard, status: 'failed', failure: `the oracle failed\n${lines.join('\n')}` } : shard
    })
    return { command, mode, shards, failure: failures(failed.filter((_, index) => named[index]!.size === 0)) }
  }

  async function runProgram(record: UnitRecord, args: { command?: unknown; shards?: unknown; mode?: unknown }) {
    const problems: string[] = []
    if (live(record).length > 0) problems.push(`cancel your units first: ${live(record).map((child) => child.unit.id).join(', ')}`)
    if (typeof args.command !== 'string' || !args.command.includes('{files}')) problems.push('command must be a command line with {files}, which gets the files of each shard')
    if (args.mode !== 'shard' && args.mode !== 'unit') problems.push('mode must be shard or unit')
    const given = Array.isArray(args.shards) ? args.shards.map((shard) => (Array.isArray(shard) ? shard.map((file) => (typeof file === 'string' ? repoPath(file) : file)) : shard)) : args.shards
    let shards: string[][] = []
    try {
      shards = checkShards(record.unit, given, context.rails)
    } catch (error) {
      problems.push(...(error as Error).message.split('\n'))
    }
    const tree = layered(layersOf(record))
    for (const file of shards.flat()) if ((await tree.stat(`/${file}`))?.kind === 'directory') problems.push(`${file} is a directory, and a shard lists files`)
    if (problems.length > 0) throw new Error(problems.slice(0, 20).join('\n'))
    const run: ProgramRun = { number: (programRun(ledger, record.unit.id)?.number ?? 0) + 1, ...(await runScript(record, { command: args.command as string, mode: args.mode as OracleMode, shards })) }
    ledger.put(`program-run:${record.unit.id}`, run)
    return programReport(run)
  }

  /** The log line of a tool call that changes the tree or tells a result, so that a person can follow the run. */
  function callLine(name: string, input: Record<string, unknown>, result: unknown): string | null {
    const output = result as Record<string, unknown>
    if (name === 'start') return `started ${(output.started as Pick<Unit, 'id' | 'kind'>[]).map((unit) => `${unit.id} (${unit.kind})`).join(', ')}`
    if (name === 'report') return `reported ${String(input.status)}`
    if (name === 'run_program') return `script run ${String(output.run)}: ${String(output.passed)} of ${String(output.shards)} shards passed`
    if (name === 'run_oracle') return `run_oracle ${(result as { status: string }[]).some((each) => each.status === 'fail') ? 'fails' : 'passes'}`
    if (name === 'replace') return `replaced ${String(output.replaced)} with ${String(output.started)}`
    if (name === 'cancel') return `cancelled ${String(output.cancelled)}`
    if (name === 'message') return `sent a message to ${String(output.sent)}`
    if (name === 'answer') return `answered ${String(input.unit)}`
    if (name === 'interfaces') return `interfaces version ${String(output.version)}: ${(output.files as string[]).join(', ')}`
    return null
  }

  /** The tools of the root that change the run, so that they end a row of blocked reports (section 4.6). */
  const changeTools = new Set(['start', 'message', 'replace', 'cancel', 'answer', 'interfaces'])

  function toolsOf(id: string): HostTools {
    const record = get(id)
    // The tools of one turn run one at a time, so that two calls in one cell never see the same siblings.
    const serial = limiter(1)
    const tool = (definition: Contracts.HostTool, call: (record: UnitRecord, input: never) => unknown, direction = true): HostTools => ({
      [definition.name]: {
        definition,
        call: (input, info) =>
          serial(async () => {
            try {
              const result = await call(caller(id, info, direction), input as never)
              if (id === rootId && changeTools.has(definition.name)) settle()
              const line = callLine(definition.name, input as Record<string, unknown>, result)
              if (line) context.host.log(`${id}: ${line}`)
              return result
            } catch (error) {
              context.host.log(`${id}: the host refused ${definition.name}: ${firstLine(error)}`)
              throw error
            }
          }),
      },
    })
    if (record.unit.kind === 'build')
      return {
        ...tool(
          runOracleTool,
          async (current) => {
            const own = overlayState(ledger, id).get()
            return checkTails((await runOracle(current.unit.oracle, [...layersOf(current), own], written(own))).results)
          },
          false,
        ),
        ...tool(reportTool, report),
      }
    return {
      ...(record.unit.kind === 'program' ? tool(runProgramTool, runProgram, false) : {}),
      ...tool(startTool, start),
      ...(record.unit.kind === 'plan' ? tool(interfacesTool, interfaces) : {}),
      ...tool(messageTool, (current, args: { unit?: unknown; text?: unknown }) => {
        const child = childOf(current, args.unit)
        if (typeof args.text !== 'string' || !args.text.trim()) throw new Error('text is empty')
        update(child.unit.id, (each) => ({ ...each, inbox: [...each.inbox, `Message from your manager ${id}: ${args.text}`] }))
        kick()
        return { sent: child.unit.id }
      }),
      ...tool(replaceTool, replace),
      ...tool(cancelTool, (current, args: { unit?: unknown }) => {
        const child = childOf(current, args.unit)
        endSubtree(child.unit.id, 'cancelled')
        kick()
        return { cancelled: child.unit.id }
      }),
      ...tool(answerTool, answer),
      ...tool(waitTool, (current) => {
        // A report that this turn did not get, for example a failed report after interfaces, comes in the next turn.
        if (!waits(current.unit.id) && (nodes.get(current.unit.id)?.pending ?? 0) === 0)
          throw new Error('none of your units runs or waits for an answer, so no report will come. Start, message or replace a unit, or call report')
        return endTurn(current, { wait: true })
      }),
      ...tool(reportTool, report),
    }
  }

  // Workspaces

  /** A new workspace for each turn, on the overlay of the unit in the ledger, so the unit keeps its changes. Its writes stop when the unit ends. */
  function workspaceOf(record: UnitRecord): Promise<Contracts.WorkspaceHost> {
    const { unit } = record
    const writable = (allow: (path: string) => boolean) => (path: string) => get(unit.id).state !== 'ended' && !isStrictPath(path) && allow(path)
    const below = layered(layersOf(record))
    let repo: FileSystem.FileSystem
    if (unit.kind === 'program') {
      // The agent reads the output of its last run on the layers, and writes only its script.
      let cache: { number: number; overlay: Overlay } = { number: 0, overlay: {} }
      const output = () => {
        const run = programRun(ledger, unit.id)
        if (run && run.number !== cache.number) cache = { number: run.number, overlay: unionOverlays(run.shards.map((shard) => shard.output)).overlay }
        return cache.overlay
      }
      const view = overlayFileSystem(below, blobs, { get: output, set: () => {} })
      repo = allowFiles(guard(overlayFileSystem(view, blobs, overlayState(ledger, `${unit.id}/script`)), (path) => isProtected(input.config, path)), writable((path) => path.startsWith(`${programDir}/`)))
    } else if (unit.kind === 'plan') {
      // After its first start, a plan writes only its frozen files, in its draft on its overlay (section 4.6).
      const frozen = () => get(unit.id).frozen
      const own = overlayState(ledger, unit.id)
      const draft = draftState(ledger, unit.id)
      const state: OverlayState = {
        get: () => (frozen() === null ? own.get() : { ...own.get(), ...draft.get() }),
        set: (overlay) => {
          if (frozen() === null) return own.set(overlay)
          const base = own.get()
          const removed = Object.keys(base).filter((path) => !(path in overlay))
          draft.set({ ...Object.fromEntries(Object.entries(overlay).filter(([path, entry]) => !sameEntry(base[path], entry))), ...Object.fromEntries(removed.map((path) => [path, null])) })
        },
      }
      const allow = (path: string) => {
        const files = frozen()
        return files === null ? unit.scope.includes('') || inScope(path, unit.scope) : files.includes(path)
      }
      repo = allowFiles(guard(overlayFileSystem(below, blobs, state), (path) => isProtected(input.config, path)), writable(allow))
    } else {
      repo = allowFiles(guard(overlayFileSystem(below, blobs, overlayState(ledger, unit.id)), (path) => isProtected(input.config, path)), writable((path) => inScope(path, unit.scope)))
    }
    const review: Record<string, string> =
      record.parent === null ? { '/ask.md': input.ask, '/oracle-commands.txt': oracleCommandList(input.config) } : { '/ask.md': input.ask, '/unit.md': unitText(record), ...(isManager(record) ? { '/oracle-commands.txt': oracleCommandList(input.config) } : {}) }
    return createWorkspace({ repo, review, guides: deps.guides.mounts })
  }

  async function specOf(record: UnitRecord): Promise<AgentSpec> {
    const role = roleOf(record)
    const model: ModelChoice = record.parent === null ? input.models.root : { provider: providerOf(record.unit.model), model: record.unit.model, thinking: 'high' }
    return {
      id: record.unit.id,
      ...model,
      instructions: instructions(role, { read: deps.guides.read, stackGuides: context.stackGuides }),
      tools: toolsOf(record.unit.id),
      workspace: await workspaceOf(record),
      subagents: role.subagents,
      turnMs: role.turnMs,
    }
  }

  // The scheduler

  let stopping = false
  /**
   * Runs one turn. The turn builds its spec and its workspace only when it gets its slot, and releases them when it ends,
   * so a queued turn holds no workspace. A turn that ends with an error is a failed report, except for the root, a budget
   * stop and a pause.
   */
  async function runOne(id: string, turn: TurnRecord) {
    try {
      const end = await context.slots<TurnEnd>(async () => {
        const record = get(id)
        // A unit that ended while its turn waited for a slot does not run.
        if (record.state === 'ended') return { wait: true }
        const controller = new AbortController()
        aborts.set(id, controller)
        try {
          // The nudge of runTurn names the tool that ends the turn.
          const tool = isManager(record) && waits(id) ? 'wait_reports' : 'report'
          const spec = await specOf(record)
          return await (deps.turn ?? runTurn)<TurnEnd>(context.host, spec, turn.prompt, tool, { request: turn.request, key: endKey(id, turn.request), signal: controller.signal })
        } finally {
          aborts.delete(id)
        }
      })
      finishTurn(id, turn.request, end)
    } catch (error) {
      if (error instanceof BudgetStop || error instanceof PausedError || stopping) throw error
      if (get(id).state === 'ended') return finishTurn(id, turn.request, { wait: true })
      if (id === rootId) throw error
      context.host.log(`${id}: the turn ended with an error: ${firstLine(error)}`)
      finishTurn(id, turn.request, { report: { status: 'failed', summary: `the turn ended with an error: ${firstLine(error)}`, questions: [] } })
    } finally {
      turnsEnded += 1
      // Only the unit whose turn ended reads its usage, before the next pass of the scheduler.
      charge(id, agentUsage(ledger, id))
    }
  }

  /**
   * The root ends with done, failed, or blocked without a question. Blocked with questions waits for the answers, but
   * the run fails when the root reports it blockedLimit times in a row with no change between them (section 4.6).
   */
  const rootEnd = (): UnitReport | null => {
    const root = get(rootId)
    const last = root.reports.at(-1)
    if (root.state !== 'idle' || !last) return null
    if ((root.blocked ?? 0) >= blockedLimit)
      return { status: 'failed', summary: `the root reported blocked ${blockedLimit} times in a row, and nothing changed between these reports. The last reason: ${last.summary}`, questions: [] }
    if (root.inbox.length > 0) return null
    return last.status === 'blocked' && last.questions.length > 0 ? null : last
  }

  /** The summary of the root: the units by state, an idle unit by its last report, the spend and the open user questions (section 6). */
  const summaryLine = () => {
    const summary = summaryOf(rootId)
    return summary ? `summary: ${summaryText(summary)}` : ''
  }

  /**
   * Runs the tree until the root ends. A resumed run starts again from the records in the ledger, and marks each unit
   * one time. A pass visits only the marked units and the managers whose wake-up time came.
   */
  async function run(): Promise<UnitReport> {
    showQuestions(userQuestions())
    if (!unitRecord(ledger, rootId)) {
      const unit: Unit = { id: rootId, kind: 'plan', task: input.ask, scope: [''], oracle: { commands: [], files: [], base: 'fails' }, model: input.models.root.model }
      put(newRecord(unit, null, 0, {}))
    } else {
      const usage = new Map(usageOf(ledger).agents.map((row) => [row.step, row]))
      for (const record of treeOf(ledger)) {
        track(record)
        charge(record.unit.id, usage.get(record.unit.id))
      }
    }
    const running = new Map<string, Promise<void>>()
    let summary = { line: '', at: -Infinity }
    for (;;) {
      const next = changed
      if (failure || rootEnd()) break
      syncQuestions()
      const now = clock.now()
      const visits = [...marked, ...[...wakes].filter(([, at]) => at <= now).map(([id]) => id)]
      marked.clear()
      for (const id of new Set(visits)) {
        if (running.has(id)) continue
        const turn = nextTurn(id, now)
        if (turn)
          running.set(
            id,
            runOne(id, turn)
              .catch((error) => {
                failure ??= { error }
              })
              .finally(() => {
                running.delete(id)
                marked.add(id)
                kick()
              }),
          )
      }
      let wake = Infinity
      for (const [id, at] of wakes) if (!running.has(id)) wake = Math.min(wake, at)
      const line = summaryLine()
      if (line !== summary.line && clock.now() >= summary.at + summaryMs) {
        context.host.log(line)
        summary = { line, at: clock.now() }
      }
      askUser()
      if (running.size === 0 && !asking && wake === Infinity) {
        if (paused) failure = { error: new PausedError(paused) }
        else failure = { error: new Error('the run is stuck: no unit runs, no report waits, and no question is open') }
        break
      }
      const stop = wake === Infinity ? () => {} : clock.every(Math.max(wake - now, 1), kick)
      await next
      stop()
    }
    stopping = failure !== undefined
    const end = rootEnd()
    // A failed root stops the units that still run. They cannot change the result.
    if (end && end.status !== 'done') for (const child of live(get(rootId))) endSubtree(child.unit.id, 'cancelled')
    await Promise.allSettled(running.values())
    if (failure) throw failure.error
    return end!
  }

  return { run, summaryOf }
}

/** The report of a run to the program agent: the counts, and the failed shards with the end of their output. */
function programReport(run: ProgramRun) {
  const failed = run.shards.flatMap((shard, index) => (shard.status === 'failed' ? [{ shard: index + 1, files: shard.files, failure: shard.failure }] : []))
  const shown = 50
  return {
    run: run.number,
    shards: run.shards.length,
    passed: run.shards.length - failed.length,
    failed: failed.length,
    ...(run.failure ? { failure: `The oracle fails, and its output names no file of a shard, so no shard shows the failure. Change the script and run again, or start build units for the files that fail. Your union must pass your oracle.\n${run.failure}` } : {}),
    failed_shards: failed.slice(0, shown).map(({ shard, files, failure }) => ({ shard, files: files.slice(0, 20), failure: failure.slice(-2_000) })),
    ...(failed.length > shown ? { more_failed_shards: failed.slice(shown, shown + 1_000).map(({ shard }) => shard) } : {}),
  }
}

