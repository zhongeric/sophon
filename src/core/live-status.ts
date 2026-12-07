/**
 * The live status of a run, for a place that shows it while the run works, for example the terminal of a host on this
 * machine (src/node/terminal.ts). The run has one status, and each part of it, for example the turn of a swarm unit,
 * can have a status of its own. It only shows the run: nothing that reads it can answer or direct the run.
 */
export type StatusState = 'idle' | 'working' | 'done' | 'blocked' | 'error'

export type StatusReport = {
  state: StatusState
  /** A short label, for example the ID of a unit. */
  title?: string
  /** One line: what the run or the part does, waits for, or did. */
  message?: string
  /** With blocked: what the run waits for. */
  kind?: 'question' | 'permission' | 'auth'
  /** From 0 to 100, with working or blocked. */
  progress?: number
}

export type LiveStatus = {
  /** Replaces the status of the run. */
  run(report: StatusReport): void
  /** Replaces the status of one part. Null removes it. */
  part(id: string, report: StatusReport | null): void
  /** Removes the status of each part, and gives the last status of the run. */
  end(report: StatusReport): void
}

/** A LiveStatus that shows nothing, for a host that has no place to show it. */
export const noLiveStatus: LiveStatus = { run() {}, part() {}, end() {} }
