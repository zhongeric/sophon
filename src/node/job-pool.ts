import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FileSystem } from 'nanocode-ts/bash'
import { commandOptions, setupOnce, type CheckResult, type RepoConfig } from '../core/checks.ts'
import { jobKey } from '../core/job-keys.ts'
import { applyOverlay, type JobPool, type JobResult, type Overlay } from '../core/overlay.ts'
import type { DataStore } from '../core/platform.ts'
import { diskFileSystem } from './disk.ts'
import { git } from './git.ts'
import type { JobMachine } from './machine.ts'

/** Writes a file with a rename, which replaces it atomically, so a crash leaves no part of it. */
function writeAtomic(path: string, value: unknown): void {
  const temporary = `${path}.${crypto.randomUUID()}.tmp`
  writeFileSync(temporary, JSON.stringify(value))
  renameSync(temporary, path)
}

/**
 * The job pool of a run on this machine: `size` checkouts of the base commit under `dir`, each with its machine. A job
 * takes a free slot, resets it to the base, writes its layers of overlays into it, and runs its commands. The reset
 * keeps the files that git ignores, such as node_modules, so the setup runs one time for each slot.
 *
 * The pool keeps each result by its job key in `dir`/results, so a new pool on the same `dir` reads them (section 8.1).
 * `image` is the identity of the machine image, which is part of the key: a Docker image ID, or `host`.
 *
 * Each job runs detached on its machine, and the pool records it in `dir`/running while it runs. A new pool on the same
 * `dir` finds these jobs before it gives out a slot: their slots stay busy until the jobs end, and a call with the key
 * of such a job gets its result. A job that the machine cannot find any more runs again at the next call (SD9).
 */
export function nodeJobPool(options: {
  repo: string
  dir: string
  base: string
  size: number
  config: RepoConfig
  store: DataStore
  machine: (tree: string) => JobMachine
  image: string
}): JobPool {
  type Slot = { index: number; tree: string; machine?: JobMachine; setup?: () => Promise<CheckResult | null> }
  /** The hash and the mode of each output file of a transform before its command, or null for an absent file. */
  type Snapshot = [path: string, file: { sha256: string; mode: number } | null][]
  /** Runs the job of `key` in the slot. A transform gives the snapshot of its files. */
  type Run = (key: string, name: string, command: string, before?: Snapshot) => Promise<CheckResult>
  const slots: Slot[] = Array.from({ length: options.size }, (_, index) => ({ index, tree: join(options.dir, `slot-${index + 1}`) }))
  const free = [...slots]
  const waiting: ((slot: Slot) => void)[] = []
  const take = () => new Promise<Slot>((resolve) => (free.length > 0 ? resolve(free.shift()!) : waiting.push(resolve)))
  const give = (slot: Slot) => (waiting.length > 0 ? waiting.shift()!(slot) : free.push(slot))
  const commandEnv = commandOptions(options.config)

  /** The output of a command in a slot. A transform also gives the changes to its files. */
  type Outcome = { result: CheckResult; overlay?: Overlay }
  /** A kept result. `retried`: the key ran one more time after a failure, which occurs at most one time (D14, SG3). */
  type Kept = Outcome & { retried: boolean }
  /** The kept result of a key for one call. `ran`: the key ran in this call. `flaky`: it passed after a failure. */
  type Answer = { kept: Kept; ran: boolean; flaky: boolean }
  const keptDir = join(options.dir, 'results')
  const keptPath = (key: string) => join(keptDir, `${key}.json`)
  const read = (key: string): Kept | null => (existsSync(keptPath(key)) ? (JSON.parse(readFileSync(keptPath(key), 'utf8')) as Kept) : null)
  const keep = (key: string, kept: Kept) => {
    mkdirSync(keptDir, { recursive: true })
    writeAtomic(keptPath(key), kept)
  }

  /** A job that runs in a slot. `start`: ms since the epoch. `retried` goes to its kept result. */
  type Running = { key: string; slot: number; start: number; timeoutMs: number; name: string; command: string; retried: boolean; before?: Snapshot }
  const runningDir = join(options.dir, 'running')
  const runningPath = (key: string) => join(runningDir, `${key}.json`)
  const record = (running: Running) => {
    mkdirSync(runningDir, { recursive: true })
    writeAtomic(runningPath(running.key), running)
  }
  const unrecord = (key: string) => rmSync(runningPath(key), { force: true })
  const machineOf = (slot: Slot) => (slot.machine ??= options.machine(slot.tree))
  const checkResult = (name: string, command: string, result: { exit_code: number | null; output: string }): CheckResult => ({ name, command, status: result.exit_code === 0 ? 'pass' : 'fail', ...result })

  /** The hash and the mode of each file. An overlay holds only files, so a symlink or a directory throws. A symlink can also point out of the slot. */
  const snapshot = async (tree: FileSystem.FileSystem, files: string[]): Promise<Snapshot> =>
    Promise.all(
      files.map(async (path): Promise<Snapshot[number]> => {
        const info = await tree.lstat!(`/${path}`)
        if (!info) return [path, null]
        if (info.kind !== 'file') throw new Error(`${path} is a ${info.kind}, and the output of a script must be a file`)
        return [path, { sha256: createHash('sha256').update(await tree.read(`/${path}`)).digest('hex'), mode: info.mode & 0o777 }]
      }),
    )
  /** The result of a transform with the changes to its files since `before` as an overlay. */
  const changes = async (tree: FileSystem.FileSystem, before: Snapshot, result: CheckResult): Promise<Outcome> => {
    const overlay: Overlay = {}
    try {
      const after = await snapshot(tree, before.map(([path]) => path))
      for (const [index, [path, file]] of after.entries()) {
        const was = before[index]![1]
        if (!file) {
          if (was) overlay[path] = null
        } else if (!was || was.mode !== file.mode || was.sha256 !== file.sha256) {
          const data = await tree.read(`/${path}`)
          overlay[path] = { blob: await options.store.put(data), mode: file.mode, size: data.length }
        }
      }
    } catch (error) {
      return { result: { ...result, status: 'fail' as const, output: `${result.output}\n${(error as Error).message}\n` }, overlay: {} }
    }
    return { result, overlay }
  }
  const keyOf = (layers: Overlay[], command: string, outputs?: string[]) =>
    jobKey({ base: options.base, layers, command, image: options.image, setup: options.config.setup, env: commandEnv.env, timeoutMs: commandEnv.timeoutMs, ...(outputs ? { outputs } : {}) })

  // The last call of the pool for each key. A call starts after the calls before it with one of its keys.
  const queues = new Map<string, Promise<unknown>>()
  const locked = <T>(keys: string[], use: () => Promise<T>): Promise<T> => {
    const unique = [...new Set(keys)]
    const done = Promise.all(unique.map((key) => queues.get(key))).then(use)
    const tail = done.catch(() => undefined)
    for (const key of unique) queues.set(key, tail)
    void tail.then(() => {
      for (const key of unique) if (queues.get(key) === tail) queues.delete(key)
    })
    return done
  }

  /** Runs `use` in a free slot with the layers on the base. A failed setup gives `failed` instead. */
  const job = async <T>(layers: Overlay[], retried: boolean, use: (tree: FileSystem.FileSystem, run: Run) => Promise<T>, failed: (setup: CheckResult) => T): Promise<T> => {
    const slot = await take()
    try {
      mkdirSync(options.dir, { recursive: true })
      if (!existsSync(slot.tree)) await git(options.repo, 'worktree', 'add', '--detach', slot.tree, options.base)
      else {
        await git(slot.tree, 'checkout', '--force', '--detach', options.base)
        await git(slot.tree, 'clean', '-fdq')
      }
      const tree = diskFileSystem(slot.tree)
      for (const overlay of layers) await applyOverlay(tree, overlay, options.store)
      const machine = machineOf(slot)
      const run: Run = async (key, name, command, before) => {
        record({ key, slot: slot.index, start: Date.now(), timeoutMs: commandEnv.timeoutMs, name, command, retried, ...(before ? { before } : {}) })
        try {
          return checkResult(name, command, await machine.runJob(key, command, commandEnv))
        } catch (error) {
          unrecord(key)
          throw error
        }
      }
      // The setup has no key, so it runs attached, and a stopped host runs it again.
      const setup = await (slot.setup ??= setupOnce(options.config, async (command) => checkResult('setup', command, await machine.run(command, commandEnv))))()
      return setup ? failed(setup) : await use(tree, run)
    } finally {
      give(slot)
    }
  }

  /**
   * Gives the result of each key: the kept result, or the result of a new run. Two calls with one key share one run.
   * With `retry`, a failed key runs one more time, at most one time for each key. `attempt` runs the jobs of the
   * indices in one slot, or gives the failed setup, which the pool never keeps. A record of a job goes after its result is kept.
   */
  const answer = (keys: string[], retry: boolean, attempt: (indices: number[], retried: boolean) => Promise<Outcome[] | CheckResult>) =>
    locked(keys, async (): Promise<{ setup: CheckResult } | { answers: Answer[] }> => {
      const unique = [...new Set(keys)]
      const records = new Map(unique.map((key) => [key, read(key)]))
      // The keys that ran in this call, with true for a pass after a failure.
      const ran = new Map<string, boolean>()
      const runKeys = async (todo: string[], retried: boolean) => {
        if (todo.length === 0) return null
        const outcomes = await attempt(todo.map((key) => keys.indexOf(key)), retried)
        if (!Array.isArray(outcomes)) return outcomes
        for (const [index, key] of todo.entries()) {
          const kept = { ...outcomes[index]!, retried }
          keep(key, kept)
          unrecord(key)
          records.set(key, kept)
          ran.set(key, retried && kept.result.status === 'pass')
        }
        return null
      }
      const failed = (key: string) => {
        const kept = records.get(key)
        return kept?.result.status === 'fail' && !kept.retried
      }
      const setup = (await runKeys(unique.filter((key) => !records.get(key)), false)) ?? (retry ? await runKeys(unique.filter(failed), true) : null)
      if (setup) return { setup }
      return { answers: keys.map((key) => ({ kept: records.get(key)!, ran: ran.has(key), flaky: ran.get(key) === true })) }
    })

  /** Keeps the result of a recorded job after its end. A job that the machine cannot find any more keeps nothing. */
  const recover = async (slot: Slot, running: Running) => {
    const ended = await machineOf(slot).findJob(running.key, { timeoutMs: running.timeoutMs })
    if (ended) {
      const result = checkResult(running.name, running.command, ended)
      const outcome = running.before ? await changes(diskFileSystem(slot.tree), running.before, result) : { result }
      keep(running.key, { ...outcome, retried: running.retried })
    }
    unrecord(running.key)
  }
  // The jobs of an earlier pool on this dir. Their slots leave the free list before the first call takes a slot.
  const recorded = existsSync(runningDir)
    ? readdirSync(runningDir)
        .filter((file) => file.endsWith('.json'))
        .map((file) => JSON.parse(readFileSync(join(runningDir, file), 'utf8')) as Running)
    : []
  for (const running of recorded) if (!slots[running.slot]) unrecord(running.key)
  for (const slot of slots) {
    // The jobs of a run in one slot, in the order of their start.
    const jobs = recorded.filter((running) => running.slot === slot.index).sort((a, b) => a.start - b.start)
    if (jobs.length === 0) continue
    free.splice(free.indexOf(slot), 1)
    locked(
      jobs.map((running) => running.key),
      async () => {
        try {
          for (const running of jobs) await recover(slot, running)
        } finally {
          give(slot)
        }
      },
    ).catch(() => {
      // The record stays for the next pool, and a call with its key runs the job again.
    })
  }

  /** The result for the caller: with its name, and kept when nothing ran. */
  const resultOf = (name: string, { kept, ran, flaky }: Answer): JobResult => ({ ...kept.result, name, ...(ran ? (flaky ? { flaky: true } : {}) : { kept: true }) })

  return {
    async run(layers, commands, jobOptions) {
      const keys = await Promise.all(commands.map(({ command }) => keyOf(layers, command)))
      const answered = await answer(keys, jobOptions?.retry === true, (indices, retried) =>
        job<Outcome[] | CheckResult>(
          layers,
          retried,
          async (_, run) => {
            const outcomes: Outcome[] = []
            for (const index of indices) outcomes.push({ result: await run(keys[index]!, commands[index]!.name, commands[index]!.command) })
            return outcomes
          },
          (setup) => setup,
        ),
      )
      if ('setup' in answered) return [answered.setup]
      return answered.answers.map((each, index) => resultOf(commands[index]!.name, each))
    },
    async transform(layers, { name, command }, files, jobOptions) {
      const key = await keyOf(layers, command, files)
      const change = async (tree: FileSystem.FileSystem, run: Run): Promise<Outcome> => {
        const before = await snapshot(tree, files)
        return changes(tree, before, await run(key, name, command, before))
      }
      const answered = await answer([key], jobOptions?.retry === true, (_, retried) => job<Outcome[] | CheckResult>(layers, retried, async (tree, run) => [await change(tree, run)], (setup) => setup))
      if ('setup' in answered) return { result: answered.setup, overlay: {} }
      const [each] = answered.answers
      return { result: resultOf(name, each!), overlay: each!.kept.overlay ?? {} }
    },
  }
}
