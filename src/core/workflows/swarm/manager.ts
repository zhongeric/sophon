/**
 * The direction tools of a plan or program unit, and the table of its children (S2.5 of docs/specs/swarm-workflow.md).
 * A manager changes its children only by messages, and decides only from the table in its own ledger.
 */
import type { Overlay } from '../../overlay.ts'
import { checkStackSize } from './delivery.ts'
import { agentUsage, costOf, priceOf } from '../../usage.ts'
import { checkUnits, oracleProblems, unitLimits, type Oracle, type Unit } from '../../units.ts'
import { reviewAction, reviewKey, type ReviewLog } from './review.ts'
import {
  checkPool,
  endTurn,
  isActive,
  managerOf,
  nextHop,
  rootId,
  sendMessage,
  unitState,
  type AnswerBody,
  type ChildEntry,
  type ChildMessage,
  type Checks,
  type Manager,
  type StartTree,
  type SwarmMessage,
  type SwarmUnitHost,
  type ToolName,
  type UnitRecord,
  type UnitSummary,
  type UnitTool,
} from './types.ts'

/** A path that an agent gives, relative to the repository root. */
const repoPath = (path: string) => path.replace(/^\/repo\//, '').replace(/^\/+/, '')

/** The tools of the root that change the run, so that they end a row of blocked reports (section 4.6). */
const changeTools = new Set<ToolName>(['start', 'message', 'replace', 'cancel', 'answer', 'interfaces'])

const newEntry = (unit: Unit, depth: number, siblings: Overlay): ChildEntry => ({
  unit,
  depth,
  state: 'running',
  reports: 0,
  last: null,
  pending: [],
  union: null,
  siblings,
  active: false,
  sent: 1,
  seen: 0,
  summary: null,
})

/** The state of a child after a report or a status: idle when it got each message of the manager and cannot report. */
const stateAfter = (entry: ChildEntry, active: boolean, received: number): ChildEntry['state'] => (!active && received >= entry.sent ? 'idle' : 'running')

/** A root that changes the run ends its row of blocked reports (section 4.6). */
function settle(host: SwarmUnitHost) {
  const state = unitState(host.ledger)
  if (host.id === rootId && (state.record().blocked ?? 0) > 0) state.update((current) => ({ ...current, blocked: 0 }))
}

export function managerPart({ checks }: { checks: Checks }): Manager {
  /** The live child ID of the host, or the refusal. */
  function childOf(host: SwarmUnitHost, child: unknown): ChildEntry {
    const state = unitState(host.ledger)
    const ids = state.children()
    const entry = typeof child === 'string' && ids.includes(child) ? state.child(child) : undefined
    if (!entry) throw new Error(`${String(child)} is not one of your units: ${ids.join(', ') || 'none'}`)
    if (entry.state === 'ended') throw new Error(`${entry.unit.id} is ${entry.ended}`)
    return entry
  }

  /** Sends a message that gives the child work, and counts it in the table. */
  function give(host: SwarmUnitHost, id: string, body: SwarmMessage) {
    const state = unitState(host.ledger)
    const entry = state.child(id)
    if (!entry || entry.state === 'ended') return
    sendMessage(host, id, body)
    state.putChild(id, { ...entry, state: 'running', sent: entry.sent + 1 })
  }

  function end(host: SwarmUnitHost, entry: ChildEntry, reason: 'cancelled' | 'replaced') {
    sendMessage(host, entry.unit.id, { type: 'end', reason })
    unitState(host.ledger).putChild(entry.unit.id, { ...entry, state: 'ended', ended: reason })
  }

  /** Records a new child in the table and sends its start. */
  function begin(host: SwarmUnitHost, record: UnitRecord, child: { unit: Unit; depth: number; siblings: Overlay; overlay: Overlay; layers: Overlay[] }) {
    const { unit, depth, siblings, overlay, layers } = child
    const manager = { id: record.unit.id, kind: record.unit.kind, task: record.unit.task, frozen: record.frozen ?? [] }
    sendMessage(host, unit.id, { type: 'start', unit, depth, layers, overlay, manager })
    unitState(host.ledger).putChild(unit.id, newEntry(unit, depth, siblings))
  }

  async function start(host: SwarmUnitHost, record: UnitRecord, args: { units?: unknown; frozen?: unknown; oracle?: unknown; resolutions?: unknown }) {
    const { services } = host
    const state = unitState(host.ledger)
    const { unit } = record
    const problems: string[] = []
    const overlay = state.overlay()
    const first = unit.kind === 'plan' && record.frozen === null
    const given = Array.isArray(args.frozen) ? args.frozen.filter((path): path is string => typeof path === 'string').map(repoPath) : null
    let frozen = record.frozen ?? []
    if (first) {
      if (!given) problems.push('frozen is required at your first start: each file that you wrote, or an empty list')
      for (const path of given ?? []) if (!checks.written(overlay).includes(path)) problems.push(`frozen: ${path} is not a file that you wrote`)
      for (const path of Object.keys(overlay)) if (!given?.includes(path)) problems.push(`you changed ${path}, which is not in frozen. A plan writes only the files that its units share`)
      frozen = given ?? []
    } else if (given && given.length > 0 && (unit.kind !== 'plan' || given.some((path) => !frozen.includes(path)))) {
      problems.push(unit.kind === 'plan' ? `you froze your files at your first start: ${frozen.join(', ') || 'none'}` : 'only a plan unit freezes files')
    }
    const rootOracle = record.parent === null && first ? (args.oracle as Oracle) : undefined
    if (rootOracle) problems.push(...oracleProblems(rootOracle, services.input.config, []).map((problem) => `root ${problem}`))
    else if (record.parent === null && first) problems.push('oracle is required at the first start of the root')
    else if (args.oracle !== undefined) problems.push('only the root gives an oracle, at its first start')
    const run = state.programRun()
    if (unit.kind === 'program' && !run) problems.push('call run_program before you start units')
    const live = state.live()
    let units: Unit[] = []
    try {
      units = checkUnits({ id: unit.id, scope: unit.scope, depth: record.depth, frozen, siblings: live.map((child) => child.unit.scope), count: state.children().length }, args.units, services.rails)
      if (services.input.delivery === 'stacked' && record.parent === null) {
        checkStackSize(unit.id, frozen.length)
        for (const child of units) checkStackSize(child.id, child.scope.length)
      }
    } catch (error) {
      problems.push(...(error as Error).message.split('\n'))
    }
    // A program manages only the build units of its failed shards (section 4.2).
    if (unit.kind === 'program')
      units.forEach((child, index) => {
        if (child.kind !== 'build') problems.push(`unit ${index + 1}: a program unit starts only build units`)
      })
    if (problems.length > 0) throw new Error(problems.join('\n'))
    services.priced(units.map((child) => child.model))
    // Each child starts on the layers of the manager, with the output of the script as its first overlay under a program.
    const siblings = checks.doneUnion(live)
    const below = [...state.layers(), ...(unit.kind === 'program' ? [] : [overlay])]
    const planLayers = [...below, siblings]
    const layersOf = (child: Unit) => unit.kind === 'program' ? [...below, checks.passedOutside(run, child.scope), siblings] : planLayers
    const initial = units.map((child) => unit.kind === 'program' ? checks.outputIn(run, child.scope) : {})
    const tree = checks.layered(services, below)
    const oracleFiles = [...new Set([...(rootOracle?.files ?? []), ...units.flatMap((child) => child.oracle.files)])]
    for (const file of oracleFiles)
      if (!(await tree.stat(`/${file}`))) problems.push(`the oracle file ${file} is not in the base tree or in the frozen files`)
    if (problems.length > 0) throw new Error(problems.join('\n'))
    if (services.input.review)
      await reviewAction(host, checks, 'start', first ? state.layers() : below, first ? overlay : {}, oracleFiles, { frozen, oracle: rootOracle, units }, args.resolutions)
    const starts: StartTree[] = [
      ...(rootOracle ? [{ name: 'the root oracle', oracle: rootOracle, layers: below, changed: [] }] : []),
      ...units.map((child, index) => {
        const begin = initial[index]!
        const layers = unit.kind === 'program' ? () => [...layersOf(child), begin] : planLayers
        return { name: `unit ${index + 1}`, oracle: child.oracle, layers, changed: checks.written(begin) }
      }),
    ]
    const observations = await checks.baselines(services, starts)
    const wrong = starts.flatMap(({ name, oracle }, index) => {
      const actual = observations[index]!.outcome === 'fail' ? 'fails' : 'passes'
      return actual === oracle.base ? [] : [`${name}: the oracle ${actual} on its start tree, but base says ${oracle.base}`]
    })
    if (wrong.length > 0) throw new Error(wrong.join('\n'))
    if (first && services.input.review && JSON.stringify(overlay) !== JSON.stringify(state.overlay())) throw new Error('the frozen files changed during review. Retry start')
    for (const [index, child] of units.entries()) child.baseline = observations[index + (rootOracle ? 1 : 0)]
    // The first start of a plan freezes its files as version 1.
    const current = state.update((each) => ({
      ...each,
      unit: rootOracle ? { ...each.unit, oracle: rootOracle, baseline: observations[0] } : each.unit,
      ...(unit.kind === 'plan' ? { frozen } : {}),
      ...(first ? { version: 1 } : {}),
      starts: each.starts + 1,
    }))
    for (const [index, child] of units.entries()) begin(host, current, { unit: child, depth: record.depth + 1, siblings, overlay: initial[index]!, layers: layersOf(child) })
    state.setChildren([...state.children(), ...units.map((child) => child.id)])
    return { started: units.map((child) => ({ id: child.id, kind: child.kind, scope: child.scope })) }
  }

  async function replace(host: SwarmUnitHost, record: UnitRecord, args: { unit?: unknown; model?: unknown; task?: unknown; keep?: unknown }) {
    const { services } = host
    const state = unitState(host.ledger)
    const old = childOf(host, args.unit)
    const model = typeof args.model === 'string' && args.model ? args.model : old.unit.model
    const task = typeof args.task === 'string' && args.task.trim() ? args.task : old.unit.task
    const { allowedModels } = services.rails
    if (!allowedModels.includes(model)) throw new Error(`the model ${model} is not in the allowed list (${allowedModels.join(', ')})`)
    if (args.keep === true && old.unit.kind !== 'build') throw new Error('only a build unit keeps the changes of the unit that it replaces')
    const ids = state.children()
    if (ids.length >= unitLimits.children) throw new Error(`a unit has at most ${unitLimits.children} children`)
    services.priced([model])
    const unit: Unit = { ...old.unit, id: `${record.unit.id}.${ids.length + 1}`, task, model }
    const overlay = args.keep === true ? (old.union ?? {}) : record.unit.kind === 'program' ? checks.outputIn(state.programRun(), unit.scope) : {}
    const siblings = checks.doneUnion(state.live().filter((entry) => entry.unit.id !== old.unit.id))
    const layers = checks.childLayers(host, unit.scope, siblings)
    const [baseline] = await checks.baselines(services, [{ name: unit.id, oracle: unit.oracle, layers: [...layers, overlay], changed: checks.written(overlay) }])
    unit.baseline = baseline
    end(host, old, 'replaced')
    begin(host, record, { unit, depth: old.depth, siblings, overlay, layers })
    state.setChildren([...ids, unit.id])
    return { replaced: old.unit.id, started: unit.id }
  }

  function answer(host: SwarmUnitHost, args: { unit?: unknown; answers?: unknown }) {
    const child = childOf(host, args.unit)
    const last = child.last
    const asked = last?.status === 'blocked' ? last.questions.filter((question) => question.level === 'run') : []
    const answers = (Array.isArray(args.answers) ? args.answers : []) as { id?: unknown; answer?: unknown }[]
    if (answers.length === 0) throw new Error('give at least one answer')
    const lines = answers.map((entry) => {
      const question = asked.find((each) => each.id === entry.id)
      if (!question) throw new Error(`${String(entry.id)} is not a run question of the last report of ${child.unit.id}: ${asked.map((each) => each.id).join(', ') || 'none'}`)
      if (typeof entry.answer !== 'string' || !entry.answer.trim()) throw new Error(`the answer of ${question.id} is empty`)
      return `Your manager answered ${question.id} ("${question.question}"): ${entry.answer}`
    })
    for (const text of lines) give(host, child.unit.id, { type: 'inbox', text })
    return { answered: answers.length }
  }

  /**
   * Makes the draft of a plan the next version of its frozen files (section 4.6). Each child that reported done runs its
   * oracle again on the new version, as at its done report. A failure comes back as a failed report of the child.
   */
  async function interfaces(host: SwarmUnitHost, record: UnitRecord, args: { reason?: unknown; resolutions?: unknown }) {
    const { services } = host
    const state = unitState(host.ledger)
    const { unit, frozen } = record
    if (frozen === null) throw new Error('call start first. interfaces gives a new version of the files that you froze at your first start')
    if (typeof args.reason !== 'string' || !args.reason.trim()) throw new Error('reason is empty')
    const current = state.overlay()
    const draft = state.draft()
    const changes = Object.entries(draft).filter(([path, entry]) => !checks.sameEntry(current[path], entry))
    if (changes.length === 0) throw new Error(`your draft changes none of the files that you froze: ${frozen.join(', ') || 'none'}. Write their new content in /repo first`)
    // A removed file that only the plan wrote leaves the overlay.
    const layers = state.layers()
    const below = checks.layered(services, layers)
    const next = { ...current }
    for (const [path, entry] of changes)
      if (entry === null && !(await below.stat(`/${path}`))) delete next[path]
      else next[path] = entry
    const version = (record.version ?? 1) + 1
    const files = changes.map(([path]) => path).sort()
    const reason = args.reason.trim().split('\n')[0]
    if (services.input.review) await reviewAction(host, checks, 'interfaces', [...layers, current], Object.fromEntries(changes), [], { reason, files, version }, args.resolutions)
    const done = state.live().filter((child) => child.state === 'idle' && child.last?.status === 'done')
    const runs = await checkPool(services, done, async (child) => {
      const changed = child.union ?? {}
      return { child, ...(await checks.runOracle(services, child.unit.oracle, [...layers, next, child.siblings, changed], checks.written(changed), { retry: true })) }
    })
    // When a pool call throws, keep the previous version and the draft so the manager can retry.
    if (services.input.review && JSON.stringify(draft) !== JSON.stringify(state.draft())) throw new Error('the draft changed during review. Retry interfaces')
    state.setOverlay(next)
    state.setDraft({})
    state.update((each) => ({ ...each, version }))
    // The overlay of the plan is the layer after the layers of the plan in the layers of each child.
    const index = layers.length
    const failed = new Map(runs.filter((each) => !each.passed).map((each) => [each.child.unit.id, each]))
    for (const child of state.live()) {
      const run = failed.get(child.unit.id)
      const summary = run && `the oracle fails on version ${version} of the files that ${unit.id} froze (${reason}).\n${checks.failures(run.results)}`
      sendMessage(host, child.unit.id, { type: 'version', plan: unit.id, version, index, layer: next, failure: run && summary ? { reports: run.child.reports, summary } : null })
    }
    const ids = (pass: boolean) => runs.filter((each) => each.passed === pass).map((each) => each.child.unit.id)
    return { version, files, passed: ids(true), failed: ids(false) }
  }

  const waits = (host: SwarmUnitHost) => unitState(host.ledger).live().some(isActive)

  const tool = <T>(name: ToolName, call: (host: SwarmUnitHost, record: UnitRecord, input: T) => unknown): UnitTool => ({
    name,
    direction: true,
    async call(host, record, input) {
      const result = await call(host, record, input as T)
      if (changeTools.has(name)) settle(host)
      return result
    },
  })

  const common = [
    tool('start', start),
    tool('message', (host, _record, args: { unit?: unknown; text?: unknown }) => {
      const child = childOf(host, args.unit)
      if (typeof args.text !== 'string' || !args.text.trim()) throw new Error('text is empty')
      give(host, child.unit.id, { type: 'inbox', text: `Message from your manager ${host.id}: ${args.text}` })
      return { sent: child.unit.id }
    }),
    tool('replace', replace),
    tool('cancel', (host, _record, args: { unit?: unknown }) => {
      const child = childOf(host, args.unit)
      end(host, child, 'cancelled')
      return { cancelled: child.unit.id }
    }),
    tool('answer', (host, _record, args: { unit?: unknown; answers?: unknown }) => answer(host, args)),
    tool('wait_reports', (host, record) => {
      // A report that this turn did not get, for example a failed report after interfaces, comes in the next turn.
      if (!waits(host) && !unitState(host.ledger).live().some((child) => child.pending.length > 0))
        throw new Error('none of your units runs or waits for an answer, so no report will come. Start, message or replace a unit, or call report')
      return endTurn(host, record, { wait: true })
    }),
  ]
  const planTools = [...common, tool('interfaces', interfaces)]

  function receive(host: SwarmUnitHost, from: string, message: ChildMessage | AnswerBody) {
    const state = unitState(host.ledger)
    if (message.type === 'answer') return give(host, nextHop(host.id, message.unit), message)
    const entry = state.child(from)
    if (!entry || entry.state === 'ended') return
    if (message.type === 'question') return sendMessage(host, managerOf(host.id), message)
    if (message.type === 'status')
      return state.putChild(from, { ...entry, active: message.active, seen: message.received, state: stateAfter(entry, message.active, message.received), summary: message.summary ?? entry.summary })
    const { report, index, union, active, received, summary } = message
    state.putChild(from, {
      ...entry,
      reports: Math.max(entry.reports + 1, index + 1),
      last: report,
      pending: [...entry.pending, report],
      // A new report cannot inherit evidence from a previous union.
      manifest: message.manifest,
      union,
      active,
      seen: received,
      state: stateAfter(entry, false, received),
      summary,
    })
    if (report.status === 'blocked')
      for (const question of report.questions.filter((each) => each.level === 'user')) sendMessage(host, managerOf(host.id), { type: 'question', unit: from, report: index, question })
    settle(host)
  }

  /** The state of the unit in a summary: its ended reason, running, waiting, or the status of its last report. */
  function shown(host: SwarmUnitHost, record: UnitRecord): string {
    if (record.state === 'ended') return record.ended ?? 'ended'
    if (record.state === 'running') return 'running'
    return record.unit.kind !== 'build' && waits(host) ? 'waiting' : (record.reports.at(-1)?.status ?? 'waiting')
  }

  function subtreeSummary(host: SwarmUnitHost): UnitSummary {
    const state = unitState(host.ledger)
    const record = state.record()
    const states = new Map<string, number>()
    const add = (name: string, count: number) => states.set(name, (states.get(name) ?? 0) + count)
    add(shown(host, record), 1)
    // Before the first turn the unit has no spend. After a turn the host needs a usage row, even for zero tokens.
    const row = agentUsage(host.services.host.ledger, record.unit.id)
    const price = row && priceOf(host.services.deps.prices ?? {}, row.model)
    let missingUsage = Number(!row && record.turns.length > 0)
    let usd = row && price ? costOf(row.tokens, price) : !row && !missingUsage ? 0 : undefined
    if (host.services.input.review) {
      for (const pass of host.ledger.get<ReviewLog>(reviewKey)?.passes ?? []) for (const id of pass.sessions) {
        const usage = agentUsage(host.services.host.ledger, id)
        const rate = usage && priceOf(host.services.deps.prices ?? {}, usage.model)
        if (!usage) missingUsage++
        usd = usd === undefined || !usage || !rate ? undefined : usd + costOf(usage.tokens, rate)
      }
    }
    let units = 1
    let questions = record.asked.length
    for (const id of state.children()) {
      const entry = state.child(id)
      if (!entry) continue
      const summary: UnitSummary = entry.summary ?? { units: 1, states: [[entry.state === 'running' ? 'running' : 'waiting', 1]], usd: 0, questions: 0 }
      units += summary.units
      missingUsage += summary.missingUsage ?? 0
      usd = usd === undefined || summary.usd === undefined ? undefined : usd + summary.usd
      // An ended child shows its whole subtree with its ended reason.
      if (entry.state === 'ended') {
        add(entry.ended ?? 'ended', summary.units)
        continue
      }
      for (const [name, count] of summary.states) add(name, count)
      questions += summary.questions
    }
    return { units, states: [...states], ...(usd === undefined ? {} : { usd }), questions, ...(missingUsage ? { missingUsage } : {}) }
  }

  return {
    tools: (kind) => (kind === 'plan' ? planTools : common),
    receive,
    pendingReports: (host) =>
      unitState(host.ledger)
        .live()
        .flatMap((entry) => entry.pending.map((report) => ({ child: entry.unit, report }))),
    markDelivered(host, ids) {
      const state = unitState(host.ledger)
      for (const id of ids) {
        const entry = state.child(id)
        if (entry && entry.pending.length > 0) state.putChild(id, { ...entry, pending: [] })
      }
    },
    waits,
    endChildren(host, reason) {
      for (const entry of unitState(host.ledger).live()) end(host, entry, reason)
    },
    subtreeSummary,
  }
}
