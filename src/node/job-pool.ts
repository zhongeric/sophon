import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { FileSystem } from 'nanocode-ts/bash'
import { commandOptions, setupOnce, type CheckResult, type Machine, type RepoConfig } from '../core/checks.ts'
import { applyOverlay, type JobPool, type Overlay } from '../core/overlay.ts'
import type { DataStore } from '../core/platform.ts'
import { diskFileSystem } from './disk.ts'
import { git } from './git.ts'

/**
 * The job pool of a run on this machine: `size` checkouts of the base commit under `dir`, each with its machine. A job
 * takes a free slot, resets it to the base, writes its layers of overlays into it, and runs its commands. The reset
 * keeps the files that git ignores, such as node_modules, so the setup runs one time for each slot.
 */
export function nodeJobPool(options: {
  repo: string
  dir: string
  base: string
  size: number
  config: RepoConfig
  store: DataStore
  machine: (tree: string) => Machine
}): JobPool {
  type Slot = { tree: string; machine?: Machine; setup?: () => Promise<CheckResult | null> }
  type Run = (name: string, command: string) => Promise<CheckResult>
  const free: Slot[] = Array.from({ length: options.size }, (_, index) => ({ tree: join(options.dir, `slot-${index + 1}`) }))
  const waiting: ((slot: Slot) => void)[] = []
  const take = () => new Promise<Slot>((resolve) => (free.length > 0 ? resolve(free.shift()!) : waiting.push(resolve)))
  const give = (slot: Slot) => (waiting.length > 0 ? waiting.shift()!(slot) : free.push(slot))
  const commandEnv = commandOptions(options.config)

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

  return {
    run: (layers, commands) =>
      job(
        layers,
        async (_, run) => {
          const results: CheckResult[] = []
          for (const { name, command } of commands) results.push(await run(name, command))
          return results
        },
        (setup) => [setup],
      ),
    transform: (layers, { name, command }, files) =>
      job(
        layers,
        async (tree, run) => {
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
        },
        (setup) => ({ result: setup, overlay: {} }),
      ),
  }
}
