import assert from 'node:assert/strict'
import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Question } from '../src/core/questions.ts'
import { rexAsk, rexChannel, rexResult, type RexAnswer, type RexQuestion } from '../src/node/rex.ts'
import { memoryChannel } from './support/fixture.ts'
import { tempDir } from './support/temp.ts'

const question = (id: string, options = ['keep', 'drop']): Question => ({ id, question: `${id}?`, why: 'why', options, recommendation: options[0]!, level: 'user', rule: 'scope' })
const posted = { batch: 'swarm-1', ref: 'memory:swarm-1', at: '' }

/** A RexAsk that gives the next result of `results` for each call, and keeps each question. */
function scripted(results: RexAnswer[]) {
  const asked: RexQuestion[] = []
  return { asked, ask: async (input: RexQuestion) => (asked.push(input), results.shift() ?? { reason: 'failed' }) }
}

test('rex channel: an option letter or typed text from Rex answers each question, and Rex gets the options and the recommendation', async () => {
  const { ask, asked } = scripted([{ answer: 'b' }, { answer: 'only the docs' }])
  const answers = await rexChannel(memoryChannel().channel, ask).answers(posted, [question('Q1'), question('Q2')])
  assert.deepEqual(
    answers?.map(({ id, answer, recommended }) => ({ id, answer, recommended })),
    [
      { id: 'Q1', answer: 'drop', recommended: false },
      { id: 'Q2', answer: 'only the docs', recommended: false },
    ],
  )
  assert.deepEqual(asked[0], { title: 'Q1 of swarm-1', question: 'Q1?', why: 'why', options: ['keep', 'drop'], recommendation: 'keep' })
})

test('rex channel: a timeout asks again, and busy asks again after a wait', async () => {
  const waits: number[] = []
  const { ask, asked } = scripted([{ reason: 'timeout' }, { reason: 'busy' }, { answer: 'a' }])
  const answers = await rexChannel(memoryChannel().channel, ask, async (ms) => void waits.push(ms)).answers(posted, [question('Q1')])
  assert.equal(answers?.[0]?.answer, 'keep')
  assert.equal(asked.length, 3)
  assert.deepEqual(waits, [30_000])
})

test('rex channel: after another reason, that question and the ones after it go to the fallback', async () => {
  const { ask } = scripted([{ answer: 'b' }, { reason: 'cancelled' }])
  const fallback = memoryChannel({ 'swarm-1': '/answer\nQ3: b' })
  const asked: string[] = []
  const answers = await rexChannel({ ...fallback.channel, answers: async (where, questions) => (asked.push(...questions.map((entry) => entry.id)), fallback.channel.answers(where, questions)) }, ask).answers(posted, [
    question('Q1'),
    question('Q2'),
    question('Q3'),
  ])
  assert.deepEqual(asked, ['Q2', 'Q3'])
  assert.deepEqual(answers?.map((answer) => answer.answer), ['drop', 'keep', 'drop'])
  // A fallback without answers pauses the run.
  const paused = rexChannel(memoryChannel({ 'swarm-1': null }).channel, scripted([{ reason: 'no_client' }]).ask)
  assert.equal(await paused.answers(posted, [question('Q1')]), null)
  assert.equal(paused.where(posted), 'the Rex command palette, or memory:swarm-1')
})

test('rex result: the JSON of the action gives an answer or a reason, and other output is a reason', () => {
  assert.deepEqual(rexResult('{"answer":"a"}'), { answer: 'a' })
  assert.deepEqual(rexResult('{"reason":"timeout"}\n'), { reason: 'timeout' })
  assert.match((rexResult('null') as { reason: string }).reason, /^the action gave no answer/)
  assert.match((rexResult('Error: no action') as { reason: string }).reason, /^the action gave no answer: Error: no action/)
})

test('rex ask: the rex CLI of REX_BIN_DIR gets the question as JSON on stdin, and its failure is a reason', async (t) => {
  const bin = tempDir(t, 'rex-bin-')
  const log = join(bin, 'calls')
  writeFileSync(join(bin, 'rex'), `#!/bin/sh\necho "$@" >> ${log}\ncat >> ${log}\nprintf '{"answer":"b"}'\n`)
  chmodSync(join(bin, 'rex'), 0o755)
  const input: RexQuestion = { title: 'Q1 of swarm-1', question: 'Q1?', why: 'why', options: ['a', 'b'], recommendation: 'a' }
  assert.deepEqual(await rexAsk({ ...process.env, REX_BIN_DIR: bin })(input), { answer: 'b' })
  const { readFileSync } = await import('node:fs')
  assert.equal(readFileSync(log, 'utf8'), `do agent_factory_answer --args - --timeout 65m\n${JSON.stringify(input)}`)
  writeFileSync(join(bin, 'rex'), '#!/bin/sh\necho "Error: no action named agent_factory_answer" >&2\nexit 1\n')
  assert.deepEqual(await rexAsk({ ...process.env, REX_BIN_DIR: bin })(input), { reason: 'rex: Error: no action named agent_factory_answer' })
})
