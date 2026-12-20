import assert from 'node:assert/strict'
import { truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Contracts } from 'nanocode-ts'
import { turnHand, type OpenHand } from '../src/core/workflows/swarm/hand.ts'
import { dockerHands, sandboxOptions } from '../src/node/swarm-hand.ts'
import { diskFileSystem } from '../src/node/disk.ts'
import { tempDir } from './support/temp.ts'

const info = { subagent: null } as Contracts.ToolCallContext

test('a manager has a single serial scratch workspace, discarded at turn end and never given to builders or subagents', async t => {
  const tree = diskFileSystem(tempDir(t, 'hand-'))
  const events: string[] = []
  const attach: OpenHand = async copy => {
    assert.equal(copy, tree)
    events.push('opened')
    return {
      async close() { events.push('closed') },
      async run(command) {
        events.push(command)
        await Promise.resolve()
        events.push('done')
        return { exit_code: 0, output: command }
      },
    }
  }
  const signal = new AbortController().signal
  assert.deepEqual(turnHand('build', attach, tree, signal).tools, {})
  const h = turnHand('plan', attach, tree, signal)
  const call = h.tools.run_hand!.call
  await assert.rejects(call({ command: 'test' }, { subagent: {} } as Contracts.ToolCallContext), /only the manager/)
  await assert.rejects(call({ command: ' ' }, info), /command/)
  assert.deepEqual(events, [])
  await Promise.all(['one', 'two'].map(command => call({ command }, info)))
  await h.close()
  await h.close()
  await assert.rejects(call({ command: 'more' }, info), /turn ended/)
  assert.deepEqual(events, ['opened', 'one', 'done', 'two', 'done', 'closed'])
})

test('a program gets at most 12 hand calls and no output after cancellation', async t => {
  const tree = diskFileSystem(tempDir(t, 'hand-'))
  const controller = new AbortController()
  let closed = false
  const h = turnHand('program', async () => ({
    async close() { closed = true },
    async run(command) { return { exit_code: 0, output: command } },
  }), tree, controller.signal)
  const call = () => h.tools.run_hand!.call({ command: 'true' }, info)
  for (let i = 0; i < 12; i++) await call()
  await assert.rejects(call(), /limit/)
  controller.abort()
  await assert.rejects(call(), /turn ended/)
  await h.close()
  assert.ok(closed)
})

test('a hand needs a pinned Docker image and uses no network, volume or credentials', () => {
  assert.throws(() => dockerHands('host', 1), /Docker image ID/)
  const args = sandboxOptions('temp', 'image')
  assert.equal(args[args.indexOf('--network') + 1], 'none')
  assert.equal(args[args.indexOf('--cap-drop') + 1], 'ALL')
  assert.ok(args.includes('--read-only'))
  assert.ok(!args.some(s => ['-v', '--volume', '--mount', '--privileged', '--env-file'].includes(s)))
  assert.deepEqual(args.flatMap((x,i) => x === '-e' ? [args[i+1]] : []), ['HOME=/tmp'])
})

test('refuse a large snapshot before reading it or starting Docker, and release the slot', async t => {
  const dir = tempDir(t, 'oversize-')
  const file = join(dir, 'large')
  writeFileSync(file, '')
  truncateSync(file, 64 * 1024 * 1024)
  const tree = diskFileSystem(dir)
  tree.read = async () => assert.fail('read a large file')
  const open = dockerHands('sha256:' + 'a'.repeat(64), 1)
  for (let i = 0; i < 2; i++) await assert.rejects(open(tree, new AbortController().signal), /snapshot exceeds/)
})
