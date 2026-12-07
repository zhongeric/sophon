/**
 * What a host on this machine shows in its terminal: the live status of the run (OSC 7501), its questions in Rex when
 * the host runs in a Rex terminal, and the command that resumes the run after a restart of the terminal (OSC 7577).
 */
import { noLiveStatus, type LiveStatus, type StatusReport } from '../core/live-status.ts'
import type { Channel } from '../core/questions.ts'
import { shownChannel } from './channels.ts'
import { rexAsk, rexChannel } from './rex.ts'
import { hostCommand, terminalResume, terminalStatus, type TerminalOutput } from './terminal.ts'

export type HostTerminal = {
  /** The live status of the run. It shows nothing before `start`. */
  status: LiveStatus
  /** Shows the run with `title`, and reports the command that resumes it: this script with `args`. */
  start(title: string, args: string[]): void
  /** The channel with its open questions shown. In a Rex terminal, Rex asks them first. */
  channel(channel: Channel): Channel
  /** Gives the last status of the run, and tells the terminal not to resume it. */
  end(report: StatusReport): void
}

/** Make it before the host starts a child process, so that no child gets the resume token. */
export function hostTerminal(output: TerminalOutput = process.stderr, env: NodeJS.ProcessEnv = process.env): HostTerminal {
  const resume = terminalResume(output, env)
  let shown: LiveStatus = noLiveStatus
  const status: LiveStatus = { run: (report) => shown.run(report), part: (id, report) => shown.part(id, report), end: (report) => shown.end(report) }
  return {
    status,
    start(title, args) {
      shown = terminalStatus(output, { title })
      shown.run({ state: 'working', message: 'starting' })
      resume.report(hostCommand(args), process.cwd())
    },
    channel: (channel) => shownChannel(env.REX_BLOCK ? rexChannel(channel, rexAsk(env)) : channel, status),
    end(report) {
      status.end(report)
      resume.clear()
    },
  }
}
