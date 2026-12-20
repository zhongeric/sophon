import type { Machine, RepoConfig } from './checks.ts'
import {
  fetchCollision,
  fetchedFiles,
  holdoutRefusal,
  runSweepFetches,
  runSweepUnits,
  sweepFetchId,
  unitInputs,
  unitsDir,
  unitsFiles,
  type InputFile,
  type ScanBoxes,
  type SweepJobs,
  type UnitResult,
} from './fanout.ts'
import { step, type Ledger } from './ledger.ts'
import type { Artifacts, DataStore } from './platform.ts'
import { runSweepMerge, runSweepPlan, type DomainOutputs, type PlanUnit } from './research-commands.ts'

/** A clean checkout of the sweep commit for plan and merge. */
export type SweepBox = Machine & { id: string }

/**
 * What one sweep needs from the run. `files` gives the commit files without the holdout file. `check` is the budget
 * gate. `notice` posts the budget notice. `meter` runs a command on a clean box under the compute meter.
 */
export type SweepContext = {
  ledger: Ledger
  config: RepoConfig
  /** The pool of the fetches, with the host egress. */
  boxes: ScanBoxes
  /**
   * The pool of the units: the machine that the plan names, else the platform pool or the lease pool of
   * research.placement.sweep. A string is the reason that the platform cannot give the machine.
   */
  unitPool(machine: string | undefined): ScanBoxes | string
  store: DataStore
  artifacts: Artifacts
  runId: string
  commit: string
  prereg: { hypothesis: string; path: string; sha256: string }
  holdoutTargets: string[]
  /** The path of the holdout file. The merge checkout has it, but `files` does not. */
  holdoutFile: string
  /** The size of the unit pool. */
  parallel: number
  /** The largest total size of the merge inputs in bytes. Without it, no limit applies. */
  mergeLimit?: number
  cleanBox(key: string, files?: InputFile[]): Promise<SweepBox>
  files(): Promise<InputFile[]>
  check(): Promise<void>
  /** Posts the size of the plan. `machine` is the machine that the plan names. */
  notice(seconds: number, units: number, machine?: string): Promise<void>
  meter<T>(step: string, box: SweepBox, run: () => Promise<T>): Promise<T>
  log(line: string): void
  wait?: (ms: number) => Promise<void>
  now?: () => number
}

/**
 * The result of one sweep. `plan` is the artifact of the plan output, `table` the artifact of the candidate table
 * (JSON {"candidates": [...]}), null when the sweep failed. `reason` is empty when the sweep passed.
 */
export type SweepResult = {
  plan: string
  units: number
  retries: number
  failedUnits: { id: string; reason: string }[]
  failedTargets: { target: string; reason: string }[]
  trials: number
  table: string | null
  reason: string
}

type Planned = { plan: string; command: string; targets: string[]; units: PlanUnit[]; machine?: string; reason: string }

/**
 * Stage 7 (section 2 of docs/specs/research-workflow.md). A scan box never gets the holdout file or a holdout target
 * (RG1). The trial count is the sum over done units of their target count and their tls_passes (RG5). Each fetch and
 * each unit is a ledger step. Merge gets the outputs of the done fetches at their paths, and the units directory. A fetch
 * output that merge cannot get (fetchCollision) fails the sweep before a unit starts.
 */
export async function runSweep(context: SweepContext): Promise<SweepResult> {
  const { ledger, config, prereg } = context
  const sweep = config.research?.sweep
  if (!sweep) throw new Error('the research config has no sweep')
  const key = `sweep.${prereg.hypothesis}.${prereg.sha256}.${context.commit}`
  const labels = { hypothesis: prereg.hypothesis, command: 'sweep plan' }
  const planned = await step(ledger, `${key}.plan`, async (): Promise<Planned> => {
    const box = await context.cleanBox(`${key}.plan`)
    const run = await context.meter(`${key}.plan`, box, () => runSweepPlan(config, box, prereg.path))
    const plan = await context.artifacts.put(new TextEncoder().encode(run.output), { source: { command: run.command }, media_type: 'text/plain', labels })
    if (run.problem !== null) return { plan, command: run.command, targets: [], units: [], reason: `sweep plan: ${run.problem}` }
    const refused = holdoutRefusal(run.json.targets, context.holdoutTargets)
    if (refused !== null) return { plan, command: run.command, targets: [], units: [], reason: `sweep plan: ${refused}` }
    const { machine } = run.json
    const pool = context.unitPool(machine)
    if (typeof pool === 'string') return { plan, command: run.command, targets: [], units: [], reason: `sweep plan: ${pool}` }
    await context.notice(run.json.units.reduce((sum, unit) => sum + unit.expected_seconds, 0), run.json.units.length, machine)
    return { plan, command: run.command, targets: run.json.targets, units: run.json.units, ...(machine === undefined ? {} : { machine }), reason: '' }
  })
  const result: SweepResult = { plan: planned.plan, units: planned.units.length, retries: 0, failedUnits: [], failedTargets: [], trials: 0, table: null, reason: planned.reason }
  if (planned.reason) return result
  if (planned.units.length === 0) return { ...result, table: await table(context, [], 'sweep plan', planned.command) }

  const jobs: SweepJobs = { ledger, boxes: context.boxes, store: context.store, config, runId: context.runId, commit: context.commit, prereg, log: context.log }
  if (context.wait) jobs.wait = context.wait
  if (context.now) jobs.now = context.now
  await context.check()
  const targets = await Promise.all(planned.targets.map(async (target) => ({ target, id: await sweepFetchId(target) })))
  const fetches = await runSweepFetches(targets, sweep.fetch_parallel, context.files, jobs)
  const fetched: Record<string, DomainOutputs> = {}
  for (const fetch of fetches) {
    if (fetch.status === 'done') fetched[fetch.id] = fetch.outputs
    else result.failedTargets.push({ target: fetch.id, reason: fetch.reason ?? '' })
  }
  const collision = fetchCollision(fetched, [...(await context.files()).map((file) => file.path), context.holdoutFile, prereg.path])
  if (collision !== null) {
    result.retries = fetches.reduce((sum, job) => sum + Math.max(0, job.attempts - 1), 0)
    return { ...result, reason: `sweep merge: ${collision}` }
  }
  // A unit with a target whose fetch failed does not start: it fails with the reason of that fetch.
  const blocked = new Map<string, UnitResult>()
  for (const unit of planned.units) {
    const failed = result.failedTargets.find(({ target }) => unit.targets.includes(target))
    if (failed) blocked.set(unit.id, { id: unit.id, status: 'failed', attempts: 0, reason: `the fetch of ${failed.target} failed: ${failed.reason}`, outputs: {} })
  }
  const runnable = planned.units.filter((unit) => !blocked.has(unit.id))
  const unitBoxes = context.unitPool(planned.machine)
  // The plan step refused a machine that the platform cannot give, and a resume has the same platform.
  if (typeof unitBoxes === 'string') return { ...result, reason: `sweep plan: ${unitBoxes}` }
  let ran: UnitResult[]
  try {
    ran = await runSweepUnits(runnable, context.parallel, unitInputs(context.files, fetched, context.store), { ...jobs, boxes: unitBoxes })
  } finally {
    await unitBoxes.release?.()
  }
  const results = [...ran, ...blocked.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const targetCount = new Map(planned.units.map((unit) => [unit.id, unit.targets.length]))
  result.retries = [...fetches, ...ran].reduce((sum, job) => sum + Math.max(0, job.attempts - 1), 0)
  result.failedUnits = results.flatMap((unit) => (unit.status === 'failed' ? [{ id: unit.id, reason: unit.reason ?? '' }] : []))
  result.trials = results.reduce((sum, unit) => sum + (unit.status === 'done' ? (targetCount.get(unit.id) ?? 0) + (unit.tls_passes ?? 0) : 0), 0)

  await context.check()
  const merged = await step(ledger, `${key}.merge`, async () => {
    const files = await mergeFiles(context, fetched, results)
    if (typeof files === 'string') return { table: null, reason: `sweep merge: ${files}` }
    const box = await context.cleanBox(`${key}.merge`, files)
    const run = await context.meter(`${key}.merge`, box, () => runSweepMerge(config, box, prereg.path, unitsDir))
    if (run.problem !== null) return { table: null, reason: `sweep merge: ${run.problem}` }
    return { table: await table(context, run.json.candidates, 'sweep merge', run.command), reason: '' }
  })
  return { ...result, ...merged }
}

/**
 * The fetch outputs, then the units directory, for merge. It reads the fetch outputs one target at a time, and stops
 * when their total is over the limit, so the host never keeps much more than the limit in memory. It gives the reason
 * when the total is over the limit.
 */
async function mergeFiles(context: SweepContext, fetched: Record<string, DomainOutputs>, results: UnitResult[]): Promise<InputFile[] | string> {
  const limit = context.mergeLimit ?? Infinity
  const over = (total: number) => `the merge inputs are over the limit of ${limit} bytes, with ${total} bytes or more`
  const data = new Map<string, Uint8Array>()
  let total = 0
  for (const [target, outputs] of Object.entries(fetched)) {
    for (const file of await fetchedFiles({ [target]: outputs }, context.store)) {
      total += file.data.length - (data.get(file.path)?.length ?? 0)
      data.set(file.path, file.data)
    }
    if (total > limit) return over(total)
  }
  const units = await unitsFiles(results, context.store)
  total += units.reduce((sum, file) => sum + file.data.length, 0)
  if (total > limit) return over(total)
  return [...[...data].map(([path, bytes]) => ({ path, data: bytes })), ...units]
}

/** Keeps the candidate table as a run artifact. The same candidates give the same ID. `label` is the step that made the table. */
function table(context: SweepContext, candidates: Record<string, unknown>[], label: 'sweep plan' | 'sweep merge', command: string): Promise<string> {
  const labels = { hypothesis: context.prereg.hypothesis, command: label }
  return context.artifacts.put(new TextEncoder().encode(`${JSON.stringify({ candidates })}\n`), { source: { command }, media_type: 'application/json', labels })
}
