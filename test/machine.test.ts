import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { dockerMachine, localMachine, removeContainersUnder } from '../src/node/machine.ts'
import { tempDir, type TempOwner } from './support/temp.ts'

/** A small image, so that the tests do not build the toolchains of containers/build. */
const image = 'node:22-bookworm-slim'

const dockerRuns = (() => {
  try {
    execFileSync('docker', ['version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()
// CI has Docker, so there these tests never skip.
if (process.env.CI && !dockerRuns) throw new Error('the container machine tests need Docker in CI')
const options = { skip: dockerRuns ? false : 'Docker does not run on this machine', timeout: 300_000 }

/** A run directory with the ledger next to the worktree, as runs/<id>/ has state.json beside tree/. */
function runDir(t: TempOwner) {
  const dir = tempDir(t, 'factory-machine-')
  const tree = join(dir, 'tree')
  mkdirSync(tree)
  writeFileSync(join(dir, 'state.json'), '{"secret":"ledger"}')
  writeFileSync(join(tree, 'input.txt'), 'hello\n')
  return tree
}

test('the container machine runs a command in the worktree, and a file that it writes belongs to this user', options, async (t) => {
  const tree = runDir(t)
  const machine = dockerMachine(tree, { image })
  assert.deepEqual(await machine.run('cat input.txt && echo made > output.txt && pwd', { env: [], timeoutMs: 60_000 }), { exit_code: 0, output: 'hello\n/work\n' })
  assert.equal(readFileSync(join(tree, 'output.txt'), 'utf8'), 'made\n')
  assert.equal(statSync(join(tree, 'output.txt')).uid, process.getuid?.())
  assert.deepEqual(await machine.run('exit 3', { env: [], timeoutMs: 60_000 }), { exit_code: 3, output: '' })
})

test('a command in the container cannot read the files next to the worktree, and gets only the environment names that it is given', options, async (t) => {
  const saved = { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY, FACTORY_TEST_SETTING: process.env.FACTORY_TEST_SETTING }
  process.env.ANTHROPIC_API_KEY = 'sk-test'
  process.env.FACTORY_TEST_SETTING = 'visible'
  try {
    const result = await dockerMachine(runDir(t), { image }).run('cat ../state.json 2>&1; echo "key=${ANTHROPIC_API_KEY:-none} setting=${FACTORY_TEST_SETTING:-none}"', {
      env: ['PATH', 'HOME', 'FACTORY_TEST_SETTING'],
      timeoutMs: 60_000,
    })
    assert.doesNotMatch(result.output, /ledger/)
    assert.match(result.output, /state\.json: No such file or directory/)
    assert.match(result.output, /key=none setting=visible\n$/)
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})

test('the containers of two worktrees run their commands at the same time, and one container runs one command at a time', options, async (t) => {
  const [one, two] = [dockerMachine(runDir(t), { image }), dockerMachine(runDir(t), { image })]
  const sleep = (machine: typeof one) => machine.run('sleep 3', { env: [], timeoutMs: 60_000 })
  // The first commands start the containers, which can take long. The times below count only the commands.
  await Promise.all([one.run('true', { env: [], timeoutMs: 60_000 }), two.run('true', { env: [], timeoutMs: 60_000 })])
  let started = Date.now()
  await Promise.all([sleep(one), sleep(two)])
  assert.ok(Date.now() - started < 5_500, `two containers took ${Date.now() - started} ms`)
  started = Date.now()
  await Promise.all([sleep(one), sleep(one)])
  assert.ok(Date.now() - started >= 6_000, `one container took ${Date.now() - started} ms`)
})

test('a command over its time limit is killed, and the container runs the next command', options, async (t) => {
  const machine = dockerMachine(runDir(t), { image })
  const killed = await machine.run('sleep 30', { env: [], timeoutMs: 1_000 })
  assert.equal(killed.exit_code, null)
  assert.match(killed.output, /killed after 1000 ms$/)
  assert.deepEqual(await machine.run('echo next', { env: [], timeoutMs: 60_000 }), { exit_code: 0, output: 'next\n' })
})

test('SIGTERM removes the containers of the host, and then ends the host', options, async (t) => {
  const tree = runDir(t)
  const code = [
    `import { dockerMachine } from ${JSON.stringify(new URL('../src/node/machine.ts', import.meta.url).href)}`,
    `await dockerMachine(process.env.TREE, { image: ${JSON.stringify(image)} }).run('true', { env: [], timeoutMs: 60000 })`,
    "console.log('ready')",
    'setInterval(() => {}, 1000)',
  ].join('\n')
  const host = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', code], { env: { ...process.env, TREE: tree }, stdio: ['ignore', 'pipe', 'inherit'] })
  const exited = new Promise<NodeJS.Signals | null>((done) => host.once('exit', (_, signal) => done(signal)))
  const ready = new Promise<void>((done) => host.stdout.on('data', (data) => String(data).includes('ready') && done()))
  await Promise.race([ready, exited.then((signal) => assert.fail(`the host ended with ${signal} before its container ran`))])
  const listed = () => execFileSync('docker', ['ps', '-a', '--filter', `label=agent-factory.tree=${tree}`, '--format', '{{.Names}}'], { encoding: 'utf8' }).trim()
  assert.notEqual(listed(), '')
  host.kill('SIGTERM')
  assert.equal(await exited, 'SIGTERM')
  assert.equal(listed(), '')
})

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

test('a local job runs detached, another machine on the same tree finds its result, and an unknown key gives null', async (t) => {
  const tree = runDir(t)
  const ended = { exit_code: 3, output: 'hello\n' }
  assert.deepEqual(await localMachine(tree).runJob('key-1', 'cat input.txt && exit 3', { env: ['PATH'], timeoutMs: 60_000 }), ended)
  assert.deepEqual(await localMachine(tree).findJob('key-1', { timeoutMs: 60_000 }), ended)
  assert.equal(await localMachine(tree).findJob('key-2', { timeoutMs: 60_000 }), null)
})

test('a local job whose wrapper ends without an exit code is lost, and a new machine gives null and stops its command', async (t) => {
  const tree = runDir(t)
  const log = join(dirname(tree), 'runs.log')
  const running = localMachine(tree).runJob('key', `echo start >> ${log} && sleep 1 && echo end >> ${log}`, { env: ['PATH'], timeoutMs: 60_000 })
  while (!existsSync(log) || !existsSync(`${tree}.jobs/key.group`)) await sleep(20)
  // The wrapper ends as in a kill of its machine. Its command runs on in a process group of its own.
  process.kill(Number(readFileSync(`${tree}.jobs/key.pid`, 'utf8')), 'SIGKILL')
  await assert.rejects(running, /ended without an exit code/)
  assert.equal(await localMachine(tree).findJob('key', { timeoutMs: 60_000 }), null)
  await sleep(1_500)
  assert.equal(readFileSync(log, 'utf8'), 'start\n')
})

test('a container job runs detached, a new machine on the same tree finds its result, and the release of the run removes the container', options, async (t) => {
  const tree = runDir(t)
  const machine = dockerMachine(tree, { image })
  assert.deepEqual(await machine.runJob('key', 'cat input.txt', { env: [], timeoutMs: 60_000 }), { exit_code: 0, output: 'hello\n' })
  assert.deepEqual(await machine.runJob('slow', 'sleep 30', { env: [], timeoutMs: 1_000 }), { exit_code: null, output: '\n[host] killed after 1000 ms' })
  // A new machine, as in a new host process, uses the container of the earlier one for the jobs that it finds.
  const found = dockerMachine(tree, { image })
  assert.deepEqual(await found.findJob('key', { timeoutMs: 60_000 }), { exit_code: 0, output: 'hello\n' })
  await removeContainersUnder(dirname(tree))
  assert.equal(await found.findJob('key', { timeoutMs: 60_000 }), null)
})
