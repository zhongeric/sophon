import assert from 'node:assert/strict'
import { test } from 'node:test'
import { artifactId } from '../src/core/artifacts.ts'
import { asker, PausedError } from '../src/core/questions.ts'
import { runKeys } from '../src/core/workflows/swarm/types.ts'
import { treeRevision } from '../src/core/workflows/swarm/evidence.ts'
import { acceptAnswers, adminChannel, checkedFiles, limits, openBatch, safePath, swarmTarget, waitForBatch } from '../src/cloudflare/swarm-api.ts'
import { developRepo, sources } from './support/develop.ts'
import { memoryLedger } from './support/ledger.ts'
import { mockServices } from './support/mock-services.ts'
import { startWorker, until } from './support/wrangler.ts'

const model = 'claude-opus-5-5'
const question = {
  question: 'Keep add?', why: 'The old API is in use.', options: ['Keep', 'Remove'],
  recommendation: 'Keep', level: 'user' as const, rule: 'scope' as const,
}

test('swarm routes, limits and private answer batches fail closed', async () => {
  assert.equal(swarmTarget('/swarm/Org/repo/5/one')?.run, 'org/repo#5/one')
  for (const path of ['%2e%2e', 'a/b', '.', '', 'repo?']) assert.equal(swarmTarget('/swarm/a/' + path + '/5/one'), undefined)
  for (const value of [{ calls: -1 }, { jobs: 1.1 }, { budget: 20 }, { image: 'user' }, [], null])
    assert.throws(() => limits(value, model))
  for (const path of ['dir/../secret', '/etc/passwd', '.git/config', 'x\\y']) assert.throws(() => safePath(path))
  const ledger = memoryLedger()
  const api = adminChannel(ledger)
  const questions = [{ ...question, id: 'Q1' }]
  const batch = await api.post('one', 'pending', questions)
  assert.equal(await api.answers(batch, questions), null)
  for (const bad of [{ batch: 'old', answers: { Q1: 'Keep' } }, { batch: 'pending', answers: { Q2: 'Keep' } }])
    assert.equal(acceptAnswers(ledger, bad), false)
  const body = { batch: 'pending', answers: { Q1: 'Keep' } }
  assert.ok(acceptAnswers(ledger, body))
  assert.equal(acceptAnswers(ledger, body), false)
  assert.equal((await api.answers(batch, questions))?.[0]?.answer, 'Keep')
})

test('recover a crash between assigning and posting a user question without accepting its recommendation', async () => {
  const ledger = memoryLedger({
    [runKeys.questions]: [{ batch: 'one', question, id: 'Q1', askers: [], answer: null }],
  })
  const channel = adminChannel(ledger)
  const questions = asker(ledger, channel, 'run', () => {})
  await assert.rejects(waitForBatch(ledger, questions, 'one'), PausedError)
  await channel.post('run', 'two', [{ ...question, id: 'Q1' }])
  assert.equal(openBatch(ledger)?.batch, 'one')
  assert.ok(acceptAnswers(ledger, { batch: 'one', answers: { Q1: 'Remove' } }))
  assert.equal((await waitForBatch(ledger, questions, 'one'))[0]?.answer, 'Remove')
  assert.equal(openBatch(ledger)?.batch, 'two')
})

test('download refuses a missing unit, a changed revision, a missing verdict or substituted bytes', async () => {
  const bytes = new TextEncoder().encode('hi')
  const id = await artifactId(bytes)
  const store = { get: async () => bytes, put: async () => id }
  const union = { 'src/sub': { blob: id, size: 2, mode: 0o644 } }
  const revision = await treeRevision('base', [union])
  const evidence = { revision, results: { r: 'pass', 'r.1': 'pass' } }
  const root = { id: 'r', turns: 2, state: 'idle', complete: true, children: ['r.1'] }
  const units = [root, { ...root, id: 'r.1', children: [] }]
  const valid = await checkedFiles('base', union, evidence, units, store)
  assert.equal(valid.files[0]!.base64, 'aGk=')
  await assert.rejects(checkedFiles('base', union, evidence, [root], store))
  await assert.rejects(checkedFiles('changed', union, evidence, units, store))
  await assert.rejects(checkedFiles('base', union, { revision, results: { r: 'pass' } }, units, store))
  bytes[0] = 0
  await assert.rejects(checkedFiles('base', union, evidence, units, store))
})

const call = (name: string, args: object) => 'text(JSON.stringify(await tools.' + name + '(' + JSON.stringify(args) + ')))'
const write = (file: string, content: string) => call('Write', { file_path: '/repo/' + file, content })
const done = call('report', { status: 'done', summary: 'Added sub.' })
const testPath = 'test/sub.test.ts'
const oracle = { base: 'fails', commands: ['tests'], files: [testPath] }
const launchSteps = [
  write(testPath, "import assert from 'node:assert/strict'\nimport { sub } from '../src/sub.ts'\nassert.equal(sub(7, 5), 2)\n"),
  call('start', {
    frozen: [testPath], oracle,
    units: [{ kind: 'build', model, oracle, task: 'Add sub to src/sub.ts', scope: ['src/sub.ts'] }],
  }),
  call('wait_reports', {}),
]
// Wait for detached commands even if a busy local Worker takes more than one default SDK yield interval.
const cell = (text: string) => ({ cell: '// @exec: {"yield_time_ms":120000}\n' + text })
const launch = launchSteps.join('\n')

test('real Worker starts an authenticated NanoCode swarm, recovers a question and exports a checked union', { timeout: 600000 }, async t => {
  const setup = 'test ! -f test/setup-fail.test.ts'
  const { repo } = developRepo({
    stack: 'TypeScript', setup, checks: { smoke: 'true' },
    tests: { pattern: '\\.test\\.ts$', command: 'env -u NODE_TEST_CONTEXT node --test {tests}' },
  })
  let failingSetup = false
  let root = 0
  const mock = await mockServices(repo, {
    owner: 'acme', name: 'app', botLogin: 'factory-bot', issues: { 5: { title: 'Add sub', body: 'Implement subtraction.' } },
    script(turn) {
      if (failingSetup) {
        if (turn.output === null) return cell(launch.replaceAll(testPath, 'test/setup-fail.test.ts'))
        if (turn.output.includes('no baseline result')) return cell(call('report', { status: 'failed', summary: 'Setup failed.' }))
        return { text: 'ok' }
      }
      // A stopped SDK cell can leave its file write, but no start. Retry the operation on its original input.
      if (turn.output?.includes('start your units first')) return cell(launchSteps.slice(1).join('\n'))
      if (turn.output?.includes('still runs. Wait for its report')) return cell(call('wait_reports', {}))
      if (turn.output !== null) return { text: 'ok' }
      if (turn.role !== 'root') return cell(write('src/sub.ts', sources.sub) + '\n' + done)
      root++
      if (root === 1) return { cell: call('report', { status: 'blocked', summary: 'Need a decision.', questions: [question] }) }
      return cell(root === 2 ? launch : call('report', { status: 'done', title: 'Add sub', summary: 'Added sub.' }))
    },
  })
  t.after(() => mock.close())
  const vars = {
    ADMIN_TOKEN: 'admin', GITHUB_TOKEN: 'github-token', GITHUB_API_URL: mock.url,
    MACHINE_URL: mock.url + '/machine', SWARM_IMAGE: 'test-image', ALLOWED_MODELS: model,
    SOPHON_PROVIDER_RPM: JSON.stringify({ claude: 40 }),
    ANTHROPIC_API_KEY: 'anthropic-key', ANTHROPIC_URL: mock.url + '/v1/messages',
  }
  let worker = await startWorker(vars)
  t.after(() => worker.stop())
  let url = '/swarm/acme/app/5/issue-5'
  const send = async (path = '', method = 'GET', body?: unknown, token = 'admin') =>
    fetch(worker.url + url + path, { method, headers: { authorization: 'Bearer ' + token }, body: body === undefined ? undefined : JSON.stringify(body) })
  const show = () => JSON.stringify({
    routes: mock.state.requests.slice(-20), turns: mock.state.turns.map(turn => [turn.role, turn.output?.slice(-500)]),
    log: worker.output().split('\n').filter(line => !line.includes('[wrangler:info]')).slice(-15),
  })
  async function state(expected: string) {
    return until(async () => {
      const response = await send()
      const data = await response.json() as { state: string; pending?: { batch: string }; counts: { calls: number; jobs: number } }
      if (data.state === expected) return data
      if (!['running', 'queued', 'paused'].includes(data.state)) assert.fail(JSON.stringify(data) + '\n' + show())
    }, 150000, show)
  }
  for (const path of ['', '/report', '/artifact', '/resume', '/answer', '/cancel'])
    assert.equal((await send(path, 'POST', {}, 'wrong')).status, 401)
  assert.equal((await send('', 'POST', { budget: 1 })).status, 400)
  assert.equal((await send('', 'POST', { model: 'unknown' })).status, 400)
  assert.equal((await send()).status, 404)
  const body = { calls: 20, jobs: 12 }
  assert.equal((await send('', 'POST', body)).status, 202)
  assert.equal((await send('', 'POST', { calls: 5 })).status, 409)
  assert.deepEqual(await (await send('', 'POST', body)).json(), { run: 'acme/app#5/issue-5', started: false })
  const paused = await state('paused')
  assert.ok(paused.pending)
  assert.equal((await send('/artifact')).status, 409)
  await worker.stop()
  worker = await startWorker(vars, { persistTo: worker.persistTo })
  assert.equal((await state('paused')).counts.calls, paused.counts.calls)
  assert.equal((await send('/answer', 'POST', { batch: 'wrong', answers: { Q1: 'Keep' } })).status, 409)
  assert.equal((await send('/answer', 'POST', { batch: paused.pending.batch, answers: { Q1: 'Keep' } })).status, 202)
  // Interrupt the caller while a base check is in flight. The separate job and its answer survive.
  await until(() => mock.state.jobs[0], 150000, show)
  await worker.stop()
  worker = await startWorker(vars, { persistTo: worker.persistTo })
  const ready = await state('done')
  assert.ok(ready.counts.jobs > 0 && ready.counts.jobs <= body.jobs)
  assert.equal(ready.counts.calls, mock.state.turns.length)
  assert.equal((await send('/resume', 'POST')).status, 409)
  const report = await (await send('/report')).json() as { assembly: { results: Record<string, string> } }
  assert.deepEqual(report.assembly.results, { r: 'pass', 'r.1': 'pass' })
  const response = await send('/artifact')
  assert.equal(response.status, 200, show())
  const result = await response.json() as { files: { path: string; base64: string }[] }
  assert.equal(Buffer.from(result.files.find(file => file.path === 'src/sub.ts')!.base64, 'base64').toString(), sources.sub)
  assert.ok(!mock.state.requests.some(route => /^POST \/repos\//.test(route)))
  assert.equal(ready.counts.jobs, 2)
  assert.equal(mock.state.jobs.filter(job => job.id.endsWith('-command')).length, ready.counts.jobs)
  assert.equal(mock.state.jobs.filter(job => job.id.endsWith('-setup')).length, ready.counts.jobs)
  const before = mock.state.jobs.length
  failingSetup = true
  url = '/swarm/acme/app/5/setup-failure'
  assert.equal((await send('', 'POST', body)).status, 202)
  assert.equal((await state('failed')).counts.jobs, 1)
  assert.deepEqual(mock.state.jobs.slice(before).map(job => job.argv), [['bash', '-c', setup]])
  assert.equal((await send('/artifact')).status, 409)
  failingSetup = false
  url = '/swarm/acme/app/5/limit'
  assert.equal((await send('', 'POST', { calls: 1 })).status, 202)
  assert.equal((await state('stopped')).counts.calls, 1)
  assert.equal((await send('/artifact')).status, 409)
  url = '/swarm/acme/app/5/cancel'
  assert.equal((await send('', 'POST', body)).status, 202)
  assert.equal((await send('/cancel', 'POST')).status, 202)
  await state('stopped')
  assert.equal((await send('/resume', 'POST')).status, 409)
})
