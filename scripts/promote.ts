import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { errorMessage } from '../src/core/errors.ts'

const usage = `Usage: npm run promote [-- --merge]

Opens the PR from staging to main, through the branch promote, or moves it to the head of staging. With --merge, it
waits for the CI of that PR, and merges it with a merge commit when the CI passes, so that staging and main keep one
history. It never deploys.`

const branch = 'promote'

/** GitHub starts the CI of a push some seconds after it. Until then the PR has no checks, and gh pr checks fails. */
const checksStartMs = 10 * 60_000

const run = (command: string, args: string[], cwd: string) => execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { help: { short: 'h', type: 'boolean' }, merge: { type: 'boolean' } } })
  if (values.help) {
    console.log(usage)
    return 0
  }
  const repo = fileURLToPath(new URL('../', import.meta.url))
  run('git', ['fetch', '-q', 'origin', 'main', 'staging'], repo)
  const subjects = run('git', ['log', '--format=%s', 'origin/main..origin/staging'], repo).split('\n').filter(Boolean)
  if (subjects.length === 0) {
    console.log('staging has no change that main does not have')
    return 0
  }
  const head = run('git', ['rev-parse', 'origin/staging'], repo)
  run('git', ['push', '-q', '--force', 'origin', `${head}:refs/heads/${branch}`], repo)
  const title = `Promote staging to main (${subjects.length} changes)`
  const body = ['Merges staging into main with a merge commit, after its CI passes.', '', ...subjects.map((subject) => `- ${subject}`)].join('\n')
  const open = JSON.parse(run('gh', ['pr', 'list', '--head', branch, '--base', 'main', '--state', 'open', '--json', 'number'], repo)) as { number: number }[]
  const pr = open[0] ? String(open[0].number) : (/\/pull\/(\d+)/.exec(run('gh', ['pr', 'create', '--base', 'main', '--head', branch, '--title', title, '--body', body], repo))?.[1] ?? '')
  if (open[0]) run('gh', ['pr', 'edit', pr, '--title', title, '--body', body], repo)
  console.log(`PR #${pr}: ${title}`)
  if (!values.merge) return 0
  const until = Date.now() + checksStartMs
  while (run('gh', ['pr', 'view', pr, '--json', 'statusCheckRollup', '--jq', '.statusCheckRollup | length'], repo) === '0') {
    if (Date.now() > until) {
      console.log(`FAILED: PR #${pr} has no checks ${checksStartMs / 60_000} minutes after the push. Run npm run promote again.`)
      return 1
    }
    await new Promise((done) => setTimeout(done, 10_000))
  }
  try {
    execFileSync('gh', ['pr', 'checks', pr, '--watch', '--fail-fast', '--interval', '30'], { cwd: repo, stdio: 'inherit' })
  } catch {
    console.log(`FAILED: the CI of PR #${pr} did not pass. Fix staging, and run npm run promote again.`)
    return 1
  }
  run('gh', ['pr', 'merge', pr, '--merge', '--match-head-commit', head, '--subject', `${title} (#${pr})`], repo)
  console.log(`MERGED: PR #${pr} into main`)
  return 0
}

if (fileURLToPath(import.meta.url) === process.argv[1])
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(`stop: ${errorMessage(error)}`)
      process.exit(2)
    },
  )
