/**
 * The logic of runObject (S2.5 of docs/specs/swarm-workflow.md): it starts the root, asks each user question of the run
 * one time (section 10.1), sends each answer down to the root, and records the end of the root. It reads and writes
 * only its own ledger, and the asker writes the ledger of the run.
 */
import type { Envelope } from '../../message-types.ts'
import { PausedError } from '../../questions.ts'
import type { UnitFactory } from '../../unit-host.ts'
import type { Unit } from '../../units.ts'
import {
  messageOf,
  rootId,
  runKeys,
  sendMessage,
  summaryMs,
  type Prompts,
  type QuestionBody,
  type ReportBody,
  type SwarmServices,
  type SwarmUnitHost,
  type UnitSummary,
  type UserQuestion,
} from './types.ts'

export function runFactory(parts: { prompts: Pick<Prompts, 'summaryText'> }): UnitFactory<SwarmServices> {
  return (host) => {
    const { ledger } = host
    const queue = () => ledger.get<UserQuestion[]>(runKeys.questions) ?? []

    /** Puts a user question in the queue one time. A question with the same rule and text is the same question (section 10.1). */
    function enqueue({ unit, report, question }: Omit<QuestionBody, 'type'>) {
      const list = queue()
      if (list.some((entry) => entry.askers.some((asker) => asker.unit === unit && asker.report === report && asker.id === question.id))) return
      const { id, ...text } = question
      const asker = { unit, report, id, delivered: false }
      const same = list.find((entry) => entry.question.rule === question.rule && entry.question.question.trim() === question.question.trim())
      if (same) same.askers.push(asker)
      else list.push({ question: text, askers: [asker], batch: null, id: null, answer: null })
      ledger.put(runKeys.questions, list)
    }

    /** The end of the run: done, failed, or blocked without a question. Blocked with questions waits for the answers. */
    function rootReport({ report, index }: ReportBody) {
      if (ledger.get(runKeys.end) !== undefined) return
      if (report.status !== 'blocked' || report.questions.length === 0) {
        ledger.put(runKeys.end, report)
        return
      }
      for (const question of report.questions) if (question.level === 'user') enqueue({ unit: rootId, report: index, question })
    }

    /** The summary line of the root in the log, when it changes, at most one time in each summaryMs (section 6). */
    function logSummary(summary: UnitSummary) {
      const line = `summary: ${parts.prompts.summaryText(summary)}`
      const now = host.clock.now()
      if (line === ledger.get<string>(runKeys.summary) || now < (ledger.get<number>(runKeys.summaryAt) ?? -Infinity) + summaryMs) return
      host.services.host.log(line)
      host.services.deps.status?.run({ state: 'working', message: parts.prompts.summaryText(summary) })
      ledger.put(runKeys.summary, line)
      ledger.put(runKeys.summaryAt, now)
    }

    return {
      receive(envelope: Envelope) {
        const message = messageOf(envelope)
        if (message.type === 'question') enqueue(message)
        else if (message.type === 'report' && envelope.from === rootId) rootReport(message)
        if ((message.type === 'status' || message.type === 'report') && envelope.from === rootId && message.summary) logSummary(message.summary)
      },
      async wake() {
        if (ledger.get(runKeys.started) !== true) start(host)
        if (ledger.get(runKeys.end) !== undefined) return
        try {
          await askUser(host)
          if (ledger.get(runKeys.paused) !== undefined) ledger.put(runKeys.paused, undefined)
        } catch (error) {
          if (error instanceof PausedError) ledger.put(runKeys.paused, error.message)
          throw error
        }
      },
    }
  }
}

function start(host: SwarmUnitHost) {
  const { input } = host.services
  const unit: Unit = { id: rootId, kind: 'plan', task: input.ask, scope: [''], oracle: { commands: [], files: [], base: 'fails' }, model: input.models.root.model }
  sendMessage(host, rootId, { type: 'start', unit, depth: 0, layers: [], overlay: {}, manager: null })
  host.ledger.put(runKeys.started, true)
}

/**
 * Posts the new user questions as one batch, then waits for the answers of each open batch, one batch at a time. Each
 * answer goes to the root as an AnswerBody, one for each asker. A reset between the send and the record gives a unit
 * the answer two times, which does no harm.
 */
async function askUser(host: SwarmUnitHost) {
  const { ledger } = host
  const queue = () => ledger.get<UserQuestion[]>(runKeys.questions) ?? []
  const deliver = () => {
    const list = queue()
    let dirty = false
    for (const entry of list) {
      if (entry.answer === null) continue
      for (const asker of entry.askers) {
        if (asker.delivered) continue
        sendMessage(host, rootId, { type: 'answer', unit: asker.unit, report: asker.report, id: asker.id, question: entry.question.question, answer: entry.answer })
        asker.delivered = true
        dirty = true
      }
    }
    if (dirty) ledger.put(runKeys.questions, list)
  }
  deliver()
  const list = queue()
  if (list.some((entry) => entry.batch === null)) {
    const batch = `swarm-${new Set(list.map((entry) => entry.batch).filter(Boolean)).size + 1}`
    let count = 0
    const next = list.map((entry) => (entry.batch === null ? { ...entry, batch, id: `Q${++count}` } : entry))
    ledger.put(runKeys.questions, next)
    const posted = next.flatMap((entry) => (entry.batch === batch && entry.id !== null ? [{ ...entry.question, id: entry.id }] : []))
    await host.services.questions.post(batch, posted)
  }
  const open = new Set(queue().flatMap((entry) => (entry.answer === null && entry.batch !== null ? [entry.batch] : [])))
  for (const batch of open) {
    const answers = await host.services.questions.wait(batch)
    const answered = queue().map((entry) =>
      entry.batch === batch && entry.answer === null ? { ...entry, answer: answers.find((answer) => answer.id === entry.id)?.answer ?? entry.question.recommendation } : entry,
    )
    ledger.put(runKeys.questions, answered)
    deliver()
  }
}
