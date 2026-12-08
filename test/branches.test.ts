import assert from 'node:assert/strict'
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { MemoryFileSystem, type FileSystem } from 'nanocode-ts/bash'
import { checkoutCommit } from '../src/cloudflare/branches.ts'
import { hasConflictMarkers } from '../src/core/merge.ts'
import { treeGit } from '../src/cloudflare/trees.ts'
import { git, gitBranches, gitRepo, worktreePath } from '../src/node/git.ts'
import { moveBase, parents } from './support/base-merge.ts'
import { developRepo } from './support/develop.ts'
import { tempDir, type TempOwner } from './support/temp.ts'

const runsDir = (t: TempOwner) => tempDir(t, 'factory-runs-')
const hasBranch = async (repo: string, name: string) =>
  git(repo, 'show-ref', '--verify', '--quiet', `refs/heads/${name}`).then(
    () => true,
    () => false,
  )
const read = async (tree: FileSystem.FileSystem, path: string) => new TextDecoder().decode(await tree.read(path))
const exists = async (tree: FileSystem.FileSystem, path: string) => Boolean(await tree.stat(path).catch(() => null))
const write = (tree: FileSystem.FileSystem, path: string, text: string) => tree.write(path, new TextEncoder().encode(text))
const mergeHead = (tree: string) => git(tree, 'rev-parse', '-q', '--verify', 'MERGE_HEAD').then((sha) => sha.trim(), () => null)

/** A run branch with a change to src/math.ts, pushed to origin. */
async function changedBranch(t: TempOwner) {
  const { repo } = developRepo()
  const dir = runsDir(t)
  const branches = gitBranches(repo, dir)
  const start = (await git(repo, 'rev-parse', 'main')).trim()
  const branch = await branches.branch('factory/dev-x', 'main')
  await write(branch.tree, '/src/math.ts', 'export const add = (a: number, b: number) => a + b\n')
  await branch.commit('change add')
  await branches.push(branch)
  return { repo, branches, branch, start, tree: worktreePath(dir, branch.name), before: await branch.head() }
}

test('Node branches: a clean base merge makes a merge commit with two parents and lists the files of the base', async (t) => {
  const { repo, branches, branch, start, before } = await changedBranch(t)
  const moved = moveBase(repo, { 'src/other.ts': 'export const other = 1\n' })
  const baseHead = await branches.remoteHead('main')
  assert.equal(baseHead, moved)
  assert.equal(await branch.mergeBaseWith(baseHead), start)

  assert.deepEqual(await branch.mergeCommit(baseHead, 'merge main'), { files: ['src/other.ts'], conflicts: [] })
  assert.deepEqual(parents(repo, await branch.head()), [before, baseHead])
  assert.equal(await read(branch.tree, '/src/other.ts'), 'export const other = 1\n')
  assert.equal(await branch.mergeBaseWith(baseHead), baseHead)
  assert.deepEqual(await branch.changedFiles(baseHead, await branch.head()), ['src/math.ts'])
})

test('Node branches: a conflict keeps the merge in progress through pending, and a checkpoint commit makes the merge commit', async (t) => {
  const { repo, branches, branch, before, tree } = await changedBranch(t)
  const baseHead = moveBase(repo, { 'src/math.ts': 'export function add(a: number, b: number): number {\n  return b + a\n}\n', 'src/other.ts': 'export const other = 1\n' })
  await branches.remoteHead('main')

  assert.deepEqual(await branch.mergeCommit(baseHead, 'merge main'), { files: ['src/math.ts', 'src/other.ts'], conflicts: ['src/math.ts'] })
  assert.equal(await branch.head(), before)
  assert.equal(await mergeHead(tree), baseHead)
  assert.ok(hasConflictMarkers(await read(branch.tree, '/src/math.ts')))

  // The fixer: each checkpoint and submit reads the pending changes.
  assert.ok((await branch.pending()).changed.includes('src/math.ts'))
  assert.equal(await mergeHead(tree), baseHead)
  assert.deepEqual(await branch.finishMerge(['src/math.ts'], 'merge main'), ['src/math.ts'])
  assert.equal(await branch.head(), before)
  assert.equal(await mergeHead(tree), baseHead)

  await write(branch.tree, '/src/math.ts', 'export const add = (a: number, b: number) => b + a\n')
  await branch.commit('agent-factory: checkpoint')
  const merged = await branch.head()
  assert.deepEqual(parents(repo, merged), [before, baseHead])
  assert.equal(await mergeHead(tree), null)
  // The checkpoint committed the merge, so finishMerge only checks.
  assert.deepEqual(await branch.finishMerge(['src/math.ts'], 'merge main'), [])
  assert.equal(await branch.head(), merged)
  assert.equal(await read(branch.tree, '/src/other.ts'), 'export const other = 1\n')
  assert.equal(await branch.mergeBaseWith(baseHead), baseHead)
})

test('Node branches: finishMerge commits a resolved merge, also when the tree is the same as the head', async (t) => {
  const { repo, branches, branch, before, tree } = await changedBranch(t)
  const baseHead = moveBase(repo, { 'src/math.ts': 'export const add = (a: number, b: number) => b + a\n' })
  await branches.remoteHead('main')
  assert.deepEqual(await branch.mergeCommit(baseHead, 'merge main'), { files: ['src/math.ts'], conflicts: ['src/math.ts'] })
  // The fixer keeps the version of the branch.
  await write(branch.tree, '/src/math.ts', 'export const add = (a: number, b: number) => a + b\n')
  await branch.pending()
  assert.deepEqual(await branch.finishMerge(['src/math.ts'], 'merge main'), [])
  const merged = await branch.head()
  assert.deepEqual(parents(repo, merged), [before, baseHead])
  assert.equal(await mergeHead(tree), null)
  assert.deepEqual(await branch.changedFiles(baseHead, merged), ['src/math.ts'])
})

test('Node branches: touchedFiles includes deletions and both paths of a rename', async (t) => {
  const { repo } = developRepo()
  const dir = runsDir(t)
  const branch = await gitBranches(repo, dir).branch('factory/touched', 'main')
  await branch.tree.write('/old.txt', new TextEncoder().encode('renamed input\n'))
  await branch.tree.write('/removed.txt', new TextEncoder().encode('deleted input\n'))
  await branch.commit('inputs')
  const before = await branch.head()
  const tree = worktreePath(dir, branch.name)
  await git(tree, 'mv', 'old.txt', 'new.txt')
  await git(tree, 'rm', 'removed.txt')
  await branch.commit('fix')
  assert.deepEqual((await branch.touchedFiles(before, await branch.head())).sort(), ['new.txt', 'old.txt', 'removed.txt'])
})

test('Node branches: deleteLocal removes the worktree and the branch, also outside the run directory', async (t) => {
  const { repo } = developRepo()
  const dir = runsDir(t)
  const branches = gitBranches(repo, dir)
  await branches.branch('factory/task-a', 'main')
  const tree = worktreePath(dir, 'factory/task-a')
  assert.ok(existsSync(tree))
  await branches.deleteLocal('factory/task-a')
  assert.ok(!existsSync(tree))
  assert.equal(await hasBranch(repo, 'factory/task-a'), false)

  // A review pass worktree is in runs/<run>-review-<pass>/tree, outside the directory of the branches.
  const outside = join(runsDir(t), 'tree')
  await git(repo, 'worktree', 'add', '-b', 'factory/dev-x-review-1', outside, 'main')
  await branches.deleteLocal('factory/dev-x-review-1')
  assert.ok(!existsSync(outside))
  assert.equal(await hasBranch(repo, 'factory/dev-x-review-1'), false)

  // A worktree without its directory does not block the delete.
  await branches.branch('factory/task-b', 'main')
  rmSync(worktreePath(dir, 'factory/task-b'), { recursive: true, force: true })
  await branches.deleteLocal('factory/task-b')
  assert.equal(await hasBranch(repo, 'factory/task-b'), false)
})

test('Node git: the worktree commands of one repository run one at a time, so that parallel builders do not read half-written worktree metadata', async (t) => {
  // A git that logs the start and the end of each worktree command, with a pause between them.
  const bin = tempDir(t, 'factory-fake-git-')
  const log = join(bin, 'log')
  writeFileSync(join(bin, 'git'), `#!/bin/sh\necho start >> '${log}'\nsleep 0.2\necho end >> '${log}'\n`)
  chmodSync(join(bin, 'git'), 0o755)
  const path = process.env.PATH
  process.env.PATH = `${bin}:${path}`
  t.after(() => void (process.env.PATH = path))
  const repo = tempDir(t, 'factory-repo-')
  await Promise.all([git(repo, 'worktree', 'add', 'a'), git(repo, 'worktree', 'add', 'b'), git(repo, 'worktree', 'prune')])
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), ['start', 'end', 'start', 'end', 'start', 'end'])
})

test('Node branches: deleteLocal of an absent branch is not an error', async (t) => {
  const { repo } = developRepo()
  await gitBranches(repo, runsDir(t)).deleteLocal('factory/absent')
})

test('Node branches: release removes the worktrees of the run and keeps the branches', async (t) => {
  const { repo } = developRepo()
  const dir = runsDir(t)
  const branches = gitBranches(repo, dir)
  const branch = await branches.branch('factory/task-a', 'main')
  await branch.tree.write('/src/sub.ts', new TextEncoder().encode('export const sub = 1\n'))
  await branch.commit('add sub')
  const head = await branch.head()
  const view = join(dir, `view-${head.slice(0, 12)}`)
  await branches.view(head)
  assert.ok(existsSync(view))
  const outside = join(runsDir(t), 'tree')
  await git(repo, 'worktree', 'add', '-b', 'factory/other', outside, 'main')

  await branches.release()
  assert.ok(!existsSync(worktreePath(dir, 'factory/task-a')))
  assert.ok(!existsSync(view))
  assert.ok(existsSync(outside))
  assert.equal((await git(repo, 'rev-parse', 'refs/heads/factory/task-a')).trim(), head)
  // The branch opens again in a new worktree.
  assert.equal(await (await branches.branch('factory/task-a', 'main')).head(), head)
})

test('Node repo: release keeps the fix branch, a resumed run recreates the worktree, and deleteBranch removes it everywhere', async (t) => {
  const { repo, origin } = developRepo()
  const tree = join(runsDir(t), 'tree')
  const source = { repo, base: 'main', head: 'main' }
  const run = gitRepo(source, tree, 'factory/pr-7-x')
  const frozen = await run.freeze()
  await run.tree.write('/src/fix.ts', new TextEncoder().encode('export const fix = 1\n'))
  await run.commit('fix')
  const fixed = await run.head()

  await run.release()
  assert.ok(!existsSync(tree))
  assert.equal((await git(repo, 'rev-parse', 'refs/heads/factory/pr-7-x')).trim(), fixed)

  // The freeze step is in the ledger, so a resumed run starts with a git method on a new Repo.
  const resumed = gitRepo(source, tree, 'factory/pr-7-x')
  assert.deepEqual(await resumed.touchedFiles(frozen.base, fixed), ['src/fix.ts'])
  assert.equal(await resumed.head(), fixed)
  assert.equal(new TextDecoder().decode(await resumed.tree.read('/src/fix.ts')), 'export const fix = 1\n')

  await git(repo, 'push', 'origin', 'refs/heads/factory/pr-7-x')
  await resumed.deleteBranch()
  assert.ok(!existsSync(tree))
  assert.equal(await hasBranch(repo, 'factory/pr-7-x'), false)
  await assert.rejects(git(origin, 'rev-parse', '--verify', 'refs/heads/factory/pr-7-x'))

  // An absent branch counts as deleted, also in a repository without origin.
  await resumed.deleteBranch()
  await git(repo, 'remote', 'remove', 'origin')
  await resumed.deleteBranch()
})

test('Cloudflare branches: checkoutCommit copies only the files of the commit, without the uncommitted files of the tree', async () => {
  const from = MemoryFileSystem.create({ files: { '/kept.txt': 'one', '/gone.txt': 'tracked', '/dir/edit.txt': 'committed' } })
  const tree = treeGit(from)
  await tree('init', '-q')
  await tree('add', '-A')
  await tree('commit', '-q', '-m', 'one')
  const commit = (await tree('rev-parse', 'HEAD')).trim()
  await from.write('/later.txt', new TextEncoder().encode('later'))
  await tree('add', '-A')
  await tree('commit', '-q', '-m', 'two')
  // The same size as the committed text, so that only the content tells the change.
  await from.write('/dir/edit.txt', new TextEncoder().encode('work-copy'))
  await from.remove('/gone.txt')
  await from.write('/new.txt', new TextEncoder().encode('untracked'))
  const to = MemoryFileSystem.create()
  await checkoutCommit(from, to, commit)
  assert.deepEqual([await read(to, '/kept.txt'), await read(to, '/gone.txt'), await read(to, '/dir/edit.txt')], ['one', 'tracked', 'committed'])
  assert.deepEqual([await exists(to, '/later.txt'), await exists(to, '/new.txt')], [false, false])
  // The source tree keeps its uncommitted work.
  assert.equal(await read(from, '/dir/edit.txt'), 'work-copy')
})
