import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FileSystem } from 'nanocode-ts/bash'
import { commandOptions, setupOnce, type CheckResult, type Machine, type RepoConfig } from '../core/checks.ts'
import { jobKey } from '../core/job-keys.ts'
import { applyOverlay, type JobPool, type JobResult, type Overlay } from '../core/overlay.ts'
import type { DataStore } from '../core/platform.ts'
import { diskFileSystem } from './disk.ts'
import { git } from './git.ts'

/**
 * The job pool of a run on this machine: `size` checkouts of the base commit under `dir`, each with its machine. A job
 * takes a free slot, resets it to the base, writes its layers of overlays into it, and runs its commands. The reset
 * keeps the files that git ignores, such as node_modules, so the setup runs one time for each slot.
 *
 * The pool keeps each result by its job key in `dir`/results, so a new pool on the same `dir` reads them (section 8.1).
 * `image` is the identity of the machine image, which is part of the key: a Docker image ID, or `host`.
 */
export function nodeJobPool(options: {
  repo: string
  dir: string
  base: string
  size: number
  config: RepoConfig
  store: DataStore
  machine: (tree: string) => Machine
  image: string
}): JobPool {
  type Slot = { tree: string; machine?: Machine; setup?: () => Promise<CheckResult | null> }
  type Run = (name: string, command: string) => Promise<CheckResult>
  const free: Slot[] = Array.from({ length: options.size }, (_, index) => ({ tree: join(options.dir, `slot-${index + 1}`) }))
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
    // A rename replaces the file atomically, so a crash leaves no part of a result.
    const temporary = `${keptPath(key)}.${crypto.randomUUID()}.tmp`
    writeFileSync(temporary, JSON.stringify(kept))
    renameSync(temporary, keptPath(key))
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
  const job = async <T>(layers: Overlay[], use: (tree: FileSystem.FileSystem, run: Run) => Promise<T>, failed: (setup: CheckResult) => T): Promise<T> => {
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
      const machine = (slot.machine ??= options.machine(slot.tree))
      const run: Run = async (name, command) => {
        const result = await machine.run(command, commandEnv)
        return { name, command, status: result.exit_code === 0 ? 'pass' : 'fail', ...result }
      }
      const setup = await (slot.setup ??= setupOnce(options.config, (command) => run('setup', command)))()
      return setup ? failed(setup) : await use(tree, run)
    } finally {
      give(slot)
    }
  }

  /**
   * Gives the result of each key: the kept result, or the result of a new run. Two calls with one key share one run.
   * With `retry`, a failed key runs one more time, at most one time for each key. `attempt` runs the jobs of the
   * indices in one slot, or gives the failed setup, which the pool never keeps.
   */
  const answer = (keys: string[], retry: boolean, attempt: (indices: number[]) => Promise<Outcome[] | CheckResult>) =>
    locked(keys, async (): Promise<{ setup: CheckResult } | { answers: Answer[] }> => {
      const unique = [...new Set(keys)]
      const records = new Map(unique.map((key) => [key, read(key)]))
      // The keys that ran in this call, with true for a pass after a failure.
      const ran = new Map<string, boolean>()
      const runKeys = async (todo: string[], retried: boolean) => {
        if (todo.length === 0) return null
        const outcomes = await attempt(todo.map((key) => keys.indexOf(key)))
        if (!Array.isArray(outcomes)) return outcomes
        for (const [index, key] of todo.entries()) {
          const kept = { ...outcomes[index]!, retried }
          keep(key, kept)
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

  /** The result for the caller: with its name, and kept when nothing ran. */
  const resultOf = (name: string, { kept, ran, flaky }: Answer): JobResult => ({ ...kept.result, name, ...(ran ? (flaky ? { flaky: true } : {}) : { kept: true }) })

  return {
    async run(layers, commands, jobOptions) {
      const keys = await Promise.all(commands.map(({ command }) => keyOf(layers, command)))
      const answered = await answer(keys, jobOptions?.retry === true, (indices) =>
        job<Outcome[] | CheckResult>(
          layers,
          async (_, run) => {
            const outcomes: Outcome[] = []
            for (const { name, command } of indices.map((index) => commands[index]!)) outcomes.push({ result: await run(name, command) })
            return outcomes
          },
          (setup) => setup,
        ),
      )
      if ('setup' in answered) return [answered.setup]
      return answered.answers.map((each, index) => resultOf(commands[index]!.name, each))
    },
    async transform(layers, { name, command }, files, jobOptions) {
      const change = async (tree: FileSystem.FileSystem, run: Run): Promise<Outcome> => {
        const file = async (path: string) => {
          const info = await tree.lstat!(`/${path}`)
          if (!info) return null
          // An overlay holds only files. A symlink can also point out of the slot.
          if (info.kind !== 'file') throw new Error(`${path} is a ${info.kind}, and the output of a script must be a file`)
          return { data: await tree.read(`/${path}`), mode: info.mode & 0o777 }
        }
        const before = await Promise.all(files.map(file))
        const result = await run(name, command)
        const overlay: Overlay = {}
        try {
          for (const [index, path] of files.entries()) {
            const after = await file(path)
            const was = before[index]
            if (!after) {
              if (was) overlay[path] = null
            } else if (!was || was.mode !== after.mode || !Buffer.from(was.data).equals(after.data)) {
              overlay[path] = { blob: await options.store.put(after.data), mode: after.mode, size: after.data.length }
            }
          }
        } catch (error) {
          return { result: { ...result, status: 'fail' as const, output: `${result.output}\n${(error as Error).message}\n` }, overlay: {} }
        }
        return { result, overlay }
      }
      const keys = [await keyOf(layers, command, files)]
      const answered = await answer(keys, jobOptions?.retry === true, () => job<Outcome[] | CheckResult>(layers, async (tree, run) => [await change(tree, run)], (setup) => setup))
      if ('setup' in answered) return { result: answered.setup, overlay: {} }
      const [each] = answered.answers
      return { result: resultOf(name, each!), overlay: each!.kept.overlay ?? {} }
    },
  }
}
