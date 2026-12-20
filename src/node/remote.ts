import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { parseAcceptance } from '../core/acceptance.ts'
import { artifactId } from '../core/artifacts.ts'
import { isObject } from '../core/config-fields.ts'
import type { Overlay } from '../core/overlay.ts'
import type { Inbox, InboxKind } from '../core/inbox.ts'
import type { LiveStatus, StatusReport } from '../core/live-status.ts'
import { parseParallel } from '../core/plan.ts'
import { reasonOf } from '../core/prune.ts'
import { StopError } from '../core/stop.ts'
import { parseBudget } from '../core/usage.ts'
import { hostCommand, recordId, terminalResume, terminalStatus } from './terminal.ts'

const usage = `Usage: npm run remote -- <command> [<number or repo>] [options]

Drives the Cloudflare Worker without the GitHub webhook.

Commands:
  start <pr>        Start a review run on the PR (--ship: on PASS, push the fixes to the PR branch and mark it ready;
                    --full: the strict loop, also when triage allows the light or the standard loop)
  develop <issue>   Start a development run on the issue: its title and body are the ask (--base <branch>,
                    --acceptance <case.json>, --hotfix, --spec, --full, --parallel <n>, as in npm run develop)
  research <issue>  Start a research run on the program issue: its title and body are the program (--base <branch>,
                    --parallel <n>)
  swarm [action] <issue> --id <run>   Read status by default. Choose one action.
    start           Start on the issue with optional --model <id>, --calls <n> and --jobs <n>
    status          Read the run and any pending questions
    answer          Send --answers <file.json> with the exact batch and answers
    resume, cancel  Retry recoverable work or stop this run
    report          Read the assembly report
    artifact        Verify the assembled changes and print JSON or save with --output <new-file>
  resume <number>   Wake a paused run of the PR or issue now, for example after you answered its questions, and
                    print the state of the latest run and the reason (exit 1 when the run does not wake)
  status <number>   Print the runs of the PR or issue
  report <number>   Print the report of the latest run
  prune <repo>      Delete the factory/* branches that are merged, applied or stranded, and print each deleted,
                    kept and failed branch (exit 0 also with failed deletes)
  inbox             Print the items on all repositories of the GitHub App that wait for you: open questions, failed,
                    blocked and stopped runs, and ready PRs to merge (--json: print one JSON line { items, skipped })
  watch             Poll the inbox every 60 seconds (--every <seconds>, 10 or more), and print a line for each new,
                    changed and removed item. A terminal with the OSC 7501 program status, for example Rex, shows
                    each item

<pr>, <issue> and <number> are owner/repo#123, or a GitHub PR or issue URL. <repo> is owner/repo, or its GitHub URL.

start, develop and research also take --budget <usd>, the cost budget of the run in USD. It is a guideline: at the
budget and at each doubling of it, the run puts a notice into its status comment, and it continues to its end.

Environment: FACTORY_URL and ADMIN_TOKEN, or the same keys in .secrets/cloudflare.env.`

const secretsFile = new URL('../../.secrets/cloudflare.env', import.meta.url)

export function parseTarget(text: string): { owner: string; repo: string; pr: number } {
  const match = /^(?:https:\/\/github\.com\/)?([\w.-]+)\/([\w.-]+)(?:#|\/pull\/|\/issues\/)(\d+)\/?$/.exec(text.trim())
  if (!match) throw new StopError(`${text} is not owner/repo#123 or a GitHub PR or issue URL`)
  return { owner: match[1]!, pr: Number(match[3]), repo: match[2]! }
}

export function parseRepo(text: string): { owner: string; repo: string } {
  const match = /^(?:https:\/\/github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(text.trim())
  if (!match) throw new StopError(`${text} is not owner/repo or a GitHub repository URL`)
  return { owner: match[1]!, repo: match[2]! }
}

/**
 * Gives the lines and the exit code for a prune response: one line for each deleted, kept and failed branch. A failed
 * delete does not change the exit code. A failed route, or a body without the three valid lists, gives the raw text and exit code 1.
 */
export function pruneOutcome({ ok, text }: { ok: boolean; text: string }): { code: number; text: string } {
  if (!ok) return { code: 1, text }
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return { code: 1, text }
  }
  // The detail is the rule of a deleted branch, else the reason.
  type Entry = { name: string; detail: string }
  const list = (key: string, detail: string, valid = (_value: string) => true): Entry[] | null => {
    const value = typeof body === 'object' && body !== null && key in body ? (body as Record<string, unknown>)[key] : undefined
    if (!Array.isArray(value)) return null
    const entries = value.map((item: unknown) => {
      if (typeof item !== 'object' || item === null) return null
      const fields = item as Record<string, unknown>
      const [name, info] = [fields.name, fields[detail]]
      return typeof name === 'string' && typeof info === 'string' && valid(info) ? { name, detail: info } : null
    })
    return entries.every((entry): entry is Entry => entry !== null) ? entries : null
  }
  const deleted = list('deleted', 'rule', (rule) => ['merged', 'applied', 'stranded'].includes(rule))
  const [kept, failed] = [list('kept', 'reason'), list('failed', 'reason')]
  if (!deleted || !kept || !failed) return { code: 1, text }
  const lines = [
    ...deleted.map((branch) => `deleted ${branch.name} (${branch.detail})`),
    ...kept.map((branch) => `kept ${branch.name}: ${branch.detail}`),
    ...failed.map((branch) => `failed ${branch.name}: ${branch.detail}`),
  ]
  return { code: 0, text: lines.length > 0 ? lines.join('\n') : 'no factory/* branches' }
}

/** The kinds of the inbox items, the most urgent first. */
const inboxKinds: InboxKind[] = ['question', 'failed', 'blocked', 'error', 'ready']
const isInboxKind = (kind: unknown): kind is InboxKind => inboxKinds.some((known) => known === kind)

/** The inbox in a response body, with only the fields of each entry. A body without the two valid lists gives null. */
export function parseInbox(text: string): Inbox | null {
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return null
  }
  const fields = (value: unknown): Record<string, unknown> | null => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null)
  const list = (key: string): Record<string, unknown>[] | null => {
    const value = fields(body)?.[key]
    if (!Array.isArray(value)) return null
    const entries = value.map(fields)
    return entries.every((entry) => entry !== null) ? entries : null
  }
  const [items, skipped] = [list('items'), list('skipped')]
  if (!items || !skipped) return null
  const inbox: Inbox = { items: [], skipped: [] }
  for (const { kind, repository, number, cause, link } of items) {
    if (!isInboxKind(kind) || typeof repository !== 'string' || typeof number !== 'number' || !Number.isInteger(number) || typeof cause !== 'string' || typeof link !== 'string')
      return null
    inbox.items.push({ kind, repository, number, cause, link })
  }
  for (const { what, reason } of skipped) {
    if (typeof what !== 'string' || typeof reason !== 'string') return null
    inbox.skipped.push({ what, reason })
  }
  return inbox
}

/**
 * Gives the lines and the exit code for an inbox response: one line for each item and each skipped entry, or with
 * `json`, the inbox as one JSON line. A failed route, or a body without the two valid lists, gives the raw text and exit
 * code 1.
 */
export function inboxOutcome({ ok, text }: { ok: boolean; text: string }, { json = false } = {}): { code: number; text: string } {
  const inbox = ok ? parseInbox(text) : null
  if (!inbox) return { code: 1, text }
  if (json) return { code: 0, text: JSON.stringify(inbox) }
  const lines = [
    ...inbox.items.map(({ kind, repository, number, cause, link }) => `${kind} ${repository}#${String(number)}: ${cause}${link ? ` ${link}` : ''}`),
    ...inbox.skipped.map(({ what, reason }) => `skipped ${what}: ${reason}`),
  ]
  return { code: 0, text: lines.length > 0 ? lines.join('\n') : 'nothing waits for you' }
}

/** The run report of the watch: the count of the items of each kind. */
export function inboxSummary(inbox: Inbox): StatusReport {
  const total = inbox.items.length
  const counts = inboxKinds.flatMap((kind) => {
    const count = inbox.items.filter((item) => item.kind === kind).length
    return count === 0 ? [] : [`${String(count)} ${kind}${count > 1 && (kind === 'question' || kind === 'error') ? 's' : ''}`]
  })
  const skipped = inbox.skipped.length > 0 ? ` (${String(inbox.skipped.length)} skipped)` : ''
  const waits = total === 0 ? 'nothing waits for you' : `${String(total)} ${total === 1 ? 'item waits' : 'items wait'} for you: ${counts.join(', ')}`
  return { message: `${waits}${skipped}`, state: 'working' }
}

const kindReports: Record<InboxKind, Pick<StatusReport, 'kind' | 'state'>> = {
  blocked: { state: 'blocked' },
  error: { state: 'error' },
  failed: { state: 'error' },
  question: { kind: 'question', state: 'blocked' },
  ready: { state: 'done' },
}

/** The part of the watch for one issue or PR: its report and the link of its item. */
export type InboxPart = { report: StatusReport; link: string }

/**
 * The parts of the watch by record ID, one for each issue or PR. An issue or PR with more than one item shows its most
 * urgent item and the count of the others.
 */
export function inboxParts(inbox: Inbox): Map<string, InboxPart> {
  const items = [...inbox.items].sort((a, b) => inboxKinds.indexOf(a.kind) - inboxKinds.indexOf(b.kind))
  const ids = items.map((item) => recordId(`${item.repository}#${String(item.number)}`))
  const parts = new Map<string, InboxPart>()
  items.forEach((item, index) => {
    const id = ids[index]!
    if (parts.has(id)) return
    const others = ids.filter((other) => other === id).length - 1
    const message = `${item.kind}: ${item.cause}${others > 0 ? ` (and ${String(others)} more)` : ''}`
    parts.set(id, { link: item.link, report: { ...kindReports[item.kind], message, title: `${item.repository}#${String(item.number)}` } })
  })
  return parts
}

/** A change of one part from one inbox to the next. A null report removes the part. */
export type InboxChange = { id: string; report: StatusReport | null; line: string }

/** The changes of the parts from one inbox to the next, each with the line that tells it. */
export function inboxChanges(before: Inbox, after: Inbox): InboxChange[] {
  const [old, now] = [inboxParts(before), inboxParts(after)]
  const line = (verb: string, { link, report }: InboxPart) => `${verb} ${report.title ?? ''}: ${report.message ?? ''}${link ? ` ${link}` : ''}`
  const changes: InboxChange[] = []
  for (const [id, part] of now) {
    const last = old.get(id)
    if (last && JSON.stringify(last) === JSON.stringify(part)) continue
    changes.push({ id, line: line(last ? 'changed' : 'new', part), report: part.report })
  }
  for (const [id, part] of old) if (!now.has(id)) changes.push({ id, line: line('removed', part), report: null })
  return changes
}

/** The calls of the watch. main gives the real ones, and the tests give stubs. */
export type WatchIo = {
  /** GET /inbox. */
  get: (signal: AbortSignal) => Promise<{ ok: boolean; text: string }>
  /** Waits `ms`, or less when `signal` aborts. */
  wait: (ms: number, signal: AbortSignal) => Promise<void>
  print: (line: string) => void
  now: () => Date
  status: LiveStatus
}

/**
 * Polls the inbox every `every` seconds until `signal` aborts, and shows each change on `status`. A failed poll prints
 * one line and keeps the records, so that a network error or a sleep of the machine does not stop the watch.
 */
export async function watchInbox(io: WatchIo, every: number, signal: AbortSignal): Promise<void> {
  const print = (line: string) => io.print(`${io.now().toISOString()} ${line}`)
  print(`the watch polls the inbox every ${String(every)} seconds`)
  let last: Inbox = { items: [], skipped: [] }
  while (!signal.aborted) {
    const inbox = await io.get(signal).then(
      ({ ok, text }) => (ok ? parseInbox(text) : null) ?? `the inbox failed: ${text.replace(/\s+/g, ' ').trim().slice(0, 200)}`,
      (error: unknown) => `the poll failed: ${reasonOf(error)}`,
    )
    if (signal.aborted) break
    if (typeof inbox === 'string') print(inbox)
    else {
      for (const change of inboxChanges(last, inbox)) {
        print(change.line)
        io.status.part(change.id, change.report)
      }
      io.status.run(inboxSummary(inbox))
      last = inbox
    }
    await io.wait(every * 1000, signal)
  }
  io.status.end({ message: 'the watch stopped', state: 'idle' })
}

/** The seconds from one poll of the watch to the next: 60 by default, and 10 or more. */
export function parseEvery(text: string | undefined): number {
  if (text === undefined) return 60
  if (!/^\s*\d+\s*$/.test(text) || Number(text) < 10) throw new StopError(`--every must be an integer of 10 or more seconds, not ${JSON.stringify(text)}`)
  return Number(text)
}

/**
 * Gives the text and the exit code for a resume response.
 * A body without a boolean `resumed` gives the raw text and exit code 1.
 * When `resumed` is a boolean, the exit code is 0 for true and 1 for false.
 * If `state` or `reason` is missing or has an incorrect type, the function gives the raw text.
 * For example, a Worker of an earlier version can return `{ resumed }`.
 */
export function resumeOutcome(text: string): { code: number; text: string } {
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return { code: 1, text }
  }
  if (typeof body !== 'object' || body === null || !('resumed' in body) || typeof body.resumed !== 'boolean') return { code: 1, text }
  const code = body.resumed ? 0 : 1
  const state = 'state' in body ? body.state : undefined
  const reason = 'reason' in body ? body.reason : undefined
  if (typeof reason !== 'string' || (state !== null && typeof state !== 'string')) return { code, text }
  // The state is the state before the call: a resumed run is queued or running now.
  return { code, text: `${body.resumed ? 'resumed: latest run was' : 'not resumed: latest run is'} ${state ?? 'none'}: ${reason}` }
}

/** A setting from the environment, else from .secrets/cloudflare.env. */
export function optionalSetting(name: string): string | undefined {
  const fromFile = existsSync(secretsFile)
    ? Object.fromEntries(
        readFileSync(secretsFile, 'utf8')
          .split('\n')
          .filter((line) => line.includes('='))
          .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
      )[name]
    : undefined
  return process.env[name] ?? fromFile
}

export function setting(name: string): string {
  const value = optionalSetting(name)
  if (!value) throw new StopError(`set ${name}, in the environment or in .secrets/cloudflare.env`)
  return value
}

type SwarmOptions = { action?: string; id?: string; answers?: string; model?: string; calls?: string; jobs?: string; output?: string }
export type RemoteOptions = SwarmOptions & { acceptance?: string; base?: string; budget?: string; every?: string; full?: boolean; hotfix?: boolean; json?: boolean; parallel?: string; ship?: boolean; spec?: boolean }

export type RemoteRequest = { body?: string; method: 'GET' | 'POST'; path: string }

const swarmFlags = ['action', 'id', 'model', 'calls', 'jobs', 'answers', 'output'] as const

function swarmAnswers(file: string | undefined) {
  const invalid = () => new StopError('swarm answer needs --answers <file.json> with a batch and a complete answers object, up to 32 KiB')
  if (!file) throw invalid()
  let value: unknown
  try {
    const stat = statSync(file)
    if (!stat.isFile() || stat.size > 32768) throw invalid()
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file)))
  } catch {
    // A parse error must not print the private answers.
    throw invalid()
  }
  if (!isObject(value) || Object.keys(value).length !== 2 || typeof value.batch !== 'string' ||
    !/^swarm-[1-9]\d*$/.test(value.batch) || !isObject(value.answers)) throw invalid()
  const answers = value.answers
  const count = Object.keys(answers).length
  if (!count) throw invalid()
  for (let i = 1; i <= count; i++) {
    const text = answers['Q' + i]
    if (typeof text !== 'string' || !text.trim() || text.length > 4096) throw invalid()
  }
  return JSON.stringify(value)
}

function swarmRequest(target: string | undefined, options: RemoteOptions): RemoteRequest {
  const action = options.action ?? 'status'
  if (!['status', 'report', 'artifact', 'start', 'resume', 'cancel', 'answer'].includes(action))
    throw new StopError('unknown swarm action ' + action)
  if (!target || target.includes('/pull/')) throw new StopError('swarm needs an issue and --id <run>')
  const { owner, repo, pr } = parseTarget(target)
  const { id, model, answers } = options
  if (!/^[\w-]{1,39}$/.test(owner) || !/^[A-Za-z0-9_-][\w.-]{0,99}$/.test(repo) || !/^[1-9]\d{0,9}$/.test(String(pr)))
    throw new StopError('invalid swarm issue')
  if (!id || !/^[A-Za-z0-9_-]{1,48}$/.test(id)) throw new StopError('swarm needs --id with 1 to 48 letters, digits, _ or -')
  const allowed = ['action', 'id', ...(action === 'start' ? ['calls', 'jobs', 'model'] :
    action === 'answer' ? ['answers'] : action === 'artifact' ? ['output'] : [])]
  for (const [key, value] of Object.entries(options))
    if (value !== undefined && !allowed.includes(key)) throw new StopError('swarm ' + action + ' does not take --' + key)
  const path = '/swarm/' + owner + '/' + repo + '/' + pr + '/' + id
  if (action === 'start') {
    const limit = (name: 'calls' | 'jobs') => {
      const n = options[name]
      if (n === undefined) return undefined
      if (!/^[1-9]\d*$/.test(n) || Number(n) > 10_000) throw new StopError('--' + name + ' must be an integer from 1 to 10000')
      return Number(n)
    }
    if (model !== undefined && (!model.trim() || model.length > 256 || /[\r\n]/.test(model))) throw new StopError('invalid swarm model')
    return { method: 'POST', path, body: JSON.stringify({ model, calls: limit('calls'), jobs: limit('jobs') }) }
  }
  if (action === 'answer') return { method: 'POST', path: path + '/answer', body: swarmAnswers(answers) }
  if (action === 'resume' || action === 'cancel') return { method: 'POST', path: path + '/' + action }
  if (options.output !== undefined && (!options.output || existsSync(options.output))) throw new StopError('--output needs a new file')
  return { method: 'GET', path: action === 'status' ? path : path + '/' + action }
}

/** Verify the handoff without materializing paths or applying removals in the local checkout. */
export async function verifySwarmArtifact(text: string) {
  const fail = () => new StopError('invalid or unverified swarm artifact')
  let result: unknown
  try { result = JSON.parse(text) } catch { throw fail() }
  if (!isObject(result) || typeof result.base !== 'string' || !/^[a-f0-9]{40}$/.test(result.base) ||
    !Array.isArray(result.files) || typeof result.revision !== 'string') throw fail()
  const layer: Overlay = Object.create(null)
  let total = 0
  for (const file of result.files) {
    if (!isObject(file) || typeof file.path !== 'string' || Object.hasOwn(layer, file.path) ||
      /[\\\x00-\x1f]/.test(file.path) || file.path.split('/').some(part => ['', '.', '..', '.git', '__proto__'].includes(part.toLowerCase()))) throw fail()
    if (file.remove === true && Object.keys(file).length === 2) {
      layer[file.path] = null
      continue
    }
    if (Object.keys(file).length !== 4 || typeof file.mode !== 'number' || !Number.isInteger(file.mode) ||
      file.mode < 0 || file.mode > 0o777 || typeof file.base64 !== 'string') throw fail()
    const bytes = Buffer.from(file.base64, 'base64')
    total += bytes.length
    if (total > 8 * 1024 * 1024 || bytes.toString('base64') !== file.base64 || await artifactId(bytes) !== file.sha256) throw fail()
    layer[file.path] = { blob: String(file.sha256), mode: file.mode, size: bytes.length }
  }
  const { treeRevision } = await import('../core/workflows/swarm/evidence.ts')
  if (await treeRevision(result.base, [layer]) === result.revision) return
  // treeRevision serializes the nested fields in insertion order. The store can also put the size before the mode.
  const bySize = Object.fromEntries(Object.entries(layer).map(([path, entry]) =>
    [path, entry && { blob: entry.blob, size: entry.size, mode: entry.mode }]))
  if (await treeRevision(result.base, [bySize]) !== result.revision) throw fail()
}

/** Checks the options of a command and gives its request to the Worker. A bad option stops before any network call. */
export function remoteRequest(command: string, target: string | undefined, options: RemoteOptions): RemoteRequest {
  if (command === 'swarm') return swarmRequest(target, options)
  for (const flag of swarmFlags) if (options[flag] !== undefined) throw new StopError('only swarm takes --' + flag)
  if (options.budget !== undefined && command !== 'start' && command !== 'develop' && command !== 'research')
    throw new StopError('only start, develop and research take --budget')
  if (options.acceptance !== undefined && command !== 'develop') throw new StopError('only develop takes --acceptance')
  if (options.json && command !== 'inbox') throw new StopError('only inbox takes --json')
  if (options.every !== undefined && command !== 'watch') throw new StopError('only watch takes --every')
  if (command === 'inbox' || command === 'watch') {
    if (target !== undefined) throw new StopError(`${command} takes no target: it lists all repositories of the GitHub App`)
    if (command === 'watch') parseEvery(options.every)
    return { method: 'GET', path: '/inbox' }
  }
  if (target === undefined) throw new StopError(`${command} needs a target\n\n${usage}`)
  if (command === 'research')
    for (const flag of ['hotfix', 'spec', 'full', 'ship'] as const) if (options[flag]) throw new StopError(`research does not take --${flag}`)
  if (command === 'prune') {
    const { owner, repo } = parseRepo(target)
    return { method: 'POST', path: `/prune/${owner}/${repo}` }
  }
  const { owner, repo, pr } = parseTarget(target)
  const budget = options.budget !== undefined ? { budget: parseBudget(options.budget) } : {}
  const parallel = options.parallel !== undefined ? parseParallel(options.parallel) : undefined
  const acceptance = options.acceptance === undefined ? {} : { acceptance: parseAcceptance(JSON.parse(readFileSync(options.acceptance, 'utf8'))) }
  const runs = `/runs/${owner}/${repo}/${pr}`
  const post = (to: string, body: object): RemoteRequest => ({ body: JSON.stringify(body), method: 'POST', path: to })
  const requests: Record<string, () => RemoteRequest> = {
    develop: () => post(`/develop/${owner}/${repo}/${pr}`, { base: options.base, full: options.full === true, hotfix: options.hotfix === true, spec: options.spec === true, parallel, ...acceptance, ...budget }),
    report: () => ({ method: 'GET', path: `${runs}/report` }),
    research: () => post(`/research/${owner}/${repo}/${pr}`, { base: options.base, parallel, ...budget }),
    resume: () => ({ method: 'POST', path: `${runs}/resume` }),
    start: () => post(runs, { full: options.full === true, ship: options.ship === true, ...budget }),
    status: () => ({ method: 'GET', path: runs }),
  }
  const request = Object.hasOwn(requests, command) ? requests[command] : undefined
  if (!request) throw new StopError(`unknown command ${command}\n\n${usage}`)
  return request()
}

async function main(): Promise<number> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      id: { type: 'string' },
      model: { type: 'string' },
      calls: { type: 'string' },
      jobs: { type: 'string' },
      answers: { type: 'string' },
      output: { type: 'string' },
      acceptance: { type: 'string' },
      base: { type: 'string' },
      budget: { type: 'string' },
      every: { type: 'string' },
      full: { type: 'boolean' },
      help: { short: 'h', type: 'boolean' },
      hotfix: { type: 'boolean' },
      json: { type: 'boolean' },
      parallel: { type: 'string' },
      ship: { type: 'boolean' },
      spec: { type: 'boolean' },
    },
  })
  const [command, target] = positionals
  if (values.help || !command) {
    console.log(usage)
    return values.help ? 0 : 2
  }
  if (command === 'swarm' && positionals.length > 3) throw new StopError('swarm takes one action and one issue')
  const request = command === 'swarm' && positionals.length === 3
    ? remoteRequest(command, positionals[2], { ...values, action: target })
    : remoteRequest(command, target, values)
  const factory = setting('FACTORY_URL').replace(/\/$/, '')
  const headers: Record<string, string> = { authorization: `Bearer ${setting('ADMIN_TOKEN')}` }
  if (request.body !== undefined) headers['content-type'] = 'application/json'
  if (command === 'watch') {
    const get = async (signal: AbortSignal) => {
      // A connection can hang after a sleep of the machine. The timeout ends the poll, and the next poll tries again.
      const response = await fetch(`${factory}${request.path}`, { headers, signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) })
      return { ok: response.ok, text: await response.text() }
    }
    return watch(get, values.every)
  }
  if (command === 'swarm') {
    const url = new URL(factory)
    if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))))
      throw new StopError('swarm needs an HTTPS Worker URL or a local development server')
  }
  const response = await fetch(`${factory}${request.path}`, {
    body: request.body, headers, method: request.method, ...(command === 'swarm' ? { redirect: 'error' } : {}),
  })
  const text = await response.text()
  if (command === 'swarm' && target === 'artifact' && response.ok) {
    await verifySwarmArtifact(text)
    if (values.output) {
      writeFileSync(values.output, text, { flag: 'wx', mode: 0o600 })
      console.log('Verified swarm artifact saved to ' + values.output)
      return 0
    }
  }
  if (command === 'inbox') {
    const outcome = inboxOutcome({ ok: response.ok, text }, { json: values.json === true })
    console.log(outcome.text)
    return outcome.code
  }
  if (command === 'prune') {
    const outcome = pruneOutcome({ ok: response.ok, text })
    console.log(outcome.text)
    return outcome.code
  }
  if (command === 'resume' && response.ok) {
    const outcome = resumeOutcome(text)
    console.log(outcome.text)
    return outcome.code
  }
  console.log(text)
  return response.ok ? 0 : 1
}

/** Watches the inbox on this terminal until Ctrl-C. The terminal can resume the watch after a restart. */
async function watch(get: WatchIo['get'], every: string | undefined): Promise<number> {
  const seconds = parseEvery(every)
  const resume = terminalResume(process.stdout)
  resume.report(hostCommand(['watch', ...(every !== undefined ? ['--every', String(seconds)] : [])]), process.cwd())
  const controller = new AbortController()
  // Ctrl-C stops the watch, so the terminal must not resume it.
  process.once('SIGINT', () => {
    resume.clear()
    controller.abort()
  })
  const io: WatchIo = {
    get,
    now: () => new Date(),
    print: (line) => console.log(line),
    status: terminalStatus(process.stdout, { title: 'agent-factory inbox' }),
    wait: (ms, signal) => sleep(ms, undefined, { signal }).catch(() => {}),
  }
  await watchInbox(io, seconds, controller.signal)
  return 0
}

if (fileURLToPath(import.meta.url) === process.argv[1])
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof StopError ? `stop: ${error.message}` : error)
      process.exit(2)
    },
  )
