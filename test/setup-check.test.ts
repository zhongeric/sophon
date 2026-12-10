import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Machine, RepoConfig } from '../src/core/checks.ts'
import type { ScanBoxes, ScanPoll } from '../src/core/fanout.ts'
import { checkSetups, SetupFailed, setupExit } from '../src/core/setup-check.ts'

const config: RepoConfig = { stack: 'Python', checks: {}, setup: 'sh bin/setup.sh', timeout_ms: 5_000 }

/** A clean checkout whose setup gives `reply`, with the commands it ran. */
function clean(reply: { exit_code: number | null; output: string }) {
  const commands: string[] = []
  const machine: Machine = {
    async run(command) {
      commands.push(command)
      return reply
    },
  }
  return { commands, open: async () => machine }
}

/** Scan boxes whose job ends after one running poll with `exitCode`, with the slots of each start. */
function scan(exitCode: number): { boxes: ScanBoxes; starts: string[] } {
  const starts: string[] = []
  let polls = 0
  const boxes: ScanBoxes = {
    instance: null,
    maxUnitMs: 60_000,
    pollMs: 1,
    egress: true,
    async start(slot, job) {
      starts.push(`${slot} ${job.command} ${job.egress ?? false}`)
      return { job: 'j1' }
    },
    async poll(): Promise<ScanPoll> {
      polls += 1
      return polls === 1 ? { state: 'running' } : { state: 'done', result: { exit_code: exitCode, output: 'numpy==2.4.6 needs Python 3.11\n[host] the setup exited with code 1' } }
    },
    async kill() {},
    async read() {
      return new Uint8Array()
    },
  }
  return { boxes, starts }
}

const wait = async () => {}

test('setup check: a setup that passes on a clean checkout and on a scan box lets the run start (RD12)', async () => {
  const checkout = clean({ exit_code: 0, output: '' })
  const box = scan(0)
  await checkSetups(config, checkout.open, { boxes: box.boxes, slot: 'run-1/setup-check' }, wait)
  assert.deepEqual(checkout.commands, ['sh bin/setup.sh'])
  assert.deepEqual(box.starts, ['run-1/setup-check true true'])
})

test('setup check: a failed setup on a clean checkout stops the run before the scan box, with the end of its output', async () => {
  const checkout = clean({ exit_code: 1, output: 'error: the setup needs Python 3.11, and python3 is Python 3.10.0' })
  const box = scan(0)
  await assert.rejects(
    checkSetups(config, checkout.open, { boxes: box.boxes, slot: 'run-1/setup-check' }, wait),
    (error) =>
      error instanceof SetupFailed &&
      error.message === 'the setup `sh bin/setup.sh` on a clean checkout exited with code 1. Fix the setup of the notebook or of the machine, then resume the run (RD12):\nerror: the setup needs Python 3.11, and python3 is Python 3.10.0',
  )
  assert.deepEqual(box.starts, [])
})

test('setup check: a failed setup on a scan box stops the run, and without a setup nothing runs', async () => {
  const box = scan(setupExit)
  await assert.rejects(
    checkSetups(config, clean({ exit_code: 0, output: '' }).open, { boxes: box.boxes, slot: 'run-1/setup-check' }, wait),
    (error) => error instanceof SetupFailed && /^the setup `sh bin\/setup\.sh` on a scan box failed\./.test(error.message) && error.message.endsWith('[host] the setup exited with code 1'),
  )
  const checkout = clean({ exit_code: 1, output: '' })
  const unused = scan(setupExit)
  await checkSetups({ ...config, setup: undefined }, checkout.open, { boxes: unused.boxes, slot: 'run-1/setup-check' }, wait)
  assert.deepEqual([checkout.commands, unused.starts], [[], []])
})
