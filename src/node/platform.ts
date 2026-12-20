import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import type { Contracts } from 'nanocode-ts'
import type { FileSystem } from 'nanocode-ts/bash'
import { checkRevision } from '../core/acceptance.ts'
import { checkoutCommands, commandChecker, parseRepoConfig, readRepoConfig, repoConfigFile, requireChecks, resolveRepoConfig, type RepoConfig } from '../core/checks.ts'
import { runLock } from '../core/egress.ts'
import type { AgentStore, Branch, Files, Guides, PullRequests, Signing } from '../core/platform.ts'
import { profileDefaults, type RootFiles } from '../core/profiles.ts'
import type { Credentials } from '../core/providers.ts'
import type { SigningRecord } from '../core/signing.ts'
import type { Channel } from '../core/questions.ts'
import { analysisConfig, researchEgress } from '../core/research-steps.ts'
import { loadResearchDomain, type ResearchConfig, type ResearchDomain, type ResearchFiles } from '../core/research.ts'
import { StopError } from '../core/stop.ts'
import { rateLimiter, sweepEgressHandler } from '../core/sweep-egress.ts'
import type { Prices } from '../core/usage.ts'
import { codeReviewLoop, type LoopDeps } from '../core/workflows/code-review-loop.ts'
import type { DevelopDeps, DevelopInput } from '../core/workflows/develop.ts'
import type { ResearchDeps, ResearchInput } from '../core/workflows/research.ts'
import type { SwarmDeps, SwarmInput } from '../core/workflows/swarm.ts'
import { applyOverlay } from '../core/overlay.ts'
import { nodeArtifacts } from './artifacts.ts'
import { dirDataStore } from './data-dir.ts'
import { diskFileSystem, guideFileSystem } from './disk.ts'
import { git, gitBranches, gitRepo, gitTree, removeWorktreesUnder, worktreePath, type GitCommits, type GitSource } from './git.ts'
import { nodeSwarmStack } from './swarm-delivery.ts'
import { dockerHands } from './swarm-hand.ts'
import { nodeJobPool } from './job-pool.ts'
import { leaseIdentity, vastLeases } from './leases.ts'
import { fileLedger, swarmLedger } from './ledger.ts'
import { localMachine, privateDockerMachine, type ImageMachine, type MachineFactory, type PrivateMachineFactory } from './machine.ts'
import { privateScanBoxes } from './private-scan.ts'
import { localScanBoxes, writeInputs } from './scan-boxes.ts'
import { privateHoldout } from './research-holdout.ts'
import { vastApi } from './vast.ts'
import { nodeSigning } from './signing.ts'
import { localHost } from './unit-objects.ts'

export const agentsDir = fileURLToPath(new URL('../../agents/', import.meta.url))

/** The files at the root of a working copy. */
function diskRoot(repo: string): RootFiles {
  const file = (name: string) => join(repo, name)
  return {
    exists: async (name) => existsSync(file(name)),
    read: async (name) => (existsSync(file(name)) ? readFileSync(file(name), 'utf8') : null),
    // A symlink counts by its target, as exists() and read() follow it.
    list: async () =>
      readdirSync(repo).filter((name) => {
        try {
          return statSync(file(name)).isFile()
        } catch {
          return false
        }
      }),
  }
}

/**
 * The config of a repository on this machine, from its working copy: the profile defaults, and its
 * .agent-factory.json or the file at `path`. A local run runs the checks, so it needs at least one.
 */
export async function loadRepoConfig(repo: string, path?: string): Promise<RepoConfig> {
  const root = diskRoot(repo)
  if (path && !existsSync(path)) throw new StopError(`${path} does not exist`)
  const config = path ? resolveRepoConfig(await profileDefaults(root), parseRepoConfig(readFileSync(path, 'utf8'), path)) : await readRepoConfig(root, `in ${repo}`)
  requireChecks(config, repo)
  return withHomeGuides(config)
}

/** The test command and rails for an acceptance run come from its frozen base commit. */
export async function loadBaseConfig(repo: string, sha: string): Promise<RepoConfig> {
  return withHomeGuides(requireChecks(await readRepoConfig(gitTree(repo, sha).root, `at ${sha}`), repo))
}

/** A guide path that starts with ~/ is in the home directory. */
function withHomeGuides(config: RepoConfig): RepoConfig {
  const guides = Object.entries(config.guides ?? {}).map(([name, guide]) => [name, guide.replace(/^~(?=\/)/, homedir())])
  return { ...config, guides: Object.fromEntries(guides) }
}

/**
 * The status of a path relative to `repo`, or null when the path is missing or a part of it is a symlink. The
 * contents API on Cloudflare does not give symlinks as files or directories, and a symlink can point out of the
 * repository, so the two readers both ignore symlinks.
 */
function plainStat(repo: string, path: string) {
  try {
    let current = repo
    let info = statSync(repo, { throwIfNoEntry: false }) ?? null
    for (const part of path.split('/').filter((part) => part !== '' && part !== '.')) {
      if (!info?.isDirectory()) return null
      current = join(current, part)
      info = lstatSync(current, { throwIfNoEntry: false }) ?? null
      if (!info || info.isSymbolicLink()) return null
    }
    return info
  } catch {
    return null
  }
}

/** The files of a working copy at paths relative to its root, without symlinks, as the reader on Cloudflare. */
function diskFiles(repo: string): ResearchFiles {
  return {
    read: async (path) => (plainStat(repo, path)?.isFile() ? readFileSync(join(repo, path), 'utf8') : null),
    async list(dir) {
      if (!plainStat(repo, dir)?.isDirectory()) return null
      return readdirSync(join(repo, dir)).filter((name) => plainStat(repo, `${dir}/${name}`)?.isFile() ?? false)
    },
  }
}

/**
 * The research domain from the working copy. The paths of the research config are relative to the repository root,
 * also when the config comes from a file in another directory.
 */
export async function loadResearch(repo: string, research: ResearchConfig): Promise<ResearchDomain> {
  return loadResearchDomain(research, diskFiles(repo), `in ${repo}`)
}

/** Host guides from agents/, plus the repository's guides from its config. */
export async function nodeGuides(config: RepoConfig): Promise<Guides> {
  const mounts: Record<string, FileSystem.FileSystem> = {}
  const hostGuides = join(agentsDir, 'guides')
  for (const name of readdirSync(hostGuides)) mounts[name] = diskFileSystem(join(hostGuides, name))
  for (const [name, path] of Object.entries(config.guides ?? {})) {
    if (!existsSync(path)) throw new StopError(`guide ${name} does not exist at ${path}`)
    mounts[name] = await guideFileSystem(path)
  }
  return { mounts, read: (file) => readFileSync(join(agentsDir, file), 'utf8') }
}

/** Every agent of a run journals to one SQLite file, each in its own scope, and logs its events to agents/<id>.events.jsonl. */
export function sqliteStore(path: string, eventsDir: string): AgentStore {
  const db = new DatabaseSync(path)
  mkdirSync(eventsDir, { recursive: true })
  return {
    sql: {
      transaction(_kind, _operation, statements) {
        db.exec('BEGIN IMMEDIATE')
        try {
          const rows = statements.map(([query, ...values]) => {
            const statement = db.prepare(query)
            statement.setReturnArrays(true)
            return statement.all(...(values as SQLInputValue[])) as unknown as Contracts.SqlValue[][]
          })
          db.exec('COMMIT')
          return rows
        } catch (error) {
          db.exec('ROLLBACK')
          throw error
        }
      },
    },
    scope: (agentId) => agentId,
    record(agentId, events) {
      appendFileSync(join(eventsDir, `${agentId}.events.jsonl`), events.map((event) => `${JSON.stringify(event)}\n`).join(''))
    },
  }
}

export function dirFiles(dir: string): Files {
  return {
    write: (name, text) => writeFileSync(join(dir, name), text),
    append: (name, text) => appendFileSync(join(dir, name), text),
    exists: (name) => existsSync(join(dir, name)),
  }
}

export type NodeRun = Pick<LoopDeps, 'ledger' | 'repo' | 'checker' | 'signing' | 'files' | 'store' | 'guides'> & { dir: string }

/** The platform of one run on this machine: runs/<id>/ holds the ledger, the worktree, the journals and the report. */
export async function nodeRun(options: { runsDir: string; runId: string; source: GitSource; config: RepoConfig; machine?: MachineFactory }): Promise<NodeRun> {
  const dir = resolve(options.runsDir, options.runId)
  mkdirSync(dir, { recursive: true })
  const tree = join(dir, 'tree')
  // The signing step sets the commit mode, and the repository reads it at each commit.
  const commits: GitCommits = { unsigned: false }
  const repo = gitRepo(options.source, tree, `factory/${options.runId}`, commits)
  return {
    dir,
    ledger: fileLedger(join(dir, 'state.json')),
    repo,
    checker: commandChecker(repo, options.config, (options.machine ?? localMachine)(tree)),
    signing: nodeSigning(options.source.repo, commits),
    files: dirFiles(dir),
    store: sqliteStore(join(dir, 'agents.sqlite'), join(dir, 'agents')),
    guides: await nodeGuides(options.config),
  }
}

export type NodeDevelopOptions = {
  runsDir: string
  /** The repository on this machine. Its origin is on GitHub. */
  repo: string
  input: DevelopInput
  /** Where the intake and spec questions go, and where the review questions go once the PR exists. */
  channel: Channel
  reviewChannel(pr: number): Promise<Channel>
  pulls: PullRequests
  credentials: Credentials
  module: WebAssembly.Module
  dispatch?: Contracts.RuntimeOptions['dispatch']
  /** USD per million tokens of each model, for the development run and its review loop passes. */
  prices?: Prices
  ci: DevelopDeps['ci']
  log(line: string): void
  /** Gives the machine of each worktree. Default: this machine. */
  machine?: MachineFactory
}

/**
 * The platform of one development run on this machine: runs/<id>/ holds the ledger, the journals, the report and
 * a worktree for each branch. Each review loop pass is a run of its own, runs/<id>-review-<pass>/.
 */
export async function nodeDevelop(options: NodeDevelopOptions): Promise<DevelopDeps & { dir: string }> {
  const { input } = options
  const dir = resolve(options.runsDir, input.runId)
  const branchesDir = join(dir, 'branches')
  mkdirSync(branchesDir, { recursive: true })
  const commits: GitCommits = { unsigned: false }
  const signing = nodeSigning(options.repo, commits)
  // The answer for the development branch. Each review pass of that branch uses it and does not call GitHub again.
  let recorded: SigningRecord | undefined
  const host = { credentials: options.credentials, dispatch: options.dispatch, log: options.log, module: options.module, prices: options.prices }
  const machine = options.machine ?? localMachine
  return {
    ...host,
    dir,
    ledger: fileLedger(join(dir, 'state.json')),
    files: dirFiles(dir),
    store: sqliteStore(join(dir, 'agents.sqlite'), join(dir, 'agents')),
    guides: await nodeGuides(input.config),
    channel: options.channel,
    branches: gitBranches(options.repo, branchesDir, commits),
    signing: {
      check: signing.check,
      async apply(record) {
        recorded = record
        await signing.apply(record)
      },
    },
    pulls: options.pulls,
    checker: (branch) => commandChecker(branch, input.config, machine(worktreePath(branchesDir, branch.name))),
    async checkAcceptance(item, phase, sha, base) {
      const path = mkdtempSync(join(branchesDir, 'acceptance-'))
      await git(options.repo, 'worktree', 'add', '--detach', path, sha)
      try {
        return await checkRevision(item, phase, sha, diskFileSystem(path), checkoutCommands(input.config, machine(path)).runTests, base)
      } finally {
        await git(options.repo, 'worktree', 'remove', '--force', path)
      }
    },
    async review({ runId, ask, head, branch, full, pr, base, from, acceptancePath, acceptancePaths }) {
      // A base merge moves the merge base of the change, so the review gets the current one (D16).
      const source = { repo: options.repo, base: base ?? input.base, head, ...(from === undefined ? {} : { from }) }
      const paths = acceptancePaths ?? (acceptancePath ? [acceptancePath] : [])
      const config = paths.length ? { ...input.config, protect: [...(input.config.protect ?? []), ...paths] } : input.config
      const run = await nodeRun({ config, machine, runId, runsDir: options.runsDir, source })
      run.ledger.put('git', source)
      const loopInput = { allowedModels: input.allowedModels, ask, config, headRef: branch, models: input.models.review, pr, runId, source: `${options.repo} ${input.baseRef}..${head.slice(0, 12)}`, ...(full ? { full } : {}) }
      const passSigning: Signing = { apply: run.signing.apply, check: async (branches) => recorded ?? run.signing.check(branches) }
      return codeReviewLoop(loopInput, { ...run, ...host, channel: await options.reviewChannel(pr), signing: passSigning })
    },
    ci: options.ci,
  }
}

export type NodeSwarmOptions = {
  runsDir: string
  /** The repository on this machine. Its origin is on GitHub. */
  repo: string
  input: SwarmInput
  /** Where the user answers the user questions of the units, and where the budget notices go. */
  channel: Channel
  pulls: PullRequests
  stackPulls?: (base: string) => Pick<PullRequests, 'open'>
  credentials: Credentials
  module: WebAssembly.Module
  dispatch?: Contracts.RuntimeOptions['dispatch']
  prices?: Prices
  log(line: string): void
  /** Gives the machine of each checkout of the job pool, with its image. Default: this machine, with the image `host`. */
  machine?: ImageMachine
  /** The checkouts of the job pool. Default: 2. */
  slots?: number
}

/**
 * The platform of one swarm run on this machine: runs/<id>/ holds the ledger, the journals, the blobs of the overlays,
 * the report, a checkout of the base for agents to read, the checkouts of the job pool, and the branch of the PR.
 * `release` removes the checkouts of a run that ended, with the files of their setup, and the containers of their jobs.
 * The branch and the ledger stay.
 */
export async function nodeSwarm(options: NodeSwarmOptions): Promise<SwarmDeps & { dir: string; release(): Promise<void> }> {
  const { input } = options
  const dir = resolve(options.runsDir, input.runId)
  const branchesDir = join(dir, 'branches')
  mkdirSync(branchesDir, { recursive: true })
  const branches = gitBranches(options.repo, branchesDir)
  const blobs = dirDataStore(join(dir, 'blobs'))
  const machine = options.machine ?? { factory: localMachine, image: 'host' }
  const openHand = input.hands ? dockerHands(machine.image, options.slots ?? 2) : undefined
  const state = join(dir, 'state.sqlite')
  const ledger = swarmLedger(dir, options.log)
  return {
    dir,
    module: options.module,
    credentials: options.credentials,
    dispatch: options.dispatch,
    prices: options.prices,
    log: options.log,
    channel: options.channel,
    ledger,
    openHand,
    objects: localHost({ ledger }),
    files: dirFiles(dir),
    store: sqliteStore(join(dir, 'agents.sqlite'), join(dir, 'agents')),
    guides: await nodeGuides(input.config),
    base: await branches.view(input.base),
    blobs,
    jobs: nodeJobPool({ base: input.base, config: input.config, dir: join(dir, 'slots'), image: machine.image, machine: machine.factory, repo: options.repo, size: options.slots ?? 2, store: blobs }),
    ...(options.stackPulls ? {
      stack: nodeSwarmStack({
        repo: options.repo, blobs, ledger, pulls: options.stackPulls,
        pool: (base) => nodeJobPool({
          base, config: input.config, dir: join(dir, 'stack-slots', base), image: machine.image,
          machine: machine.factory, repo: options.repo, size: options.slots ?? 2, store: blobs,
        }),
      }),
    } : {}),
    storage() {
      const size = (path: string): number =>
        !existsSync(path) ? 0 : lstatSync(path).isDirectory() ? readdirSync(path).reduce((sum, name) => sum + size(join(path, name)), 0) : statSync(path).size
      // A run from before SG12 keeps its ledger in state.json and its log in state.log.jsonl.
      if (!existsSync(state)) {
        const log = join(dir, 'state.log.jsonl')
        return { rows: existsSync(log) ? readFileSync(log, 'utf8').split('\n').length - 1 : 0, bytes: size(join(dir, 'state.json')) + size(join(dir, 'blobs')) }
      }
      const db = new DatabaseSync(state, { readOnly: true })
      try {
        const rows = Number(db.prepare('SELECT count(*) AS rows FROM puts').get()?.rows ?? 0)
        return { rows, bytes: size(state) + size(`${state}-wal`) + size(join(dir, 'blobs')) }
      } finally {
        db.close()
      }
    },
    async deliver({ branch, layers, message, title, body }) {
      const work = await branches.branch(branch, input.base)
      // A resumed delivery after the commit does not write the layers again.
      if ((await work.head()) === input.base) {
        for (const layer of layers) await applyOverlay(work.tree, layer, blobs)
        await work.commit(message)
      }
      await branches.push(work)
      return options.pulls.open({ head: branch, title, body })
    },
    async release() {
      await machine.release?.(dir)
      await removeWorktreesUnder(options.repo, dir)
    },
  }
}

export type NodeResearchOptions = {
  runsDir: string
  /** The notebook working copy. The run reads its base commit and commits the frozen preregs on a branch of its own. */
  repo: string
  input: ResearchInput
  /** Where the questions of the run go, and where the review questions go once the PR exists. */
  channel: Channel
  reviewChannel(pr: number): Promise<Channel>
  pulls: PullRequests
  credentials: Credentials
  module: WebAssembly.Module
  dispatch?: Contracts.RuntimeOptions['dispatch']
  prices?: Prices
  /** Where the egress finds the secrets of the research config, and the host finds VAST_API_KEY. Default: process.env. */
  env?: Record<string, string | undefined>
  /** Replaces the global fetch of the egress, for tests. */
  fetch?: typeof fetch
  log(line: string): void
  /**
   * Gives the machine of each branch worktree and clean checkout. Default: this machine. The scan units run on this
   * machine, or on the leases of research.placement.
   */
  machine?: MachineFactory
  /** A trusted host can supply another isolated evaluation machine. The CLI uses a sealed Docker machine. */
  privateMachine?: PrivateMachineFactory
  privateScans?: typeof privateScanBoxes
}

/**
 * The platform of one research run on this machine: runs/<id>/ holds the ledger, the journals, the artifacts, the
 * report, the branch worktrees, one clean checkout and the scan slots of the units. The config, the holdout, the checklist and
 * the guides come from the base commit, never from the working copy, so an uncommitted change cannot move the holdout.
 * The review loop pass is a run of its own, runs/<id>-review-1/. With VAST_API_KEY, research.placement can put units on
 * vast.ai leases, with the SSH key of the run in runs/<id>/lease-ssh/ (docs/specs/machines.md).
 */
export async function nodeResearch(options: NodeResearchOptions): Promise<ResearchDeps & { dir: string }> {
  const { input } = options
  const dir = resolve(options.runsDir, input.runId)
  const branchesDir = join(dir, 'branches')
  mkdirSync(branchesDir, { recursive: true })
  const source = `at ${input.baseRef}`
  const base = gitTree(options.repo, input.base)
  const config = withHomeGuides(await readRepoConfig(base.root, source))
  if (!config.research) throw new StopError(`${repoConfigFile} ${source} has no research field`)
  const domain = await loadResearchDomain(config.research, base.files, source)
  const ledger = fileLedger(join(dir, 'state.json'))
  // The number of clean checkouts of this process. A resume starts again at 1 and removes a checkout that is there.
  let cleanCheckouts = 0
  const env = options.env ?? process.env
  const vastKey = env.VAST_API_KEY
  const host = { credentials: options.credentials, dispatch: options.dispatch, log: options.log, module: options.module, prices: options.prices }
  const machineOf = options.machine ?? localMachine
  if (domain.config.confirmation && machineOf === localMachine && !options.privateMachine)
    throw new StopError('private confirmation requires Docker. Remove --host-machine.')
  const privateMachine = options.privateMachine ?? ((tree: string) => privateDockerMachine(tree, { log: options.log }))
  const machine = (branch: Branch) => machineOf(worktreePath(branchesDir, branch.name))
  const data = dirDataStore(join(dir, 'data'))
  const egress = {
    artifacts: nodeArtifacts(dir),
    lock: runLock(ledger, domain.holdout.refuse),
    secret: (name: string) => env[name],
    ...(options.fetch ? { fetch: options.fetch } : {}),
  }
  // The sweep fetch jobs reach the network only through this proxy, which keeps the response bodies in the data store.
  const sweep = domain.config.sweep
  const pool = domain.config.confirmation ? options.privateScans ?? privateScanBoxes : localScanBoxes
  const scanEgress = sweep
    ? sweepEgressHandler({ egress: researchEgress(domain), host: { ...egress, bodies: data }, log: options.log, limit: rateLimiter(sweep.fetch_rate) })
    : undefined
  return {
    ...host,
    ...(domain.config.confirmation ? { holdoutHost: privateHoldout(options.repo, input.base, input.runId, config, privateMachine, options.runsDir, env.SOPHON_HOLDOUT_FILE) } : {}),
    dir,
    ledger,
    files: dirFiles(dir),
    store: sqliteStore(join(dir, 'agents.sqlite'), join(dir, 'agents')),
    guides: await nodeGuides(config),
    channel: options.channel,
    branches: gitBranches(options.repo, branchesDir),
    config,
    pulls: options.pulls,
    checker: (branch) => commandChecker(branch, config, machine(branch)),
    // A new checkout each time, at a new path, so that no file of an earlier command or of the branch worktree is in it,
    // and an output that depends on the path does not reproduce. Only the last checkout stays on disk. A local run does
    // not pause, so it ignores the step key.
    async cleanBox(commit, _key, files = []) {
      const previous = join(dir, `clean-${cleanCheckouts}`)
      if (existsSync(previous)) await git(options.repo, 'worktree', 'remove', '--force', previous)
      cleanCheckouts += 1
      const tree = join(dir, `clean-${cleanCheckouts}`)
      if (existsSync(tree)) await git(options.repo, 'worktree', 'remove', '--force', tree)
      await git(options.repo, 'worktree', 'add', '--detach', tree, commit)
      if (files.length > 0) {
        const replacements = new Set(files.map((file) => file.path))
        // Only exact committed paths can replace symlinks. A fresh checkout has no symlink above a tracked path.
        for (const entry of (await git(tree, 'ls-files', '--stage', '-z')).split('\0')) {
          const path = entry.slice(entry.indexOf('\t') + 1)
          if (entry.startsWith('120000 ') && replacements.has(path)) unlinkSync(join(tree, path))
        }
      }
      writeInputs(tree, files)
      return { ...machineOf(tree), id: crypto.randomUUID(), read: diskFileSystem(tree).read }
    },
    async review({ runId, ask, head, full, pr }) {
      const reviewSource = { repo: options.repo, base: input.base, head }
      const reviewConfig = analysisConfig(config)
      const run = await nodeRun({ config: reviewConfig, machine: machineOf, runId, runsDir: options.runsDir, source: reviewSource })
      run.ledger.put('git', reviewSource)
      const loopInput = {
        allowedModels: input.allowedModels,
        ask,
        config: reviewConfig,
        models: input.models.review,
        pr,
        runId,
        source: `${options.repo} ${input.baseRef}..${head.slice(0, 12)}`,
        ...(full ? { full } : {}),
      }
      return codeReviewLoop(loopInput, { ...run, ...host, channel: await options.reviewChannel(pr) })
    },
    domain,
    scanBoxes: pool(join(dir, 'scan'), config, scanEgress ? { egress: scanEgress } : {}),
    leases: vastKey ? { vast: vastLeases({ runId: input.runId, api: vastApi(vastKey), identity: leaseIdentity(join(dir, 'lease-ssh')), log: options.log }) } : {},
    data,
    compute: { runBox: null },
    egress,
  }
}
