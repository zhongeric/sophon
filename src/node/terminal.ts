/**
 * Reports to the terminal of a host on this machine, with two escape sequences that any terminal can implement. Rex
 * implements both, and other terminals ignore them.
 *
 * - OSC 7501, the program status protocol: the live status of the run and of its parts. Rex shows it on the tab and in
 *   the session picker. https://www.superlogical.com/rex/docs/build/program-status
 * - OSC 7577, the program resume protocol: the command that resumes the run after a restart of the terminal.
 *   https://www.superlogical.com/rex/docs/build/program-resume
 */
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { noLiveStatus, type LiveStatus, type StatusReport } from '../core/live-status.ts'

/** The stream of a terminal. A stream that is not a TTY, for example a log file, gets no escape sequences. */
export type TerminalOutput = { write(text: string): unknown; isTTY?: boolean }

/** The `app` of each status record: the program, not a label. */
export const statusApp = 'agent-factory'

const osc = (code: number, body: string) => `\u001b]${code};${body}\u001b\\`

/** Each control character, which both protocols refuse in text, as a space. */
const clean = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').trim()

/** The text in at most `bytes` bytes of UTF-8, cut at a character. */
export function cutBytes(text: string, bytes: number): string {
  if (Buffer.byteLength(text) <= bytes) return text
  let cut = ''
  let size = 0
  for (const char of text) {
    const next = Buffer.byteLength(char)
    if (size + next > bytes - 3) break
    cut += char
    size += next
  }
  return `${cut}...`
}

const base64 = (text: string) => Buffer.from(text).toString('base64')

/** A record ID of one segment: the characters that OSC 7501 accepts, at most 32. */
export const recordId = (id: string) => id.replace(/[^A-Za-z0-9_.+-]/g, '-').slice(0, 32) || '-'

/** The pairs of one OSC 7501 report. The protocol limits a message to 2,048 bytes and a title to 192 bytes. */
function statusPairs(report: StatusReport, id: string | null): string {
  const message = report.message === undefined ? '' : cutBytes(clean(report.message), 2048)
  const title = report.title === undefined ? '' : cutBytes(clean(report.title), 192)
  const progress = report.progress === undefined ? NaN : Math.round(report.progress)
  return [
    `state=${report.state}`,
    id === null ? `app=${statusApp}` : `id=${id}`,
    ...(title ? [`title=${base64(title)}`] : []),
    ...(message ? [`msg=${base64(message)}`] : []),
    ...(report.kind && report.state === 'blocked' ? [`kind=${report.kind}`] : []),
    ...(progress >= 0 && progress <= 100 && (report.state === 'working' || report.state === 'blocked') ? [`progress=${progress}`] : []),
  ].join(':')
}

/**
 * The live status of a run as OSC 7501 reports on `output`. The run is the root record, and each part is a record of
 * one segment, so that a removed part never removes another part. A report replaces its record, so the root record
 * keeps `title` in each report.
 */
export function terminalStatus(output: TerminalOutput, options: { title?: string } = {}): LiveStatus {
  if (output.isTTY !== true) return noLiveStatus
  const parts = new Set<string>()
  const run = (report: StatusReport) => output.write(osc(7501, statusPairs({ ...(options.title ? { title: options.title } : {}), ...report }, null)))
  return {
    run,
    part(id, report) {
      const key = recordId(id)
      if (report === null) {
        if (parts.delete(key)) output.write(osc(7501, `state=clear:id=${key}`))
        return
      }
      parts.add(key)
      output.write(osc(7501, statusPairs(report, key)))
    },
    end(report) {
      for (const key of parts) output.write(osc(7501, `state=clear:id=${key}`))
      parts.clear()
      run(report)
    },
  }
}

/** The command that resumes a run, and its directory. */
export type TerminalResume = {
  /** Gives the command that resumes the run after a restart of the terminal. */
  report(argv: string[], cwd: string): void
  /** Tells the terminal not to resume the run, for example after its end. */
  clear(): void
}

const tokenPattern = /^[A-Za-z0-9_-]{22,64}$/

/**
 * The resume reports of this process as OSC 7577 reports on `output`. It takes the token from `env`, so that no
 * child process, for example an oracle, gets it. Without a valid token or a TTY, it reports nothing.
 */
export function terminalResume(output: TerminalOutput, env: NodeJS.ProcessEnv = process.env, pid = process.pid): TerminalResume {
  const token = env.OSC7577_TOKEN
  delete env.OSC7577_TOKEN
  if (output.isTTY !== true || token === undefined || !tokenPattern.test(token)) return { report() {}, clear() {} }
  const send = (pairs: string) => {
    const body = `pid=${pid}:time=${Math.floor(Date.now() / 1000)}:${pairs}`
    output.write(osc(7577, `${body}:mac=${createHash('sha256').update(`${body}:${token}`).digest('hex')}`))
  }
  const clear = () => send('clear=1')
  return {
    report(argv, cwd) {
      // A command with a control character cannot go in a report. Then the terminal must not resume an older one.
      if (!argv[0] || [...argv, cwd].some((text) => /[\u0000-\u001f\u007f-\u009f]/.test(text))) return clear()
      send(`argv=${argv.map(base64).join(',')}:cwd=${base64(cwd)}`)
    },
    clear,
  }
}

/**
 * The command that starts this host script again with `args`: node, its options and the absolute path of the
 * script. node is a bare name, so that the resume finds it on the PATH, as a resume rule matches it.
 */
export function hostCommand(args: string[], argv: string[] = process.argv, execArgv: string[] = process.execArgv): string[] {
  return ['node', ...execArgv, resolve(argv[1] ?? ''), ...args]
}

/** The first line of an ask or a program, for the title of a run. */
export const titleOf = (text: string) => cutBytes((text.split('\n').find((line) => line.trim()) ?? '').replace(/^#+\s*/, '').trim(), 80)

/** The options of a host that its ledger does not keep, as arguments of the command that resumes it. */
export function resumeOptions(values: Record<string, string | boolean | undefined>, names: string[]): string[] {
  return names.flatMap((name) => {
    const value = values[name]
    if (value === undefined || value === false) return []
    return value === true ? [`--${name}`] : [`--${name}`, value]
  })
}
