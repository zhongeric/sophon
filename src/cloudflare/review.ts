import type { Ledger } from '../core/ledger.ts'
import { PausedError } from '../core/questions.ts'
import { StopError } from '../core/stop.ts'
import type { LoopResult } from '../core/workflows/code-review-loop.ts'
import type { ReviewRequest } from '../core/workflows/develop.ts'

/**
 * A finished review as the development workflow needs it: the fixes as a commit on GitHub. `error` is the note of a
 * review run that waits with `error`, so that the parent run can restart it (D13).
 */
export type ReviewOutcome =
  | { error: string; waiting?: undefined }
  | { waiting: string; error?: undefined }
  | (LoopResult & { waiting?: undefined; error?: undefined })

/**
 * The methods of PullRequestRuns that a pass calls. The types are local, because this file must typecheck with Node
 * types for its tests, and run.ts needs the Worker types.
 */
export type ReviewRuns = {
  start(request: { ask: string; by: string; full: boolean; owner: string; pr: number; repo: string; ship: boolean; from?: string; acceptancePaths?: string[] }): Promise<{ run: string }>
  outcome(run: string): Promise<ReviewOutcome>
  resumeAfterError(run: string): Promise<{ reason: string; resumed: boolean }>
}

/**
 * The review loop runs as a review run of the new PR, in that PR's own object, as a /review would. The review run has
 * no budget of its own: the budget notices of the parent run count its usage (D23).
 *
 * A review run in `error` is an error of the parent run (D13). The first call that sees it records it and stops the
 * parent, so that D13 counts the restart. The next call, a restart or the admin resume of the parent, resumes the review run.
 */
export async function reviewPass<Id>(
  env: { PULL_REQUESTS: { idFromName(name: string): Id; get(id: Id): ReviewRuns } },
  request: { owner: string; repo: string; by: string },
  ledger: Ledger,
  review: ReviewRequest,
): Promise<LoopResult> {
  const { owner, repo } = request
  const runs = env.PULL_REQUESTS.get(env.PULL_REQUESTS.idFromName(`${owner}/${repo}#${review.pr}`.toLowerCase()))
  const key = `review-run:${review.runId}`
  const errorKey = `review-error:${review.runId}`
  let run = ledger.get<string>(key)
  let outcome = run ? await runs.outcome(run) : undefined
  if (!run || !outcome) {
    const scope = review.from === undefined ? {} : { from: review.from }
    const paths = review.acceptancePaths ?? (review.acceptancePath ? [review.acceptancePath] : [])
    run = (await runs.start({ ask: review.ask, by: request.by, full: review.full, owner, pr: review.pr, repo, ship: false, ...(paths.length ? { acceptancePaths: paths } : {}), ...scope })).run
    ledger.put(key, run)
    outcome = await runs.outcome(run)
  }
  if (outcome.error !== undefined) {
    if (!ledger.get<boolean>(errorKey)) {
      ledger.put(errorKey, true)
      throw new StopError(`review run ${run} stopped: ${outcome.error}`, { transient: true })
    }
    const resume = await runs.resumeAfterError(run)
    // A refused resume keeps the record and counts as a D13 restart, so that the next restart tries the resume again.
    if (!resume.resumed) throw new StopError(`review run ${run} stopped: ${outcome.error}. Its resume was refused: ${resume.reason}`, { transient: true })
    ledger.put(errorKey, false)
    throw new PausedError(resume.reason)
  }
  // A record of an earlier error must not resume a later error without a D13 count.
  if (ledger.get<boolean>(errorKey)) ledger.put(errorKey, false)
  if (outcome.waiting !== undefined) throw new PausedError(outcome.waiting)
  return outcome
}
