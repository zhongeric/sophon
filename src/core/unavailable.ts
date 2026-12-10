import { PausedError } from './questions.ts'

/**
 * The exit code of a domain command when an outside service that it needs did not answer after its own retries: a
 * timeout, a lost connection or an HTTP 5xx. It is EX_TEMPFAIL of sysexits.h. It is not a result of the research, so it
 * never fails a round or uses an attempt (RD11).
 */
export const unavailableExit = 75

/** The wait before the host runs a command again after unavailableExit. */
export const unavailableWaitMs = 10 * 60_000

/** After this long with unavailableExit, a unit or a stage 7 fetch fails, and the Node host pauses the run. */
export const unavailableWindowMs = 24 * 60 * 60_000

/**
 * A domain command exited with unavailableExit. The step does not end, so the ledger does not record it, and the run
 * runs the step again later (RD11). It is a pause: a platform that resumes paused runs tries again by itself.
 */
export class ServiceUnavailable extends PausedError {
  override name = 'ServiceUnavailable'
}

/** The text of a command that exited with unavailableExit: the end of its output says which service. */
export function unavailableText(what: string, output: string): string {
  const tail = output.trim().split('\n').slice(-3).join(' ').slice(-500)
  return `${what} exited with code ${unavailableExit}: a service that it needs did not answer${tail ? ` (${tail})` : ''}`
}

/**
 * Runs `run` again after each ServiceUnavailable, `waitMs` apart, until it ends otherwise or `windowMs` passes. Then the
 * last ServiceUnavailable goes to the caller.
 */
export async function untilAvailable<T>(
  run: () => Promise<T>,
  options: { wait: (ms: number) => Promise<void>; now?: () => number; log: (line: string) => void; waitMs?: number; windowMs?: number },
): Promise<T> {
  const now = options.now ?? Date.now
  const waitMs = options.waitMs ?? unavailableWaitMs
  const started = now()
  for (;;) {
    try {
      return await run()
    } catch (error) {
      if (!(error instanceof ServiceUnavailable) || now() - started + waitMs > (options.windowMs ?? unavailableWindowMs)) throw error
      options.log(`${error.message}. The run tries again in ${Math.round(waitMs / 60_000)} minutes.`)
      await options.wait(waitMs)
    }
  }
}
