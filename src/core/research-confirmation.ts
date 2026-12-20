import { artifactId, isArtifactId } from './artifacts.ts'
import { isObject } from './config-fields.ts'
import { step } from './ledger.ts'
import { screenCandidates } from './research-screen.ts'
import type { SweepResult } from './research-sweep.ts'
import type { ResearchContext } from './research-steps.ts'
import { StopError } from './stop.ts'
import type { Freeze, ResearchDeps, ResearchInput } from './workflows/research.ts'

const outcomes = ['recovered', 'excluded', 'insufficient', 'inconsistent'] as const
type Result = { hypothesis: string; prereg: string; outcome: typeof outcomes[number]; recovered: number[] }
type Program = { version: 1; run: string; base: string; head: string; holdout: string; trials: number }

/** No private data is available through this interface. The host runs only commands at the trusted base commit. */
export type HoldoutHost = {
  check(previousSelection?: string): Promise<void>
  execute(mode: 'evaluate' | 'reproduce', selection: Uint8Array): Promise<{ attempt: number; output: string }>
}

/** A release can use this record only after the host fills verified and final on post-review reproduction. */
export type Confirmation = Program & Result & {
  table: string
  selection: string
  artifact: string
  attempt: number
  verified: string | null
  final: string | null
}

const gitId = (value: unknown): value is string => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
const hash = (value: unknown): value is string => typeof value === 'string' && isArtifactId(value)
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value) + '\n')

function checkResult(value: unknown): Result {
  if (!isObject(value) || typeof value.hypothesis !== 'string' || !/^hyp-\d+$/.test(value.hypothesis) || !hash(value.prereg) ||
    !outcomes.some(item => item === value.outcome) || !Array.isArray(value.recovered) ||
    value.recovered.some(index => !Number.isSafeInteger(index) || index < 0) ||
    new Set(value.recovered).size !== value.recovered.length || (value.outcome === 'recovered') !== (value.recovered.length > 0))
    throw new StopError('invalid holdout outcome or recovered indexes')
  return value as Result
}

export function checkConfirmation(value: unknown): Confirmation {
  checkResult(value)
  if (!isObject(value) || value.version !== 1 || typeof value.run !== 'string' || !value.run || !count(value.trials) || !count(value.attempt) ||
    !gitId(value.base) || !gitId(value.head) || !hash(value.selection) || !hash(value.artifact) || !hash(value.holdout) || !hash(value.table) ||
    !((value.verified === null && value.final === null) || (hash(value.verified) && gitId(value.final))))
    throw new StopError('invalid confirmation receipt')
  return value as Confirmation
}

type Item = Awaited<ReturnType<typeof screenCandidates>> & {
  hypothesis: string
  prereg: string
  markdown: string
  table: string
  trials: number
}
type Selection = Program & { items: Item[] }
type Source = { freeze: Freeze; sweep?: SweepResult & { head: string } }

async function read(deps: ResearchDeps, id: string): Promise<Uint8Array> {
  const bytes = await deps.egress.artifacts.get(id)
  if (!bytes || await artifactId(bytes) !== id) throw new StopError(`missing or changed confirmation evidence ${id}`)
  return bytes
}

async function keep(deps: ResearchDeps, value: unknown, command: string) {
  const bytes = encode(value)
  const id = await deps.egress.artifacts.put(bytes, { source: { command }, media_type: 'application/json' })
  if (id !== await artifactId(bytes)) throw new StopError('incorrect confirmation artifact hash')
  return id
}

/** A command may publish only a decision and recovered indexes for every frozen hypothesis. Never publish its raw logs. */
function parse(raw: string, program: Selection, selection: string) {
  let output: unknown
  try {
    output = JSON.parse(raw)
  } catch {
    throw new StopError('the private command did not return one JSON object')
  }
  if (!isObject(output) || output.selection !== selection || output.holdout !== program.holdout ||
    output.trials !== program.trials || !Array.isArray(output.results) || output.results.length !== program.items.length ||
    Object.keys(output).length !== 4) throw new StopError('private result does not identify the frozen program')
  const results = output.results.map((value, i) => {
    const item = program.items[i]!
    const { hypothesis, prereg, outcome, recovered } = checkResult(value)
    if (Object.keys(value).length !== 4 || hypothesis !== item.hypothesis || prereg !== item.prereg ||
      recovered.some(index => !item.candidates.some(row => row.index === index)))
      throw new StopError('holdout result disagrees with the shortlist or preregistration')
    return { hypothesis, prereg, outcome, recovered }
  })
  return { selection, holdout: program.holdout, trials: program.trials, results }
}

type PrivateReceipt = { selection: string; attempt: number; artifact: string }
type PrivateResult = PrivateReceipt | { reason: string }

/** A crash, timeout or incomplete response spends the reservation. Only a complete cached receipt can resume. */
async function execute(deps: ResearchDeps, mode: 'evaluate' | 'reproduce', program: Selection, selection: string) {
  const { ledger } = deps
  const key = 'confirmation.' + mode
  const marker = key + '.reserved'
  const bytes = await read(deps, selection)
  if (await artifactId(encode(program)) !== selection) throw new StopError('the frozen selection changed')
  const receipt = await step<PrivateResult>(ledger, key, async () => {
    if (ledger.get(marker)) return { reason: `interrupted ${mode} reservation cannot be used again` }
    ledger.put(marker, selection)
    try {
      const { attempt, output } = await deps.holdoutHost!.execute(mode, bytes)
      if (!count(attempt)) return { reason: 'missing holdout reservation number' }
      const result = parse(output, program, selection)
      return { selection, attempt, artifact: await keep(deps, result, 'holdout ' + mode) }
    } catch (error) {
      return { reason: error instanceof StopError ? error.message : `private ${mode} failed. The reservation remains spent.` }
    }
  })
  if ('reason' in receipt) throw new StopError(receipt.reason)
  if (receipt.selection !== selection || ledger.get(marker) !== selection) throw new StopError('confirmation reservation does not match')
  const result = parse(new TextDecoder().decode(await read(deps, receipt.artifact)), program, selection)
  return { ...receipt, results: result.results }
}

/** Reject unsupported hosts, replaced data and a reused partition before any model call. */
export async function checkHoldout(deps: ResearchDeps) {
  if (!deps.domain.config.confirmation) return
  if (!deps.holdoutHost) throw new StopError('research.confirmation requires a private holdout host')
  await deps.holdoutHost.check(deps.ledger.get<string>('confirmation.evaluate.reserved'))
}

/** All hypotheses and labels are frozen before the single program-level holdout is opened. */
export async function confirm(
  deps: ResearchDeps, input: ResearchInput, context: ResearchContext, parallel: number, sources: Source[], head: string,
): Promise<Confirmation[]> {
  const config = deps.domain.config.confirmation!
  const items: Item[] = []
  const identity = { version: 1 as const, run: input.runId, base: input.base, head, holdout: config.sha256 }
  const tree = await deps.branches.view(head)
  let trials = 0
  for (const { freeze, sweep } of sources) {
    if (!sweep?.table || sweep.head !== head || sweep.failedUnits.length || sweep.failedTargets.length || !count(sweep.trials))
      throw new StopError('confirmation needs complete sweep coverage and a positive trial count')
    trials += sweep.trials
    if (!count(trials)) throw new StopError('invalid program trial count')
    const bytes = await tree.read('/' + freeze.path)
    if (await artifactId(bytes) !== freeze.sha256) throw new StopError('the sweep preregistration changed')
    const markdown = new TextDecoder().decode(bytes)
    const table = sweep.table
    const data = JSON.parse(new TextDecoder().decode(await read(deps, table)))
    if (!isObject(data) || !Array.isArray(data.candidates) || !data.candidates.every(isObject))
      throw new StopError('invalid candidate table')
    const hypothesis = freeze.hypothesis
    const screen = await screenCandidates(context.host, [input.models.skeptic, input.models.lateSkeptic],
      { hypothesis, markdown, table, batch_size: config.batch_size, parallel }, data.candidates)
    items.push({ hypothesis, prereg: freeze.sha256, markdown, table, trials: sweep.trials, ...screen })
  }
  const program: Selection = { ...identity, trials, items }
  const selection = await step(deps.ledger, 'confirmation.selection', () => keep(deps, program, 'freeze holdout selection'))
  if (items.reduce((sum, item) => sum + item.candidates.length, 0) > config.max_candidates)
    throw new StopError('the screened shortlist exceeds the frozen program limit')
  const { attempt, artifact, results } = await execute(deps, 'evaluate', program, selection)
  return results.map((result, i) => {
    const receipt = checkConfirmation({
      ...identity, ...result, trials, attempt, selection, artifact, table: items[i]!.table, verified: null, final: null,
    })
    const key = 'confirmation.' + result.hypothesis
    if (!deps.ledger.get(key)) deps.ledger.put(key, receipt)
    return receipt
  })
}

/** The reproducer receives the identical frozen selection and private partition, never the evaluator's answer. */
export async function verifyConfirmation(deps: ResearchDeps, receipts: Confirmation[], final: string) {
  const { selection, artifact, attempt } = receipts[0]!
  const program: Selection = JSON.parse(new TextDecoder().decode(await read(deps, selection)))
  await read(deps, artifact)
  for (const item of program.items) await read(deps, item.table)
  const reproduced = await execute(deps, 'reproduce', program, selection)
  if (reproduced.artifact !== artifact || reproduced.attempt !== attempt) throw new StopError('holdout reproduction disagrees with the original result')
  const { version, run, base, head, holdout, trials } = program
  const verified = await step(deps.ledger, 'confirmation.verified', () =>
    keep(deps, { version, run, base, head, final, selection, holdout, artifact, trials, attempt }, 'holdout reproduction receipt'))
  await read(deps, verified)
  if (verified !== await artifactId(encode({ version, run, base, head, final, selection, holdout, artifact, trials, attempt })))
    throw new StopError('confirmation receipt refers to a different review')
  for (const receipt of receipts) {
    receipt.verified = verified
    receipt.final = final
    deps.ledger.put('confirmation.' + receipt.hypothesis, checkConfirmation(receipt))
  }
}
