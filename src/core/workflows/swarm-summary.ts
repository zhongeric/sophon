import { costOf, formatUsd, priceOf, type Prices, type UsageRow } from '../usage.ts'

/**
 * The summary of the subtree of one unit (section 6): the count of its units, the counts by state in the order of
 * their first unit, the open user questions, and the spend in USD. The spend is undefined when a unit of the subtree
 * has a model without a price.
 */
export type UnitSummary = { units: number; states: [string, number][]; questions: number; usd: number | undefined }

/** The summaries of all units, for the log line and the report. `own` gives the spend of the agent of one unit. */
export type SummaryView = { summary(id: string): UnitSummary | undefined; own(id: string): number | undefined }

/** The text of a summary: `<n> units: <counts>[; <q> open user questions]; spend <usd | no price>`. */
export function summaryText(summary: UnitSummary): string {
  const counts = summary.states.map(([state, count]) => `${count} ${state}`).join(', ')
  const questions = summary.questions > 0 ? `; ${summary.questions} open user questions` : ''
  return `${summary.units} units: ${counts}${questions}; spend ${summary.usd === undefined ? 'no price' : formatUsd(summary.usd)}`
}

/** One unit in the view. `own` is the spend of its agent. `unpriced` counts the units of its subtree without a price. */
type Entry = {
  parent: string | null
  model: string
  state: string
  own: number | undefined
  units: number
  states: Map<string, number>
  questions: number
  spent: number
  unpriced: number
}

/**
 * The summaries as a view in memory (section 6). A change of one unit updates the unit and each manager above it, so
 * that no change walks the tree.
 */
export function summaryView(prices: Prices) {
  const entries = new Map<string, Entry>()
  /** The units whose subtree has an open user question. */
  let asked = new Set<string>()

  /** Gives a change to the unit and to each manager above it. */
  const up = (id: string | null, change: (entry: Entry) => void) => {
    for (let at = id; at !== null; ) {
      const entry = entries.get(at)
      if (!entry) return
      change(entry)
      at = entry.parent
    }
  }
  const count = (states: Map<string, number>, state: string, change: number) => states.set(state, (states.get(state) ?? 0) + change)

  /** A new unit. Its model gives its spend until it has usage. */
  function add(id: string, parent: string | null, model: string) {
    if (entries.has(id)) return
    entries.set(id, { parent, model, state: '', own: 0, units: 0, states: new Map(), questions: 0, spent: 0, unpriced: 0 })
    up(id, (entry) => (entry.units += 1))
    usage(id, undefined)
  }

  function state(id: string, next: string) {
    const entry = entries.get(id)
    if (!entry || entry.state === next) return
    const before = entry.state
    entry.state = next
    up(id, (each) => {
      if (before) count(each.states, before, -1)
      count(each.states, next, 1)
    })
  }

  /** The spend of the agent of a unit, with its subagents, from its usage row. The model of the row comes first. */
  function usage(id: string, row: UsageRow | undefined) {
    const entry = entries.get(id)
    if (!entry) return
    const price = priceOf(prices, row?.model ?? entry.model)
    const own = price === undefined ? undefined : row ? costOf(row.tokens, price) : 0
    const spent = (own ?? 0) - (entry.own ?? 0)
    const unpriced = (own === undefined ? 1 : 0) - (entry.own === undefined ? 1 : 0)
    entry.own = own
    if (spent !== 0 || unpriced !== 0)
      up(id, (each) => {
        each.spent += spent
        each.unpriced += unpriced
      })
  }

  /** The askers of each open user question. A question counts one time in each subtree that holds one of its askers. */
  function questions(askers: string[][]) {
    for (const id of asked) {
      const entry = entries.get(id)
      if (entry) entry.questions = 0
    }
    asked = new Set()
    for (const units of askers) {
      // A walk stops at a unit that the question already counts: the managers above it got the question too.
      const seen = new Set<string>()
      for (const unit of units)
        for (let at: string | null = unit; at !== null && !seen.has(at); ) {
          const entry = entries.get(at)
          if (!entry) break
          seen.add(at)
          asked.add(at)
          entry.questions += 1
          at = entry.parent
        }
    }
  }

  const view: SummaryView = {
    summary(id) {
      const entry = entries.get(id)
      if (!entry) return undefined
      return {
        units: entry.units,
        states: [...entry.states].filter(([, each]) => each > 0),
        questions: entry.questions,
        usd: entry.unpriced > 0 ? undefined : entry.spent,
      }
    },
    own: (id) => entries.get(id)?.own,
  }
  return { ...view, add, state, usage, questions }
}
