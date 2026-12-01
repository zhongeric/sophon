import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import type { RepoConfig } from '../src/core/checks.ts'
import type { Overlay } from '../src/core/overlay.ts'
import type { DataStore } from '../src/core/platform.ts'
import { nodeJobPool } from '../src/node/job-pool.ts'
import { localMachine } from '../src/node/machine.ts'
import { memoryData } from './support/research.ts'
import { tempDir, type TempOwner } from './support/temp.ts'

/** A repository with one commit, whose setup appends to an ignored log, so that a test can count the setups. */
function repository(t: TempOwner) {
  const repo = tempDir(t, 'factory-pool-')
  const run = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
  run('init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'README.md'), 'readme\n')
  writeFileSync(join(repo, '.gitignore'), 'setup.log\n')
  run('add', '.')
  run('-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'base')
  return { repo, base: run('rev-parse', 'HEAD') }
}

const config: RepoConfig = { stack: 'TypeScript', checks: {}, setup: 'echo ran >> setup.log' }

/** A pool of `size` slots in `repo/.slots`. A second pool with the same arguments reads the results of the first. */
const poolOf = (repo: string, base: string, store: DataStore, size = 1, more: { config?: RepoConfig; image?: string } = {}) => {
  const options = { base, config: more.config ?? config, dir: join(repo, '.slots'), image: more.image ?? 'host', machine: localMachine, repo, size, store }
  return nodeJobPool(options)
}

/** A log outside the slots that a command appends to, so that a test can count the runs of the command. */
function counter(t: TempOwner) {
  const log = join(tempDir(t, 'factory-count-'), 'runs.log')
  return { log, runs: () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').length - 1 : 0) }
}

const text = (bytes: Uint8Array | null) => (bytes ? new TextDecoder().decode(bytes) : null)

test('a job runs its commands on the base with its overlays, and the next job gets a clean base with the setup kept', async (t) => {
  const { repo, base } = repository(t)
  const store = memoryData()
  const entry = async (text: string, mode = 0o644) => {
    const bytes = new TextEncoder().encode(text)
    return { blob: await store.put(bytes), mode, size: bytes.length }
  }
  const overlay: Overlay = { 'README.md': null, 'src/new.txt': await entry('new\n'), 'run.sh': await entry('echo script\n', 0o755) }
  const pool = poolOf(repo, base, store, 1)

  const [first] = await pool.run([overlay], [{ command: 'cat src/new.txt && test ! -e README.md && ./run.sh', name: 'look' }])
  assert.equal(first?.status, 'pass', first?.output)
  assert.equal(first?.output, 'new\nscript\n')

  const [second] = await pool.run([], [{ command: 'test ! -e src/new.txt && test ! -e run.sh && cat README.md && wc -l < setup.log | tr -d " "', name: 'clean' }])
  assert.equal(second?.status, 'pass', second?.output)
  assert.equal(second?.output, 'readme\n1\n')
})

test('jobs share the slots of the pool, and a later layer wins over an earlier one', async (t) => {
  const { repo, base } = repository(t)
  const store = memoryData()
  const blob = async (text: string) => ({ blob: await store.put(new TextEncoder().encode(text)), mode: 0o644, size: text.length })
  const pool = poolOf(repo, base, store, 2)
  const results = await Promise.all(
    ['one', 'two', 'three'].map(async (name) => {
      const layers: Overlay[] = [{ 'name.txt': await blob('parent') }, { 'name.txt': await blob(name) }]
      return (await pool.run(layers, [{ command: 'cat name.txt', name }]))[0]!
    }),
  )
  assert.deepEqual(
    results.map((result) => result.output),
    ['one', 'two', 'three'],
  )
})

test('a transform gives the changes of its command to the listed files as an overlay, and refuses a symlink', async (t) => {
  const { repo, base } = repository(t)
  const store = memoryData()
  const layer: Overlay = { 'a.txt': { blob: await store.put(new TextEncoder().encode('a\n')), mode: 0o644, size: 2 } }
  const pool = poolOf(repo, base, store, 1)

  const command = 'echo b >> a.txt && rm README.md && printf "#!/bin/sh\n" > new.sh && chmod 755 new.sh && echo out > outside.txt && echo ran'
  const { result, overlay } = await pool.transform([layer], { name: 'script', command }, ['a.txt', 'README.md', '.gitignore', 'new.sh', 'never.txt'])
  assert.equal(result.status, 'pass', result.output)
  assert.equal(result.output, 'ran\n')
  assert.deepEqual(Object.keys(overlay).sort(), ['README.md', 'a.txt', 'new.sh'])
  assert.equal(overlay['README.md'], null)
  assert.equal(text(await store.get(overlay['a.txt']!.blob)), 'a\nb\n')
  assert.equal(overlay['new.sh']?.mode, 0o755)

  const failed = await pool.transform([], { name: 'script', command: 'echo half > a.txt && exit 3' }, ['a.txt'])
  assert.equal(failed.result.status, 'fail')
  assert.equal(text(await store.get(failed.overlay['a.txt']!.blob)), 'half\n')

  const linked = await pool.transform([], { name: 'script', command: 'ln -s /etc/hosts a.txt' }, ['a.txt'])
  assert.equal(linked.result.status, 'fail')
  assert.match(linked.result.output, /a\.txt is a symlink, and the output of a script must be a file/)
  assert.deepEqual(linked.overlay, {})
})

test('a kept key runs no command, also in a new pool on the same directory, and the image is in the key', async (t) => {
  const { repo, base } = repository(t)
  const store = memoryData()
  const blob = async (text: string) => ({ blob: await store.put(new TextEncoder().encode(text)), mode: 0o644, size: text.length })
  const { log, runs } = counter(t)
  const command = `echo ran >> ${log} && cat name.txt`
  const pool = poolOf(repo, base, store)

  const [first] = await pool.run([{ 'name.txt': await blob('one') }], [{ name: 'look', command }])
  assert.equal(first?.status, 'pass', first?.output)
  assert.equal(first?.output, 'one')
  assert.notEqual(first?.kept, true)
  // Other layers that give the same tree, and another name for the same command.
  const [second] = await pool.run([{ 'name.txt': await blob('zero') }, { 'name.txt': await blob('one') }], [{ name: 'again', command }])
  assert.deepEqual({ name: second?.name, command: second?.command, status: second?.status, output: second?.output, kept: second?.kept }, { name: 'again', command, status: 'pass', output: 'one', kept: true })
  assert.equal(runs(), 1)

  const [resumed] = await poolOf(repo, base, store).run([{ 'name.txt': await blob('one') }], [{ name: 'look', command }])
  assert.equal(resumed?.kept, true)
  assert.equal(resumed?.output, 'one')
  assert.equal(runs(), 1)

  const [changed] = await pool.run([{ 'name.txt': await blob('two') }], [{ name: 'look', command }])
  assert.equal(changed?.output, 'two')
  assert.notEqual(changed?.kept, true)
  assert.equal(runs(), 2)

  const [image] = await poolOf(repo, base, store, 1, { image: 'sha256:other' }).run([{ 'name.txt': await blob('one') }], [{ name: 'look', command }])
  assert.equal(image?.output, 'one')
  assert.notEqual(image?.kept, true)
  assert.equal(runs(), 3)
})

test('two calls with the same key at the same time share one run', async (t) => {
  const { repo, base } = repository(t)
  const { log, runs } = counter(t)
  const pool = poolOf(repo, base, memoryData(), 2)
  const command = `sleep 0.3 && echo ran >> ${log} && echo done`
  const results = await Promise.all([1, 2].map(() => pool.run([], [{ name: 'slow', command }])))
  assert.deepEqual(
    results.map(([result]) => [result?.status, result?.output]),
    [
      ['pass', 'done\n'],
      ['pass', 'done\n'],
    ],
  )
  assert.equal(runs(), 1)
})

test('a failed key runs again only when the caller asks, at most one time in a run, and a pass after a failure is flaky', async (t) => {
  const { repo, base } = repository(t)
  const store = memoryData()
  const pool = poolOf(repo, base, store)
  const flaky = counter(t)
  // Fails at its first run, and passes after.
  const commands = [{ name: 'flaky', command: `echo ran >> ${flaky.log} && test $(wc -l < ${flaky.log}) -ge 2` }]

  const [first] = await pool.run([], commands)
  assert.equal(first?.status, 'fail')
  const [kept] = await pool.run([], commands)
  assert.deepEqual([kept?.status, kept?.kept], ['fail', true])
  assert.equal(flaky.runs(), 1)
  const [retried] = await pool.run([], commands, { retry: true })
  assert.equal(retried?.status, 'pass', retried?.output)
  assert.equal(retried?.flaky, true)
  assert.notEqual(retried?.kept, true)
  assert.equal(flaky.runs(), 2)
  const [after] = await pool.run([], commands, { retry: true })
  assert.deepEqual([after?.status, after?.kept], ['pass', true])
  assert.equal(flaky.runs(), 2)

  const broken = counter(t)
  const failing = [{ name: 'broken', command: `echo ran >> ${broken.log} && exit 1` }]
  const [twice] = await pool.run([], failing, { retry: true })
  assert.equal(twice?.status, 'fail')
  assert.notEqual(twice?.flaky, true)
  assert.equal(broken.runs(), 2)
  const [once] = await poolOf(repo, base, store).run([], failing, { retry: true })
  assert.deepEqual([once?.status, once?.kept], ['fail', true])
  assert.equal(broken.runs(), 2)
})

test('a transform keeps its result and its overlay by its key, and a run of the same command has another key', async (t) => {
  const { repo, base } = repository(t)
  const store = memoryData()
  const { log, runs } = counter(t)
  const command = `echo ran >> ${log} && echo b >> README.md`
  const pool = poolOf(repo, base, store)

  const first = await pool.transform([], { name: 'script', command }, ['README.md'])
  assert.equal(first.result.status, 'pass', first.result.output)
  assert.equal(text(await store.get(first.overlay['README.md']!.blob)), 'readme\nb\n')
  const second = await poolOf(repo, base, store).transform([], { name: 'script', command }, ['README.md'])
  assert.equal(second.result.kept, true)
  assert.deepEqual(second.overlay, first.overlay)
  assert.equal(runs(), 1)

  const [run] = await pool.run([], [{ name: 'script', command }])
  assert.equal(run?.status, 'pass')
  assert.notEqual(run?.kept, true)
  assert.equal(runs(), 2)
})

test('a failed setup is not kept, and runs again at the next call', async (t) => {
  const { repo, base } = repository(t)
  const flag = join(tempDir(t, 'factory-flag-'), 'ready')
  const pool = poolOf(repo, base, memoryData(), 1, { config: { ...config, setup: `test -e ${flag}` } })
  const [failed] = await pool.run([], [{ name: 'look', command: 'cat README.md' }])
  assert.deepEqual([failed?.name, failed?.status], ['setup', 'fail'])
  writeFileSync(flag, '')
  const [passed] = await pool.run([], [{ name: 'look', command: 'cat README.md' }])
  assert.deepEqual([passed?.name, passed?.status, passed?.output], ['look', 'pass', 'readme\n'])
  assert.notEqual(passed?.kept, true)
})


/**
 * Calls a pool like `poolOf` in another Node process, and kills that process with SIGKILL when `started` holds, as when
 * the host stops. The job of the call stays on the machine.
 */
async function stoppedHost(repo: string, base: string, command: string, started: () => boolean, more: { config?: RepoConfig } = {}) {
  const options = { base, config: more.config ?? config, dir: join(repo, '.slots'), image: 'host', repo, size: 1 }
  const script = `
    import { nodeJobPool } from ${JSON.stringify(new URL('../src/node/job-pool.ts', import.meta.url).href)}
    import { localMachine } from ${JSON.stringify(new URL('../src/node/machine.ts', import.meta.url).href)}
    const store = { put: async () => { throw new Error('no blobs') }, get: async () => null }
    const pool = nodeJobPool({ ...${JSON.stringify(options)}, machine: localMachine, store })
    await pool.run([], [{ name: 'slow', command: ${JSON.stringify(command)} }])
    setInterval(() => {}, 1000)
  `
  const host = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script], { stdio: ['ignore', 'ignore', 'inherit'] })
  const exited = new Promise<number | null>((done) => host.on('exit', (code) => done(code)))
  const ended: { code?: number | null } = {}
  void exited.then((code) => (ended.code = code))
  const deadline = Date.now() + 60_000
  while (!started()) {
    if ('code' in ended) throw new Error(`the host process ended with ${ended.code} before the job started`)
    if (Date.now() > deadline) throw new Error('the job did not start in time')
    await new Promise((done) => setTimeout(done, 20))
  }
  host.kill('SIGKILL')
  await exited
}

test('a job runs to its end when the host stops, and a new pool on the same directory waits for it in its slot and keeps its result', async (t) => {
  const { repo, base } = repository(t)
  const store = memoryData()
  const { log } = counter(t)
  const lines = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter((line) => line !== '') : [])
  const command = `echo start >> ${log} && sleep 2 && echo end >> ${log} && echo done`
  await stoppedHost(repo, base, command, () => lines().includes('start'))

  // The pool has one slot, and the job of the stopped host holds it until the job ends.
  const pool = poolOf(repo, base, store)
  const [[resumed], [other]] = await Promise.all([pool.run([], [{ name: 'slow', command }]), pool.run([], [{ name: 'other', command: `echo other >> ${log}` }])])
  assert.deepEqual([resumed?.name, resumed?.status, resumed?.exit_code, resumed?.output], ['slow', 'pass', 0, 'done\n'], resumed?.output)
  assert.equal(other?.status, 'pass', other?.output)
  assert.deepEqual(lines(), ['start', 'end', 'other'])

  const [kept] = await poolOf(repo, base, store).run([], [{ name: 'slow', command }])
  assert.deepEqual([kept?.status, kept?.output, kept?.kept], ['pass', 'done\n', true])
  assert.deepEqual(lines(), ['start', 'end', 'other'])
})

test('the time limit of a job applies after the host stops, and the job ends as killed', async (t) => {
  const { repo, base } = repository(t)
  const { log } = counter(t)
  const limited: RepoConfig = { ...config, timeout_ms: 3_000 }
  const command = `echo start >> ${log} && sleep 30 && echo end >> ${log}`
  await stoppedHost(repo, base, command, () => existsSync(log), { config: limited })

  const started = Date.now()
  const [killed] = await poolOf(repo, base, memoryData(), 1, { config: limited }).run([], [{ name: 'slow', command }])
  assert.equal(killed?.status, 'fail', killed?.output)
  assert.equal(killed?.exit_code, null)
  assert.match(killed?.output ?? '', /killed after 3000 ms/)
  assert.ok(Date.now() - started < 15_000, `the job ended after ${Date.now() - started} ms`)
  assert.equal(readFileSync(log, 'utf8'), 'start\n')
})
