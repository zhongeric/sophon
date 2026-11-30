import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { defaultAllowedModels } from '../src/core/workflows/code-review-loop.ts'
import { defaultSwarmModels, swarm, type SwarmInput } from '../src/core/workflows/swarm.ts'
import { loadRepoConfig, nodeSwarm } from '../src/node/platform.ts'
import { developRepo, fakePulls } from './support/develop.ts'
import { credentials, memoryChannel, module } from './support/fixture.ts'
import { scriptedDispatch, type Reply, type Script, type Turn } from './support/scripted-model.ts'

const sources: Record<string, string> = {
  sub: 'export function sub(a: number, b: number): number {\n  return a - b\n}\n',
  mul: 'export function mul(a: number, b: number): number {\n  return a * b\n}\n',
  wrongMul: 'export function mul(a: number, b: number): number {\n  return a + b\n}\n',
  ops: "export { sub } from './sub.ts'\nexport { mul } from './mul.ts'\n",
}
const testOf = (name: string, call: string, expected: number, from: string) =>
  `import assert from 'node:assert/strict'\nimport { test } from 'node:test'\nimport { ${name} } from '../src/${from}.ts'\n\ntest('${name}', () => assert.equal(${call}, ${expected}))\n`
const tests = { mul: testOf('mul', 'mul(2, 3)', 6, 'mul'), ops: testOf('mul', 'mul(2, 4)', 8, 'ops'), sub: testOf('sub', 'sub(5, 3)', 2, 'sub') }

const unitOf = (op: string, model: string, base = 'fails') => ({
  kind: 'build',
  model,
  oracle: { base, commands: ['tests'], files: [`test/${op}.test.ts`] },
  scope: [`src/${op}.ts`],
  task: `Add ${op}(a, b) in src/${op}.ts.`,
})
const plan = (options: { units?: unknown[]; ops?: boolean } = {}) => ({
  frozen: ['test/sub.test.ts', 'test/mul.test.ts', ...(options.ops ? ['test/ops.test.ts'] : [])],
  oracle: { base: 'fails', commands: ['tests'], files: ['test/sub.test.ts', 'test/mul.test.ts', ...(options.ops ? ['test/ops.test.ts'] : [])] },
  summary: 'Adds sub() and mul(), one unit each.',
  title: 'Add sub and mul',
  units: options.units ?? [unitOf('sub', 'claude-opus-5-5'), unitOf('mul', 'gpt-6.2-sol')],
})
/** Cell lines that add files: Claude sessions have Write, Codex sessions have apply_patch. */
const write = (files: Record<string, string>, provider: Turn['provider'] = 'claude') =>
  Object.entries(files).map(([path, content]) =>
    provider === 'claude'
      ? `await tools.Write({ file_path: '/repo/${path}', content: ${JSON.stringify(content)} })`
      : `await tools.apply_patch(${JSON.stringify(['*** Begin Patch', `*** Add File: ${path}`, ...content.replace(/\n$/, '').split('\n').map((line) => `+${line}`), '*** End Patch'].join('\n'))})`,
  )
const rootCell = (submitted: unknown, files: Record<string, string>): Reply => ({ cell: [...write(files), `text(JSON.stringify(await tools.submit_swarm_plan(${JSON.stringify(submitted)})))`].join('\n') })
const submit = (blocked = '') => `text(JSON.stringify(await tools.submit_unit({ summary: 'done', blocked: ${JSON.stringify(blocked)} })))`
const unitId = (turn: Turn) => /Do your unit (r(?:\.\d+)+)/.exec(turn.request)?.[1] ?? (/root oracle fails on the union/.test(turn.request) ? 'r.repair' : '?')
const frozenFiles = (ops = false) => ({ 'test/mul.test.ts': tests.mul, 'test/sub.test.ts': tests.sub, ...(ops ? { 'test/ops.test.ts': tests.ops } : {}) })

/** A build unit that writes the right source of its operation and submits. */
const builds: Script = (turn) => {
  const op = unitId(turn) === 'r.1' ? 'sub' : 'mul'
  return turn.output === null ? { cell: [...write({ [`src/${op}.ts`]: sources[op]! }, turn.provider), submit()].join('\n') } : { text: 'done' }
}

async function runSwarm(script: Script, config?: Record<string, unknown>) {
  const { repo, origin } = developRepo(config)
  const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
  const turns: Turn[] = []
  const pulls = fakePulls()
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
  const deps = await nodeSwarm({ channel: memoryChannel().channel, credentials, dispatch: scriptedDispatch(script, turns), input, log: () => {}, module, pulls: pulls.pulls, repo, runsDir: mkdtempSync(join(tmpdir(), 'factory-swarm-')) })
  const result = await swarm(input, deps)
  const show = (path: string) => execFileSync('git', ['--git-dir', origin, 'show', `factory/swarm-1:${path}`], { encoding: 'utf8', stdio: 'pipe' })
  return { deps, input, pulls, result, show, turns }
}

test('a swarm run plans units, runs them at the same time, checks their union and opens one draft PR', async () => {
  const run = await runSwarm((turn) => (turn.role === 'root' ? (turn.output === null ? rootCell(plan(), frozenFiles()) : { text: 'planned' }) : builds(turn)))
  assert.equal(run.result.status, 'ready', run.result.report)
  assert.equal(run.result.pr?.url, 'https://github.com/acme/app/pull/9')
  assert.equal(run.pulls.state.opened[0]?.head, 'factory/swarm-1')
  assert.equal(run.show('src/sub.ts'), sources.sub)
  assert.equal(run.show('src/mul.ts'), sources.mul)
  assert.equal(run.show('test/mul.test.ts'), tests.mul)
  assert.match(run.result.report, /^\| r\.1 \| claude-opus-5-5 \| src\/sub\.ts \| passed \| 1 \| 1 \|$/m)
  assert.match(run.result.report, /^\| r\.2 \| gpt-6\.2-sol \| src\/mul\.ts \| passed \| 1 \| 1 \|$/m)
  assert.match(run.result.report, /Passed on the union of the units/)
  // The run of a ledger that finished ends again without a model turn.
  const turns = run.turns.length
  assert.equal((await swarm(run.input, run.deps)).status, 'ready')
  assert.equal(run.turns.length, turns)
})

test('the host refuses a root plan that breaks a rail or whose oracle does not give its base value, and the root fixes it', async () => {
  const plans = [
    plan({ units: [unitOf('sub', 'claude-opus-5-5'), { ...unitOf('mul', 'gpt-6.2-sol'), scope: ['src'] }] }),
    plan({ units: [unitOf('sub', 'claude-opus-5-5'), unitOf('mul', 'gpt-6.2-sol', 'passes')] }),
    plan(),
  ]
  let submits = 0
  const run = await runSwarm((turn) => {
    if (turn.role !== 'root') return builds(turn)
    if (turn.output !== null && !/not accepted|refused|Error/i.test(turn.output) && submits > 0) return { text: 'planned' }
    return rootCell(plans[Math.min(submits++, plans.length - 1)], frozenFiles())
  })
  assert.equal(run.result.status, 'ready', run.result.report)
  const outputs = run.turns.filter((turn) => turn.role === 'root').map((turn) => turn.output ?? '').join('\n')
  assert.match(outputs, /unit 2: its scope shares a path with the scope of a sibling/)
  assert.match(outputs, /unit 2: the oracle fails on the base tree with your files, but base says passes/)
})

test('a unit that cannot write outside its scope and fails its oracle gets a second session on the other model family', async () => {
  // The scripted model gives a Codex turn the first tool output of the turn, so the first session counts its calls.
  let calls = 0
  const run = await runSwarm((turn) => {
    if (turn.role === 'root') return turn.output === null ? rootCell(plan(), frozenFiles()) : { text: 'planned' }
    if (unitId(turn) !== 'r.2' || /An earlier session of this unit did not finish/.test(turn.request)) return builds(turn)
    calls += 1
    if (calls === 1)
      return {
        cell: [
          `try { ${write({ 'src/sub.ts': 'x' }, 'codex')[0]}; text('SCOPE WRITE ALLOWED') } catch (error) { text('scope refused: ' + error) }`,
          ...write({ 'src/mul.ts': sources.wrongMul! }, 'codex'),
          submit(),
        ].join('\n'),
      }
    if (calls === 2) return { cell: submit('mul gives the wrong product') }
    return { text: 'done' }
  })
  assert.equal(run.result.status, 'ready', run.result.report)
  assert.match(run.result.report, /^\| r\.2 \| gpt-6\.2-sol \| src\/mul\.ts \| passed \| 2 \| 1 \|$/m)
  const first = run.turns.filter((turn) => turn.provider === 'codex').map((turn) => turn.output ?? '').join('\n')
  assert.match(first, /scope refused: .*(EACCES|permission denied)/i)
  assert.doesNotMatch(first, /SCOPE WRITE ALLOWED/)
  const second = run.turns.filter((turn) => /An earlier session of this unit did not finish/.test(turn.request))
  assert.ok(second.length > 0 && second.every((turn) => turn.provider === 'claude'))
  assert.equal(run.show('src/mul.ts'), sources.mul)
})

test('when the root oracle fails on the union, a repair unit fixes it before the PR', async () => {
  const run = await runSwarm((turn) => {
    if (turn.role === 'root') return turn.output === null ? rootCell(plan({ ops: true }), frozenFiles(true)) : { text: 'planned' }
    if (unitId(turn) === 'r.repair') return turn.output === null ? { cell: [...write({ 'src/ops.ts': sources.ops! }), submit()].join('\n') } : { text: 'done' }
    return builds(turn)
  })
  assert.equal(run.result.status, 'ready', run.result.report)
  assert.match(run.result.report, /Failed on the union of the units\. The repair unit passed\./)
  assert.equal(run.show('src/ops.ts'), sources.ops)
})

test('a unit that fails in both sessions fails the run, with no PR', async () => {
  const run = await runSwarm((turn) => {
    if (turn.role === 'root') return turn.output === null ? rootCell(plan(), frozenFiles()) : { text: 'planned' }
    if (unitId(turn) === 'r.2') return turn.output === null ? { cell: submit('mul needs a package that is not installed') } : { text: 'blocked' }
    return builds(turn)
  })
  assert.equal(run.result.status, 'failed')
  assert.equal(run.result.pr, null)
  assert.equal(run.pulls.state.opened.length, 0)
  assert.match(run.result.report, /1 of 2 units failed: r\.2/)
  assert.match(run.result.report, /^\| r\.2 \| gpt-6\.2-sol \| src\/mul\.ts \| failed: blocked: mul needs a package that is not installed \| 2 \| 0 \|$/m)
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

test('a program unit runs its script on its shards, and a build unit does the failed shard before the union', async () => {
  const program = { kind: 'program', model: 'claude-opus-5-5', oracle: { base: 'passes', commands: ['check:todo'], files: [] }, scope: ['src/sub.ts', 'src/mul.ts'], task: 'Add sub and mul with a generator.' }
  const residue = { kind: 'build', model: 'claude-opus-5-5', oracle: { base: 'fails', commands: ['check:todo', 'tests'], files: ['test/mul.test.ts'] }, scope: ['src/mul.ts'], task: 'Write mul.' }
  const run_program = (mode: string) => `await tools.run_program({ command: 'node .program/gen.mjs {files}', shards: [['src/sub.ts'], ['src/mul.ts']], mode: '${mode}' })`
  const cell = [
    ...write({ '.program/gen.mjs': generator }),
    `try { ${write({ 'src/sub.ts': 'x' })[0]}; text('PROGRAM WRITE ALLOWED') } catch (error) { text('program write refused: ' + error) }`,
    `text('SHARD ' + JSON.stringify(${run_program('shard')}))`,
    `text('UNIT ' + JSON.stringify(${run_program('unit')}))`,
    "text('VIEW ' + JSON.stringify(await tools.Read({ file_path: '/repo/src/mul.ts' })))",
    "try { await tools.submit_program({ summary: 'gen', blocked: '', units: [] }) } catch (error) { text('REFUSED ' + error) }",
    `text(JSON.stringify(await tools.submit_program({ summary: 'A generator writes sub, and mul is residue.', blocked: '', units: [${JSON.stringify(residue)}] })))`,
  ].join('\n')
  const run = await runSwarm((turn) => {
    if (turn.role === 'root') return turn.output === null ? rootCell(plan({ units: [program] }), frozenFiles()) : { text: 'planned' }
    if (turn.role === 'program') return turn.output === null ? { cell } : { text: 'done' }
    return builds(turn)
  }, todoConfig)
  assert.equal(run.result.status, 'ready', run.result.report)
  const output = run.turns
    .filter((turn) => turn.role === 'program' && turn.output !== null)
    .flatMap((turn) => (JSON.parse(turn.output!) as { text: string }[]).map((block) => block.text))
    .join('\n')
  const report = (name: string) => JSON.parse(new RegExp(`^${name} (.*)$`, 'm').exec(output)?.[1] ?? 'null')
  assert.match(output, /program write refused: .*EACCES/)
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
  assert.match(output, /REFUSED Error: these files of failed shards are in the scope of no unit: src\/mul\.ts$/m)
  assert.equal(run.show('src/sub.ts'), sources.sub)
  assert.equal(run.show('src/mul.ts'), sources.mul)
  assert.throws(() => run.show('.program/gen.mjs'))
  assert.match(run.result.report, /^\| r\.1 \| claude-opus-5-5 \| src\/sub\.ts, src\/mul\.ts \| passed \| 1 \| 2 \|$/m)
  assert.match(run.result.report, /^\| r\.1\.1 \| claude-opus-5-5 \| src\/mul\.ts \| passed \| 1 \| 1 \|$/m)
  assert.match(run.result.report, /^\| r\.1 \| 2 \| 2 \| 1 \| 1 \|$/m)
  const turns = run.turns.length
  assert.equal((await swarm(run.input, run.deps)).status, 'ready')
  assert.equal(run.turns.length, turns)
})
