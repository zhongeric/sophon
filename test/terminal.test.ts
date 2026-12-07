import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import type { LiveStatus, StatusReport } from '../src/core/live-status.ts'
import type { Question } from '../src/core/questions.ts'
import { shownChannel } from '../src/node/channels.ts'
import { hostTerminal } from '../src/node/host-terminal.ts'
import { cutBytes, hostCommand, recordId, resumeOptions, terminalResume, terminalStatus, titleOf } from '../src/node/terminal.ts'
import { memoryChannel } from './support/fixture.ts'

/** A TTY that keeps what each write gives. */
function tty(isTTY = true) {
  const writes: string[] = []
  return { writes, output: { isTTY, write: (text: string) => writes.push(text) } }
}

/** The pairs of an OSC report, with the base64 values decoded. */
function pairs(text: string, code: number): Record<string, string> {
  const match = new RegExp(`^\u001b\\]${code};(.*)\u001b\\\\$`).exec(text)
  assert.ok(match, JSON.stringify(text))
  return Object.fromEntries(
    match[1]!.split(':').map((pair) => {
      const [key, value] = [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]
      return [key, ['msg', 'title', 'cwd'].includes(key) ? Buffer.from(value, 'base64').toString() : value]
    }),
  )
}

test('terminal status: the run is the root record with the app and the title, and each part is a record of its own', () => {
  const { writes, output } = tty()
  const status = terminalStatus(output, { title: 'swarm-1' })
  status.run({ state: 'working', message: '3 units: 2 running; spend $1.20' })
  status.part('r.4', { state: 'working', title: 'r.4 build', message: 'run_oracle passes' })
  status.part('questions', { state: 'blocked', kind: 'question', message: 'Q1: Use the frontier?' })
  assert.deepEqual(writes.map((text) => pairs(text, 7501)), [
    { state: 'working', app: 'agent-factory', title: 'swarm-1', msg: '3 units: 2 running; spend $1.20' },
    { state: 'working', id: 'r.4', title: 'r.4 build', msg: 'run_oracle passes' },
    { state: 'blocked', id: 'questions', msg: 'Q1: Use the frontier?', kind: 'question' },
  ])
})

test('terminal status: a removed part clears only its own record, and the end clears each part before the last report', () => {
  const { writes, output } = tty()
  const status = terminalStatus(output)
  status.part('r', { state: 'working' })
  status.part('r.1', { state: 'working' })
  status.part('r', null)
  status.part('r', null)
  status.end({ state: 'done', message: 'READY: PR #3' })
  assert.deepEqual(writes.slice(2).map((text) => pairs(text, 7501)), [
    { state: 'clear', id: 'r' },
    { state: 'clear', id: 'r.1' },
    { state: 'done', app: 'agent-factory', msg: 'READY: PR #3' },
  ])
})

test('terminal status: control characters become spaces, long text is cut, and kind and progress go only with their states', () => {
  const { writes, output } = tty()
  const status = terminalStatus(output)
  status.run({ state: 'working', message: `line one\nline\ttwo\u0007`, progress: 40, kind: 'question' })
  status.run({ state: 'done', message: 'é'.repeat(2000), progress: 100 })
  status.part('a/b#c', { state: 'blocked', kind: 'permission', progress: 101 })
  const [first, second, third] = writes.map((text) => pairs(text, 7501))
  assert.deepEqual(first, { state: 'working', app: 'agent-factory', msg: 'line one line two', progress: '40' })
  assert.ok(Buffer.byteLength(second!.msg!) <= 2048)
  assert.ok(second!.msg!.endsWith('...'))
  assert.equal(second!.progress, undefined)
  assert.deepEqual(third, { state: 'blocked', id: 'a-b-c', kind: 'permission' })
  assert.ok(writes.every((text) => text.length <= 4096))
})

test('terminal status: a stream that is not a TTY gets nothing', () => {
  const { writes, output } = tty(false)
  const status = terminalStatus(output)
  status.run({ state: 'working' })
  status.part('r', { state: 'working' })
  status.end({ state: 'done' })
  assert.deepEqual(writes, [])
})

test('record IDs keep the characters of OSC 7501 and at most 32 of them', () => {
  assert.equal(recordId('r.4.17'), 'r.4.17')
  assert.equal(recordId('zhongeric/sophon#45'), 'zhongeric-sophon-45')
  assert.equal(recordId('x'.repeat(40)).length, 32)
  assert.equal(recordId(''), '-')
})

test('cutBytes keeps whole characters within the byte limit', () => {
  assert.equal(cutBytes('short', 10), 'short')
  const cut = cutBytes('😀'.repeat(10), 12)
  assert.ok(Buffer.byteLength(cut) <= 12)
  assert.equal(cut, '😀😀...')
})

const token = 'abcdefghijklmnopqrstuvwxyz012345'

test('terminal resume: the report has the pid, the time, the command and the directory, and its mac is the SHA-256 of the body and the token', () => {
  const { writes, output } = tty()
  const env: NodeJS.ProcessEnv = { OSC7577_TOKEN: token }
  const resume = terminalResume(output, env, 4242)
  assert.equal(env.OSC7577_TOKEN, undefined)
  const before = Math.floor(Date.now() / 1000)
  resume.report(['node', '/af/src/node/swarm.ts', '--run', 'swarm-1'], '/af')
  resume.clear()
  const [report, clear] = writes
  const body = /^\u001b\]7577;(.*):mac=([0-9a-f]{64})\u001b\\$/.exec(report!)
  assert.ok(body)
  assert.equal(body[2], createHash('sha256').update(`${body[1]}:${token}`).digest('hex'))
  const fields = pairs(report!, 7577)
  assert.equal(fields.pid, '4242')
  assert.ok(Number(fields.time) >= before)
  assert.deepEqual(fields.argv!.split(',').map((value) => Buffer.from(value, 'base64').toString()), ['node', '/af/src/node/swarm.ts', '--run', 'swarm-1'])
  assert.equal(fields.cwd, '/af')
  assert.equal(pairs(clear!, 7577).clear, '1')
})

test('terminal resume: no token, a bad token or no TTY reports nothing, and a command with a control character clears', () => {
  for (const [env, isTTY] of [[{}, true], [{ OSC7577_TOKEN: 'short' }, true], [{ OSC7577_TOKEN: token }, false]] as const) {
    const { writes, output } = tty(isTTY)
    const resume = terminalResume(output, { ...env })
    resume.report(['node', 'x'], '/')
    resume.clear()
    assert.deepEqual(writes, [])
  }
  const { writes, output } = tty()
  terminalResume(output, { OSC7577_TOKEN: token }).report(['node', 'a\nb'], '/')
  assert.equal(pairs(writes[0]!, 7577).clear, '1')
})

test('hostCommand starts node with its options and the absolute path of the script', () => {
  assert.deepEqual(hostCommand(['--run', 'x'], ['/usr/bin/node', 'src/node/swarm.ts'], ['--disable-warning=ExperimentalWarning']), [
    'node',
    '--disable-warning=ExperimentalWarning',
    `${process.cwd()}/src/node/swarm.ts`,
    '--run',
    'x',
  ])
})

test('titleOf gives the first line of an ask without its heading marks, and resumeOptions gives the options that a resume needs', () => {
  assert.equal(titleOf('\n# Beat the frontier\n\nMore text'), 'Beat the frontier')
  assert.equal(Buffer.byteLength(titleOf('x'.repeat(200))), 80)
  assert.deepEqual(resumeOptions({ 'host-machine': true, 'claude-plan': false, slots: '3', ask: 'x' }, ['runs-dir', 'slots', 'claude-plan', 'host-machine']), ['--slots', '3', '--host-machine'])
})

/** A LiveStatus that keeps each report, with the part ID, or null for the run. */
function recorder() {
  const reports: { id: string | null; report: StatusReport | null }[] = []
  const status: LiveStatus = { run: (report) => reports.push({ id: null, report }), part: (id, report) => reports.push({ id, report }), end: (report) => reports.push({ id: null, report }) }
  return { reports, status }
}
const question: Question = { id: 'Q1', question: 'Keep the frontier?', why: 'why', options: ['yes', 'no'], recommendation: 'yes', level: 'user', rule: 'scope' }

test('shown channel: the questions are a blocked part while the run waits, and a notice is a done part', async () => {
  const { reports, status } = recorder()
  const memory = memoryChannel()
  const channel = shownChannel(memory.channel, status)
  const posted = await channel.post('run-1', 'b1', [question])
  assert.equal((await channel.answers(posted, [question]))?.[0]?.answer, 'yes')
  await channel.notice?.('run-1', 'The spend is $25.10, over the budget of $25.')
  assert.deepEqual(reports, [
    { id: 'questions', report: { state: 'blocked', kind: 'question', title: 'questions', message: 'Q1. Keep the frontier?' } },
    { id: 'questions', report: null },
    { id: 'notice', report: { state: 'done', title: 'notice', message: 'The spend is $25.10, over the budget of $25.' } },
  ])
  assert.deepEqual(memory.notices, ['The spend is $25.10, over the budget of $25.'])
})

test('host terminal: start shows the run and reports its resume command, and end clears the resume', () => {
  const { writes, output } = tty()
  const env: NodeJS.ProcessEnv = { OSC7577_TOKEN: token }
  const shown = hostTerminal(output, env)
  assert.equal(env.OSC7577_TOKEN, undefined)
  shown.status.run({ state: 'working', message: 'not shown before start' })
  shown.start('swarm-1: Add sub', ['--run', 'swarm-1'])
  shown.status.part('r', { state: 'working', message: 'turn 1' })
  shown.end({ state: 'done', message: 'READY: https://github.com/acme/app/pull/9' })
  const reports = writes.map((text) => (text.startsWith('\u001b]7501;') ? pairs(text, 7501) : pairs(text, 7577)))
  assert.deepEqual(reports[0], { state: 'working', app: 'agent-factory', title: 'swarm-1: Add sub', msg: 'starting' })
  assert.deepEqual(reports[1]!.argv!.split(',').map((value) => Buffer.from(value, 'base64').toString()).slice(-2), ['--run', 'swarm-1'])
  assert.deepEqual(reports.slice(2), [
    { state: 'working', id: 'r', msg: 'turn 1' },
    { state: 'clear', id: 'r' },
    { state: 'done', app: 'agent-factory', title: 'swarm-1: Add sub', msg: 'READY: https://github.com/acme/app/pull/9' },
    { pid: String(process.pid), time: reports[5]!.time!, clear: '1', mac: reports[5]!.mac! },
  ])
})

test('host terminal: in a Rex terminal the channel asks Rex first, and else it only shows the questions', async () => {
  const plain = hostTerminal(tty(false).output, {})
  assert.equal(plain.channel(memoryChannel().channel).where({ batch: 'b1', ref: 'memory:b1', at: '' }), 'memory:b1')
  const inRex = hostTerminal(tty(false).output, { REX_BLOCK: 'block:1', REX_BIN_DIR: '/nonexistent' })
  const channel = inRex.channel(memoryChannel().channel)
  assert.equal(channel.where({ batch: 'b1', ref: 'memory:b1', at: '' }), 'the Rex command palette, or memory:b1')
  // A rex CLI that does not run gives a reason, so the questions go to the channel of the run.
  assert.equal((await channel.answers({ batch: 'b1', ref: 'memory:b1', at: '' }, [question]))?.[0]?.answer, 'yes')
})
