import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { artifactId } from '../src/core/artifacts.ts'
import { treeRevision } from '../src/core/workflows/swarm/evidence.ts'
import { remoteRequest, verifySwarmArtifact } from '../src/node/remote.ts'
import { tempDir } from './support/temp.ts'

const target = 'acme/app#42'
const id = 'run-7'
const path = '/swarm/acme/app/42/run-7'

test('remote swarm defaults to a read, with explicit control over each write', () => {
  assert.deepEqual(remoteRequest('swarm', target, { id }), { method: 'GET', path })
  assert.deepEqual(remoteRequest('swarm', 'https://github.com/acme/app/issues/42', { id, action: 'status' }), { method: 'GET', path })
  assert.deepEqual(remoteRequest('swarm', target, { id, action: 'start' }), { method: 'POST', path, body: '{}' })
  assert.deepEqual(remoteRequest('swarm', target, { id, action: 'start', calls: '1', jobs: '10000', model: 'reviewer' }),
    { method: 'POST', path, body: JSON.stringify({ model: 'reviewer', calls: 1, jobs: 10000 }) })
  for (const action of ['report', 'artifact'])
    assert.deepEqual(remoteRequest('swarm', target, { id, action }), { method: 'GET', path: path + '/' + action })
  for (const action of ['resume', 'cancel'])
    assert.deepEqual(remoteRequest('swarm', target, { id, action }), { method: 'POST', path: path + '/' + action })
})

test('run identity and limits cannot be confused with another route or unsupported budget', () => {
  for (const wrong of ['../x', '', 'a/b', 'a'.repeat(49), 'with spaces', '?id'])
    assert.throws(() => remoteRequest('swarm', target, { id: wrong }), /--id/)
  for (const wrong of ['acme/app#0', 'acme/app#11111111111', 'acme/..#2', 'https://github.com/acme/app/pull/42'])
    assert.throws(() => remoteRequest('swarm', wrong, { id }))
  for (const wrong of ['0', '-1', '1e2', '10001', '1.2', 'NaN', ' 2'])
    assert.throws(() => remoteRequest('swarm', target, { id, action: 'start', jobs: wrong }), /integer/)
  assert.throws(() => remoteRequest('swarm', target, { id, action: 'start', model: ' ' }), /model/)
  assert.throws(() => remoteRequest('swarm', target, { id, action: 'start', budget: '2' }), /budget/)
  assert.throws(() => remoteRequest('swarm', target, { id, calls: '5' }), /calls/)
  assert.throws(() => remoteRequest('swarm', target, { id, action: 'cancel', ship: true }), /ship/)
  assert.throws(() => remoteRequest('swarm', target, { id, action: 'go' }), /unknown swarm/)
  assert.throws(() => remoteRequest('resume', target, { id }), /only swarm/)
})

test('answer takes one private batch from a bounded JSON file and refuses extra fields or IDs', t => {
  const file = join(tempDir(t, 'swarm-answers-'), 'reply.json')
  const answer = () => remoteRequest('swarm', target, { id, action: 'answer', answers: file })
  const valid = { batch: 'swarm-2', answers: { Q1: 'first', Q2: 'second' } }
  writeFileSync(file, JSON.stringify(valid))
  assert.deepEqual(answer(), { method: 'POST', path: path + '/answer', body: JSON.stringify(valid) })
  assert.throws(() => remoteRequest('swarm', target, { id, action: 'artifact', output: file }), /new file/)
  for (const wrong of [
    {}, { ...valid, extra: true }, { ...valid, batch: '' }, { batch: valid.batch, answers: {} },
    { batch: valid.batch, answers: { Q2: 'private answer' } },
    { batch: valid.batch, answers: { Q1: ' ' } }, { batch: valid.batch, answers: { Q1: 'x'.repeat(4097) } },
  ]) {
    writeFileSync(file, JSON.stringify(wrong))
    assert.throws(answer, /complete answers/)
  }
  writeFileSync(file, 'private answer'.repeat(3000))
  assert.throws(answer, /32 KiB/)
})

test('verified downloads bind modes, file bytes, removed paths and the exact original base', async () => {
  const base = '1'.repeat(40)
  const blob = await artifactId(Buffer.from('abc'))
  const layer = { 'test/one': { blob, mode: 0o644, size: 3 }, old: null }
  const revision = await treeRevision(base, [layer])
  const file = { path: 'test/one', mode: 0o644, sha256: blob, base64: 'YWJj' }
  const gone = { path: 'old', remove: true }
  const check = (files: unknown[], ref = base) => verifySwarmArtifact(JSON.stringify({ base: ref, revision, files }))
  await check([file, gone])
  await assert.rejects(check([file, gone], '2'.repeat(40)))
  for (const files of [
    [file], [file, file, gone], [{ ...file, mode: 0o755 }, gone], [{ ...file, path: '../one' }, gone],
    [{ ...file, base64: 'eHl6' }, gone], [{ ...file, base64: 'YWJj!' }, gone], [file, { ...gone, base64: '' }],
  ]) await assert.rejects(check(files), /unverified/)
})

test('the CLI reads a private artifact through the admin route and never writes an unverified response', async t => {
  const dir = tempDir(t, 'swarm-download-')
  const output = join(dir, 'handoff.json')
  const base = 'a'.repeat(40)
  const revision = await treeRevision(base, [{ obsolete: null }])
  const data = { base, revision, files: [{ path: 'obsolete', remove: true }] }
  const download = (artifact: object) => {
    const mock = `
      globalThis.fetch = async (url, init) => {
        if (url !== "https://worker.invalid${path}/artifact" || init.method !== "GET" ||
          init.headers.authorization !== "Bearer mock" || init.redirect !== "error") throw Error("wrong request")
        return Response.json(${JSON.stringify(artifact)})
      }`
    return spawnSync(process.execPath, [
      '--import', 'data:text/javascript,' + encodeURIComponent(mock), fileURLToPath(new URL('../src/node/remote.ts', import.meta.url)),
      'swarm', 'artifact', target, '--id', id, '--output', output,
    ], { encoding: 'utf8', env: { FACTORY_URL: 'https://worker.invalid', ADMIN_TOKEN: 'mock' } })
  }
  assert.equal(download({ ...data, revision: '0'.repeat(64) }).status, 2)
  assert.equal(existsSync(output), false)
  const first = download(data)
  assert.equal(first.status, 0, first.stderr)
  assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), data)
  assert.equal(download(data).status, 2)
  assert.deepEqual(JSON.parse(readFileSync(output, 'utf8')), data)
})
