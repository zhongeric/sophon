import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { privateDockerMachine } from '../src/node/machine.ts'
import { tempDir } from './support/temp.ts'

const docker = async (...args: string[]) => (await promisify(execFile)('docker', args)).stdout.trim()
const image = 'node:22-bookworm-slim'
const available = await docker('version').then(() => true, () => false)
if (process.env.CI && !available) throw new Error('the private machine test needs Docker in CI')
const options = { skip: available ? false : 'Docker is unavailable', timeout: 300_000 }

test('sealing removes setup before exposing data and keeps the evaluator offline and read-only', options, async t => {
  const tree = tempDir(t, 'sophon-private-test-')
  const list = () => docker('ps', '-aq', '--no-trunc', '--filter', 'label=agent-factory.tree=' + tree)
  const machine = privateDockerMachine(tree, { image })
  const command = { timeoutMs: 30_000, env: ['SOPHON_TEST_CREDENTIAL'] }
  process.env.SOPHON_TEST_CREDENTIAL = 'do-not-copy'
  t.after(() => { delete process.env.SOPHON_TEST_CREDENTIAL })
  try {
    const setup = await machine.setup.run('echo public > dependency && touch /tmp/setup-only', command)
    assert.equal(setup.exit_code, 0, setup.output)
    const first = await list()
    assert.match(first, /^[a-f0-9]{64}$/)
    const offline = await machine.seal()
    const second = await list()
    assert.match(second, /^[a-f0-9]{64}$/)
    assert.notEqual(first, second)
    await assert.rejects(docker('inspect', first), /no such/i)
    const isolation = '{{.HostConfig.NetworkMode}} {{.HostConfig.ReadonlyRootfs}} {{range .Mounts}}{{if eq .Destination "/work"}}{{.RW}}{{end}}{{end}}'
    assert.equal(await docker('inspect', '--format', isolation, second), 'none true false')
    await assert.rejects(machine.setup.run('true', command), /closed/)
    await assert.rejects(machine.seal(), /closed/)
    await writeFile(join(tree, 'input'), 'fixture\n', { mode: 0o400, flag: 'wx' })
    const result = await offline.run([
      'test ! -f /tmp/setup-only', 'test -z "$SOPHON_TEST_CREDENTIAL"', 'test "$(ls /sys/class/net)" = lo',
      '! touch in-worktree 2>/dev/null', 'touch /tmp/scratch', 'cat dependency input',
    ].join(' && '), command)
    assert.equal(result.exit_code, 0, result.output)
    assert.equal(result.output, 'public\nfixture\n')
    await machine.release()
    await assert.rejects(offline.run('true', command), /closed/)
    assert.equal(await list(), '')
  } finally {
    await machine.release()
  }
})

test('a machine with no setup seals directly and releases after an evaluation failure', options, async t => {
  const tree = tempDir(t, 'sophon-private-test-')
  const machine = privateDockerMachine(tree, { image })
  try {
    const offline = await machine.seal()
    assert.equal((await offline.run('exit 3', { env: [], timeoutMs: 30_000 })).exit_code, 3)
  } finally {
    await machine.release()
  }
  assert.equal(await docker('ps', '-aq', '--filter', 'label=agent-factory.tree=' + tree), '')
})
