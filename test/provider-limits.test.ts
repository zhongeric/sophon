import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { nextRequest, parseProviderLimits } from '../src/core/provider-limits.ts'
import { dispatcher, type Credential } from '../src/core/providers.ts'
import { credential } from '../src/node/credentials.ts'
import { limitedCredential, requestWindow } from '../src/node/provider-limits.ts'
import { tempDir } from './support/temp.ts'

test('SG5 is optional and rejects malformed or unknown request limits without quoting secrets', () => {
  assert.deepEqual(parseProviderLimits(), {})
  assert.deepEqual(parseProviderLimits('{"codex":3,"claude":10,"antigravity":1}'), { codex: 3, claude: 10, antigravity: 1 })
  for (const bad of ['', '[]', 'null', '{"bad":1}', '{"__proto__":4}', '{"claude":0}', '{"codex":1.2}', '{"claude":"do not echo"}']) {
    assert.throws(() => parseProviderLimits(bad), (error: Error) => /SOPHON_PROVIDER_RPM/.test(error.message) && !error.message.includes('do not echo'))
  }
  const auth = credential('claude', { env: { ANTHROPIC_API_KEY: 'unused' } })
  assert.equal(limitedCredential('claude', auth, {}), auth)
})

test('the minute window keeps multiple sends at the same time and handles a smaller cap', () => {
  assert.deepEqual(nextRequest([1000], 1000, 2), { times: [1000, 1000], waitMs: 0 })
  assert.equal(nextRequest([1000, 1000], 60_999, 2).waitMs, 1)
  assert.deepEqual(nextRequest([1000, 1000], 61_000, 2), { times: [61_000], waitMs: 0 })
  assert.equal(nextRequest([4000, 3000, 6000], 6000, 1).waitMs, 60_000)
  assert.throws(() => nextRequest([NaN], 0, 1), /Invalid/)
})

test('processes reserve one shared account atomically and a restart cannot reset it', async t => {
  const directory = tempDir(t, 'sophon-provider-limit-')
  const options = { directory, provider: 'claude' as const, account: 'shared', rpm: 2 }
  const script = [
    "import { writeFileSync } from 'node:fs'",
    'import { requestWindow } from ' + JSON.stringify(new URL('../src/node/provider-limits.ts', import.meta.url).href),
    'const clock = { now: () => 5000 }',
    'writeFileSync(process.argv[1], String(requestWindow(' + JSON.stringify(options) + ', clock).reserve()))',
  ].join('\n')
  const attempts = await Promise.all(Array.from({ length: 4 }, async (_, n) => {
    const file = join(directory, 'result-' + n)
    await promisify(execFile)(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '--eval', script, file])
    return Number(readFileSync(file, 'utf8'))
  }))
  assert.deepEqual(attempts.sort(), [0, 0, 60_000, 60_000])
  const clock = { now: () => 6000, sleep: async () => {} }
  assert.equal(requestWindow(options, clock).reserve(), 59_000)
  assert.equal(requestWindow({ ...options, rpm: 500 }, clock).reserve(), 59_000)
  assert.equal(requestWindow({ ...options, account: 'other' }, clock).reserve(), 0)
  assert.equal(requestWindow({ ...options, provider: 'codex' }, clock).reserve(), 0)
})

test('all model HTTP attempts use the credential window, including retries, and a waiter can abort', async t => {
  const directory = tempDir(t, 'sophon-provider-http-')
  const env = { SOPHON_PROVIDER_RPM: '{"claude":1}', SOPHON_LIMITS_DIR: directory, ANTHROPIC_API_KEY: 'a-private-key' }
  const first = credential('claude', { env })
  const again = credential('claude', { env })
  const dispatch = dispatcher({ claude: first }, 'claude')
  const send = dispatcher({ claude: again }, 'claude')
  const { signal } = new AbortController()
  const request = { provider: null, endpoint: first.endpoint, headers: [], body: new Uint8Array(), method: 'POST', length: 0, origin: null, subagent: null }
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response('retry', { status: 429 }))
  await assert.rejects(dispatch({ ...request, endpoint: 'https://wrong.example.test' }, signal, {} as never), /refusing to sign/)
  const database = join(directory, 'provider-limits.sqlite')
  assert.equal(existsSync(database), false)
  assert.equal((await dispatch(request, signal, {} as never)).status, 429)
  const waiting = new AbortController()
  const retry = send(request, waiting.signal, {} as never)
  waiting.abort()
  await assert.rejects(retry, /abort/i)
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(readFileSync(database).includes('a-private-key'), false)
})

test('each Codex plan send on a reused WebSocket shares capacity with the HTTP path', async t => {
  const env = { SOPHON_PROVIDER_RPM: '{"codex":2}', SOPHON_LIMITS_DIR: tempDir(t, 'sophon-provider-ws-') }
  let now = 5000
  let admissions = 0
  let opened = 0
  const waits: number[] = []
  const auth: Credential = {
    subscription: true, endpoint: 'https://example.test', headers: () => [],
    socket: {
      open: async () => {
        opened++
        throw new Error('unexpected handshake')
      },
      admit: async () => { admissions++ },
    },
  }
  const limited = limitedCredential('codex', auth, env, {
    now: () => now, sleep: async ms => {
      waits.push(ms)
      now += ms
    },
  })
  await limited.admit!(new AbortController().signal)
  await limited.socket!.admit(null, null)
  assert.deepEqual(waits, [])
  await limited.socket!.admit(null, null)
  assert.deepEqual(waits, [60_000])
  assert.equal(opened, 0)
  assert.equal(admissions, 2)
})
