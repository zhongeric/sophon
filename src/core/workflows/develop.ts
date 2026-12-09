import type { Contracts } from 'nanocode-ts'
import { acceptanceFile, acceptanceLines, checkAcceptanceConfig, parseAcceptance, type AcceptanceCase, type AcceptanceResult, type BaseExpectation } from '../acceptance.ts'
import type { CiJob } from '../ci.ts'
import type { FailedFinalCheck, MergeMethod, RepoConfig } from '../checks.ts'
import { systemClock, type Clock } from '../clock.ts'
import { build, intake, plan, writeSpec, type BuildLog, type DevelopContext } from '../develop-steps.ts'
import { step, type Ledger } from '../ledger.ts'
import { alarmLines, keepFailure } from '../planned-stop.ts'
import { frozenAsk, inScope, overlap, renderPlan, route, routeQuestions, type Intake, type Plan, type PlanTask, type Route } from '../plan.ts'
import type { AgentStore, Branch, Branches, Checker, Files, Guides, MergeRefusal, PullRequests, RerunStart, Signing } from '../platform.ts'
import { forbiddenPaths, presentProfiles, profilesById } from '../profiles.ts'
import { branchesSection, pruneBranches, reasonOf, type BranchFacts, type BranchRun, type PruneResult } from '../prune.ts'
import type { Credentials, Provider } from '../providers.ts'
import { asker, commentLimit, decisionLists, decisions, PausedError, type Answer, type Channel, type Question } from '../questions.ts'
import type { ModelChoice } from '../roles.ts'
import { signingLine, type SigningRecord } from '../signing.ts'
import { StopError } from '../stop.ts'
import { budgetGate, checkPriced, resolveBudget, usageOf, usageSection, zeroTokens, type Prices, type RunUsage, type UsageRow } from '../usage.ts'
import { checkAllowedModels, checkFamilySwap, decisionSections, defaultAllowedModels, loopModelIds, providersOf, type Criterion, type LoopModels, type LoopResult } from './code-review-loop.ts'

/** The models of the development roles. The planner model runs both turns of the planner session, the intake and the plan (D19). */
export type DevelopModels = Record<'spec' | 'planner' | 'builder', ModelChoice>

const opus: ModelChoice = { provider: 'claude', model: 'claude-opus-5-5' }

/** Spec, planner and builders run on Opus 5.5, the strongest writer of the allowed models. */
export const defaultDevelopModels: DevelopModels = { spec: opus, planner: { ...opus, thinking: 'high' }, builder: { ...opus, thinking: 'high' } }

/** The development models with the overrides. The planner model runs the intake turn (D19), so a stale `intake` key goes away. */
export function developModels(overrides: Partial<DevelopModels> = {}): DevelopModels {
  const { spec, planner, builder } = { ...defaultDevelopModels, ...overrides }
  return { spec, planner, builder }
}

export type DevelopInput = {
  runId: string
  /** The ask, verbatim. */
  ask: string
  /** The base commit, and the branch that the PR targets. */
  base: string
  baseRef: string
  /** What is developed, for the report, for example a path and a branch. */
  source: string
  config: RepoConfig
  models: { develop: DevelopModels; review: LoopModels }
  /** The models that the run accepts. Default: defaultAllowedModels. */
  allowedModels?: string[]
  /** A small hotfix: the host takes every recommendation without asking. */
  hotfix?: boolean
  /** A spec stage before the plan (D19). */
  spec?: boolean
  acceptance?: AcceptanceCase
  /** The full review loop, also for a docs or tests only change. */
  full?: boolean
  /** At most this many builders at the same time. */
  parallel?: number
  /** The cost budget in USD, for the development agents and the review loop together. */
  budget?: number
  /** A budget of the current invocation, for example --budget on a resume. It replaces the budget, and the ledger does not record it. */
  budgetOverride?: number
  /** The issue that the PR closes. */
  issue?: number
}

/**
 * `branch` is the PR head branch. `base` is the current merge base of the change (D16). Default: the base of the input.
 * `from` is the head after the last pass: the pass reviews only the changes after it (D22). Default: the whole change.
 */
export type ReviewRequest = { runId: string; ask: string; head: string; branch: string; full: boolean; pr: number; base?: string; from?: string; acceptancePath?: string; acceptancePaths?: string[] }

/** What the platform supplies. */
export type DevelopDeps = {
  module: WebAssembly.Module
  ledger: Ledger
  files: Files
  store: AgentStore
  guides: Guides
  credentials: Credentials
  dispatch?: Contracts.RuntimeOptions['dispatch']
  /** USD per million tokens of each model, from MODEL_PRICES. Default: no prices. */
  prices?: Prices
  /** Where the user answers the intake and spec questions. */
  channel: Channel
  branches: Branches
  pulls: PullRequests
  signing: Signing
  /** The checks and tests of a branch, run in its worktree. */
  checker(branch: Branch): Checker
  checkAcceptance(item: AcceptanceCase, phase: AcceptanceResult['phase'], sha: string, base?: BaseExpectation, id?: string): Promise<AcceptanceResult>
  /** Runs the code review loop on a commit of the run's branch. */
  review(request: ReviewRequest): Promise<LoopResult>
  /** How long to look for CI before the run pauses, how often, and how long CI can take to start. */
  ci: { waitMs: number; pollMs: number; startMs: number }
  /** The time of the CI waits and of the agent turns. Default: systemClock. */
  clock?: Clock
  log(line: string): void
}

export type DevelopStatus = 'ready' | 'failed' | 'blocked' | 'stopped'
/**
 * `resume` says what the user does before the same run can go on, for example add CI. It is null when a new run is
 * necessary. `merge` is null unless the host merged the PR.
 */
export type DevelopResult = {
  status: DevelopStatus
  pr: { number: number; url: string } | null
  branch: string | null
  report: string
  resume: string | null
  merge: { method: MergeMethod; sha: string } | null
}

/** Repair rounds of a run: one budget for all causes, CI failures and failed review passes. Then the run fails (D14, G6). */
const repairRounds = 5
/** Base merges of a run: the checks before ready and before the merge, and the retries after a 'stale' refusal, share them (D16). */
const baseMergeLimit = 3
/** Merge tries of a run. Each try after a 'stale' refusal comes after a base check (D16). */
const mergeTryLimit = 3
/** How long CI can take to start for a push of a commit that already has finished CI. */
const ciGraceMs = 3 * 60_000
/** The most that GitHub's clock and the host's clock can differ. */
const clockSkewMs = 30_000
/** Enough builders for the plans of most asks to build all their tasks at the same time. */
const defaultParallel = 6

type Ci = { sha: string; state: 'pass' | 'fail' | 'none'; jobs: CiJob[]; failures: string }
/**
 * A review pass. Records of older runs have no usage, which counts as zero, and no failed criteria or failed checks.
 * `from` is the start of the reviewed changes when the pass reviewed only the changes after the last pass (D22).
 */
type Review = { pass: boolean; head: string; final: string; branch: string; report: string; usage?: RunUsage; failed?: Criterion[]; failedChecks?: FailedFinalCheck[]; from?: string }
/**
 * The cause of a repair round. `from` is 'CI' or 'review pass N', `short` is one line for the prompt and the report,
 * `text` is /review/repair.txt, `logs` is /review/ci-failure.txt when CI failed, and `report` is
 * /review/review-report.md when a review pass failed. `checks` is /review/check-failure.txt when final checks of a
 * review pass failed. `conflicts` are the files that conflict in a base merge. `rerunnable` holds the failed checks
 * that a rerun can pass. `merged` is the base merge before the round of a red CI (D16), with the files that it brought.
 */
type Cause = { from: string; short: string; text: string; logs: string | null; report: string | null; checks: string | null; conflicts?: string[]; merged?: { base: string; files: string[] }; rerunnable?: Rerunnable }
/** The failed checks of a cause on the head `head` (D14): a red CI, or the failed final checks of review pass `pass`. */
type Rerunnable = { head: string; ci: Ci } | { head: string; pass: number; review: Review }
/** A rerun of a failed CI job or final check on a head (D14). */
type Rerun = { check: string; head: string; result: 'flaky' | 'failed' | 'refused'; reason?: string }
type Repair = { round: number; cause: Cause; log: BuildLog }
type BasePoint = 'ready' | 'merge'
/** The result of a base merge. Records from before D22 also have `change`, which the run does not read. */
type BaseMerge = { files: string[]; conflicts: string[] }
/** Where a base check runs: before ready, before the merge, or before repair round `round` of a red CI (D16). */
type BaseAt = { point: BasePoint } | { point: 'repair'; round: number }
/** A base check (D16). `merge` is null when the base did not move or the run used its base merges. */
type BaseCheck = BaseAt & { base: string; moved: boolean; merge: BaseMerge | null }
/** A merge try as the ledger records it. A refusal of a ledger from before D16 has no kind. */
type RecordedMerge = { merged: true; sha: string } | { merged: false; reason: string; kind?: MergeRefusal }

/** The providers of every model that a development run uses: the development roles and the review loop. */
export function developProviders(models: DevelopInput['models']): Set<Provider> {
  return new Set([...providersOf(models.review), ...Object.values(models.develop).map((choice) => choice.provider)])
}

export function checkDevelopModels(models: DevelopModels, allowed = defaultAllowedModels): void {
  const refused = [...new Set(Object.values(models).map((choice) => choice.model))].filter((model) => !allowed.includes(model))
  if (refused.length > 0) throw new StopError(`models outside the allowed list (${allowed.join(', ')}): ${refused.join(', ')}`)
}

type Finish = (status: DevelopStatus, criteria: Criterion[], note: string, resumable?: boolean, merge?: DevelopResult['merge']) => Promise<DevelopResult>

/**
 * The development workflow, steps 0 to 9, with its order and hard rules in code: the intake turn of the planner session
 * and the confirmation of the ask, a spec with the spec option, the plan turn of the same session (D19), builders for
 * the plan's tasks (in parallel when their files do not overlap, each on its own branch), a draft PR, the code review
 * loop while CI runs, CI on the reviewed head, and a ready PR only when every criterion holds. A red CI or a failed
 * review pass gets a repair round inside one budget, and a new review pass reviews the fixes (D14). Before the ready step
 * and the merge, the host merges a base that moved (D16). Every step is in the ledger, so the same run ID resumes after
 * a pause or a crash without repeating finished steps. The cost budget is a guideline (D23): it gives notices, and never stops the run.
 */
export async function develop(input: DevelopInput, deps: DevelopDeps): Promise<DevelopResult> {
  checkAllowedModels(input.models.review, input.allowedModels)
  checkFamilySwap(input.models.review)
  checkDevelopModels(input.models.develop, input.allowedModels)
  const missing = [...developProviders(input.models)].filter((provider) => !deps.credentials[provider])
  if (missing.length > 0) throw new StopError(`no credential for ${missing.join(', ')}`)
  const prices = deps.prices ?? {}
  if (resolveBudget(deps.ledger, input.budget, input.budgetOverride) !== undefined)
    checkPriced([...Object.values(input.models.develop).map((choice) => choice.model), ...loopModelIds(input.models.review)], prices)

  const { ledger, branches, pulls } = deps
  const acceptance = input.acceptance === undefined ? undefined : parseAcceptance(input.acceptance)
  const prior = ledger.get<DevelopInput>('input')
  if (prior && JSON.stringify(prior.acceptance && parseAcceptance(prior.acceptance)) !== JSON.stringify(acceptance))
    throw new StopError('the acceptance case of a run is frozen. Start a new run to change it')
  if (acceptance) checkAcceptanceConfig(acceptance, input.config)
  const clock = deps.clock ?? systemClock
  const models = input.models.develop
  // What the report shows. Each stage fills its part.
  const state: ReportState = { input, intake: null, route: null, plan: null, branch: null, signing: null, head: null, pr: null, acceptance: [], evidence: {}, built: [], repairs: [], cis: [], reviews: [], baseMerges: [], mergeTries: [], reruns: [] }
  // A hotfix, or the standing answers of the repository, takes every recommendation (D11).
  const recommend = input.hotfix === true || input.config.questions === 'recommended'
  // The review passes keep their usage in their own ledgers, so their rows count here as extra spend.
  const budget = budgetGate({
    channel: deps.channel,
    extraRows: () => state.reviews.map(reviewRow),
    ledger,
    log: deps.log,
    prices,
    runId: input.runId,
  })
  // A resume without --budget must not apply the override again, so the recorded input does not keep it.
  const { budgetOverride, ...recorded } = input
  ledger.put('input', recorded)
  // A run that deleted its development branch cannot go on: a resume starts the branch again from the base.
  const ended = ledger.get<DevelopResult>('ended')
  if (ended) return ended
  const view = await branches.view(input.base)
  const active = profilesById(await step(ledger, 'profiles', async () => (await presentProfiles(async (path) => (await view.stat(`/${path}`)) !== null)).map((profile) => profile.id)))
  const context: DevelopContext = {
    host: { module: deps.module, store: deps.store, ledger, credentials: deps.credentials, dispatch: deps.dispatch, log: deps.log, beforeTurn: budget.check, clock: deps.clock },
    config: acceptance ? { ...input.config, protect: [...(input.config.protect ?? []), acceptance.path] } : input.config,
    guides: deps.guides,
    stackGuides: [...new Set(active.flatMap((profile) => profile.guides))],
    acceptance,
    ask: acceptance ? `${input.ask}\n\nHost-verified acceptance test: ${acceptance.path}\n\n${acceptance.source}` : input.ask,
  }
  const questions = asker(ledger, deps.channel, input.runId, deps.log, { recommend })
  const ask = async (batch: string, list: Question[]): Promise<Answer[]> => {
    await questions.post(batch, list)
    return questions.wait(batch)
  }

  // The tasks whose merge step ran, and the result of the delete-branch step after a host merge.
  const mergedTasks = new Set<string>()
  let remoteDeleted: boolean | null = null
  const taskBranch = (task: PlanTask) => `factory/task-${input.runId}-${task.id}`
  const prune = async (merged: boolean): Promise<PruneResult> => {
    const pr = merged ? 'merged' : state.pr ? 'open' : null
    const own = (name: string, kind: BranchRun['kind'], applied: boolean, of: BranchFacts['pr']): BranchFacts => ({ name, run: { kind, finished: true, ship: false }, pr: of, applied, inDefault: false })
    // A stop in the build leaves the task branches of the running tasks out of state.built, but they can exist.
    const built = new Set(state.built.map((entry) => entry.task.id))
    const unbuilt = (state.plan?.tasks ?? []).filter((task) => !built.has(task.id))
    const present = await Promise.all(unbuilt.map((task) => branches.exists(taskBranch(task)).catch(() => false)))
    const tasks = [...state.built.map((entry) => entry.task), ...unbuilt.filter((_, index) => present[index])]
    // A failed delete-branch step is already in the note, so the prune leaves that branch alone.
    const facts = [
      ...(state.branch && remoteDeleted !== false ? [own(state.branch, 'develop', false, pr)] : []),
      ...tasks.map((task) => own(taskBranch(task), 'task', mergedTasks.has(task.id), null)),
      // The run merged the fixes of each finished pass, or the pass had none.
      ...[...new Set(state.reviews.map((review) => review.branch))].map((name) => own(name, 'review', true, pr)),
    ]
    // A resumed run can end again. Only the branches that are not deleted yet go through the rules again.
    const earlier = ledger.get<PruneResult>('prune')
    const gone = new Set(earlier?.deleted.map((branch) => branch.name))
    const result = await pruneBranches(
      facts.filter((branch) => !gone.has(branch.name)),
      async (name) => {
        if (!(name === state.branch && remoteDeleted)) await branches.deleteRemote(name)
        await branches.deleteLocal(name)
      },
    )
    const all = { ...result, deleted: [...(earlier?.deleted ?? []), ...result.deleted] }
    ledger.put('prune', all)
    return all
  }

  const finish: Finish = async (status, criteria, note, resumable = false, merge = null) => {
    const limit = budget.limit()
    const usage = usageSection([...usageOf(ledger).agents, ...state.reviews.map(reviewRow)], prices, limit === undefined ? undefined : { limit, spent: budget.spent() })
    // A resumable run is not finished, so its branches and worktrees stay.
    const pruned = resumable ? null : await prune(merge !== null)
    const shown = resumable
      ? note
      : await branches.release().then(
          () => note,
          (error: unknown) => `${note} The host did not remove the worktrees of the run: ${reasonOf(error)}.`,
        )
    const report = renderReport(state, status, criteria, shown, decisions(ledger), usage, pruned ? branchesSection(pruned) : [], alarmLines(ledger))
    deps.files.write('report.md', report)
    // A resumed run can end with another result. The PR then gets the new report, but never the same report again.
    if (state.pr && ledger.get('commented') !== report) {
      await pulls.comment(state.pr.number, cutReport(report, `(cut: see report.md of run ${input.runId})`))
      ledger.put('commented', report)
    }
    ledger.put('result', { status, pr: state.pr, branch: state.branch, merge })
    const result = { status, pr: state.pr, branch: state.branch, report, resume: resumable ? note : null, merge }
    if (pruned?.deleted.some((branch) => branch.name === state.branch)) ledger.put('ended', result)
    return result
  }

  type Case = { id: string; item: AcceptanceCase; base: BaseExpectation; results: AcceptanceResult[] }
  const cases: Case[] = acceptance ? [{ id: 'supplied', item: acceptance, base: 'fails', results: state.acceptance }] : []
  const checkCase = async ({ id, item, base, results }: Case, phase: AcceptanceResult['phase'], sha: string) => {
    const previous = results.find((row) => row.phase === phase && row.sha === sha)
    if (previous) return previous
    const key = id === 'supplied' ? 'acceptance' : `acceptance.${id}`
    const result = await step(ledger, `${key}.${phase}.${sha}`, () => deps.checkAcceptance(item, phase, sha, base, id))
    results.push(result)
    return result
  }
  if (cases[0] && !(await checkCase(cases[0], 'base', input.base)).ok)
    return finish('failed', [], 'The acceptance case did not show its expected failure on the base.')

  // 0. Intake: the first turn of the planner session (D19). No plan and no code before the ask is confirmed. The route
  // questions are run questions (D11), so the run takes the recommendations of the intake turn. The run asks the user only
  // when the intake turn raises a user question, and then pauses before the plan turn. A ledger from before D19 keeps the
  // intake of its intake session.
  const intook = await step(ledger, 'intake', () => intake(context, models.planner, view))
  state.intake = intook
  const intakeAnswers = await ask('intake', [...intook.questions, ...routeQuestions(intook)])
  const routed = route(intook, intakeAnswers, input.spec === true)
  state.route = routed
  if (routed.stop) return finish('stopped', [], 'You stopped the run at intake.')

  // 1. Spec, only with the spec option or the spec answer of a ledger from before D19. Its decisions are one batch of
  // questions. Only its user questions go to the user (D11).
  let spec: string | null = null
  if (routed.spec) {
    const written = await step(ledger, 'spec', () => writeSpec(context, 'spec', models.spec, view))
    deps.files.write('spec.md', written.spec)
    spec = written.spec
    await ask('spec', written.decisions)
  }

  // 2. Plan: the second turn of the planner session writes the four parts, the profile sections and the tasks (D7, D19).
  const planned = await step(ledger, 'plan', () => plan(context, models.planner, view, [...new Set(active.flatMap((profile) => profile.planSections))], spec))
  state.plan = planned
  const planText = `# Plan\n\n${renderPlan(planned, { tasks: true })}`
  deps.files.write('plan.md', planText)
  for (const [index, { evidence }] of planned.done.entries()) {
    if (evidence?.kind !== 'case') continue
    const id = `D${index + 1}`
    const results: AcceptanceResult[] = []
    state.evidence[id] = results
    cases.push({ id, item: evidence.test, base: evidence.base, results })
  }
  const paths = cases.map(({ item }) => item.path)
  context.config = { ...input.config, protect: [...(input.config.protect ?? []), ...paths] }
  const baselines: string[] = []
  for (const entry of cases) {
    if (!(await checkCase(entry, 'base', input.base)).ok) baselines.push(entry.id)
  }
  if (baselines.length) return finish('failed', [], `Base evidence did not match the plan for ${baselines.join(', ')}. No builder started.`)
  const tests = cases.filter(({ id }) => id !== 'supplied').map(({ id, item }) => `Host case ${id} at ${item.path}\n\n${item.source}`)
  if (tests.length) context.ask += '\n\n' + tests.join('\n\n')
  const frozen = frozenAsk(input.ask, decisions(ledger), planned)

  // Build: one builder for each task, each on its own branch.
  const branchName = await step(ledger, 'branch', async () => {
    for (let n = 1; ; n++) {
      const name = `factory/dev-${intook.slug}${n > 1 ? `-${n}` : ''}`
      if (!(await branches.exists(name))) return name
    }
  })
  state.branch = branchName
  // Before the first commit. The branch name comes from the intake slug, so the check cannot run before intake.
  const signing = await step(ledger, 'signing', () => deps.signing.check([branchName]))
  state.signing = signing
  await deps.signing.apply(signing)
  const dev = await branches.branch(branchName, input.base)
  const limit = input.parallel ?? defaultParallel
  const buildTask = (task: PlanTask, from: string) =>
    step(ledger, `build.${task.id}`, async () => {
      const branch = await branches.branch(taskBranch(task), from)
      return build(context, {
        id: `build.${task.id}`,
        turn: { request: 'task', key: `output:build.${task.id}` },
        model: models.builder,
        branch,
        scope: task.files,
        active,
        checker: deps.checker(branch),
        base: input.base,
        review: { '/ask.md': context.ask, '/plan.md': planText, '/task.md': renderTask(task, state.built) },
        prompt: buildPrompt(task),
        label: `agent-factory: ${task.id}`,
      })
    })
  // A task starts when its dependencies are merged, a builder is free, and no running task shares its files. The host
  // merges each task when it ends, so that a long task does not hold back the tasks that wait for a builder (P3).
  type Ended = { task: PlanTask; log: BuildLog } | { task: PlanTask; error: unknown }
  const running: { task: PlanTask; ended: Promise<Ended> }[] = []
  const waiting = [...planned.tasks]
  const blocked: { task: PlanTask; log: BuildLog }[] = []
  let failure: { error: unknown } | undefined
  for (;;) {
    // After an error or a blocked task, no task starts, and all running tasks end before finish checks or deletes their branches.
    for (const task of failure || blocked.length > 0 ? [] : [...waiting]) {
      if (running.length >= limit) break
      if (!task.depends_on.every((id) => mergedTasks.has(id)) || running.some((other) => overlap(other.task.files, task.files))) continue
      waiting.splice(waiting.indexOf(task), 1)
      const from = await step(ledger, `from.${task.id}`, () => dev.head())
      running.push({ task, ended: buildTask(task, from).then((log): Ended => ({ task, log }), (error: unknown): Ended => ({ task, error })) })
    }
    if (running.length === 0) break
    const ended = await Promise.race(running.map((entry) => entry.ended))
    running.splice(running.findIndex((entry) => entry.task === ended.task), 1)
    if ('error' in ended) {
      failure = keepFailure(failure, ended.error)
      continue
    }
    state.built.push(ended)
    if (ended.log.blocked.trim()) blocked.push(ended)
    if (failure || blocked.length > 0) continue
    const { task } = ended
    await step(ledger, `merge.${task.id}`, async () => {
      await dev.merge(taskBranch(task), `agent-factory: merge task ${task.id} (${input.runId})`)
      return dev.head()
    })
    mergedTasks.add(task.id)
    // A delete is safe to repeat on a resume. When it fails, the prune at the end tries again and reports it.
    await branches.deleteLocal(taskBranch(task)).catch((error: unknown) => deps.log(`task branch ${taskBranch(task)} not deleted: ${reasonOf(error)}`))
  }
  if (failure) throw failure.error
  state.built.sort((a, b) => planned.tasks.indexOf(a.task) - planned.tasks.indexOf(b.task))
  if (blocked.length > 0) return finish('blocked', [], blocked.map((entry) => `Task ${entry.task.id} is blocked: ${entry.log.blocked}`).join('\n'))
  if (waiting.length > 0) throw new Error(`tasks that never became ready: ${waiting.map((task) => task.id).join(', ')}`)

  // Draft PR and CI. CI and the review loop see the pushed commit.
  // `point` names the push in the run. A resume gets the head of each push from the ledger, not the local head, which a
  // later base merge moved.
  // A resolved base merge can keep the local head but still need a push to create its merge commit.
  const publish = async (point: string) => {
    const sha = await step(ledger, `head.${point}`, async () => {
      return step(ledger, `push.${point}`, async () => {
        const at = clock.now()
        const pushed = await branches.push(dev)
        ledger.put(`pushed-at:${pushed}`, at)
        return pushed
      })
    })
    state.head = sha
    return sha
  }
  const waitCi = async (name: string, sha: string, after?: Map<number, number>): Promise<Ci> => {
    const result = await watchCi(ledger, pulls, deps.ci, clock, name, sha, after)
    state.cis.push(result)
    return result
  }
  for (const { id, item } of cases) {
    const key = id === 'supplied' ? 'install-acceptance' : `install-acceptance.${id}`
    const problem = await step(ledger, key, async () => {
      const error = await acceptanceFile(dev.tree, item, true)
      if (error) return error
      await dev.commit(`agent-factory: add acceptance case ${item.path}`)
      if (!(await dev.committedFiles()).includes(item.path)) return `Git did not track ${item.path}`
      return null
    })
    if (problem) return finish('failed', [], problem)
  }
  const pushed = await publish('build')
  state.pr = await step(ledger, 'pr', () => pulls.open({ head: branchName, title: intook.title, body: prBody(input, decisions(ledger), planText, planned.smallest_change) }))
  const fixer = planned.tasks.length === 1 ? `build.${planned.tasks[0]!.id}` : 'ci-fix'

  // 4 and 5. Freeze and the review loop. The frozen package is the ask, the decisions and the plan.
  // A pass has no budget of its own (D23). Its spend counts in the budget notices of this run after it ends.
  const reviewPass = async (pass: number, at: string, base: string, from: string | null): Promise<Review> => {
    const review = await step(ledger, `review.${pass}`, async (): Promise<Review> => {
      const scope = from === null ? {} : { from }
      const protectedTests = { ...(acceptance ? { acceptancePath: acceptance.path } : {}), ...(paths.length ? { acceptancePaths: paths } : {}) }
      const loop = await deps.review({ runId: `${input.runId}-review-${pass}`, ask: frozen, head: at, base, branch: branchName, full: input.full === true, pr: state.pr!.number, ...protectedTests, ...scope })
      const failed = loop.criteria.filter((criterion) => !criterion.ok)
      return { pass: loop.pass, head: at, final: loop.final, branch: loop.branch, report: loop.report, usage: loop.usage, failed, failedChecks: loop.failedChecks, ...scope }
    })
    state.reviews.push(review)
    await budget.check()
    return review
  }

  // The repair loop (D14, G6). CI failures and failed review passes share one repair budget. No review pass waits for CI:
  // the host reads the CI of the head when no pass is due, and a red CI is the cause of a round. Before a round and after
  // a blocked fixer, the failed checks run again one time. The fixes of a repair always go through a new review pass. All
  // control comes from ledger steps, so a resumed run replays the loop and repeats no round.
  // A ledger from before D14 has review passes after its CI-fix rounds. The repair rounds make new commits that those
  // passes did not review.
  if (!ledger.get('repair-workflow')) {
    if (ledger.get('step:ci-fix.1') && ledger.get('step:review.1'))
      return finish('failed', [], 'The review passes of this run are from before D14 and did not review the repair commits. Start a new run. The PR stays draft.')
    // On a resume, this record identifies new review passes as D14 passes.
    ledger.put('repair-workflow', true)
  }
  let head = pushed
  // The CI of the last checked commit, or null before the first. Only the CI of the head counts. The first pass does not
  // wait for the CI of the build. A ledger from before that has the CI of the build, and keeps it.
  let ci: Ci | null = ledger.get('ci:ci.build.0') !== undefined ? await waitCi('ci.build.0', head) : null
  // Why the head needs a new review pass, or null: a repair or a base merge with conflicts after the last pass. A clean
  // base merge needs no pass, because CI tests it (D22).
  let unreviewed: string | null = null
  // The head after the last review pass and its fixes. A pass after a repair reviews only the changes after it (D22).
  // Null when a base merge brought base changes after it: then the next pass reviews the whole change.
  let reviewedAt: string | null = null
  // A clean base merge on a reviewed head brings only base changes, so the next scoped pass starts after it.
  const afterCleanMerge = () => {
    reviewedAt = reviewedAt !== null && unreviewed === null ? head : null
  }
  // The cause that remains when the budget is used.
  let unrepaired: Cause | null = null
  // The start of the files of the change: the merge base with the base branch, which a base merge moves (D16).
  let mergeBase = input.base
  const taskFiles = [...new Set(planned.tasks.flatMap((task) => task.files))]

  // D16. The base checks of the run. Each one is a ledger step with its base merge, so that a resume never merges again.
  // A ledger from before D16 marked the PR ready without a base check, so its resume does not change the reviewed PR.
  const baseChecks = ledger.get('base-merge-workflow') === true || !ledger.get('step:ready')
  if (baseChecks) ledger.put('base-merge-workflow', true)
  const mergeMessage = `agent-factory: merge ${input.baseRef} (${input.runId})`
  const baseCheck = async (name: string, at: BaseAt): Promise<BaseCheck> => {
    const check = await step(ledger, name, async (): Promise<BaseCheck> => {
      const base = await branches.remoteHead(input.baseRef)
      const moved = (await dev.mergeBaseWith(base)) !== base
      if (!moved || state.baseMerges.length >= baseMergeLimit) return { ...at, base, moved, merge: null }
      return { ...at, base, moved, merge: await dev.mergeCommit(base, mergeMessage) }
    })
    if (check.merge) state.baseMerges.push(check)
    return check
  }
  // The checks before ready and before the merge count in base-check.<n>. A check before a repair round has its own name.
  let checks = 0
  const checkBase = (point: BasePoint): Promise<BaseCheck> => {
    checks += 1
    return baseCheck(`base-check.${checks}`, { point })
  }

  // One round of the repair budget. A base merge with a conflict also gives the fixer the files that conflict. Before the
  // round of a red CI, the fixer can change the files of the task that the merge brings, because the fix can need them.
  const repair = async (cause: Cause, merge?: BaseMerge): Promise<BuildLog> => {
    const round = state.repairs.length + 1
    const log = await step(ledger, `repair.${round}`, () =>
      build(context, {
        id: fixer,
        turn: { request: `repair-${round}`, key: `output:${fixer}:repair-${round}` },
        model: models.builder,
        branch: dev,
        scope: merge ? [...new Set([...taskFiles, ...merge.conflicts])] : taskFiles,
        active,
        checker: deps.checker(dev),
        base: mergeBase,
        ...(merge && merge.conflicts.length > 0 ? {
          baseFiles: merge.files.filter((path) => !merge.conflicts.includes(path)),
          editableBaseFiles: cause.merged ? merge.files.filter((path) => inScope(path, taskFiles)) : [],
        } : {}),
        review: {
          '/ask.md': context.ask,
          '/plan.md': planText,
          '/repair.txt': cause.text,
          ...(cause.logs === null ? {} : { '/ci-failure.txt': cause.logs }),
          ...(cause.checks === null ? {} : { '/check-failure.txt': cause.checks }),
          ...(cause.report === null ? {} : { '/review-report.md': cause.report }),
        },
        prompt: repairPrompt(round, cause),
        label: `agent-factory: repair ${round}`,
      }),
    )
    state.repairs.push({ round, cause, log })
    return log
  }

  // The checks that ran again, as keys of the check and the head: at most one rerun for each (D14). A resumed run
  // replays the same rerun steps in the same order, so it fills the same keys and sends no request again.
  const reran = new Set<string>()
  // A red CI of Actions runs only, without a rerun on its commit: one rerun request for each failed run, then the CI of
  // a newer attempt of each started run. It replaces `ci` and gives true, or gives false when no run started.
  const rerunCi = async (): Promise<boolean> => {
    if (!ci) return false
    const sha = ci.sha
    const failed = ci.jobs.filter((job) => !job.ok)
    const runs = failed.flatMap((job) => (job.run === null ? [] : [{ job, run: job.run }]))
    // A failed commit status has no run, so it cannot pass on a rerun.
    if (runs.length < failed.length || runs.some(({ run }) => reran.has(`run ${run}@${sha}`))) return false
    const started: typeof runs = []
    for (const entry of runs) {
      reran.add(`run ${entry.run}@${sha}`)
      // The host records the request before it sends it. After a lost response, a resume reads the attempt of the run
      // and sends no second request.
      const sent = `rerun-sent:${entry.run}@${sha}`
      const start = await step(ledger, `rerun.run.${entry.run}.${sha}`, async (): Promise<RerunStart> => {
        if (!ledger.get(sent)) {
          ledger.put(sent, true)
          return pulls.rerunFailedJobs(entry.run)
        }
        const jobs = await pulls.ci(sha)
        return jobs.some((job) => job.run === entry.run && (job.attempt ?? 1) > (entry.job.attempt ?? 1))
          ? { started: true }
          : { started: false, reason: 'the request got no response, and the run has no new attempt' }
      })
      if (start.started) started.push(entry)
      else state.reruns.push({ check: entry.job.name, head: sha, result: 'refused', reason: start.reason })
    }
    if (started.length === 0) return false
    const again = await waitCi(`ci.rerun.${sha}`, sha, new Map(started.map(({ job, run }) => [run, job.attempt ?? 1])))
    ci = again
    for (const { job, run } of started) state.reruns.push({ check: job.name, head: sha, result: again.jobs.some((now) => now.run === run && now.ok) ? 'flaky' : 'failed' })
    return true
  }
  // The failed final checks of a review pass without a rerun on `at`: each runs again one time on the development
  // branch. It gives the review without the flaky checks, or null when no check ran again.
  const rerunChecks = async (review: Review, at: string): Promise<Review | null> => {
    const checks = (review.failedChecks ?? []).filter((check) => !reran.has(`check ${check.name}@${at}`))
    const again = deps.checker(dev).rerun
    if (checks.length === 0 || !again) return null
    const flaky: string[] = []
    for (const { name } of checks) {
      reran.add(`check ${name}@${at}`)
      const result = await step(ledger, `rerun.check.${name}.${at}`, async (): Promise<Rerun['result']> => {
        const results = await again(name, await dev.changedFiles(mergeBase, at))
        return results.length > 0 && results.every((result) => result.status !== 'fail') ? 'flaky' : 'failed'
      })
      state.reruns.push({ check: name, head: at, result })
      if (result === 'flaky') flaky.push(name)
    }
    return withoutChecks(review, flaky)
  }
  // After a blocked fixer that left the local head `before` of the round as it was, the failed checks of the cause without
  // a rerun run again one time. It gives undefined when the run ends blocked, null when no cause remains, or the cause
  // without the flaky checks. The step records the state of the head, because a later step can move it before a resume.
  const afterBlock = async (cause: Cause, round: number, before: string): Promise<Cause | null | undefined> => {
    const source = cause.rerunnable
    if (!source) return undefined
    const untouched = await step(ledger, `blocked.${round}`, async () => {
      const pending = await dev.pending()
      return (await dev.head()) === before && pending.changed.length === 0 && pending.removed.length === 0
    })
    if (!untouched) return undefined
    // `ci` is still the CI of the cause, because nothing changed the head.
    if ('ci' in source) return (await rerunCi()) && ci?.state === 'pass' ? null : undefined
    const rest = await rerunChecks(source.review, source.head)
    if (!rest || (rest.failedChecks ?? []).length > 0) return undefined
    if (!rest.pass) return reviewCause(source.pass, rest, source.head)
    state.reviews[source.pass - 1] = rest
    return null
  }

  // The end of a run whose base merge did not finish: before ready, the run fails with the PR draft. Before the merge,
  // the PR stays ready and the host does not merge.
  const unmerged = (point: BasePoint, shown: Criterion[], reason: string) =>
    point === 'ready' ? finish('failed', shown, `${sentence(reason)}. The PR stays draft.`) : finish('ready', shown, `Not merged: ${reason}. The PR stays ready for your review. You merge.`)
  // Before the merge, an error of the base merge or of its push leaves the PR ready. A pause or a stop stays an error.
  const thrown = (point: BasePoint, error: unknown) => point === 'ready' || error instanceof PausedError || error instanceof StopError

  // Runs until CI and the review passes hold on the head, or the budget is used. It returns the end of a blocked run.
  // `point` is the base check that runs the loop. Before ready, the PR is draft.
  const repairLoop = async (point: BasePoint = 'ready'): Promise<DevelopResult | null> => {
    // The PR on GitHub at the merge point is still the head of the passed criteria, so an end there shows them.
    const shown = () => (point === 'ready' ? [] : criteria)
    // The cause that a rerun after a blocked fixer leaves for the next round.
    let carried: Cause | null = null
    for (;;) {
      // A push leaves the CI of the commit before it behind.
      const current = ci?.sha === head ? ci : null
      const failedCases: string[] = []
      for (const entry of cases) {
        const observed = await checkCase(entry, 'candidate', head)
        if (!observed.ok) failedCases.push(`${entry.id} (${entry.item.path}): ${observed.detail}`)
      }
      if (current?.state === 'none') return finish('blocked', [], noCi(current.sha), true)
      let cause: Cause
      let red = false
      if (carried) {
        cause = carried
        carried = null
      } else if (failedCases.length) {
        const details = failedCases.join('\n')
        cause = { from: 'acceptance case', short: 'failed host cases', text: details, logs: null, checks: details, report: null }
      } else if (current?.state === 'fail') {
        // The rerun comes before the check of the budget, so a flaky job uses no round.
        if (await rerunCi()) continue
        cause = ciCause(current)
        red = true
      } else if (state.reviews.length < routed.passes || state.reviews.at(-1)?.pass !== true || unreviewed !== null || (current && ledger.get(`step:review.${state.reviews.length + 1}`) !== undefined)) {
        // A ledger from before D22 can have a pass after a clean base merge and its CI. The replay runs it again from the
        // ledger, after that CI, so that a replay keeps the order of the run.
        const pass = state.reviews.length + 1
        // A planned pass reviews the whole change. A pass after a repair reviews only the changes after the last pass (D22).
        const review = await reviewPass(pass, head, mergeBase, pass > routed.passes && reviewedAt !== head ? reviewedAt : null)
        unreviewed = null
        if (review.final !== review.head) {
          await step(ledger, `merge.review.${pass}`, async () => {
            await dev.merge(review.final, `agent-factory: review loop fixes, pass ${pass} (${input.runId})`)
            return dev.head()
          })
          head = await publish(`review.${pass}`)
        }
        reviewedAt = head
        if (review.pass) continue
        // When only checks failed, they run again first. When they pass, the pass counts as passed.
        const rest = onlyChecks(review) ? await rerunChecks(review, head) : null
        if (rest?.pass) {
          state.reviews[pass - 1] = rest
          continue
        }
        cause = reviewCause(pass, rest ?? review, head)
      } else if (!current) {
        // 7 and 8. CI on the head after the last PASS. Its name has the head, because a head without a pass, for example
        // after a clean base merge, also gets CI here.
        ci = await waitCi(`ci.head.${head}`, head)
        continue
      } else return null
      if (state.repairs.length === repairRounds) {
        unrepaired = cause
        return null
      }
      const round = state.repairs.length + 1
      // D16. GitHub tests the merge of the PR with the base, so the round of a red CI starts with the base that moved. A
      // ledger from before this check started the round without it, so its resume does not merge under that round.
      const name = `base-check.repair.${round}`
      const started = ledger.get(`step:repair.${round}`) !== undefined || ledger.get(`step:local-head.repair.${round}`) !== undefined
      let merge: BaseMerge | undefined
      if (red && baseChecks && (ledger.get(`step:${name}`) !== undefined || !started)) {
        let checked: BaseCheck
        try {
          checked = await baseCheck(name, { point: 'repair', round })
        } catch (error) {
          if (thrown(point, error)) throw error
          return unmerged(point, shown(), `the base merge failed: ${reasonOf(error)}`)
        }
        if (checked.merge) {
          merge = checked.merge
          mergeBase = checked.base
          cause = afterBaseMerge(cause, checked.base, merge)
        }
      }
      // The local head before the round. On the Worker, the pushed head of the cause is another SHA.
      const before = await step(ledger, `local-head.repair.${round}`, () => dev.head())
      const log = await repair(cause, merge)
      if (log.blocked.trim()) {
        // A clean base merge alone can fix a red CI. When the fixer left the merge commit as it was, CI tests it.
        if (merge && merge.conflicts.length === 0) {
          const untouched = await step(ledger, `blocked.${round}`, async () => {
            const pending = await dev.pending()
            return (await dev.head()) === before && pending.changed.length === 0 && pending.removed.length === 0
          })
          if (!untouched) return finish('blocked', [], `The repair is blocked: ${log.blocked}`)
          head = await publish(`repair.${round}`)
          afterCleanMerge()
          continue
        }
        // After a base merge, the tree of the round is not the tree that CI tested, so no rerun.
        const rest = merge ? undefined : await afterBlock(cause, state.repairs.length, before)
        if (rest === undefined) return finish('blocked', [], `The repair is blocked: ${log.blocked}`)
        carried = rest
        continue
      }
      if (merge && merge.conflicts.length > 0) {
        const marked = await step(ledger, `finish-merge.repair.${round}`, () => dev.finishMerge(merge.conflicts, mergeMessage))
        if (marked.length > 0) return unmerged(point, shown(), `the conflict markers remain in ${marked.join(', ')}`)
      }
      // The push takes the base merge and the fix together, so CI runs one time after the round. Then the changes after the
      // last pass hold base changes, and the next pass reviews the whole change (D22).
      head = await publish(`repair.${state.repairs.length}`)
      if (merge) reviewedAt = null
      unreviewed = 'a repair after the last pass'
    }
  }

  // Hygiene and the criteria of the head.
  const judge = async (): Promise<Criterion[]> => {
    const reviewed = state.reviews.length >= routed.passes && state.reviews.at(-1)?.pass === true && unreviewed === null
    const finalCi = ci?.sha === head ? ci : null
    const changed = await dev.changedFiles(mergeBase, head)
    const forbidden = forbiddenPaths(changed, active)
    const solidity = active.find((profile) => profile.id === 'solidity')
    const audit = solidity !== undefined && changed.some((path) => solidity.files.test(path))
    return [
      // The marks of the answers tell who confirmed the ask. A ledger from before D11 posted every question, also the route questions.
      {
        name: 'Ask confirmed',
        ok: true,
        detail: recommend
          ? `${input.hotfix ? 'hotfix' : 'standing answers'}: the host took every recommendation`
          : intakeAnswers.some((answer) => answer.decidedBy !== 'run')
            ? 'you answered the intake questions'
            : 'the run took the recommendations of the intake agent (D11)',
      },
      { name: 'Plan with its four parts', ok: true, detail: `${planned.tasks.length} tasks, at most ${limit} at the same time` },
      { name: 'Every task built', ok: true, detail: state.built.map((entry) => entry.task.id).join(', ') },
      {
        name: `Review loop PASS on the head, at least ${routed.passes} ${routed.passes === 1 ? 'pass' : 'passes'}`,
        ok: reviewed,
        detail: [
          ...state.reviews.map((review, index) => `pass ${index + 1}: ${review.pass ? 'PASS' : 'FAIL'}`),
          ...(state.reviews.length === 0 ? ['no pass ran'] : []),
          ...(unreviewed === null ? [] : [unreviewed]),
        ].join(', '),
      },
      {
        name: 'CI green on the head',
        ok: finalCi?.state === 'pass',
        detail: finalCi ? `${head.slice(0, 12)}: ${finalCi.jobs.map((job) => `${job.name}=${job.ok ? 'pass' : 'fail'}`).join(', ')}` : 'not checked: the review loop did not pass',
      },
      ...cases.map(({ id, results, item }) => ({ name: `Acceptance case ${id} passed on the head`, ok: results.some((row) => row.phase === 'candidate' && row.sha === head && row.ok), detail: item.path })),
      { name: 'No build output, logs or environment files', ok: forbidden.length === 0, detail: forbidden.join(', ') || 'none in the change' },
      ...(audit ? [{ name: 'Auditor for Solidity src/', ok: false, detail: 'required, not built yet. Audit the change before you merge. The PR stays draft.' }] : []),
    ]
  }
  const passed = (list: Criterion[]) => list.every((criterion) => criterion.ok)
  const used = (cause: Cause) => `the run used its ${repairRounds} repair rounds. The last cause: ${cause.from}, ${cause.short}`

  const looped = await repairLoop()
  if (looped) return looped
  let criteria = await judge()
  // When the budget is used, the run ends failed with the last cause.
  if (!passed(criteria)) return finish('failed', criteria, `${unrepaired ? `${sentence(used(unrepaired))}. ` : ''}The PR stays draft.`)

  // Merges the base while it moves, up to the limit of the run. After each merge: a conflict round when needed, the
  // push, CI, the repair loop and the criteria. It returns the end of the run, or null when the run goes on.
  const settle = async (point: BasePoint): Promise<DevelopResult | null> => {
    if (!baseChecks) return null
    for (;;) {
      let check: BaseCheck
      try {
        check = await checkBase(point)
      } catch (error) {
        if (thrown(point, error)) throw error
        return unmerged(point, criteria, `the base merge failed: ${reasonOf(error)}`)
      }
      if (!check.moved) return null
      const merge = check.merge
      // At the limit, the ready step takes the PR as it is. The merge waits for the user.
      if (!merge) return point === 'ready' ? null : unmerged(point, criteria, 'the base keeps moving')
      const n = state.baseMerges.length
      mergeBase = check.base
      // The PR on GitHub is still the head of the passed criteria, so the merge point shows them.
      const shown = point === 'ready' ? [] : criteria
      if (merge.conflicts.length > 0) {
        const cause = mergeCause(check.base, merge.conflicts)
        if (state.repairs.length === repairRounds) {
          unrepaired = cause
          return unmerged(point, shown, used(cause))
        }
        const log = await repair(cause, merge)
        if (log.blocked.trim()) return finish('blocked', [], `The repair is blocked: ${log.blocked}`)
        const marked = await step(ledger, `finish-merge.${n}`, () => dev.finishMerge(merge.conflicts, mergeMessage))
        if (marked.length > 0) return unmerged(point, shown, `the conflict markers remain in ${marked.join(', ')}`)
      }
      try {
        head = await publish(`base.${n}`)
      } catch (error) {
        if (thrown(point, error)) throw error
        return unmerged(point, criteria, `the push of the base merge failed: ${reasonOf(error)}`)
      }
      if (merge.conflicts.length > 0) {
        reviewedAt = null
        unreviewed = 'a base merge with conflicts after the last pass'
      } else afterCleanMerge()
      const ended = await repairLoop(point)
      if (ended) return ended
      criteria = await judge()
      if (!passed(criteria)) return unmerged(point, criteria, unrepaired ? used(unrepaired) : 'a criterion failed after the base merge')
    }
  }

  const beforeReady = await settle('ready')
  if (beforeReady) return beforeReady
  const pr = state.pr!.number
  await step(ledger, 'ready', async () => (await pulls.ready(pr), true))
  const method = input.config.merge
  if (!method) return finish('ready', criteria, 'Ready for your review. You merge.')

  // 9. The merge, only with the standing permission and only at the head that the final CI checked. Each try is a step
  // that records a refusal as a result, so that a resumed run never tries it again. The first keeps the step name of
  // older ledgers. A 'stale' refusal gets a base check and another try (D16). A recorded refusal without a kind is 'other'.
  for (let attempt = 1; ; attempt++) {
    const beforeMerge = await settle('merge')
    if (beforeMerge) return beforeMerge
    const merged = await step(ledger, attempt === 1 ? 'merge' : `merge.${attempt}`, async (): Promise<RecordedMerge> => {
      try {
        return await pulls.merge(pr, { method, sha: head })
      } catch (error) {
        return { merged: false, reason: reasonOf(error), kind: 'other' }
      }
    })
    state.mergeTries.push(merged)
    if (!merged.merged) {
      if ((merged.kind ?? 'other') === 'stale' && attempt < mergeTryLimit) continue
      return finish('ready', criteria, `Not merged: ${merged.reason}. The PR stays ready for your review. You merge.`)
    }
    const deleted = await step(ledger, 'delete-branch', async (): Promise<{ deleted: true } | { deleted: false; reason: string }> => {
      try {
        await branches.deleteRemote(branchName)
        return { deleted: true }
      } catch (error) {
        return { deleted: false, reason: reasonOf(error) }
      }
    })
    remoteDeleted = deleted.deleted
    const note = [
      `Merged by the host (${method}): ${merged.sha}.`,
      ...(deleted.deleted ? [] : [`The host did not delete the branch ${branchName}: ${deleted.reason}.`]),
    ].join(' ')
    return finish('ready', criteria, note, false, { method, sha: merged.sha })
  }
}

/**
 * Waits for the CI of a commit. A commit can already have CI from another branch, for example the review loop's
 * branch, while the runs of the push to the run's branch and of the PR have not started yet. So the host waits for
 * a job that started after the push, and takes the older jobs alone only after a grace period. A result without CI
 * is not recorded, so a resumed run looks again. After a rerun, `after` gives the failed attempt of each run that ran
 * again, and only a newer attempt of each counts. The push does not apply then.
 */
async function watchCi(ledger: Ledger, pulls: PullRequests, timing: DevelopDeps['ci'], clock: Clock, name: string, sha: string, after?: Map<number, number>): Promise<Ci> {
  const recorded = ledger.get<Ci>(`ci:${name}`)
  if (recorded) return recorded
  const startedKey = `ci-started:${sha}`
  const started = ledger.get<number>(startedKey) ?? clock.now()
  ledger.put(startedKey, started)
  const pushedAt = ledger.get<number>(`pushed-at:${sha}`) ?? 0
  const deadline = clock.now() + timing.waitMs
  for (;;) {
    const jobs = await pulls.ci(sha)
    const fresh = jobs.some((job) => Date.parse(job.created) >= pushedAt - clockSkewMs)
    const ready = after
      ? [...after].every(([run, attempt]) => jobs.some((job) => job.run === run && (job.attempt ?? 1) > attempt))
      : fresh || clock.now() - pushedAt >= ciGraceMs
    if (jobs.length > 0 && jobs.every((job) => job.done) && ready) {
      const failed = jobs.filter((job) => !job.ok)
      const logs = await Promise.all(failed.map(async (job) => `## ${job.name}\n${job.url}\n\n${await pulls.failureLog(job)}`))
      const ci: Ci = { sha, state: failed.length > 0 ? 'fail' : 'pass', jobs, failures: logs.join('\n\n') }
      ledger.put(`ci:${name}`, ci)
      return ci
    }
    if (jobs.length === 0 && clock.now() - started >= timing.startMs) return { sha, state: 'none', jobs: [], failures: '' }
    if (clock.now() >= deadline) {
      const pending = jobs.filter((job) => !job.done).map((job) => job.name)
      throw new PausedError(`waiting for CI on ${sha.slice(0, 12)}${pending.length ? `: ${pending.join(', ')}` : ' to start'}`)
    }
    await clock.sleep(timing.pollMs)
  }
}

const noCi = (sha: string) => `No CI ran on ${sha.slice(0, 12)}. Add CI that runs on pull requests, push again, and resume the run.`

function buildPrompt(task: PlanTask): string {
  return [
    `Build task ${task.id}: ${task.title}.`,
    '',
    '- The task: /review/task.md',
    '- The plan: /review/plan.md',
    '- The ask: /review/ask.md',
    `- Files that you may write: ${task.files.join(', ')}`,
    '',
    'Checkpoint your work, then call submit_build_log one time.',
  ].join('\n')
}

function repairPrompt(round: number, cause: Cause): string {
  return [
    `Repair round ${round} of ${repairRounds}. The cause: ${cause.from}, ${cause.short}.`,
    '',
    '- The causes: /review/repair.txt',
    ...(cause.merged ? [`- The host merged the base ${cause.merged.base.slice(0, 12)} into the branch before this round. The files of the merge: ${cause.merged.files.join(', ') || 'none'}.`] : []),
    ...(cause.conflicts ? [`- The files that conflict: ${cause.conflicts.join(', ')}. The merge of the base is in progress in /repo.`] : []),
    ...(cause.logs === null ? [] : ['- The CI logs: /review/ci-failure.txt']),
    ...(cause.checks === null ? [] : ['- The output of the failed checks: /review/check-failure.txt']),
    ...(cause.report === null ? [] : ['- The report of the review pass, with the findings that the patch agents skipped: /review/review-report.md']),
    '- The plan: /review/plan.md',
    '- The ask: /review/ask.md',
    '',
    cause.conflicts
      ? `Keep the changes of both sides in each file that conflicts, and remove the conflict markers.${cause.merged ? ' Then fix the cause, not the check.' : ''} Checkpoint, then call submit_build_log one time.`
      : 'Fix the cause, not the check. Checkpoint, then call submit_build_log one time.',
  ].join('\n')
}

/** A base merge with conflicts as a repair cause (D16). The files that conflict have conflict markers in the tree. */
function mergeCause(base: string, conflicts: string[]): Cause {
  const at = base.slice(0, 12)
  return {
    from: 'base merge',
    short: `${at} conflicts in ${conflicts.join(', ')}`,
    text: [`# The merge of the base ${at} has conflicts`, '', ...conflicts.map((path) => `- ${path}`), '', 'The merge is in progress. Your checkpoint commits it.', ''].join('\n'),
    logs: null,
    report: null,
    checks: null,
    conflicts,
  }
}

/**
 * A red CI whose round starts after a base merge (D16). The cause keeps the CI failure, names the merge and its files,
 * and gets the files that conflict.
 */
function afterBaseMerge(cause: Cause, base: string, merge: BaseMerge): Cause {
  const conflicts = merge.conflicts.length > 0
  return {
    ...cause,
    text: [
      cause.text,
      `# The host merged the base ${base.slice(0, 12)} into the branch before this round`,
      '',
      'CI tests the merge of the PR with the base, so the cause can come from the files of the merge:',
      '',
      ...merge.files.map((path) => `- ${path}`),
      '',
      ...(conflicts ? [`The files that conflict: ${merge.conflicts.join(', ')}. The merge is in progress. Your checkpoint commits it.`, ''] : []),
    ].join('\n'),
    merged: { base, files: merge.files },
    ...(conflicts ? { conflicts: merge.conflicts } : {}),
  }
}

const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

/** A red CI as a repair cause: the failed jobs, with the logs in /review/ci-failure.txt. */
function ciCause(ci: Ci): Cause {
  const failed = ci.jobs.filter((job) => !job.ok)
  const at = ci.sha.slice(0, 12)
  return {
    from: 'CI',
    short: `${failed.map((job) => job.name).join(', ')} failed on ${at}`,
    text: [`# CI failed on ${at}`, '', ...failed.map((job) => `- ${job.name}: ${job.url}`), '', 'The logs: /review/ci-failure.txt', ''].join('\n'),
    logs: ci.failures,
    report: null,
    checks: null,
    rerunnable: { head: ci.sha, ci },
  }
}

/**
 * A failed review pass as a repair cause: its failed criteria, with the intent gaps and the refused rejections in their
 * details. The report of the pass gives the skipped findings with their reasons and the checks. Each failed final check
 * goes to /review/check-failure.txt with its command and the end of its output. `head` is the head of the checks.
 */
function reviewCause(pass: number, review: Review, head: string): Cause {
  const failed = review.failed ?? []
  const checks = review.failedChecks ?? []
  return {
    from: `review pass ${pass}`,
    short: failed.length > 0 ? `failed: ${failed.map((criterion) => criterion.name).join(', ')}` : 'FAIL',
    text: [
      `# Review pass ${pass} failed on ${review.final.slice(0, 12)}`,
      '',
      ...(failed.length > 0 ? failed.map((criterion) => `- ${criterion.name}: ${criterion.detail}`) : ['- The record of the pass has no failed criteria.']),
      '',
      ...(checks.length > 0 ? ['The output of the failed checks: /review/check-failure.txt', ''] : []),
    ].join('\n'),
    logs: null,
    report: review.report,
    checks: checks.length > 0 ? checks.map((check) => `--- ${check.name}: ${check.command} ---\n${check.output}\n`).join('\n') : null,
    rerunnable: { head, pass, review },
  }
}

/** The name of the criterion of the final checks in the review loop. */
const checksGreen = 'Checks green'

/** True when the final checks are the only failed criterion of a review pass. */
const onlyChecks = (review: Review) => (review.failed ?? []).length > 0 && (review.failed ?? []).every((criterion) => criterion.name === checksGreen)

/** A review pass without the `flaky` checks. When no failed criterion remains, the pass counts as passed (D14). */
function withoutChecks(review: Review, flaky: string[]): Review {
  const checks = (review.failedChecks ?? []).filter((check) => !flaky.includes(check.name))
  const failed = (review.failed ?? []).flatMap((criterion) =>
    criterion.name !== checksGreen ? [criterion] : checks.length > 0 ? [{ ...criterion, detail: `failed: ${checks.map((check) => check.name).join(', ')}` }] : [],
  )
  // A record of an older run has no failed criteria, so it never counts as passed here.
  return { ...review, pass: review.failed !== undefined && failed.length === 0, failed, failedChecks: checks }
}

function renderTask(task: PlanTask, built: { task: PlanTask; log: BuildLog }[]): string {
  const finished = built.filter((entry) => task.depends_on.includes(entry.task.id))
  return [
    `# Task ${task.id}: ${task.title}`,
    '',
    `Files that you may write: ${task.files.map((path) => `\`${path}\``).join(', ')}`,
    '',
    task.work,
    ...(finished.length > 0
      ? ['', '## Finished tasks that this task builds on', '', ...finished.map((entry) => `- ${entry.task.id}: ${entry.log.summary} (${entry.log.changes.map((change) => change.path).join(', ')})`)]
      : []),
    '',
  ].join('\n')
}

/** The PR description shows at most this many words of the smallest change, so that it stays short for any plan. */
const prWords = 140

function closeFence(markdown: string): string {
  let fence = ''
  for (const line of markdown.split('\n')) {
    if (fence) {
      const close = /^ {0,3}(`+|~+)[ \t]*$/.exec(line)?.[1]
      if (close && close[0] === fence[0] && close.length >= fence.length) fence = ''
    } else {
      fence = /^ {0,3}(`{3,}(?!.*`)|~{3,})/.exec(line)?.[1] ?? ''
    }
  }
  return fence ? `${markdown}\n${fence}` : markdown
}

/**
 * The PR description, written by the host (G7). Only `Closes #<issue>` and the smallest change are visible. The frozen
 * package (the run, the ask, the decisions and the plan) is in one collapsed block.
 */
export function prBody(input: DevelopInput, answers: Answer[], planText: string, smallestChange: string): string {
  const trimmed = smallestChange.trim()
  // Cut at the start of the first word over the limit, so that the line breaks of the shown words stay.
  const over = [...trimmed.matchAll(/\S+/g)][prWords]
  const shown = over ? `${trimmed.slice(0, over.index).trimEnd()} …` : trimmed
  return [
    ...(input.issue ? [`Closes #${input.issue}`, ''] : []),
    // Close an open code fence so that GitHub does not show the details block as code.
    closeFence(shown),
    '',
    '<details><summary>Run, ask, decisions and plan</summary>',
    '',
    `agent-factory run \`${input.runId}\` (${input.source}) opened this draft PR. It stays draft until the review loop passes and CI is green.`,
    '',
    '# Ask',
    '',
    ...input.ask.trim().split('\n').map((line) => `> ${line}`),
    '',
    ...decisionLists(answers, { user: '# Decisions of the user', run: '# Decisions the run made' }),
    planText,
    '',
    '</details>',
  ].join('\n')
}

/**
 * Cuts a report to the comment limit. The cut can remove the closing `</details>` tag, so this function closes the block
 * before the note. Thus the note stays visible.
 */
export function cutReport(report: string, note: string): string {
  if (report.length <= commentLimit) return report
  const head = report.slice(0, commentLimit)
  const open = head.lastIndexOf('<details>') > head.lastIndexOf('</details>')
  return `${head}${open ? '\n\n</details>' : ''}\n\n${note}`
}

type ReportState = {
  input: DevelopInput
  intake: Intake | null
  route: Route | null
  plan: Plan | null
  branch: string | null
  signing: SigningRecord | null
  head: string | null
  pr: { number: number; url: string } | null
  acceptance: AcceptanceResult[]
  evidence: Record<string, AcceptanceResult[]>
  built: { task: PlanTask; log: BuildLog }[]
  repairs: Repair[]
  cis: Ci[]
  reviews: Review[]
  baseMerges: BaseCheck[]
  mergeTries: RecordedMerge[]
  reruns: Rerun[]
}

/** One row of the Usage section for a review pass, with the tokens and USD of all its agents. */
function reviewRow(review: Review, index: number): UsageRow {
  const usage = review.usage ?? { tokens: zeroTokens(), usd: 0, unpriced: [] }
  return { step: `review.${index + 1}`, model: 'review loop', tokens: usage.tokens, usd: usage.usd, unpriced: usage.unpriced }
}

const rerunResults: Record<Rerun['result'], string> = { flaky: 'flaky', failed: 'failed again', refused: 'refused by GitHub' }

function rerunLine(rerun: Rerun): string {
  return `- ${rerun.check} on ${rerun.head.slice(0, 12)}: ${rerunResults[rerun.result]}${rerun.reason ? ` (${rerun.reason})` : ''}`
}

function planEvidenceLines(state: ReportState): string[] {
  if (!state.plan) return []
  const lines = ['## Plan evidence', '']
  for (const [index, { check, evidence }] of state.plan.done.entries()) {
    const id = `D${index + 1}`
    lines.push(`- **${id}** ${check} (${evidence?.owner ?? 'owner unrecorded'})`)
    if (!evidence) lines.push('  - Earlier plan. No host evidence recorded.')
    else if (evidence.kind === 'review') lines.push(`  - Human review required. ${evidence.reason}`)
    else {
      const supplied = evidence.kind === 'supplied'
      const rows = supplied ? state.acceptance : state.evidence[id] ?? []
      lines.push(`  - Test: \`${supplied ? state.input.acceptance?.path : evidence.test.path}\``)
      for (const row of rows) {
        const success = row.phase === 'base' && (supplied || evidence.base === 'fails') ? 'expected failure' : 'pass'
        lines.push(`  - ${row.phase} \`${row.sha}\` — ${row.ok ? success : 'gate failed'} (exit ${row.exit ?? 'none'})`)
        if (row.command) lines.push(`    Command: \`${row.command}\``)
        lines.push(`    ${row.detail.replaceAll('\n', '\n    ')}`)
      }
      if (!rows.some((row) => row.phase === 'base')) lines.push('  - Base evidence missing.')
      if (!rows.some((row) => row.phase === 'candidate' && row.sha === state.head && row.ok)) lines.push('  - Passing evidence missing on the assembled revision.')
    }
  }
  return [...lines, '']
}

function renderReport(state: ReportState, status: DevelopStatus, criteria: Criterion[], note: string, answers: Answer[], usage: string[], branches: string[], alarms: string[]): string {
  const triage = (report: string) => /^- Triage: (.*)$/m.exec(report)?.[1] ?? ''
  const failed = criteria.filter((criterion) => !criterion.ok)
  const criterionLine = (criterion: Criterion) => `- [${criterion.ok ? 'x' : ' '}] ${criterion.name}: ${criterion.detail}`
  return [
    `# Development run: ${status.toUpperCase()}`,
    '',
    ...(state.pr ? [`PR: ${state.pr.url}`, ''] : []),
    note,
    '',
    ...(failed.length > 0 ? [...failed.map(criterionLine), ''] : []),
    ...(state.input.acceptance ? acceptanceLines(state.input.acceptance, state.acceptance) : []),
    ...planEvidenceLines(state),
    '<details><summary>Run details</summary>',
    '',
    `- Run: ${state.input.runId}`,
    `- Source: ${state.input.source}`,
    ...(state.intake ? [`- Title: ${state.intake.title}`] : []),
    ...(state.route ? [`- Route: ${state.route.spec ? 'spec, then plan' : 'plan'}, ${state.route.passes} review loop ${state.route.passes === 1 ? 'pass' : 'passes'}. ${state.intake?.reason ?? ''}`] : []),
    ...(state.branch ? [`- Branch: ${state.branch}${state.head ? ` at ${state.head.slice(0, 12)}` : ''}`] : []),
    ...(state.signing ? [`- ${signingLine(state.signing)}`] : []),
    ...alarms,
    '',
    ...(criteria.length > 0 ? ['## Criteria', '', ...criteria.map(criterionLine), ''] : []),
    ...(state.plan ? ['## Plan', '', state.plan.smallest_change, ''] : []),
    ...(state.built.length > 0
      ? ['## Tasks', '', ...state.built.map((entry) => `- ${entry.task.id}: ${entry.log.blocked.trim() ? `blocked: ${entry.log.blocked}` : entry.log.summary}`), '']
      : []),
    ...(state.cis.length > 0
      ? [
          '## CI',
          '',
          ...state.cis.map((ci) => `- ${ci.sha.slice(0, 12)}: ${ci.state}${ci.jobs.length ? ` (${ci.jobs.map((job) => `${job.name}=${job.ok ? 'pass' : 'fail'}`).join(', ')})` : ''}`),
          '',
        ]
      : []),
    ...(state.reviews.length > 0
      ? [
          '## Review loop',
          '',
          ...state.reviews.map(
            (review, index) =>
              `- Pass ${index + 1}: ${review.pass ? 'PASS' : 'FAIL'}, ${triage(review.report)}, ${review.from ? `the changes after ${review.from.slice(0, 12)}, ` : ''}${review.final === review.head ? 'no fixes' : `fixes merged from ${review.branch}`}`,
          ),
          '',
        ]
      : []),
    ...(state.repairs.length > 0
      ? [
          '## Repair rounds',
          '',
          ...state.repairs.map(
            (repair) => `- Round ${repair.round}, ${repair.cause.from}: ${repair.cause.short}. ${repair.log.blocked.trim() ? `Blocked: ${repair.log.blocked}` : repair.log.summary}`,
          ),
          '',
        ]
      : []),
    ...(state.reruns.length > 0 ? ['## Reruns', '', ...state.reruns.map(rerunLine), ''] : []),
    ...(state.baseMerges.length > 0
      ? [
          '## Base merges',
          '',
          ...state.baseMerges.map(
            (check) =>
              `- Before ${check.point === 'repair' ? `repair round ${check.round}` : check.point === 'ready' ? 'ready' : 'the merge'}: ${check.base.slice(0, 12)}, ${check.merge?.conflicts.length ? `conflict in ${check.merge.conflicts.join(', ')}` : 'clean'}. Files: ${check.merge?.files.join(', ') || 'none'}`,
          ),
          '',
        ]
      : []),
    ...(state.mergeTries.length > 0
      ? [
          '## Merge tries',
          '',
          ...state.mergeTries.map((merge, index) => `- Try ${index + 1}: ${merge.merged ? `merged as ${merge.sha}` : `refused (${merge.kind ?? 'other'}): ${merge.reason}`}`),
          '',
        ]
      : []),
    ...branches,
    ...usage,
    '',
    ...decisionSections(answers),
    '',
    '</details>',
  ].join('\n')
}
