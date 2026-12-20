import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { artifactId } from '../core/artifacts.ts'
import type { Ledger } from '../core/ledger.ts'
import type { JobPool, Overlay } from '../core/overlay.ts'
import type { DataStore, PullRequests } from '../core/platform.ts'
import { StopError } from '../core/stop.ts'
import type { DraftPart, SwarmStack } from '../core/workflows/swarm/delivery.ts'
import { gh } from './channels.ts'
import { git } from './git.ts'
import { ghPullRequests } from './github.ts'

type Drafts = Pick<PullRequests, 'open'>
type Options = {
  repo: string
  ledger: Ledger
  blobs: DataStore
  pulls(base: string): Drafts
  pool(base: string): JobPool
}

function requireThat(value: unknown, message: string): asserts value {
  if (!value) throw new StopError('Stacked delivery stopped. ' + message)
}

const ref = (branch: string) => 'refs/heads/' + branch

async function remote(repo: string, branch: string) {
  const name = ref(branch)
  await git(repo, 'check-ref-format', name)
  const row = (await git(repo, 'ls-remote', '--heads', 'origin', name)).trim()
  if (!row) return null
  const [id, found] = row.split('\t')
  requireThat(found === name && id, 'Unexpected remote ref for ' + branch)
  return id
}

/** An interrupted create can leave a PR without a receipt. Do not adopt a closed or retargeted draft. */
export function ghStackPulls(repo: string, base: string): Drafts {
  const run = gh(repo)
  return {
    async open(input) {
      const lookup = async () => {
        const fields = 'number,url,state,isDraft,baseRefName,headRefName,headRefOid,isCrossRepository,body'
        const rows = JSON.parse(await run(['pr', 'list', '--head', input.head, '--state', 'all', '--json', fields]))
        if (!rows.length) return
        const pr = rows[0]
        requireThat(rows.length === 1 && pr.isDraft && !pr.isCrossRepository && pr.state === 'OPEN' &&
          pr.body?.replaceAll('\r\n', '\n').trim() === input.body.trim() &&
          pr.baseRefName === base && pr.headRefName === input.head && pr.headRefOid === await remote(repo, input.head),
          'Unexpected PR, head or target for ' + input.head)
        return { number: Number(pr.number), url: String(pr.url) }
      }
      const previous = await lookup()
      if (previous) return previous
      const opened = await ghPullRequests(repo, base).open(input)
      const confirmed = await lookup()
      requireThat(confirmed && opened.number === confirmed.number, 'Cannot confirm the draft for ' + input.head + '. Resume to check it again.')
      return confirmed
    },
  }
}

/** A detached index keeps untracked files, clean filters and the working copy out of the export. */
async function exportTree(repo: string, base: string, changes: Overlay, blobs: DataStore) {
  const dir = await mkdtemp(join(tmpdir(), 'sophon-stack-'))
  const index = join(dir, 'index')
  try {
    await git(repo, 'worktree', 'add', '--detach', '--no-checkout', index, base)
    try {
      await git(index, 'read-tree', base)
      const paths = Object.keys(changes)
      const remove = paths.filter(path => changes[path] === null)
      for (let i = 0; i < remove.length; i += 64) await git(index, 'update-index', '--force-remove', '--', ...remove.slice(i, i + 64))
      const add = paths.filter(path => changes[path] !== null)
      for (let i = 0; i < add.length; i += 64) {
        const batch = add.slice(i, i + 64)
        const files = []
        for (const [n, path] of batch.entries()) {
          const entry = changes[path]!
          const bytes = await blobs.get(entry.blob)
          requireThat(bytes && bytes.length === entry.size && await artifactId(bytes) === entry.blob, 'Missing or corrupt blob for ' + path)
          const file = join(dir, String(n))
          await writeFile(file, bytes)
          files.push(file)
        }
        const ids = (await git(repo, 'hash-object', '-w', '--no-filters', '--', ...files)).trim().split('\n')
        requireThat(ids.length === batch.length, 'Missing Git blobs.')
        const args = batch.flatMap((path, n) => ['--cacheinfo', [(changes[path]!.mode & 0o100) ? '100755' : '100644', ids[n], path].join(',')])
        await git(index, 'update-index', '--add', ...args)
      }
      const tree = (await git(index, 'write-tree')).trim()
      requireThat(tree !== (await git(repo, 'rev-parse', base + '^{tree}')).trim(), 'The proposed draft has no Git changes.')
      return tree
    } finally {
      await git(repo, 'worktree', 'remove', '--force', index)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

type Prepared = { manifest: string; parent: string; tree: string; head: string }

/** Keep the frozen run parent. If upstream advanced, require a clean D16 merge with exactly the checked tree. */
async function prepareCommit(options: Options, draft: DraftPart) {
  const { repo, blobs, ledger } = options
  const { previous, branch, target, base, changes, manifest } = draft
  const parent = previous ?? target
  const key = 'swarm-stack:commit:' + branch
  const prior = ledger.get<Prepared>(key)
  const local = (await git(repo, 'for-each-ref', '--format=%(objectname)', ref(branch))).trim()
  const origin = await remote(repo, branch)
  const tree = await exportTree(repo, parent, changes, blobs)
  let head: string
  if (prior) {
    requireThat(prior.manifest === manifest && prior.tree === tree && prior.parent === parent &&
      (await git(repo, 'rev-parse', prior.head + '^{tree}')).trim() === tree, 'Stored commit differs from the draft.')
    head = prior.head
  } else {
    requireThat(!local && !origin, 'This branch already exists. Use a different run ID.')
    const message = draft.title + '\n\nSophon manifest ' + manifest
    if (!previous && target !== base) {
      const frozen = await exportTree(repo, base, changes, blobs)
      const first = (await git(repo, 'commit-tree', frozen, '-p', base, '-m', message)).trim()
      const merged = (await git(repo, 'merge-tree', '--write-tree', first, target)).trim()
      requireThat(merged === tree, 'The base merge differs from the checked tree.')
      head = (await git(repo, 'commit-tree', tree, '-p', first, '-p', target, '-m', 'Merge ' + draft.targetRef + '\n\n' + message)).trim()
    } else head = (await git(repo, 'commit-tree', tree, '-p', parent, '-m', message)).trim()
    ledger.put(key, { manifest, parent, tree, head } satisfies Prepared)
  }
  requireThat((!local || local === head) && (!origin || origin === head), 'Branch moved outside this delivery. Inspect ' + branch)
  if (!local) await git(repo, 'update-ref', ref(branch), head, '0'.repeat(head.length))
  return { head, pushed: origin === head }
}

async function verifyBase(repo: string, draft: DraftPart) {
  requireThat(await remote(repo, draft.targetRef) === draft.target, 'The base moved after the stack was checked.')
  if (draft.previous) requireThat(await remote(repo, draft.baseRef) === draft.previous, 'A previous draft moved or was deleted.')
}

export function nodeSwarmStack(options: Options): SwarmStack {
  const { repo } = options
  return {
    async prepare({ base, baseRef, protectedPaths }) {
      const target = await remote(repo, baseRef)
      requireThat(target, 'The base branch is missing from origin.')
      if (base === target) return { target }
      await git(repo, 'fetch', '--no-tags', 'origin', ref(baseRef))
      requireThat((await git(repo, 'merge-base', base, target)).trim() === base, 'The base history was rewritten.')
      const moved = new Set((await git(repo, 'diff', '--name-only', '--no-renames', '-z', base, target)).split('\0').filter(Boolean))
      for (const path of protectedPaths) {
        const pieces = path.split('/')
        for (let i = 1; i <= pieces.length; i++)
          requireThat(!moved.has(pieces.slice(0, i).join('/')), 'The base changed a delivery, config or oracle path. Inspect ' + path)
      }
      return { target, jobs: options.pool(target) }
    },
    async verify(branch, manifest, receipt) {
      const saved = options.ledger.get<Prepared>('swarm-stack:commit:' + branch)
      requireThat(saved?.manifest === manifest && saved.head === receipt.head && await remote(repo, branch) === receipt.head,
        'A completed draft no longer matches the recorded stack. Inspect ' + branch)
    },
    async publish(draft) {
      for (const path of Object.keys(draft.changes)) {
        requireThat(!/[\\\x00-\x1f]/.test(path) && !path.split('/').some(p => !p || p === '.' || p === '..' || p.toLowerCase() === '.git'),
          'Unsafe file path in the delivery.')
      }
      await verifyBase(repo, draft)
      const { head, pushed } = await prepareCommit(options, draft)
      if (!pushed) {
        await verifyBase(repo, draft)
        await git(repo, 'push', 'origin', head + ':' + ref(draft.branch))
      }
      requireThat(await remote(repo, draft.branch) === head, 'The pushed head changed.')
      await verifyBase(repo, draft)
      const pr = await options.pulls(draft.baseRef).open({ head: draft.branch, title: draft.title, body: draft.body })
      requireThat(await remote(repo, draft.branch) === head, 'The draft head changed on origin.')
      return { ...pr, head }
    },
  }
}
