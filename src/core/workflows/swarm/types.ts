/**
 * The shared contract of the swarm engine as unit objects (S2.5 of docs/specs/swarm-workflow.md, principles 1, 6 and 7
 * of section 2, and section 6). Each unit is one object with its own ledger (unit-objects.ts). Objects change each other
 * only by the messages of this file. A manager decides only from the table of its children in its own ledger.
 *
 * The modules of the engine get their peers as parts (SwarmParts), so that each module builds and tests alone:
 * - prompts.ts: `prompts: Prompts`
 * - checks.ts: `checks: Checks`
 * - program.ts: `programPart(parts: { checks: Checks }): Program`
 * - manager.ts: `managerPart(parts: { checks: Checks }): Manager`
 * - unit.ts: `unitFactory(parts: SwarmParts): UnitFactory<SwarmServices>`, the logic of each unit object
 * - run.ts: `runFactory(parts: { prompts: Pick<Prompts, 'summaryText'> }): UnitFactory<SwarmServices>`, the logic of runObject
 */
import type { Contracts } from 'nanocode-ts'
import type { FileSystem } from 'nanocode-ts/bash'
import type { AgentHost } from '../../agent.ts'
import type { CheckResult, RepoConfig } from '../../checks.ts'
import type { Ledger } from '../../ledger.ts'
import type { Envelope, Json } from '../../message-types.ts'
import type { JobOptions, Overlay, OverlayEntry } from '../../overlay.ts'
import type { Profile } from '../../profiles.ts'
import type { asker, Question } from '../../questions.ts'
import { runObject, type UnitFactory, type UnitHost } from '../../unit-host.ts'
import { objectLedger } from '../../unit-objects.ts'
import type { Oracle, OracleBaseline, OracleMode, Unit, UnitContext, UnitKind } from '../../units.ts'
import type { SwarmInput } from '../swarm.ts'
import { scheduleProgram } from './schedule.ts'
import type { ServiceDeps } from './services.ts'

export { runObject }

export const rootId = 'r'

/** A unit sends the summary of its subtree to its manager, and the log gets the summary of the root, at most one time in each summaryMs (section 6). */
export const summaryMs = 10_000

/** The root ends the run when it reports blocked with questions this many times in a row, with no change between them (section 4.6). */
export const blockedLimit = 3

/** The directory of the script of a program unit. The jobs of the script get it, and delivery does not. */
export const programDir = '.program'

// The services of the run

/**
 * The services of each object of one swarm run, as `services` of its UnitHost. swarmServices (services.ts) builds them:
 * one time for all objects on Node, and in each object on Cloudflare.
 * - host: the agent host of the turns. Its ledger is the ledger of the run on Node, and the ledger of the object on
 *   Cloudflare: sessions, usage, and the end of each turn under endKey. Its beforeTurn is the budget gate.
 * - deps: the platform, with the counted job pool in `jobs`.
 * - profiles: the profiles of the base tree, whose static rules each done report passes.
 * - priced: refuses a model without a price in a run with a budget.
 * - questions: asks the user. Only runObject uses it.
 * - wakeMs: a manager gets a turn for the reports of its children at most one time in each wakeMs (section 4.3).
 */
export type SwarmServices = {
  input: SwarmInput
  deps: ServiceDeps
  host: AgentHost
  profiles: Profile[]
  stackGuides: string[]
  rails: UnitContext
  priced(models: string[]): void
  questions: ReturnType<typeof asker>
  wakeMs: number
  checkWindow?: number
}

export type SwarmUnitHost = UnitHost<SwarmServices>

/** Limit the work that one manager queues, even for a program of 100,000 shards. The job pool controls actual slots. */
export function checkPool<T, R>(services: SwarmServices, items: readonly T[], run: (item: T) => Promise<R>): Promise<R[]> {
  return scheduleProgram(items, services.checkWindow ?? 8, run)
}

// The records in the ledger of a unit object

/** The result that a unit sends to its manager (section 4.3). The root also gives the title of the PR with done. */
export type UnitReport = { status: 'done' | 'failed' | 'blocked'; summary: string; questions: Question[]; title?: string }

/** One agent turn of a unit. The record keeps its prompt, so that a resumed run gives the turn the same prompt. */
export type TurnRecord = { request: string; prompt: string; at: number; done: boolean }

/** How a turn ends: the agent waits for reports, or reports to its manager. */
export type TurnEnd = { wait: true } | { report: UnitReport }

/** What a unit knows of its manager, from its start message, for /review/unit.md. Null for the root. */
export type ManagerInfo = { id: string; kind: UnitKind; task: string; frozen: string[] }

/**
 * The state of one unit, under keys.record of its own ledger. Each change is one put of the whole record.
 * - state: running when a turn runs or must start, idle when the unit waits for a message, an answer or a report.
 * - received: the count of the messages from its manager that give the unit work (StartBody, InboxBody, AnswerBody).
 *   The manager counts the same messages in ChildEntry.sent.
 * - asked: the IDs of the user questions of the last report that wait for their answers.
 * - frozen, version: a plan unit, the files that it froze at its first start (null before it), and their version (1 at
 *   the first start, then one more for each interfaces call).
 * - blocked: the root, its blocked reports with questions in a row, with no change of the run between them. A report of
 *   a child, and a call of start, message, replace, cancel, answer or interfaces of the root, set it to 0.
 * - end: the root, the end of the run (done, failed, or blocked without a question). After it, the root runs no turn.
 * - refused, starts: the done reports that the host refused, and the accepted starts (section 13).
 */
export type UnitRecord = {
  unit: Unit
  parent: string | null
  depth: number
  state: 'running' | 'idle' | 'ended'
  ended?: 'cancelled' | 'replaced'
  turns: TurnRecord[]
  reports: UnitReport[]
  inbox: string[]
  received: number
  asked: string[]
  manager: ManagerInfo | null
  frozen: string[] | null
  version?: number
  blocked?: number
  end?: UnitReport
  refused: number
  starts: number
}

/**
 * The summary of a subtree (sections 6 and 10.2): its units, the count of its units in each state, its spend in USD,
 * and its open user questions. Spend is unknown for an unpriced model or a unit with turns and no usage row. The state
 * of one unit: its ended reason, running, waiting (a manager with a child that can still report, or a unit with no
 * report), or the status of its last report.
 */
export type UnitSummary = { units: number; states: [string, number][]; usd?: number; questions: number; missingUsage?: number }

/**
 * One row of the table of the children of a manager, under keys.child(id). Only the manager writes it, from its own
 * actions and from the messages of the child.
 * - state: running from a StartBody, InboxBody or AnswerBody of the manager until a report or a status that is not
 *   active, then idle. Ended after cancel or replace.
 * - reports: the count of all reports. pending: the reports that no turn of the manager got. last: the last report.
 * - union: the changes of the child at its last report: the overlay of a build unit at each report, the union of a
 *   manager at done, else null.
 * - siblings: the union of the children that were done when the child started. It is the last of its layers.
 * - active, seen: from the last report or status of the child. sent: the messages that give the child work.
 *   isActive() is the rule that uses them.
 * - summary: the summary of the subtree of the child from its last report or status, or null.
 */
export type ChildEntry = {
  manifest?: string
  unit: Unit
  depth: number
  state: 'running' | 'idle' | 'ended'
  ended?: 'cancelled' | 'replaced'
  reports: number
  last: UnitReport | null
  pending: UnitReport[]
  union: Overlay | null
  siblings: Overlay
  active: boolean
  sent: number
  seen: number
  summary: UnitSummary | null
}

/** One shard of a program run: its files, the changes of the script to them, and why the shard failed. */
export type ShardRun = { files: string[]; status: 'passed' | 'failed'; output: Overlay; failure: string }

/**
 * The last script run of a program unit. `failure` is a failure of the oracle that names no file of a shard. The run
 * then shows no failed shard, and the union of the program must pass its oracle all the same.
 */
export type ProgramRun = { number: number; command: string; mode: OracleMode; shards: ShardRun[]; failure: string }

/** What a unit last told its manager in a status or a report, so that it sends a status only for a change. `summary` is the summary text, and `at` its time. */
export type SentStatus = { active: boolean; received: number; summary: string; at: number }

/**
 * The keys of the ledger of a unit object. The keys messages:* and host:* belong to the message log and to the platform.
 * - record: UnitRecord
 * - layers: Overlay[], the tree below the unit, from its StartBody, with each new version of the frozen files above it
 * - overlay: Overlay, the changes of a build unit, or the files that a plan wrote (its frozen files after its first start)
 * - draft: Overlay, the new content of the frozen files of a plan after its first start. Only the plan reads it.
 * - script: Overlay, the files of a program in programDir
 * - programRun: ProgramRun
 * - union: Overlay, the union of a manager at its last done report
 * - children: string[], the IDs of the children in the order of their start, also the ended ones
 * - child(id): ChildEntry
 * - sent: SentStatus
 */
export const keys = {
  record: 'record',
  layers: 'layers',
  overlay: 'overlay',
  draft: 'draft',
  script: 'script',
  programRun: 'program-run',
  union: 'union',
  manifest: 'evidence-manifest',
  assembled: 'assembled-evidence',
  children: 'children',
  child: (id: string) => `child:${id}`,
  sent: 'sent',
} as const

/**
 * The keys of the ledger of runObject.
 * - started: true after the StartBody of the root
 * - questions: UserQuestion[], the queue of the user questions of the run
 * - end: UnitReport, the end of the root: done, failed, or blocked without a question
 * - paused: string, why the run waits for the answers of the user, or absent
 * - summary, summaryAt: the last summary line of the root in the log, and its time
 */
export const runKeys = { started: 'started', questions: 'user-questions', end: 'end', paused: 'paused', summary: 'summary', summaryAt: 'summary-at' } as const

/** A user question of the run, with each unit that asked it. runObject asks it one time (section 10.1). */
export type UserQuestion = {
  question: Omit<Question, 'id'>
  askers: { unit: string; report: number; id: string; delivered: boolean }[]
  batch: string | null
  id: string | null
  answer: string | null
}

/** The key of the end of a turn in the ledger of the run (services.host.ledger). It is the key of runTurn, so a resumed turn returns it. */
export const endKey = (id: string, request: string) => `end:${id}:${request}`

/** Typed access to the keys of the ledger of one unit object. `record` throws for an object with no record. */
export function unitState(ledger: Ledger) {
  const record = (): UnitRecord => {
    const value = ledger.get<UnitRecord>(keys.record)
    if (!value) throw new Error('this unit object has no record')
    return value
  }
  const children = () => ledger.get<string[]>(keys.children) ?? []
  const child = (id: string) => ledger.get<ChildEntry>(keys.child(id))
  return {
    has: () => ledger.get<UnitRecord>(keys.record) !== undefined,
    record,
    putRecord: (value: UnitRecord) => ledger.put(keys.record, value),
    /** One put of the changed record. It returns the new record. */
    update(change: (current: UnitRecord) => UnitRecord): UnitRecord {
      const next = change(record())
      ledger.put(keys.record, next)
      return next
    },
    layers: () => ledger.get<Overlay[]>(keys.layers) ?? [],
    setLayers: (layers: Overlay[]) => ledger.put(keys.layers, layers),
    overlay: () => ledger.get<Overlay>(keys.overlay) ?? {},
    setOverlay: (overlay: Overlay) => ledger.put(keys.overlay, overlay),
    draft: () => ledger.get<Overlay>(keys.draft) ?? {},
    setDraft: (overlay: Overlay) => ledger.put(keys.draft, overlay),
    script: () => ledger.get<Overlay>(keys.script) ?? {},
    setScript: (overlay: Overlay) => ledger.put(keys.script, overlay),
    programRun: () => ledger.get<ProgramRun>(keys.programRun),
    setProgramRun: (run: ProgramRun) => ledger.put(keys.programRun, run),
    union: () => ledger.get<Overlay>(keys.union),
    setUnion: (overlay: Overlay) => ledger.put(keys.union, overlay),
    children,
    setChildren: (ids: string[]) => ledger.put(keys.children, ids),
    child,
    putChild: (id: string, entry: ChildEntry) => ledger.put(keys.child(id), entry),
    /** The entries of the children that did not end, in the order of their start. */
    live: (): ChildEntry[] =>
      children().flatMap((id) => {
        const entry = child(id)
        return entry && entry.state !== 'ended' ? [entry] : []
      }),
    sent: () => ledger.get<SentStatus>(keys.sent),
    setSent: (status: SentStatus) => ledger.put(keys.sent, status),
  }
}

export type UnitState = ReturnType<typeof unitState>

/** The record of the unit `id` in the store of a run whose objects keep their ledgers in it, as localHost does by default. For tests. */
export const unitRecord = (store: Ledger, id: string) => objectLedger(store, id).get<UnitRecord>(keys.record)

/** True when the child can still send a report, by the table of its manager. */
export const isActive = (entry: ChildEntry) => entry.state !== 'ended' && (entry.active || entry.sent > entry.seen)

/** The manager of a unit: the ID without its last part, or runObject for the root. */
export const managerOf = (id: string) => (id === rootId ? runObject : id.slice(0, id.lastIndexOf('.')))

/** The child of `self` on the way to the unit `target` below it, for example r.2 from r to r.2.1.3. */
export function nextHop(self: string, target: string): string {
  if (!target.startsWith(`${self}.`)) throw new Error(`${target} is not below ${self}`)
  const next = target.indexOf('.', self.length + 1)
  return next === -1 ? target : target.slice(0, next)
}

/**
 * Ends the current turn of the unit one time. The tools that end a turn (report, wait_reports) call it. runTurn reads
 * the end under endKey in the ledger of the run.
 */
export function endTurn(host: SwarmUnitHost, record: UnitRecord, end: TurnEnd): { accepted: true } {
  const ledger = host.services.host.ledger
  const turn = record.turns.at(-1)
  if (!turn || turn.done || ledger.get(endKey(record.unit.id, turn.request)) !== undefined) throw new Error('this turn already ended')
  ledger.put(endKey(record.unit.id, turn.request), end)
  return { accepted: true }
}

// The messages between unit objects

/**
 * Manager to child: the start of the child. `layers` is the tree below it. `overlay` is its first overlay: the output
 * of the script of a program in its scope, or the changes of the unit that it replaces with keep. runObject starts the
 * root with depth 0, no layers and manager null. A second StartBody to the same object has no effect.
 */
export type StartBody = { type: 'start'; unit: Unit; depth: number; layers: Overlay[]; overlay: Overlay; manager: ManagerInfo | null }
/** Manager to child: a text for the inbox, for example a message or the answers of the manager. */
export type InboxBody = { type: 'inbox'; text: string }
/** Manager to child: the end of the child. The child ends each of its live children with reason cancelled, and aborts its turn. */
export type EndBody = { type: 'end'; reason: 'cancelled' | 'replaced' }
/**
 * Manager to child: a new version of the frozen files of the plan `plan`. The child puts `layer` at `index` of its
 * layers, and sends the same message with failure null to each of its live children. With `failure`, a child that is
 * idle with `failure.reports` reports adds a failed report with that summary, and sends it (section 4.6).
 */
export type VersionBody = { type: 'version'; plan: string; version: number; index: number; layer: Overlay; failure: { reports: number; summary: string } | null }
/**
 * Child to manager: one report. `index` is its index in the reports of the child. `union`: see ChildEntry.union.
 * `active` and `received` are as in StatusBody, after the report.
 */
export type ReportBody = { manifest?: string; type: 'report'; report: UnitReport; index: number; union: Overlay | null; active: boolean; received: number; summary: UnitSummary }
/**
 * Child to manager, when `active` changes, or with a new summary at most one time in each summaryMs. Active: the unit
 * can still send a report, because a turn runs or must start, its inbox has text, it waits for a user answer, or a
 * report of a child waits for its turn, or a live child is active. `received` is UnitRecord.received at the send.
 */
export type StatusBody = { type: 'status'; active: boolean; received: number; summary: UnitSummary | null }
/** Up, from each manager to its own manager and at last to runObject: a user question of the report `report` of the unit `unit`. */
export type QuestionBody = { type: 'question'; unit: string; report: number; question: Question }
/** Down, from runObject through each manager on the way (nextHop): the answer of the user to the question `id` of the unit `unit`. */
export type AnswerBody = { type: 'answer'; unit: string; report: number; id: string; question: string; answer: string }

export type SwarmMessage = StartBody | InboxBody | EndBody | VersionBody | ReportBody | StatusBody | QuestionBody | AnswerBody
/** The messages that a manager gets from its children. */
export type ChildMessage = ReportBody | StatusBody | QuestionBody

const messageTypes = new Set<string>(['start', 'inbox', 'end', 'version', 'report', 'status', 'question', 'answer'])

/**
 * Sends a message of the engine. A body is plain data that only the engine makes, and JSON drops an absent optional
 * field, so the body is a Json value.
 */
export function sendMessage(host: { send(to: string, body: Json): void }, to: string, message: SwarmMessage): void {
  host.send(to, message as unknown as Json)
}

/** The message of an envelope. It throws for a body that is not a message of the engine. */
export function messageOf(envelope: Envelope): SwarmMessage {
  const { body } = envelope
  const type = body !== null && typeof body === 'object' && !Array.isArray(body) ? body.type : undefined
  if (typeof type !== 'string' || !messageTypes.has(type)) throw new Error(`${envelope.from} sent ${envelope.to} a body that is not a swarm message`)
  return body as unknown as SwarmMessage
}

// The modules

export type ToolName = 'start' | 'message' | 'replace' | 'cancel' | 'answer' | 'interfaces' | 'wait_reports' | 'report' | 'run_oracle' | 'run_program'

/**
 * A tool of a unit before unit.ts wraps it. unit.ts gives the definition from Prompts.toolDefinitions, runs the calls of
 * one turn one at a time, refuses each call of a unit that ended, refuses a subagent when `direction` is true (SD14),
 * and logs Prompts.callLine. `call` gets the record at the call, and throws an Error to refuse the call.
 */
export type UnitTool = { name: ToolName; direction: boolean; call(host: SwarmUnitHost, record: UnitRecord, input: Record<string, unknown>): unknown }

/** A report of a child for a turn of its manager. */
export type ChildReport = { child: Unit; report: UnitReport }

/** prompts.ts: the texts that the agents read. */
export type Prompts = {
  toolDefinitions: Record<ToolName, Contracts.HostTool>
  /** /review/unit.md of a unit other than the root. */
  unitText(record: UnitRecord): string
  firstPrompt(record: UnitRecord, allowedModels: string[]): string
  /** The prompt of a later turn: the inbox of the record, then the reports. */
  nextPrompt(record: UnitRecord, reports: ChildReport[]): string
  /** /review/oracle-commands.txt */
  oracleCommandList(config: RepoConfig): string
  summaryText(summary: UnitSummary): string
  /** The log line of a tool call that changes the tree or tells a result, or null. */
  callLine(name: string, input: Record<string, unknown>, result: unknown): string | null
}

export type OracleRun = { passed: boolean; results: CheckResult[] }

/** Plan siblings share layers. A program builds each large overlay only when a worker can use it. */
export type StartTree = { name: string; oracle: Oracle; layers: Overlay[] | (() => Overlay[]); changed: string[] }

/** checks.ts: layers, unions, the gates of a done report, base checks, and run_oracle. A function with a host reads only the ledger of that host. */
export type Checks = {
  /** The paths that an overlay writes. Removed paths are not files. */
  written(overlay: Overlay): string[]
  sameEntry(a: OverlayEntry | undefined, b: OverlayEntry | undefined): boolean
  /** The failed results as text, for a refusal or a failed report. */
  failures(results: CheckResult[]): string
  /** The base tree of the run with the layers, read only. */
  layered(services: SwarmServices, layers: Overlay[]): FileSystem.FileSystem
  /** The output of the passed shards outside `scope`. */
  passedOutside(run: ProgramRun | undefined, scope: string[]): Overlay
  /** The output of all shards in `scope`: the start of a build unit there. */
  outputIn(run: ProgramRun | undefined, scope: string[]): Overlay
  /** The layers of a child of the host: the layers of the host, then its overlay (or for a program the passed shards outside `scope`), then `siblings`. */
  childLayers(host: SwarmUnitHost, scope: string[], siblings: Overlay): Overlay[]
  /** The union of the live children whose last report is done. */
  doneUnion(children: ChildEntry[]): Overlay
  /** `options.retry` only where a failure refuses a done report or fails a shard (D14, SG3). */
  runOracle(services: SwarmServices, oracle: Oracle, layers: Overlay[], changed: string[], options?: JobOptions): Promise<OracleRun>
  /** Record the actual result for each start. Equal commands on the same start tree share a job. */
  baselines(services: SwarmServices, starts: StartTree[]): Promise<OracleBaseline[]>
  /** The union of a manager (section 4.4), and why it is not ready. */
  unionFor(host: SwarmUnitHost): { union: Overlay; problems: string[] }
  /**
   * The gates of a done report: the union of a manager, the static rules on the changes that the unit made itself, and
   * the oracle. It throws the refusal. It puts the union of a manager under keys.union, and returns the union of a
   * manager or the overlay of a build unit.
   */
  checkDone(host: SwarmUnitHost): Promise<Overlay>
  runOracleTool: UnitTool
}

/** What run_program gives the agent: the counts, and the failed shards with the end of their output. */
export type ProgramReport = {
  run: number
  shards: number
  passed: number
  failed: number
  failure?: string
  failed_shards: { shard: number; files: string[]; failure: string }[]
  more_failed_shards?: number[]
}

/** program.ts: the script runs of a program unit (section 4.2). */
export type Program = {
  /** Runs the script on each shard, on the layers of the host and its script, then the oracle of the program on the output. */
  runScript(host: SwarmUnitHost, request: { command: string; mode: OracleMode; shards: string[][] }): Promise<Omit<ProgramRun, 'number'>>
  programReport(run: ProgramRun): ProgramReport
  /** The union of the output of all shards of the run, for the workspace of the program. */
  outputOf(run: ProgramRun | undefined): Overlay
  runProgramTool: UnitTool
}

/** manager.ts: the direction tools and the table of the children. A function reads and writes only the ledger of its host. */
export type Manager = {
  /** start, message, replace, cancel, answer and wait_reports, and interfaces for a plan. */
  tools(kind: 'plan' | 'program'): UnitTool[]
  /**
   * The effect of a message of a child on the table, or of an AnswerBody for a unit below the host, which goes on to the
   * next child on the way. Each user question of a blocked report, and each QuestionBody, goes on to managerOf(host.id).
   * A report of a child of the root sets UnitRecord.blocked of the root to 0.
   */
  receive(host: SwarmUnitHost, from: string, message: ChildMessage | AnswerBody): void
  /** The reports of the live children that no turn got, in the order of the children. */
  pendingReports(host: SwarmUnitHost): ChildReport[]
  /** Records that a turn got the pending reports of these children. */
  markDelivered(host: SwarmUnitHost, ids: string[]): void
  /** True when a live child can still send a report (isActive). */
  waits(host: SwarmUnitHost): boolean
  /** Ends each live child with an EndBody, and marks it ended in the table. */
  endChildren(host: SwarmUnitHost, reason: 'cancelled' | 'replaced'): void
  /** The summary of the subtree of the host: its own unit, with the spend of its agent, and the last summary of each child. */
  subtreeSummary(host: SwarmUnitHost): UnitSummary
}

/** The modules that unit.ts uses. swarm() gives the real ones, and a test can give its own. */
export type SwarmParts = { prompts: Prompts; checks: Checks; program: Program; manager: Manager }

/** The exports of each module, for the tests that load them. */
export type PromptsModule = { prompts: Prompts }
export type ChecksModule = { checks: Checks }
export type ProgramModule = { programPart(parts: { checks: Checks }): Program }
export type ManagerModule = { managerPart(parts: { checks: Checks }): Manager }
export type UnitModule = { unitFactory(parts: SwarmParts): UnitFactory<SwarmServices> }
export type RunModule = { runFactory(parts: { prompts: Pick<Prompts, 'summaryText'> }): UnitFactory<SwarmServices> }
