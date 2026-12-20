import { artifactId } from '../artifacts.ts'
import { digest, type Outreach, type Publication } from '../research-release.ts'

export type Program = { number: number; title: string }
export type Source = { url: string; captured: string; sha256: string }
type Item = { title: string; url: string; summary: string }
export type Match = Item & { id: string; interests: string[]; programs: number[]; source: Source }
export type ScoutWeek = {
  week: string
  sources: Source[]
  programs: Program[]
  inspected: number
  matches: Match[]
  publications: Publication[]
}

/** Monday 00:00 UTC starts the next digest, including across a calendar year. */
export function monday(now: Date) {
  const day = new Date(now)
  day.setUTCDate(day.getUTCDate() - (day.getUTCDay() + 6) % 7)
  return day.toISOString().slice(0, 10)
}

function text(value: unknown) {
  return typeof value === 'string' ? value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]{1,500}>/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim() : ''
}

function item(title: unknown, link: unknown, summary: unknown): Item | null {
  const name = text(title)
  if (!name || typeof link !== 'string' || link.length > 1000 || !URL.canParse(link)) return null
  const url = new URL(link)
  if (url.protocol !== 'https:' || url.username || url.password) return null
  url.hash = ''
  return { title: name.slice(0, 300), url: url.href, summary: text(summary).slice(0, 1000) }
}

/** Read a bounded public JSON Feed, RSS 2.0 or Atom response. Never follow links or expand external entities. */
export function feedItems(bytes: Uint8Array): Item[] {
  if (bytes.length > 2_000_000) throw new Error('feed exceeds 2 MB')
  const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes).trim()
  const items: Item[] = []
  let count = 0
  const add = (entry: Item | null) => {
    if (++count > 1000) throw new Error('feed exceeds 1000 items')
    if (entry) items.push(entry)
  }
  if (source.startsWith('{')) {
    const data: unknown = JSON.parse(source)
    if (!data || typeof data !== 'object' || !('items' in data) || !Array.isArray(data.items)) throw new Error('expected JSON Feed items')
    for (const row of data.items) add(item(row?.title, row?.url ?? row?.external_url, row?.summary ?? row?.content_text))
  } else {
    if (/<!DOCTYPE|<!ENTITY/i.test(source) || !/<(rss|feed)\b/i.test(source) || !/<\/(rss|feed)>$/i.test(source))
      throw new Error('expected RSS, Atom or JSON Feed')
    // Split first so a malformed item cannot start a scan of the entire rest of the feed.
    for (const part of source.split(/<(?:item|entry)\b[^>]*>/i).slice(1)) {
      const end = part.search(/<\/(?:item|entry)>/i)
      if (end < 0 || end > 100_000) throw new Error('incomplete or oversized feed item')
      const body = part.slice(0, end)
      const field = (name: string) => new RegExp('<' + name + '\\b[^>]*>([\\s\\S]*?)</' + name + '>', 'i').exec(body)?.[1]
      const atom = body.match(/<link\b[^>]{1,1500}>/gi)?.find(tag => !/\brel=/i.test(tag) || /\brel=["']alternate["']/i.test(tag))
      const url = atom && /\bhref=["']([^"']+)["']/i.exec(atom)?.[1]
      add(item(field('title'), text(url || field('link')), field('summary') ?? field('description')))
    }
  }
  if (count && !items.length) throw new Error('no valid HTTPS entries')
  return items
}

const terms = (value: string) => value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
const generic = new Set(['with', 'that', 'from', 'this', 'the', 'and', 'for', 'new', 'using', 'search', 'study', 'research', 'data'])
const safe = (value: string) => value.replace(/[@#]/g, c => c === '@' ? '＠' : '＃').replace(/[^\p{L}\p{N} ,.:;()＋+−-]/gu, ' ').replace(/\s+/g, ' ').trim()
const link = (url: string) => '<' + url.replace(/>/g, '%3E') + '>'

function describe(match: Match) {
  const why = [...match.interests.map(safe), ...match.programs.map(n => 'program #' + n)]
  return [
    safe(match.title), link(match.url),
    'Matched ' + why.join(', '), 'Feed SHA-256 ' + match.source.sha256,
  ].join('\n\n')
}

/** The screen reads data only. It can propose an issue but cannot post, label or start a run. */
export async function scout(
  now: Date, policy: Outreach, programs: Program[], feeds: { url: string; bytes: Uint8Array }[], seen: ReadonlySet<string>,
): Promise<ScoutWeek> {
  if (feeds.length < 1 || feeds.length > 32) throw new Error('configure 1 to 32 research.feeds')
  if (!programs.length && !policy.interests.length) throw new Error('no open programs or notebook interests')
  const week = monday(now)
  const sources: Source[] = []
  const matches: Match[] = []
  const ids = new Set(seen)
  let inspected = 0
  const search = programs.map(p => ({ ...p, terms: [...new Set(terms(p.title).filter(t => t.length >= 3 && !generic.has(t)))] }))
  for (const { url, bytes } of feeds) {
    const source = { url, captured: now.toISOString(), sha256: await artifactId(bytes) }
    sources.push(source)
    for (const entry of feedItems(bytes)) {
      inspected++
      const words = new Set(terms(entry.title + ' ' + entry.summary))
      const interests = policy.interests.filter(term => terms(term).length && terms(term).every(t => words.has(t)))
      const related = search.filter(p => p.terms.length && p.terms.filter(t => words.has(t)).length >= Math.min(2, p.terms.length))
      if (!interests.length && !related.length) continue
      const id = await digest(entry.url)
      if (ids.has(id)) continue
      ids.add(id)
      matches.push({ ...entry, source, id, interests, programs: related.map(p => p.number) })
    }
  }
  const rank = (m: Match) => m.interests.length + m.programs.length
  matches.sort((a, b) => rank(b) - rank(a) || (a.id < b.id ? -1 : 1))
  const target = policy.repository
  const top = matches.slice(0, 10)
  const evidence = [...new Set(sources.map(s => s.sha256)), await digest(JSON.stringify(programs))]
  const publications: Publication[] = [{
    action: 'digest', key: 'digest/' + week, target, evidence,
    issue: {
      title: 'Research digest · ' + week,
      body: [
        `Week of ${week} UTC. ${inspected} entries checked, ${matches.length} new matches. Showing ${top.length}.`,
        ...top.map(describe), 'These are leads from public feeds. Verify the sources before use.',
      ].join('\n\n---\n\n'),
    },
  }]
  for (const entry of top.filter(item => item.interests.length && !item.programs.length).slice(0, 3)) publications.push({
    action: 'proposal', key: 'proposal/' + entry.id, target, evidence,
    issue: {
      title: 'Research proposal · ' + safe(entry.title).slice(0, 180),
      body: [
        'Review this lead before choosing a program.', describe(entry),
        'Which new, testable question does this source allow? Check prior work, define the data and name a result that could refute it.',
        'Only the notebook owner can take this proposal forward by applying the research label.',
      ].join('\n\n'),
    },
  })
  return { week, sources, programs, inspected, matches, publications }
}
