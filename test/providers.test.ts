import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { join } from 'node:path'
import { test } from 'node:test'
import { dispatcher, MissingCredentialError } from '../src/core/providers.ts'
import { codexPlanEndpoint, codexSockets, credential } from '../src/node/credentials.ts'
import { tempDir } from './support/temp.ts'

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
  assert.deepEqual(credential('antigravity', { env: { GEMINI_API_KEY: 'g' } }).headers(), [['x-goog-api-key', 'g']])
  assert.throws(() => credential('codex', { env: {} }), MissingCredentialError)
  assert.throws(() => credential('antigravity', { env: { ANTHROPIC_API_KEY: 'k' } }), /Gemini models need GEMINI_API_KEY/)
})

test('the plan login is read from nc, and an expired one stops the run', (t) => {
  const home = tempDir(t, 'factory-nc-')
  const save = (expires_at: number) =>
    writeFileSync(join(home, 'claude.json'), JSON.stringify({ claude: { revision: 1, payload: JSON.stringify({ state: { kind: 'Ready', token: { access: 'tok', expires_at } } }) } }))
  save(Date.now() + 3_600_000)
  const plan = credential('claude', { claudePlan: true, env: { NANOCODE_HOME: home } })
  assert.equal(plan.subscription, true)
  assert.deepEqual(plan.headers(), [['authorization', 'Bearer tok'], ['anthropic-beta', 'oauth-2025-04-20']])
  save(Date.now())
  assert.throws(() => plan.headers(), /expired/)
})

/** A JWT with only an exp claim, in seconds. The host reads the expiry and never checks the signature. */
const jwt = (expMs: number) => `h.${Buffer.from(JSON.stringify({ exp: Math.floor(expMs / 1000) })).toString('base64url')}.s`

test('the Codex plan login is read from the Codex CLI, signs with the ChatGPT account, and an expired one stops the run', (t) => {
  const home = tempDir(t, 'factory-codex-')
  const save = (tokens: Record<string, string>) => writeFileSync(join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, tokens }))
  assert.throws(() => credential('codex', { codexPlan: true, env: { CODEX_HOME: home } }), /no Codex login/)
  save({ access_token: jwt(Date.now() + 3_600_000), account_id: 'acct-1', refresh_token: 'r' })
  const plan = credential('codex', { codexPlan: true, env: { CODEX_HOME: home } })
  assert.equal(plan.subscription, true)
  assert.equal(plan.endpoint, codexPlanEndpoint)
  assert.ok(plan.socket)
  assert.deepEqual(plan.headers(), [['authorization', `Bearer ${jwt(Date.now() + 3_600_000)}`], ['chatgpt-account-id', 'acct-1']])
  // The host reads the file at each request, so a login that the Codex CLI refreshed applies at once.
  save({ access_token: jwt(Date.now()), account_id: 'acct-1' })
  assert.throws(() => plan.headers(), /expired; run codex once/)
  save({ access_token: 'not-a-jwt', account_id: 'acct-1' })
  assert.throws(() => plan.headers(), /expired/)
  save({ access_token: jwt(Date.now() + 3_600_000) })
  assert.throws(() => plan.headers(), /no ChatGPT plan token/)
  // Without the plan, the error names both ways to sign.
  assert.throws(() => credential('codex', { env: {} }), /OPENAI_API_KEY, or --codex-plan/)
})

/** A server that answers each WebSocket upgrade with `status`, and keeps the headers of each upgrade request. */
async function upgradeServer(t: { after(fn: () => void): void }, status: 101 | 401) {
  const requests: IncomingMessage[] = []
  const sockets: Duplex[] = []
  const server = createServer()
  server.on('upgrade', (request, socket: Duplex) => {
    requests.push(request)
    sockets.push(socket)
    if (status === 401) return socket.end('HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n')
    const accept = createHash('sha1').update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  // An upgraded socket leaves the server, so its close does not end it.
  t.after(() => {
    for (const socket of sockets) socket.destroy()
    server.close()
  })
  return { requests, url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/responses` }
}

const socketRequest = { provider: 'codex' as const, headers: [['openai-beta', 'responses_websockets=2026-02-06'], ['authorization', 'Bearer stale']] as [string, string][], origin: null, subagent: null }

test('the Codex plan sockets open the Responses WebSocket with the request headers and the headers of the login', async (t) => {
  const { requests, url } = await upgradeServer(t, 101)
  const sockets = codexSockets(() => [['authorization', 'Bearer fresh'], ['chatgpt-account-id', 'acct-1']], url)
  const handshake = await sockets.open(socketRequest, new AbortController().signal, {} as never)
  assert.equal(handshake.status, 101)
  assert.ok(handshake.socket)
  const headers = requests[0]!.headers
  assert.equal(requests[0]!.url, '/responses')
  assert.equal(headers.authorization, 'Bearer fresh')
  assert.equal(headers['chatgpt-account-id'], 'acct-1')
  assert.equal(headers['openai-beta'], 'responses_websockets=2026-02-06')
})

test('a refused Codex plan socket gives a failed handshake with the reason, and an abort rejects the open', async (t) => {
  const { url } = await upgradeServer(t, 401)
  const sockets = codexSockets(() => [['authorization', 'Bearer x']], url)
  const handshake = await sockets.open(socketRequest, new AbortController().signal, {} as never)
  assert.equal(handshake.status, 502)
  assert.equal(handshake.socket, undefined)
  assert.match(await handshake.text(), /^the WebSocket handshake with ws:\/\/127\.0\.0\.1:\d+\/responses failed: \S/)
  const aborted = new AbortController()
  aborted.abort(new Error('cancelled'))
  await assert.rejects(codexSockets(() => [], 'ws://127.0.0.1:9/responses').open(socketRequest, aborted.signal, {} as never), /cancelled/)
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
