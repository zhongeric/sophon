import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { setupExit } from '../src/core/setup-check.ts'
import { localScanBoxes, writeInputs } from '../src/node/scan-boxes.ts'
import { tempDir } from './support/temp.ts'

test('local scan boxes: setup creates files and environment for each fresh unit checkout', async (t) => {
  const dir = tempDir(t, 'scan-boxes-')
  const boxes = localScanBoxes(dir, {
    stack: 'python',
    checks: {},
    setup: 'test ! -e generated && printf ready > generated && export UNIT_ENV=ready # dependencies',
  })
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      await boxes.start('run/u1', {
        command: 'test "$UNIT_ENV" = ready && cat generated > output && printf changed > generated',
        inputs: [],
        timeoutMs: 5_000,
      })
      let state = await boxes.poll('run/u1')
      while (state.state === 'running') {
        await new Promise((done) => setTimeout(done, 10))
        state = await boxes.poll('run/u1')
      }
      assert.equal(state.state, 'done')
      if (state.state !== 'done') throw new Error('the unit is missing')
      assert.equal(state.result.exit_code, 0, state.result.output)
      assert.equal(new TextDecoder().decode(await boxes.read('run/u1', 'output')), 'ready')
    }
  } finally {
    await boxes.kill('run/u1')
    rmSync(dir, { recursive: true, force: true })
  }
})

test('local scan boxes: a failed setup prevents the unit command, and the job ends with setupExit and the setup code (RD12)', async (t) => {
  const dir = tempDir(t, 'scan-boxes-')
  const boxes = localScanBoxes(dir, { stack: 'python', checks: {}, setup: '(exit 7) # dependencies' })
  try {
    await boxes.start('run/u1', { command: 'touch output', inputs: [], timeoutMs: 5_000 })
    let state = await boxes.poll('run/u1')
    while (state.state === 'running') {
      await new Promise((done) => setTimeout(done, 10))
      state = await boxes.poll('run/u1')
    }
    assert.equal(state.state, 'done')
    if (state.state !== 'done') throw new Error('the unit is missing')
    assert.equal(state.result.exit_code, setupExit)
    assert.match(state.result.output, /\[host\] the setup exited with code 7$/)
    assert.equal(existsSync(join(dir, 'run', 'u1', 'output')), false)
  } finally {
    await boxes.kill('run/u1')
    rmSync(dir, { recursive: true, force: true })
  }
})

test('local scan boxes: the unit time limit starts after the setup, and only the timer limits a unit', async (t) => {
  const dir = tempDir(t, 'scan-boxes-')
  const boxes = localScanBoxes(dir, { stack: 'python', checks: {}, setup: 'sleep 0.6 # dependencies' })
  try {
    assert.equal(boxes.maxUnitMs, 2 ** 31 - 1)
    await boxes.start('run/u1', { command: 'true', inputs: [], timeoutMs: 300 })
    let state = await boxes.poll('run/u1')
    while (state.state === 'running') {
      await new Promise((done) => setTimeout(done, 10))
      state = await boxes.poll('run/u1')
    }
    assert.equal(state.state, 'done')
    if (state.state !== 'done') throw new Error('the unit is missing')
    assert.equal(state.result.exit_code, 0, state.result.output)
  } finally {
    await boxes.kill('run/u1')
    rmSync(dir, { recursive: true, force: true })
  }
})

test('local scan boxes: a background helper does not delay a unit without setup', async (t) => {
  const dir = tempDir(t, 'scan-boxes-')
  const boxes = localScanBoxes(dir, { stack: 'python', checks: {} })
  const pidFile = join(dir, 'run', 'u1', 'pid')
  try {
    await boxes.start('run/u1', {
      command: `sleep 60 >/dev/null 2>&1 & echo $! > pid; printf '{"outputs":{}}\\n'`,
      inputs: [],
      timeoutMs: 1_000,
    })
    let state = await boxes.poll('run/u1')
    while (state.state === 'running') {
      await new Promise((done) => setTimeout(done, 10))
      state = await boxes.poll('run/u1')
    }
    assert.equal(state.state, 'done')
    if (state.state !== 'done') throw new Error('the unit is missing')
    assert.equal(state.result.exit_code, 0, state.result.output)
    assert.equal(state.result.output, '{"outputs":{}}\n')
  } finally {
    await boxes.kill('run/u1')
    if (existsSync(pidFile)) {
      try {
        process.kill(Number(readFileSync(pidFile, 'utf8').trim()), 'SIGKILL')
      } catch {
        // The helper already ended.
      }
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('writeInputs: a path through a committed symlink is refused', (t) => {
  const dir = tempDir(t, 'scan-boxes-')
  try {
    const root = join(dir, 'checkout')
    const outside = join(dir, 'outside')
    mkdirSync(root)
    mkdirSync(outside)
    symlinkSync(outside, join(root, '.agent-factory'))
    symlinkSync(join(outside, 'file'), join(root, 'link'))
    const data = new TextEncoder().encode('unit output')
    assert.throws(() => writeInputs(root, [{ path: '.agent-factory/units/u1/out', data }]), /symlink \.agent-factory/)
    assert.throws(() => writeInputs(root, [{ path: 'link', data }]), /symlink link/)
    assert.equal(existsSync(join(outside, 'units')), false)
    assert.equal(existsSync(join(outside, 'file')), false)
    writeInputs(root, [{ path: 'units/u1/out', data }])
    assert.equal(readFileSync(join(root, 'units', 'u1', 'out'), 'utf8'), 'unit output')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/** False when the process is gone or is a zombie. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  try {
    return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.[0] !== 'Z'
  } catch {
    return true
  }
}

/** A host process that starts one unit on local scan boxes, prints ready when the unit runs, and exits itself for `exit`. */
async function hostWithUnit(dir: string, end: 'exit' | 'SIGINT' | 'SIGTERM'): Promise<number> {
  const url = pathToFileURL(join(import.meta.dirname, '../src/node/scan-boxes.ts')).href
  const pidFile = join(dir, 'run', 'u1', 'pid')
  const script = `
    import { existsSync } from 'node:fs'
    import { localScanBoxes } from ${JSON.stringify(url)}
    const boxes = localScanBoxes(${JSON.stringify(dir)}, { stack: 'python', checks: {} })
    await boxes.start('run/u1', { command: 'sleep 60 & echo $! > pid.tmp && mv pid.tmp pid && wait', inputs: [], timeoutMs: 60_000 })
    while (!existsSync(${JSON.stringify(pidFile)})) await new Promise((done) => setTimeout(done, 20))
    if (${JSON.stringify(end)} === 'exit') process.exit(2)
    console.log('ready')
    setInterval(() => {}, 1000)
  `
  const host = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] })
  const exited = new Promise<void>((done) => host.on('exit', () => done()))
  if (end !== 'exit') {
    await new Promise<void>((done) => host.stdout.on('data', (chunk: Buffer) => chunk.toString().includes('ready') && done()))
    host.kill(end)
  }
  await exited
  assert.ok(existsSync(pidFile), 'the unit did not start')
  return Number(readFileSync(pidFile, 'utf8').trim())
}

for (const end of ['exit', 'SIGINT', 'SIGTERM'] as const) {
  test(`local scan boxes: no unit process stays after the host ends with ${end}`, async (t) => {
    const dir = tempDir(t, 'scan-boxes-')
    try {
      const pid = await hostWithUnit(dir, end)
      const deadline = Date.now() + 5_000
      while (alive(pid) && Date.now() < deadline) await new Promise((done) => setTimeout(done, 50))
      assert.equal(alive(pid), false, `the unit process ${pid} still runs`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
}

async function finish(boxes: ReturnType<typeof localScanBoxes>, slot: string) {
  let state = await boxes.poll(slot)
  while (state.state === 'running') {
    await new Promise((done) => setTimeout(done, 10))
    state = await boxes.poll(slot)
  }
  if (state.state !== 'done') throw new Error('the job is missing')
  return state.result
}

test('local scan boxes: only an egress job gets AGENT_FACTORY_EGRESS, and its requests reach the handler', async (t) => {
  const dir = tempDir(t, 'scan-boxes-')
  const seen: string[] = []
  const boxes = localScanBoxes(dir, { stack: 'python', checks: {} }, {
    egress: async (request) => {
      seen.push(new URL(request.url).pathname)
      return new Response('archive row')
    },
  })
  try {
    assert.equal(boxes.egress, true)
    const fetchJob = `node -e "fetch(process.env.AGENT_FACTORY_EGRESS + '/archive.example.org/T-1').then((r) => r.text()).then((t) => require('fs').writeFileSync('output', t))"`
    await boxes.start('run/fetch', { command: fetchJob, inputs: [], timeoutMs: 10_000, egress: true })
    const fetched = await finish(boxes, 'run/fetch')
    assert.equal(fetched.exit_code, 0, fetched.output)
    assert.equal(new TextDecoder().decode(await boxes.read('run/fetch', 'output')), 'archive row')
    assert.deepEqual(seen, ['/archive.example.org/T-1'])
    await boxes.start('run/unit', { command: 'test -z "$AGENT_FACTORY_EGRESS" && touch output', inputs: [], timeoutMs: 5_000 })
    const unit = await finish(boxes, 'run/unit')
    assert.equal(unit.exit_code, 0, unit.output)
  } finally {
    await boxes.kill('run/fetch')
    await boxes.kill('run/unit')
    rmSync(dir, { recursive: true, force: true })
  }
})

test('local scan boxes: without an egress handler, egress is false and an egress job does not start', async (t) => {
  const dir = tempDir(t, 'scan-boxes-')
  const boxes = localScanBoxes(dir, { stack: 'python', checks: {} })
  try {
    assert.equal(boxes.egress, false)
    await assert.rejects(boxes.start('run/fetch', { command: 'true', inputs: [], timeoutMs: 5_000, egress: true }), /have no egress/)
    assert.equal(existsSync(join(dir, 'run', 'fetch')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
