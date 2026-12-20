/**
 * The logic of each unit object of a swarm run (S2.5 and section 6 of docs/specs/swarm-workflow.md): the effect of its
 * messages, its agent turns and the tools of its unit. It writes only the ledger of its host, and the end of each turn
 * in the ledger of the run.
 */
import type { Contracts } from 'nanocode-ts'
import type { FileSystem } from 'nanocode-ts/bash'
import { turnHand } from './hand.ts'
import { runTurn, type AgentSpec, type HostTools } from '../../agent.ts'
import { isProtected } from '../../checks.ts'
import { errorMessage } from '../../errors.ts'
import type { Envelope } from '../../message-types.ts'
import { overlayFileSystem, type Overlay, type OverlayState } from '../../overlay.ts'
import { inScope } from '../../plan.ts'
import { checkQuestions, PausedError } from '../../questions.ts'
import { instructions, swarmRoles, type ModelChoice } from '../../roles.ts'
import type { UnitFactory } from '../../unit-host.ts'
import { providerOf } from '../../units.ts'
import { allowFiles, createWorkspace, guard } from '../../workspace.ts'
import { decisionKey, reviewDone } from './review.ts'
import {
  blockedLimit,
  endKey,
  endTurn,
  keys,
  managerOf,
  messageOf,
  programDir,
  rootId,
  sendMessage,
  summaryMs,
  unitState,
  type ChildReport,
  type SwarmParts,
  type SwarmServices,
  type SwarmUnitHost,
  type ToolName,
  type TurnEnd,
  type TurnRecord,
  type UnitRecord,
  type UnitReport,
  type UnitTool,
} from './types.ts'

const firstLine = (error: unknown) => errorMessage(error).split('\n')[0]!

/** The tools of the root that change the run, so that they end a row of blocked reports (section 4.6). */
const changeTools = new Set<ToolName>(['start', 'message', 'replace', 'cancel', 'answer', 'interfaces'])

const isManager = (record: UnitRecord) => record.unit.kind !== 'build'

/** The report tool of each unit. A done report passes the gates of Checks.checkDone first. */
function reportTool(parts: SwarmParts): UnitTool {
  return {
    name: 'report',
    direction: true,
    async call(host, record, args) {
      const status = args.status
      if (status !== 'done' && status !== 'failed' && status !== 'blocked') throw new Error('status must be done, failed or blocked')
      if (typeof args.summary !== 'string' || !args.summary.trim()) throw new Error('summary is empty')
      const questions = args.questions === undefined ? [] : checkQuestions({ questions: args.questions })
      if (questions.length > 0 && status !== 'blocked') throw new Error('only a blocked report has questions')
      const title = typeof args.title === 'string' ? args.title.trim() : ''
      if (record.parent === null && status === 'done' && !title) throw new Error('the root gives the title of the PR with done')
      if (status === 'done')
        try {
          const union = await parts.checks.checkDone(host)
          await reviewDone(host, parts.checks, union, args.resolutions)
        } catch (error) {
          unitState(host.ledger).update((current) => ({ ...current, refused: current.refused + 1 }))
          throw error
        }
      return endTurn(host, record, { report: { status, summary: args.summary.trim(), questions, ...(title ? { title } : {}) } })
    },
  }
}

export function unitFactory(parts: SwarmParts): UnitFactory<SwarmServices> {
  const { prompts, checks, program, manager } = parts
  const report = reportTool(parts)
  /** The abort of each turn that runs in this process. An EndBody aborts the turn of its unit. */
  const aborts = new Map<string, AbortController>()

  return (host: SwarmUnitHost) => {
    const state = unitState(host.ledger)
    const { services } = host

    /** True when the unit can still send a report (StatusBody). */
    function isActiveNow(record: UnitRecord): boolean {
      if (record.state === 'ended' || record.end) return false
      if (record.state === 'running' || record.inbox.length > 0 || record.asked.length > 0) return true
      return isManager(record) && (manager.pendingReports(host).length > 0 || manager.waits(host))
    }

    /** Sends a StatusBody when the active state changes, or with a new summary at most one time in each summaryMs (section 6). */
    function status() {
      if (!state.has()) return
      const record = state.record()
      if (record.state === 'ended') return
      const active = isActiveNow(record)
      const sent = state.sent() ?? { active: !active, received: 0, summary: '', at: 0 }
      const now = host.clock.now()
      const later = now >= sent.at + summaryMs
      if (active === sent.active && !later) return
      const summary = later ? manager.subtreeSummary(host) : null
      const text = summary ? prompts.summaryText(summary) : sent.summary
      const due = summary !== null && text !== sent.summary
      if (active === sent.active && !due) return
      sendMessage(host, managerOf(host.id), { type: 'status', active, received: record.received, summary: due ? summary : null })
      state.setSent({ active, received: record.received, summary: text, at: due ? now : sent.at })
    }

    /** Sends the last report of the record to the manager, with the changes of the unit and the summary of its subtree. */
    function sendReport(record: UnitRecord) {
      const index = record.reports.length - 1
      const last = record.reports[index]
      if (!last) return
      const union = record.unit.kind === 'build' ? state.overlay() : last.status === 'done' ? (state.union() ?? {}) : null
      const active = isActiveNow(record)
      const summary = manager.subtreeSummary(host)
      const manifest = last.status === 'done' && host.ledger.get<string>(keys.manifest)
      sendMessage(host, managerOf(host.id), { ...(manifest ? { manifest } : {}), type: 'report', report: last, index, union, active, received: record.received, summary })
      state.setSent({ active, received: record.received, summary: prompts.summaryText(summary), at: host.clock.now() })
    }

    // Messages

    function receive(envelope: Envelope) {
      const message = messageOf(envelope)
      if (message.type === 'start') {
        if (state.has()) return
        state.putRecord({
          unit: message.unit,
          parent: message.manager?.id ?? null,
          depth: message.depth,
          state: 'running',
          turns: [],
          reports: [],
          inbox: [],
          received: 1,
          asked: [],
          manager: message.manager,
          frozen: null,
          refused: 0,
          starts: 0,
        })
        state.setLayers(message.layers)
        if (Object.keys(message.overlay).length > 0) state.setOverlay(message.overlay)
        // The manager marks a new child active, so the first status is due only for a change. The root sends its first summary at once.
        const root = message.manager === null
        state.setSent({ active: true, received: 1, summary: '', at: host.clock.now() - (root ? summaryMs : 0) })
        if (root) status()
        return
      }
      if (!state.has()) return
      const record = state.record()
      switch (message.type) {
        case 'inbox':
          if (record.state !== 'ended') state.putRecord({ ...record, received: record.received + 1, inbox: [...record.inbox, message.text], state: 'running' })
          break
        case 'end':
          if (record.state === 'ended') return
          state.putRecord({ ...record, state: 'ended', ended: message.reason })
          manager.endChildren(host, 'cancelled')
          aborts.get(host.id)?.abort()
          return
        case 'version': {
          if (record.state === 'ended') return
          const layers = [...state.layers()]
          layers[message.index] = message.layer
          state.setLayers(layers)
          for (const child of state.live()) sendMessage(host, child.unit.id, { ...message, failure: null })
          const { failure } = message
          if (failure && record.state === 'idle' && record.reports.length === failure.reports) {
            const next: UnitRecord = { ...record, reports: [...record.reports, { status: 'failed', summary: failure.summary, questions: [] }] }
            state.putRecord(next)
            sendReport(next)
          }
          break
        }
        case 'answer':
          if (message.unit !== host.id) {
            state.putRecord({ ...record, received: record.received + 1 })
            manager.receive(host, envelope.from, message)
          } else if (record.state === 'ended') state.putRecord({ ...record, received: record.received + 1 })
          else {
            if (services.input.review && message.answer.trim()) host.ledger.put(decisionKey(message.report, message.id), true)
            state.putRecord({
              ...record,
              received: record.received + 1,
              inbox: [...record.inbox, `The user answered your question ${message.id} ("${message.question}"): ${message.answer}`],
              asked: record.asked.filter((id) => id !== message.id),
              state: 'running',
            })
          }
          break
        case 'report':
        case 'status':
        case 'question':
          manager.receive(host, envelope.from, message)
          break
      }
      status()
    }

    // Turns

    /** The turn that the unit must run now: an unfinished turn, or a new one. Null when the unit waits. */
    function nextTurn(): TurnRecord | null {
      const record = state.record()
      if (record.state === 'ended' || record.end) return null
      const last = record.turns.at(-1)
      if (last && !last.done) return last
      const now = host.clock.now()
      if (!last) {
        const turn = { request: 'task', prompt: prompts.firstPrompt(record, services.rails.allowedModels), at: now, done: false }
        state.putRecord({ ...record, state: 'running', turns: [turn] })
        return turn
      }
      const reports: ChildReport[] = isManager(record) ? manager.pendingReports(host) : []
      if (record.inbox.length === 0) {
        if (reports.length === 0) return null
        // A manager gets a turn for the reports of its children at most one time in each wakeMs (section 4.3).
        if (now < last.at + services.wakeMs) {
          host.wakeAt(last.at + services.wakeMs)
          return null
        }
      }
      const turn = { request: `turn-${record.turns.length + 1}`, prompt: prompts.nextPrompt(record, reports), at: now, done: false }
      state.putRecord({ ...record, state: 'running', inbox: [], turns: [...record.turns, turn] })
      if (reports.length > 0) manager.markDelivered(host, [...new Set(reports.map(({ child }) => child.id))])
      return turn
    }

    /**
     * Records the end of a turn, and sends its report to the manager. The root takes the recommendation of each of its
     * run questions at once (D11). It ends with done, failed, blocked without a question, or with a failed report after
     * blockedLimit blocked reports with questions in a row (section 4.6).
     */
    function finishTurn(request: string, end: TurnEnd) {
      const record = state.record()
      if (record.turns.find((turn) => turn.request === request)?.done !== false) return
      const turns = record.turns.map((turn) => (turn.request === request ? { ...turn, done: true } : turn))
      const after = (inbox: string[]) => (inbox.length > 0 ? 'running' : 'idle')
      if (record.state === 'ended' || !('report' in end)) {
        state.putRecord({ ...record, turns, state: record.state === 'ended' ? 'ended' : after(record.inbox) })
        return
      }
      const given = end.report
      const root = record.parent === null
      const blocked = given.status === 'blocked'
      const answers =
        root && blocked
          ? given.questions.filter((question) => question.level === 'run').map((question) => `The host took the recommendation of ${question.id} ("${question.question}"): ${question.recommendation}`)
          : []
      const inbox = [...record.inbox, ...answers]
      let next: UnitRecord = {
        ...record,
        turns,
        state: after(inbox),
        reports: [...record.reports, given],
        inbox,
        asked: blocked ? given.questions.filter((question) => question.level === 'user').map((question) => question.id) : [],
      }
      if (root) {
        const count = blocked && given.questions.length > 0 ? (record.blocked ?? 0) + 1 : 0
        next = { ...next, blocked: count }
        if (count >= blockedLimit) {
          const failed: UnitReport = {
            status: 'failed',
            summary: `the root reported blocked ${blockedLimit} times in a row, and nothing changed between these reports. The last reason: ${given.summary}`,
            questions: [],
          }
          next = { ...next, state: 'idle', reports: [...next.reports, failed], inbox: [], asked: [], end: failed }
        } else if (count === 0) next = { ...next, end: given }
      }
      state.putRecord(next)
      sendReport(next)
    }

    /** The live status of the turn of the unit, for example in the terminal of a host on Node. */
    const show = (record: UnitRecord, message: string) => services.deps.status?.part(host.id, { state: 'working', title: `${host.id} ${record.unit.kind}`, message })

    /** Runs one turn. A turn that ends with an error is a failed report, except for the root and a pause. */
    async function runOne(turn: TurnRecord) {
      let end: TurnEnd
      const controller = new AbortController()
      aborts.set(host.id, controller)
      let hand: ReturnType<typeof turnHand> | undefined
      try {
        const record = state.record()
        show(record, `turn ${record.turns.length}`)
        // The nudge of runTurn names the tool that ends the turn.
        const tool = isManager(record) && manager.waits(host) ? 'wait_reports' : 'report'
        const spec = await specOf(record, tree => {
          if (services.input.hands && services.deps.openHand && isManager(record))
            hand = turnHand(record.unit.kind, services.deps.openHand, tree, controller.signal)
        })
        if (hand) Object.assign(spec.tools, hand.tools)
        end = await (services.deps.turn ?? runTurn)<TurnEnd>(services.host, spec, turn.prompt, tool, {
          request: turn.request,
          key: endKey(host.id, turn.request),
          signal: controller.signal,
        })
      } catch (error) {
        if (error instanceof PausedError) throw error
        if (state.record().state === 'ended') end = { wait: true }
        else if (host.id === rootId) throw error
        else {
          services.host.log(`${host.id}: the turn ended with an error: ${firstLine(error)}`)
          end = { report: { status: 'failed', summary: `the turn ended with an error: ${firstLine(error)}`, questions: [] } }
        }
      } finally {
        aborts.delete(host.id)
        await hand?.close()
        services.deps.status?.part(host.id, null)
      }
      finishTurn(turn.request, end)
    }

    // Tools

    /** The tools of one turn. They run one at a time, so that two calls in one cell never see the same siblings. */
    function toolsOf(record: UnitRecord): HostTools {
      const kind = record.unit.kind
      const list: UnitTool[] = kind === 'build' ? [checks.runOracleTool, report] : [...(kind === 'program' ? [program.runProgramTool] : []), ...manager.tools(kind), report]
      let chain: Promise<unknown> = Promise.resolve()
      const serial = <T>(run: () => Promise<T>): Promise<T> => {
        const next = chain.then(run)
        chain = next.catch(() => {})
        return next
      }
      const call = async (tool: UnitTool, input: Record<string, unknown>, info: Contracts.ToolCallContext) => {
        try {
          if (tool.direction && info.subagent) throw new Error('only the agent of the unit calls this tool, not its subagents (SD14)')
          const current = state.record()
          if (current.state === 'ended') throw new Error(`the manager of ${host.id} ${current.ended === 'replaced' ? 'replaced' : 'cancelled'} it. Stop your work`)
          show(current, tool.name)
          const result = await tool.call(host, current, input)
          if (host.id === rootId && changeTools.has(tool.name) && (state.record().blocked ?? 0) > 0) state.update((now) => ({ ...now, blocked: 0 }))
          const line = prompts.callLine(tool.name, input, result)
          if (line) {
            services.host.log(`${host.id}: ${line}`)
            show(current, line)
          }
          return result
        } catch (error) {
          services.host.log(`${host.id}: the host refused ${tool.name}: ${firstLine(error)}`)
          throw error
        }
      }
      const isObject = (input: unknown): input is Record<string, unknown> => input !== null && typeof input === 'object' && !Array.isArray(input)
      return Object.fromEntries(
        list.map((tool) => [
          tool.name,
          {
            definition: prompts.toolDefinitions[tool.name],
            call: (input: unknown, info: Contracts.ToolCallContext) => serial(() => call(tool, isObject(input) ? input : {}, info)),
          },
        ]),
      )
    }

    // Workspaces

    /** A new workspace for each turn, on the overlay of the unit in its ledger, so the unit keeps its changes. Its writes stop when the unit ends. */
    function workspaceOf(record: UnitRecord, attach: (tree: FileSystem.FileSystem) => void): Promise<Contracts.WorkspaceHost> {
      const { unit } = record
      const { input, deps } = services
      const writable = (allow: (path: string) => boolean) => (path: string) => state.record().state !== 'ended' && !services.rails.isStrict(path) && allow(path)
      const protect = (path: string) => isProtected(input.config, path)
      const below = checks.layered(services, state.layers())
      const own: OverlayState = { get: state.overlay, set: state.setOverlay }
      let repo: FileSystem.FileSystem
      if (unit.kind === 'program') {
        // The agent reads the output of its last run on the layers, and writes only its script.
        let cache: { number: number; overlay: Overlay } = { number: 0, overlay: {} }
        const output = () => {
          const run = state.programRun()
          if (run && run.number !== cache.number) cache = { number: run.number, overlay: program.outputOf(run) }
          return cache.overlay
        }
        const view = overlayFileSystem(below, deps.blobs, { get: output, set: () => {} })
        const script: OverlayState = { get: state.script, set: state.setScript }
        repo = allowFiles(guard(overlayFileSystem(view, deps.blobs, script), protect), writable((path) => path.startsWith(`${programDir}/`)))
      } else if (unit.kind === 'plan') {
        // After its first start, a plan writes only its frozen files, in its draft on its overlay (section 4.6).
        const frozen = () => state.record().frozen
        const draft: OverlayState = {
          get: () => (frozen() === null ? own.get() : { ...own.get(), ...state.draft() }),
          set: (overlay) => {
            if (frozen() === null) return own.set(overlay)
            const base = own.get()
            const removed = Object.keys(base).filter((path) => !(path in overlay))
            state.setDraft({
              ...Object.fromEntries(Object.entries(overlay).filter(([path, entry]) => !checks.sameEntry(base[path], entry))),
              ...Object.fromEntries(removed.map((path) => [path, null])),
            })
          },
        }
        const allow = (path: string) => {
          const files = frozen()
          return files === null ? unit.scope.includes('') || inScope(path, unit.scope) : files.includes(path)
        }
        repo = allowFiles(guard(overlayFileSystem(below, deps.blobs, draft), protect), writable(allow))
      } else {
        repo = allowFiles(guard(overlayFileSystem(below, deps.blobs, own), protect), writable((path) => inScope(path, unit.scope)))
      }
      const commands = { '/oracle-commands.txt': prompts.oracleCommandList(input.config) }
      const review: Record<string, string> =
        record.parent === null ? { '/ask.md': input.ask, ...commands } : { '/ask.md': input.ask, '/unit.md': prompts.unitText(record), ...(isManager(record) ? commands : {}) }
      attach(repo)
      return createWorkspace({ repo, review, guides: deps.guides.mounts })
    }

    async function specOf(record: UnitRecord, attach: (tree: FileSystem.FileSystem) => void): Promise<AgentSpec> {
      const role = record.parent === null ? swarmRoles.root : swarmRoles[record.unit.kind]
      const model: ModelChoice = record.parent === null ? services.input.models.root : { provider: providerOf(record.unit.model), model: record.unit.model, thinking: 'high' }
      return {
        id: record.unit.id,
        ...model,
        instructions: instructions(role, { read: services.deps.guides.read, stackGuides: services.stackGuides }),
        tools: toolsOf(record),
        workspace: await workspaceOf(record, attach),
        subagents: role.subagents,
        turnMs: role.turnMs,
      }
    }

    return {
      receive,
      async wake() {
        if (!state.has()) return
        for (let turn = nextTurn(); turn; turn = nextTurn()) await runOne(turn)
        status()
      },
    }
  }
}
