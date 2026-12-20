import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, open, readdir, realpath, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { artifactId, checkArtifactSize } from '../core/artifacts.ts'
import {
  calibrationSummary, forkCheckpoint, forkKinds, forkOutcomes, forkProgram, forkQuestions, parseResearchRecord, readForkJournal,
  type ForkCheckpoint, type ForkKind, type ForkOutcome,
} from '../core/research-forks.ts'
import { StopError } from '../core/stop.ts'

const usage = `Start from a research record. The source and all earlier decisions stay unchanged.

  node src/node/forks.ts init <record.md> <new-directory> [--evidence file]
  node src/node/forks.ts status <directory>
  node src/node/forks.ts branch <directory> <kind> --question "..." [--from id] [--evidence file]
  node src/node/forks.ts record <directory> <id> <outcome> --note "..." [--evidence file]
  node src/node/forks.ts report <directory>
  node src/node/forks.ts verify <directory> [--at id] [--source record.md] [--evidence file]
  node src/node/forks.ts handoff <directory> <id> --reason "..."
  node src/node/forks.ts link <directory> <id> <new-record.md> --reason "..." [--evidence file]

Kinds       ` + forkKinds.join(', ') + '\nOutcomes    ' + forkOutcomes.join(', ') + `

Use --json for machine output. Supply --pin SHA256 to require the journal head you saved.
Give --evidence for each local file. An inconclusive or blocked outcome can have none.
Review handoff output before using it as a new research program. No command starts a run.`

// Only read files the caller names. A journal never tells the CLI to open a path.
async function read(path: string): Promise<Buffer> {
  if (!(await lstat(path)).isFile()) throw new StopError('Expected a regular file without a symlink')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile()) throw new StopError('Expected a regular file')
    checkArtifactSize(stat.size)
    const data = await file.readFile()
    checkArtifactSize(data.length)
    return data
  } finally {
    await file.close()
  }
}

const fileName = (index: number) => String(index).padStart(9, '0') + '.json'

async function load(dir: string, pin?: string) {
  if (!(await lstat(dir)).isDirectory()) throw new StopError('Expected a research fork directory without a symlink')
  const names = (await readdir(dir)).filter(name => !/^\.tmp-[a-f0-9-]{36}$/.test(name)).sort()
  const lines = []
  for (const [index, name] of names.entries()) {
    if (name !== fileName(index)) throw new StopError('Unexpected file or missing checkpoint in the research fork journal')
    lines.push(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await read(join(dir, name))))
  }
  return readForkJournal(lines, pin)
}

/** A hard link makes a complete append visible to readers and refuses a concurrent writer at the same index. */
async function append(dir: string, history: ForkCheckpoint[], next: ForkCheckpoint) {
  const path = join(dir, fileName(history.length))
  const temp = join(dir, '.tmp-' + randomUUID())
  await writeFile(temp, JSON.stringify(next) + '\n', { flag: 'wx', mode: 0o600, flush: true })
  try {
    await link(temp, path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new StopError('Journal advanced. Check status and retry.')
    throw error
  } finally {
    await unlink(temp)
  }
  history.push(next)
}

function display(history: ForkCheckpoint[], detail: boolean): string {
  const lines = ['Research forks', '']
  const resolved = new Set(history.flatMap(node => node.step.op === 'record' ? [node.step.from] : []))
  for (const node of history) {
    const { id, step } = node
    const label = 'from' in step ? id + ' from ' + step.from : id
    if ('source' in step) {
      const s = step.source
      lines.push(label + '  ' + s.run + '  ' + s.status)
      if (detail) {
        if (step.op === 'link') lines.push('  Reason  ' + step.reason)
        lines.push('  Base  ' + s.base, '  Record SHA-256  ' + s.sha256)
        if (s.parent) lines.push('  Source parent  ' + s.parent)
        for (const p of s.preregs) lines.push('  ' + p.path + ' at ' + p.commit + '  ' + p.sha256)
        for (const c of s.calibrations) lines.push('  ' + calibrationSummary(c))
        for (const hash of s.artifacts) lines.push('  Recorded artifact  ' + hash)
      }
    } else if (step.op === 'branch') {
      lines.push(label + '  ' + (resolved.has(id) ? 'answered' : 'open') + '  ' + step.kind + '  ' + step.question)
    } else {
      lines.push(label + '  ' + step.outcome + '  ' + step.note)
    }
    if (detail) {
      for (const hash of node.evidence) lines.push('  Local evidence  ' + hash)
      lines.push('  Checkpoint  ' + node.sha256, '')
    }
  }
  lines.push('', 'Journal head  ' + history.at(-1)!.sha256)
  return lines.join('\n')
}

const commands: Record<string, [number, string[]]> = {
  init: [2, ['evidence']], status: [1, []], report: [1, []], verify: [1, ['at', 'source', 'evidence']],
  branch: [2, ['from', 'question', 'evidence']], record: [3, ['note', 'evidence']],
  handoff: [2, ['reason']], link: [3, ['reason', 'evidence']],
}

/** Return the exact output of the local command without printing or publishing it. */
export async function forks(args: string[]): Promise<string> {
  const { positionals, values } = parseArgs({
    args, allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' }, pin: { type: 'string' },
      at: { type: 'string' },
      evidence: { type: 'string', multiple: true }, source: { type: 'string', multiple: true },
      from: { type: 'string' }, question: { type: 'string' }, note: { type: 'string' }, reason: { type: 'string' },
    },
  })
  if (values.help || args.length === 0) return usage
  const [cmd = '', first = '', second = '', third = ''] = positionals
  const spec = Object.hasOwn(commands, cmd) && commands[cmd]
  if (!spec || positionals.length !== spec[0] + 1 || positionals.some(arg => !arg.trim())) throw new StopError(usage)
  for (const opt of Object.keys(values))
    if (opt !== 'json' && !(opt === 'pin' && cmd !== 'init') && !spec[1].includes(opt)) throw new StopError('Unexpected option --' + opt)
  const dir = cmd === 'init' ? second : first
  const evidence: string[] = []
  for (const path of values.evidence ?? []) {
    const privateFile = /(^|[\\/])(\.env|\.secrets?|holdouts?)([_.\\/-]|$)/i
    if (privateFile.test(path) || privateFile.test(await realpath(path))) throw new StopError('Do not attach holdout or secret files')
    evidence.push(await artifactId(await read(path)))
  }
  const history = cmd === 'init' ? [] : await load(dir, values.pin)
  if (cmd === 'init') {
    const source = await parseResearchRecord(await read(first))
    const root = await forkCheckpoint(history, { op: 'init', source }, evidence)
    await mkdir(dir, { mode: 0o700 })
    await append(dir, history, root)
    for (const kind of forkKinds)
      await append(dir, history, await forkCheckpoint(history, { op: 'branch', from: 'root', kind, question: forkQuestions[kind] }))
  } else if (cmd === 'branch') {
    const step = { op: 'branch' as const, from: values.from ?? 'root', kind: second as ForkKind, question: values.question ?? '' }
    await append(dir, history, await forkCheckpoint(history, step, evidence))
  } else if (cmd === 'record') {
    const step = { op: 'record' as const, from: second, outcome: third as ForkOutcome, note: values.note ?? '' }
    await append(dir, history, await forkCheckpoint(history, step, evidence))
  } else if (cmd === 'link') {
    const source = await parseResearchRecord(await read(third))
    const step = { op: 'link' as const, from: second, reason: values.reason ?? '', source }
    await append(dir, history, await forkCheckpoint(history, step, evidence))
  } else if (cmd === 'handoff') {
    const program = forkProgram(history, second, values.reason ?? '')
    return values.json ? JSON.stringify({ head: history.at(-1)!.sha256, program }) : program
  } else if (cmd === 'verify') {
    const selected = history.filter(node => values.at === undefined || node.id === values.at)
    if (!selected.length) throw new StopError('Unknown checkpoint ID')
    const sources = selected.flatMap(({ step }) => 'source' in step ? [step.source] : [])
    for (const path of values.source ?? []) {
      const current = await parseResearchRecord(await read(path))
      if (!sources.some(source => JSON.stringify(source) === JSON.stringify(current))) throw new StopError('Source differs from the pinned records')
    }
    const hashes = new Set([...selected.flatMap(node => node.evidence), ...sources.flatMap(s => [...s.artifacts, ...s.preregs.map(p => p.sha256)])])
    for (const hash of evidence) if (!hashes.has(hash)) throw new StopError('Evidence differs from the pinned files')
    if (!values.json) return 'Verified ' + history.length + ' checkpoints, ' + (values.source?.length ?? 0) + ' source files and ' +
      evidence.length + ' evidence files.\nJournal head  ' + history.at(-1)!.sha256
  }
  if (values.json) return JSON.stringify({ head: history.at(-1)!.sha256, checkpoints: history })
  return display(history, cmd === 'report')
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    console.log(await forks(process.argv.slice(2)))
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Failed to read the research forks')
    process.exitCode = 1
  }
}
