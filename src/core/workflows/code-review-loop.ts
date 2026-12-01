import type { Contracts } from 'nanocode-ts'
import { failedChecks, type CheckResult, type FailedFinalCheck, type RepoConfig } from '../checks.ts'
import type { Clock } from '../clock.ts'
import { assignIds, type Finding } from '../findings.ts'
import { acceptRejection, findingQuestion, gate, rejectionQuestion, settle, type GateResult } from '../gate.ts'
import { step, type Ledger } from '../ledger.ts'
import { alarmLines, settleAll } from '../planned-stop.ts'
import type { AgentStore, Checker, Files, Frozen, Guides, Repo, Signing } from '../platform.ts'
import { branchesSection, pruneBranches, reasonOf, type PruneResult, type PullState } from '../prune.ts'
import { isLight, profilesById, staticFindings, triage, triageLine, type Loop, type Triage } from '../profiles.ts'
import type { Credentials, Provider } from '../providers.ts'
import { asker, decisionLists, decisions, type Answer, type Channel } from '../questions.ts'
import { reviewRoles, type ModelChoice } from '../roles.ts'
import { signingLine, type SigningRecord } from '../signing.ts'
import { askQuestions, intent, light, patch, review, reviewedFrom, splitReview, type LightLog, type PatchLog, type PatchOutcome, type Range, type RunContext, type Verdict } from '../steps.ts'
import { StopError } from '../stop.ts'
import { BudgetStop, budgetGate, checkPriced, resolveBudget, spendOf, usageOf, usageSection, type Prices, type RunUsage } from '../usage.ts'

/** The step 1 reviewers. The strict loop runs minimize and anti-slop, the standard loop runs cleanup in their place (D20). */
type Step1Role = 'minimize' | 'rules' | 'bugs' | 'anti-slop' | 'cleanup'

export type LoopModels = {
  step1: Record<Step1Role | 'patch' | 'questions', ModelChoice>
  step2: Record<'late-minimize' | 'late-rules' | 'late-bugs' | 'patch' | 'intent', ModelChoice>
  /** The one reviewer and fixer of the light loop. */
  light: ModelChoice
}

/**
 * The models that a run accepts when the host sets no ALLOWED_MODELS. The default models use only Opus 5.5 and Sol 6.2.
 * Fable costs more for each token, thus it gets a role only from a models file or MODELS. Opus 5.6 is not on the list:
 * the pinned nanocode-ts build does not list it, and each turn on it fails (SG14 of the swarm spec).
 */
export const defaultAllowedModels = ['claude-opus-5-5', 'gpt-6-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'claude-fable-5-2']

/** The ALLOWED_MODELS setting: model IDs, comma-separated. When it is empty, the default list applies. */
export function allowedModelsFrom(setting: string | undefined): string[] {
  const models = (setting ?? '')
    .split(',')
    .map((model) => model.trim())
    .filter(Boolean)
  return models.length > 0 ? models : defaultAllowedModels
}

const opus: ModelChoice = { provider: 'claude', model: 'claude-opus-5-5' }
const sol: ModelChoice = { provider: 'codex', model: 'gpt-6.2-sol' }

/** Step 1 spreads the tracks over the two families for variance. Each step 2 role swaps the family of its step 1 counterpart. */
export const defaultModels: LoopModels = {
  step1: {
    minimize: opus,
    rules: sol,
    bugs: { ...opus, thinking: 'high' },
    'anti-slop': opus,
    cleanup: opus,
    patch: { ...opus, thinking: 'high' },
    questions: opus,
  },
  step2: {
    'late-minimize': sol,
    'late-rules': opus,
    'late-bugs': { ...sol, thinking: 'high' },
    patch: { ...sol, thinking: 'high' },
    intent: opus,
  },
  light: opus,
}

/** The default models, with the overrides of a models file or of the MODELS setting. */
export function mergeModels(overrides: Partial<LoopModels>): LoopModels {
  return { step1: { ...defaultModels.step1, ...overrides.step1 }, step2: { ...defaultModels.step2, ...overrides.step2 }, light: overrides.light ?? defaultModels.light }
}

const choices = (models: LoopModels) => [...Object.values(models.step1), ...Object.values(models.step2), models.light]

/** Every model of the configuration, also of the roles that do not run, because a budget needs a price for each. */
export const loopModelIds = (models: LoopModels) => choices(models).map((choice) => choice.model)

export function checkAllowedModels(models: LoopModels, allowed = defaultAllowedModels): void {
  const used = loopModelIds(models)
  const refused = [...new Set(used.filter((model) => !allowed.includes(model)))]
  if (refused.length > 0) throw new StopError(`models outside the allowed list (${allowed.join(', ')}): ${refused.join(', ')}`)
}

/** The model-swap rule: every step 2 agent uses another model family than its step 1 counterpart. */
export function checkFamilySwap(models: LoopModels): void {
  const pairs = [
    ['late-minimize', 'minimize'],
    ['late-rules', 'rules'],
    ['late-bugs', 'bugs'],
    ['patch', 'patch'],
  ] as const
  const same = pairs.filter(([late, early]) => models.step2[late].provider === models.step1[early].provider)
  if (same.length > 0)
    throw new StopError(
      `step 2 must swap model families: ${same.map(([late, early]) => `step 2 ${late} and step 1 ${early} both use ${models.step1[early].provider}`).join('; ')}`,
    )
}

export function providersOf(models: LoopModels): Provider[] {
  return [...new Set(choices(models).map((choice) => choice.provider))]
}

export type LoopInput = {
  /** What is under review, for the report, for example a path and refs, or owner/repo#pr. */
  source: string
  ask: string
  stack?: string
  runId: string
  config: RepoConfig
  models: LoopModels
  /** The models that the run accepts. Default: defaultAllowedModels. */
  allowedModels?: string[]
  /** The PR under review, when there is one. Questions go to it. */
  pr?: number
  /** On PASS, push the fixes to the PR branch (fast-forward only) and mark the PR ready. */
  ship?: { pr: number; headRef: string }
  /** The PR head branch that the fixes go to. The signing check reads its rules. */
  headRef?: string
  /** Run the strict loop, also when triage allows the light or the standard loop. */
  full?: boolean
  /** The cost budget in USD. At the budget, the run posts a notice. At twice the budget, it asks the user to raise it or to stop. */
  budget?: number
  /** A budget of the current invocation, for example --budget on a resume. It replaces the budget, and the ledger does not record it. */
  budgetOverride?: number
  /**
   * Stop at the budget without a notice or a question. The development run that started this loop gives it the budget up
   * to twice the run budget, and its own gate asks with the run totals.
   */
  stopAtBudget?: boolean
}

/** What the platform supplies: a Node host on a laptop, or a Durable Object on Cloudflare. */
export type LoopDeps = {
  module: WebAssembly.Module
  ledger: Ledger
  repo: Repo
  checker: Checker
  signing: Signing
  /** Where the user answers questions. */
  channel: Channel
  files: Files
  store: AgentStore
  guides: Guides
  credentials: Credentials
  dispatch?: Contracts.RuntimeOptions['dispatch']
  /** USD per million tokens of each model, from MODEL_PRICES. Default: no prices. */
  prices?: Prices
  /** The time of the agent turns. Default: systemClock. */
  clock?: Clock
  log(line: string): void
}

export type Criterion = { name: string; ok: boolean; detail: string }
/**
 * `stopped` is true only when the user stopped the run at the cost budget. `pruned` is the prune of the fix branch. It is
 * absent in a result that a platform reads back from its ledger. `failedChecks` are the failed final checks (D15), for
 * the fixer of a development run (D14).
 */
export type LoopResult = {
  pass: boolean
  criteria: Criterion[]
  branch: string
  final: string
  report: string
  usage: RunUsage
  stopped: boolean
  pruned?: PruneResult
  failedChecks: FailedFinalCheck[]
}

/**
 * The code review loop, with its order and hard rules in code. Triage picks the light
 * loop for a docs or tests only change: one fresh reviewer that also fixes. Else one of the two full loops runs (D20).
 * The strict loop: four read-only reviewers, the gate, patch, a model-swapped second pass on the new diff, and a late
 * bugs pass. The standard loop: three read-only reviewers, the gate, patch, and the late bugs pass. On a large diff, the
 * bugs review splits across reviewers, and patch agents work on separate files at the same time. The static rules of
 * the matched profiles add host findings before each gate. Checks, the intent check of the full loop, and the PASS
 * criteria come last. Every step is in the ledger, so the same run ID resumes after a crash without repeating
 * finished steps.
 */
export async function codeReviewLoop(input: LoopInput, deps: LoopDeps): Promise<LoopResult> {
  checkAllowedModels(input.models, input.allowedModels)
  checkFamilySwap(input.models)
  const missing = providersOf(input.models).filter((provider) => !deps.credentials[provider])
  if (missing.length > 0) throw new StopError(`no credential for ${missing.join(', ')}`)
  const prices = deps.prices ?? {}
  if (resolveBudget(deps.ledger, input.budget, input.budgetOverride) !== undefined) checkPriced(loopModelIds(input.models), prices)

  const { ledger, repo } = deps
  // The standing answers of the repository take every recommendation (D11).
  const recommend = input.config.questions === 'recommended'
  const budget = budgetGate({ channel: deps.channel, ledger, log: deps.log, prices, recommend, runId: input.runId, stopAtBudget: input.stopAtBudget === true })
  // A resume without --budget must not apply the override again, so the recorded input does not keep it.
  const { budgetOverride, ...recorded } = input
  ledger.put('input', recorded)
  // A run that deleted its fix branch cannot go on: the worktree is gone, so the first git call of a resume fails.
  const ended = ledger.get<Omit<LoopResult, 'failedChecks'> & { failedChecks?: FailedFinalCheck[] }>('ended')
  if (ended) return { ...ended, failedChecks: ended.failedChecks ?? [] }
  // Freeze commits, so the check runs before it. A review with --base only pushes no branch.
  const headRef = input.headRef ?? input.ship?.headRef
  const signing = await step(ledger, 'signing', () => deps.signing.check(headRef === undefined ? [] : [headRef]))
  await deps.signing.apply(signing)
  const frozen = await step(ledger, 'freeze', () => repo.freeze())
  const stack = input.stack ?? input.config.stack
  // A later pass of a development run reviews only the changes after an earlier pass (D22): triage, the reviewers and the
  // host checks read them. The checks and the intent check read the whole change.
  const start = reviewedFrom(frozen)
  // Triage also sees deleted files and the old path of each rename, so that a removal of code gets the full loop.
  const touched = await repo.touchedFiles(start, frozen.head)
  const triageRecord = await step(ledger, 'triage', () => triage(touched, async (path) => (await repo.tree.stat(`/${path}`)) !== null, input.full === true))
  // A triage record from before D20 has no loop. That run started the strict loop, so its resume keeps it.
  const loop: Loop | null = triageRecord.path === 'full' ? (triageRecord.loop ?? 'strict') : null
  const triaged: Triage = loop ? { ...triageRecord, loop } : triageRecord
  const active = profilesById(triaged.profiles)
  const context: RunContext = {
    host: { module: deps.module, store: deps.store, ledger, credentials: deps.credentials, dispatch: deps.dispatch, log: deps.log, beforeTurn: budget.check, clock: deps.clock },
    repo,
    frozen,
    config: input.config,
    ask: input.ask,
    stack,
    stackGuides: triaged.guides,
    guides: deps.guides,
    tests: deps.checker.tests,
    agentChecks: deps.checker.agentChecks,
    ci: deps.checker.ci,
  }
  deps.log(`froze ${frozen.head.slice(0, 12)} over base ${frozen.base.slice(0, 12)}: ${touched.length} files, ${frozen.location}`)
  deps.log(triageLine(triaged))

  const questions = asker(ledger, deps.channel, input.runId, deps.log, { recommend })
  const gateLog = 'gate-log.txt'
  if (!ledger.get('logged:triage')) {
    deps.files.append(gateLog, `${triageLine(triaged)}\n\n`)
    ledger.put('logged:triage', true)
  }
  const runGate = async (name: string, header: string, findings: Finding[]): Promise<GateResult> => {
    const judged = await step(ledger, name, async () => gate(findings))
    let result = judged
    if (judged.held.length > 0) {
      // A held finding depends on a decision that only the user can make: ask before it reaches a patch agent.
      await questions.post(name, judged.held.map((finding, index) => findingQuestion(finding, `Q${index + 1}`)))
      const answers = await questions.wait(name)
      result = settle(judged, answers.map((answer, index) => ({ id: judged.held[index]!.id, answer: answer.answer })))
    }
    if (!ledger.get(`logged:${name}`)) {
      deps.files.append(gateLog, [header, ...result.log, ''].join('\n'))
      ledger.put(`logged:${name}`, true)
    }
    deps.log(`${name}: ${result.kept.length} of ${findings.length} findings go to the patch agent`)
    return result
  }

  const hostCheck = (name: string, range: Range, prefix: string) =>
    step(ledger, name, async () =>
      assignIds(staticFindings(await repo.diff(range.from, range.to), await repo.changedFiles(range.from, range.to), active), 'rules', prefix),
    )

  // A patch agent may reject a finding with a reason. The rejection of a critical or high finding is a run question (D11):
  // the run does not accept it, so the criterion fails without a pause.
  const rejections: { id: string; accepted: boolean }[] = []
  const runPatch = async <Log extends PatchLog>(name: string, result: GateResult, run: () => Promise<PatchOutcome<Log>>): Promise<PatchOutcome<Log>> => {
    const outcome = await step(ledger, name, run)
    const rejected = (outcome.log?.skipped ?? []).flatMap((entry) => {
      const finding = result.kept.find((item) => item.id === entry.id)
      return finding && (finding.severity === 'critical' || finding.severity === 'high') ? [{ finding, reason: entry.reason }] : []
    })
    if (rejected.length > 0) {
      const batch = `${name}.rejections`
      await questions.post(batch, rejected.map(({ finding, reason }, index) => rejectionQuestion(finding, reason, `Q${index + 1}`)))
      const answers = await questions.wait(batch)
      rejections.push(...rejected.map(({ finding }, index) => ({ accepted: answers[index]?.answer === acceptRejection, id: finding.id })))
    }
    return outcome
  }

  // The light loop: host findings, then one agent that reviews the change, fixes it, and applies or rejects them.
  const lightLoop = async () => {
    const found = await hostCheck('light.host', { from: start, to: frozen.head }, 'host')
    const gated = await runGate('light.gate', familyHeader('Light', { light: input.models.light }), found)
    const outcome = await runPatch('light', gated, () =>
      light(context, 'light', input.models.light, {
        allow: (path) => isLight(path, active),
        gateLog: gated.log,
        kept: gated.kept,
        message: `agent-factory: apply light review fixes (${input.runId})`,
      }),
    )
    return { current: outcome.after, secondPass: false, steps: [`- Host findings: ${found.length}`, gateLine('Light gate', gated), patchLine('Light review', outcome)] }
  }

  // Step 1: read-only reviewers in parallel on the frozen change, then the gate and the patch.
  const runStep1 = async (roles: readonly Step1Role[]) => {
    const step1Range = { from: start, to: frozen.head }
    const note = frozen.from ? 'This pass reviews only the changes after an earlier review pass of this change. That pass reviewed the rest of the change.' : ''
    const asked = step(ledger, 'step1.questions', () => askQuestions(context, 'step1.questions', input.models.step1.questions, step1Range)).then((list) =>
      questions.post('ask', list),
    )
    // When a step 1 reviewer rejects first, the loop does not await `asked`. This handler prevents an unhandled rejection,
    // and `await asked` below still gets the error.
    asked.catch(() => undefined)
    // The bugs review is the slowest track: on a large diff, the host splits it across reviewers.
    const reviewed = settleAll(
      roles.map((id) =>
        step(ledger, `step1.${id}`, () => (id === 'bugs' ? splitReview : review)(context, `step1.${id}`, reviewRoles[id], input.models.step1[id], step1Range, note)),
      ),
    )
    const checked = reviewed.then(() => hostCheck('step1.host', step1Range, 'host'))
    // The questions agent also runs in step 1: it settles before a failure ends the call.
    await settleAll<unknown>([checked, asked])
    const step1 = await reviewed
    const host1 = await checked
    await questions.wait('ask')
    const ran: (keyof LoopModels['step1'])[] = [...roles, 'patch', 'questions']
    const models = Object.fromEntries(ran.map((id) => [id, input.models.step1[id]]))
    const gate1 = await runGate('step1.gate', familyHeader('Step 1', models), [...host1, ...step1.flat()])
    const patch1 = await runPatch('step1.patch', gate1, () =>
      patch(context, 'step1.patch', input.models.step1.patch, gate1.kept, gate1.log, `agent-factory: apply step 1 review fixes (${input.runId})`),
    )
    const findings = `- Step 1 findings: host=${host1.length}, ${roles.map((id, index) => `${id}=${step1[index]!.length}`).join(', ')}`
    return { findings, gate1, patch1 }
  }

  // Late bugs pass over every fix since the freeze. `unchecked` is the one patch commit that no host check saw yet.
  const lateBugs = async (current: string, unchecked: PatchOutcome | null, label: string) => {
    if (current === frozen.head) return { current, gate: null, patch: null }
    const range = { from: frozen.head, to: current }
    const note =
      'This is the late bugs pass. The diff holds every fix that the patch agents applied after the review froze the change. Check that each fix is correct and breaks nothing around it.'
    const bugs = await step(ledger, 'step2.late-bugs', () =>
      splitReview(context, 'step2.late-bugs', reviewRoles['late-bugs'], input.models.step2['late-bugs'], range, note),
    )
    const host3 = unchecked?.changed ? await hostCheck('step2.late-bugs-host', { from: unchecked.before, to: unchecked.after }, 'late-bugs-host') : []
    const gated = await runGate('step2.late-bugs-gate', familyHeader(label, { 'late-bugs': input.models.step2['late-bugs'] }), [...host3, ...bugs])
    const patched = await runPatch('step2.late-bugs-patch', gated, () =>
      patch(context, 'step2.late-bugs-patch', input.models.step2.patch, gated.kept, gated.log, `agent-factory: apply late bugs fixes (${input.runId})`),
    )
    return { current: patched.after, gate: gated, patch: patched }
  }

  // The standard loop (D20): step 1, then the late bugs pass. The late bugs host check sees the step 1 patch.
  const standardLoop = async () => {
    const { findings, gate1, patch1 } = await runStep1(['rules', 'bugs', 'cleanup'])
    const late = await lateBugs(patch1.after, patch1, 'Late bugs')
    const steps = [findings, gateLine('Step 1 gate', gate1), patchLine('Step 1 patch', patch1), gateLine('Late bugs gate', late.gate), patchLine('Late bugs patch', late.patch)]
    return { current: late.current, secondPass: patch1.changed, steps }
  }

  const strictLoop = async () => {
    const { findings, gate1, patch1 } = await runStep1(['minimize', 'rules', 'bugs', 'anti-slop'])

    // Step 2: swapped model family, on the new diff only.
    let gate2: GateResult | null = null
    let patch2: PatchOutcome | null = null
    if (patch1.changed) {
      const range = { from: frozen.head, to: patch1.after }
      const note = 'This is the step 2 pass. The diff is the patch that the step 1 patch agent applied, not the original change.'
      const step2 = await settleAll(
        (['late-minimize', 'late-rules'] as const).map((id) =>
          step(ledger, `step2.${id}`, () => review(context, `step2.${id}`, reviewRoles[id], input.models.step2[id], range, note)),
        ),
      )
      const host2 = await hostCheck('step2.host', range, 'late-host')
      const gated = await runGate('step2.gate', familyHeader('Step 2', input.models.step2), [...host2, ...step2.flat()])
      gate2 = gated
      patch2 = await runPatch('step2.patch', gated, () =>
        patch(context, 'step2.patch', input.models.step2.patch, gated.kept, gated.log, `agent-factory: apply step 2 review fixes (${input.runId})`),
      )
    }

    const late = await lateBugs(patch2?.after ?? patch1.after, patch2, 'Step 2 late bugs')
    const steps = [
      findings,
      gateLine('Step 1 gate', gate1),
      patchLine('Step 1 patch', patch1),
      gateLine('Step 2 gate', gate2),
      patchLine('Step 2 patch', patch2),
      gateLine('Late bugs gate', late.gate),
      patchLine('Late bugs patch', late.patch),
    ]
    return { current: late.current, secondPass: patch1.changed, steps }
  }

  const usage = () => {
    const limit = budget.limit()
    const { agents, total } = usageOf(ledger)
    return { lines: usageSection(agents, prices, limit === undefined ? undefined : { limit, spent: budget.spent() }), run: { tokens: total, ...spendOf(ledger, prices) } }
  }
  // A finished run prunes its fix branch one time: the ledger step prevents a second delete on a resume. A kept branch
  // keeps its commits for the user or for the development run, which merges them by sha, and only its worktree goes.
  const prune = async (name: string, shipped: boolean) => {
    const pruned = await step(ledger, name, async (): Promise<PruneResult> => {
      const pr = input.pr ?? input.ship?.pr
      let state: PullState | null = null
      if (!shipped && pr !== undefined) {
        try {
          state = await repo.pullState(pr)
        } catch (error) {
          return { deleted: [], kept: [{ name: frozen.branch, reason: `no PR state: ${reasonOf(error)}` }], failed: [] }
        }
      }
      const run = { kind: 'review' as const, finished: true, ship: input.ship !== undefined }
      return pruneBranches([{ name: frozen.branch, run, pr: state, applied: shipped, inDefault: false }], () => repo.deleteBranch())
    })
    const unreleased = await repo.release().then(
      () => [],
      (error: unknown) => [{ name: `the worktree of ${frozen.branch}`, reason: reasonOf(error) }],
    )
    for (const entry of [...pruned.failed, ...unreleased]) deps.log(`not deleted ${entry.name}: ${entry.reason}`)
    return { pruned, lines: branchesSection({ ...pruned, failed: [...pruned.failed, ...unreleased] }) }
  }
  const end = (result: LoopResult): LoopResult => {
    if (result.pruned?.deleted.some((branch) => branch.name === frozen.branch)) ledger.put('ended', result)
    return result
  }
  const reviewed = async () => {
    const { current, secondPass, steps } = loop === null ? await lightLoop() : loop === 'strict' ? await strictLoop() : await standardLoop()
    const finalChanges = await repo.changedFiles(frozen.base, current)
    deps.log(`running checks on ${finalChanges.length} changed files`)
    const checks = await step(ledger, 'checks', () => deps.checker.checks(finalChanges))
    const verdict =
      triaged.path === 'full' ? await step(ledger, 'intent', () => intent(context, 'intent', input.models.step2.intent, { from: frozen.base, to: current })) : null
    return { current, secondPass, steps, checks, verdict }
  }
  let outcome: Awaited<ReturnType<typeof reviewed>>
  try {
    outcome = await reviewed()
  } catch (error) {
    if (!(error instanceof BudgetStop)) throw error
    // The user stopped the run at the cost budget: no PASS and no ship. The fixes so far stay on the branch.
    const current = await repo.head()
    const criteria: Criterion[] = [{ name: 'Run inside the cost budget', ok: false, detail: error.message }]
    const usageReport = usage()
    const note = `The run ${error.message}. Reason: cost budget.`
    const steps = ['- The run stopped at the cost budget before the steps finished.']
    // A resume with a higher budget goes on, so this prune step must not be the prune step of its end.
    const { pruned, lines } = await prune('prune.stopped', false)
    const report = renderReport({ input, frozen, current, pass: false, criteria, triage: triaged, signing, steps, checks: null, verdict: null, decisions: decisions(ledger), usage: usageReport.lines, alarms: alarmLines(ledger), note, branches: lines })
    deps.files.write('report.md', report)
    ledger.put('result', { pass: false, criteria, final: current, usage: usageReport.run, stopped: true })
    return end({ pass: false, criteria, branch: frozen.branch, final: current, report, usage: usageReport.run, stopped: true, pruned, failedChecks: [] })
  }
  const { current, secondPass, steps, checks, verdict } = outcome

  const criteria = evaluate({ checks, gateLog: deps.files.exists(gateLog), loop, rejections, secondPass, verdict })
  const pass = criteria.every((criterion) => criterion.ok)
  if (pass && input.ship) {
    const { pr, headRef } = input.ship
    await step(ledger, 'ship', () => repo.ship({ pr, headRef }))
    criteria.push({ name: 'PR is ready, not draft', ok: true, detail: `pushed to ${headRef} and marked #${pr} ready` })
  }
  const { pruned, lines } = await prune('prune', pass && input.ship !== undefined)

  const usageReport = usage()
  const report = renderReport({ input, frozen, current, pass, criteria, triage: triaged, signing, steps, checks, verdict, decisions: decisions(ledger), usage: usageReport.lines, alarms: alarmLines(ledger), note: null, branches: lines })
  deps.files.write('report.md', report)
  const failing = failedChecks(checks)
  ledger.put('result', { pass, criteria, final: current, usage: usageReport.run, stopped: false, failedChecks: failing })
  return end({ pass, criteria, branch: frozen.branch, final: current, report, usage: usageReport.run, stopped: false, pruned, failedChecks: failing })
}

function familyHeader(label: string, models: Record<string, ModelChoice>): string {
  const families = [...new Set(Object.values(models).map((choice) => choice.provider))].join('+')
  const list = Object.entries(models).map(([role, choice]) => `${role}=${choice.model}`).join(' ')
  return `# ${label} | model_family=${families} | ${list}`
}

/**
 * The PASS criteria. A null loop means the light loop, which has no second pass and no intent check. `secondPass` is true
 * when the step 1 patch changed the code, so that a second pass ran on the fixes.
 */
function evaluate(run: {
  gateLog: boolean
  checks: CheckResult[]
  verdict: Verdict | null
  rejections: { id: string; accepted: boolean }[]
  loop: Loop | null
  secondPass: boolean
}): Criterion[] {
  const failed = run.checks.filter((check) => check.status === 'fail')
  const refused = run.rejections.filter((rejection) => !rejection.accepted)
  const passes: Record<Loop, Criterion[]> = {
    strict: [
      {
        name: 'Step 1 and Step 2 ran with context-free reviewers',
        ok: true,
        detail: run.secondPass ? 'each reviewer ran in a new session' : 'step 2 had no new diff: the step 1 patch changed nothing',
      },
      { name: 'Step 2 used another model family', ok: true, detail: 'checked before the run started, recorded in the gate log' },
    ],
    standard: [
      {
        name: 'Step 1 and the late bugs pass ran with context-free reviewers',
        ok: true,
        detail: run.secondPass ? 'each reviewer ran in a new session' : 'the late bugs pass had no new diff: the step 1 patch changed nothing',
      },
      { name: 'The late bugs pass used another model family', ok: true, detail: 'checked before the run started, recorded in the gate log' },
    ],
  }
  const light: Criterion = { name: 'Light loop on a docs or tests only change', ok: true, detail: 'one context-free reviewer that fixes, with writes limited to docs and tests' }
  return [
    ...(run.loop ? passes[run.loop] : [light]),
    { name: 'Gate log written', ok: run.gateLog, detail: 'gate-log.txt' },
    {
      name: 'Checks green',
      ok: failed.length === 0,
      detail: failed.length === 0 ? run.checks.map((check) => `${check.name}=${check.status}`).join(', ') : `failed: ${failed.map((check) => check.name).join(', ')}`,
    },
    ...(run.verdict
      ? [{ name: 'Intent reviewer affirms the original ask', ok: run.verdict.satisfied, detail: run.verdict.satisfied ? run.verdict.summary : run.verdict.gaps.join('; ') }]
      : []),
    {
      name: 'No critical or high finding left unapplied without your OK',
      ok: refused.length === 0,
      // The run decides a rejection (D11). Only a ledger from before D11 can have a rejection that the user accepted.
      detail:
        refused.length > 0
          ? `the rejection of ${refused.map((rejection) => rejection.id).join(', ')} is not accepted`
          : run.rejections.length > 0
            ? `you accepted the rejection of ${run.rejections.map((rejection) => rejection.id).join(', ')}`
            : 'the patch agents applied every critical and high finding',
    },
  ]
}

const short = (sha: string) => sha.slice(0, 12)

function gateLine(label: string, result: GateResult | null): string {
  if (!result) return `- ${label}: did not run`
  const kept = result.kept.length ? ` (${result.kept.map((finding) => finding.id).join(', ')})` : ''
  return `- ${label}: kept ${result.kept.length} of ${result.decisions.length}${kept}`
}

function patchLine(label: string, outcome: PatchOutcome<PatchLog | LightLog> | null): string {
  if (!outcome) return `- ${label}: did not run`
  if (!outcome.log) return `- ${label}: nothing to apply`
  const applied = outcome.log.applied.map((entry) => `${entry.id} (${entry.change})`).join('; ') || 'none'
  const skipped = outcome.log.skipped.map((entry) => `${entry.id} (${entry.reason})`).join('; ') || 'none'
  const fixes = 'fixes' in outcome.log ? `; other fixes: ${outcome.log.fixes.map((fix) => `${fix.location} (${fix.change})`).join('; ') || 'none'}` : ''
  const scope = outcome.outOfScope.length ? `; edits outside the change and the findings: ${outcome.outOfScope.join(', ')}` : ''
  const split = outcome.split
    ? ` (${outcome.split.agents} patch agents at the same time${outcome.split.deferred.length ? `, then one for ${outcome.split.deferred.join(', ')}` : ''})`
    : ''
  const note = outcome.note ? `; ${outcome.note}` : ''
  return `- ${label}: ${outcome.changed ? `commit ${short(outcome.after)}` : 'no commit'}${split}; applied: ${applied}; skipped: ${skipped}${fixes}${scope}${note}`
}

type ReportInput = {
  input: LoopInput
  frozen: Frozen
  current: string
  pass: boolean
  criteria: Criterion[]
  triage: Triage
  signing: SigningRecord
  steps: string[]
  /** Null when the run stopped before the checks. */
  checks: CheckResult[] | null
  verdict: Verdict | null
  decisions: Answer[]
  usage: string[]
  /** The counters of the alarm calls, or no line on the local platform. */
  alarms: string[]
  note: string | null
  /** The Branches section, or no lines when the prune deleted nothing and nothing failed. */
  branches: string[]
}

function renderReport(run: ReportInput): string {
  return [
    `# Code review loop${run.triage.path === 'light' ? ' (light)' : ''}: ${run.pass ? 'PASS' : 'FAIL'}`,
    '',
    `- Run: ${run.input.runId}`,
    `- Source: ${run.input.source}`,
    `- Reviewed: ${short(reviewedFrom(run.frozen))}..${short(run.frozen.head)}${run.frozen.from ? `, the changes after an earlier pass (the change starts at ${short(run.frozen.base)})` : ''}`,
    `- Fixes: branch ${run.frozen.branch} at ${short(run.current)} (${run.frozen.location})`,
    `- Triage: \`${triageLine(run.triage)}\``,
    `- ${signingLine(run.signing)}`,
    ...run.alarms,
    '',
    ...(run.note ? [run.note, ''] : []),
    '## Criteria',
    '',
    ...run.criteria.map((criterion) => `- [${criterion.ok ? 'x' : ' '}] ${criterion.name}: ${criterion.detail}`),
    '',
    '## Steps',
    '',
    ...run.steps,
    '',
    '## Checks',
    '',
    ...(run.checks ? run.checks.map((check) => `- ${check.name}: ${check.status}${check.command ? ` (\`${check.command}\`)` : ''}`) : ['- did not run']),
    '',
    ...(run.verdict ? ['## Intent', '', run.verdict.summary, ...run.verdict.gaps.map((gap) => `- gap: ${gap}`), ''] : []),
    ...run.branches,
    ...run.usage,
    '',
    ...decisionSections(run.decisions),
  ].join('\n')
}

/** The decisions of the user, then the decisions that the run made (D11), as report sections. */
export function decisionSections(answers: Answer[]): string[] {
  return decisionLists(answers, { user: '## Your decisions', run: '## Decisions the run made' }, { empty: { user: '- none asked', run: '- none' }, recommended: true })
}
