import { guard } from '../workspace.ts'
import type { Contracts } from 'nanocode-ts'
import { artifactId } from '../artifacts.ts'
import { isProtected, type Machine, type RepoConfig } from '../checks.ts'
import { mergeHypotheses, type Dossier, type NumberedHypothesis, type Objection } from '../claims.ts'
import type { BuildLog } from '../develop-steps.ts'
import { checkEgress, type EgressHost } from '../egress.ts'
import { errorMessage } from '../errors.ts'
import {
  defaultUnitParallel,
  fetchCollision,
  fetchedFiles,
  runUnits,
  treeInputs,
  unitConflicts,
  unitInputs,
  unitKey,
  unitsDir,
  unitsFiles,
  unitsManifest,
  holdoutRefusal,
  type InputFile,
  type ScanBoxes,
  type UnitConflict,
  type UnitResult,
} from '../fanout.ts'
import { step, type Ledger } from '../ledger.ts'
import { route, routeQuestions } from '../plan.ts'
import { PlannedStop } from '../planned-stop.ts'
import type { AgentStore, Branch, Branches, Checker, DataStore, Files, Guides, MergeResult, PullRequests } from '../platform.ts'
import { pool } from '../pool.ts'
import { freezePrereg, type Prereg } from '../prereg.ts'
import { presentProfiles, profilesById, type Profile } from '../profiles.ts'
import type { Credentials, Provider } from '../providers.ts'
import { asker, decisionLists, decisions, PausedError, type Answer, type Channel, type Question } from '../questions.ts'
import {
  analysisVerdict,
  calibrationVerdict,
  compareReproduction,
  gateEvidence,
  needsRecalibration,
  preregThreshold,
  runDomainCommand,
  runFetch,
  runMerge,
  runPlan,
  type DomainOutputs,
  type DomainRun,
  type GateEvidence,
  type GatedCalibration,
  type HashMismatch,
  type PlanUnit,
  type UnitsManifest,
} from '../research-commands.ts'
import {
  analyst,
  buildAnalysis,
  conceded,
  generate,
  lateSkeptic,
  numberObjections,
  preregister,
  renderDossier,
  researchEgress,
  researchIntake,
  responseLine,
  skeptic,
  survey,
  writeDossier,
  type BuildFailure,
  type CalibrationSummary,
  type HeldAnswer,
  type LensSurvey,
  type ResearchContext,
  type ResearchIntake,
  type VetRound,
} from '../research-steps.ts'
import { researchPools, type LeaseProviders, type ResearchPools } from '../machines.ts'
import { runSweep, type SweepResult } from '../research-sweep.ts'
import { checkHoldout, confirm as confirmSelection, verifyConfirmation, type Confirmation, type HoldoutHost } from '../research-confirmation.ts'
import { assignTrial, endTrial, openTrial, trialReproduction } from '../research-trial.ts'
import { fansOut, type ResearchDomain } from '../research.ts'
import type { ModelChoice } from '../roles.ts'
import { StopError } from '../stop.ts'
import { checkSetups } from '../setup-check.ts'
import { ServiceUnavailable } from '../unavailable.ts'
import {
  budgetGate,
  checkPriced,
  clearBudget,
  computeOf,
  finishCompute,
  parseBudget,
  resolveBudget,
  startCompute,
  usageOf,
  usageSection,
  type InstanceSpec,
  type MachinePrices,
  type Prices,
  type RunUsage,
  type UsageRow,
} from '../usage.ts'
import {
  checkAllowedModels,
  checkFamilySwap,
  decisionSections,
  defaultAllowedModels,
  defaultModels,
  loopModelIds,
  providersOf,
  type LoopModels,
  type LoopResult,
} from './code-review-loop.ts'
import { cutReport, type ReviewRequest } from './develop.ts'

/** The two generators run on two model families, and so do the skeptic and the late skeptic. `review` is the code review loop of the analysis. */
export type ResearchModels = {
  intake: ModelChoice
  surveyor: ModelChoice
  generators: [ModelChoice, ModelChoice]
  preregistrar: ModelChoice
  builder: ModelChoice
  skeptic: ModelChoice
  lateSkeptic: ModelChoice
  analyst: ModelChoice
  writer: ModelChoice
  review: LoopModels
}

const opus: ModelChoice = { provider: 'claude', model: 'claude-opus-5-5' }
const sol: ModelChoice = { provider: 'codex', model: 'gpt-6.2-sol' }

export const defaultResearchModels: ResearchModels = {
  intake: opus,
  surveyor: opus,
  generators: [opus, sol],
  preregistrar: opus,
  builder: opus,
  skeptic: opus,
  lateSkeptic: sol,
  analyst: opus,
  writer: opus,
  review: defaultModels,
}

export type ResearchInput = {
  runId: string
  /** The program, verbatim. */
  program: string
  /** The base commit of the notebook, and its branch. */
  base: string
  baseRef: string
  /** What is researched, for the report, for example a path and a branch. */
  source: string
  models: ResearchModels
  /** The models that the run accepts. Default: defaultAllowedModels. */
  allowedModels?: string[]
  /** At most this many surveyors or preregistrars (default 3), and units of a fan-out (default 32), at the same time. */
  parallel?: number
  /** The cost budget in USD before the intake. The cap that the user gives at intake replaces it. */
  budget?: number
  /** A budget of the current invocation, for example --budget on a resume. It replaces the budget, and the ledger does not record it. The intake cap replaces it. */
  budgetOverride?: number
}

/** What the platform supplies. The domain comes from the base commit. The egress host has the artifacts, the holdout lock and the secrets. */
export type ResearchDeps = {
  module: WebAssembly.Module
  ledger: Ledger
  files: Files
  store: AgentStore
  guides: Guides
  credentials: Credentials
  dispatch?: Contracts.RuntimeOptions['dispatch']
  /** USD per million tokens of each model, from MODEL_PRICES. Default: no prices. */
  prices?: Prices
  /** USD for each hour of each instance type of the compute meter, from MACHINE_PRICES. Default: no prices. */
  machinePrices?: MachinePrices
  channel: Channel
  /** The branches of the notebook. The run commits on a branch of its own, and pushes it only after the reproduction. */
  branches: Branches
  /** The notebook config at the base commit. */
  config: RepoConfig
  pulls: PullRequests
  /** The checks and tests of a branch, run in its worktree. */
  checker(branch: Branch): Checker
  /**
   * A machine on a new checkout of a commit, outside every branch worktree, for the calibration and the reproduction.
   * `key` names the step. A platform that resumes a step in a later call can give the same checkout for the same key.
   * The platform writes `files` into the new checkout, for example the units directory of merge.
   */
  cleanBox(commit: string, key: string, files?: InputFile[]): Promise<ResearchBox>
  /** Runs the code review loop on a commit of the run branch. */
  review(request: ReviewRequest): Promise<LoopResult>
  domain: ResearchDomain
  /** Private confirmation commands are available only on hosts with a persistent one-shot registry. */
  holdoutHost?: HoldoutHost
  egress: EgressHost
  /**
   * The platform pool: the units of a fan-out config and of the sweep, and the sweep fetches. A fan-out config or a sweep
   * config without them stops the run, unless research.placement puts its units on a lease.
   */
  scanBoxes?: ScanBoxes
  /** The lease providers of the platform, for research.placement (docs/specs/machines.md). */
  leases?: LeaseProviders
  /** The store of the sweep data files (RG3). A sweep config without it stops the run. */
  data?: DataStore
  /** The largest total size of the sweep merge inputs in bytes. Without it, no limit applies. */
  mergeLimit?: number
  /** With it, the run meters each domain command on a run box of this instance (null: the local machine). */
  compute?: { runBox: InstanceSpec | null }
  log(line: string): void
}

/**
 * A clean checkout with read access to its output files. Its ID stays the same only when the checkout stays.
 * `endedAt`: the end of the last command in ms since the epoch, when the box keeps it across a pause.
 */
type ResearchBox = Machine & { id: string; read(path: string): Promise<Uint8Array>; endedAt?(): number | undefined }

/** A frozen prereg as the ledger records it. */
export type Freeze = { hypothesis: string; version: number; path: string; sha256: string; commit: string }

export type ResearchStatus = 'ready' | 'blocked' | 'failed' | 'stopped'
export type ResearchResult = { status: ResearchStatus; branch: string | null; frozen: Freeze[]; pr: { number: number; url: string } | null; report: string }

const defaultParallel = 3
/** The cap that the intake question recommends when the run has no budget. */
const defaultCap = 25
const noCap = 'No cap'
const noneOption = 'None'
const approveOptions = ['Approve and freeze', 'Reject (write the reason)', 'Drop the hypothesis']
const heldOptions = ['Accept and continue', 'Stop the run']
const lockLines = (confirmation: boolean) => [
  '- The lock binds the agents only, not the commands of a box (RG1).',
  confirmation
    ? '- Provider web search is disabled for private confirmation. Only trusted host commands receive the external holdout.'
    : '- The lock does not bind web search, because web search runs at the provider (RG10).',
]
const frozenKey = 'frozen'
/** The cap of the intake answer, after the host applied it. Null is no cap. */
const capKey = 'cap'
type Cap = { usd: number | null }
type Parsed<T> = { value: T } | { error: string }

const choices = (models: ResearchModels) => [
  models.intake,
  models.surveyor,
  ...models.generators,
  models.preregistrar,
  models.builder,
  models.skeptic,
  models.lateSkeptic,
  models.analyst,
  models.writer,
]

/** Every model of the run, also of the review loop roles that do not run, because a budget needs a price for each. */
const researchModelIds = (models: ResearchModels): string[] => [...choices(models).map((choice) => choice.model), ...loopModelIds(models.review)]

export const researchProviders = (models: ResearchModels): Set<Provider> =>
  new Set([...choices(models).map((choice) => choice.provider), ...providersOf(models.review)])

function checkResearchModels(models: ResearchModels, allowed = defaultAllowedModels): void {
  const refused = [...new Set(choices(models).map((choice) => choice.model))].filter((model) => !allowed.includes(model))
  if (refused.length > 0) throw new StopError(`models outside the allowed list (${allowed.join(', ')}): ${refused.join(', ')}`)
  // A models file can give another count, so the host also checks the count at run time.
  const generators: ModelChoice[] = models.generators
  if (generators.length !== 2) throw new StopError(`the research run needs exactly two generators, not ${generators.length}`)
  if (generators[0]!.provider === generators[1]!.provider) throw new StopError(`the two generators must use two model families, but both use ${generators[0]!.provider}`)
  if (models.skeptic.provider === models.lateSkeptic.provider)
    throw new StopError(`the skeptic and the late skeptic must use two model families, but both use ${models.skeptic.provider}`)
  checkAllowedModels(models.review, allowed)
  checkFamilySwap(models.review)
}

type Finish = (status: ResearchStatus, note: string) => Promise<ResearchResult>

type ReportState = {
  input: ResearchInput
  confirmation: boolean
  parent?: string
  intake: ResearchIntake | null
  surveys: LensSurvey[]
  hypotheses: NumberedHypothesis[]
  picked: string[] | null
  branch: string | null
  frozen: Freeze[]
  /** The picked hypotheses that the user dropped at the approval. They get no freeze. */
  dropped: string[]
  analyses: Analysis[]
  /** The head that the run pushed last, or null before the push. */
  pushed: string | null
  pr: { number: number; url: string } | null
  reviews: Review[]
}

/**
 * The fan-out of one calibration round. `plan` and `fetch` hold artifact IDs for command output and data files.
 * `conflicts` holds each second result of a unit of the round.
 */
type FanOutRound = {
  plan: string
  fetch: string[]
  units: UnitsManifest['units']
  retries: number
  conflicts: UnitConflict[]
}

/**
 * One calibration round on a clean checkout. `known` and `inject` hold artifact IDs for command output and declared files.
 * `reads` holds the reads lists of known and inject, each null when the command did not give one. `fanout` is set
 * only for a fan-out config.
 */
type CalibrationRound = Partial<GatedCalibration> & {
  round: number
  head: string
  recall: number | null
  threshold: number
  known: string[]
  inject: string[]
  outputs: DomainOutputs
  reads: { known: string[] | null; inject: string[] | null }
  pass: boolean
  reason: string
  tail: string
  recallMiss?: true
  fanout?: FanOutRound
}

/** One analyze run on a clean checkout of `head`. `command` is the artifact ID of its output, `files` of each declared output file. */
type AnalysisRun = { round: number; head: string; pass: boolean; outputs: DomainOutputs; command: string; files: string[]; reason: string; tail: string }

/** One reproduce run of one prereg on a clean checkout of `head`. `artifact` is the artifact ID of its output. */
type Reproduction = { head: string; pass: boolean; mismatches: HashMismatch[]; missing: string[]; reason: string; artifact: string }

/** What the stages after the freeze record of one frozen prereg, for the next stages and the report. */
type Analysis = {
  freeze: Freeze
  builds: BuildLog[]
  retry?: ResearchDomain['config']['calibration_retry']
  handoff?: { calibration: CalibrationRound; reproduced: boolean }
  calibrations: CalibrationRound[]
  runs: AnalysisRun[]
  /** Stage 7, only for a sweep config. */
  sweep?: SweepResult & { head: string }
  confirmation?: Confirmation
  rounds: VetRound[]
  answers: HeldAnswer[]
  dossier: Dossier | null
  reproductions: Reproduction[]
}

/** A review pass. Its usage counts as extra spend of the run. */
type Review = { pass: boolean; head: string; final: string; branch: string; report: string; usage: RunUsage }

type Pending = { hypothesis: NumberedHypothesis; revision?: { round: number; reason: string } }

/**
 * The host freezes and commits a prereg only after the user approves it. Then each frozen prereg goes through the
 * analysis, the calibration and the vet by itself (stages 5 to 9). Stage 11 writes the dossiers, reproduces the outputs
 * on a clean checkout, and only then pushes the branch and opens the dossier PR with one review loop pass. Every step is
 * in the ledger, so the same run ID resumes without repeating finished steps.
 */
export async function research(input: ResearchInput, deps: ResearchDeps): Promise<ResearchResult> {
  const { ledger, domain } = deps
  const parents = input.program.split(/\r?\n/).filter(line => /^Sophon parent checkpoint [a-f0-9]{64}$/.test(line))
  if (parents.length > 1) throw new StopError('the research program has ambiguous parent checkpoints')
  const localRecord = domain.config.calibration_policy !== undefined || parents.length > 0
  const previous = ledger.get<ResearchInput>('input')
  if (previous && (previous.base !== input.base || previous.program !== input.program))
    throw new StopError('the program or base changed since this research run started. Start a new run and cite its parent record.')
  const { models } = input
  checkResearchModels(models, input.allowedModels)
  const missing = [...researchProviders(models)].filter((provider) => !deps.credentials[provider])
  if (missing.length > 0) throw new StopError(`no credential for ${missing.join(', ')}`)
  try {
    checkEgress(researchEgress(domain), deps.egress)
  } catch (error) {
    throw new StopError(errorMessage(error))
  }
  const sweeps = domain.config.sweep !== undefined
  await checkHoldout(deps)
  const pools = researchPools(domain.config, deps.scanBoxes, deps.leases ?? {})
  // Any plan can name a machine of the config (MD11), so each one needs a provider of this platform from the start.
  for (const [name, machine] of Object.entries(domain.config.machines ?? {}))
    if (!deps.leases?.[machine.provider])
      throw new StopError(`research.machines has ${name}, a ${machine.provider} lease, but this platform has no ${machine.provider} leases (MG1 of docs/specs/machines.md)`)
  if (fansOut(domain.config) && !pools.unit) throw new StopError('the research config has plan, fetch, unit and merge, but this platform gives no scan boxes for the units')
  if (sweeps && !deps.scanBoxes) throw new StopError('the research config has research.sweep, but this platform gives no scan boxes for the sweep')
  if (sweeps && deps.scanBoxes?.egress !== true)
    throw new StopError('the research config has research.sweep, but the scan boxes of this platform give no egress to the sweep fetches')
  if (sweeps && !deps.data) throw new StopError('the research config has research.sweep, but this platform gives no data store for the sweep files (SWEEP_DATA)')
  const prices = deps.prices ?? {}
  // After the intake, the recorded budget is the cap, so that a resume keeps the cap.
  const capped = ledger.get<Cap>(capKey)
  const recordedBudget = capped ? (capped.usd ?? undefined) : input.budget
  const checkPrices = () => checkPriced(researchModelIds(models), prices)
  if (resolveBudget(ledger, recordedBudget, input.budgetOverride) !== undefined) checkPrices()
  const state: ReportState = {
    input,
    confirmation: !!domain.config.confirmation,
    parent: parents[0],
    intake: null,
    surveys: [],
    hypotheses: [],
    picked: null,
    branch: null,
    frozen: [],
    dropped: [],
    analyses: [],
    pushed: null,
    pr: null,
    reviews: [],
  }
  // The standing answers of the notebook take every recommendation (D11).
  const recommend = deps.config.questions === 'recommended'
  // The review pass keeps its usage in its own ledger, so its rows count here as extra rows.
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
  openTrial(deps, input)
  ledger.put('input', recorded)
  // The setup is the environment of the run, not its research (RD12): it runs on each kind of machine before the first
  // turn. The input is in the ledger first, so that the run resumes after a fix of the setup.
  await step(ledger, `setup-check.${input.base}`, async () => {
    const inputs = () => deps.branches.view(input.base).then((tree) => treeInputs(tree, [domain.config.holdout]))
    const scan = sweeps && deps.scanBoxes ? { boxes: deps.scanBoxes, slot: `${input.runId}/setup-check`, inputs } : undefined
    // Probe isolation before any model turn even if this notebook needs no dependencies.
    const config = domain.config.confirmation && !deps.config.setup ? { ...deps.config, setup: 'true' } : deps.config
    await checkSetups(config, () => deps.cleanBox(input.base, 'setup-check'), scan)
    return true
  })
  const context: ResearchContext = {
    host: {
      module: deps.module,
      store: deps.store,
      ledger,
      credentials: deps.credentials,
      dispatch: deps.dispatch,
      egress: deps.egress,
      log: deps.log,
      beforeTurn: budget.check,
    },
    guides: deps.guides,
    domain,
    program: input.program,
    tree: await deps.branches.view(input.base),
  }
  const questions = asker(ledger, deps.channel, input.runId, deps.log, { recommend })
  const ask = async (batch: string, list: Question[]): Promise<Answer[]> => {
    await questions.post(batch, list)
    return questions.wait(batch)
  }
  // The ledger keeps an answer that does not parse, so the question goes again in a new batch.
  const askUntil = async <T>(batch: string, question: Question, answer: string, parse: (text: string) => Parsed<T>): Promise<T> => {
    for (let round = 2; ; round++) {
      const parsed = parse(answer)
      if ('value' in parsed) return parsed.value
      // Asking again would give the same recommendation.
      if (recommend) throw new StopError(`the recommendation of ${batch} is not a valid answer: ${parsed.error}`)
      deps.log(`the answer ${JSON.stringify(answer)} (${batch}): ${parsed.error}, asking again`)
      const [again] = await ask(`${batch}.${round}`, [{ ...question, id: 'Q1', why: `${parsed.error}.\n${question.why}` }])
      answer = again?.answer ?? ''
    }
  }
  const finish: Finish = async (status, note) => {
    const published = await publishProgress(status, note)
    const limit = budget.limit()
    const spent = limit === undefined ? undefined : { limit, spent: budget.spent() }
    const usage = usageSection([...usageOf(ledger).agents, ...state.reviews.map(reviewRow)], prices, spent, computeOf(ledger), deps.machinePrices)
    const report = renderReport(state, status, note, decisions(ledger), usage, published)
    deps.files.write('report.md', report)
    // A resumed run can end with another result. The PR then gets the new report, but never the same report again.
    if (state.pr && ledger.get('commented') !== report) {
      await deps.pulls.comment(state.pr.number, cutReport(report, `(cut: see report.md of run ${input.runId})`))
      ledger.put('commented', report)
    }
    ledger.put('result', { status, branch: state.branch, frozen: state.frozen, pr: state.pr })
    return { status, branch: state.branch, frozen: state.frozen, pr: state.pr, report }
  }

  const branchName = `factory/research-${input.runId}`
  const openBranch = () => {
    state.branch = branchName
    return deps.branches.branch(branchName, input.base)
  }

  /**
   * No run ends without a record that later runs read (RD10). A run with a frozen prereg pushes its branch and opens a
   * draft PR, also when it is blocked or failed. With research.records, the host writes the record of the run on a
   * branch of the current base, opens its PR, and merges it at once with the merge permission of the config. A failure
   * here goes into the report, and a resume tries again. Gives the lines of the report.
   */
  const publishProgress = async (status: ResearchStatus, note: string): Promise<string[]> => {
    const lines: string[] = []
    if (state.frozen.length > 0 && !state.pr) {
      try {
        const branch = await openBranch()
        const local = await branch.head()
        state.pushed = await step(ledger, `push.${local}`, () => deps.branches.push(branch))
        const body = progressBody(input, status, note)
        // The dossier PR of a later ready end is the same PR, and its step 'pr' writes the description of G7.
        state.pr = await step(ledger, 'progress-pr', () => deps.pulls.open({ head: branchName, title: state.intake?.title ?? input.runId, body }))
      } catch (error) {
        lines.push(`- The push of the run branch or its draft PR failed: ${oneLine(errorMessage(error))}. A resume tries again.`)
      }
    }
    const records = domain.config.records
    if (records === undefined && !localRecord) return lines
    const path = records === undefined ? 'record.md' : `${records}/${input.runId}.md`
    let opened: { pr: { number: number; url: string }; sha: string } | undefined
    try {
      // The end time is the time of the first end with this status and note, so that a resume with the same end writes
      // the same record.
      const endKey = `record.ended.${status}.${(await artifactId(new TextEncoder().encode(note))).slice(0, 12)}`
      const ended = ledger.get<string>(endKey) ?? new Date().toISOString()
      ledger.put(endKey, ended)
      const texts: Record<string, string> = {}
      if (state.frozen.length > 0) {
        const branch = await openBranch()
        for (const freeze of state.frozen) texts[freeze.path] = new TextDecoder().decode(await branch.tree.read(`/${freeze.path}`))
      }
      const text = renderRecord(state, status, note, ended, texts)
      if (localRecord) {
        deps.files.write('record.md', text)
        lines.push('- Local run record: record.md')
        if (state.analyses.some(item => item.calibrations.at(-1)?.outcome === 'negative'))
          lines.push('- Investigate the result with `node src/node/forks.ts init <path-to-record.md> <new-directory>`.')
      }
      if (records === undefined) return lines
      const id = (await artifactId(new TextEncoder().encode(text))).slice(0, 12)
      // A resume starts the record branch at the same commit. A platform can branch only from a commit that it viewed.
      const start = await step(ledger, `record.${id}.base`, () => deps.branches.remoteHead(input.baseRef))
      await deps.branches.view(start)
      opened = await step(ledger, `record.${id}`, async () => {
        const name = `${branchName}-record-${id}`
        const branch = await deps.branches.branch(name, start)
        let dir = ''
        for (const part of records.split('/')) await branch.tree.mkdir((dir = `${dir}/${part}`))
        await branch.tree.write(`/${path}`, new TextEncoder().encode(text))
        const before = await branch.head()
        await branch.commit(`agent-factory: the record of ${input.runId} (${status})`)
        // A commit adds no file that the .gitignore of the notebook ignores.
        if (!(await branch.changedFiles(before, await branch.head())).includes(path))
          throw new Error(`the commit has no ${path}, because the .gitignore of the notebook ignores it. Give research.records a directory that git does not ignore`)
        const sha = await deps.branches.push(branch)
        const body = `The record of research run \`${input.runId}\`, which ended ${status}. Later runs of this notebook read it (RD10 of the research spec).`
        return { pr: await deps.pulls.open({ head: name, title: `Record of research run ${input.runId}: ${status}`, body }), sha }
      })
      const { pr, sha } = opened
      // The PR changes only the record, so the host merges it with no review and no wait for CI (RD10).
      const method = deps.config.merge
      const merged = await step(ledger, `record.${id}.merge`, async (): Promise<MergeResult | null> => {
        if (method === undefined) return null
        await deps.pulls.ready(pr.number)
        return deps.pulls.merge(pr.number, { method, sha })
      })
      lines.push(
        merged?.merged
          ? `- Record: ${path}, merged into ${input.baseRef} with ${pr.url}`
          : `- Record: ${path}, in ${pr.url}, not merged: ${merged ? merged.reason : 'the config gives no merge permission'}`,
      )
    } catch (error) {
      const where = opened ? `, in ${opened.pr.url},` : ''
      lines.push(`- Record: ${path}${where} failed: ${oneLine(errorMessage(error))}. A resume tries again.`)
    }
    return lines
  }
  // A frozen prereg never changes. Each run compares the files on the run branch with the hashes in the ledger.
  state.frozen = ledger.get<Freeze[]>(frozenKey) ?? []
  if (state.frozen.length > 0) await checkFrozen(await openBranch(), state.frozen)

  // 0. Intake: no survey before the user confirms the program and sets the cost cap.
  const intook = await step(ledger, 'intake', () => researchIntake(context, 'intake', models.intake))
  state.intake = intook
  // Without a price for each model, a cap cannot work, so the question recommends no cap.
  const priced = researchModelIds(models).every((model) => model in prices)
  const notes = priced ? [] : ['MODEL_PRICES has no price for some models of this run, and a cap needs a price for each model.']
  const [confirm, capAsk] = hostQuestions(intook, priced ? (budget.limit() ?? defaultCap) : undefined, notes)
  const answers = await ask('intake', [...intook.questions, confirm, capAsk])
  if (route(asDevelopIntake(intook), answers).stop) return finish('stopped', 'You stopped the run at intake.')
  if (!capped) {
    const first = answers.find((answer) => answer.id === capAsk.id)?.answer ?? noCap
    const cap = await askUntil('cap', capAsk, first, (text) => parseCap(text, checkPrices))
    applyCap(ledger, cap)
    ledger.put(capKey, { usd: cap ?? null } satisfies Cap)
  }

  // 1. Survey: one surveyor for each lens.
  const parallel = input.parallel ?? defaultParallel
  state.surveys = await pool(domain.config.lenses.survey, parallel, (lens, index) => {
    const id = `survey.${index + 1}`
    return step(ledger, id, () => survey(context, id, models.surveyor, lens))
  })

  // 2. Generate: two generators on two model families, each with all the surveys. Then the host merges their lists.
  const lists = await Promise.all(
    models.generators.map((model, index) => {
      const id = `generate.${index + 1}`
      return step(ledger, id, () => generate(context, id, model, state.surveys))
    }),
  )
  state.hypotheses = await step(ledger, 'merge', async () => mergeHypotheses(lists.map((list) => list.hypotheses)))
  if (state.hypotheses.length === 0) return finish('stopped', 'The generators made no hypothesis, so the run asked no pick question.')

  // 3. Pick: no later agent reads a hypothesis that the user did not pick.
  const picked = await step(ledger, 'picked', async () => {
    const question = pickQuestion(state.hypotheses)
    const [pick] = await ask('pick', [question])
    return askUntil('pick', question, pick?.answer ?? noneOption, (text) => parsePicks(text, state.hypotheses))
  })
  state.picked = picked
  if (picked.length === 0) return finish('stopped', 'You picked no hypothesis, so the run stopped after stage 3.')

  // 4. Preregister: one offline preregistrar for each pick. A rejected prereg goes back to its agent with the reason.
  const branch = await openBranch()
  let pending: Pending[] = state.hypotheses.filter((hypothesis) => picked.includes(hypothesis.id)).map((hypothesis) => ({ hypothesis }))
  for (let round = 1; pending.length > 0; round++) {
    const drafts = await pool(pending, parallel, (item) =>
      step(ledger, `prereg.${item.hypothesis.id}.${round}`, () => preregister(context, models.preregistrar, item.hypothesis, state.surveys, item.revision)),
    )
    const approvals = await ask(`approve.${round}`, drafts.map(approveQuestion))
    const rejected: Pending[] = []
    for (const [index, draft] of drafts.entries()) {
      const answer = approvals[index]?.answer ?? ''
      if (drops(answer)) {
        state.dropped.push(pending[index]!.hypothesis.id)
        continue
      }
      if (!approves(answer)) {
        rejected.push({ hypothesis: pending[index]!.hypothesis, revision: { round, reason: answer === approveOptions[1] ? 'The user gave no reason.' : answer } })
        continue
      }
      const frozen = await step(ledger, `freeze.${draft.hypothesis}`, () => freeze(branch, draft, input.runId, context.tree))
      const list = ledger.get<Freeze[]>(frozenKey) ?? []
      if (!list.some((entry) => entry.path === frozen.path)) ledger.put(frozenKey, [...list, frozen])
      if (!state.frozen.some((entry) => entry.path === frozen.path)) state.frozen.push(frozen)
    }
    pending = rejected
  }
  if (state.frozen.length === 0) return finish('stopped', 'You dropped each picked hypothesis, so the run froze no prereg.')

  // 5 to 9: each frozen prereg by itself, in freeze order (decision 1).
  const active = profilesById(await step(ledger, 'profiles', async () => (await presentProfiles(async (path) => (await context.tree.stat(`/${path}`)) !== null)).map((profile) => profile.id)))
  const stages: Stages = { input, deps, context, branch, active, parallel, pools, ask, askUntil }
  for (const freeze of state.frozen) {
    const analysis: Analysis = { freeze, builds: [], calibrations: [], runs: [], rounds: [], answers: [], dossier: null, reproductions: [] }
    state.analyses.push(analysis)
    const end = await analyze(stages, analysis)
    if (end) return finish(end.status, end.note)
  }

  // Stage 7 needs the final code from every vet round. No vet agent consumes the candidate table.
  if (domain.config.sweep) {
    await checkFrozen(branch, state.frozen)
    const revision = await step(ledger, 'sweep-base', () => branch.head())
    // A later hypothesis may have changed an earlier detector input. Check every hypothesis
    // against the common revision before dispatching even the first sweep.
    if (domain.config.calibration_policy) {
      for (const analysis of state.analyses) {
        const prior = finalCalibration(analysis)
        if (prior.head === revision) continue
        const changed = await branch.touchedFiles(prior.head, revision)
        if (changed.length && needsRecalibration(prior.reads.known, prior.reads.inject, changed)) {
          const current = await calibrate(stages, analysis)
          if (!current.pass) return finish('blocked', `${calibrationLine(analysis.freeze.hypothesis, current)} before the sweep. ${notPushed}`)
          if (current.head !== revision || current.recall !== prior.recall || !sameOutputs(current.outputs, prior.outputs))
            return finish('blocked', `The calibration of ${analysis.freeze.hypothesis} changed after vetting. Start a new run before sweeping.`)
        }
      }
    }
    for (const analysis of state.analyses) {
      const { hypothesis } = analysis.freeze
      const swept = await step(ledger, `sweep.${hypothesis}`, async () => ({
        ...await sweep(stages, analysis, revision), head: revision,
      }))
      if (swept.head !== revision) return finish('blocked', `Sweep of ${hypothesis} has no matching input commit. Start a new run.`)
      if (swept.reason) return finish('blocked', `The sweep of ${hypothesis} failed: ${oneLine(swept.reason)}. ${notPushed}`)
      analysis.sweep = swept
    }
    const changed = await branch.touchedFiles(revision, await branch.head())
    if (changed.some(path => path.startsWith('analysis/'))) return finish('blocked', 'The analysis changed after the sweep. Start a new run.')
    if (domain.config.confirmation) {
      const dossiers = new Set(state.analyses.map(analysis => `dossier/${analysis.freeze.hypothesis}.md`))
      if (changed.some(path => !dossiers.has(path))) return finish('blocked', 'The notebook changed after the sweep. Start a new run.')
      try {
        const receipts = await confirmSelection(deps, input, context, parallel, state.analyses, revision)
        for (const [i, receipt] of receipts.entries()) state.analyses[i]!.confirmation = receipt
        const unresolved = receipts.find(item => item.outcome === 'inconsistent' || item.outcome === 'insufficient')
        if (unresolved) return finish('blocked', `Holdout of ${unresolved.hypothesis} was ${unresolved.outcome}. Preserve the result and register a new test separately.`)
      } catch (error) {
        if (error instanceof StopError) return finish('blocked', `Confirmation stopped. ${error.message}`)
        throw error
      }
    }
  }

  // 11. The dossiers. The frozen preregs must not change before a dossier cites them.
  await checkFrozen(branch, state.frozen)
  for (const analysis of state.analyses) {
    const { hypothesis } = analysis.freeze
    const task = { ...vetTask(branch, analysis), rounds: analysis.rounds, answers: analysis.answers, confirmation: analysis.confirmation }
    const dossier = await step(ledger, `writer.${hypothesis}`, () => writeDossier(context, models.writer, task))
    analysis.dossier = dossier
    try {
      await step(ledger, `dossier.${hypothesis}`, async () => {
        const outside = await outsidePaths(branch, (path) => path === `dossier/${hypothesis}.md`)
        if (outside.length > 0) throw new AnalysisScopeError(`Before the dossier of ${hypothesis}, the run branch has uncommitted changes: ${outside.join(', ')}. ${notPushed}`)
        await branch.tree.mkdir('/dossier')
        await branch.tree.write(`/dossier/${hypothesis}.md`, dossierBytes(analysis))
        await branch.commit(`agent-factory: dossier ${hypothesis} (${input.runId})`)
        return branch.head()
      })
    } catch (error) {
      if (error instanceof AnalysisScopeError) return finish('blocked', error.message)
      throw error
    }
  }
  const head = await branch.head()
  if (domain.config.confirmation) {
    // A resumed write step may have finished on a different checkout. Bind the review to the exact host-rendered bytes.
    const tree = await deps.branches.view(head)
    for (const analysis of state.analyses) {
      const bytes = await tree.read(`/dossier/${analysis.freeze.hypothesis}.md`).catch(() => null)
      if (!bytes || await artifactId(bytes) !== await artifactId(dossierBytes(analysis)))
        return finish('blocked', 'A confirmed dossier changed after the host wrote it. Preserve the frozen evidence.')
    }
  }
  if (!(await reproduce(stages, state.analyses, head))) return finish('blocked', `The reproduction on a clean checkout of ${head.slice(0, 12)} failed, so the PR stays draft. ${notPushed}`)

  // The push, the draft PR and one review loop pass on the analysis code.
  const publish = async () => {
    const local = await branch.head()
    state.pushed = await step(ledger, `push.${local}`, () => deps.branches.push(branch))
    return state.pushed
  }
  const at = await publish()
  state.pr = await step(ledger, 'pr', async () => {
    const body = prBody(input, state.analyses, decisions(ledger))
    // An earlier end of the run opened the PR with the progress body (RD10).
    const progress = ledger.get<{ result: { number: number; url: string } }>('step:progress-pr')?.result
    if (!progress) return deps.pulls.open({ head: branchName, title: intook.title, body })
    await deps.pulls.update(progress.number, { body })
    return progress
  })
  const pr = state.pr.number
  // The pass has no budget of its own (D23). Its spend counts in the budget notices of this run after it ends.
  const review = await step(ledger, 'review.1', async (): Promise<Review> => {
    const loop = await deps.review({ runId: `${input.runId}-review-1`, ask: reviewAsk(input, state.analyses), head: at, branch: branchName, full: false, pr })
    return { pass: loop.pass, head: at, final: loop.final, branch: loop.branch, report: loop.report, usage: loop.usage }
  })
  state.reviews.push(review)
  await budget.check()
  if (review.final !== review.head) {
    // The review can fix only the analysis code. prereg/ and dossier/ are host files, and the notebook outside analysis/ is the user's.
    const outside = (await branch.touchedFiles(review.head, review.final)).filter((path) => !path.startsWith('analysis/'))
    if (outside.length > 0)
      return finish('failed', `The review loop changed paths outside analysis/: ${outside.join(', ')}. The run did not merge its fixes, and the PR stays draft.`)
    await step(ledger, 'merge.review.1', async () => {
      await branch.merge(review.final, `agent-factory: review loop fixes (${input.runId})`)
      return branch.head()
    })
    const final = await publish()
    if (domain.config.sweep && (await branch.touchedFiles(at, final)).length > 0)
      return finish('failed', 'The review changed the analysis after the sweep. The table is stale. Start a new run. The PR stays draft.')
    for (const analysis of state.analyses) {
      const { hypothesis } = analysis.freeze
      const cited = finalCalibration(analysis)
      const calibration = await calibrate(stages, analysis)
      if (!calibration.pass) return finish('failed', `${calibrationLine(hypothesis, calibration)} after the review fixes. The PR stays draft.`)
      // The dossier cites the calibration before the review, and the host does not write the dossier again.
      if (calibration.recall !== cited.recall || !sameOutputs(calibration.outputs, cited.outputs))
        return finish('failed', `After the review fixes, the calibration of ${hypothesis} gives another known recall or other output hashes than dossier/${hypothesis}.md cites. The PR stays draft.`)
      const citedRun = finalAnalysis(analysis)
      const analyzed = await runAnalysis(stages, analysis)
      if (!analyzed.pass) return finish('failed', `${analysisLine(hypothesis, analyzed)} after the review fixes. The PR stays draft.`)
      if (!sameOutputs(analyzed.outputs, citedRun.outputs))
        return finish('failed', `After the review fixes, the analysis of ${hypothesis} gives other output hashes than dossier/${hypothesis}.md cites. The PR stays draft.`)
    }
    if (!(await reproduce(stages, state.analyses, final))) return finish('failed', `The reproduction on a clean checkout of ${final.slice(0, 12)} failed after the review fixes. The PR stays draft.`)
  }
  if (!review.pass) return finish('failed', 'The review loop did not pass. The PR stays draft.')
  if (domain.config.confirmation) {
    const final = await branch.head()
    if (final !== state.pushed || review.head !== at || at !== head || (await branch.touchedFiles(review.head, final)).length)
      return finish('failed', 'The reviewed dossier changed before confirmation. The PR stays draft.')
    try {
      await verifyConfirmation(deps, state.analyses.map(item => item.confirmation!), final)
    } catch (error) {
      if (error instanceof StopError) return finish('failed', `Confirmation failed after review. ${error.message} The PR stays draft.`)
      throw error
    }
  }
  await step(ledger, 'ready', async () => (await deps.pulls.ready(pr), true))
  return finish('ready', 'The dossiers are ready for your review. You merge.')
}

/** What the stages after the freeze share. */
type Stages = {
  input: ResearchInput
  deps: ResearchDeps
  context: ResearchContext
  branch: Branch
  active: Profile[]
  parallel: number
  /** The pools of the stage 6 units and of the stage 7 units. research() stops at the start when a config needs one and has none. */
  pools: ResearchPools
  ask(batch: string, list: Question[]): Promise<Answer[]>
  /** Asks the question again in a new batch until the answer parses. */
  askUntil<T>(batch: string, question: Question, answer: string, parse: (text: string) => Parsed<T>): Promise<T>
}

/** How the stages of one prereg end the run, or null when the prereg goes on to the dossier. */
type End = { status: ResearchStatus; note: string } | null

class AnalysisScopeError extends Error {}

/** Reject a symlink anywhere in a path, even a link that currently resolves inside the scope. */
async function regularFile(tree: Branch['tree'], path: string): Promise<boolean> {
  const parts = path.split('/')
  for (let i = 1; i <= parts.length; i++) {
    const name = '/' + parts.slice(0, i).join('/')
    const info = tree.lstat ? await tree.lstat(name) : await tree.stat(name)
    if (!info || info.kind === 'symlink' || (i === parts.length && info.kind !== 'file')) return false
  }
  return true
}

/** Detector notebooks must identify a writable implementation input to each failed gate. */
async function repairRefusal(deps: ResearchDeps, hypothesis: string, calibration: CalibrationRound): Promise<string | null> {
  const policy = deps.domain.config.calibration_policy
  if (!policy) return null
  if (calibration.outcome === 'incomplete') return 'The calibration is incomplete. Restore coverage before interpreting the result.'
  if (calibration.outcome !== 'negative') return 'The command or evidence check failed. Diagnose the operational problem before interpreting the result.'
  if (policy === 'frozen') return 'The detector is frozen. Keep the negative calibration and investigate the reasoning in a separate run.'
  const source = await deps.branches.view(calibration.head)
  for (const name of ['known', 'inject'] as const) {
    if (calibration.gates?.[name]?.status !== 'fail') continue
    let writable = false
    for (const path of calibration.reads[name] ?? []) {
      if (path.startsWith(`analysis/${hypothesis}/`) && !path.endsWith('/') &&
        !isProtected(deps.config, path) && await regularFile(source, path)) {
        writable = true
        break
      }
    }
    if (!writable) return `The failed ${name} gate declares no writable detector file under analysis/${hypothesis}/. Preserve this result.`
  }
  return null
}

/**
 * Leave the frozen notebook base intact. Only files added by this builder can be discarded.
 * The original head remains in the calibration record. A restart can finish a partial cleanup.
 */
async function cleanRetry(stages: Stages, analysis: Analysis, start: string, failed: string): Promise<string | null> {
  const { deps, branch } = stages
  const { hypothesis } = analysis.freeze
  const prefix = `analysis/${hypothesis}/`
  const keep = new Set(deps.domain.config.calibration_keep?.map(path => prefix + path))
  if (!keep.size) return 'missing calibration_keep'
  const key = `handoff.${hypothesis}`
  const plan = await step(deps.ledger, key, async () => {
    const paths = await branch.touchedFiles(start, failed)
    const discard = paths.filter(path => path.startsWith(prefix) && !keep.has(path))
    const base = await deps.branches.view(start)
    const source = await deps.branches.view(failed)
    for (const path of discard) {
      const existing = base.lstat ? await base.lstat('/' + path) : await base.stat('/' + path)
      if (isProtected(deps.config, path) || existing)
        return { discard, refusal: `cannot discard a protected or pre-existing file ${path}` }
    }
    const { reads } = finalCalibration(analysis)
    if (deps.domain.config.calibration_policy && discard.length && needsRecalibration(reads.known, reads.inject, discard))
      return { discard, refusal: 'the clean handoff would discard a possible calibration input' }
    for (const path of [...keep, ...discard])
      if (!await regularFile(source, path)) return { discard, refusal: `missing or unsafe handoff path /${path}` }
    return { discard, refusal: null }
  })
  if (plan.refusal) return plan.refusal
  const refusal = await step(deps.ledger, key + '.apply', async () => {
    const pending = await branch.pending()
    if (pending.changed.length || pending.removed.some(path => !plan.discard.includes(path))) return 'unexpected pending files'
    const head = await branch.head()
    if (head !== failed) {
      const current = await deps.branches.view(head)
      for (const path of await branch.touchedFiles(failed, head)) {
        if (!plan.discard.includes(path) || await current.stat('/' + path)) return 'the branch moved outside the handoff'
      }
    }
    const tree = guard(branch.tree, path => isProtected(deps.config, path))
    for (const path of plan.discard) {
      const name = '/' + path
      const info = tree.lstat ? await tree.lstat(name) : await tree.stat(name)
      if (info && info.kind !== 'file') return `unexpected file type at ${path}`
      if (info) await tree.remove(name)
    }
    await branch.commit(`agent-factory: clean calibration retry of ${hypothesis}`)
    return null
  })
  if (refusal) return refusal
  // Replay the same prereg and incumbent implementation before a new builder has a chance to change either result.
  const original = finalCalibration(analysis)
  const reduced = await calibrate(stages, analysis, true)
  const reproduced = reduced.pass === original.pass && reduced.outcome === original.outcome &&
    reduced.recallMiss === original.recallMiss && reduced.recall === original.recall && reduced.threshold === original.threshold &&
    sameOutputs(reduced.outputs, original.outputs) &&
    (['known', 'inject'] as const).every(name => reduced.gates?.[name]?.status === original.gates?.[name]?.status) &&
    ![original, reduced].some(item => item.fanout?.conflicts.length || item.fanout?.units.some(unit => unit.status === 'failed'))
  analysis.handoff = { calibration: reduced, reproduced }
  if (!reproduced) return 'the reduced checkout did not reproduce the original failed calibration and its output hashes'
  return null
}

/** Stages 5 to 9 of one frozen prereg: the build, the calibration with one fix round, the analysis with one fix round, and two vet rounds. */
async function analyze(stages: Stages, analysis: Analysis): Promise<End> {
  const { input, deps, context, branch } = stages
  const { ledger } = deps
  const { hypothesis } = analysis.freeze
  const start = await step(ledger, `start.${hypothesis}`, () => branch.head())
  // A later analysis fix uses the session that made the calibrated code. Replay takes the same path.
  const build = async (key: string, failure?: BuildFailure): Promise<End> => {
    const log = await step(ledger, key, () =>
      buildAnalysis(context, {
        fresh: analysis.retry !== undefined && analysis.retry !== 'resume',
        model: input.models.builder,
        branch,
        prereg: analysis.freeze,
        config: deps.config,
        active: stages.active,
        checker: deps.checker(branch),
        base: start,
        ...(failure ? { failure } : {}),
      }),
    )
    analysis.builds.push(log)
    return log.blocked.trim() ? { status: 'blocked', note: `The analysis of ${hypothesis} is blocked: ${log.blocked.trim()}` } : null
  }
  // 5 and 6. Only a repairable first calibration can go back to the builder.
  const built = await build(`build.${hypothesis}`)
  if (built) return built
  let calibration = await calibrate(stages, analysis)
  if (!calibration.pass) {
    const refusal = await repairRefusal(deps, hypothesis, calibration)
    if (refusal) return { status: 'blocked', note: `${calibrationLine(hypothesis, calibration)}. ${refusal} ${notPushed}` }
    const eligible = deps.domain.config.calibration_trial && calibration.round === 1 && calibration.outcome === 'negative' &&
      calibration.recallMiss && calibration.gates?.known?.status === 'fail' && calibration.gates.inject?.status === 'pass'
    const retry = eligible ? await assignTrial(deps, {
      hypothesis, prereg: analysis.freeze.sha256, head: calibration.head, recall: calibration.recall!, threshold: calibration.threshold,
    }) : calibration.recallMiss || calibration.outcome === 'negative' ? deps.domain.config.calibration_retry ?? 'resume' : 'resume'
    analysis.retry = retry
    if (retry === 'clean') {
      const refusal = await cleanRetry(stages, analysis, start, calibration.head)
      if (refusal) {
        endTrial(deps, hypothesis, refusal)
        return { status: 'blocked', note: `Clean retry of ${hypothesis}: ${refusal}` }
      }
    }
    const metrics = retry === 'metrics' || retry === 'clean'
    const fixed = await build(`build.${hypothesis}.fix-1`, {
      step: 'calibration',
      round: calibration.round,
      reason: metrics && !calibration.gates ? `Known recall ${calibration.recall}. Required recall ${calibration.threshold}.` : calibration.reason,
      tail: metrics ? null : calibration.tail,
    })
    if (fixed) {
      endTrial(deps, hypothesis, fixed.note)
      return fixed
    }
    calibration = await calibrate(stages, analysis)
    endTrial(deps, hypothesis, calibration.reason, calibration)
    if (!calibration.pass) return { status: 'blocked', note: `${calibrationLine(hypothesis, calibration)}. ${notPushed}` }
  }
  // The analysis on a new clean checkout. A failed first analysis goes back to the builder one time, apart from the
  // calibration rounds. The calibration runs again when reads are missing or match the fix paths.
  let analyzed = await runAnalysis(stages, analysis)
  if (!analyzed.pass) {
    const { reads } = finalCalibration(analysis)
    const fixed = await build(`build.${hypothesis}.analysis-fix-1`, { step: 'analysis', round: analyzed.round, reason: analyzed.reason, tail: analyzed.tail })
    if (fixed) return fixed
    // A step, so that a resume takes the same decision after the branch moved on.
    const again = await step(ledger, `recalibrate.${hypothesis}.analysis-fix-1`, async () =>
      needsRecalibration(reads.known, reads.inject, await branch.touchedFiles(analyzed.head, await branch.head())),
    )
    if (again) {
      calibration = await calibrate(stages, analysis)
      if (!calibration.pass) return { status: 'blocked', note: `${calibrationLine(hypothesis, calibration)} after the analysis fix. ${notPushed}` }
    }
    analyzed = await runAnalysis(stages, analysis)
    if (!analyzed.pass) return { status: 'blocked', note: `${analysisLine(hypothesis, analyzed)}. ${notPushed}` }
  }

  // 9. The skeptics, then the late skeptics. The analyst answers each round that has objections.
  for (const round of [1, 2] as const) {
    const vetted = await step(ledger, `vet.${hypothesis}.${round}`, () => vet(stages, analysis, round))
    analysis.rounds.push(vetted.round)
    if (vetted.changed) {
      try {
        await step(ledger, `commit.${hypothesis}.${round}`, async () => {
          const outside = await outsidePaths(branch, (path) => path.startsWith(`analysis/${hypothesis}/`))
          if (outside.length > 0) throw new AnalysisScopeError(`After the analyst round ${round} of ${hypothesis}, changes outside analysis/${hypothesis}/ are uncommitted: ${outside.join(', ')}. ${notPushed}`)
          await branch.commit(`agent-factory: analyst changes to ${hypothesis}, round ${round} (${input.runId})`)
          return branch.head()
        })
      } catch (error) {
        if (error instanceof AnalysisScopeError) return { status: 'blocked', note: error.message }
        throw error
      }
      // Only the analysis runs again when known and inject declare reads outside analysis/<id>/.
      const { reads } = finalCalibration(analysis)
      if (needsRecalibration(reads.known, reads.inject, [`analysis/${hypothesis}/`])) {
        calibration = await calibrate(stages, analysis)
        if (!calibration.pass) return { status: 'blocked', note: `${calibrationLine(hypothesis, calibration)} after the analyst changes. ${notPushed}` }
      }
      analyzed = await runAnalysis(stages, analysis)
      if (!analyzed.pass) return { status: 'blocked', note: `${analysisLine(hypothesis, analyzed)} after the analyst changes. ${notPushed}` }
    }
    const held = await hold(stages, analysis, round)
    if (held) return held
  }
  return null
}

/** One vet round: one skeptic for each skeptic lens, then the analyst when there are objections. */
async function vet(stages: Stages, analysis: Analysis, round: 1 | 2): Promise<{ round: VetRound; changed: boolean }> {
  const { input, deps, context, branch } = stages
  const { hypothesis } = analysis.freeze
  const task = vetTask(branch, analysis)
  const lists = await pool(deps.domain.config.lenses.skeptic, stages.parallel, (lens, index) => {
    const id = `${round === 1 ? 'skeptic' : 'late-skeptic'}.${hypothesis}.${index + 1}`
    return step(deps.ledger, id, async () => {
      const submitted =
        round === 1
          ? await skeptic(context, id, input.models.skeptic, { ...task, lens })
          : await lateSkeptic(context, id, input.models.lateSkeptic, { ...task, lens, first: analysis.rounds[0]! })
      return submitted.objections
    })
  })
  const objections = numberObjections(lists, round)
  if (objections.length === 0) return { round: { objections, responses: null }, changed: false }
  const answered = await step(deps.ledger, `analyst.${hypothesis}.${round}`, () => analyst(context, input.models.analyst, { ...task, config: deps.config, round, objections }))
  return { round: { objections, responses: answered.responses }, changed: answered.changed }
}

const severe = (objection: Objection) => objection.severity === 'critical' || objection.severity === 'high'
const accepts = (answer: string) => answer === heldOptions[0] || /^\s*accept\b/i.test(answer)
const stopsRun = (answer: string) => answer === heldOptions[1] || /^\s*stop\b/i.test(answer)
const parseHeld = (answer: string): Parsed<string> =>
  accepts(answer) || stopsRun(answer) ? { value: answer } : { error: `the answer chooses neither "${heldOptions[0]}" nor "${heldOptions[1]}"` }

/** Asks the user about each conceded critical or high objection of the round, in one batch. One stop ends the run. */
async function hold(stages: Stages, analysis: Analysis, round: 1 | 2): Promise<End> {
  const { hypothesis } = analysis.freeze
  const vetted = analysis.rounds[round - 1]!
  const held = conceded([vetted]).filter((entry) => severe(entry.objection))
  if (held.length === 0) return null
  const batch = `held.${hypothesis}.${round}`
  const answers = await step(stages.deps.ledger, batch, async (): Promise<HeldAnswer[]> => {
    const questions = held.map((entry, index) => heldQuestion(hypothesis, entry.objection, entry.reason, index))
    const replies = await stages.ask(batch, questions)
    const received = held.map((entry, index) => ({ objection: entry.objection.id, answer: replies[index]?.answer ?? '' }))
    if (received.some((reply) => stopsRun(reply.answer))) return received.filter((reply) => 'value' in parseHeld(reply.answer))
    const checked: HeldAnswer[] = []
    for (const [index, entry] of held.entries()) {
      const answer = await stages.askUntil(`${batch}.${entry.objection.id}`, questions[index]!, replies[index]?.answer ?? '', parseHeld)
      checked.push({ objection: entry.objection.id, answer })
      if (stopsRun(answer)) return checked
    }
    return checked
  })
  analysis.answers.push(...answers)
  const stopped = answers.filter((answer) => stopsRun(answer.answer)).map((answer) => answer.objection)
  return stopped.length > 0 ? { status: 'stopped', note: `You stopped the run at the conceded objections ${stopped.join(', ')} of ${hypothesis}, before the dossier.` } : null
}

function heldQuestion(hypothesis: string, objection: Objection, reason: string, index: number): Question {
  return {
    id: `Q${index + 1}`,
    question: `The analyst conceded ${objection.id} (${objection.severity}) on ${hypothesis}: ${objection.title}. Accept the concession and continue to the dossier, or stop the run?`,
    why: [
      `Location: ${objection.location}`,
      `Evidence: ${objection.evidence}`,
      `Impact: ${objection.impact}`,
      `Reason of the analyst: ${reason.trim()}`,
      'The dossier shows the concession with your answer.',
    ].join('\n'),
    options: heldOptions,
    recommendation: heldOptions[0]!,
    level: 'user',
    rule: 'decision',
  }
}

const summary = (calibration: CalibrationRound): CalibrationSummary => ({
  round: calibration.round,
  recall: calibration.recall ?? 0,
  threshold: calibration.threshold,
  known: calibration.known,
  inject: calibration.inject,
  outputs: calibration.outputs,
})

/** The last calibration round. The stages give it to an agent only after it passed. */
const finalCalibration = (analysis: Analysis): CalibrationRound => analysis.calibrations.at(-1)!

/** The last analysis run. As with the calibration, the stages give it to an agent only after it passed. */
const finalAnalysis = (analysis: Analysis): AnalysisRun => analysis.runs.at(-1)!

/** What each vet agent and the writer read of one hypothesis. */
const vetTask = (branch: Branch, analysis: Analysis) => {
  const { round, command, outputs } = finalAnalysis(analysis)
  return { branch, prereg: analysis.freeze, calibration: summary(finalCalibration(analysis)), analysis: { round, command, outputs } }
}

const oneLine = (text: string) => text.trim().replace(/\s*\n\s*/g, '; ')

const notPushed = 'The branch and a draft PR keep the work of the run, and its record tells a later run where to go on (RD10).'

const sameOutputs = (a: DomainOutputs, b: DomainOutputs) => Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([path, sha]) => b[path] === sha)

/** The uncommitted paths that `allowed` rejects. A host commit takes all uncommitted changes. */
async function outsidePaths(branch: Branch, allowed: (path: string) => boolean): Promise<string[]> {
  const pending = await branch.pending()
  return [...pending.changed, ...pending.removed].filter((path) => !allowed(path))
}

const calibrationLine = (hypothesis: string, calibration: CalibrationRound) =>
  `Calibration round ${calibration.round} of ${hypothesis} failed (known recall ${calibration.recall ?? 'none'}, threshold ${calibration.threshold}): ${oneLine(calibration.reason)}`

const analysisLine = (hypothesis: string, run: AnalysisRun) => `Analysis round ${run.round} of ${hypothesis} failed: ${oneLine(run.reason)}`

/** Keeps the output of a command in the run store. */
function keep(deps: ResearchDeps, run: { name: string; command: string; output: string }, hypothesis: string, round: number): Promise<string> {
  const labels = { hypothesis, command: run.name, round: String(round) }
  return deps.egress.artifacts.put(new TextEncoder().encode(run.output), { source: { command: run.command }, media_type: 'text/plain', labels })
}

/** Keeps each declared output file of a command. `problem` names the first file that is missing or has another hash. */
async function keepFiles(
  deps: ResearchDeps,
  box: ResearchBox,
  run: { name: string; command: string },
  outputs: DomainOutputs,
  hypothesis: string,
  round: number,
  inspect?: (path: string, bytes: Uint8Array) => void,
): Promise<{ artifacts: string[]; problem: string | null }> {
  const artifacts: string[] = []
  for (const [path, hash] of Object.entries(outputs)) {
    try {
      const bytes = await box.read(path)
      if ((await artifactId(bytes)) !== hash) throw new Error(`the file does not match SHA-256 ${hash}`)
      artifacts.push(await deps.egress.artifacts.put(bytes, {
        source: { command: run.command },
        media_type: 'application/octet-stream',
        labels: { hypothesis, command: run.name, round: String(round), path },
      }))
      inspect?.(path, bytes)
    } catch (error) {
      return { artifacts, problem: `${run.name} output ${path}: ${errorMessage(error)}` }
    }
  }
  return { artifacts, problem: null }
}

type Kept = { run: DomainRun; artifacts: string[]; gate?: GateEvidence }

/** Keeps the output and each declared output file before another command can replace or remove them. */
async function keepOutputs(deps: ResearchDeps, box: ResearchBox, run: DomainRun, freeze: Freeze, round: number, threshold?: number): Promise<Kept> {
  const { hypothesis } = freeze
  const output = await keep(deps, run, hypothesis, round)
  let gate: GateEvidence | undefined
  const files = await keepFiles(deps, box, run, run.json?.outputs ?? {}, hypothesis, round, (path, bytes) => {
    if (path === run.json?.gate?.result && threshold !== undefined) gate = gateEvidence(run, bytes, freeze.sha256, threshold)
  })
  const artifacts = [output, ...files.artifacts]
  return files.problem === null ? { run, artifacts, ...(gate ? { gate } : {}) } : { run: { ...run, json: null, problem: files.problem }, artifacts }
}

/** The serial commands and fan-out merge use the same checks and produce the same receipts. */
function finishCalibration(
  deps: ResearchDeps,
  round: number,
  head: string,
  threshold: number,
  known: Kept,
  inject: Kept,
  fanout?: FanOutRound,
): CalibrationRound {
  const gates = { known: known.gate, inject: inject.gate }
  const incomplete = fanout && (fanout.conflicts.length || fanout.units.some(unit => unit.status === 'failed'))
    ? 'the calibration plan has failed or conflicting units' : undefined
  const evidence = deps.domain.config.calibration_policy ? { gates, incomplete } : undefined
  const verdict = calibrationVerdict(known.run, inject.run, threshold, evidence)
  return {
    round,
    head,
    recall: verdict.recall,
    threshold,
    known: known.artifacts,
    inject: inject.artifacts,
    outputs: verdict.outputs,
    reads: { known: known.run.json?.reads ?? null, inject: inject.run.json?.reads ?? null },
    ...(verdict.pass ? { pass: true, reason: '', tail: '' } : { pass: false, reason: verdict.reason, tail: verdict.tail, recallMiss: verdict.recallMiss }),
    ...(verdict.outcome ? { outcome: verdict.outcome, gates: verdict.gates } : {}),
    ...(fanout ? { fanout } : {}),
  }
}

/** Logs and posts a budget notice. The notice only informs, and the run log has it, so a failed post does not stop the run. */
async function postNotice(deps: ResearchDeps, runId: string, notice: string): Promise<void> {
  deps.log(`budget notice: ${notice}`)
  try {
    await deps.channel.notice?.(runId, notice)
  } catch (error) {
    deps.log(`budget notice failed: ${errorMessage(error)}`)
  }
}

/**
 * Runs a command on a run box under a compute entry of `step` and the box copy, when the platform meters run boxes. A
 * planned stop or a pause keeps the entry open, because the next call on the same copy continues the same job. A
 * ServiceUnavailable ends the entry: the command ended, and the run waits before it runs the command again. A new
 * copy runs the command again, so it gets a new entry, and the open entry of the earlier copy ends. The entry ends at
 * the end of the job when the box keeps it, so that the time of a pause after the job does not count.
 */
async function metered<T>(deps: ResearchDeps, step: string, box: Pick<ResearchBox, 'id' | 'endedAt'>, run: () => Promise<T>): Promise<T> {
  if (!deps.compute) return run()
  const key = `${step}.${box.id}`
  const lastKey = `metered:${step}`
  const last = deps.ledger.get<string>(lastKey)
  if (last !== undefined && last !== key) finishCompute(deps.ledger, last)
  deps.ledger.put(lastKey, key)
  startCompute(deps.ledger, key, step, deps.compute.runBox)
  let result: T
  try {
    result = await run()
  } catch (error) {
    if (!(error instanceof PlannedStop || error instanceof PausedError) || error instanceof ServiceUnavailable) finishCompute(deps.ledger, key)
    throw error
  }
  // The clock of the box is not the clock of the host, so the end is never after this call.
  finishCompute(deps.ledger, key, Math.min(Date.now(), box.endedAt?.() ?? Date.now()))
  return result
}

/**
 * Stage 6: known and inject on a clean checkout of the run branch head, gated on the threshold of the frozen prereg
 * (decision 2). The output files of the commands stay out of the run branch, so no host commit and no builder takes them.
 */
async function calibrate(stages: Stages, analysis: Analysis, handoff = false): Promise<CalibrationRound> {
  const { deps, branch } = stages
  const { hypothesis, path } = analysis.freeze
  // The handoff has its own command and unit meters. It does not count as an attempted fix.
  const round = handoff ? 0 : analysis.calibrations.length + 1
  const key = handoff ? `handoff.${hypothesis}.verify` : `calibrate.${hypothesis}.${round}`
  const calibration = await step(deps.ledger, key, async (): Promise<CalibrationRound> => {
    const bytes = await branch.tree.read(`/${path}`)
    if (await artifactId(bytes) !== analysis.freeze.sha256) throw new StopError(`the frozen prereg ${path} changed before calibration`)
    const threshold = preregThreshold(new TextDecoder().decode(bytes))
    const head = await branch.head()
    if (fansOut(deps.domain.config)) return fanOutRound(stages, analysis, { key, round, head, threshold })
    const box = await deps.cleanBox(head, key)
    // A new copy runs known again. Reuse its snapshot only on that copy, because inject can change its files.
    const knownRun = await metered(deps, `${key}.known`, box, () => runDomainCommand(deps.config, box, 'known', path))
    const knownId = await artifactId(new TextEncoder().encode(JSON.stringify(knownRun)))
    const known = await step(deps.ledger, `${key}.known.${box.id}.${knownId}`, async () => keepOutputs(deps, box, knownRun, analysis.freeze, round, threshold))
    const injectRun = await metered(deps, `${key}.inject`, box, () => runDomainCommand(deps.config, box, 'inject', path))
    const inject = await keepOutputs(deps, box, injectRun, analysis.freeze, round, threshold)
    return finishCalibration(deps, round, head, threshold, known, inject)
  })
  if (!handoff) analysis.calibrations.push(calibration)
  return calibration
}

/**
 * Stage 7 for one frozen prereg at `head`: the fetches on the scan boxes with egress, the units on the pool of
 * research.placement.sweep, and the data files in the data store (RG3).
 */
function sweep(stages: Stages, analysis: Analysis, head: string): Promise<SweepResult> {
  const { deps, input, context } = stages
  const { hypothesis, path, sha256 } = analysis.freeze
  // research() stops at the start when a sweep config has no scan boxes with egress, no unit pool or no data store.
  const boxes = deps.scanBoxes!
  let commitFiles: Promise<InputFile[]> | undefined
  return runSweep({
    ledger: deps.ledger,
    config: deps.config,
    boxes,
    // A plan that names a machine runs its units on that machine (section 2.1 of docs/specs/machines.md).
    unitPool: (machine) => (machine === undefined ? stages.pools.sweep! : stages.pools.machine(machine)),
    store: deps.data!,
    artifacts: deps.egress.artifacts,
    runId: input.runId,
    commit: head,
    prereg: { hypothesis, path, sha256 },
    holdoutTargets: deps.domain.holdout.targets,
    holdoutFile: deps.domain.config.holdout,
    parallel: input.parallel ?? defaultUnitParallel,
    mergeLimit: deps.mergeLimit,
    cleanBox: (key, files) => deps.cleanBox(head, key, files),
    files: () => (commitFiles ??= deps.branches.view(head).then((tree) => treeInputs(tree, [deps.domain.config.holdout]))),
    check: async () => {
      await context.host.beforeTurn?.()
    },
    notice: (seconds, units, machine) =>
      postNotice(deps, input.runId, `The sweep plan of ${hypothesis} has ${units} units of ${seconds} expected seconds${machine === undefined ? '' : ` on ${machine}`}.`),
    meter: (name, box, run) => metered(deps, name, box, run),
    log: deps.log,
  })
}

/** The plan and the fetched data of one fan-out round. `reason` and `tail` are set when plan or a fetch failed. */
type Planned = { plan: string; fetch: string[]; fetched: Record<string, DomainOutputs>; units: PlanUnit[]; machine?: string; reason: string; tail: string }

/**
 * Stage 6 of a fan-out config: plan and fetch on one clean checkout, the units on the scan boxes, then merge on a new
 * clean checkout with the fetch outputs at their paths and the units directory. A fetch output that merge cannot get
 * (fetchCollision) fails the round. A scan box never gets the holdout file or a holdout target (RG1).
 */
async function fanOutRound(stages: Stages, analysis: Analysis, at: { key: string; round: number; head: string; threshold: number }): Promise<CalibrationRound> {
  const { deps, input } = stages
  const { ledger } = deps
  const { key, round, head, threshold } = at
  const { hypothesis, path, sha256 } = analysis.freeze

  const planned = await step(ledger, `${key}.plan`, async (): Promise<Planned> => {
    const box = await deps.cleanBox(head, `${key}.plan`)
    const planRun = await metered(deps, `${key}.plan`, box, () => runPlan(deps.config, box, path))
    const plan = await keep(deps, planRun, hypothesis, round)
    if (planRun.problem !== null) return { plan, fetch: [], fetched: {}, units: [], reason: planRun.problem, tail: planRun.tail }
    const refused = holdoutRefusal(planRun.json.targets, deps.domain.holdout.targets)
    if (refused !== null) return { plan, fetch: [], fetched: {}, units: [], reason: refused, tail: '' }
    // A machine that the platform cannot give fails the round before a fetch.
    const pool = planRun.json.machine === undefined ? null : stages.pools.machine(planRun.json.machine)
    if (typeof pool === 'string') return { plan, fetch: [], fetched: {}, units: [], reason: `plan: ${pool}`, tail: '' }
    const fetch: string[] = []
    const fetched: Record<string, DomainOutputs> = {}
    for (const target of planRun.json.targets) {
      const fetchRun = await metered(deps, `${key}.fetch.${target}`, box, () => runFetch(deps.config, box, path, target))
      fetch.push(await keep(deps, fetchRun, hypothesis, round))
      if (fetchRun.problem !== null) return { plan, fetch, fetched, units: [], reason: `fetch ${target}: ${fetchRun.problem}`, tail: fetchRun.tail }
      const files = await keepFiles(deps, box, fetchRun, fetchRun.json.outputs, hypothesis, round)
      fetch.push(...files.artifacts)
      if (files.problem !== null) return { plan, fetch, fetched, units: [], reason: `fetch ${target}: ${files.problem}`, tail: '' }
      fetched[target] = fetchRun.json.outputs
    }
    const { units } = planRun.json
    const seconds = units.reduce((sum, unit) => sum + unit.expected_seconds, 0)
    const machine = planRun.json.machine
    const on = machine === undefined ? '' : ` on ${machine}`
    await postNotice(deps, input.runId, `The plan of ${hypothesis}, calibration round ${round}, has ${units.length} units of ${seconds} expected seconds${on}.`)
    return { plan, fetch, fetched, units, ...(machine === undefined ? {} : { machine }), reason: '', tail: '' }
  })
  const fanout: FanOutRound = { plan: planned.plan, fetch: planned.fetch, units: [], retries: 0, conflicts: [] }
  const failed = (reason: string, tail: string): CalibrationRound =>
    ({ round, head, recall: null, threshold, known: [], inject: [], outputs: {}, reads: { known: null, inject: null }, pass: false, reason, tail, fanout,
      ...(deps.domain.config.calibration_policy ? { outcome: 'error', gates: {} } : {}) })
  if (planned.reason) return failed(planned.reason, planned.tail)
  // research() stops at the start when a fan-out config has no pool for its units. A machine that the plan names can
  // be one that this platform does not have: then the round fails.
  const boxes = planned.machine === undefined ? stages.pools.unit! : stages.pools.machine(planned.machine)
  if (typeof boxes === 'string') return failed(`plan: ${boxes}`, '')
  let commitFiles: Promise<InputFile[]> | undefined
  const files = () => (commitFiles ??= deps.branches.view(head).then((tree) => treeInputs(tree, [deps.domain.config.holdout])))
  const prereg = { hypothesis, path, sha256 }
  let results: UnitResult[]
  try {
    results = await runUnits(planned.units, {
      ledger,
      boxes,
      artifacts: deps.egress.artifacts,
      config: deps.config,
      runId: input.runId,
      commit: head,
      prereg,
      round,
      parallel: input.parallel ?? defaultUnitParallel,
      inputs: unitInputs(files, planned.fetched, deps.egress.artifacts),
      log: deps.log,
    })
  } finally {
    await boxes.release?.()
  }
  const keys = new Set(planned.units.map((unit) => unitKey({ commit: head, prereg }, unit.id)))
  fanout.units = unitsManifest(results).units
  fanout.retries = results.reduce((sum, result) => sum + Math.max(0, result.attempts - 1), 0)
  fanout.conflicts = unitConflicts(ledger).filter((conflict) => keys.has(conflict.key))
  const collision = fetchCollision(planned.fetched, [...(await files()).map((file) => file.path), deps.domain.config.holdout, path])
  if (collision !== null) return failed(`merge: ${collision}`, '')
  const box = await deps.cleanBox(head, `${key}.merge`, [...(await fetchedFiles(planned.fetched, deps.egress.artifacts)), ...(await unitsFiles(results, deps.egress.artifacts))])
  const merged = await metered(deps, `${key}.merge`, box, () => runMerge(deps.config, box, path, unitsDir))
  const known = await keepOutputs(deps, box, merged.known, analysis.freeze, round, threshold)
  const inject = await keepOutputs(deps, box, merged.inject, analysis.freeze, round, threshold)
  return finishCalibration(deps, round, head, threshold, known, inject, fanout)
}

/**
 * Stage 6: analyze on a new clean checkout of the run branch head, after a calibration passed. Its outputs must not
 * give another hash for a path of the final calibration. As with the calibration, no output file goes on the run branch.
 */
async function runAnalysis(stages: Stages, analysis: Analysis): Promise<AnalysisRun> {
  const { deps, branch } = stages
  const { hypothesis, path } = analysis.freeze
  const round = analysis.runs.length + 1
  const key = `analysis.${hypothesis}.${round}`
  const run = await step(deps.ledger, key, async (): Promise<AnalysisRun> => {
    const head = await branch.head()
    const box = await deps.cleanBox(head, key)
    const analyzeRun = await metered(deps, `${key}.analyze`, box, () => runDomainCommand(deps.config, box, 'analyze', path, hypothesis))
    const kept = await keepOutputs(deps, box, analyzeRun, analysis.freeze, round)
    const verdict = analysisVerdict(kept.run, finalCalibration(analysis).outputs)
    const [command = '', ...files] = kept.artifacts
    return {
      round,
      head,
      outputs: verdict.outputs,
      command,
      files,
      ...(verdict.pass ? { pass: true, reason: '', tail: '' } : { pass: false, reason: verdict.reason, tail: verdict.tail }),
    }
  })
  analysis.runs.push(run)
  return run
}

/**
 * Stage 11: reproduce of each prereg on one clean checkout of `head`, against the outputs of its last calibration and
 * its last analysis. True when each output hash matches.
 */
async function reproduce(stages: Stages, analyses: Analysis[], head: string): Promise<boolean> {
  const { deps } = stages
  let box: Promise<ResearchBox> | undefined
  for (const analysis of analyses) {
    const { hypothesis, path } = analysis.freeze
    const calibration = finalCalibration(analysis)
    const expected = { ...calibration.outputs, ...finalAnalysis(analysis).outputs }
    const result = await step(deps.ledger, `reproduce.${hypothesis}.${head}`, async (): Promise<Reproduction> => {
      box ??= deps.cleanBox(head, `reproduce.${head}`)
      const machine = await box
      const run = await metered(deps, `reproduce.${hypothesis}.${head.slice(0, 12)}`, machine, () => runDomainCommand(deps.config, machine, 'reproduce', path))
      const verdict = compareReproduction(expected, run)
      const artifact = await keep(deps, run, hypothesis, calibration.round)
      return { head, pass: verdict.pass, mismatches: verdict.mismatches, missing: verdict.missing, reason: verdict.pass ? '' : verdict.reason, artifact }
    })
    analysis.reproductions.push(result)
    const retry = analysis.calibrations[1]
    if (retry?.pass) trialReproduction(deps, hypothesis, retry.recall === calibration.recall && sameOutputs(retry.outputs, calibration.outputs), result)
  }
  return analyses.every((analysis) => analysis.reproductions.at(-1)?.pass === true)
}

/** Stops the run when a frozen file on the run branch is missing, or has another hash than the ledger records. */
async function checkFrozen(branch: Branch, frozen: Freeze[]): Promise<void> {
  for (const entry of frozen) {
    const bytes = await branch.tree.read(`/${entry.path}`).catch(() => null)
    if (bytes === null || (await artifactId(bytes)) !== entry.sha256)
      throw new StopError(`the frozen prereg ${entry.path} on ${branch.name} changed after the freeze: its SHA-256 is not ${entry.sha256}`)
  }
}

/**
 * Writes the prereg at the next free version on the run branch, and commits it. A file that exists stays as it is.
 * The run reuses a matching version only when that path did not exist at the base commit.
 */
async function freeze(branch: Branch, prereg: Prereg, runId: string, baseTree: Branch['tree']): Promise<Freeze> {
  let version = 1
  while ((await branch.tree.stat(`/prereg/${prereg.hypothesis}-v${version}.md`)) !== null) version++
  if (version > 1) {
    const newest = await freezePrereg(prereg, {}, { version: version - 1 })
    const bytes = await branch.tree.read(`/${newest.path}`).catch(() => null)
    if ((await baseTree.stat(`/${newest.path}`)) === null && bytes !== null && (await artifactId(bytes)) === newest.sha256) {
      await branch.commit(`agent-factory: freeze ${newest.path} (${runId})`)
      return { hypothesis: newest.hypothesis, version: newest.version, path: newest.path, sha256: newest.sha256, commit: await branch.head() }
    }
  }
  const frozen = await freezePrereg(prereg, {}, { version })
  await branch.tree.mkdir('/prereg')
  await branch.tree.write(`/${frozen.path}`, new TextEncoder().encode(frozen.markdown))
  await branch.commit(`agent-factory: freeze ${frozen.path} (${runId})`)
  return { hypothesis: frozen.hypothesis, version: frozen.version, path: frozen.path, sha256: frozen.sha256, commit: await branch.head() }
}

/** The research intake as a development intake, so that the confirm question and its stop rule (route) are the same. */
const asDevelopIntake = (intake: ResearchIntake) => ({ ...intake, passes: 1 as const, reason: '' })

const capId = (intake: ResearchIntake) => `Q${intake.questions.length + 2}`

/**
 * The questions of the host after the questions of the agent: confirm the program (rule scope), and the cost cap (rule
 * spend). An undefined cap recommends no cap. `notes` go into the why of the cap question.
 */
function hostQuestions(intake: ResearchIntake, cap: number | undefined, notes: string[]): [Question, Question] {
  const [confirm] = routeQuestions(asDevelopIntake(intake))
  const recommended = cap === undefined ? noCap : `${cap} USD`
  return [
    { ...confirm!, question: 'Is this the program? Correct it in your own words if it is not.', level: 'user', rule: 'scope' },
    {
      id: capId(intake),
      question: 'What is the cost cap of this run?',
      why: [
        'The cap is a guideline (D23): at the cap and at each doubling of it, the host posts a notice, and the run continues to its end. Write a USD number for another cap.',
        ...notes,
      ].join(' '),
      options: cap === undefined ? [noCap] : [recommended, noCap],
      recommendation: recommended,
      level: 'user',
      rule: 'spend',
    },
  ]
}

/** The cap in USD, or undefined for no cap. A cap needs a positive USD number, and `checkPrices` must accept the prices. */
function parseCap(answer: string, checkPrices: () => void): Parsed<number | undefined> {
  const text = answer.trim()
  if (/^no\b/i.test(text)) return { value: undefined }
  try {
    const cap = parseBudget(text.replace(/^\$\s*/, '').replace(/\s*usd$/i, ''))
    checkPrices()
    return { value: cap }
  } catch (error) {
    if (error instanceof StopError) return { error: error.message }
    throw error
  }
}

/** Sets the intake cap as the budget, also over the budget of this invocation. "No cap" removes the limit. */
function applyCap(ledger: Ledger, cap: number | undefined): void {
  if (cap !== undefined) {
    resolveBudget(ledger, cap, cap)
    return
  }
  clearBudget(ledger)
}

const pickOption = (hypothesis: NumberedHypothesis) => `${hypothesis.id}: ${hypothesis.title}`

function pickQuestion(hypotheses: NumberedHypothesis[]): Question {
  const options = [...hypotheses.map(pickOption), noneOption]
  return {
    id: 'Q1',
    question: 'Which hypotheses do you pick for a prereg? Give one or more option letters or hypothesis IDs, for example "a, c".',
    why: hypotheses.map((hypothesis) => `${hypothesis.id}: ${hypothesis.statement.trim()} Kill criterion: ${hypothesis.kill_criterion.trim()}`).join('\n'),
    options,
    recommendation: options[0]!,
    level: 'user',
    rule: 'decision',
  }
}

/**
 * The picked IDs, in the order of the merge. An answer gives option letters or hypothesis IDs. The channel already
 * changed a single letter to the text of its option. An answer that names no hypothesis, or an unknown ID, is an error.
 */
function parsePicks(answer: string, hypotheses: NumberedHypothesis[]): Parsed<string[]> {
  const text = answer.trim()
  if (/^none\b/i.test(text)) return { value: [] }
  const known = hypotheses.map((hypothesis) => hypothesis.id)
  const option = hypotheses.find((hypothesis) => pickOption(hypothesis) === text)
  const named = option
    ? [option.id]
    : text
        .split(/[\s,;]+/)
        .map((token) => token.replace(/[).:]+$/, '').toLowerCase())
        .flatMap((token) => (/^hyp-\d+$/.test(token) ? [token] : /^[a-z]$/.test(token) ? [known[token.charCodeAt(0) - 97] ?? `option ${token}`] : []))
  const unknown = named.filter((id) => !known.includes(id))
  if (unknown.length > 0) return { error: `the pick answer "${text}" names no hypothesis of this run: ${unknown.join(', ')}` }
  if (named.length === 0) return { error: `the pick answer "${text}" names no hypothesis: give option letters, hypothesis IDs, or None` }
  return { value: known.filter((id) => named.includes(id)) }
}

function approveQuestion(draft: Prereg, index: number): Question {
  return {
    id: `Q${index + 1}`,
    question: `Approve the prereg of ${draft.hypothesis} for the freeze? To reject it, write the reason. To drop the hypothesis without a freeze, answer Drop.`,
    why: [
      `Known recall: ${draft.known_recall}.`,
      ...draft.sections.map((section) => `${section.name.trim()}: ${section.text.trim()}`),
      'After the freeze, a change needs a new version with a reason.',
    ].join('\n'),
    options: approveOptions,
    recommendation: approveOptions[0]!,
    level: 'user',
    rule: 'decision',
  }
}

const approves = (answer: string) => answer === approveOptions[0] || /^\s*(yes|approve)\b/i.test(answer)
const drops = (answer: string) => answer === approveOptions[2] || /^\s*drop\b/i.test(answer)

/** One row of the Usage section for a review pass, with the tokens and USD of all its agents. */
function reviewRow(review: Review, index: number): UsageRow {
  const { tokens, usd, unpriced } = review.usage
  return { step: `review.${index + 1}`, model: 'review loop', tokens, usd, unpriced }
}

/** The frozen package of the review pass: the program, and what the change is. */
function reviewAsk(input: ResearchInput, analyses: Analysis[]): string {
  return [
    input.program.trim(),
    '',
    `The change is the analysis of the frozen preregs ${analyses.map((analysis) => analysis.freeze.path).join(', ')} in analysis/<id>/.`,
    'The host wrote prereg/ and dossier/. A fix can change only analysis/.',
  ].join('\n')
}

/**
 * The body of the draft PR of a run that ended before its dossiers. A resume can end the same run ready with this PR,
 * so the body says only what holds at each end.
 */
function progressBody(input: ResearchInput, status: ResearchStatus, note: string): string {
  return [
    `agent-factory run \`${input.runId}\` (${input.source}) keeps its frozen preregs and its analysis code in this draft PR, so that a later run or a person can pick up from it (RD10). It stays draft until the run is ready, and the run comments its report at each end.`,
    '',
    `The first end: ${status}. ${note}`,
  ].join('\n')
}

/**
 * The next step that the record of a run gives (RD10). Each end gives one, so that no run is a dead end: a later run
 * starts from the results of this one.
 */
function nextStep(state: ReportState, status: ResearchStatus): string {
  if (status === 'ready') return 'Review the dossier PR. A later run extends this one: it cites this record, and freezes a new prereg version for a new test.'
  if (state.frozen.length === 0)
    return 'No prereg froze. A later run starts from the surveys and the hypotheses above, and cites this record. It does not try a hypothesis again for the reason that this run stopped, unless it fixes that reason.'
  const calibration = state.analyses.map(item => item.calibrations.at(-1)).find(item => item?.pass === false)
  if (calibration?.outcome === 'negative')
    return [
      'Preserve the failed calibration, frozen inputs, known references and thresholds. A failed calibration alone cannot decide the scientific hypothesis.',
      'Run `node src/node/forks.ts init <path-to-record.md> <new-directory>` to investigate implementation, study design, reference integrity, an alternative hypothesis and independent replication.',
      'Cite the parent checkpoint and preregister any new test separately.',
    ].join(' ')
  if (calibration?.outcome === 'incomplete') return 'Restore the missing or conflicting measurements and repeat the unchanged protocol. This calibration has incomplete coverage.'
  if (calibration?.outcome === 'error') return 'Diagnose the command or evidence error using the archived outputs. Repeat the unchanged protocol after fixing the operational issue.'
  const branch = state.branch ? `The branch ${state.branch}${state.pushed ? ` (at ${state.pushed.slice(0, 12)})` : ''} keeps the frozen preregs and the analysis code` : 'The run branch keeps the frozen preregs'
  return `A later run picks up here. ${branch}, and the sections above give each result of this run. Preserve the evidence and known references. Investigate the cause separately, cite this record and freeze a new prereg for any new test.`
}

/**
 * The record of a run (RD10): its report without the usage, the next step, and the text of each frozen prereg. The host
 * merges it into research.records of the base branch, where the agents of later runs read it.
 */
function renderRecord(state: ReportState, status: ResearchStatus, note: string, ended: string, preregs: Record<string, string>): string {
  const report = renderReport(state, status, note, [], [], [], false)
  // A fence longer than each run of backticks in the prereg, so that no line of the prereg closes it.
  const fence = (text: string) => '`'.repeat(Math.max(5, ...[...text.matchAll(/`+/g)].map((match) => match[0].length + 1)))
  return [
    report.replace(/^# Research run: [A-Z]+/, `# Research run ${state.input.runId}: ${status.toUpperCase()}`).trimEnd(),
    '',
    `- Ended: ${ended}`,
    `- Base: ${state.input.baseRef} at ${state.input.base.slice(0, 12)}`,
    ...(state.parent ? [`- ${state.parent}`] : []),
    '',
    '## Next step',
    '',
    nextStep(state, status),
    '',
    ...Object.entries(preregs).flatMap(([path, text]) => [`## ${path}`, '', `${fence(text)}markdown`, text.trimEnd(), fence(text), '']),
  ].join('\n')
}

/**
 * The PR description, written by the host (G7). Only the dossiers are visible. The run, the program, the decisions and
 * the holdout lock are in one collapsed block.
 */
function prBody(input: ResearchInput, analyses: Analysis[], answers: Answer[]): string {
  return [
    ...analyses.map((analysis) => `- dossier/${analysis.freeze.hypothesis}.md: outcome ${analysis.dossier?.outcome ?? 'none'}, prereg ${analysis.freeze.path}`),
    '',
    '<details><summary>Run, program, decisions and holdout lock</summary>',
    '',
    `agent-factory run \`${input.runId}\` (${input.source}) opened this draft PR. It stays draft until the review loop passes.`,
    '',
    '# Program',
    '',
    ...input.program.trim().split('\n').map((line) => `> ${line}`),
    '',
    ...decisionLists(answers, { user: '# Decisions of the user', run: '# Decisions the run made' }),
    '# Holdout lock',
    '',
    ...lockLines(analyses.some(analysis => !!analysis.confirmation)),
    '',
    '</details>',
  ].join('\n')
}

function objectionLines(rounds: VetRound[], answers: HeldAnswer[]): string[] {
  return rounds.flatMap((round, index) => {
    if (round.objections.length === 0) return [`- Vet round ${index + 1}: no objections`]
    return round.objections.map((objection) => {
      const response = responseLine(objection.id, round.responses)
      const user = answers.find((entry) => entry.objection === objection.id)
      return [
        `- Vet round ${index + 1}, ${objection.id} (${objection.severity}, lens ${objection.lens}): ${objection.title} (${objection.location}).`,
        response ? ` Analyst: ${oneLine(response)}` : '',
        user ? ` User: ${user.answer}` : '',
      ].join('')
    })
  })
}

function reproductionLines(reproduction: Reproduction): string[] {
  const at = `- Reproduction at ${reproduction.head.slice(0, 12)} (output artifact ${reproduction.artifact}):`
  if (reproduction.pass) return [`${at} PASS, each hash matches`]
  const listed = [
    ...reproduction.mismatches.map((entry) => `  - ${entry.path}: expected ${entry.expected}, reproduce gave ${entry.actual}`),
    ...reproduction.missing.map((path) => `  - ${path}: reproduce gave no hash`),
  ]
  return [`${at} FAIL${listed.length > 0 ? '' : `: ${oneLine(reproduction.reason)}`}`, ...listed]
}

function fanOutLines(fanout: FanOutRound): string[] {
  const failed = fanout.units.filter((unit) => unit.status === 'failed')
  return [
    `  - Fan-out: plan output ${fanout.plan}, ${fanout.units.length} units, ${fanout.retries} retries, ${failed.length > 0 ? `failed units: ${failed.map((unit) => `${unit.id} (${oneLine(unit.reason ?? '')})`).join(', ')}` : 'no failed unit'}`,
    ...fanout.conflicts.map((conflict) => `  - Second result of unit ${conflict.unit}: SHA-256 ${conflict.second}. The run kept the first result, SHA-256 ${conflict.first}.`),
  ]
}

function sweepLines(sweep: SweepResult): string[] {
  const list = (items: { name: string; reason: string }[]) => items.map((item) => `${item.name} (${oneLine(item.reason)})`).join(', ') || 'none'
  return [
    `- Sweep: ${sweep.reason ? `FAIL: ${oneLine(sweep.reason)}` : 'PASS'}, plan output ${sweep.plan}, ${sweep.units} units, ${sweep.retries} retries, ${sweep.trials} trials, candidate table ${sweep.table ?? 'none'}`,
    `  - Failed units: ${list(sweep.failedUnits.map((unit) => ({ name: unit.id, reason: unit.reason })))}`,
    `  - Failed targets: ${list(sweep.failedTargets.map((target) => ({ name: target.target, reason: target.reason })))}`,
  ]
}

function gateLines(calibration: CalibrationRound): string[] {
  if (!calibration.outcome) return []
  return [
    `  - Calibration outcome: ${calibration.outcome}`,
    ...(['known', 'inject'] as const).map(name => {
      const gate = calibration.gates?.[name]
      return gate ? `  - ${name} gate: ${gate.status}, ${gate.result}, SHA-256 ${gate.sha256}` : `  - ${name} gate: unverified`
    }),
  ]
}

/** Host counts supersede writer estimates, across the entire program for a joint holdout. */
function dossierBytes(analysis: Analysis): Uint8Array {
  const { freeze, sweep, confirmation, rounds, answers } = analysis
  const dossier = analysis.dossier!
  const written = sweep ? { ...dossier, trials: confirmation?.trials ?? sweep.trials } : dossier
  return new TextEncoder().encode(renderDossier(freeze.hypothesis, written, rounds, answers, finalAnalysis(analysis).outputs, confirmation))
}

function analysisLines(analysis: Analysis): string[] {
  const { hypothesis } = analysis.freeze
  const handoff = analysis.handoff?.calibration
  return [
    `## Analysis of ${hypothesis}`,
    '',
    ...analysis.builds.map((log, index) => `- Build${index > 0 ? ` fix ${index}` : ''}: ${log.blocked.trim() ? `blocked: ${log.blocked.trim()}` : oneLine(log.summary)}`),
    ...(analysis.retry ? [`- Calibration retry: ${analysis.retry}`] : []),
    ...(handoff ? [
      `- Clean handoff check at ${handoff.head.slice(0, 12)}: ${analysis.handoff?.reproduced ? 'reproduced' : 'mismatch'}, known recall ${handoff.recall ?? 'none'}, threshold ${handoff.threshold}, known output ${handoff.known.join(', ')}, inject output ${handoff.inject.join(', ')}. ${oneLine(handoff.reason)}`,
      ...gateLines(handoff),
      ...(handoff.fanout ? fanOutLines(handoff.fanout) : []),
    ] : []),
    ...analysis.calibrations.flatMap((calibration) => [
      `- Calibration round ${calibration.round} at ${calibration.head.slice(0, 12)}: ${calibration.pass ? 'PASS' : 'FAIL'}, known recall ${calibration.recall ?? 'none'}, threshold ${calibration.threshold}, known output ${calibration.known.join(', ')}, inject output ${calibration.inject.join(', ')}${calibration.pass ? '' : `. ${oneLine(calibration.reason)}`}`,
      ...gateLines(calibration),
      ...(calibration.fanout ? fanOutLines(calibration.fanout) : []),
    ]),
    ...analysis.runs.map(
      (run) =>
        `- Analysis round ${run.round} at ${run.head.slice(0, 12)}: ${run.pass ? 'PASS' : 'FAIL'}, analyze output ${run.command}, output files ${run.files.join(', ') || 'none'}${run.pass ? '' : `. ${oneLine(run.reason)}`}`,
    ),
    ...(analysis.sweep ? [`- Sweep input commit: ${analysis.sweep.head}`, ...sweepLines(analysis.sweep)] : []),
    ...(analysis.confirmation ? [
      `- Holdout test ${analysis.confirmation.attempt} over ${analysis.confirmation.trials} program trials: ${analysis.confirmation.outcome}, artifact ${analysis.confirmation.artifact}`,
      `  - Screening and frozen selection: ${analysis.confirmation.selection}`,
      `  - Private partition SHA-256: ${analysis.confirmation.holdout}`,
      `  - Post-review reproduction: ${analysis.confirmation.verified ?? 'unverified'}`,
    ] : []),
    ...objectionLines(analysis.rounds, analysis.answers),
    ...(analysis.dossier ? [`- Dossier: dossier/${hypothesis}.md, outcome ${analysis.dossier.outcome}`] : []),
    ...analysis.reproductions.flatMap(reproductionLines),
    '',
  ]
}

/** The report of a run. The record of the run (RD10) has no holdout lock: `lock` false. */
function renderReport(state: ReportState, status: ResearchStatus, note: string, answers: Answer[], usage: string[], published: string[] = [], lock = true): string {
  const triage = (report: string) => /^- Triage: (.*)$/m.exec(report)?.[1] ?? ''
  return [
    `# Research run: ${status.toUpperCase()}`,
    '',
    ...(state.pr ? [`PR: ${state.pr.url}`, ''] : []),
    `- Run: ${state.input.runId}`,
    `- Source: ${state.input.source}`,
    ...(state.intake ? [`- Program: ${state.intake.title}`] : []),
    ...(state.branch ? [`- Branch: ${state.branch} ${state.pushed ? `(pushed at ${state.pushed.slice(0, 12)})` : '(local, not pushed)'}`] : []),
    ...published,
    '',
    note,
    '',
    ...(state.surveys.length > 0
      ? ['## Surveys', '', ...state.surveys.map((entry) => `- ${entry.lens} (${entry.claims.length} claims): ${entry.summary.trim()}`), '']
      : []),
    ...(state.hypotheses.length > 0 ? ['## Hypotheses', '', ...state.hypotheses.map((hypothesis) => `- ${pickOption(hypothesis)}`), ''] : []),
    ...(state.picked ? ['## Picks', '', state.picked.length > 0 ? state.picked.map((id) => `- ${id}`).join('\n') : '- none', ''] : []),
    ...(state.frozen.length > 0 || state.dropped.length > 0
      ? [
          '## Frozen preregs',
          '',
          ...state.frozen.map((entry) => `- ${entry.path}: SHA-256 ${entry.sha256}, commit ${entry.commit.slice(0, 12)}`),
          ...(state.dropped.length > 0 ? [`- Dropped at the approval: ${state.dropped.join(', ')}`] : []),
          '',
        ]
      : []),
    ...state.analyses.flatMap(analysisLines),
    ...(state.reviews.length > 0
      ? [
          '## Review loop',
          '',
          ...state.reviews.map(
            (review, index) =>
              `- Pass ${index + 1}: ${review.pass ? 'PASS' : 'FAIL'}, ${triage(review.report)}, ${review.final === review.head ? 'no fixes' : `fixes from ${review.branch}`}`,
          ),
          '',
        ]
      : []),
    ...(lock ? ['## Holdout lock', '', ...lockLines(state.confirmation), ''] : []),
    ...usage,
    '',
    ...decisionSections(answers),
  ].join('\n')
}
