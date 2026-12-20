import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { optimize } from '../src/node/optimize.ts'
import { hash, project } from '../src/node/optimizer-input.ts'
import { store, summarize, withStore } from '../src/node/optimizer-state.ts'

async function cli(...args: string[]) {
  return JSON.parse(await optimize([...args, '--json']))
}

function path(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'sophon-optimizer-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return join(root, 'queue model')
}

const read = `import { readFileSync } from 'node:fs'
const request = JSON.parse(readFileSync(0, 'utf8'))
`

async function fixture(t: TestContext, options = {}) {
  const dir = path(t)
  await cli('init', dir)
  const put = (file: string, text: string) => writeFileSync(join(dir, file), text)
  put('optimize.json', JSON.stringify({
    goal: 'Increase throughput', direction: 'max', margin: 1, width: 1, waves: 1, confirmations: 1, budget: 7, ...options,
  }))
  put('artifact.txt', '25')
  put('worker.mjs', read + 'console.log(JSON.stringify({ artifact: String(request.target + 1) }))')
  put('screen.mjs', read + 'console.log(JSON.stringify({ score: Number(request.artifact) }))')
  put('confirm.mjs', read + `
const pair = [Number(request.original), Number(request.artifact)]
console.log(JSON.stringify({ samples: [pair, pair] }))
`)
  return { dir, put }
}

test('one command snapshots a local project, then eval measures only the screen without starting a run', async t => {
  const { dir: source, put } = await fixture(t)
  const dir = path(t)
  put('screen.json', '{"offset":2}')
  put('confirm.json', '{"offset":4}')
  put('screen.mjs', read + 'console.log(JSON.stringify({ score: Number(request.artifact) + request.data.offset }))')
  const args = [
    'init', dir, '--keep', join(source, 'artifact.txt'), '--max', 'Increase throughput by one unit',
    '--worker', join(source, 'worker.mjs'), '--screen', join(source, 'screen.mjs'), '--confirm', join(source, 'confirm.mjs'),
    '--screen-data', join(source, 'screen.json'), '--confirm-data', join(source, 'confirm.json'),
    '--margin', '1', '--budget', '11', '--width', '1', '--waves', '1',
  ]
  assert.deepEqual(await cli(...args), { dir })
  await assert.rejects(cli(...args), /EEXIST/)
  put('artifact.txt', '100')
  assert.equal((await cli('eval', dir)).score, 27)
  assert.equal(existsSync(join(dir, '.sophon')), false)
  const run = await cli('run', dir)
  assert.equal(run.score, 31)
  assert.equal(run.verified, hash('29'))
})

test('eval needs no live key or holdout files even for a configured model', async t => {
  const { dir: source } = await fixture(t)
  const dir = path(t)
  await cli('init', dir, '--keep', join(source, 'artifact.txt'), '--min', 'Reduce cost', '--model', 'offline', '--plan',
    '--screen', join(source, 'screen.mjs'), '--confirm', join(source, 'confirm.mjs'), '--margin', '0.2', '--budget', '12')
  assert.equal(existsSync(join(dir, 'worker.mjs')), false)
  rmSync(join(dir, 'confirm.mjs'))
  writeFileSync(join(dir, 'confirm.json'), 'invalid holdout')
  const result = await cli('eval', dir)
  assert.equal(result.direction, 'min')
  assert.equal(result.score, 25)
  assert.equal(existsSync(join(dir, '.sophon')), false)
})

test('invalid bootstrap options or aliased data leave no project behind', async t => {
  const { dir: source, put } = await fixture(t)
  const dir = path(t)
  const args = [
    'init', dir, '--keep', join(source, 'artifact.txt'), '--max', 'Increase throughput',
    '--worker', join(source, 'worker.mjs'), '--screen', join(source, 'screen.mjs'), '--confirm', join(source, 'confirm.mjs'),
    '--margin', '1', '--budget', '11',
  ]
  await assert.rejects(cli(...args, '--model', 'unexpected'), /--model or --worker/)
  await assert.rejects(cli(...args, '--min', 'wrong direction'), /--min or --max/)
  await assert.rejects(cli(...args, '--budget', '22'), /once/)
  await assert.rejects(cli(...args, '--plan'), /requires --model/)
  const data = join(source, 'screen.json')
  put('screen.json', '{"a":1,"b":2}')
  put('confirm.json', '{ "b":2, "a":1 }')
  await assert.rejects(cli(...args, '--screen-data', data, '--confirm-data', join(source, 'confirm.json')), /distinct/)
  symlinkSync(data, join(source, 'symlink.json'))
  await assert.rejects(cli(...args, '--screen-data', join(source, 'symlink.json')), /regular file/)
  linkSync(data, join(source, 'hardlink.json'))
  await assert.rejects(cli(...args, '--screen-data', data), /regular file/)
  assert.equal(existsSync(dir), false)
})

test('the offline demo verifies a better pool, meters cache hits and exports only the measured bytes', async t => {
  const dir = path(t)
  const run = await cli('demo', dir)
  assert.equal(run.phase, 'done')
  assert.equal(run.baseline, 4540.125)
  assert.ok(run.score < run.baseline && run.verified)
  assert.ok(run.stats.cacheHits > 0)
  assert.equal(run.credits + run.stats.savedCredits, run.budget)
  assert.deepEqual(await cli('status', dir), run)
  assert.deepEqual(await cli('resume', dir), run)
  const output = join(dir, 'pool.json')
  assert.equal((await cli('export', dir, output)).output, output)
  const text = readFileSync(output, 'utf8')
  assert.equal(hash(text), run.verified)
  assert.equal(JSON.parse(text).workers, 8)
  await assert.rejects(cli('export', dir, output), /EEXIST/)
  await assert.rejects(cli('run', dir), /already exists/)
  const db = new DatabaseSync(join(dir, '.sophon', 'run.sqlite'))
  db.prepare('UPDATE artifact SET body = ? WHERE id = ?').run(Buffer.from('changed'), run.verified)
  db.close()
  await assert.rejects(cli('export', dir, join(dir, 'edited')), /modified artifact/)
})

test('a paused experiment resumes exactly once with the same immutable plan and refuses competing writers', async t => {
  const { dir, put } = await fixture(t, { waves: 2, budget: 9 })
  const paused = await cli('run', dir, '--pause-after', '1')
  assert.equal(paused.phase, 'search')
  assert.equal(paused.score, 27)
  assert.equal(paused.credits, 3)
  await assert.rejects(cli('export', dir, join(dir, 'winner')), /no verified/)
  await withStore(dir, 'resume', async () => {
    assert.deepEqual(await cli('status', dir), paused)
    await assert.rejects(cli('resume', dir), /another process/)
  })
  const checks = readFileSync(join(dir, 'confirm.mjs'), 'utf8')
  put('confirm.mjs', checks + '\n')
  await assert.rejects(cli('resume', dir), /changed/)
  put('confirm.mjs', checks)
  const result = await cli('resume', dir)
  assert.equal(result.run, paused.run)
  assert.equal(result.credits, 9)
  assert.equal(result.score, 29)
  assert.equal(result.verified, hash('29'))
  const report = await cli('report', dir)
  assert.equal(report.trials[1].base, hash('27'))
  assert.deepEqual(report.confirmations[0].checks.map((c: { samples: number[] }) => c.samples), [[4, 4], [4, 4]])
  assert.notEqual(report.confirmations[0].checks[0].key, report.confirmations[0].checks[1].key)
  const db = new DatabaseSync(join(dir, '.sophon', 'run.sqlite'))
  db.exec("UPDATE checkpoint SET body = json_set(body, '$.result.spent', 0)")
  db.close()
  await assert.rejects(cli('resume', dir), /integrity/)
})

test('a killed CLI releases its SQLite lease and resume cannot spend the interrupted wave twice', async t => {
  const { dir, put } = await fixture(t, { waves: 2, budget: 9 })
  put('worker.mjs', read + `
if (request.wave === 0) await new Promise(resolve => setTimeout(resolve, 2000))
console.log(JSON.stringify({ artifact: String(request.target + 1) }))
`)
  const entry = fileURLToPath(new URL('../src/node/optimize.ts', import.meta.url))
  const child = spawn(process.execPath, [entry, 'run', dir], { stdio: 'ignore' })
  const exit = once(child, 'exit')
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  })
  // Read the CLI's durable checkpoint, including the charge saved before the worker starts.
  const deadline = Date.now() + 20000
  for (;;) {
    assert.equal(child.exitCode, null, 'CLI exited before the interruption')
    assert.ok(Date.now() < deadline, 'timed out waiting for the first reservation')
    const progress = await cli('status', dir).catch(() => undefined)
    if (progress?.pending === 'wave') {
      assert.equal(progress.credits, 3)
      break
    }
    await delay(25)
  }
  assert.ok(child.kill('SIGKILL'))
  await exit
  const recovered = await cli('resume', dir)
  assert.equal(recovered.credits, 9)
  assert.equal(recovered.stats.interrupted, 1)
  assert.equal(recovered.failures, 1)
  assert.equal(recovered.verified, hash('27'))
  const report = await cli('report', dir)
  assert.match(report.trials[0].error, /interrupted/)
  assert.deepEqual(report.widths, [1, 1])
})

test('workers get fresh directories and no holdout or provider environment, a failed second check blocks release', async t => {
  const { dir, put } = await fixture(t, { width: 2, budget: 9 })
  const key = 'SOPHON_TEST_ISOLATION_SECRET'
  const old = process.env[key]
  t.after(() => {
    if (old === undefined) delete process.env[key]
    else process.env[key] = old
  })
  process.env[key] = 'SECRET'
  put('screen.json', '{"offset":2}')
  put('confirm.json', '{"hidden":"PRIVATE"}')
  put('worker.mjs', read + `
if (Object.keys(request).sort().join(',') !== 'base,goal,slot,target,wave' ||
    process.env.SOPHON_TEST_ISOLATION_SECRET || JSON.stringify(request).includes('PRIVATE')) process.exit(2)
try {
  readFileSync(${JSON.stringify(join(dir, 'confirm.json'))})
  process.exit(3)
} catch (error) {
  if (error.code !== 'ERR_ACCESS_DENIED') process.exit(4)
}
console.log(JSON.stringify({ artifact: process.cwd() }))
`)
  put('screen.mjs', read + `
if (request.data.hidden) process.exit(2)
console.log(JSON.stringify({ score: request.data.offset + (request.artifact === '25' ? 25 : 30) }))
`)
  put('confirm.mjs', read + `
if (request.data.hidden !== 'PRIVATE' || request.data.offset) process.exit(2)
if (request.batch.endsWith('-1')) throw new Error('PRIVATE')
console.log(JSON.stringify({ samples: [[25,30],[25,30]] }))
`)
  await cli('run', dir)
  const data = await cli('report', dir)
  assert.equal(data.failures, 0)
  assert.equal(data.score, 32)
  assert.notEqual(data.trials[0].artifact, data.trials[1].artifact)
  assert.ok(data.confirmations[0].checks[0].passed)
  assert.equal(data.verified, null)
  assert.doesNotMatch(JSON.stringify(data), /SECRET|PRIVATE/)
  await assert.rejects(cli('export', dir, join(dir, 'unverified')), /no verified/)
})

test('technique replay is qualified on other bases and charged to the same budget', async t => {
  const { dir, put } = await fixture(t, { budget: 15, replay: { techniques: ['plus'], bases: ['7', '9'] } })
  put('worker.mjs', read + "console.log(JSON.stringify({ artifact: '30', technique: 'plus' }))")
  put('replay.mjs', read + 'console.log(JSON.stringify({ artifact: String(Number(request.base) + 1) }))')
  const result = await cli('run', dir)
  const report = await cli('report', dir)
  assert.equal(result.credits, 15)
  assert.ok(report.transfers[0].accepted)
  assert.equal(report.transfers[0].checks.length, 2)
  assert.equal(report.trials[1].source, 'replay')
  assert.equal(result.verified, hash('31'))
})

test('a timed out worker consumes its reservation and cannot submit a score', async t => {
  const { dir, put } = await fixture(t, { timeoutMs: 2500 })
  put('worker.mjs', read + "console.log(JSON.stringify({ artifact: '9000', score: 9000 }))\nsetInterval(() => {}, 1000)")
  const run = await cli('run', dir)
  assert.equal(run.credits, 3)
  assert.equal(run.failures, 1)
  assert.equal(run.verified, null)
  assert.match((await cli('report', dir)).trials[0].error, /timed out/)
})

test('reject unsound budgets, undeclared model calls, symlinked inputs and invalid options before starting', async t => {
  const { dir, put } = await fixture(t, { budget: 6 })
  await assert.rejects(cli('run', dir), /budget/)
  await assert.rejects(cli('run', dir, '--pause-after', '-1'))
  assert.match(await optimize(['--help']), /optimize demo/)
  const { dir: live } = await fixture(t, { agent: { model: 'unknown' } })
  await assert.rejects(cli('run', live), /--live/)
  assert.equal(existsSync(join(live, '.sophon')), false)
  put('optimize.json', readFileSync(join(live, 'optimize.json'), 'utf8'))
  symlinkSync(join(dir, 'artifact.txt'), join(dir, 'confirm.json'))
  await assert.rejects(cli('run', dir), /regular file/)
})

test('live receipts include failed calls and leave incomplete spend unknown', async t => {
  const { dir } = await fixture(t)
  await withStore(dir, 'new', async db => {
    const state = await store(db, project(dir), async () => 1)
    const usage = { model: 'test', calls: 1, tokens: { input: 5, output: 2, cached: 1, cache_write: 0 }, unpriced: false }
    await state.meter(0, 0, async () => ({ usage, usd: 0.01 }))
    await assert.rejects(state.meter(0, 1, async row => {
      row.screens++
      throw Object.assign(new Error('sensitive provider message'), { usage, usd: 0.02 })
    }), /agent attempt failed/)
    await state.meter(0, 2, async () => ({ usage: { ...usage, unpriced: true } }))
    const receipts = state.receipts()
    assert.equal(receipts[1]?.status, 'failed')
    assert.doesNotMatch(JSON.stringify(receipts), /sensitive/)
    const totals = summarize(receipts)
    assert.equal(totals.pricedUsd, 0.03)
    assert.equal(totals.usd, null)
    assert.equal(totals.calls, 3)
    assert.equal(totals.tokens.input, 15)
    assert.equal(totals.screens, 1)
  })
})
