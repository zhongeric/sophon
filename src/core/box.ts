import { artifactSizeLimit } from './artifacts.ts'

/**
 * The result of one command: its exit code, or null when the host killed it, and the end of its output. `ended_at`: the
 * end of a job in ms since the epoch, by the clock of the machine.
 */
export type BoxResult = { exit_code: number | null; output: string; ended_at?: number }

/** A job of the machine: it runs, it is not in the machine (`missing`), or it ended with its result. */
export type JobState = { state: 'running' } | { state: 'missing' } | { state: 'done'; result: BoxResult }

export type JobOptions = { cwd: string; env: Record<string, string>; timeoutMs: number }

/**
 * A Linux machine for the commands of a run: a Cloudflare Container, a test machine over HTTP, or a lease over SSH
 * (docs/specs/machines.md). `cwd` is relative to the machine's root. The machine never gets the host's secrets.
 */
export type Box = {
  /** Starts the machine when it does not run. A machine that starts is empty. */
  start(): Promise<void>
  exec(argv: string[], options: { cwd: string; env: Record<string, string>; stdin?: Uint8Array; timeoutMs: number }): Promise<BoxResult>
  /**
   * Starts a command as a job in a process group of its own, and returns at once. The job keeps its output and its
   * exit code outside the work directories, so that a later call can poll it. Each ID starts one job only.
   */
  startJob(id: string, argv: string[], options: JobOptions): Promise<void>
  /** A job is `missing` when the machine has no such job, or when its processes died without an exit code. */
  pollJob(id: string): Promise<JobState>
  /** Kills the process group of a job. A job that is gone is not an error. */
  killJob(id: string): Promise<void>
}

/**
 * The result of a command that `timeout` ran, after `elapsedMs`. timeout gives 124, or 137 when its SIGKILL follows.
 * A 137 before the time limit is another kill, for example for memory.
 */
export function commandResult(code: number, output: string, elapsedMs: number, timeoutMs: number): BoxResult {
  if (code === 124 || (code === 137 && elapsedMs >= timeoutMs)) return { exit_code: null, output: `${output}\n[host] killed after ${timeoutMs} ms` }
  if (code === 137) return { exit_code: code, output: `${output}\n[host] the command was killed before its time limit, possibly because it used too much memory` }
  return { exit_code: code, output }
}

/** The environment of every command: the toolchain on PATH, nothing from the host. */
export const boxEnv = {
  HOME: '/root',
  LANG: 'C.UTF-8',
  PATH: '/root/.foundry/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
}

/** The job directory of the ID in $1, under /jobs, outside all work and clean directories. */
const jobDir = 'job="${PWD%/}/jobs/$1"'

/**
 * The shell code that runs a job as the session leader under setsid. timeout puts itself and the command in a
 * process group of its own, so the file pgid holds both groups. The exit file holds the exit code and the end time.
 * Each file that a poll reads comes with mv, so a poll never reads a part of it.
 */
const jobWrapper = [
  'job=$1 seconds=$2',
  'shift 2',
  'timeout -k 10 "$seconds" "$@" > "$job/output" 2>&1 < /dev/null &',
  'printf "%s %s\\n" "$$" "$!" > "$job/pgid.tmp" && mv -f -- "$job/pgid.tmp" "$job/pgid"',
  'wait "$!"',
  'code=$?',
  'printf "%s %s\\n" "$code" "$(date +%s%3N)" > "$job/exit.tmp" && mv -f -- "$job/exit.tmp" "$job/exit"',
].join('\n')

/** Starts a job, and returns when the file pgid exists. Arguments: the wrapper, the ID, the directory, the seconds, the limit in ms, argv. */
const jobStart = [
  'wrapper=$1',
  'shift',
  jobDir,
  'dir=$2 seconds=$3 limit=$4',
  'shift 4',
  'mkdir -p -- "$job" && printf "%s\\n" "$limit" > "$job/limit" && date +%s%3N > "$job/started" || exit 1',
  'cd -- "$dir" || exit 1',
  'setsid bash -c "$wrapper" bash "$job" "$seconds" "$@" > /dev/null 2>&1 < /dev/null &',
  'for _ in $(seq 100); do test -e "$job/pgid" && exit 0; sleep 0.1; done',
  'echo "the job did not start in 10 s"',
  'exit 1',
].join('\n')

/**
 * Prints the state of a job. A group is alive when a process of it is not a zombie: the init of a container does not
 * always reap them. The poll reads the exit file again after the check of the groups, because the job can end between the two.
 */
const jobPoll = [
  jobDir,
  'finished() { test -e "$job/exit" && printf "state=done exit=%s started=%s limit=%s\\n" "$(cat -- "$job/exit")" "$(cat -- "$job/started")" "$(cat -- "$job/limit")"; }',
  // The fields of /proc/<pid>/stat after the command name: the state, the parent and the process group.
  'alive() { for stat in /proc/[0-9]*/stat; do read -r line 2>/dev/null < "$stat" || continue; set -- ${line##*")"}; test "$1" != Z && { test "$3" = "$leader" || test "$3" = "$group"; } && return 0; done; return 1; }',
  'finished && exit 0',
  'if read -r leader group 2>/dev/null < "$job/pgid" && alive; then echo state=running; exit 0; fi',
  'finished && exit 0',
  'echo state=missing',
].join('\n')

/** Kills the groups of a job, and removes the job directory with the full output. */
const jobKill = [jobDir, 'if read -r leader group 2>/dev/null < "$job/pgid"; then kill -KILL -- "-$group" "-$leader" 2>/dev/null; fi', 'rm -rf -- "$job"'].join('\n')

// No ID starts with a dot, so that the job directory is never /jobs or its parent: a kill removes it.
const checkJobId = (id: string) => {
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(id)) throw new Error(`the job ID ${JSON.stringify(id)} is not a valid file name`)
}

/**
 * The jobs of a box over its `exec`: each job call is a short shell command, so a box whose exec renews a timeout, as a
 * Cloudflare Container does, also renews it for its jobs.
 */
export function execJobs(exec: Box['exec']): Pick<Box, 'startJob' | 'pollJob' | 'killJob'> {
  const script = async (name: string, code: string, args: string[], env: Record<string, string> = boxEnv): Promise<string> => {
    const result = await exec(['bash', '-c', code, 'bash', ...args], { cwd: '', env, timeoutMs: 60_000 })
    if (result.exit_code !== 0) throw new Error(`${name} failed: ${result.output.slice(-2000)}`)
    return result.output
  }
  return {
    async startJob(id, argv, { cwd, env, timeoutMs }) {
      checkJobId(id)
      await script(`the start of job ${id}`, jobStart, [jobWrapper, id, `./${cwd}`, String(Math.ceil(timeoutMs / 1_000)), String(timeoutMs), ...argv], env)
    },
    async pollJob(id) {
      checkJobId(id)
      const output = await script(`the poll of job ${id}`, jobPoll, [id])
      if (/^state=running$/m.test(output)) return { state: 'running' }
      if (/^state=missing$/m.test(output)) return { state: 'missing' }
      const done = /^state=done exit=(\d+) (\d+) started=(\d+) limit=(\d+)$/m.exec(output)
      if (!done) throw new Error(`the poll of job ${id} gave no state: ${JSON.stringify(output.slice(-300))}`)
      const [code, ended, started, limit] = done.slice(1).map(Number) as [number, number, number, number]
      // 80,000 bytes hold at least the last 20,000 characters, and the exec keeps only those. The job keeps only
      // these bytes on the disk, and a poll again reads the same bytes.
      const last = await script(`the output of job ${id}`, `${jobDir}; tail -c 80000 -- "$job/output" > "$job/output.tmp" && mv -f -- "$job/output.tmp" "$job/output" && cat -- "$job/output"`, [id])
      return { result: { ...commandResult(code, last, ended - started, limit), ended_at: ended }, state: 'done' }
    },
    async killJob(id) {
      checkJobId(id)
      await script(`the kill of job ${id}`, jobKill, [id])
    },
  }
}

// The base64 text of one chunk has 19,200 characters, so the output tail of a command always holds all of it.
const readChunkBytes = 14_400

/**
 * The shell code that resolves the path in $1 in the working directory. It exits 3 when there is no file, and 4 when
 * the path, or a symlink in it, resolves outside the directory.
 */
const resolveFile = 'root=$(realpath .) && file=$(realpath -- "$1" 2>/dev/null) || exit 3; case "$file" in "$root"/*) ;; *) exit 4 ;; esac; test -f "$file" || exit 3'

/**
 * The exact bytes of a file in the directory `dir` of the machine, also of a binary file, in base64 chunks. Refuses a
 * path outside `dir`, also through a symlink, a missing file, and a file over artifactSizeLimit.
 */
export async function readBoxFile(box: Box, dir: string, path: string): Promise<Uint8Array> {
  let depth = 0
  for (const part of path.split('/')) {
    if (part === '..') depth -= 1
    else if (part !== '' && part !== '.') depth += 1
    if (depth < 0) break
  }
  if (path.startsWith('/') || depth < 0) throw new Error(`read ${path}: the path is not relative to ${dir}`)
  // Each command checks the path again, because a command of the run can replace a directory with a symlink.
  const readFile = async (script: string, args: string[]): Promise<string> => {
    const result = await box.exec(['bash', '-c', `${resolveFile}; ${script}`, 'bash', path, ...args], { cwd: dir, env: boxEnv, timeoutMs: 60_000 })
    if (result.exit_code === 3) throw new Error(`read ${path}: no such file in ${dir}`)
    if (result.exit_code === 4) throw new Error(`read ${path}: the path resolves outside ${dir}`)
    if (result.exit_code !== 0) throw new Error(`read ${path} failed: ${result.output.slice(-2000)}`)
    return result.output
  }
  // The output can hold other lines, for example warnings on stderr, so each value comes after a marker.
  const sized = await readFile('printf "size=%s\\n" "$(wc -c < "$file")"', [])
  const size = Number(/^size=\s*(\d+)\s*$/m.exec(sized)?.[1])
  if (!Number.isSafeInteger(size)) throw new Error(`read ${path}: no size for the file in the output ${JSON.stringify(sized.slice(-300))}`)
  if (size > artifactSizeLimit) throw new Error(`read ${path}: the file has ${size} bytes, over the limit of ${artifactSizeLimit} bytes`)
  const bytes = new Uint8Array(size)
  for (let offset = 0; offset < size; offset += readChunkBytes) {
    const output = await readFile('printf "base64=%s\\n" "$(tail -c "+$2" -- "$file" | head -c "$3" | base64 | tr -d "\\n")"', [String(offset + 1), String(readChunkBytes)])
    const text = /^base64=([A-Za-z0-9+/=]*)$/m.exec(output)?.[1]
    if (text === undefined) throw new Error(`read ${path}: no bytes in the output ${JSON.stringify(output.slice(-300))}`)
    const chunk = Uint8Array.from(atob(text), (char) => char.charCodeAt(0))
    if (chunk.length !== Math.min(readChunkBytes, size - offset)) throw new Error(`read ${path}: the file changed while the host read it`)
    bytes.set(chunk, offset)
  }
  return bytes
}
