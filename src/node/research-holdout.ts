import { createHash } from 'node:crypto'
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { artifactId } from '../core/artifacts.ts'
import { commandOptions, quote, type RepoConfig } from '../core/checks.ts'
import type { HoldoutHost } from '../core/research-confirmation.ts'
import { fillCommand } from '../core/research.ts'
import { StopError } from '../core/stop.ts'
import { git, isUnder } from './git.ts'
import type { PrivateMachineFactory } from './machine.ts'

/** A private partition belongs to a notebook clone, across run directories, branches and worktrees. */
export function privateHoldout(
  repo: string, base: string, run: string, config: RepoConfig, machine: PrivateMachineFactory, runsDir: string, file?: string,
): HoldoutHost {
  const research = config.research!
  const pin = research.confirmation!.sha256
  const dataset = async () => {
    let bytes: Uint8Array
    try {
      if (!file || !isAbsolute(file) || !lstatSync(file).isFile() || isUnder(realpathSync(file), repo) || isUnder(realpathSync(file), runsDir)) throw new Error()
      bytes = readFileSync(file)
    } catch {
      throw new StopError('set SOPHON_HOLDOUT_FILE to a private regular file outside the notebook and run store with an absolute path')
    }
    if (!bytes.length || await artifactId(bytes) !== pin) throw new StopError('private data do not match the frozen holdout SHA-256')
    return bytes
  }
  const registry = async () => {
    const dir = (await git(repo, 'rev-parse', '--path-format=absolute', '--git-common-dir')).trim()
    const db = new DatabaseSync(join(dir, 'sophon-holdouts.sqlite'))
    db.exec(`PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS uses (
        attempt INTEGER PRIMARY KEY, digest TEXT NOT NULL UNIQUE, run TEXT NOT NULL, selection TEXT NOT NULL, replay INTEGER NOT NULL DEFAULT 0
      )`)
    return db
  }
  return {
    async check(previous) {
      const bytes = await dataset()
      // Refuse a byte-for-byte copy in the base checkout even if the supplied copy is outside the repository.
      const blob = createHash(base.length === 64 ? 'sha256' : 'sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex')
      if ((await git(repo, 'ls-tree', '-r', '-z', base)).split('\0').some(entry => entry.split('\t', 1)[0]!.endsWith(' blob ' + blob)))
        throw new StopError('the private holdout is already in the trusted notebook')
      const db = await registry()
      try {
        const used = db.prepare('SELECT run, selection FROM uses WHERE digest = ?').get(pin)
        if (used ? used.run !== run || used.selection !== previous : previous !== undefined)
          throw new StopError('the holdout has already been reserved or its original reservation is missing')
      } finally {
        db.close()
      }
    },
    async execute(mode, selection) {
      const hash = await artifactId(selection)
      const bytes = await dataset()
      const db = await registry()
      let attempt: number
      try {
        // Each statement claims a unique use atomically, before even starting a private command.
        const row = mode === 'evaluate'
          ? db.prepare('INSERT OR IGNORE INTO uses (digest, run, selection) VALUES (?, ?, ?) RETURNING attempt').get(pin, run, hash)
          : db.prepare('UPDATE uses SET replay = 1 WHERE digest = ? AND run = ? AND selection = ? AND replay = 0 RETURNING attempt').get(pin, run, hash)
        if (!row) throw new StopError('holdout reservation refused')
        attempt = Number(row.attempt)
      } finally {
        db.close()
      }
      // Never execute a builder's checkout or write private data into the notebook, workspaces or run store.
      const root = mkdtempSync(join(tmpdir(), 'sophon-private-'))
      const tree = join(root, 'base')
      try {
        await git(repo, 'worktree', 'add', '--detach', tree, base)
        try {
          const box = machine(tree)
          try {
            const options = commandOptions(config)
            if (config.setup && (await box.setup.run(config.setup, options)).exit_code !== 0) throw new StopError('private command setup failed')
            const offline = await box.seal()
            await git(tree, 'diff', '--quiet', base, '--').catch(() => {
              throw new StopError('private command setup changed the trusted base')
            })
            const folder = '.sophon-' + crypto.randomUUID()
            const selectionPath = folder + '.json'
            const holdoutPath = folder + '.bin'
            writeFileSync(join(tree, selectionPath), selection, { flag: 'wx', mode: 0o400 })
            writeFileSync(join(tree, holdoutPath), bytes, { flag: 'wx', mode: 0o400 })
            const template = mode === 'evaluate' ? research.commands.evaluate : research.confirmation!.reproduce
            const command = fillCommand(template, { selection: quote(selectionPath), holdout: quote(holdoutPath) })
            const result = await offline.run(command, { env: [], timeoutMs: research.timeouts?.[mode] ?? options.timeoutMs })
            if (result.exit_code !== 0) throw new StopError(`private ${mode} failed (exit ${result.exit_code ?? 'timeout'}). The holdout remains spent.`)
            if (await artifactId(readFileSync(join(tree, selectionPath))) !== hash || await artifactId(readFileSync(join(tree, holdoutPath))) !== pin)
              throw new StopError('private command changed a frozen input')
            return { output: result.output, attempt }
          } finally {
            await box.release()
          }
        } finally {
          await git(repo, 'worktree', 'remove', '--force', tree)
        }
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
  }
}
