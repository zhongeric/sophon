import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PausedError } from '../src/core/questions.ts'
import { ServiceUnavailable, unavailableText, unavailableWaitMs, unavailableWindowMs, untilAvailable } from '../src/core/unavailable.ts'

/** A clock that each wait moves, and the waits and log lines of untilAvailable. */
function waiting() {
  const clock = { now: 0 }
  const waits: number[] = []
  const lines: string[] = []
  const options = { wait: async (ms: number) => void (waits.push(ms), (clock.now += ms)), now: () => clock.now, log: (line: string) => void lines.push(line) }
  return { clock, waits, lines, options }
}

test('unavailable: a run that throws ServiceUnavailable runs again after the wait, and gives its result (RD11)', async () => {
  const { waits, lines, options } = waiting()
  let calls = 0
  const result = await untilAvailable(async () => {
    calls += 1
    if (calls < 3) throw new ServiceUnavailable(unavailableText('fetch', 'error: IRSA timed out after 3 attempts'))
    return 'done'
  }, options)
  assert.equal(result, 'done')
  assert.deepEqual(waits, [unavailableWaitMs, unavailableWaitMs])
  assert.equal(lines[0], 'fetch exited with code 75: a service that it needs did not answer (error: IRSA timed out after 3 attempts). The run tries again in 10 minutes.')
})

test('unavailable: another error goes to the caller at once, and ServiceUnavailable is a pause', async () => {
  const { waits, options } = waiting()
  await assert.rejects(untilAvailable(async () => Promise.reject(new Error('boom')), options), /boom/)
  await assert.rejects(untilAvailable(async () => Promise.reject(new PausedError('waiting for answers')), options), /waiting for answers/)
  assert.deepEqual(waits, [])
  assert.ok(new ServiceUnavailable('x') instanceof PausedError)
})

test('unavailable: after the window, the last ServiceUnavailable goes to the caller, so that the host pauses the run', async () => {
  const { clock, waits, options } = waiting()
  await assert.rejects(
    untilAvailable(async () => Promise.reject(new ServiceUnavailable('plan exited with code 75')), options),
    (error) => error instanceof ServiceUnavailable,
  )
  assert.ok(clock.now <= unavailableWindowMs)
  assert.equal(waits.length, unavailableWindowMs / unavailableWaitMs)
})
