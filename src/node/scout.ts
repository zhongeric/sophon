import { lookup } from 'node:dns/promises'
import { get } from 'node:https'
import { isIP } from 'node:net'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { parseResearchConfig } from '../core/research.ts'
import { monday, scout, type Program } from '../core/workflows/scout.ts'
import { current, journal, journalPath, notebook, preview, publish, row, type Journal, type Notebook } from './research-outreach.ts'

const usage = `./sophon scout [--repo notebook] [--json]
./sophon scout [--repo notebook] --publish SHA256 --comment ID [--json]

Prepare a read-only weekly digest and up to three separate issue proposals.
The notebook's main branch supplies research.feeds and research/outreach.json.
Only --publish sends one approved issue. No labels or runs are created.
Use a weekly cron job for the first command. See docs/specs/research-release.md.`

/** A public feed cannot redirect a request or receive GitHub credentials. Pin the checked DNS result. */
export async function publicFeed(url: string): Promise<Uint8Array> {
  const endpoint = new URL(url)
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.port ||
    isIP(endpoint.hostname) || !endpoint.hostname.includes('.')) throw new Error('expected a public HTTPS feed')
  const { address } = await lookup(endpoint.hostname, { family: 4 })
  const [a, b] = address.split('.').map(Number)
  if (!a || !Number.isInteger(b) || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b! >= 64 && b! < 128) || (a === 169 && b === 254) || (a === 172 && b! >= 16 && b! <= 31) ||
    (a === 192 && (b === 0 || b === 168)) || (a === 198 && (b === 18 || b === 19)))
    throw new Error('refusing a non-public feed address')
  return new Promise((resolve, reject) => {
    const req = get(endpoint, {
      agent: false, family: 4, lookup: (_hostname, _options, answer) => answer(null, address, 4),
      signal: AbortSignal.timeout(20_000), headers: { 'User-Agent': 'Sophon research scout' },
    }, response => {
      response.on('error', reject)
      if (response.statusCode !== 200) {
        response.destroy()
        reject(new Error('feed HTTP status ' + response.statusCode))
        return
      }
      let total = 0
      const chunks: Buffer[] = []
      response.on('data', (chunk: Buffer) => {
        total += chunk.length
        if (total > 2_000_000) response.destroy(new Error('feed exceeds 2 MB'))
        else chunks.push(chunk)
      })
      response.on('end', () => resolve(Buffer.concat(chunks)))
    })
    req.on('error', reject)
  })
}

async function openPrograms(book: Notebook) {
  const programs: Program[] = []
  for (let page = 1; page <= 10; page++) {
    const issues = await book.api(`repos/${book.policy.repository}/issues?state=open&labels=agent-research&per_page=100&page=${page}`)
    if (!Array.isArray(issues)) throw new Error('expected open GitHub issues')
    for (const issue of issues) {
      const entry = row(issue)
      if (entry.pull_request) continue
      if (!Number.isSafeInteger(entry.number) || typeof entry.title !== 'string') throw new Error('invalid program issue')
      programs.push({ number: Number(entry.number), title: entry.title })
    }
    if (issues.length < 100) return programs.sort((a, b) => a.number - b.number)
  }
  throw new Error('incomplete program list at 1000 issues')
}

/** Read only on the first call of a UTC week. A failed fetch leaves that week open. */
export async function weekly(book: Notebook, store: Journal, urls: string[], fetch: typeof publicFeed, now: Date) {
  const week = monday(now)
  let report = await store.week(week)
  if (!report) {
    if (!urls.length || urls.length > 32) throw new Error('configure 1 to 32 research.feeds')
    await current(book)
    const programs = await openPrograms(book)
    const feeds = []
    for (const url of urls) feeds.push({ url, bytes: await fetch(url) })
    const draft = await scout(now, book.policy, programs, feeds, store.seen())
    for (const publication of draft.publications) publication.evidence = [...publication.evidence, book.pin]
    await store.record(draft, feeds)
    report = await store.week(week)
  }
  if (!report || report.publications.some(item => !item.evidence.includes(book.pin)))
    throw new Error('weekly report belongs to another notebook policy')
  const plans = []
  for (const publication of report.publications) plans.push(await store.plan(publication, book, now))
  return { report, plans }
}

export async function scoutCommand(args: string[]) {
  const { values } = parseArgs({ args, options: {
    repo: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    publish: { type: 'string' }, comment: { type: 'string' },
  } })
  if (values.help) return usage
  if ((values.publish !== undefined) !== (values.comment !== undefined) ||
    (values.publish !== undefined && !/^[0-9a-f]{64}$/.test(values.publish))) throw new Error(usage)
  const book = await notebook(values.repo ?? '.')
  const research = parseResearchConfig(JSON.parse(book.config).research, 'notebook main')
  const store = journal(journalPath(book))
  try {
    const now = new Date()
    if (values.publish && !(await store.week(monday(now)))) throw new Error('first prepare and review this week’s digest')
    const { report, plans } = await weekly(book, store, research.feeds ?? [], publicFeed, now)
    if (values.publish) {
      const plan = plans.find(item => item.scope === values.publish)
      if (!plan) throw new Error('unknown current-week scope')
      const receipt = await publish(book, store, plan, Number(values.comment))
      return values.json ? JSON.stringify(receipt) : receipt.url
    }
    if (values.json) return JSON.stringify({ report, plans })
    return ['Local preview. Nothing posted.', ...plans.map(preview)].join('\n\n')
  } finally {
    store.close()
  }
}

if (fileURLToPath(import.meta.url) === process.argv[1])
  scoutCommand(process.argv.slice(2)).then(console.log, error => { console.error(error.message); process.exitCode = 1 })
