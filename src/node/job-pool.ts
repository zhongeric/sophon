import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { commandOptions, setupOnce, type CheckResult, type Machine, type RepoConfig } from '../core/checks.ts'
import { applyOverlay, type JobPool } from '../core/overlay.ts'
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
  const free: Slot[] = Array.from({ length: options.size }, (_, index) => ({ tree: join(options.dir, `slot-${index + 1}`) }))
  const waiting: ((slot: Slot) => void)[] = []
  const take = () => new Promise<Slot>((resolve) => (free.length > 0 ? resolve(free.shift()!) : waiting.push(resolve)))
  const give = (slot: Slot) => (waiting.length > 0 ? waiting.shift()!(slot) : free.push(slot))
  const commandEnv = commandOptions(options.config)
  return {
    async run(layers, commands) {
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
        const run = async (name: string, command: string): Promise<CheckResult> => {
          const result = await machine.run(command, commandEnv)
          return { name, command, status: result.exit_code === 0 ? 'pass' : 'fail', ...result }
        }
        const failed = await (slot.setup ??= setupOnce(options.config, (command) => run('setup', command)))()
        if (failed) return [failed]
        const results: CheckResult[] = []
        for (const { name, command } of commands) results.push(await run(name, command))
        return results
      } finally {
        give(slot)
      }
    },
  }
}
