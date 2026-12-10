import { commandOptions, type Machine, type RepoConfig } from './checks.ts'
import type { InputFile, ScanBoxes } from './fanout.ts'
import { StopError } from './stop.ts'

/** The exit code of a scan box job whose setup failed: EX_CONFIG of sysexits.h. A domain command does not use it. */
export const setupExit = 78

/**
 * The setup of a machine failed, or the platform could not give a machine of the config (RD12). That is the environment
 * of the run, not its research: the step does not end, and the run stops with the cause, so that the owner fixes the
 * setup and resumes. It is never a failed round.
 */
export class SetupFailed extends StopError {
  override name = 'SetupFailed'
}

/** How a setup ended: its exit code, or null when it timed out or the host stopped it. */
export const setupEnd = (exitCode: number | null) => (exitCode === null ? 'did not finish: it timed out or the host stopped it' : `exited with code ${exitCode}`)

/** The text of a failed setup: where it ran, how it ended (setupEnd), and the end of its output. `setup` can be empty. */
export function setupText(where: string, setup: string, end: string, output: string): string {
  const tail = output.split('\n').filter((line) => line.trim()).slice(-5).join('\n').slice(-1_500)
  return `the setup${setup ? ` \`${setup}\`` : ''} on ${where} ${end}. Fix the setup of the notebook or of the machine, then resume the run (RD12)${tail ? `:\n${tail}` : ''}`
}

/**
 * Runs the setup of the config one time on each kind of machine of the run, before its first agent turn (RD12): on a
 * clean checkout of the base, and on a scan box when the run has a sweep. The scan box gets the files of the base, as
 * the jobs of a sweep get the files of their commit. Thus a setup that cannot work, for example a Python that does not
 * match the pins, stops the run at its start and not after hours of work. A failure throws SetupFailed. Without a
 * setup, there is nothing to check.
 */
export async function checkSetups(
  config: RepoConfig,
  clean: () => Promise<Machine>,
  scan: { boxes: ScanBoxes; slot: string; inputs: () => Promise<InputFile[]> } | undefined,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms)),
): Promise<void> {
  const setup = config.setup
  if (!setup) return
  const options = commandOptions(config)
  const result = await (await clean()).run(setup, options)
  if (result.exit_code !== 0) throw new SetupFailed(setupText('a clean checkout', setup, setupEnd(result.exit_code), result.output))
  if (!scan) return
  const { boxes, slot } = scan
  const inputs = await scan.inputs()
  for (let polls = 0; ; polls++) {
    const started = await boxes.start(slot, { inputs, command: 'true', timeoutMs: options.timeoutMs, ...(boxes.egress ? { egress: true as const } : {}) })
    if ('job' in started) break
    if (polls * boxes.pollMs > options.timeoutMs) throw new SetupFailed(`no scan box was free for the setup check in ${options.timeoutMs} ms`)
    await wait(boxes.pollMs)
  }
  for (;;) {
    const polled = await boxes.poll(slot)
    if (polled.state === 'missing') throw new SetupFailed(`the scan box of the setup check lost its job`)
    if (polled.state === 'done') {
      if (polled.result.exit_code !== 0) throw new SetupFailed(setupText('a scan box', setup, 'failed', polled.result.output))
      return
    }
    await wait(boxes.pollMs)
  }
}
