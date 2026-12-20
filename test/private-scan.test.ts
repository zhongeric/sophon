import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, linkSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import type { ScanBoxes } from '../src/core/fanout.ts'
import { SetupFailed } from '../src/core/setup-check.ts'
import { sweepEgressHandler } from '../src/core/sweep-egress.ts'
import { privateScanArgs, privateScanBoxes, privateScanOutput } from '../src/node/private-scan.ts'
import { privateSweep } from '../src/node/private-sweep.ts'
import { memoryArtifacts } from './support/artifacts.ts'
import { tempDir } from './support/temp.ts'

const config = { stack: 'node', checks: {}, setup: 'export OFFLINE=yes', env: ['HOSTNAME'] }
const slot = 'pool/1'
const unit = { command: 'true', inputs: [], timeoutMs: 30_000 }
const image = 'node:22-bookworm-slim'

function fixture(calls: string[], limit: () => Promise<void> = async () => {}) {
  return sweepEgressHandler({
    egress: { hosts: ['archive.example.org'], web_search: false },
    host: {
      secret: () => undefined,
      artifacts: memoryArtifacts(),
      lock: { locked: url => url.includes('/holdout'), pending: () => [], unlock: () => {} },
      fetch: async input => {
        calls.push(String(input))
        return new Response('rows')
      },
    },
    log() {},
    limit,
  })
}

test('private scans reject unsafe requests and symlinks before reading host paths', async t => {
  const dir = tempDir(t, 'scan-')
  const boxes = privateScanBoxes(dir, config)
  await assert.rejects(boxes.start('../pool', unit), SetupFailed)
  await assert.rejects(boxes.start(slot, { ...unit, egress: true }), SetupFailed)
  await assert.rejects(boxes.read(slot, 'missing'), /no closed/)
  assert.deepEqual(await boxes.poll(slot), { state: 'missing' })
  writeFileSync(join(dir, 'file'), 'ok')
  assert.equal(Buffer.from(privateScanOutput(dir, 'file')).toString(), 'ok')
  symlinkSync(dir, join(dir, 'link'))
  assert.throws(() => privateScanOutput(dir, 'link/file'), /symlink/)
  linkSync(join(dir, 'file'), join(dir, 'other'))
  for (const path of ['../file', '/etc/passwd', 'other']) assert.throws(() => privateScanOutput(dir, path))
})

test('the Docker arguments isolate even a fetch, with only a per-unit directory and a fixed socket', t => {
  if (process.platform !== 'linux' || !process.getuid?.()) {
    assert.throws(() => privateScanArgs('test', '/work', image), SetupFailed)
    return
  }
  const dir = tempDir(t, 'scan-')
  const args = privateScanArgs('unit', dir, image, '/tmp/fixture.sock')
  for (const flag of ['--read-only', '--network=none', '--pull=never', '--cap-drop=ALL', '--security-opt=no-new-privileges']) assert.ok(args.includes(flag))
  assert.deepEqual(args.filter(x => x.startsWith('type=')), ['type=bind,src=' + dir + ',dst=/work', 'type=bind,src=/tmp/fixture.sock,dst=/scan.sock,readonly'])
  assert.equal(privateScanArgs('unit', dir, image).filter(x => x === '--mount').length, 1)
  assert.throws(() => privateScanArgs('unit', dir + ',src=/etc', image), SetupFailed)
  assert.throws(() => privateScanArgs('unit', dir, '--privileged'), SetupFailed)
})

test('direct socket clients require a token and pass the sweep policy including the holdout lock', async () => {
  const calls: string[] = []
  const gate = await privateSweep(fixture(calls))
  const get = (path: string) => new Promise<number | undefined>((done, fail) => {
    request({ socketPath: gate.socket, path }, response => {
      response.resume()
      done(response.statusCode)
    }).on('error', fail).end()
  })
  try {
    assert.equal(await get('/archive.example.org/open'), 403)
    assert.equal(await get(gate.prefix + '/other.example.org/open'), 403)
    assert.equal(await get(gate.prefix + '/archive.example.org/holdout'), 403)
    assert.equal(await get(gate.prefix + '/archive.example.org/open?x=2'), 200)
    assert.deepEqual(calls, ['https://archive.example.org/open?x=2'])
  } finally {
    await gate.close()
  }
  assert.equal(existsSync(gate.socket), false)
})

test('a rejected image leaves no open socket or staged files', async t => {
  const dir = tempDir(t, 'reject-')
  const boxes = privateScanBoxes(dir, config, { image: '--privileged', egress: fixture([]) })
  const original = process.env.TMPDIR
  process.env.TMPDIR = dir
  try {
    await assert.rejects(boxes.start(slot, { ...unit, egress: true }), SetupFailed)
    assert.deepEqual(readdirSync(dir), [])
  } finally {
    if (original === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = original
  }
})

test('closing the private socket cancels a request queued at the sweep rate limiter', { timeout: 30_000 }, async () => {
  const calls: string[] = []
  let queued!: () => void
  let resume!: () => void
  const waiting = new Promise<void>(done => { queued = done })
  const pause = new Promise<void>(done => { resume = done })
  const handler = fixture(calls, () => {
    queued()
    return pause
  })
  let finished!: () => void
  const complete = new Promise<void>(done => { finished = done })
  const gate = await privateSweep(input => handler(input).finally(finished))
  const client = request({ socketPath: gate.socket, path: gate.prefix + '/archive.example.org/open' })
  client.on('error', () => {}) // The host closes the socket while the client waits.
  client.end()
  await waiting
  await gate.close()
  resume()
  await complete
  assert.deepEqual(calls, [])
})

async function finish(boxes: ScanBoxes) {
  for (let i = 0; i < 1200; i++) {
    const status = await boxes.poll(slot)
    if (status.state === 'done') return status.result
    await delay(50)
  }
  throw new Error('private scan did not finish')
}

test('Docker isolates private units, routes only authorized fetches, expires and removes jobs', {
  skip: !process.env.CI && process.env.SOPHON_TEST_DOCKER !== '1',
  timeout: 300_000,
}, async t => {
  if (process.env.CI) {
    try {
      execFileSync('docker', ['image', 'inspect', image], { stdio: 'ignore', timeout: 15_000 })
    } catch {
      execFileSync('docker', ['pull', image], { stdio: 'ignore', timeout: 120_000 })
    }
  }
  const calls: string[] = []
  const dir = tempDir(t, 'scan-')
  const boxes = privateScanBoxes(dir, config, { image, egress: fixture(calls) })
  t.after(async () => boxes.release?.())
  const command = `set -e
    test "$OFFLINE" = yes
    test -z "$AGENT_FACTORY_EGRESS"
    test ! -e /scan.sock
    test ! -e /var/run/docker.sock
    node -e "require('node:assert/strict').deepEqual(Object.keys(require('node:os').networkInterfaces()), ['lo'])"
    cp seed data
    ln -s /etc/passwd link
  `
  await boxes.start(slot, { ...unit, command, inputs: [{ path: 'seed', data: Buffer.from('trial') }] })
  const pure = await finish(boxes)
  assert.equal(pure.exit_code, 0, pure.output)
  assert.equal(Buffer.from(await boxes.read(slot, 'data')).toString(), 'trial')
  await assert.rejects(boxes.read(slot, 'link'), /symlink/)
  const fetch = `test ! -e seed && node --input-type=module -e '
    const url = process.env.AGENT_FACTORY_EGRESS
    const denied = await fetch(url + "/archive.example.org/holdout")
    if (denied.status !== 403) process.exit(1)
    console.log(await (await fetch(url + "/archive.example.org/open")).text())
  '`
  await boxes.start(slot, { ...unit, command: fetch, egress: true })
  const fetched = await finish(boxes)
  assert.equal(fetched.exit_code, 0, fetched.output)
  assert.equal(fetched.output.trim(), 'rows')
  assert.deepEqual(calls, ['https://archive.example.org/open'])
  await boxes.start(slot, { ...unit, command: 'sleep 30', timeoutMs: 150 })
  assert.equal((await finish(boxes)).exit_code, null)
  await boxes.release?.()
  assert.deepEqual(readdirSync(dir), [])
  const failed = privateScanBoxes(dir, { ...config, setup: 'false' }, { image })
  await assert.rejects(failed.start(slot, unit), SetupFailed)
  assert.deepEqual(readdirSync(dir), [])
})
