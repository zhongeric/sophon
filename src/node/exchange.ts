import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const usage = `Usage: ./sophon exchange export <project> <new-directory> [--json]
       ./sophon exchange import <project> <candidate.txt>... [--json]

Export only the starter and screen to NanoCLIMB. Keep the project private.
Import one batch of candidate files into an unused project. Sophon screens each
file and checks the finalists on private data. No worker or model runs on import.
Review your local screen and confirmation scripts first. Use optimize status,
report, resume or export on the original project after import.`

const maxBatch = 32 * 1024 * 1024
function read(path: string, limit: number) {
  const stat = lstatSync(path)
  if (!stat.isFile() || !stat.size || stat.size > limit) throw new Error('Expected a nonempty regular file within the size limit')
  const bytes = readFileSync(path)
  if (bytes.length !== stat.size) throw new Error('File changed during import')
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
}

function validate(candidates: unknown, maxBytes: number): asserts candidates is string[] {
  if (!Array.isArray(candidates) || !candidates.length || candidates.length > 128 || new Set(candidates).size !== candidates.length)
    throw new Error('Give 1 to 128 distinct candidates together')
  for (const item of candidates)
    if (typeof item !== 'string' || !item.trim() || Buffer.byteLength(item) > maxBytes || Buffer.from(item).toString() !== item)
      throw new Error('Invalid imported file')
}

/** Include these bytes in the run fingerprint, including on read-only opens. */
export function readImports(dir: string, maxBytes: number): string[] | undefined {
  const root = join(dir, '.sophon')
  const path = join(root, 'import.json')
  if (lstatSync(root, { throwIfNoEntry: false }) && !lstatSync(root).isDirectory()) throw new Error('Expected a private run directory')
  if (!lstatSync(path, { throwIfNoEntry: false })) return
  const candidates: unknown = JSON.parse(read(path, maxBatch))
  validate(candidates, maxBytes)
  return candidates
}

// NanoCLIMB calls this on its own disposable checkout. Never import callbacks or scores from that checkout.
const evaluator = `import { readFileSync, lstatSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
const limit = LIMIT
const file = lstatSync('artifact.txt')
if (!file.isFile() || file.size > limit) throw Error('invalid file')
const artifact = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(readFileSync('artifact.txt'))
if (!artifact.trim()) throw Error('empty file')
const data = existsSync('screen.json') ? JSON.parse(readFileSync('screen.json', 'utf8')) : undefined
const task = spawnSync(process.execPath, ['--permission', '--allow-fs-read=screen.mjs', '--disallow-code-generation-from-strings',
  '--max-old-space-size=128', 'screen.mjs'], { env: {}, input: JSON.stringify({ artifact, data }), timeout: TIMEOUT, encoding: 'utf8' })
if (task.status !== 0) throw Error('screen failed')
const { score } = JSON.parse(task.stdout)
if (!Number.isFinite(score)) throw Error('invalid score')
console.log(JSON.stringify({ score }))
`

export async function exchange(args: string[]) {
  const { positionals, values } = parseArgs({
    args, allowPositionals: true, options: { help: { type: 'boolean', short: 'h' }, json: { type: 'boolean' } },
  })
  if (!args.length || values.help) return usage
  const [cmd, projectPath, ...files] = positionals
  if (!projectPath || !files.length || (cmd === 'export' ? files.length !== 1 : cmd !== 'import')) throw new Error(usage)
  const dir = resolve(projectPath)
  const { project } = await import('./optimizer-input.ts')
  if (cmd === 'export') {
    const destination = resolve(files[0]!)
    const parent = relative(realpathSync(dir), realpathSync(dirname(destination)))
    if (parent !== '..' && !parent.startsWith('..' + sep)) throw new Error('Choose a directory outside the private project')
    for (const name of ['artifact.txt', 'screen.mjs', 'screen.json', 'optimize.json']) {
      const stat = lstatSync(join(dir, name), { throwIfNoEntry: false })
      if (stat && stat.nlink !== 1) throw new Error('Do not export linked public inputs')
    }
    const p = project(dir)
    mkdirSync(destination, { mode: 0o700 })
    const put = (name: string, text: string) => writeFileSync(join(destination, name), text, { flag: 'wx', mode: 0o600 })
    put('artifact.txt', p.original)
    put('screen.mjs', p.programs.screen)
    if (p.screenData !== undefined) put('screen.json', JSON.stringify(p.screenData))
    put('eval.mjs', evaluator.replace('LIMIT', String(p.maxBytes)).replace('TIMEOUT', String(p.timeoutMs)))
    const init = ['nanoclimb', 'init', '--cd', destination, '--keep', 'artifact.txt', '--eval', 'node eval.mjs', '--' + p.direction, p.goal]
    const quote = (word: string) => /^[A-Za-z0-9_./:-]+$/.test(word) ? word : "'" + word.replaceAll("'", "'\\''") + "'"
    return values.json ? JSON.stringify({ destination, init }) : 'Inspect the exported files, then initialize NanoCLIMB.\n' + init.map(quote).join(' ')
  }
  const root = join(dir, '.sophon')
  if (existsSync(root)) throw new Error('Use an unused project for the entire batch. A run directory already exists.')
  const p = project(dir)
  if (files.length > 128) throw new Error('Too many imported files')
  const candidates = files.map(path => read(path, p.maxBytes))
  validate(candidates, p.maxBytes)
  const batch = JSON.stringify(candidates)
  if (Buffer.byteLength(batch) > maxBatch) throw new Error('The batch exceeds 32 MiB')
  const costs = p.plan.costs
  const perFile = costs.proposal - costs.screen * (p.agent?.screens ?? 0) + costs.screen
  if (perFile * candidates.length + 2 * p.plan.confirmations * costs.confirmation > p.plan.budget)
    throw new Error('Insufficient budget for this batch and all planned confirmations')
  mkdirSync(root, { mode: 0o700 })
  writeFileSync(join(root, 'import.json'), batch, { flag: 'wx', mode: 0o600 })
  const { optimize } = await import('./optimize.ts')
  return optimize(['run', dir, ...(values.json ? ['--json'] : [])])
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  exchange(process.argv.slice(2)).then(console.log, error => {
    console.error(error instanceof Error ? error.message : 'Exchange failed')
    process.exitCode = 1
  })
}
