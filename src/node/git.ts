import { execFile } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { markedFiles } from '../core/merge.ts'
import type { Branch, Branches, Frozen, Repo } from '../core/platform.ts'
import type { RootFiles } from '../core/profiles.ts'
import type { ResearchFiles } from '../core/research.ts'
import { withoutHostSecrets } from '../core/secrets.ts'
import { gh } from './channels.ts'
import { diskFileSystem } from './disk.ts'

const exec = promisify(execFile)
const maxOutputBytes = 512 * 1024 * 1024

/** The host's git never runs repository hooks or an fsmonitor, so files in the tree cannot run code through it. */
const hardened = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.quotePath=false']

/**
 * The `git worktree` commands of each repository, one at a time. Parallel builders add their worktrees at the same
 * time, and a `worktree add` that reads the half-written metadata of another fails with "failed to read
 * .git/worktrees/<name>/commondir".
 */
const worktreeQueues = new Map<string, Promise<void>>()

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const run = async () => (await exec('git', [...hardened, ...args], { cwd, env: withoutHostSecrets(process.env), maxBuffer: maxOutputBytes })).stdout
  if (args[0] !== 'worktree') return run()
  const key = resolve(cwd)
  const result = (worktreeQueues.get(key) ?? Promise.resolve()).then(run)
  const settled: Promise<void> = result.then(
    () => undefined,
    () => undefined,
  )
  worktreeQueues.set(key, settled)
  void settled.then(() => {
    if (worktreeQueues.get(key) === settled) worktreeQueues.delete(key)
  })
  return result
}

/** The hardened git for a command that can wait for the user, such as a signature: no terminal prompt, and a stop after `timeout` ms. */
export async function gitUnattended(cwd: string, timeout: number, ...args: string[]): Promise<string> {
  const env = { ...withoutHostSecrets(process.env), GIT_TERMINAL_PROMPT: '0' }
  const { stdout } = await exec('git', [...hardened, ...args], { cwd, env, timeout, maxBuffer: maxOutputBytes })
  return stdout
}

/** How the host commits. The signing check sets it before the first commit. */
export type GitCommits = { unsigned: boolean }

/** Unsigned mode turns off the signature of the user git config. Signed mode keeps that config. */
const signature = (commits: GitCommits): string[] => (commits.unsigned ? ['-c', 'commit.gpgsign=false'] : [])

/**
 * Freezes the review target: a worktree of `head` on its own branch, and the merge base with `base`. With `from`, the
 * pass reviews only the changes after that commit (D22).
 */
export async function freeze(repo: string, base: string, head: string, tree: string, branch: string, from?: string): Promise<Frozen> {
  const headSha = (await git(repo, 'rev-parse', '--verify', `${head}^{commit}`)).trim()
  const baseSha = (await git(repo, 'merge-base', base, headSha)).trim()
  const scope = from === undefined ? {} : { from: (await git(repo, 'rev-parse', '--verify', `${from}^{commit}`)).trim() }
  if (!existsSync(tree)) await git(repo, 'worktree', 'add', '-b', branch, tree, headSha)
  return { base: baseSha, head: headSha, branch, location: `worktree ${tree}`, ...scope }
}

export function diff(tree: string, from: string, to: string): Promise<string> {
  return git(tree, 'diff', '--no-color', '--no-ext-diff', `${from}..${to}`)
}

/** Files that exist after the change: added, copied, modified, renamed. */
export async function changedFiles(tree: string, from: string, to: string): Promise<string[]> {
  const names = await git(tree, 'diff', '--name-only', '--diff-filter=ACMR', `${from}..${to}`)
  return names.split('\n').filter(Boolean)
}

/** Every path that the change touches: the changed files, the deleted files, and the old path of each rename. */
export async function touchedFiles(tree: string, from: string, to: string): Promise<string[]> {
  const names = await git(tree, 'diff', '--name-only', '--no-renames', `${from}..${to}`)
  return names.split('\n').filter(Boolean)
}

/** Files that the host committed. Files that an agent created are not in this list until the host commits them. */
export async function trackedFiles(tree: string): Promise<string[]> {
  const names = await git(tree, 'ls-files', '--cached')
  return names.split('\n').filter(Boolean)
}

/**
 * Commits every change in the worktree. Does nothing when nothing changed. A merge in progress always commits, so that
 * its merge commit gets the second parent, also when the resolved tree is the same as the head.
 */
export async function commitAll(tree: string, message: string, commits: GitCommits): Promise<void> {
  await git(tree, 'add', '-A')
  const staged = await git(tree, 'diff', '--cached', '--name-only')
  if (staged.trim() !== '' || (await mergeInProgress(tree))) await git(tree, ...signature(commits), 'commit', '--no-verify', '-m', message)
}

/** True while the worktree has a merge in progress, that is, a MERGE_HEAD. */
async function mergeInProgress(tree: string): Promise<boolean> {
  try {
    await git(tree, 'rev-parse', '-q', '--verify', 'MERGE_HEAD')
    return true
  } catch {
    return false
  }
}

export async function currentCommit(tree: string): Promise<string> {
  return (await git(tree, 'rev-parse', 'HEAD')).trim()
}

/** `from`: the head of an earlier pass, when a pass reviews only the changes after it (D22). */
export type GitSource = { repo: string; base: string; head: string; from?: string }

/**
 * A local git repository: the review runs in a worktree of its own, on branch `branch`. A resumed run after a release
 * has no worktree. Each git method recreates it from the branch, and the loop calls one before an agent reads the tree.
 */
export function gitRepo(source: GitSource, tree: string, branch: string, commits: GitCommits = { unsigned: false }): Repo {
  const ensure = async () => {
    if (existsSync(tree) || !(await branchExists(source.repo, branch))) return
    await git(source.repo, 'worktree', 'prune')
    await git(source.repo, 'worktree', 'add', tree, branch)
  }
  const inTree =
    <A extends unknown[], T>(run: (...args: A) => Promise<T>) =>
    async (...args: A) => {
      await ensure()
      return run(...args)
    }
  return {
    tree: diskFileSystem(tree),
    freeze: () => freeze(source.repo, source.base, source.head, tree, branch, source.from),
    diff: inTree((from: string, to: string) => diff(tree, from, to)),
    changedFiles: inTree((from: string, to: string) => changedFiles(tree, from, to)),
    touchedFiles: inTree((from: string, to: string) => touchedFiles(tree, from, to)),
    committedFiles: inTree(() => trackedFiles(tree)),
    commit: inTree((message: string) => commitAll(tree, message, commits)),
    head: inTree(() => currentCommit(tree)),
    ship: inTree(async ({ pr, headRef }: { pr: number; headRef: string }) => {
      await git(tree, 'push', 'origin', `HEAD:refs/heads/${headRef}`)
      const run = gh(tree)
      if ((JSON.parse(await run(['pr', 'view', String(pr), '--json', 'isDraft'])) as { isDraft: boolean }).isDraft) await run(['pr', 'ready', String(pr)])
    }),
    async pullState(pr) {
      const { state } = JSON.parse(await gh(source.repo)(['pr', 'view', String(pr), '--json', 'state'])) as { state: string }
      return state === 'MERGED' ? 'merged' : state === 'CLOSED' ? 'closed' : 'open'
    },
    async deleteBranch() {
      // A local --base run can have no origin.
      const remotes = (await git(source.repo, 'remote')).split('\n')
      if (remotes.includes('origin') && (await remoteBranchExists(source.repo, branch))) await git(source.repo, 'push', 'origin', '--delete', `refs/heads/${branch}`)
      await deleteLocalBranch(source.repo, branch)
    },
    release: () => removeWorktrees(source.repo, (path) => isUnder(path, tree)),
  }
}

/** The worktrees of the repository, with the branch of each, or null for a detached worktree. */
async function worktrees(repo: string): Promise<{ path: string; branch: string | null }[]> {
  // A worktree whose directory is gone stays registered until a prune, and blocks a new worktree of its branch.
  await git(repo, 'worktree', 'prune')
  return (await git(repo, 'worktree', 'list', '--porcelain'))
    .split('\n\n')
    .filter(Boolean)
    .map((block) => {
      const lines = block.split('\n')
      const path = lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length) ?? ''
      const ref = lines.find((line) => line.startsWith('branch '))?.slice('branch '.length)
      return { path, branch: ref?.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null }
    })
}

/** True when `path` is `dir` or inside it. git gives real paths, so a symlinked temp directory compares by its real path too. */
export function isUnder(path: string, dir: string): boolean {
  const roots = [resolve(dir), ...(existsSync(dir) ? [realpathSync(dir)] : [])]
  return roots.some((root) => path === root || path.startsWith(root + sep))
}

/** Removes the worktrees that `match` selects, never the main worktree. Their branches stay. */
async function removeWorktrees(repo: string, match: (path: string, branch: string | null) => boolean): Promise<void> {
  const [, ...linked] = await worktrees(repo)
  for (const entry of linked) if (match(entry.path, entry.branch)) await git(repo, 'worktree', 'remove', '--force', entry.path)
}

/** Removes the worktrees under `dir`, for example the checkouts of a run that ended. Their branches stay. */
export const removeWorktreesUnder = (repo: string, dir: string) => removeWorktrees(repo, (path) => isUnder(path, dir))

/** Removes the worktree of the branch, wherever it is, then deletes the branch. An absent branch counts as deleted. */
async function deleteLocalBranch(repo: string, name: string): Promise<void> {
  await removeWorktrees(repo, (_path, branch) => branch === name)
  // -D: a squash merge or a merge on GitHub leaves the branch unmerged in the local history.
  if (await branchExists(repo, name)) await git(repo, 'branch', '-D', name)
}

/** Where the worktree of a branch lives, under the run's directory. */
export const worktreePath = (dir: string, name: string) => join(dir, name.replace(/\//g, '-'))

async function branchExists(repo: string, name: string): Promise<boolean> {
  try {
    await git(repo, 'show-ref', '--verify', '--quiet', `refs/heads/${name}`)
    return true
  } catch {
    return false
  }
}

/** True when origin has the branch. `git ls-remote --exit-code` exits with 2 when no ref matches. */
async function remoteBranchExists(repo: string, name: string): Promise<boolean> {
  try {
    await git(repo, 'ls-remote', '--exit-code', '--heads', 'origin', `refs/heads/${name}`)
    return true
  } catch (error) {
    if ((error as { code?: unknown }).code === 2) return false
    throw error
  }
}

function gitBranch(tree: string, name: string, commits: GitCommits): Branch {
  return {
    name,
    tree: diskFileSystem(tree),
    head: () => currentCommit(tree),
    changedFiles: (from, to) => changedFiles(tree, from, to),
    touchedFiles: (from, to) => touchedFiles(tree, from, to),
    committedFiles: () => trackedFiles(tree),
    async pending() {
      // Staging shows new files in the diff. The reset after it keeps the index as it was, so run_tests still sees only committed files.
      // A plain reset removes MERGE_HEAD, so during a merge only the index goes back to the head, and the merge stays.
      const merging = await mergeInProgress(tree)
      await git(tree, 'add', '-A')
      try {
        const patch = await git(tree, 'diff', '--cached', '--no-color', '--no-ext-diff')
        const names = await git(tree, 'diff', '--cached', '--name-only', '--diff-filter=ACMRT')
        const removed = await git(tree, 'diff', '--cached', '--name-only', '--no-renames', '--diff-filter=D')
        return { diff: patch, changed: names.split('\n').filter(Boolean), removed: removed.split('\n').filter(Boolean) }
      } finally {
        await (merging ? git(tree, 'read-tree', 'HEAD') : git(tree, 'reset', '-q'))
      }
    },
    commit: (message) => commitAll(tree, message, commits),
    /** A fast-forward when it can, else a merge commit. A failed merge is aborted, so that a resume starts from a clean worktree. */
    async merge(ref, message) {
      try {
        await git(tree, ...signature(commits), 'merge', '--ff', '--no-edit', '-m', message, ref)
      } catch (error) {
        await git(tree, 'merge', '--abort').catch(() => undefined)
        throw error
      }
    },
    mergeBaseWith: async (commit) => (await git(tree, 'merge-base', 'HEAD', commit)).trim(),
    async mergeCommit(commit, message) {
      const files = await touchedFiles(tree, (await git(tree, 'merge-base', 'HEAD', commit)).trim(), commit)
      try {
        await git(tree, ...signature(commits), 'merge', '--no-ff', '--no-edit', '-m', message, commit)
        return { files, conflicts: [] }
      } catch (error) {
        // A conflict keeps the merge in progress for the fixer. Any other failure leaves a clean worktree.
        const conflicts = (await git(tree, 'diff', '--name-only', '--diff-filter=U')).split('\n').filter(Boolean)
        if (conflicts.length > 0) return { files, conflicts }
        await git(tree, 'merge', '--abort').catch(() => undefined)
        throw error
      }
    },
    async finishMerge(files, message) {
      const marked = await markedFiles(diskFileSystem(tree), files)
      if (marked.length === 0 && (await mergeInProgress(tree))) await commitAll(tree, message, commits)
      return marked
    },
  }
}

/** The branches of a development run, each in a worktree under `dir`. */
export function gitBranches(repo: string, dir: string, commits: GitCommits = { unsigned: false }): Branches {
  return {
    async view(commit) {
      const tree = join(dir, `view-${commit.slice(0, 12)}`)
      if (!existsSync(tree)) await git(repo, 'worktree', 'add', '--detach', tree, commit)
      return diskFileSystem(tree)
    },
    async branch(name, from) {
      const tree = worktreePath(dir, name)
      if (!existsSync(tree)) {
        if (await branchExists(repo, name)) await git(repo, 'worktree', 'add', tree, name)
        else await git(repo, 'worktree', 'add', '-b', name, tree, from)
      }
      return gitBranch(tree, name, commits)
    },
    exists: async (name) => (await branchExists(repo, name)) || (await remoteBranchExists(repo, name)),
    async remoteHead(ref) {
      await git(repo, 'fetch', '-q', 'origin', `+refs/heads/${ref}:refs/remotes/origin/${ref}`)
      return (await git(repo, 'rev-parse', '--verify', `refs/remotes/origin/${ref}^{commit}`)).trim()
    },
    async push(branch) {
      await git(worktreePath(dir, branch.name), 'push', 'origin', `HEAD:refs/heads/${branch.name}`)
      return branch.head()
    },
    async deleteRemote(name) {
      if (!(await remoteBranchExists(repo, name))) return
      try {
        await git(repo, 'push', 'origin', '--delete', `refs/heads/${name}`)
      } catch (error) {
        // GitHub can delete the branch of a merged PR at the same time, and then refuses the push with "cannot lock ref".
        if (await remoteBranchExists(repo, name)) throw error
      }
    },
    deleteLocal: (name) => deleteLocalBranch(repo, name),
    release: () => removeWorktrees(repo, (path) => isUnder(path, dir)),
  }
}

type TreeEntry = { mode: string; type: string; object: string; name: string }

/** The entries that `git ls-tree` gives for a path, or for the root without a path. Names are relative to the root. */
async function treeEntries(repo: string, commit: string, spec?: string): Promise<TreeEntry[]> {
  const out = await git(repo, 'ls-tree', '-z', '--full-tree', commit, ...(spec === undefined ? [] : ['--', spec]))
  return out.split('\0').flatMap((line) => {
    const match = /^(\d+) (\w+) ([0-9a-f]+)\t(.+)$/s.exec(line)
    return match ? [{ mode: match[1]!, type: match[2]!, object: match[3]!, name: match[4]! }] : []
  })
}

/** A regular file. Symlinks (mode 120000) are not files, as for the readers of a working copy and of Cloudflare. */
const isFile = (entry: TreeEntry) => entry.type === 'blob' && entry.mode !== '120000'

/**
 * The files of a commit, read with git and never from the working copy: `files` by path relative to the root, and
 * `root` for the config and the profile markers.
 */
export function gitTree(repo: string, commit: string): { files: ResearchFiles; root: RootFiles } {
  const clean = (path: string) => path.split('/').filter((part) => part !== '' && part !== '.').join('/')
  const read = async (path: string) => {
    const name = clean(path)
    const entry = name === '' ? undefined : (await treeEntries(repo, commit, name)).find((item) => item.name === name)
    return entry && isFile(entry) ? git(repo, 'cat-file', 'blob', entry.object) : null
  }
  const list = async (dir: string) => {
    const name = clean(dir)
    const entries = name === '' ? await treeEntries(repo, commit) : await treeEntries(repo, commit, `${name}/`)
    // git does not keep empty directories, so a directory without entries does not exist.
    if (entries.length === 0) return null
    return entries.filter(isFile).map((entry) => entry.name.slice(name === '' ? 0 : name.length + 1))
  }
  return {
    files: { read, list },
    root: {
      exists: async (name) => (await treeEntries(repo, commit, clean(name))).some((entry) => entry.name === clean(name)),
      read,
      list: async () => (await list('')) ?? [],
    },
  }
}
