import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { failAt, isObject, nonEmptyString, object, stringList } from '../core/config-fields.ts'
import type { SearchPlan } from '../core/research-relay.ts'
import { readImports } from './exchange.ts'

const fail = failAt('optimize.json')
const sizeLimit = 1024 * 1024
export const hash = (text: string) => createHash('sha256').update(text).digest('hex')

function integer(value: unknown, name: string, max = 1_000_000, min = 1): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
    fail(name, 'must be an integer from ' + min + ' to ' + max)
  return value as number
}

function flag(value: unknown, name: string) {
  if (value !== undefined && typeof value !== 'boolean') fail(name, 'must be true or false')
  return value === true
}

function config(raw: unknown, base: string, dir?: string) {
  const data = object(raw, 'settings', [
    'goal', 'direction', 'margin', 'budget', 'width', 'waves', 'policy', 'confirmations', 'costs', 'cache',
    'sharing', 'shareEvery', 'narrow', 'patience', 'restarts', 'agent', 'replay', 'maxBytes', 'timeoutMs',
  ], fail)
  if (Object.values(data).includes(null)) fail('settings', 'omit optional values instead of using null')
  const goal = nonEmptyString(data.goal, 'goal', fail)
  if (data.direction !== 'max' && data.direction !== 'min') throw new Error('direction must be max or min')
  const direction = data.direction
  const policy = data.policy ?? 'fixed'
  if (policy !== 'fixed' && policy !== 'serial' && policy !== 'adaptive') throw new Error('unknown policy')
  const sharing = data.sharing ?? 'shared'
  if (sharing !== 'shared' && sharing !== 'periodic' && sharing !== 'isolated') throw new Error('unknown sharing')
  if (typeof data.margin !== 'number' || !Number.isFinite(data.margin) || data.margin <= 0) throw new Error('margin must be positive')
  const fees = object(data.costs ?? {}, 'costs', ['proposal', 'screen', 'confirmation', 'replay'], fail)
  if (Object.values(fees).includes(null)) fail('costs', 'omit optional prices instead of using null')
  const budget = integer(data.budget, 'budget')
  const screen = integer(fees.screen ?? 1, 'screen')
  const maxBytes = integer(data.maxBytes ?? 65536, 'maxBytes', sizeLimit)
  const imports = dir ? readImports(dir, maxBytes) : undefined
  if (imports) integer(imports.length, 'imported candidate count', 128)
  const agent = data.agent === undefined || imports ? undefined : agentConfig(data.agent)
  const replay = data.replay === undefined || imports ? undefined : replayConfig(data.replay, maxBytes)
  const timeoutMs = integer(data.timeoutMs ?? (agent ? 180000 : 10000), 'timeoutMs', 3600000)
  const plan: SearchPlan = {
    base: hash(artifact(base, maxBytes)), reference: 0, margin: data.margin, budget: budget - screen, policy, sharing,
    width: integer(data.width ?? 4, 'width', 128), waves: integer(data.waves ?? 10, 'waves'),
    confirmations: integer(data.confirmations ?? 2, 'confirmations', 10000),
    costs: {
      proposal: integer(fees.proposal ?? 1, 'proposal') + screen * (agent?.screens ?? 0),
      screen, confirmation: integer(fees.confirmation ?? 2, 'confirmation'), replay: integer(fees.replay ?? 1, 'replay'),
    },
    cache: flag(data.cache, 'cache'),
    ...(data.narrow === undefined ? {} : { narrow: flag(data.narrow, 'narrow') }),
    ...(data.shareEvery === undefined ? {} : { shareEvery: integer(data.shareEvery, 'shareEvery') }),
    ...(data.patience === undefined ? {} : { patience: integer(data.patience, 'patience') }),
    ...(data.restarts === undefined ? {} : { restarts: integer(data.restarts, 'restarts', 10000, 0) }),
  }
  if ((sharing === 'periodic') !== (plan.shareEvery !== undefined))
    throw new Error('shareEvery is required for periodic sharing and invalid for other sharing modes')
  if (plan.restarts && !plan.patience) throw new Error('restarts needs patience')
  // Import is a single round of independent local measurements. It must fit in full.
  if (imports) {
    plan.width = imports.length
    plan.waves = 1
    plan.policy = 'fixed'
    plan.sharing = 'shared'
    delete plan.shareEvery
    plan.narrow = false
  }
  const minimum = (imports?.length ?? 1) * (plan.costs.proposal + screen) + 2 * plan.costs.confirmation * plan.confirmations
  if (plan.budget < minimum)
    throw new Error('budget must cover the baseline, initial proposals with screening, and two checks for every finalist')
  return { direction, goal, agent, replay, plan, timeoutMs, maxBytes, budget, imports }
}

function agentConfig(raw: unknown) {
  const spec = object(raw, 'agent', ['model', 'plan', 'maxTurns', 'screens'], fail)
  if (Object.values(spec).includes(null)) fail('agent', 'omit optional values instead of using null')
  return {
    model: nonEmptyString(spec.model, 'agent.model', fail), plan: flag(spec.plan, 'agent.plan'),
    maxTurns: integer(spec.maxTurns ?? 5, 'agent.maxTurns', 100), screens: integer(spec.screens ?? 0, 'agent.screens', 100, 0),
  }
}

function replayConfig(raw: unknown, limit: number) {
  const spec = object(raw, 'replay', ['techniques', 'bases'], fail)
  const techniques = stringList(spec.techniques, 'replay.techniques', fail)
  const bases = stringList(spec.bases, 'replay.bases', fail).map(text => artifact(text, limit))
  if (new Set(bases).size < 2) fail('replay.bases', 'needs at least two distinct bases')
  return { techniques, bases }
}

export function artifact(value: unknown, maxBytes: number): string {
  if (typeof value !== 'string' || !value.trim() || Buffer.from(value).toString('utf8') !== value || Buffer.byteLength(value) > maxBytes)
    throw new Error('expected a non-empty UTF-8 artifact within maxBytes')
  return value
}

function parse(text: string, name: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(name + ' must contain valid JSON')
  }
}

function input(path: string, data = false, optional = false): string {
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (optional && !file) return ''
  if (!file?.isFile() || file.nlink !== 1 || file.size > (data ? 32 : 1) * sizeLimit || !file.size)
    throw new Error('expected a non-empty regular file without links within the size limit at ' + path)
  const bytes = readFileSync(path)
  if (bytes.length !== file.size) throw new Error('file changed while reading ' + path)
  return new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes)
}

function partitions(screen: string, confirm: string) {
  const screenData = screen ? parse(screen, 'screen.json') : undefined
  const holdout = confirm ? parse(confirm, 'confirm.json') : undefined
  if (screen && confirm && isDeepStrictEqual(screenData, holdout))
    throw new Error('screen and confirmation data must be distinct')
  return { screenData, holdout }
}

/** Read and validate every input before creating the project. No script or model is run at this point. */
export function starter(options: Record<string, string | boolean | undefined>) {
  const need = (name: string) => nonEmptyString(options[name], '--' + name, failAt('init'))
  if ((options.min === undefined) === (options.max === undefined)) throw new Error('choose either --min or --max with the goal text')
  if ((options.model === undefined) === (options.worker === undefined)) throw new Error('choose either --model or --worker')
  if (options.plan && !options.model) throw new Error('--plan requires --model')
  const base = input(need('keep'))
  const direction = options.min === undefined ? 'max' : 'min'
  const settings = {
    direction, goal: need(direction), margin: Number(need('margin')), budget: Number(need('budget')),
    ...(options.width === undefined ? {} : { width: Number(need('width')) }),
    ...(options.waves === undefined ? {} : { waves: Number(need('waves')) }),
    ...(options.model === undefined ? {} : { agent: { model: need('model'), plan: !!options.plan } }),
    ...(Buffer.byteLength(base) > 65536 ? { maxBytes: sizeLimit } : {}),
  }
  config(settings, base)
  const files: Record<string, string> = {
    'artifact.txt': base, 'optimize.json': JSON.stringify(settings, null, 2) + '\n',
    'screen.mjs': input(need('screen')), 'confirm.mjs': input(need('confirm')),
  }
  if (options.worker !== undefined) files['worker.mjs'] = input(need('worker'))
  for (const stage of ['screen', 'confirm']) {
    const name = stage + '-data'
    if (options[name] !== undefined) files[stage + '.json'] = input(need(name), true)
  }
  partitions(files['screen.json'] ?? '', files['confirm.json'] ?? '')
  return files
}

/** Snapshot all inputs before the first proposal. A standalone evaluation never opens the holdout. */
export function project(dir: string, screenOnly = false) {
  const digest = createHash('sha256').update(JSON.stringify(['optimizer-1', process.version, process.arch, process.platform]))
  const read = (name: string, optional = false): string => {
    const text = input(join(dir, name), optional, optional)
    if (text) digest.update(name).update(createHash('sha256').update(text).digest())
    return text
  }
  const original = read('artifact.txt')
  const settings = config(parse(read('optimize.json'), 'optimize.json'), original, screenOnly ? undefined : dir)
  if (settings.imports) digest.update('import.json').update(hash(JSON.stringify(settings.imports)))
  const screenData = read('screen.json', true)
  const holdout = screenOnly ? '' : read('confirm.json', true)
  const programs = {
    worker: screenOnly || settings.agent || settings.imports ? '' : read('worker.mjs'), screen: read('screen.mjs'),
    confirm: screenOnly ? '' : read('confirm.mjs'), replay: !screenOnly && settings.replay ? read('replay.mjs') : '',
  }
  return {
    ...settings, original, programs, fingerprint: digest.digest('hex'),
    ...partitions(screenData, holdout),
  }
}

export type Project = ReturnType<typeof project>

/** Run only a reviewed JS program. Node permissions prevent accidental file access and child processes. */
export async function execute(project: Project, role: keyof Project['programs'], payload: object, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const cwd = mkdtempSync(join(tmpdir(), 'sophon-'))
  try {
    const file = join(cwd, 'task.mjs')
    writeFileSync(file, project.programs[role], { mode: 0o400, flag: 'wx' })
    const input = JSON.stringify(payload)
    const raw = await new Promise<Buffer>((resolve, reject) => {
      const child = spawn(process.execPath, [
        '--permission', '--allow-fs-read=' + file, '--disallow-code-generation-from-strings',
        '--max-old-space-size=128', file,
      ], { cwd, env: {}, stdio: ['pipe', 'pipe', 'ignore'] })
      const chunks: Buffer[] = []
      let bytes = 0
      let error: string | undefined
      const stop = (reason: string) => {
        error ??= reason
        child.kill('SIGKILL')
      }
      const timer = setTimeout(() => stop('timed out'), project.timeoutMs)
      // A nested screen shares the deadline of its agent. Wait for close before removing the workspace.
      const cancel = () => stop('cancelled by the agent deadline')
      signal?.addEventListener('abort', cancel, { once: true })
      if (signal?.aborted) cancel()
      child.stdout.on('data', (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes > 8 * sizeLimit) stop('exceeded the output limit')
        else chunks.push(chunk)
      })
      child.on('error', () => { error = 'could not start' })
      child.on('close', code => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
        if (error || code !== 0) reject(new Error(role + ' ' + (error ?? 'failed with exit code ' + code)))
        else resolve(Buffer.concat(chunks))
      })
      // A command can exit before it reads the full request.
      child.stdin.on('error', () => stop('failed to read the request'))
      child.stdin.end(input)
    })
    const reply = parse(new TextDecoder('utf8', { fatal: true }).decode(raw), role + ' output')
    if (!isObject(reply)) throw new Error(role + ' must return an object')
    return reply
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}
