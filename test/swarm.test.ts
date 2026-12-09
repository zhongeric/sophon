import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { systemClock, type Clock } from '../src/core/clock.ts'
import type { Ledger } from '../src/core/ledger.ts'
import type { LiveStatus, StatusReport } from '../src/core/live-status.ts'
import { PausedError, type Channel } from '../src/core/questions.ts'
import type { Prices } from '../src/core/usage.ts'
import { defaultAllowedModels } from '../src/core/workflows/code-review-loop.ts'
import { unitRecord, type UnitRecord } from '../src/core/workflows/swarm/types.ts'
import { defaultSwarmModels, swarm, type SwarmInput } from '../src/core/workflows/swarm.ts'
import { loadRepoConfig, nodeSwarm } from '../src/node/platform.ts'
import { developRepo, fakePulls } from './support/develop.ts'
import { credentials, memoryChannel, module } from './support/fixture.ts'
import { scriptedDispatch, type Reply, type Script, type Turn } from './support/scripted-model.ts'
import { tempDir, type TempOwner } from './support/temp.ts'

const sources: Record<string, string> = {
  sub: 'export function sub(a: number, b: number): number {\n  return a - b\n}\n',
  mul: 'export function mul(a: number, b: number): number {\n  return a * b\n}\n',
  wrongMul: 'export function mul(a: number, b: number): number {\n  return a + b\n}\n',
  ops: "export { sub } from './sub.ts'\nexport { mul } from './mul.ts'\n",
  div: 'export function div(a: number, b: number): number {\n  return a / b\n}\n',
}
const testOf = (name: string, call: string, expected: number, from: string) =>
  `import assert from 'node:assert/strict'\nimport { test } from 'node:test'\nimport { ${name} } from '../src/${from}.ts'\n\ntest('${name}', () => assert.equal(${call}, ${expected}))\n`
const tests: Record<string, string> = { div: testOf('div', 'div(6, 3)', 2, 'div'), mul: testOf('mul', 'mul(2, 3)', 6, 'mul'), ops: testOf('mul', 'mul(2, 4)', 8, 'ops'), sub: testOf('sub', 'sub(5, 3)', 2, 'sub') }

const unitOf = (op: string, model = 'claude-opus-5-5', base = 'fails') => ({
  kind: 'build',
  model,
  oracle: { base, commands: ['tests'], files: [`test/${op}.test.ts`] },
  scope: [`src/${op}.ts`],
  task: `Add ${op} in src/${op}.ts.`,
})
/** The first start of the root: the root oracle, the frozen test files and the units. */
const plan = (options: { units?: unknown[]; extra?: string } = {}) => {
  const files = ['test/sub.test.ts', 'test/mul.test.ts', ...(options.extra ? [`test/${options.extra}.test.ts`] : [])]
  return { frozen: files, oracle: { base: 'fails', commands: ['tests'], files }, units: options.units ?? [unitOf('sub'), unitOf('mul', 'gpt-6.2-sol')] }
}
const frozenFiles = (extra?: string) => ({ 'test/mul.test.ts': tests.mul!, 'test/sub.test.ts': tests.sub!, ...(extra ? { [`test/${extra}.test.ts`]: tests[extra]! } : {}) })

/** Cell lines that add files: Claude sessions have Write, Codex sessions have apply_patch. */
const write = (files: Record<string, string>, provider: Turn['provider'] = 'claude') =>
  Object.entries(files).map(([path, content]) =>
    provider === 'claude'
      ? `await tools.Write({ file_path: '/repo/${path}', content: ${JSON.stringify(content)} })`
      : `await tools.apply_patch(${JSON.stringify(['*** Begin Patch', `*** Add File: ${path}`, ...content.replace(/\n$/, '').split('\n').map((line) => `+${line}`), '*** End Patch'].join('\n'))})`,
  )
/** A cell line that calls a tool and shows its result. */
const call = (tool: string, input: unknown = {}) => `text(JSON.stringify(await tools.${tool}(${JSON.stringify(input)})))`
/** A cell line that calls a tool and shows whether the host refused it. */
const attempt = (label: string, tool: string, input: unknown = {}) =>
  `try { await tools.${tool}(${JSON.stringify(input)}); text('${label} ACCEPTED\\n') } catch (error) { text('${label} REFUSED ' + error + '\\n') }`
const done = (summary = 'done', title?: string) => call('report', { status: 'done', summary, ...(title ? { title } : {}) })
const rootStart = (input: unknown, files: Record<string, string>): Reply => ({ cell: [...write(files), call('start', input), call('wait_reports')].join('\n') })

/** The unit of a model request: the root, or the unit that its first prompt names. */
const idOf = (turn: Turn) => (turn.role === 'root' ? 'r' : (/Do your \w+ unit (r(?:\.\d+)+)/.exec(turn.request)?.[1] ?? '?'))

type View = { record(id: string): UnitRecord | undefined }
/** The number of the current turn of a unit: 1 for its first turn. */
const turnOf = (view: View, turn: Turn) => view.record(idOf(turn))?.turns.length ?? 0
/** True when each unit is idle after at least `count` reports. */
const reported = (view: View, ids: string[], count = 1) => () =>
  ids.every((id) => {
    const record = view.record(id)
    return record?.state === 'idle' && record.reports.length >= count
  })
const isDone = (view: View, ids: string[]) => () => ids.every((id) => view.record(id)?.state === 'idle' && view.record(id)?.reports.at(-1)?.status === 'done')

async function until(condition: () => boolean, ms = 60_000) {
  const end = Date.now() + ms
  while (!condition()) {
    if (Date.now() > end) throw new Error('the condition did not hold in time')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

/** A build unit that writes the right source of its operation, and reports done. */
const builds =
  (ops: Record<string, string>): Script =>
  (turn) => {
    const op = ops[idOf(turn)] ?? 'mul'
    return turn.output === null ? { cell: [...write({ [`src/${op}.ts`]: sources[op]! }, turn.provider), done(`wrote ${op}`)].join('\n') } : { text: 'done' }
  }
const ops = { 'r.1': 'sub', 'r.2': 'mul', 'r.3': 'ops' }
const divs = { 'r.1': 'sub', 'r.2': 'mul', 'r.3': 'div' }

/** The text of the cell outputs of the turns that `pick` selects. */
const outputs = (turns: Turn[], pick: (turn: Turn) => boolean) =>
  turns
    .filter((turn) => pick(turn) && turn.output !== null)
    .flatMap((turn) => {
      const parsed = JSON.parse(turn.output!) as { text?: string }[] | string
      return typeof parsed === 'string' ? [parsed] : parsed.map((block) => block.text ?? '')
    })
    .join('\n')

async function runSwarm(
  t: TempOwner,
  script: (view: View) => Script,
  options: { config?: Record<string, unknown>; wakeMs?: number; channel?: Channel; prices?: Prices; clock?: Clock; status?: LiveStatus } = {},
) {
  const { repo, origin } = developRepo(options.config)
  const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
  const turns: Turn[] = []
  const pulls = fakePulls()
  let ledger: Ledger | undefined
  const view: View = { record: (id) => (ledger ? unitRecord(ledger, id) : undefined) }
  const input: SwarmInput = {
    allowedModels: defaultAllowedModels,
    ask: 'Add sub and mul next to add.',
    base,
    baseRef: 'main',
    config: await loadRepoConfig(repo),
    models: defaultSwarmModels,
    runId: 'swarm-1',
    source: repo,
  }
  const channel = options.channel ?? memoryChannel().channel
  const logs: string[] = []
  const made = await nodeSwarm({ channel, credentials, dispatch: scriptedDispatch(script(view), turns), input, log: (line) => logs.push(line), module, prices: options.prices, pulls: pulls.pulls, repo, runsDir: tempDir(t, 'factory-swarm-') })
  const deps = { ...made, wakeMs: options.wakeMs ?? 0, ...(options.clock ? { clock: options.clock } : {}), ...(options.status ? { status: options.status } : {}) }
  ledger = deps.ledger
  const show = (path: string) => execFileSync('git', ['--git-dir', origin, 'show', `factory/swarm-1:${path}`], { encoding: 'utf8', stdio: 'pipe' })
  const result = await swarm(input, deps).catch((error: unknown) => error as Error)
  return { deps, input, logs, pulls, result, show, turns, view }
}
const ready = (result: Awaited<ReturnType<typeof runSwarm>>['result']) => {
  assert.ok(!(result instanceof Error), String(result))
  assert.equal(result.status, 'ready', result.report)
  return result
}

test('the root starts units, gets their reports in one turn, and reports done when the union passes the root oracle', async (t) => {
  const run = await runSwarm(t, (view) => async (turn) => {
    if (idOf(turn) !== 'r') return builds(ops)(turn)
    const step = turnOf(view, turn)
    if (turn.output !== null) {
      if (step === 1) await until(reported(view, ['r.1', 'r.2']))
      return { text: 'ok' }
    }
    return step === 1 ? rootStart(plan(), frozenFiles()) : { cell: done('Adds sub and mul.', 'Add sub and mul') }
  })
  const result = ready(run.result)
  assert.equal(result.pr?.url, 'https://github.com/acme/app/pull/9')
  assert.equal(run.pulls.state.opened[0]?.head, 'factory/swarm-1')
  assert.equal(run.pulls.state.opened[0]?.title, 'Add sub and mul')
  const body = run.pulls.state.opened[0]?.body ?? ''
  assert.ok(body.startsWith('Adds sub and mul.\n\n<details><summary>'), body)
  assert.match(body, /The root oracle passed on the union of the units: tests on test\/sub\.test\.ts, test\/mul\.test\.ts\./)
  assert.match(body, /^\| r\.2 \| build \| gpt-6\.2-sol \| src\/mul\.ts \| done: wrote mul \| 1 \| 1 \|$/m)
  assert.ok(body.trimEnd().endsWith('</details>'), body)
  assert.equal(run.show('src/sub.ts'), sources.sub)
  assert.equal(run.show('src/mul.ts'), sources.mul)
  assert.equal(run.show('test/mul.test.ts'), tests.mul)
  const root = run.view.record('r')!
  assert.equal(root.turns.length, 2)
  assert.match(root.turns[1]!.prompt, /^- r\.1 \(build, claude-opus-5-5, src\/sub\.ts\): done\. wrote sub$/m)
  assert.match(root.turns[1]!.prompt, /^- r\.2 \(build, gpt-6\.2-sol, src\/mul\.ts\): done\. wrote mul$/m)
  assert.match(result.report, /^\| r\.1 \| build \| claude-opus-5-5 \| src\/sub\.ts \| done: wrote sub \| 1 \| 1 \|$/m)
  assert.match(result.report, /^\| r \| plan \| claude-opus-5-5 \| all \| done: Adds sub and mul\. \| 2 \| 4 \|$/m)
  for (const row of [
    /^\| Units \| 3: 1 plan, 0 program, 2 build \|$/m,
    /^\| Control: ledger rows and storage for each unit \| \d+ rows, \d+ KB \|$/m,
    /^\| Build units done in their first report, by model \| claude-opus-5-5: 1 of 1; gpt-6\.2-sol: 1 of 1 \|$/m,
    /^\| Refused done reports, starts, replaced units and turns of each manager \| r: 0, 1, 0, 2 \|$/m,
    /^\| Reports to the root agent, for each 1,000 units \| 667 \|$/m,
    /^\| r\.2 \| 1 \| no price \|$/m,
    // No model has a price, so the summary of the root has no spend.
    /^- Result: READY\. .*\n- Summary: 3 units: 3 done; spend no price$/m,
  ])
    assert.match(result.report, row)
  // The log tells the directions, the reports and the summary of the tree.
  for (const line of ['r: started r.1 (build), r.2 (build)', 'r.1: reported done', 'r.2: reported done', 'r: reported done', 'summary: 1 units: 1 running; spend $0.0000'])
    assert.ok(run.logs.includes(line), run.logs.join('\n'))
  // A run that ended removes its checkouts, and the run of its ledger ends again without a model turn.
  await run.deps.release()
  const worktrees = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd: run.input.source, encoding: 'utf8' })
  assert.ok(!worktrees.includes(realpathSync(run.deps.dir)), worktrees)
  assert.equal(existsSync(join(run.deps.dir, 'slots', 'slot-1')), false)
  assert.equal(run.show('src/sub.ts'), sources.sub)
  const turns = run.turns.length
  assert.equal((await swarm(run.input, run.deps)).status, 'ready')
  assert.equal(run.turns.length, turns)
})

/** A clock that runs 10,000 times faster than the real one, so that the log gets a summary line in each pass. */
const fastClock = (): Clock => {
  const start = Date.now()
  return { ...systemClock, now: () => start + (Date.now() - start) * 10_000 }
}
const price = { input: 1000, cached_input: 100, cache_write: 1000, output: 1000 }
/** The root of the first test: it starts sub and mul, and reports done after their reports. */
const subAndMul = (view: View): Script => async (turn) => {
  if (idOf(turn) !== 'r') return builds(ops)(turn)
  const step = turnOf(view, turn)
  if (turn.output !== null) {
    if (step === 1) await until(reported(view, ['r.1', 'r.2']))
    return { text: 'ok' }
  }
  return step === 1 ? rootStart(plan(), frozenFiles()) : { cell: done('Adds sub and mul.', 'Add sub and mul') }
}
const usdOf = (text: string) => Number(text.replace(/^\$/, ''))

test('the summary of the root gives the spend of the run from the prices in the log and the report, also after a resume', async (t) => {
  const run = await runSwarm(t, subAndMul, { prices: { 'claude-opus-5-5': price, 'gpt-6.2-sol': price }, clock: fastClock() })
  const result = ready(run.result)
  const summary = /^- Result: READY\. .*\n- Summary: 3 units: 3 done; spend (\$\d+\.\d{4})$/m.exec(result.report)
  assert.ok(summary, result.report)
  const rows = ['r \\(its own agent\\)', 'r\\.1', 'r\\.2'].map((name) => {
    const row = new RegExp(`^\\| ${name} \\| 1 \\| (\\$\\d+\\.\\d{4}) \\|$`, 'm').exec(result.report)
    assert.ok(row, `no priced row for ${name}\n${result.report}`)
    assert.ok(usdOf(row[1]!) > 0, row[0])
    return usdOf(row[1]!)
  })
  // The spend of the root subtree adds the spend of each unit.
  assert.ok(Math.abs(usdOf(summary[1]!) - rows.reduce((sum, usd) => sum + usd, 0)) < 0.0002, `${summary[0]}: ${rows.join(', ')}`)
  // The log gets the summary of the root, with a spend, while the units run.
  assert.ok(
    run.logs.some((line) => /^summary: \d+ units: [^;]*; spend \$\d+\.\d{4}$/.test(line) && !line.endsWith('spend $0.0000')),
    run.logs.join('\n'),
  )
  // A resumed run makes the summaries again from its ledger.
  const again = await swarm(run.input, run.deps)
  assert.equal(again.status, 'ready')
  assert.ok(again.report.includes(summary[0].split('\n')[1]!), again.report)
  assert.match(again.report, new RegExp(`^\\| r\\.2 \\| 1 \\| \\$${rows[2]!.toFixed(4).replace('.', '\\.')} \\|$`, 'm'))
})

test('the live status shows the summary of the run and each turn of a unit, and removes the part of a turn at its end', async (t) => {
  const reports: { id: string | null; report: StatusReport | null }[] = []
  const status: LiveStatus = {
    run: (report) => reports.push({ id: null, report }),
    part: (id, report) => reports.push({ id, report }),
    end: (report) => reports.push({ id: null, report }),
  }
  ready((await runSwarm(t, subAndMul, { clock: fastClock(), status })).result)
  assert.ok(reports.some(({ id, report }) => id === null && report?.state === 'working' && /^\d+ units: .*; spend /.test(report.message ?? '')), JSON.stringify(reports))
  const of = (unit: string) => reports.filter(({ id }) => id === unit).map(({ report }) => report && `${report.title}: ${report.message}`)
  assert.deepEqual(of('r'), ['r plan: turn 1', 'r plan: start', 'r plan: started r.1 (build), r.2 (build)', 'r plan: wait_reports', null, 'r plan: turn 2', 'r plan: report', 'r plan: reported done', null])
  assert.deepEqual(of('r.1'), ['r.1 build: turn 1', 'r.1 build: report', 'r.1 build: reported done', null])
  assert.ok(reports.every(({ report }) => report === null || report.state === 'working'), JSON.stringify(reports))
})

test('a subtree with a model without a price has no spend in its summary', async (t) => {
  // Only gpt-6.2-sol has a price, so the units on claude-opus-5-5 (r and r.1) have no price.
  const run = await runSwarm(t, subAndMul, { prices: { 'gpt-6.2-sol': price }, clock: fastClock() })
  const result = ready(run.result)
  assert.match(result.report, /^- Result: READY\. .*\n- Summary: 3 units: 3 done; spend no price$/m)
  assert.match(result.report, /^\| r \(its own agent\) \| 1 \| no price \|$/m)
  assert.match(result.report, /^\| r\.1 \| 1 \| no price \|$/m)
  const priced = /^\| r\.2 \| 1 \| \$(\d+\.\d{4}) \|$/m.exec(result.report)
  assert.ok(priced && Number(priced[1]) > 0, result.report)
  assert.ok(run.logs.some((line) => /^summary: \d+ units: [^;]*; spend no price$/.test(line)), run.logs.join('\n'))
})

test('the root replaces a failed unit on another model, and the new unit starts from its changes', async (t) => {
  let calls = 0
  const run = await runSwarm(t, (view) => async (turn) => {
    const id = idOf(turn)
    const step = turnOf(view, turn)
    if (id === 'r') {
      if (turn.output !== null) {
        if (step === 1) await until(reported(view, ['r.1', 'r.2']))
        if (step === 2) await until(reported(view, ['r.3']))
        return { text: 'ok' }
      }
      if (step === 1) return rootStart(plan(), frozenFiles())
      if (step === 2) return { cell: [call('replace', { unit: 'r.2', model: 'claude-opus-5-5', keep: true }), call('wait_reports')].join('\n') }
      return { cell: done('Adds sub and mul.', 'Add sub and mul') }
    }
    if (id === 'r.2') {
      // The scripted model gives a Codex turn the first tool output of the turn, so the unit counts its calls.
      if (calls++ > 0) return { text: 'failed' }
      return {
        cell: [
          `try { ${write({ 'src/sub.ts': 'x' }, 'codex')[0]}; text('SCOPE WRITE ALLOWED') } catch (error) { text('scope refused: ' + error) }`,
          ...write({ 'src/mul.ts': sources.wrongMul! }, 'codex'),
          attempt('DONE', 'report', { status: 'done', summary: 'mul' }),
          call('report', { status: 'failed', summary: 'mul gives the wrong product' }),
        ].join('\n'),
      }
    }
    if (id === 'r.3' && turn.output === null) return { cell: [`text('KEPT ' + JSON.stringify(await tools.Read({ file_path: '/repo/src/mul.ts' })))`, ...write({ 'src/mul.ts': sources.mul! }), done('fixed mul')].join('\n') }
    return builds(ops)(turn)
  })
  const result = ready(run.result)
  const second = outputs(run.turns, (turn) => idOf(turn) === 'r.2')
  assert.match(second, /scope refused: .*(EACCES|permission denied)/i)
  assert.doesNotMatch(second, /SCOPE WRITE ALLOWED/)
  assert.match(second, /DONE REFUSED .*the oracle fails/)
  assert.match(run.view.record('r')!.turns[1]!.prompt, /- r\.2 \(build, gpt-6\.2-sol, src\/mul\.ts\): failed\. mul gives the wrong product/)
  assert.match(outputs(run.turns, (turn) => idOf(turn) === 'r.3'), /KEPT .*return a \+ b/)
  assert.ok(run.turns.filter((turn) => idOf(turn) === 'r.3').every((turn) => turn.provider === 'claude'))
  assert.match(result.report, /^\| r\.2 \| build \| gpt-6\.2-sol \| src\/mul\.ts \| replaced \| 1 \| 1 \|$/m)
  assert.match(result.report, /^\| r\.3 \| build \| claude-opus-5-5 \| src\/mul\.ts \| done: fixed mul \| 1 \| 1 \|$/m)
  assert.equal(run.show('src/mul.ts'), sources.mul)
})

test('the host refuses the done report of the root while its union fails the root oracle, and the root starts a unit for the fix', async (t) => {
  const run = await runSwarm(t, (view) => async (turn) => {
    if (idOf(turn) !== 'r') return builds(ops)(turn)
    const step = turnOf(view, turn)
    if (turn.output !== null) {
      if (step === 1) await until(reported(view, ['r.1', 'r.2']))
      if (step === 2) await until(reported(view, ['r.3']))
      return { text: 'ok' }
    }
    if (step === 1) return rootStart(plan({ extra: 'ops' }), frozenFiles('ops'))
    if (step === 2) return { cell: [attempt('DONE', 'report', { status: 'done', summary: 'x', title: 'x' }), call('start', { units: [unitOf('ops')] }), call('wait_reports')].join('\n') }
    return { cell: done('Adds sub, mul and ops.', 'Add sub and mul') }
  })
  const result = ready(run.result)
  assert.match(outputs(run.turns, (turn) => idOf(turn) === 'r'), /DONE REFUSED Error: the oracle fails[^]*test\/ops\.test\.ts/)
  assert.ok(run.logs.some((line) => line.startsWith('r: the host refused report: the oracle fails.')), run.logs.join('\n'))
  assert.equal(run.show('src/ops.ts'), sources.ops)
  assert.match(result.report, /^\| r\.3 \| build \| claude-opus-5-5 \| src\/ops\.ts \| done: wrote ops \| 1 \| 1 \|$/m)
})

test('a done report passes the static rules of the profiles on the changes of its unit', async (t) => {
  const run = await runSwarm(t, (view) => async (turn) => {
    const id = idOf(turn)
    const step = turnOf(view, turn)
    if (id === 'r') {
      if (turn.output !== null) {
        if (step === 1) await until(reported(view, ['r.1', 'r.2']))
        return { text: 'ok' }
      }
      return step === 1 ? rootStart(plan({ units: [{ ...unitOf('sub'), scope: ['src/sub.ts', 'src/sub.log'] }, unitOf('mul')] }), frozenFiles()) : { cell: done('Adds sub and mul.', 'Add sub and mul') }
    }
    if (id === 'r.1' && turn.output === null)
      return {
        cell: [
          ...write({ 'src/sub.ts': sources.sub!, 'src/sub.log': 'debug' }),
          attempt('DONE', 'report', { status: 'done', summary: 'x' }),
          "await tools.Bash({ command: 'rm /repo/src/sub.log' })",
          done('wrote sub'),
        ].join('\n'),
      }
    return builds(ops)(turn)
  })
  ready(run.result)
  assert.match(outputs(run.turns, (turn) => idOf(turn) === 'r.1'), /DONE REFUSED Error: the static rules of the repository refuse these lines:\nsrc\/sub\.log:1: Remove src\/sub\.log from the change/)
  assert.equal(run.view.record('r.1')!.refused, 1)
  assert.throws(() => run.show('src/sub.log'))
})

const userQuestion = { question: 'Keep the old export names?', why: 'The ask does not say.', options: ['Keep them', 'Rename them'], recommendation: 'Keep them', level: 'user', rule: 'scope' }
const runQuestion = { question: 'Use a loop or reduce?', why: 'Both work.', options: ['A loop', 'reduce'], recommendation: 'A loop', level: 'run' }

test('a manager answers the run questions of its units, and the host asks the user each user question one time', async (t) => {
  const memory = memoryChannel()
  const run = await runSwarm(
    t,
    (view) => async (turn) => {
      const id = idOf(turn)
      const step = turnOf(view, turn)
      if (id === 'r') {
        if (turn.output !== null) {
          if (step === 1) await until(reported(view, ['r.1', 'r.2', 'r.3']))
          if (step === 2) await until(isDone(view, ['r.1', 'r.2', 'r.3']))
          return { text: 'ok' }
        }
        if (step === 1) return rootStart(plan({ extra: 'div', units: [unitOf('sub'), unitOf('mul'), unitOf('div')] }), frozenFiles('div'))
        if (step === 2) return { cell: [call('answer', { unit: 'r.2', answers: [{ id: 'Q1', answer: 'A loop' }] }), call('wait_reports')].join('\n') }
        return { cell: done('Adds sub, mul and ops.', 'Add sub and mul') }
      }
      if (step === 1 && turn.output === null) {
        const question = id === 'r.2' ? runQuestion : userQuestion
        return { cell: call('report', { status: 'blocked', summary: 'I need an answer.', questions: [question] }) }
      }
      return builds(divs)(turn)
    },
    { channel: memory.channel },
  )
  ready(run.result)
  assert.equal(memory.posted.length, 1)
  assert.deepEqual(memory.posted[0]!.questions.map((question) => question.question), ['Keep the old export names?'])
  for (const id of ['r.1', 'r.3']) assert.match(run.view.record(id)!.turns[1]!.prompt, /The user answered your question Q1 \("Keep the old export names\?"\): Keep them/)
  assert.match(run.view.record('r.2')!.turns[1]!.prompt, /Your manager answered Q1 \("Use a loop or reduce\?"\): A loop/)
  const reports = run.view.record('r')!.turns[1]!.prompt
  assert.match(reports, /- Q1 \(user\): Keep the old export names\? .*The host asks the user\./)
  assert.match(reports, /- Q1 \(run\): Use a loop or reduce\?/)
})

test('a run waits for the answer of the user, and a resumed run goes on from its ledger', async (t) => {
  const memory = memoryChannel({ 'swarm-1': null })
  const script = (view: View): Script => async (turn) => {
    const id = idOf(turn)
    const step = turnOf(view, turn)
    if (id === 'r') {
      if (turn.output !== null) return { text: 'ok' }
      if (step === 1) return rootStart(plan(), frozenFiles())
      return { cell: isDone(view, ['r.1', 'r.2'])() ? done('Adds sub and mul.', 'Add sub and mul') : call('wait_reports') }
    }
    if (id === 'r.1' && step === 1 && turn.output === null) return { cell: call('report', { status: 'blocked', summary: 'I need an answer.', questions: [userQuestion] }) }
    return builds(ops)(turn)
  }
  const run = await runSwarm(t, script, { channel: memory.channel })
  assert.ok(run.result instanceof PausedError, String(run.result))
  const r2 = run.turns.filter((turn) => idOf(turn) === 'r.2').length
  memory.replies['swarm-1'] = '/answer recommended'
  assert.equal((await swarm(run.input, run.deps)).status, 'ready')
  assert.equal(run.turns.filter((turn) => idOf(turn) === 'r.2').length, r2)
  assert.equal(memory.posted.length, 1)
  assert.equal(run.show('src/sub.ts'), sources.sub)
})

test('a manager gets the reports of its units at most one time in each wake interval', async (t) => {
  const wakeMs = 1_500
  const run = await runSwarm(
    t,
    (view) => async (turn) => {
      if (idOf(turn) !== 'r') return builds(ops)(turn)
      if (turn.output !== null) return { text: 'ok' }
      if (turnOf(view, turn) === 1) return rootStart(plan(), frozenFiles())
      return { cell: isDone(view, ['r.1', 'r.2'])() ? done('Adds sub and mul.', 'Add sub and mul') : call('wait_reports') }
    },
    { wakeMs },
  )
  ready(run.result)
  const starts = run.view.record('r')!.turns.map((turn) => turn.at)
  assert.ok(starts.length >= 2)
  for (let index = 1; index < starts.length; index++) assert.ok(starts[index]! - starts[index - 1]! >= wakeMs, JSON.stringify(starts))
})

test('the root cancels a unit, starts another in its scope, and a message gives a unit a new turn', async (t) => {
  const run = await runSwarm(t, (view) => async (turn) => {
    const id = idOf(turn)
    const step = turnOf(view, turn)
    if (id === 'r') {
      if (turn.output !== null) {
        if (step === 1) await until(reported(view, ['r.1', 'r.2']))
        if (step === 2) await until(() => isDone(view, ['r.3'])() && reported(view, ['r.1'], 2)())
        return { text: 'ok' }
      }
      if (step === 1) return rootStart(plan(), frozenFiles())
      if (step === 2) return { cell: [call('cancel', { unit: 'r.2' }), call('start', { units: [unitOf('mul')] }), call('message', { unit: 'r.1', text: 'Check the name of sub.' }), call('wait_reports')].join('\n') }
      return { cell: done('Adds sub and mul.', 'Add sub and mul') }
    }
    if (id === 'r.2' && turn.output === null) return { cell: call('report', { status: 'failed', summary: 'no time' }) }
    if (id === 'r.1' && step === 2) return turn.output === null ? { cell: done('the name is right') } : { text: 'ok' }
    return builds({ ...ops, 'r.3': 'mul' })(turn)
  })
  const result = ready(run.result)
  assert.match(run.view.record('r.1')!.turns[1]!.prompt, /Message from your manager r: Check the name of sub\./)
  assert.match(result.report, /^\| r\.1 \| build \| claude-opus-5-5 \| src\/sub\.ts \| done: the name is right \| 2 \| 1 \|$/m)
  assert.match(result.report, /^\| r\.2 \| build \| gpt-6\.2-sol \| src\/mul\.ts \| cancelled \| 1 \| 0 \|$/m)
  assert.equal(run.show('src/mul.ts'), sources.mul)
})

test('a plan unit directs its own build units, and neither its subagents nor a build unit can direct units', async (t) => {
  const subagent = `{ const agent = await tools.spawn_agent({ harness: null, model: null, output_contract: { kind: 'string' }, reasoning_mode: null, role: 'scout', task: 'Survey the scope.', thinking: null }); const s = (await tools.wait_agent({ agent_ids: [agent.agent_id], timeout_ms: 20000 })).agents[0].status; text('SUBAGENT ' + s.state + ':' + (s.output ?? s.error) + '\\n') }`
  const children = [unitOf('sub'), unitOf('mul')]
  const run = await runSwarm(t, (view) => async (turn) => {
    const id = idOf(turn)
    const step = turnOf(view, turn)
    if (turn.subagent) {
      if (turn.output !== null) return { text: 'scouted' }
      return { cell: [attempt('SUB REPORT', 'report', { status: 'done', summary: 'x' }), attempt('SUB START', 'start', { units: [] }), "await tools.submit_result({ output: 'scouted' })"].join('\n') }
    }
    if (id === 'r') {
      if (turn.output !== null) {
        if (step === 1) await until(reported(view, ['r.1']))
        return { text: 'ok' }
      }
      const unit = { kind: 'plan', model: 'claude-opus-5-5', oracle: plan().oracle, scope: ['src/sub.ts', 'src/mul.ts'], task: 'Add sub and mul.' }
      return step === 1 ? rootStart(plan({ units: [unit] }), frozenFiles()) : { cell: done('Adds sub and mul.', 'Add sub and mul') }
    }
    if (id === 'r.1') {
      if (turn.output !== null) {
        if (step === 1) await until(reported(view, ['r.1.1', 'r.1.2']))
        return { text: 'ok' }
      }
      if (step > 1) return { cell: done('sub and mul') }
      return {
        cell: [
          subagent,
          call('start', { frozen: [], units: children }),
          attempt('PLAN WRITE', 'Write', { file_path: '/repo/src/sub.ts', content: 'x' }),
          call('wait_reports'),
        ].join('\n'),
      }
    }
    if (turn.output === null && id === 'r.1.1') return { cell: [attempt('BUILD START', 'start', { units: [] }), ...write({ 'src/sub.ts': sources.sub! }), done('wrote sub')].join('\n') }
    return builds({ 'r.1.1': 'sub', 'r.1.2': 'mul' })(turn)
  })
  const result = ready(run.result)
  const sub = outputs(run.turns, (turn) => turn.subagent !== null)
  assert.match(sub, /SUB REPORT REFUSED .*SD14/)
  assert.match(sub, /SUB START REFUSED .*SD14/)
  const planned = outputs(run.turns, (turn) => idOf(turn) === 'r.1' && !turn.subagent)
  assert.match(planned, /SUBAGENT completed:scouted/)
  assert.match(planned, /PLAN WRITE REFUSED .*(EACCES|permission denied)/i)
  assert.match(outputs(run.turns, (turn) => idOf(turn) === 'r.1.1'), /BUILD START REFUSED .*not available/)
  assert.match(result.report, /^\| r\.1 \| plan \| claude-opus-5-5 \| src\/sub\.ts, src\/mul\.ts \| done: sub and mul \| 2 \| 2 \|$/m)
  assert.match(result.report, /^\| r\.1\.2 \| build \| claude-opus-5-5 \| src\/mul\.ts \| done: wrote mul \| 1 \| 1 \|$/m)
  assert.equal(run.show('src/mul.ts'), sources.mul)
})

test('a plan unit at depth 1 starts a plan unit, which directs its own build units', async (t) => {
  const inner = { kind: 'plan', model: 'claude-opus-5-5', oracle: plan().oracle, scope: ['src/sub.ts', 'src/mul.ts'], task: 'Plan sub and mul.' }
  const manager = async (view: View, turn: Turn, children: string[], first: string, summary: string): Promise<Reply> => {
    const step = turnOf(view, turn)
    if (turn.output !== null) {
      if (step === 1) await until(reported(view, children))
      return { text: 'ok' }
    }
    return step === 1 ? { cell: first } : { cell: done(summary) }
  }
  const run = await runSwarm(t, (view) => async (turn) => {
    const id = idOf(turn)
    if (id === 'r') {
      if (turnOf(view, turn) === 1 && turn.output === null) return rootStart(plan({ units: [{ ...inner, task: 'Add sub and mul.' }] }), frozenFiles())
      if (turnOf(view, turn) > 1 && turn.output === null) return { cell: done('Adds sub and mul.', 'Add sub and mul') }
      return manager(view, turn, ['r.1'], '', 'Adds sub and mul.')
    }
    if (id === 'r.1') return manager(view, turn, ['r.1.1'], [call('start', { frozen: [], units: [inner] }), call('wait_reports')].join('\n'), 'r.1.1 planned sub and mul')
    if (id === 'r.1.1') return manager(view, turn, ['r.1.1.1', 'r.1.1.2'], [call('start', { frozen: [], units: [unitOf('sub'), unitOf('mul')] }), call('wait_reports')].join('\n'), 'sub and mul')
    return builds({ 'r.1.1.1': 'sub', 'r.1.1.2': 'mul' })(turn)
  })
  const result = ready(run.result)
  assert.equal(run.view.record('r.1.1')?.depth, 2)
  assert.equal(run.view.record('r.1.1.2')?.depth, 3)
  assert.match(result.report, /^\| r\.1 \| plan \| claude-opus-5-5 \| src\/sub\.ts, src\/mul\.ts \| done: r\.1\.1 planned sub and mul \| 2 \| 2 \|$/m)
  assert.match(result.report, /^\| r\.1\.1 \| plan \| claude-opus-5-5 \| src\/sub\.ts, src\/mul\.ts \| done: sub and mul \| 2 \| 2 \|$/m)
  assert.match(result.report, /^\| r\.1\.1\.1 \| build \| claude-opus-5-5 \| src\/sub\.ts \| done: wrote sub \| 1 \| 1 \|$/m)
  // The summary of r.1 counts the units of its whole subtree.
  assert.match(result.report, /^\| r\.1 \| 4 \| no price \|$/m)
  assert.match(result.report, /^- Summary: 5 units: 5 done; spend no price$/m)
  assert.equal(run.show('src/sub.ts'), sources.sub)
  assert.equal(run.show('src/mul.ts'), sources.mul)
})

test('a root that reports failed ends the run with no PR', async (t) => {
  const run = await runSwarm(t, () => (turn) => (turn.output === null ? { cell: call('report', { status: 'failed', summary: 'The ask needs a database.' }) } : { text: 'ok' }))
  assert.ok(!(run.result instanceof Error))
  assert.equal(run.result.status, 'failed')
  assert.match(run.result.report, /The root reported failed: The ask needs a database\./)
  assert.equal(run.pulls.state.opened.length, 0)
})

/** A config whose todo check fails on each file with a TODO, and names the file in its output. */
const todoConfig = {
  stack: 'TypeScript',
  checks: { smoke: 'node -e "process.exit(0)"', todo: { command: '! grep -Hn TODO {files}', files: '\\.ts$' } },
  tests: { pattern: '\\.test\\.ts$', command: 'env -u NODE_TEST_CONTEXT node --test {tests}' },
}
/** A generator that knows sub and leaves a TODO for each other operation. */
const generator = [
  "import { writeFileSync } from 'node:fs'",
  "const ops = { sub: '-' }",
  'for (const file of process.argv.slice(2)) {',
  "  const name = file.replace(/^src\\//, '').replace(/\\.ts$/, '')",
  "  const body = ops[name] ? 'return a ' + ops[name] + ' b' : 'return 0 // TODO'",
  "  writeFileSync(file, 'export function ' + name + '(a: number, b: number): number {\\n  ' + body + '\\n}\\n')",
  '}',
].join('\n')

test('a program unit runs its script on its shards, and directs a build unit for the failed shard before its union', async (t) => {
  const program = { kind: 'program', model: 'claude-opus-5-5', oracle: { base: 'passes', commands: ['check:todo'], files: [] }, scope: ['src/sub.ts', 'src/mul.ts'], task: 'Add sub and mul with a generator.' }
  const residue = { kind: 'build', model: 'claude-opus-5-5', oracle: { base: 'fails', commands: ['check:todo', 'tests'], files: ['test/mul.test.ts'] }, scope: ['src/mul.ts'], task: 'Write mul.' }
  const runProgram = (mode: string) => `await tools.run_program({ command: 'node .program/gen.mjs {files}', shards: [['src/sub.ts'], ['src/mul.ts']], mode: '${mode}' })`
  const first = [
    ...write({ '.program/gen.mjs': generator }),
    attempt('PROGRAM WRITE', 'Write', { file_path: '/repo/src/sub.ts', content: 'x' }),
    `text('SHARD ' + JSON.stringify(${runProgram('shard')}) + '\\n')`,
    `text('UNIT ' + JSON.stringify(${runProgram('unit')}) + '\\n')`,
    "text('VIEW ' + JSON.stringify(await tools.Read({ file_path: '/repo/src/mul.ts' })) + '\\n')",
    attempt('EARLY DONE', 'report', { status: 'done', summary: 'gen' }),
    attempt('DEEP PLAN', 'start', { units: [{ ...residue, kind: 'plan' }] }),
    call('start', { units: [residue] }),
    attempt('RERUN', 'run_program', { command: 'node .program/gen.mjs {files}', shards: [['src/sub.ts']], mode: 'unit' }),
    call('wait_reports'),
  ].join('\n')
  const run = await runSwarm(
    t,
    (view) => async (turn) => {
      const id = idOf(turn)
      const step = turnOf(view, turn)
      if (id === 'r') {
        if (turn.output !== null) {
          if (step === 1) await until(reported(view, ['r.1']))
          return { text: 'ok' }
        }
        return step === 1 ? rootStart(plan({ units: [program] }), frozenFiles()) : { cell: done('Adds sub and mul.', 'Add sub and mul') }
      }
      if (id === 'r.1') {
        if (turn.output !== null) {
          if (step === 1) await until(reported(view, ['r.1.1']))
          return { text: 'ok' }
        }
        return { cell: step === 1 ? first : done('A generator writes sub, and mul is residue.') }
      }
      return builds({ 'r.1.1': 'mul' })(turn)
    },
    { config: todoConfig },
  )
  const result = ready(run.result)
  const output = outputs(run.turns, (turn) => idOf(turn) === 'r.1')
  const report = (name: string) => JSON.parse(new RegExp(`^${name} (.*)$`, 'm').exec(output)?.[1] ?? 'null')
  assert.match(output, /PROGRAM WRITE REFUSED .*EACCES/)
  for (const [name, failure] of [
    ['SHARD', /^the oracle failed\n--- check:todo \(exit code 1\) ---\nsrc\/mul\.ts:2: +return 0 \/\/ TODO\n$/],
    ['UNIT', /^the oracle failed\n--- check:todo ---\nsrc\/mul\.ts:2: +return 0 \/\/ TODO$/],
  ] as const) {
    const { failed_shards: shards, ...counts } = report(name)
    assert.deepEqual(counts, { run: name === 'SHARD' ? 1 : 2, shards: 2, passed: 1, failed: 1 })
    assert.deepEqual(shards.map((shard: { shard: number; files: string[] }) => [shard.shard, shard.files]), [[2, ['src/mul.ts']]])
    assert.match(shards[0].failure, failure)
  }
  assert.match(output, /VIEW .*return 0 \/\/ TODO/)
  assert.match(output, /EARLY DONE REFUSED [^]*?these files of failed shards are in the scope of no unit: src\/mul\.ts/)
  assert.match(output, /DEEP PLAN REFUSED .*a program unit starts only build units/)
  assert.match(output, /RERUN REFUSED .*cancel your units first: r\.1\.1/)
  assert.equal(run.show('src/sub.ts'), sources.sub)
  assert.equal(run.show('src/mul.ts'), sources.mul)
  assert.throws(() => run.show('.program/gen.mjs'))
  assert.match(result.report, /^\| r\.1 \| program \| claude-opus-5-5 \| src\/sub\.ts, src\/mul\.ts \| done: A generator writes sub, and mul is residue\. \| 2 \| 2 \|$/m)
  assert.match(result.report, /^\| r\.1\.1 \| build \| claude-opus-5-5 \| src\/mul\.ts \| done: wrote mul \| 1 \| 1 \|$/m)
  assert.match(result.report, /^\| r\.1 \| 2 \| 2 \| 1 \| 1 \|$/m)
})

test('an oracle failure that names no file fails no shard, and the program passes when a build unit fixes the file', async (t) => {
  const config = { ...todoConfig, checks: { ...todoConfig.checks, quiet: '! grep -rq TODO src' } }
  const program = { kind: 'program', model: 'claude-opus-5-5', oracle: { base: 'passes', commands: ['check:quiet'], files: [] }, scope: ['src/sub.ts', 'src/mul.ts'], task: 'Add sub and mul with a generator.' }
  const residue = { kind: 'build', model: 'claude-opus-5-5', oracle: { base: 'fails', commands: ['check:quiet', 'tests'], files: ['test/mul.test.ts'] }, scope: ['src/mul.ts'], task: 'Write mul.' }
  const first = [
    ...write({ '.program/gen.mjs': generator }),
    `text('UNIT ' + JSON.stringify(await tools.run_program({ command: 'node .program/gen.mjs {files}', shards: [['src/sub.ts'], ['src/mul.ts']], mode: 'unit' })) + '\\n')`,
    call('start', { units: [residue] }),
    call('wait_reports'),
  ].join('\n')
  const run = await runSwarm(
    t,
    (view) => async (turn) => {
      const id = idOf(turn)
      const step = turnOf(view, turn)
      if (id === 'r') {
        if (turn.output !== null) {
          if (step === 1) await until(reported(view, ['r.1']))
          return { text: 'ok' }
        }
        return step === 1 ? rootStart(plan({ units: [program] }), frozenFiles()) : { cell: done('Adds sub and mul.', 'Add sub and mul') }
      }
      if (id === 'r.1') {
        if (turn.output !== null) {
          if (step === 1) await until(reported(view, ['r.1.1']))
          return { text: 'ok' }
        }
        return { cell: step === 1 ? first : done('A generator writes sub, and a unit writes mul.') }
      }
      return builds({ 'r.1.1': 'mul' })(turn)
    },
    { config },
  )
  ready(run.result)
  const unit = JSON.parse(/^UNIT (.*)$/m.exec(outputs(run.turns, (turn) => idOf(turn) === 'r.1'))?.[1] ?? 'null')
  assert.deepEqual([unit.shards, unit.passed, unit.failed], [2, 2, 0])
  assert.match(unit.failure, /^The oracle fails, and its output names no file of a shard[^]*check:quiet/)
  assert.equal(run.show('src/sub.ts'), sources.sub)
  assert.equal(run.show('src/mul.ts'), sources.mul)
})

/** Cell lines that read a file, then write its new content: a plan gives a new version of the files that it froze. */
const rewrite = (path: string, content: string) => [`await tools.Read({ file_path: '/repo/${path}' })`, `await tools.Write({ file_path: '/repo/${path}', content: ${JSON.stringify(content)} })`]
/** A cell line that gives a new version of the frozen files, and shows the result with a label. */
const version = (label: string, reason: string) => `text('${label} ' + JSON.stringify(await tools.interfaces({ reason: ${JSON.stringify(reason)} })) + '\\n')`

test('a root fixes a frozen test with interfaces after a unit reports blocked, and the run ends ready', async (t) => {
  const files = ['test/sub.test.ts']
  const start = { frozen: files, oracle: { base: 'fails', commands: ['tests'], files }, units: [unitOf('sub')] }
  const question = { question: 'Change test/sub.test.ts to expect 2?', why: 'sub(5, 3) is 2.', options: ['Fix the test', 'Keep the test'], recommendation: 'Fix the test', level: 'run' }
  const run = await runSwarm(t, (view) => async (turn) => {
    const id = idOf(turn)
    const step = turnOf(view, turn)
    if (id === 'r') {
      if (turn.output !== null) {
        if (step === 1) await until(reported(view, ['r.1']))
        if (step === 2) await until(isDone(view, ['r.1']))
        return { text: 'ok' }
      }
      if (step === 1) return rootStart(start, { 'test/sub.test.ts': testOf('sub', 'sub(5, 3)', 3, 'sub') })
      if (step === 2)
        return {
          cell: [...rewrite('test/sub.test.ts', tests.sub!), version('V2', 'sub(5, 3) is 2'), call('message', { unit: 'r.1', text: 'I fixed test/sub.test.ts. Report again.' }), call('wait_reports')].join('\n'),
        }
      return { cell: done('Adds sub.', 'Add sub') }
    }
    if (turn.output !== null) return { text: 'ok' }
    if (step === 1)
      return {
        cell: [...write({ 'src/sub.ts': sources.sub! }), attempt('DONE', 'report', { status: 'done', summary: 'x' }), call('report', { status: 'blocked', summary: 'test/sub.test.ts expects sub(5, 3) to be 3.', questions: [question] })].join('\n'),
      }
    return { cell: done('wrote sub') }
  })
  ready(run.result)
  assert.match(outputs(run.turns, (turn) => idOf(turn) === 'r.1'), /DONE REFUSED Error: the oracle fails/)
  assert.match(outputs(run.turns, (turn) => idOf(turn) === 'r'), /V2 .*"version":2/)
  assert.ok(run.logs.includes('r: interfaces version 2: test/sub.test.ts'), run.logs.join('\n'))
  assert.match(run.view.record('r.1')!.turns[1]!.prompt, /Message from your manager r: I fixed test\/sub\.test\.ts\. Report again\./)
  assert.deepEqual(run.view.record('r')!.frozen, files)
  assert.deepEqual(run.view.record('r.1')!.reports.map((report) => report.status), ['blocked', 'done'])
  assert.equal(run.show('test/sub.test.ts'), tests.sub)
  assert.equal(run.show('src/sub.ts'), sources.sub)
})

test('a unit that was done runs its oracle again on a new version, and a failure goes to its manager as a failed report', async (t) => {
  const run = await runSwarm(t, (view) => async (turn) => {
    const id = idOf(turn)
    const step = turnOf(view, turn)
    if (id === 'r') {
      if (turn.output !== null) {
        if (step === 1) await until(isDone(view, ['r.1', 'r.2']))
        if (step === 3) await until(() => isDone(view, ['r.2'])() && reported(view, ['r.2'], 3)())
        return { text: 'ok' }
      }
      if (step === 1) return rootStart(plan({ units: [unitOf('sub'), unitOf('mul')] }), frozenFiles())
      if (step === 2) return { cell: [...rewrite('test/mul.test.ts', testOf('mul', 'mul(2, 3)', 5, 'mul')), version('V2', 'mul(2, 3) is 5'), call('wait_reports')].join('\n') }
      if (step === 3)
        return { cell: [...rewrite('test/mul.test.ts', tests.mul!), version('V3', 'mul(2, 3) is 6'), call('message', { unit: 'r.2', text: 'The test of mul is right again. Report again.' }), call('wait_reports')].join('\n') }
      return { cell: done('Adds sub and mul.', 'Add sub and mul') }
    }
    if (id === 'r.2' && step === 2) return turn.output === null ? { cell: done('mul is right') } : { text: 'ok' }
    return builds(ops)(turn)
  })
  ready(run.result)
  const root = outputs(run.turns, (turn) => idOf(turn) === 'r')
  assert.match(root, /V2 .*"version":2/)
  assert.match(root, /V2 .*"passed":\["r\.1"\]/)
  assert.match(root, /V2 .*"failed":\["r\.2"\]/)
  assert.match(root, /V3 .*"version":3/)
  // A pass keeps the report of r.1. r.2 reported failed, so the third version does not run its oracle again.
  assert.deepEqual(run.view.record('r.1')!.reports.map((report) => report.status), ['done'])
  assert.deepEqual(run.view.record('r.2')!.reports.map((report) => report.status), ['done', 'failed', 'done'])
  const prompt = run.view.record('r')!.turns[2]!.prompt
  assert.match(prompt, /^- r\.2 \(build, claude-opus-5-5, src\/mul\.ts\): failed\. /m)
  assert.match(prompt, /--- tests \(exit code 1\) ---[^]*6 !== 5/)
  assert.doesNotMatch(prompt, /- r\.1 /)
  assert.equal(run.show('test/mul.test.ts'), tests.mul)
  assert.equal(run.show('src/mul.ts'), sources.mul)
})

test('after its first start, a plan writes only the files that it froze, and a unit cannot write them or call interfaces', async (t) => {
  const run = await runSwarm(t, (view) => async (turn) => {
    const id = idOf(turn)
    const step = turnOf(view, turn)
    if (id === 'r') {
      if (turn.output !== null) {
        if (step === 1) await until(reported(view, ['r.1', 'r.2']))
        return { text: 'ok' }
      }
      if (step === 1) return rootStart(plan(), frozenFiles())
      return {
        cell: [
          attempt('EMPTY', 'interfaces', { reason: 'nothing changed' }),
          attempt('OUTSIDE', 'Write', { file_path: '/repo/src/sub.ts', content: 'x' }),
          attempt('NEW', 'Write', { file_path: '/repo/test/div.test.ts', content: tests.div! }),
          done('Adds sub and mul.', 'Add sub and mul'),
        ].join('\n'),
      }
    }
    if (id === 'r.1' && turn.output === null)
      return {
        cell: [
          "try { await tools.Read({ file_path: '/repo/test/sub.test.ts' }); await tools.Write({ file_path: '/repo/test/sub.test.ts', content: 'x' }); text('UNIT FROZEN ACCEPTED\\n') } catch (error) { text('UNIT FROZEN REFUSED ' + error + '\\n') }",
          attempt('UNIT INTERFACES', 'interfaces', { reason: 'x' }),
          ...write({ 'src/sub.ts': sources.sub! }),
          done('wrote sub'),
        ].join('\n'),
      }
    return builds(ops)(turn)
  })
  ready(run.result)
  const root = outputs(run.turns, (turn) => idOf(turn) === 'r')
  assert.match(root, /EMPTY REFUSED/)
  assert.match(root, /OUTSIDE REFUSED .*(EACCES|permission denied)/i)
  assert.match(root, /NEW REFUSED .*(EACCES|permission denied)/i)
  const unit = outputs(run.turns, (turn) => idOf(turn) === 'r.1')
  assert.match(unit, /UNIT FROZEN REFUSED .*(EACCES|permission denied)/i)
  assert.match(unit, /UNIT INTERFACES REFUSED .*not available/)
  assert.deepEqual(run.view.record('r')!.frozen, ['test/sub.test.ts', 'test/mul.test.ts'])
  assert.equal(run.show('src/sub.ts'), sources.sub)
  assert.equal(run.show('test/sub.test.ts'), tests.sub)
  assert.throws(() => run.show('test/div.test.ts'))
})

test('a root that reports blocked three times in a row with no change ends the run as failed', async (t) => {
  const run = await runSwarm(t, () => (turn) =>
    turn.output === null ? { cell: call('report', { status: 'blocked', summary: 'I need an answer.', questions: [runQuestion] }) } : { text: 'ok' },
  )
  assert.ok(!(run.result instanceof Error), String(run.result))
  assert.equal(run.result.status, 'failed')
  assert.match(run.result.report, /blocked 3 times in a row/)
  assert.equal(run.view.record('r')!.turns.length, 3)
  assert.equal(run.pulls.state.opened.length, 0)
})

test('a grandchild can pass locally and still block delivery on the assembled tree', async (t) => {
  const files = {
    ...frozenFiles(),
    'test/signed.test.ts': tests.sub + "\ntest('negative differences must be preserved', () => assert.equal(sub(3, 5), -2))\n",
  }
  const parent = { ...unitOf('sub'), kind: 'plan' }
  const leaf = { ...unitOf('sub'), task: 'Preserve negative differences.', oracle: { base: 'fails', commands: ['tests'], files: ['test/signed.test.ts'] } }
  const sibling = { ...unitOf('mul'), scope: ['src/mul.ts', 'src/math.ts'] }
  const first = { ...plan({ units: [parent, sibling] }), frozen: Object.keys(files) }
  const run = await runSwarm(t, (view) => async (turn) => {
    const id = idOf(turn)
    const step = turnOf(view, turn)
    if (id === 'r.1.1' || id === 'r.2') {
      if (turn.output !== null) return { text: 'ok' }
      const changes: Record<string, string> = id === 'r.1.1'
        ? { 'src/sub.ts': "import { add } from './math.ts'\nexport const sub = (a: number, b: number) => add(a, -b)\n" }
        : { 'src/mul.ts': sources.mul!, 'src/math.ts': 'export const add = (a: number, b: number) => Math.max(0, a + b)\n' }
      return { cell: [...write(changes), done('Local examples pass.')].join('\n') }
    }
    if (turn.output !== null) {
      if (step === 1) await until(reported(view, id === 'r' ? ['r.1', 'r.2'] : ['r.1.1']))
      return { text: 'ok' }
    }
    if (id === 'r.1') return { cell: step === 1 ? [call('start', { frozen: [], units: [leaf] }), call('wait_reports')].join('\n') : done('Subtraction works.') }
    if (step === 1) return rootStart(first, files)
    return { cell: [attempt('UNION', 'report', { status: 'done', summary: 'Both operations work.', title: 'Add operations' }), call('report', { status: 'failed', summary: 'The sibling breaks the leaf check.' })].join('\n') }
  })
  assert.ok(!(run.result instanceof Error))
  assert.equal(run.result.status, 'failed', run.result.report)
  assert.equal(run.pulls.state.opened.length, 0)
  assert.match(run.result.report, /\| r\.1\.1 \|[^\n]*test\/signed.test.ts[^\n]*fail \(exit 1[^\n]*negative differences must be preserved/)
  assert.match(run.result.report, /\| r\.2 \|[^\n]*\| pass \|/)
})
