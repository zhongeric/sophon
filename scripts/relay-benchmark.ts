/** A reproducible detector search. No provider, credential or live notebook is required. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { search, type SearchHost, type SearchPlan } from '../src/core/research-relay.ts'

type Star = { depth: number; repeats: number; transit: boolean }
const base = '[0.85,0]'
const transfer = ['[0.92,0.05]', '[0.88,0.08]']

function fields(seed: number, count: number) {
  let state = seed >>> 0
  const random = () => (state = (Math.imul(1664525, state) + 1013904223) >>> 0) / 2 ** 32
  return Array.from({ length: count }, () => Array.from({ length: 80 }, (_, i): Star => {
    const transit = i % 4 === 0
    const depth = random() * 0.8 + (transit ? 0.28 : 0)
    const repeats = random() * 0.9 + (transit ? 0.32 : 0)
    return { transit, depth, repeats }
  }))
}

// These two functions also form the standalone evaluator in the search-only export.
function detector(raw: string): [number, number] {
  const pair = JSON.parse(raw)
  if (!Array.isArray(pair) || pair.length !== 2 || !pair.every(x => Number.isFinite(x) && x >= 0 && x <= 2))
    throw new Error('expected [threshold, weight] in [0,2]')
  return [pair[0], pair[1]]
}

function score(raw: string, field: Star[]) {
  const [threshold, weight] = detector(raw)
  let recovered = 0
  let falsePositives = 0
  for (const star of field) {
    if (star.depth + weight * star.repeats < threshold) continue
    if (star.transit) recovered++
    else falsePositives++
  }
  // Equal weight for the true positive and true negative rates (20 positives, 60 negatives).
  return 0.5 * (recovered / 20 + 1 - falsePositives / 60)
}

const encode = (a: number, b: number) => JSON.stringify([a,b].map(x => Math.max(0, Math.min(2, Math.round(x * 100) / 100))))
const screenData = (seed: number) => fields(seed, 5)

function experiment(seed: number, policy: SearchPlan['policy']) {
  const train = screenData(seed)
  const screen = (raw: string) => train.reduce((sum, field) => sum + score(raw, field) - score(base, field), 0) / train.length
  let proposals = 0
  const host: SearchHost = {
    async propose({ base }) {
      // The same ordered moves in all arms. Only the point at which siblings share a parent differs.
      const moves = [[0.06,0.1],[-0.06,0],[0,0.15],[0.1,0],[0.03,0.05],[0,-0.1],[-0.1,0.04],[0.16,0.16]] as const
      const [x,y] = moves[proposals++ % moves.length]!
      const [a,b] = detector(base)
      return { artifact: encode(a + x, b + y), ...(x === 0.06 ? { technique: 'raise-weight' } : {}) }
    },
    async replay(name, raw) {
      if (name !== 'raise-weight') throw new Error('unknown technique')
      const [a,b] = detector(raw)
      return encode(a + 0.06, b + 0.1)
    },
    screen: async raw => screen(raw),
    async confirm(raw, key) {
      // Use disjoint random streams per finalist and batch. Pair each detector with the same baseline.
      let offset = 0
      for (const c of key) offset = (Math.imul(31, offset) + c.charCodeAt(0)) >>> 0
      const data = fields((seed ^ offset) >>> 0, 30)
      return data.map(field => score(raw, field) - score(base, field))
    },
  }
  const plan: SearchPlan = {
    base, reference: 0, margin: 0.01, width: 4, waves: 32, confirmations: 2, policy,
    budget: 64, costs: { proposal: 1, screen: 1, replay: 1, confirmation: 2 },
  }
  return { plan, host }
}

/** Each arm gets the same data, credit limit, proposal rule and validation policy. */
export async function benchmark(seed: number) {
  const rows = []
  for (const policy of ['serial', 'fixed', 'adaptive'] as const) {
    const { plan, host } = experiment(seed, policy)
    const result = await search(plan, host, transfer)
    rows.push({ seed, policy, budget: plan.budget, ...result })
  }
  return rows
}

/** Write a new directory. Only the training fields and evaluator enter the NanoCLIMB workspace. */
export function exportScreen(directory: string, seed: number) {
  mkdirSync(directory)
  const write = (name: string, data: string) => writeFileSync(join(directory, name), data, { flag: 'wx' })
  write('detector.json', base)
  write('fields.json', JSON.stringify(screenData(seed)))
  write('eval.mjs', [
    "import { readFileSync } from 'node:fs'",
    detector.toString(), score.toString(),
    "const raw = readFileSync('detector.json','utf8')",
    "const data = JSON.parse(readFileSync('fields.json','utf8'))",
    "const gain = data.reduce((sum, field) => sum + score(raw, field) - score('" + base + "', field), 0) / data.length",
    'console.log(JSON.stringify({ score: gain }))',
  ].join('\n'))
}

/** Read only a detector pair from the other runner. Never execute its scripts. */
export async function validateExternal(raw: string, seed: number) {
  const { plan, host } = experiment(seed, 'serial')
  const pair = JSON.stringify(detector(raw))
  return search({ ...plan, waves: 1 }, { ...host, propose: async () => ({ artifact: pair }) })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , mode = 'compare', value = '17', path] = process.argv
  const seed = Number(value)
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error('expected a uint32 seed')
  if (mode === 'export' && path) exportScreen(path, seed)
  else if (mode === 'confirm' && path) console.log(JSON.stringify(await validateExternal(readFileSync(path, 'utf8'), seed)))
  else if (mode === 'compare') console.log(JSON.stringify(await benchmark(seed)))
  else throw new Error('use compare [seed], export <seed> <new directory> or confirm <seed> <detector.json>')
}
