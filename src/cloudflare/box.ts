import type { Machine } from '../core/checks.ts'
import type { Ledger } from '../core/ledger.ts'
import type { FileSystem } from 'nanocode-ts/bash'
import { boxEnv, commandResult, execJobs, readBoxFile, type Box, type BoxResult, type JobOptions, type JobState } from '../core/box.ts'
import { systemClock, type Clock } from '../core/clock.ts'
import { tar, type TarEntry } from '../core/tar.ts'
import type { JobRunner } from './jobs.ts'

const outputTailChars = 20_000

async function tail(stream: ReadableStream<Uint8Array> | null): Promise<string> {
  if (!stream) return ''
  const decoder = new TextDecoder()
  let output = ''
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) output = (output + decoder.decode(chunk, { stream: true })).slice(-outputTailChars)
  return output
}

/** The parts of a Cloudflare Container (`ctx.container` of a Durable Object) that a box uses. */
type ContainerHandle = {
  readonly running: boolean
  start(options: { enableInternet: boolean; entrypoint: string[]; env: Record<string, string> }): void
  setInactivityTimeout(durationMs: number): Promise<void>
  exec(
    argv: string[],
    options: { cwd: string; env: Record<string, string>; stdin?: ReadableStream; stdout: 'pipe'; stderr: 'combined' },
  ): Promise<{ stdout: ReadableStream<Uint8Array> | null; exitCode: Promise<number> }>
}

/**
 * The run's Cloudflare Container. It starts on the first command and stops after `inactivityMs` without one. A function
 * gives the timeout again at each call, for a caller whose timeout depends on its running job.
 */
export function containerBox(container: ContainerHandle, options: { inactivityMs: number | (() => number); onStart(): void; enableInternet?: boolean }): Box {
  const ready = async () => {
    if (!container.running) {
      options.onStart()
      container.start({ enableInternet: options.enableInternet ?? true, entrypoint: ['sleep', 'infinity'], env: boxEnv })
    }
    await container.setInactivityTimeout(typeof options.inactivityMs === 'number' ? options.inactivityMs : options.inactivityMs())
  }
  const exec: Box['exec'] = async (argv, { cwd, env, stdin, timeoutMs }) => {
    await ready()
    const started = Date.now()
    const seconds = String(Math.ceil(timeoutMs / 1_000))
    const process = await container.exec(['timeout', '-k', '10', seconds, ...argv], {
      cwd: `/${cwd}`,
      env,
      stderr: 'combined',
      stdout: 'pipe',
      ...(stdin ? { stdin: new Blob([new Uint8Array(stdin)]).stream() } : {}),
    })
    const [output, code] = await Promise.all([tail(process.stdout), process.exitCode])
    return commandResult(code, output, Date.now() - started, timeoutMs)
  }
  return {
    start: ready,
    exec,
    ...execJobs(exec),
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null

/** The result in a response of a test machine, or null when the response is not a result. */
function parseResult(value: unknown): BoxResult | null {
  if (!isRecord(value) || typeof value.output !== 'string') return null
  const code = value.exit_code
  if (code === null || (typeof code === 'number' && Number.isInteger(code))) return { exit_code: code, output: value.output }
  return null
}

/** The job state in a response of a test machine, or null when the response is not a job state. */
function parseJobState(value: unknown): JobState | null {
  if (!isRecord(value)) return null
  if (value.state === 'running' || value.state === 'missing') return { state: value.state }
  const result = value.state === 'done' ? parseResult(value.result) : null
  return result && { result, state: 'done' }
}

/**
 * A machine behind an HTTP endpoint that runs one command for each POST, for local tests of the Worker. The job
 * routes are under the same URL.
 */
export function httpBox(url: string): Box {
  const post = async (to: string, body: unknown): Promise<unknown> => {
    const response = await fetch(to, { body: JSON.stringify(body), headers: { 'content-type': 'application/json' }, method: 'POST' })
    if (!response.ok) throw new Error(`the machine at ${to} answered HTTP ${response.status}: ${await response.text()}`)
    return response.json()
  }
  /** Posts `body`, and throws when `parse` refuses the response. */
  const ask = async <T>(to: string, body: unknown, parse: (value: unknown) => T | null, what: string): Promise<T> => {
    const value = await post(to, body)
    const parsed = parse(value)
    if (parsed === null) throw new Error(`the machine at ${to} answered without ${what}: ${JSON.stringify(value).slice(0, 300)}`)
    return parsed
  }
  return {
    async start() {},
    exec(argv, { cwd, env, stdin, timeoutMs }) {
      let binary = ''
      for (let offset = 0; stdin && offset < stdin.length; offset += 0x8000) binary += String.fromCharCode(...stdin.subarray(offset, offset + 0x8000))
      return ask(url, { argv, cwd, env, stdin: stdin ? btoa(binary) : null, timeoutMs }, parseResult, 'a command result')
    },
    async startJob(id, argv, { cwd, env, timeoutMs }) {
      await post(`${url}/jobs/start`, { argv, cwd, env, id, timeoutMs })
    },
    pollJob: (id) => ask(`${url}/jobs/poll`, { id }, parseJobState, 'a job state'),
    async killJob(id) {
      await post(`${url}/jobs/kill`, { id })
    },
  }
}

/** The files of a tree with their kind, size and change time, without .git, so that a sync sends only what changed. */
async function manifest(tree: FileSystem.FileSystem): Promise<Map<string, string>> {
  const files = new Map<string, string>()
  const walk = async (dir: string) => {
    for (const name of await tree.list(dir)) {
      const path = dir === '/' ? `/${name}` : `${dir}/${name}`
      if (path === '/.git') continue
      const stat = await tree.lstat!(path)
      if (stat?.kind === 'directory') await walk(path)
      else if (stat) files.set(path.slice(1), `${stat.kind}:${stat.size}:${stat.mtime}:${stat.mode}`)
    }
  }
  await walk('/')
  return files
}

/** The files that went away and the files that changed or are new, from the last manifest to the next one. */
function changes(last: Map<string, string> | null, next: Map<string, string>): { removed: string[]; changed: string[] } {
  return {
    removed: last ? [...last.keys()].filter((path) => !next.has(path)) : [],
    changed: [...next].filter(([path, stamp]) => last?.get(path) !== stamp).map(([path]) => path),
  }
}

/**
 * Copies a tree into a directory of the machine: all of it the first time, then only the files that changed or
 * went away since the last sync. A full copy also removes the marker `<dir>.sync`. Returns the manifest to give to
 * the next sync. `next` is the manifest of `tree` when the caller has it.
 */
export async function syncTree(
  box: Box,
  tree: FileSystem.FileSystem,
  dir: string,
  last: Map<string, string> | null,
  next?: Map<string, string>,
): Promise<Map<string, string>> {
  const files = next ?? (await manifest(tree))
  const run = async (argv: string[], cwd: string, stdin?: Uint8Array) => {
    const result = await box.exec(argv, { cwd, env: boxEnv, timeoutMs: 10 * 60_000, ...(stdin ? { stdin } : {}) })
    if (result.exit_code !== 0) throw new Error(`syncing ${dir} failed: ${argv.join(' ')}: ${result.output.slice(-2000)}`)
  }
  if (!last) await run(['bash', '-c', 'rm -rf -- "$1" "$1.sync" && mkdir -p -- "$1"', 'bash', dir], '')
  const { removed, changed } = changes(last, files)
  if (removed.length > 0) await run(['bash', '-c', 'xargs -0 rm -f --'], dir, new TextEncoder().encode(removed.join('\0')))
  if (changed.length > 0) {
    const entries: TarEntry[] = []
    for (const path of changed) {
      const stat = await tree.lstat!(`/${path}`)
      if (stat?.kind === 'symlink') entries.push({ data: new Uint8Array(), mode: 0o777, path, target: (await tree.readlink!(`/${path}`)) ?? '', type: 'symlink' })
      else entries.push({ data: await tree.read(`/${path}`), mode: stat?.mode ?? 0o644, path, target: '', type: 'file' })
    }
    await run(['tar', '-x', '-f', '-'], dir, tar(entries))
  }
  return files
}

/** A setup command that failed in a sync, with its result, so that a caller can report it as a failed check. */
export class SetupError extends Error {
  readonly command: string
  readonly result: BoxResult

  constructor(command: string, result: BoxResult) {
    super(`the setup command failed: ${result.output.slice(-2000)}`)
    this.command = command
    this.result = result
  }
}

/** What a directory of the machine got from its last complete sync: the sync ID in its marker, and its manifest. */
export type SyncState = { sync: string; files: Map<string, string> }

/** The sync state of the directories of the machine, kept outside the machine. */
export type SyncStore = {
  /** The state of a directory, or null when it has no valid state. */
  read(dir: string): SyncState | null
  invalidate(dir: string): void
  /** Keeps the state of a directory after its copy and its setup passed. */
  save(dir: string, state: SyncState): void
  /** Removes the state of all directories, for a machine that starts empty. */
  clear(): void
}

/**
 * Makes a directory of the machine hold `tree`, for the next command. The machine starts before the sync reads
 * `store`. A machine that starts is empty, and its start clears `store`.
 *
 * The caller owns `pending` and shares it across its syncs. The syncs of one directory run one at a time.
 * Without this queue, two syncs at the same time read the same state.
 * Then the first removes the marker, and the second does a full copy while the first or its command uses the directory.
 *
 * The marker `<dir>.sync` is beside the directory, so the tree and the checks never see it. It holds the sync ID
 * of the last complete sync. The sync sends only the changes when the stored ID and the marker agree. Else it
 * copies all of the tree and runs the setup again. Before the first write, the sync removes the stored state and
 * the marker. It writes them again only after the copy and the setup pass. Thus a sync or a setup that fails part
 * of the way always gives a full copy and the setup on the next sync. `clock` gives the sync IDs and the times of the log.
 */
export function syncWithSetup(
  box: Box,
  store: SyncStore,
  pending: Map<string, Promise<void>>,
  tree: FileSystem.FileSystem,
  dir: string,
  setup: { command: string | undefined; timeoutMs: number },
  log: (line: string) => void,
  jobs?: JobRunner,
  clock: Clock = systemClock,
): Promise<void> {
  const current = (pending.get(dir) ?? Promise.resolve()).catch(() => {}).then(() => syncOnce(box, store, tree, dir, setup, log, jobs, clock))
  pending.set(dir, current)
  const done = () => {
    if (pending.get(dir) === current) pending.delete(dir)
  }
  current.then(done, done)
  return current
}

async function syncOnce(
  box: Box,
  store: SyncStore,
  tree: FileSystem.FileSystem,
  dir: string,
  setup: { command: string | undefined; timeoutMs: number },
  log: (line: string) => void,
  jobs: JobRunner | undefined,
  clock: Clock,
): Promise<void> {
  await box.start()
  const started = clock.now()
  const marker = `${dir}.sync`
  const last = store.read(dir)
  const next = await manifest(tree)
  const { removed, changed } = changes(last?.files ?? null, next)
  const writes = removed.length > 0 || changed.length > 0
  let agrees = false
  if (last) {
    // When the sync writes, the same command removes the marker that agrees.
    const check = `test "$(cat -- "$1" 2>/dev/null)" = "$2"${writes ? ' && rm -f -- "$1"' : ''}`
    agrees = (await box.exec(['bash', '-c', check, 'bash', marker, last.sync], { cwd: '', env: boxEnv, timeoutMs: 60_000 })).exit_code === 0
  }
  if (agrees && !writes) {
    log(`sync ${dir}: changes, 0 files sent in ${clock.now() - started} ms`)
    return
  }
  store.invalidate(dir)
  const base = agrees && last ? last.files : null
  const kind = base ? 'changes' : 'full'
  const count = base ? changed.length : next.size
  try {
    await syncTree(box, tree, dir, base, next)
  } catch (error) {
    log(`sync ${dir}: ${kind}, ${count} files failed in ${clock.now() - started} ms`)
    throw error
  }
  log(`sync ${dir}: ${kind}, ${count} files sent in ${clock.now() - started} ms`)
  if (!base && setup.command) {
    const setupStarted = clock.now()
    const result = await runCommand(box, jobs, setup.command, { cwd: dir, env: boxEnv, timeoutMs: setup.timeoutMs })
    log(`setup ${dir}: ${result.exit_code === 0 ? 'pass' : 'fail'}, ${next.size} files in ${clock.now() - setupStarted} ms`)
    if (result.exit_code !== 0) throw new SetupError(setup.command, result)
  }
  const sync = clock.uuid()
  const written = await box.exec(['bash', '-c', 'printf %s "$2" > "$1"', 'bash', marker, sync], { cwd: '', env: boxEnv, timeoutMs: 60_000 })
  if (written.exit_code !== 0) throw new Error(`writing the marker ${marker} failed: ${written.output.slice(-2000)}`)
  store.save(dir, { files: next, sync })
}

/** Runs a command as a job that the call waits for, when the caller gives a job runner. Else it runs inline. */
function runCommand(box: Box, jobs: JobRunner | undefined, command: string, options: JobOptions): Promise<BoxResult> {
  return jobs ? jobs.wait(['bash', '-c', command], options) : box.exec(['bash', '-c', command], options)
}

/** Runs the checks of one branch on the machine, after the branch's tree is copied to its directory there. */
export function boxMachine(box: Box, dir: string, sync: () => Promise<void>, jobs?: JobRunner): Machine {
  return {
    async run(command, { timeoutMs }) {
      await sync()
      return runCommand(box, jobs, command, { cwd: dir, env: boxEnv, timeoutMs })
    },
  }
}

/**
 * The jobs of a clean box across alarm calls: the runner and the ledger of the run, the step key of the caller, and
 * the end of the call for the pause.
 */
export type CleanJobs = { runner: JobRunner; ledger: Ledger; key: string; deadline: number }

/**
 * Copies `tree`, which holds only the files of a commit, and then `files` to the new directory `dir` of the machine.
 * Commands of the result run in `dir` without a sync. runDomainCommand runs the setup, so it does not run here. `read`
 * gives the exact bytes of a file in `dir`, also of a binary file, in base64 chunks.
 *
 * With `jobs`, each command is a pause-mode job, and the clean box keeps `dir` across calls: when the ledger has the
 * copy of `dir` for the step key and the marker `<dir>.sync` agrees, it does not copy again. Thus it never removes a
 * directory under a running job. The pause key holds the copy ID, so that a new copy, for example in a new machine,
 * runs each command again and makes its output files again.
 */
export async function cleanBox(
  box: Box,
  tree: FileSystem.FileSystem,
  dir: string,
  log: (line: string) => void,
  jobs?: CleanJobs,
  files: { path: string; data: Uint8Array }[] = [],
): Promise<Machine & { id: string; read(path: string): Promise<Uint8Array>; endedAt(): number | undefined }> {
  await box.start()
  const started = Date.now()
  const marker = `${dir}.sync`
  const ledgerKey = `clean-box:${jobs?.key}`
  // The caller keeps one directory for each step key, so the ledger keeps only the copy ID in its marker.
  let sync = jobs?.ledger.get<string>(ledgerKey) ?? ''
  const agrees = sync && (await box.exec(['bash', '-c', 'test "$(cat -- "$1" 2>/dev/null)" = "$2"', 'bash', marker, sync], { cwd: '', env: boxEnv, timeoutMs: 60_000 })).exit_code === 0
  if (agrees) {
    log(`sync ${dir}: kept, 0 files sent in ${Date.now() - started} ms`)
  } else {
    const synced = await syncTree(box, tree, dir, null)
    // The files come before the marker, so that a copy without them is never kept.
    if (files.length > 0) {
      const archive = tar(files.map(({ data, path }) => ({ data, mode: 0o644, path, target: '', type: 'file' as const })))
      const written = await box.exec(['tar', '-x', '-f', '-'], { cwd: dir, env: boxEnv, stdin: archive, timeoutMs: 10 * 60_000 })
      if (written.exit_code !== 0) throw new Error(`writing the files to ${dir} failed: ${written.output.slice(-2000)}`)
    }
    log(`sync ${dir}: full, ${synced.size + files.length} files sent in ${Date.now() - started} ms`)
    if (jobs) {
      sync = crypto.randomUUID()
      const written = await box.exec(['bash', '-c', 'printf %s "$2" > "$1"', 'bash', marker, sync], { cwd: '', env: boxEnv, timeoutMs: 60_000 })
      if (written.exit_code !== 0) throw new Error(`writing the marker ${marker} failed: ${written.output.slice(-2000)}`)
      jobs.ledger.put(ledgerKey, sync)
    }
  }
  // The job record keeps the end of a job across calls, so that the compute meter does not count a pause.
  let ended: number | undefined
  return {
    id: sync || crypto.randomUUID(),
    async run(command, { timeoutMs }) {
      const options = { cwd: dir, env: boxEnv, timeoutMs }
      const result = jobs
        ? await jobs.runner.pause(`${dir}@${sync}:${command}`, ['bash', '-c', command], { ...options, deadline: jobs.deadline })
        : await box.exec(['bash', '-c', command], options)
      ended = result.ended_at
      return result
    },
    endedAt: () => ended,
    read: (path) => readBoxFile(box, dir, path),
  }
}
