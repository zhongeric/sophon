import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { dispatcher, MissingCredentialError } from '../src/core/providers.ts'
import { credential } from '../src/node/credentials.ts'

const request = (endpoint: string, headers: [string, string][] = []) => ({
  body: new Uint8Array(),
  endpoint,
  headers,
  length: 0,
  method: 'POST',
  origin: null,
  provider: 'claude' as const,
  subagent: null,
})

test('keys come from the environment, and a missing key stops the run', () => {
  assert.deepEqual(credential('claude', { env: { ANTHROPIC_API_KEY: 'k' } }).headers(), [['x-api-key', 'k']])
  assert.deepEqual(credential('codex', { env: { OPENAI_API_KEY: 'o' } }).headers(), [['authorization', 'Bearer o']])
  assert.throws(() => credential('codex', { env: {} }), MissingCredentialError)
})

test('the plan login is read from nc, and an expired one stops the run', () => {
  const home = mkdtempSync(join(tmpdir(), 'factory-nc-'))
  const save = (expires_at: number) =>
    writeFileSync(join(home, 'claude.json'), JSON.stringify({ claude: { revision: 1, payload: JSON.stringify({ state: { kind: 'Ready', token: { access: 'tok', expires_at } } }) } }))
  save(Date.now() + 3_600_000)
  const plan = credential('claude', { claudePlan: true, env: { NANOCODE_HOME: home } })
  assert.equal(plan.subscription, true)
  assert.deepEqual(plan.headers(), [['authorization', 'Bearer tok'], ['anthropic-beta', 'oauth-2025-04-20']])
  save(Date.now())
  assert.throws(() => plan.headers(), /expired/)
})

test('dispatch signs only requests to the credential origin', async () => {
  const sent: { url: string; headers: [string, string][] }[] = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent.push({ url, headers: init.headers as [string, string][] })
    return new Response('ok')
  }) as typeof fetch
  try {
    const dispatch = dispatcher({ claude: { endpoint: 'https://api.anthropic.com/v1/messages', subscription: false, headers: () => [['anthropic-beta', 'oauth'], ['x-api-key', 'k']] } }, 'claude')
    const timing = {} as never
    await dispatch(request('https://api.anthropic.com/v1/messages', [['anthropic-beta', 'context-1']]), new AbortController().signal, timing)
    assert.deepEqual(sent[0]?.headers, [['anthropic-beta', 'context-1,oauth'], ['x-api-key', 'k']])
    await assert.rejects(dispatch(request('https://evil.example.com/v1/messages'), new AbortController().signal, timing), /refusing to sign/)
    assert.equal(sent.length, 1)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('dispatch sends a stream body as its bytes', async () => {
  let sent: BodyInit | null | undefined
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    sent = init.body
    return new Response('ok')
  }) as typeof fetch
  try {
    const dispatch = dispatcher({ claude: { endpoint: 'https://api.anthropic.com/v1/messages', subscription: false, headers: () => [] } }, 'claude')
    const bytes = new TextEncoder().encode('{"model":"claude-opus-5-5"}')
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 5))
        controller.enqueue(bytes.subarray(5))
        controller.close()
      },
    })
    await dispatch({ ...request('https://api.anthropic.com/v1/messages'), body, length: bytes.length }, new AbortController().signal, {} as never)
    assert.ok(sent instanceof ArrayBuffer)
    assert.equal(new TextDecoder().decode(sent), '{"model":"claude-opus-5-5"}')
  } finally {
    globalThis.fetch = realFetch
  }
})
