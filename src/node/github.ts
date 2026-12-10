import { failureExcerpt, readCi } from '../core/ci.ts'
import { systemClock, type Clock } from '../core/clock.ts'
import { errorMessage } from '../core/errors.ts'
import { mergePull } from '../core/merge.ts'
import type { PullRequests } from '../core/platform.ts'
import { gh } from './channels.ts'

const logTailChars = 6_000

/** The attempts to open a PR, and the wait before the second one: GitHub answers a create with a transient error at times. */
const openAttempts = 3
const openRetryMs = 5_000

/** gh api gives the HTTP status of a failed call only in its error text, for example "... (HTTP 409)". */
const httpStatus = (error: unknown): number | undefined => {
  const status = /\(HTTP (\d{3})\)/.exec(errorMessage(error))?.[1]
  return status === undefined ? undefined : Number(status)
}

/** The PRs and CI of the repository at `repo`, through the gh CLI and its login. */
export function ghPullRequests(repo: string, baseRef: string, clock: Pick<Clock, 'sleep'> = systemClock): PullRequests {
  const run = gh(repo)
  const get = async <T>(path: string) => JSON.parse(await run(['api', path])) as T
  const put = async <T>(path: string, body: Record<string, unknown>) =>
    JSON.parse(await run(['api', path, '--method', 'PUT', ...Object.entries(body).flatMap(([key, value]) => ['-f', `${key}=${value}`])])) as T
  return {
    async open({ head, title, body }) {
      // A create that fails can still make the PR, so each attempt looks for an open PR first.
      for (let attempt = 1; ; attempt++)
        try {
          const open = JSON.parse(await run(['pr', 'list', '--head', head, '--state', 'open', '--json', 'number,url'])) as { number: number; url: string }[]
          if (open[0]) return open[0]
          const url = (await run(['pr', 'create', '--draft', '--base', baseRef, '--head', head, '--title', title, '--body-file', '-'], body)).trim().split('\n').at(-1)!
          return { number: Number(/\/pull\/(\d+)/.exec(url)?.[1]), url }
        } catch (error) {
          if (attempt >= openAttempts) throw error
          await clock.sleep(openRetryMs * attempt)
        }
    },
    async ready(pr) {
      if ((JSON.parse(await run(['pr', 'view', String(pr), '--json', 'isDraft'])) as { isDraft: boolean }).isDraft) await run(['pr', 'ready', String(pr)])
    },
    async update(pr, { body }) {
      await run(['pr', 'edit', String(pr), '--body-file', '-'], body)
    },
    // The merge API merges immediately or refuses. gh pr merge can add the PR to a merge queue.
    // The answer gives the merge commit, so the host does not make a second call after the merge.
    merge: (pr, { method, sha }) => mergePull(put, get, `repos/{owner}/{repo}/pulls/${pr}`, method, sha, httpStatus),
    async comment(pr, body) {
      await run(['pr', 'comment', String(pr), '--body-file', '-'], body)
    },
    ci: (sha) => readCi(get, 'repos/{owner}/{repo}', sha),
    async failureLog(job) {
      if (job.run === null) return `No log: see ${job.url}`
      try {
        return failureExcerpt(await run(['run', 'view', String(job.run), '--log-failed']), logTailChars)
      } catch (error) {
        // The run can still go on, the log can be expired, or the failed check can have no step log.
        return `No log: see ${job.url} (${errorMessage(error)})`.slice(0, logTailChars)
      }
    },
    async rerunFailedJobs(id) {
      try {
        await run(['api', `repos/{owner}/{repo}/actions/runs/${id}/rerun-failed-jobs`, '--method', 'POST'])
        return { started: true }
      } catch (error) {
        // Without Actions write, GitHub refuses the rerun with 403. A rate limit also answers 403, but it is an error, as in
        // the Worker (GitHubError.rateLimited).
        if (httpStatus(error) !== 403 || /rate limit/i.test(errorMessage(error))) throw error
        return { started: false, reason: errorMessage(error) }
      }
    },
  }
}
