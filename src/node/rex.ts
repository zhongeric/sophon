/**
 * Questions of a run in Rex (https://www.superlogical.com/rex/docs/customize/custom-ui): the action
 * agent_factory_answer of scripts/rex/agent-factory.lua asks each question in the command palette of each Rex app
 * that connects to the server of the terminal, also on a phone.
 */
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { parseAnswers, type Answer, type Channel } from '../core/questions.ts'

/** The action of scripts/rex/agent-factory.lua that asks one question. */
export const answerAction = 'agent_factory_answer'

/** The input of the action. */
export type RexQuestion = { title: string; question: string; why: string; options: string[]; recommendation: string }

/**
 * The result of the action: the letter of an option or the text that the user typed. Else the reason that Rex gives
 * (timeout, cancelled, no_client, unsupported, busy or failed), or the error of the rex CLI.
 */
export type RexAnswer = { answer: string } | { reason: string }

export type RexAsk = (question: RexQuestion) => Promise<RexAnswer>

/** The prompt of Rex waits at most one hour. The CLI waits a bit longer, so that the action gives the timeout. */
const cliTimeout = '65m'

/** Asks with the rex CLI of the terminal, which Rex puts in REX_BIN_DIR. */
export function rexAsk(env: NodeJS.ProcessEnv = process.env): RexAsk {
  const rex = env.REX_BIN_DIR ? join(env.REX_BIN_DIR, 'rex') : 'rex'
  return (question) =>
    new Promise((resolve) => {
      const child = execFile(rex, ['do', answerAction, '--args', '-', '--timeout', cliTimeout], { env, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) return resolve({ reason: `rex: ${(stderr || error.message).trim().split('\n')[0]}` })
        resolve(rexResult(stdout))
      })
      // rex can exit before it reads stdin. Its exit status reports the failure, so a broken pipe here is not an error.
      child.stdin?.on('error', () => {})
      child.stdin?.end(JSON.stringify(question))
    })
}

/** The result that the action prints as JSON. */
export function rexResult(text: string): RexAnswer {
  try {
    const value: unknown = JSON.parse(text)
    if (typeof value === 'object' && value !== null) {
      if ('answer' in value && typeof value.answer === 'string') return { answer: value.answer }
      if ('reason' in value && typeof value.reason === 'string') return { reason: value.reason }
    }
  } catch {
    // The reason below says that the output is not the result.
  }
  return { reason: `the action gave no answer: ${text.trim().slice(0, 200)}` }
}

/** The reasons after which Rex can ask again: nobody answered in the hour, or another prompt was open. */
const again = new Set(['timeout', 'busy'])

/**
 * Asks each question in Rex. After another reason, for example a user who cancels the prompt or a Rex without the
 * action, that question and the questions after it go to `fallback`, which also posts the batch.
 */
export function rexChannel(fallback: Channel, ask: RexAsk, wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms))): Channel {
  return {
    ...fallback,
    async answers(posted, questions) {
      const answers: Answer[] = []
      for (const [index, question] of questions.entries()) {
        const input = { title: `${question.id} of ${posted.batch}`, question: question.question, why: question.why, options: question.options, recommendation: question.recommendation }
        let result = await ask(input)
        while ('reason' in result && again.has(result.reason)) {
          if (result.reason === 'busy') await wait(30_000)
          result = await ask(input)
        }
        if ('reason' in result) {
          const rest = await fallback.answers(posted, questions.slice(index))
          return rest && [...answers, ...rest]
        }
        answers.push(...(parseAnswers(`/answer\n${question.id}: ${result.answer}`, [question]) ?? []))
      }
      return answers
    },
    where: (posted) => `the Rex command palette, or ${fallback.where(posted)}`,
  }
}
