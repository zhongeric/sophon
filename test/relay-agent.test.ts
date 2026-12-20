import assert from 'node:assert/strict'
import { test } from 'node:test'
import { proposeWithAgent } from '../src/node/relay-agent.ts'
import { credentials } from './support/fixture.ts'
import { scriptedDispatch, type Script, type Turn } from './support/scripted-model.ts'

const options = {
  model: 'claude-opus-5-5', maxTurns: 5, maxBytes: 64, timeoutMs: 30000, signal: new AbortController().signal,
  wave: 2, slot: 0, base: 'original', target: 50, goal: 'Minimize total duration.',
}

const model = (script: Script, turns: Turn[] = []) => ({ credential: credentials.claude!, dispatch: scriptedDispatch(script, turns) })

test('a fresh NanoCode agent sees only a parent, a goal and a target, with optional paid screens', async () => {
  const screens: string[] = []
  const turns: Turn[] = []
  const screen = async (file: string) => { screens.push(file); return 52 }
  const result = await proposeWithAgent({ ...options, screen }, model(turn => {
    if (!turn.output) return { cell: `text(await tools.Read({file_path:'/repo/artifact.txt'}))
      text(await tools.screen_candidate({artifact:'try1'}))` }
    if (turn.output.includes('original') && turn.output.includes('52'))
      return { cell: "text(await tools.submit_candidate({artifact:'second-file'}))" }
    return { text: 'done' }
  }, turns))
  assert.equal(result.artifact, 'second-file')
  assert.deepEqual(screens, ['try1'])
  assert.equal(result.usage.calls, turns.length)
  assert.ok(result.usage.tokens.output > 0)
  assert.equal(result.usage.unpriced, result.usd === undefined)
  const fresh: Turn[] = []
  await proposeWithAgent(options, model(turn => turn.output ? { text: 'ok' } : {
    cell: "text(await tools.submit_candidate({artifact:'other'}))",
  }, fresh))
  assert.doesNotMatch(fresh[0]!.request, /second-file|screen_candidate|try1/)
  assert.match(fresh[0]!.request, /target is 50/)
})

test('failed attempts still emit usage and enforce the request cap', async () => {
  const turns: Turn[] = []
  await assert.rejects(proposeWithAgent({ ...options, maxTurns: 2 }, model(() => ({
    cell: "text(await tools.submit_candidate({artifact:'X'.repeat(65)}))",
  }), turns)), (error: any) => error.usage.calls === 2 && /call limit/.test(error.message))
  assert.equal(turns.length, 2)
  await assert.rejects(proposeWithAgent({ ...options, signal: AbortSignal.abort() }), /abort/i)
  await assert.rejects(proposeWithAgent({ ...options, base: 'X'.repeat(65) }), /byte limit/)
})

test('the live proposal can nominate only a registered replay technique', async () => {
  const turns: Turn[] = []
  const output = await proposeWithAgent({ ...options, techniques: ['sort'] }, model(turn => {
    if (!turn.output) return { cell: "text(await tools.submit_candidate({artifact:'bad', technique:'arbitrary'}))" }
    if (turns.length === 2) return { cell: "text(await tools.submit_candidate({artifact:'good', technique:'sort'}))" }
    return { text: 'done' }
  }, turns))
  assert.equal(output.artifact, 'good')
  assert.equal(output.technique, 'sort')
})
