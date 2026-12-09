import assert from 'node:assert/strict'
import { test } from 'node:test'
import { VastRefused, vastApi } from '../src/node/vast.ts'

type Call = { method: string; url: string; auth: string | null; body: unknown }

/** A fetch that records each call and answers with the response of its method and path, or 404. */
function fakeFetch(responses: Record<string, unknown[]>) {
  const calls: Call[] = []
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    calls.push({ method, url: String(url), auth: new Headers(init?.headers).get('authorization'), body: init?.body ? JSON.parse(String(init.body)) : undefined })
    const answer = responses[`${method} ${url.pathname}`]?.shift()
    if (answer === undefined) return new Response('not found', { status: 404 })
    if (answer instanceof Response) return answer
    return Response.json(answer)
  }) as typeof globalThis.fetch
  return { fetch, calls }
}

test('vast.ai: offers, create, show, label, attach and destroy use the paths and bodies of the vastai CLI with the bearer key', async () => {
  const { fetch, calls } = fakeFetch({
    'POST /api/v0/bundles/': [{ offers: [{ id: 7, dph_total: 0.31, gpu_name: 'RTX 4090' }, { id: 'bad' }, { id: 8 }] }],
    'PUT /api/v0/asks/7/': [{ success: true, new_contract: 4242 }],
    'GET /api/v0/instances/4242/': [{ instances: { id: 4242, actual_status: 'running', label: 'x' } }],
    'PUT /api/v0/instances/4242/': [{ success: true }],
    'POST /api/v0/instances/4242/ssh/': [{ success: true }],
    'DELETE /api/v0/instances/4242/': [{ success: true }],
  })
  const api = vastApi('key-1', { fetch })
  assert.deepEqual(await api.offers({ gpu_name: { eq: 'RTX 4090' } }), [{ id: 7, dph_total: 0.31, gpu_name: 'RTX 4090' }])
  const body = { image: 'img', disk: 40, label: 'l', onstart: 'o', runtype: 'ssh_direc ssh_proxy', env: {} }
  assert.equal(await api.create(7, body), 4242)
  assert.equal((await api.show(4242))?.actual_status, 'running')
  await api.label(4242, 'af-lease run gpu end=1')
  await api.attachSsh(4242, 'ssh-ed25519 AAAA')
  await api.destroy(4242)
  // An instance that is gone: show gives null, and a destroy is not an error.
  assert.equal(await api.show(4242), null)
  await api.destroy(4242)
  assert.ok(calls.every((call) => call.auth === 'Bearer key-1'))
  assert.deepEqual(calls[0]?.body, { gpu_name: { eq: 'RTX 4090' } })
  assert.deepEqual(calls[1]?.body, { client_id: 'me', cancel_unavail: true, ...body })
  assert.equal(new URL(calls[2]?.url ?? '').searchParams.get('owner'), 'me')
  assert.deepEqual(calls[3]?.body, { label: 'af-lease run gpu end=1' })
  assert.deepEqual(calls[4]?.body, { ssh_key: 'ssh-ed25519 AAAA' })
  assert.equal(calls[5]?.method, 'DELETE')
})

const busy = (status: number) => new Response('{"error": "busy"}', { status })

test('vast.ai: list reads each page of API v1, and an error names the status but not the key', async () => {
  const { fetch, calls } = fakeFetch({
    'GET /api/v1/instances/': [{ instances: [{ id: 1 }, { id: 2 }], next_token: 't2' }, { instances: [{ id: 3 }], next_token: null }],
    'PUT /api/v0/asks/9/': [{ success: false, error: 'no_such_ask' }],
    'POST /api/v0/bundles/': [busy(429), busy(429), busy(429), busy(429)],
  })
  const api = vastApi('secret-key', { fetch, wait: async () => {} })
  assert.deepEqual((await api.list()).map((instance) => instance.id), [1, 2, 3])
  assert.equal(new URL(calls[1]?.url ?? '').searchParams.get('after_token'), 't2')
  await assert.rejects(api.create(9, { image: 'i', disk: 1, label: 'l', onstart: 'o', runtype: 'r', env: {} }), (error: unknown) => error instanceof VastRefused && /did not rent the offer 9: .*no_such_ask/.test(error.message))
  await assert.rejects(api.offers({}), (error: unknown) => error instanceof Error && /HTTP 429/.test(error.message) && !error.message.includes('secret-key'))
  assert.equal(calls.filter((call) => call.url.endsWith('/bundles/')).length, 4)
})

test('vast.ai: a busy answer or a lost connection goes again with a pause, but a create goes again only after a 429', async () => {
  const waits: number[] = []
  let lost = 1
  const { fetch, calls } = fakeFetch({
    'GET /api/v0/instances/5/': [busy(503), busy(429), { instances: { id: 5, actual_status: 'running' } }],
    'PUT /api/v0/asks/7/': [busy(429), { success: true, new_contract: 6 }],
    'PUT /api/v0/asks/8/': [busy(504), { success: true, new_contract: 7 }],
    'DELETE /api/v0/instances/5/': [{ success: true }],
  })
  const flaky = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'DELETE' && lost-- > 0) throw new TypeError('fetch failed')
    return fetch(input, init)
  }) as typeof globalThis.fetch
  const api = vastApi('key-1', { fetch: flaky, wait: async (ms) => void waits.push(ms) })
  assert.equal((await api.show(5))?.actual_status, 'running')
  assert.equal(await api.create(7, { image: 'i', disk: 1, label: 'l', onstart: 'o', runtype: 'r', env: {} }), 6)
  // A gateway error can come after the rent, so it is not a refusal.
  await assert.rejects(api.create(8, { image: 'i', disk: 1, label: 'l', onstart: 'o', runtype: 'r', env: {} }), (error: unknown) => !(error instanceof VastRefused) && /PUT \/api\/v0\/asks\/8\/ answered HTTP 504/.test(String(error)))
  await api.destroy(5)
  assert.deepEqual(waits, [2_000, 4_000, 2_000, 2_000])
  assert.equal(calls.filter((call) => call.url.includes('/asks/8/')).length, 1)
})
