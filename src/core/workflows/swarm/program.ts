/**
 * The script runs of a program unit (section 4.2 of docs/specs/swarm-workflow.md). The run is in the ledger of the
 * program under keys.programRun, and its script under keys.script.
 */
import { quote } from '../../checks.ts'
import { unionOverlays, type Overlay } from '../../overlay.ts'
import { checkShards, namedFiles, type OracleMode } from '../../units.ts'
import { reviewAction } from './review.ts'
import { checkPool, unitState, type Checks, type Program, type ProgramReport, type ProgramRun, type ShardRun, type SwarmUnitHost, type UnitRecord } from './types.ts'

/** A path of an agent as a path of the repository: without /repo/ and without a first slash. */
const repoPath = (path: string) => path.replace(/^\/repo\//, '').replace(/^\/+/, '')

/** The report of a run to the program agent: the counts, and the failed shards with the end of their output. */
function programReport(run: ProgramRun): ProgramReport {
  const failed = run.shards.flatMap((shard, index) => (shard.status === 'failed' ? [{ shard: index + 1, files: shard.files, failure: shard.failure }] : []))
  const shown = 50
  return {
    run: run.number,
    shards: run.shards.length,
    passed: run.shards.length - failed.length,
    failed: failed.length,
    ...(run.failure ? { failure: `The oracle fails, and its output names no file of a shard, so no shard shows the failure. Change the script and run again, or start build units for the files that fail. Your union must pass your oracle.\n${run.failure}` } : {}),
    failed_shards: failed.slice(0, shown).map(({ shard, files, failure }) => ({ shard, files: files.slice(0, 20), failure: failure.slice(-2_000) })),
    ...(failed.length > shown ? { more_failed_shards: failed.slice(shown, shown + 1_000).map(({ shard }) => shard) } : {}),
  }
}

const outputOf = (run: ProgramRun | undefined): Overlay => unionOverlays((run?.shards ?? []).map((shard) => shard.output)).overlay

export function programPart(parts: { checks: Checks }): Program {
  const { checks } = parts

  /** Runs the script on each shard, then the oracle of the program on the output (section 4.2). */
  async function runScript(host: SwarmUnitHost, request: { command: string; mode: OracleMode; shards: string[][] }): Promise<Omit<ProgramRun, 'number'>> {
    const { command, mode } = request
    const { services } = host
    const state = unitState(host.ledger)
    const { oracle } = state.record().unit
    const below = state.layers()
    const script = state.script()
    const scripted = await checkPool(services, request.shards, async (files): Promise<ShardRun> => {
      const line = command.replaceAll('{files}', files.map(quote).join(' '))
      const { result, overlay } = await services.deps.jobs.transform([...below, script], { name: 'script', command: line }, files, { retry: true })
      const failed = result.status === 'fail'
      if (!failed && (result.name !== 'script' || result.command !== line || result.status !== 'pass' || result.exit_code !== 0))
        throw new Error('missing or invalid script result from the job pool')
      return { files, status: failed ? 'failed' : 'passed', output: overlay, failure: failed ? `the script failed\n${checks.failures([result])}` : '' }
    })
    // The files of {files}: each file of the shard that the script did not remove.
    const present = (shard: ShardRun) => shard.files.filter((file) => shard.output[file] !== null)
    if (mode === 'shard') {
      const shards = await checkPool(services, scripted, async (shard): Promise<ShardRun> => {
        if (shard.status === 'failed') return shard
        const { passed, results } = await checks.runOracle(services, oracle, [...below, shard.output], present(shard), { retry: true })
        return passed ? shard : { ...shard, status: 'failed', failure: `the oracle failed\n${checks.failures(results)}` }
      })
      return { command, mode, shards, failure: '' }
    }
    // Mode unit: one oracle run on the output of all shards. A failed command fails the shards whose files its output names.
    const ran = scripted.filter((shard) => shard.status === 'passed')
    if (ran.length === 0) return { command, mode, shards: scripted, failure: '' }
    const files = ran.flatMap((shard) => shard.files)
    const { results } = await checks.runOracle(services, oracle, [...below, unionOverlays(ran.map((shard) => shard.output)).overlay], ran.flatMap(present), { retry: true })
    const failed = results.filter((result) => result.status === 'fail')
    const named = failed.map((result) => new Set(namedFiles(result.output, files)))
    const shards = scripted.map((shard): ShardRun => {
      if (shard.status === 'failed') return shard
      const lines = failed.flatMap((result, index) =>
        shard.files.some((file) => named[index]!.has(file)) ? [`--- ${result.name} ---`, ...result.output.split('\n').filter((line) => namedFiles(line, shard.files).length > 0).slice(0, 20)] : [],
      )
      return lines.length > 0 ? { ...shard, status: 'failed', failure: `the oracle failed\n${lines.join('\n')}` } : shard
    })
    return { command, mode, shards, failure: checks.failures(failed.filter((_, index) => named[index]!.size === 0)) }
  }

  async function runProgram(host: SwarmUnitHost, record: UnitRecord, args: { command?: unknown; shards?: unknown; mode?: unknown; resolutions?: unknown }): Promise<ProgramReport> {
    const state = unitState(host.ledger)
    const problems: string[] = []
    const live = state.live()
    if (live.length > 0) problems.push(`cancel your units first: ${live.map((child) => child.unit.id).join(', ')}`)
    if (typeof args.command !== 'string' || !args.command.includes('{files}')) problems.push('command must be a command line with {files}, which gets the files of each shard')
    if (args.mode !== 'shard' && args.mode !== 'unit') problems.push('mode must be shard or unit')
    const given = Array.isArray(args.shards) ? args.shards.map((shard) => (Array.isArray(shard) ? shard.map((file) => (typeof file === 'string' ? repoPath(file) : file)) : shard)) : args.shards
    let shards: string[][] = []
    try {
      shards = checkShards(record.unit, given, host.services.rails)
    } catch (error) {
      problems.push(...(error as Error).message.split('\n'))
    }
    const tree = checks.layered(host.services, state.layers())
    for (const file of shards.flat()) if ((await tree.stat(`/${file}`))?.kind === 'directory') problems.push(`${file} is a directory, and a shard lists files`)
    if (problems.length > 0) throw new Error(problems.slice(0, 20).join('\n'))
    if (host.services.input.review) {
      const script = state.script()
      await reviewAction(host, checks, 'run_program', state.layers(), script, [], { command: args.command, mode: args.mode, shards }, args.resolutions)
      if (JSON.stringify(script) !== JSON.stringify(state.script())) throw new Error('the script changed during review. Retry run_program')
    }
    const run: ProgramRun = { number: (state.programRun()?.number ?? 0) + 1, ...(await runScript(host, { command: args.command as string, mode: args.mode as OracleMode, shards })) }
    state.setProgramRun(run)
    return programReport(run)
  }

  return { runScript, programReport, outputOf, runProgramTool: { name: 'run_program', direction: false, call: runProgram } }
}
