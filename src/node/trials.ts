import { randomBytes } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { artifactId } from '../core/artifacts.ts'
import { trialAssignment, type TrialCase, type TrialReceipt } from '../core/research-trial.ts'

const usage = `Usage: ./sophon trials seed <experiment-id>
       ./sophon trials report <trial.json>... [--json]

Fix the seed, model, eligible population, limits and stopping rule before collecting outcomes.
Give the latest private receipt for every run in one experiment, including unfinished runs.
See docs/specs/retry-trials.md for eligibility, accounting and interpretation.`

const modes = ['resume', 'fresh', 'metrics', 'clean'] as const
const digest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
const name = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value)
const label = (value: unknown) => typeof value === 'string' && !!value.trim() && !/[\p{Cc}\p{Cf}]/u.test(value)
const cost = (value: unknown) => value === null || typeof value === 'number' && Number.isFinite(value) && value >= 0
const rate = (n: number, d: number) => d > 0 ? n / d : null
const fraction = (value: unknown) => typeof value === 'number' && value >= 0 && value <= 1

async function verify(receipt: TrialReceipt) {
  if (receipt?.version !== 1 || !name(receipt.experiment) || !digest(receipt.seed) ||
      !label(receipt.run) || !label(receipt.model) || !label(receipt.base) || !Array.isArray(receipt.cases))
    throw new Error('Invalid trial receipt')
  for (const c of receipt.cases) {
    if (!label(c?.hypothesis) || !digest(c.prereg) || !label(c.head) || !fraction(c.recall) ||
        !fraction(c.threshold) || c.recall >= c.threshold || !Number.isSafeInteger(c.tokens) || c.tokens < 0 ||
        !['assigned', 'blocked', 'failed', 'passed'].includes(c.status) || typeof c.reason !== 'string' ||
        !(c.retry_recall === null || fraction(c.retry_recall)) || !(c.retry_head === null || label(c.retry_head)) ||
        !(c.reproduction === null || typeof c.reproduction === 'boolean') ||
        !(c.reproduction_artifact === null || digest(c.reproduction_artifact)))
      throw new Error('Invalid calibration case')
    const a = await trialAssignment(receipt.experiment, receipt.seed, c.hypothesis, c.prereg)
    if (a.case_id !== c.case_id || a.mode !== c.mode || a.assignment !== c.assignment)
      throw new Error('Invalid assignment for ' + c.case_id)
    if ((c.status === 'passed' && (!c.retry_head || c.retry_recall === null || c.retry_recall < c.threshold)) ||
        (c.reproduction !== null && (c.status !== 'passed' || !c.reproduction_artifact)))
      throw new Error('Invalid repair or reproduction evidence')
    const total = c.model_usd !== null && c.compute_usd !== null ? c.model_usd + c.compute_usd : null
    if (![c.model_usd, c.compute_usd, c.usd, total].every(cost) || (total === null ? c.usd !== null :
      c.usd === null || Math.abs(c.usd - total) > 1e-8 * Math.max(total, 1))) throw new Error('Inconsistent trial charges')
  }
}

function summarize(cases: TrialCase[]) {
  const assigned = cases.length
  const pending = cases.filter(c => c.status === 'assigned').length
  const blocked = cases.filter(c => c.status === 'blocked').length
  const passed = cases.filter(c => c.status === 'passed').length
  const checked = cases.filter(c => c.reproduction !== null).length
  const reproduced = cases.filter(c => c.reproduction === true).length
  const unknown = cases.filter(c => c.usd === null).length
  const tokens = cases.reduce((sum, c) => sum + c.tokens, 0)
  const sum = (key: 'usd' | 'model_usd' | 'compute_usd') =>
    assigned && !pending && cases.every(c => c[key] !== null) ? cases.reduce((t, c) => t + c[key]!, 0) : null
  const usd = sum('usd')
  if (!Number.isSafeInteger(tokens) || !cost(usd)) throw new Error('Invalid aggregate cost')
  return {
    assigned, pending, blocked, failed: assigned - pending - blocked - passed, passed, checked, reproduced,
    successRate: rate(passed, assigned), checkedRate: rate(checked, passed),
    reproductionRate: rate(reproduced, checked), reproducedPerAssigned: rate(reproduced, assigned),
    tokens, unknown, modelUsd: sum('model_usd'), computeUsd: sum('compute_usd'), usd,
    usdPerReproduced: usd === null || checked !== passed ? null : rate(usd, reproduced),
  }
}

export async function trials(args: string[]) {
  const { positionals, values } = parseArgs({ args, allowPositionals: true, options: {
    json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } })
  if (values.help || !args.length) return usage
  const [cmd, ...paths] = positionals
  if (cmd === 'seed' && paths.length === 1 && name(paths[0]))
    return JSON.stringify({ calibration_trial: { id: paths[0], seed: randomBytes(32).toString('hex') } })
  if (cmd !== 'report' || !paths.length) throw new Error(usage)
  const runs = new Map<string, string>()
  const cases = new Map<string, TrialCase>()
  let cohort: Pick<TrialReceipt, 'experiment' | 'seed' | 'model'> | undefined
  for (const path of paths) {
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error('Expected a regular trial receipt up to 16 MiB')
    const bytes = readFileSync(path)
    const receipt: TrialReceipt = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    await verify(receipt)
    const { experiment, seed, model, run } = receipt
    cohort ??= { experiment, seed, model }
    if (experiment !== cohort.experiment || seed !== cohort.seed || model !== cohort.model)
      throw new Error('Do not pool different experiments, seeds or models')
    if (runs.has(run)) throw new Error('Repeated run ' + run)
    runs.set(run, await artifactId(bytes))
    for (const c of receipt.cases) {
      if (cases.has(c.case_id)) throw new Error('Repeated frozen question ' + c.case_id)
      cases.set(c.case_id, c)
    }
  }
  const rows = modes.map(mode => ({ mode, ...summarize([...cases.values()].filter(c => c.mode === mode)) }))
  const summary = { version: 1, ...cohort, receipts: Object.fromEntries(runs), assignments: cases.size, rows }
  if (values.json) return JSON.stringify(summary)
  const decimal = (x: number | null) => x === null ? '—' : x.toFixed(4)
  return [
    cohort!.experiment + '  ' + cohort!.model + '  ' + cases.size + ' assignments in ' + runs.size + ' runs',
    'Mode     Assigned  Pending  Blocked  Passed  Checked  Reproduced  USD  USD/reproduced',
    ...rows.map(r => [r.mode.padEnd(8), String(r.assigned).padEnd(9), String(r.pending).padEnd(8),
      String(r.blocked).padEnd(8), String(r.passed).padEnd(7), String(r.checked).padEnd(8),
      String(r.reproduced).padEnd(11), decimal(r.usd), decimal(r.usdPerReproduced)].join(' ')),
    'Counts include all assignments. A dash means unavailable. See --json for rates, coverage and receipt hashes.',
  ].join('\n')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  trials(process.argv.slice(2)).then(console.log, error => {
    console.error(error instanceof Error ? error.message : 'Invalid trial report')
    process.exitCode = 1
  })
}
