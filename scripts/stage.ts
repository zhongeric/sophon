import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { errorMessage } from '../src/core/errors.ts'

const usage = `Usage: npm run stage -- <pr> [--skip <test file>]... [--all] [--jobs <n>] [--subject <text>]

Merges a PR into staging after the checks of CI pass on this machine, on the merge of the PR into origin/staging:
npm run check, then each test file that the PR can change, each in a process of its own. The PR must target
staging. CI runs the full suite on staging, and npm run promote takes staging to main.

Options:
  --skip <file>  Do not run this test file, for example one that this machine cannot run. The summary names it.
  --all          Run each test file, not only the ones that the PR can change.
  --jobs <n>     Test files that run at the same time (default 4).
  --subject <s>  The subject of the squash commit, in place of the title of the PR. The PR number follows it.`

/** The files whose change can change the result of any test: the toolchain and the config of the tests. */
const global = /^(package\.json|package-lock\.json|tsconfig[^/]*\.json|\.agent-factory\.json|wrangler\.jsonc|containers\/|agents\/)/
/** The files that no test reads, except test/docs.test.ts, which reads README.md. */
const prose = /^(docs\/|[^/]+\.md$|\.github\/)/

/** The files that a test can use: code, and configs such as the wrangler config of a test Worker. */
const sourceFile = /\.(ts|js|mjs|json|jsonc)$/

/**
 * The files of the repository that a source file uses: its relative imports, and each file that it names in a string,
 * from the repository root or from its own directory, for example a test Worker entry or its wrangler config.
 */
export function usesOf(path: string, source: string, files: Set<string>): string[] {
  const imports = [...source.matchAll(/(?:from|import)\s*\(?\s*['"](\.{1,2}\/[^'"]+)['"]/g)].map((match) => posix.join(posix.dirname(path), match[1]!))
  const named = [...source.matchAll(/['"`]([\w./-]+\.[a-z]+)['"`]/g)].flatMap((match) => [match[1]!, posix.join(posix.dirname(path), match[1]!)])
  return [...new Set([...imports, ...named])].filter((file) => files.has(file))
}

/**
 * The test files whose result a change of `changed` can change: each test file that uses a changed file, directly or
 * through other files. A change of a global file gives all test files, and prose gives only test/docs.test.ts.
 */
export function affectedTests(changed: string[], sources: Map<string, string>): string[] {
  const tests = [...sources.keys()].filter((file) => /^test\/[^/]+\.test\.ts$/.test(file)).sort()
  if (changed.some((file) => global.test(file))) return tests
  const files = new Set([...sources.keys(), ...changed])
  const targets = new Set(changed.filter((file) => !prose.test(file)))
  const docs = changed.some((file) => prose.test(file) && file.endsWith('.md') && !file.startsWith('docs/specs/'))
  const reaches = new Map<string, boolean>()
  const reach = (file: string, path: Set<string>): boolean => {
    if (targets.has(file)) return true
    const known = reaches.get(file)
    if (known !== undefined) return known
    if (path.has(file)) return false
    path.add(file)
    const found = usesOf(file, sources.get(file) ?? '', files).some((used) => reach(used, path))
    path.delete(file)
    reaches.set(file, found)
    return found
  }
  return tests.filter((test) => reach(test, new Set()) || (docs && test === 'test/docs.test.ts'))
}

const run = (command: string, args: string[], cwd: string) => execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

/** The source files of src/, test/ and scripts/ in `dir`, by their paths from the repository root. */
function sourcesIn(dir: string): Map<string, string> {
  const sources = new Map<string, string>()
  const walk = (path: string) => {
    for (const entry of readdirSync(join(dir, path), { withFileTypes: true })) {
      const file = posix.join(path, entry.name)
      if (entry.isDirectory()) walk(file)
      else if (sourceFile.test(file)) sources.set(file, readFileSync(join(dir, file), 'utf8'))
    }
  }
  for (const root of ['src', 'test', 'scripts']) if (existsSync(join(dir, root))) walk(root)
  return sources
}

/** Runs one test file in a process group of its own. Resolves with the end of its output and whether it passed. */
function testFile(dir: string, file: string): Promise<{ passed: boolean; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--test', '--test-timeout=300000', file], { cwd: dir, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    const collect = (chunk: Buffer) => (output = (output + chunk.toString()).slice(-20_000))
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    child.on('close', (code) => resolve({ passed: code === 0, output }))
  })
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { all: { type: 'boolean' }, help: { short: 'h', type: 'boolean' }, jobs: { type: 'string' }, skip: { multiple: true, type: 'string' }, subject: { type: 'string' } } })
  const pr = positionals[0]
  if (values.help || !pr || !/^\d+$/.test(pr)) {
    console.log(usage)
    return values.help ? 0 : 2
  }
  const repo = fileURLToPath(new URL('../', import.meta.url))
  const view = JSON.parse(run('gh', ['pr', 'view', pr, '--json', 'baseRefName,headRefOid,isDraft,state,title'], repo)) as { baseRefName: string; headRefOid: string; isDraft: boolean; state: string; title: string }
  if (view.state !== 'OPEN') throw new Error(`PR #${pr} is ${view.state.toLowerCase()}`)
  if (view.baseRefName !== 'staging') throw new Error(`PR #${pr} targets ${view.baseRefName}. Change its base to staging first: gh pr edit ${pr} --base staging`)
  run('git', ['fetch', '-q', 'origin', 'staging', `pull/${pr}/head`], repo)
  const dir = mkdtempSync(join(tmpdir(), `factory-stage-${pr}-`))
  try {
    run('git', ['worktree', 'add', '-q', '--detach', dir, 'origin/staging'], repo)
    try {
      run('git', ['-c', 'user.name=stage', '-c', 'user.email=stage@localhost', '-c', 'commit.gpgsign=false', 'merge', '-q', '--no-ff', '--no-edit', view.headRefOid], dir)
    } catch {
      throw new Error(`PR #${pr} does not merge into origin/staging without conflicts. Merge staging into its branch first`)
    }
    const changed = run('git', ['diff', '--name-only', 'origin/staging', 'HEAD'], dir).split('\n').filter(Boolean)
    // The lock file of the PR gives the packages. With the same lock file, the packages of this checkout serve.
    if (changed.includes('package-lock.json')) run('npm', ['ci', '--no-audit', '--no-fund'], dir)
    else symlinkSync(join(repo, 'node_modules'), join(dir, 'node_modules'))
    console.log(`PR #${pr} (${view.title}): ${changed.length} changed files`)
    try {
      run('npm', ['run', 'check'], dir)
    } catch (error) {
      console.log(`FAILED: npm run check\n${(error as { stdout?: string }).stdout ?? ''}`)
      return 1
    }
    console.log('pass: npm run check')
    const sources = sourcesIn(dir)
    const skip = new Set(values.skip ?? [])
    const tests = (values.all ? [...sources.keys()].filter((file) => /^test\/[^/]+\.test\.ts$/.test(file)).sort() : affectedTests(changed, sources)).filter((file) => !skip.has(file))
    const failed: string[] = []
    const queue = [...tests]
    const worker = async () => {
      for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
        const { passed, output } = await testFile(dir, file)
        console.log(`${passed ? 'pass' : 'FAIL'}: ${file}`)
        if (!passed) {
          failed.push(file)
          console.log(output.split('\n').filter((line) => /^not ok|^\s+(error|expected|actual):/.test(line)).slice(0, 20).join('\n'))
        }
      }
    }
    await Promise.all(Array.from({ length: Math.max(1, Number(values.jobs ?? 4) || 4) }, worker))
    if (skip.size > 0) console.log(`skipped: ${[...skip].join(', ')}`)
    if (failed.length > 0) {
      console.log(`FAILED: ${failed.length} of ${tests.length} test files. PR #${pr} stays open.`)
      return 1
    }
    if (view.isDraft) run('gh', ['pr', 'ready', pr], repo)
    run('gh', ['pr', 'merge', pr, '--squash', '--match-head-commit', view.headRefOid, '--subject', `${values.subject ?? view.title} (#${pr})`], repo)
    console.log(`MERGED into staging: PR #${pr}, after npm run check and ${tests.length} test files`)
    return 0
  } finally {
    try {
      run('git', ['worktree', 'remove', '--force', dir], repo)
    } catch {
      rmSync(dir, { force: true, recursive: true })
    }
  }
}

if (fileURLToPath(import.meta.url) === process.argv[1])
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(`stop: ${errorMessage(error)}`)
      process.exit(2)
    },
  )
