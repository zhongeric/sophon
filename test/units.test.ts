import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { RepoConfig } from '../src/core/checks.ts'
import { isStrictPath } from '../src/core/profiles.ts'
import { checkShards, checkUnits, namedFiles, oracleCommands, providerOf, unitLimits, type Parent, type UnitInput } from '../src/core/units.ts'

const config: RepoConfig = {
  stack: 'TypeScript',
  checks: { typecheck: 'npm run typecheck', lint: { command: 'npx eslint {files}', files: '\\.ts$' } },
  ci: { test: 'npm test' },
  tests: { pattern: '\\.test\\.ts$', command: 'node --test {tests}' },
}
const context = { allowedModels: ['claude-opus-5-5', 'gpt-6.2-sol'], config, isProtected: (path: string) => path === 'package.json', isStrict: isStrictPath }
const root: Parent = { depth: 0, frozen: ['src/api.ts', 'test/a.test.ts'], id: 'r', scope: [''], siblings: [] }

const unit = (change: Partial<UnitInput> = {}): UnitInput => ({
  kind: 'build',
  model: 'claude-opus-5-5',
  oracle: { base: 'fails', commands: ['check:typecheck', 'tests'], files: ['test/a.test.ts'] },
  scope: ['src/a'],
  task: 'Port module a.',
  ...change,
})

test('units that keep the rails get IDs after the children that the parent has', () => {
  const units = checkUnits({ ...root, siblings: [['lib'], ['docs']] }, [unit(), unit({ kind: 'program', scope: ['src/b', 'src/c.ts'] })], context)
  assert.deepEqual(
    units.map((each) => [each.id, each.kind, each.scope]),
    [
      ['r.3', 'build', ['src/a']],
      ['r.4', 'program', ['src/b', 'src/c.ts']],
    ],
  )
  assert.deepEqual(units[0]?.oracle, { base: 'fails', commands: ['check:typecheck', 'tests'], files: ['test/a.test.ts'] })
})

test('a unit model runs on the harness of its family', () => {
  assert.deepEqual(['gpt-6.2-sol', 'gemini-4-carbon', 'claude-opus-5-5'].map(providerOf), ['codex', 'antigravity', 'claude'])
})

test('a run has a depth of 5: a plan unit below the root starts plan and program units, and a unit at depth 4 starts build units', () => {
  assert.equal(unitLimits.depth, 5)
  const inner: Parent = { depth: 1, frozen: [], id: 'r.2', scope: ['src'], siblings: [] }
  const units = checkUnits(inner, [unit({ kind: 'plan', scope: ['src/a'] }), unit({ kind: 'program', scope: ['src/b'] })], context)
  assert.deepEqual(units.map((each) => [each.id, each.kind]), [['r.2.1', 'plan'], ['r.2.2', 'program']])
  const deep: Parent = { depth: 4, frozen: [], id: 'r.1.1.1.1', scope: ['src'], siblings: [] }
  assert.deepEqual(checkUnits(deep, [unit()], context).map((each) => [each.id, each.kind]), [['r.1.1.1.1.1', 'build']])
})

test('each rail of a unit gives one problem that names it', () => {
  const inner: Parent = { depth: 1, frozen: [], id: 'r.2', scope: ['src'], siblings: [] }
  const cases: [Parent, unknown, RegExp][] = [
    [root, [], /^give at least one unit$/],
    [root, [unit({ task: ' ' })], /^unit 1: task is empty$/],
    [root, [unit({ kind: 'module' as never })], /^unit 1: kind must be one of plan, program, build$/],
    [root, [unit({ scope: [] })], /^unit 1: scope needs at least one path$/],
    [root, [unit({ scope: ['../x'] })], /^unit 1: "\.\.\/x" must be relative/],
    [inner, [unit({ scope: ['lib/x'] })], /^unit 1: "lib\/x" is outside the scope of r\.2$/],
    [root, [unit({ scope: ['package.json'] })], /^unit 1: "package\.json" is a protected path/],
    [root, [unit({ scope: ['agents/builder.md'] })], /^unit 1: "agents\/builder\.md" is a path of the strict loop/],
    [root, [unit({ scope: ['src'] })], /^unit 1: its scope holds src\/api\.ts, which r froze$/],
    [root, [unit({ scope: ['src/a'] }), unit({ scope: ['src/a/deep'] })], /^unit 2: its scope shares a path with the scope of a sibling$/],
    [root, [unit({ oracle: { base: 'fails', commands: [], files: [] } })], /^unit 1: the oracle needs at least one command$/],
    [root, [unit({ oracle: { base: 'fails', commands: ['npm test'], files: [] } })], /^unit 1: the oracle command npm test must be check:<name>, ci:<name> or tests$/],
    [root, [unit({ oracle: { base: 'fails', commands: ['check:nope'], files: [] } })], /^unit 1: the oracle command check:nope names no check/],
    [root, [unit({ oracle: { base: 'fails', commands: ['tests'], files: [] } })], /^unit 1: the oracle command tests needs files$/],
    [root, [unit({ oracle: { base: 'fails', commands: ['tests'], files: ['src/a/a.test.ts'] } })], /^unit 1: the oracle file src\/a\/a\.test\.ts is in its own scope/],
    [root, [unit({ oracle: { base: 'maybe' as never, commands: ['ci:test'], files: [] } })], /^unit 1: oracle\.base must be fails or passes$/],
    [root, [unit({ model: 'claude-haiku-5-5' })], /^unit 1: the model claude-haiku-5-5 is not in the allowed list/],
    [{ ...inner, depth: 4 }, [unit({ kind: 'plan', scope: ['src/x'] })], /^unit 1: a plan unit at depth 5 cannot have children, because the depth limit is 5$/],
    [{ ...inner, depth: 4 }, [unit({ kind: 'program', scope: ['src/x'] })], /^unit 1: a program unit at depth 5 cannot have children/],
    [{ ...inner, depth: 5 }, [unit({ scope: ['src/x'] })], /^this unit is at the depth limit of 5/],
    [{ ...root, siblings: Array.from({ length: unitLimits.children }, (_, index) => [`d${index}`]) }, [unit()], /^a unit has at most 200 children$/],
  ]
  for (const [parent, input, expected] of cases) {
    const problems = (() => {
      try {
        checkUnits(parent, input, context)
        return []
      } catch (error) {
        return (error as Error).message.split('\n')
      }
    })()
    assert.equal(problems.length, 1, JSON.stringify({ input, problems }))
    assert.match(problems[0]!, expected)
  }
})

test('the shards of a program are files in its scope, each in one shard', () => {
  const program = { id: 'r.1', scope: ['src/a', 'src/b.ts'] }
  assert.deepEqual(checkShards(program, [['src/a/x.ts', 'src/a/y.ts'], ['src/b.ts']], context), [['src/a/x.ts', 'src/a/y.ts'], ['src/b.ts']])
  const cases: [unknown, RegExp][] = [
    [[], /^give at least one shard$/],
    [[[]], /^shard 1: a shard is a list of one or more files$/],
    [[['src/a/x.ts'], 'src/b.ts'], /^shard 2: a shard is a list of one or more files$/],
    [[['src/a/../c.ts']], /^shard 1: "src\/a\/\.\.\/c\.ts" must be relative to the repository root, without \.\.$/],
    [[['src/c.ts']], /^shard 1: "src\/c\.ts" is outside the scope of r\.1$/],
    [[['src/a/x.ts'], ['src/b.ts', 'src/a/x.ts']], /^shard 2: "src\/a\/x\.ts" is also in an earlier shard$/],
    [Array.from({ length: unitLimits.shards + 1 }, (_, index) => [`src/a/${index}.ts`]), /^a program has at most 100000 shards$/],
  ]
  const problems = (scope: string[], input: unknown) => {
    try {
      checkShards({ id: 'r.1', scope }, input, context)
      return []
    } catch (error) {
      return (error as Error).message.split('\n')
    }
  }
  for (const [input, expected] of cases) assert.match(problems(program.scope, input)[0] ?? '', expected, JSON.stringify(input).slice(0, 200))
  assert.match(problems(['agents'], [['agents/builder.md']])[0] ?? '', /is a path of the strict loop/)
  const many = problems(program.scope, Array.from({ length: 30 }, () => ['lib/x.ts']))
  assert.deepEqual([many.length, many.at(-1)], [21, 'and 10 more problems'])
})

test('the failed shards of a program in mode unit are the files that the output names', () => {
  const files = ['src/a.ts', 'src/b.ts', 'src/c.ts', 'lib/d.ts']
  const output = ['src/a.ts(3,5): error TS2345', '/work/slot-1/src/b.ts:7:1 - error', 'src/c.tsx: no file', 'see lib/d.ts.', 'xsrc/a.ts'].join('\n')
  assert.deepEqual(namedFiles(output, files), ['src/a.ts', 'src/b.ts', 'lib/d.ts'])
  assert.deepEqual(namedFiles('Error: the build failed', files), [])
  // A base name alone counts when it is the name of one file only, and not when a path of another directory ends with it.
  const tests = ['test/a.test.ts', 'test/b.test.ts', 'src/x/c.ts', 'src/y/c.ts']
  assert.deepEqual(namedFiles("[ 'a.test.ts', 'c.ts' ]\nat /work/other/b.test.ts:3", tests), ['test/a.test.ts'])
})

test('an oracle resolves to command lines of the base config, and a files command runs only on matching changed files', () => {
  const oracle = { base: 'fails' as const, commands: ['check:typecheck', 'check:lint', 'ci:test', 'tests'], files: ['test/a.test.ts', 'test/b.test.ts'] }
  assert.deepEqual(oracleCommands(oracle, config, ['src/a.ts', 'README.md']), [
    { command: 'npm run typecheck', name: 'check:typecheck' },
    { command: "npx eslint 'src/a.ts'", name: 'check:lint' },
    { command: 'npm test', name: 'ci:test' },
    { command: "node --test 'test/a.test.ts' 'test/b.test.ts'", name: 'tests' },
  ])
  assert.deepEqual(
    oracleCommands({ ...oracle, commands: ['check:lint'] }, config, ['README.md']),
    [],
  )
  const perFile = { ...config, tests: { command: 'node --test {test}', pattern: '' } }
  assert.deepEqual(
    oracleCommands({ ...oracle, commands: ['tests'] }, perFile, []).map((line) => line.command),
    ["node --test 'test/a.test.ts'", "node --test 'test/b.test.ts'"],
  )
})
