import assert from 'node:assert/strict'
import type { ChildProcess } from 'node:child_process'
import { channel } from 'node:diagnostics_channel'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { search } from '../src/core/research-relay.ts'
import { optimize } from '../src/node/optimize.ts'
import { execute, project } from '../src/node/optimizer-input.ts'
import { store, withStore, type Store } from '../src/node/optimizer-state.ts'
import { proposeWithAgent } from '../src/node/relay-agent.ts'
import { credentials } from './support/fixture.ts'
import { scriptedDispatch } from './support/scripted-model.ts'
import { tempDir } from './support/temp.ts'

test('the agent deadline stops an active screen and waits for child cleanup', async t => {
  const dir = join(tempDir(t, 'relay-deadline-'), 'project')
  await optimize(['init', dir])
  const p = project(dir)
  p.programs.screen = 'setInterval(() => {}, 1000)'
  p.timeoutMs = 3000
  const deadline = new AbortController()
  const children: ChildProcess[] = []
  let closed = false
  const events = channel('child_process')
  const observe = (message: unknown) => {
    const child = (message as { process: ChildProcess }).process
    children.push(child)
    child.once('spawn', () => deadline.abort())
    child.once('close', () => { closed = true })
  }
  events.subscribe(observe)
  t.after(() => { events.unsubscribe(observe) })
  await assert.rejects(execute(p, 'screen', {}, deadline.signal), /cancelled by the agent deadline/)
  assert.ok(closed)
  assert.equal(children[0]!.signalCode, 'SIGKILL')
  assert.equal(existsSync(children[0]!.spawnargs.at(-1)!), false)
  await assert.rejects(execute(p, 'screen', {}, deadline.signal), /abort/i)
  assert.equal(children.length, 1)
})

test('the first reservation and the run commit together before dispatch', async t => {
  const dir = join(tempDir(t, 'relay-recovery-'), 'project')
  await optimize(['init', dir])
  const p = project(dir)
  let proposals = 0
  let checks = 0
  const submit = (state: Store) => search(p.plan, {
    async propose() {
      proposals++
      return { artifact: state.saveArtifact('candidate') }
    },
    async screen() { return 100 },
    async confirm() {
      checks++
      return [100, 100]
    },
  }, state.bases, {
    identity: state.identity,
    load: async () => state.checkpoint(),
    save: async snapshot => state.save(snapshot),
  })
  await withStore(dir, 'new', async db => {
    const state = await store(db, p, async () => 1)
    db.exec("CREATE TEMP TRIGGER outage BEFORE INSERT ON checkpoint BEGIN SELECT RAISE(ABORT, 'offline'); END")
    await assert.rejects(submit(state), /offline/)
    assert.equal(proposals, 0)
    assert.equal(db.prepare('SELECT id FROM run').get(), undefined)
    assert.equal(db.prepare('SELECT id FROM checkpoint').get(), undefined)
  })
  await withStore(dir, 'new', async db => {
    const result = await submit(await store(db, p, async () => 1))
    assert.ok(result.verified)
    assert.equal(checks, 2)
    db.exec('DELETE FROM checkpoint')
  })
  await assert.rejects(optimize(['resume', dir]), /missing checkpoint/)
  await assert.rejects(optimize(['run', dir]), /already exists/)
})

test('a missing response makes the total unknown even if earlier calls were priced', async t => {
  const before = process.env.MODEL_PRICES
  t.after(() => {
    if (before === undefined) delete process.env.MODEL_PRICES
    else process.env.MODEL_PRICES = before
  })
  const model = 'claude-opus-5-5'
  process.env.MODEL_PRICES = JSON.stringify({ [model]: { input: 1, output: 1, cached_input: 1, cache_write: 1 } })
  const options = {
    model, maxTurns: 2, maxBytes: 64, timeoutMs: 30000, signal: new AbortController().signal,
    wave: 0, slot: 0, base: 'initial', target: 50, goal: 'Minimize duration.',
  }
  const credential = credentials.claude!
  const first = { cell: 'text(1)' }
  await assert.rejects(proposeWithAgent(options, {
    credential,
    dispatch: scriptedDispatch(turn => {
      if (turn.output) throw new Error('lost response')
      return first
    }, []),
  }), (error: any) => {
    assert.equal(error.usage.calls, 2)
    assert.ok(error.usage.tokens.output > 0)
    assert.equal(error.usage.unpriced, true)
    assert.equal(error.usd, undefined)
    return true
  })
  const complete = await proposeWithAgent(options, {
    credential,
    dispatch: scriptedDispatch(turn => turn.output ? { text: 'done' } : {
      cell: "text(await tools.submit_candidate({artifact:'complete'}))",
    }, []),
  })
  assert.equal(complete.usage.calls, 2)
  assert.equal(complete.usage.unpriced, false)
  assert.ok(complete.usd! > 0)
})
