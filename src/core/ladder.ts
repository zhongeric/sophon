/** A value of a tier: a number, or a rate as failures over trials. Its shape gives its noise model (section 5.1 of docs/specs/campaign-workflow.md). */
export type Value = number | { failures: number; trials: number }

/** The last line of one run of a tier command. */
export type TierOutput = { objective: Value; constraints: Record<string, Value> }

export type Goal = 'min' | 'max'

/** A constraint of the contract. It has exactly one of max and min. */
export type Constraint = { name: string; max?: number; min?: number }

/** The objective of the contract. `margin` is the smallest gain that counts. */
export type Objective = { name: string; goal: Goal; margin: number }

export type Side = 'upper' | 'lower'

/** The result of a pass rule, with one reason for each rule that failed, so that the archive can keep them. */
export type LowerTierVerdict = { passed: boolean; estimates: Record<string, number>; reasons: string[] }

/** The result of one run of the acceptance tier. `bounds` has the bound of each value on its unfavorable side. */
export type AcceptanceVerdict = LowerTierVerdict & { bounds: Record<string, number> }

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

/** The problem of a value, or null when it is a finite number or a valid rate. */
function valueProblem(value: unknown, at: string): string | null {
  if (typeof value === 'number') return Number.isFinite(value) ? null : `${at} must be a finite number`
  if (!isObject(value)) return `${at} must be a number or {"failures": <n>, "trials": <n>}`
  const { failures, trials, ...rest } = value
  const problems: string[] = []
  if (Object.keys(rest).length > 0) problems.push(`${at} has unknown keys ${Object.keys(rest).join(', ')}`)
  if (!isCount(failures)) problems.push(`${at}.failures must be an integer of 0 or more`)
  if (!isCount(trials) || trials < 1) problems.push(`${at}.trials must be an integer of 1 or more`)
  else if (isCount(failures) && failures > trials) problems.push(`${at}.failures must be at most ${at}.trials`)
  return problems.length > 0 ? problems.join(', ') : null
}

/**
 * Parses the last non-empty line of the output of a tier command (section 3). `constraints` gives the constraint names
 * of the contract, and the line must give exactly these names. Throws one error that lists each problem.
 */
export function parseTierOutput(output: string, constraints: string[]): TierOutput {
  const line = output.split('\n').map((item) => item.trim()).filter((item) => item !== '').at(-1)
  if (line === undefined) throw new Error('the tier printed nothing, but its last line must be a JSON object')
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch {
    throw new Error('the last line of the tier is not JSON')
  }
  if (!isObject(value)) throw new Error('the last line of the tier is not a JSON object')
  const problems: string[] = []
  const objective = valueProblem(value.objective, 'objective')
  if (objective !== null) problems.push(objective)
  // A contract with no constraints lets the line omit them.
  const given = value.constraints === undefined && constraints.length === 0 ? {} : value.constraints
  if (!isObject(given)) problems.push('constraints must be an object of name to value')
  else {
    const missing = constraints.filter((name) => !Object.hasOwn(given, name))
    if (missing.length > 0) problems.push(`constraints has no value for ${missing.join(', ')}`)
    const unknown = Object.keys(given).filter((name) => !constraints.includes(name))
    if (unknown.length > 0) problems.push(`constraints has ${unknown.join(', ')}, which the contract does not have`)
    for (const name of constraints.filter((item) => Object.hasOwn(given, item))) {
      const problem = valueProblem(given[name], `constraints.${name}`)
      if (problem !== null) problems.push(problem)
    }
  }
  if (problems.length > 0) throw new Error(`the last line of the tier: ${problems.join(', ')}`)
  return { objective: value.objective as Value, constraints: Object.fromEntries(constraints.map((name) => [name, (given as Record<string, Value>)[name]!])) }
}

/** The numbers of the repeats, or their rates. Throws for an empty list or for a mix of numbers and rates. */
function split(values: Value[]): { numbers: number[]; rates: null } | { numbers: null; rates: { failures: number; trials: number }[] } {
  if (values.length === 0) throw new Error('a value needs at least one repeat')
  const numbers = values.filter((value) => typeof value === 'number')
  if (numbers.length === values.length) return { numbers, rates: null }
  if (numbers.length > 0) throw new Error('the repeats of a value mix numbers and rates')
  return { numbers: null, rates: values.filter((value) => typeof value !== 'number') }
}

const mean = (numbers: number[]) => numbers.reduce((sum, item) => sum + item, 0) / numbers.length

/** The sum of the failures and the sum of the trials of the repeats. */
const pool = (rates: { failures: number; trials: number }[]) => ({
  failures: rates.reduce((sum, rate) => sum + rate.failures, 0),
  trials: rates.reduce((sum, rate) => sum + rate.trials, 0),
})

/** The estimate of the repeats of one value: the mean of numbers, or the sum of the failures over the sum of the trials. */
export function estimate(values: Value[]): number {
  const { numbers, rates } = split(values)
  if (numbers !== null) return mean(numbers)
  const { failures, trials } = pool(rates)
  return failures / trials
}

function checkOpenUnit(name: string, value: number) {
  if (!(value > 0 && value < 1)) throw new Error(`${name} must be between 0 and 1, not ${value}`)
}

/**
 * The one-sided bound of the repeats of one value at `confidence` (section 5.1):
 * - numbers, one repeat: the number, because the value has no noise.
 * - numbers, two or more repeats: Student t on the mean, with the sample standard deviation.
 * - rates: Clopper-Pearson on the sum of the failures and the sum of the trials.
 */
export function bound(values: Value[], side: Side, confidence: number): number {
  checkOpenUnit('the confidence', confidence)
  const { numbers, rates } = split(values)
  if (numbers !== null) {
    const n = numbers.length
    const center = mean(numbers)
    if (n === 1) return center
    const s = Math.sqrt(numbers.reduce((sum, item) => sum + (item - center) ** 2, 0) / (n - 1))
    if (s === 0) return center
    const half = (tQuantile(confidence, n - 1) * s) / Math.sqrt(n)
    return side === 'upper' ? center + half : center - half
  }
  const { failures: x, trials: n } = pool(rates)
  if (side === 'upper') return x === n ? 1 : betaQuantile(confidence, x + 1, n - x)
  return x === 0 ? 0 : betaQuantile(1 - confidence, x, n - x + 1)
}

/**
 * The confidence of the acceptance tier with the Bonferroni correction: 1 - alpha / k. k is the maximum number of candidates
 * fixed before confirmation against this reference. Keep k constant across the family (CG13).
 */
export function acceptanceConfidence(k: number, alpha = 0.05): number {
  if (!Number.isSafeInteger(k) || k < 1) throw new Error(`k must be an integer of 1 or more, not ${k}`)
  checkOpenUnit('alpha', alpha)
  return 1 - alpha / k
}

/** True when `a` beats `b` by the margin: lower for the goal min, higher for max. */
export function beats(a: number, b: number, goal: Goal, margin: number): boolean {
  return goal === 'min' ? a <= b - margin : a >= b + margin
}

function checkContract(objective: Objective, constraints: Constraint[]) {
  const problems: string[] = []
  const wrong = constraints.filter((item) => (item.max === undefined) === (item.min === undefined)).map((item) => item.name)
  if (wrong.length > 0) problems.push(`each constraint needs exactly one of max and min: ${wrong.join(', ')}`)
  const names = [objective.name, ...constraints.map((item) => item.name)]
  const repeated = names.filter((name, index) => names.indexOf(name) !== index)
  if (repeated.length > 0) problems.push(`the objective and the constraints repeat ${[...new Set(repeated)].join(', ')}`)
  if (problems.length > 0) throw new Error(problems.join('\n'))
}

/** The repeats of the objective and of each constraint, by name. Throws when a run has no value for a constraint. */
function repeats(runs: TierOutput[], objective: Objective, constraints: Constraint[]): Map<string, Value[]> {
  if (runs.length === 0) throw new Error('a tier needs at least one run')
  const missing = constraints.filter((item) => runs.some((run) => run.constraints[item.name] === undefined)).map((item) => item.name)
  if (missing.length > 0) throw new Error(`some runs have no value for ${missing.join(', ')}`)
  return new Map([[objective.name, runs.map((run) => run.objective)], ...constraints.map((item): [string, Value[]] => [item.name, runs.map((run) => run.constraints[item.name]!)])])
}

/** The reason that a value breaks its constraint, or null when it is on the correct side. */
function constraintReason(constraint: Constraint, value: number, what: string): string | null {
  if (constraint.max !== undefined) return value <= constraint.max ? null : `${constraint.name}: ${what} ${value} is above the max ${constraint.max}`
  return value >= constraint.min! ? null : `${constraint.name}: ${what} ${value} is below the min ${constraint.min}`
}

/**
 * The pass rule of a lower tier (section 5.3, CD9): each constraint estimate is on the correct side, and the objective
 * estimate beats the estimate of the parent by the margin. With a null parent, only the constraints count.
 */
export function lowerTierPasses(runs: TierOutput[], parent: number | null, objective: Objective, constraints: Constraint[]): LowerTierVerdict {
  checkContract(objective, constraints)
  const estimates = Object.fromEntries([...repeats(runs, objective, constraints)].map(([name, values]) => [name, estimate(values)]))
  const reasons: string[] = []
  const score = estimates[objective.name]!
  if (parent !== null && !beats(score, parent, objective.goal, objective.margin))
    reasons.push(`${objective.name}: the estimate ${score} does not beat the parent ${parent} by the margin ${objective.margin} (goal ${objective.goal})`)
  for (const constraint of constraints) {
    const reason = constraintReason(constraint, estimates[constraint.name]!, 'the estimate')
    if (reason !== null) reasons.push(reason)
  }
  return { passed: reasons.length === 0, estimates, reasons }
}

/**
 * The pass rule of one run of the acceptance tier (section 5.3). At the confidence acceptanceConfidence(k), the bound of
 * the objective on its unfavorable side beats the reference by the margin, and the bound of each constraint on its
 * unfavorable side is on the correct side. The caller calls it for each of the two runs, because each must pass alone.
 */
export function acceptancePasses(runs: TierOutput[], reference: number, k: number, objective: Objective, constraints: Constraint[]): AcceptanceVerdict {
  checkContract(objective, constraints)
  const confidence = acceptanceConfidence(k)
  const values = repeats(runs, objective, constraints)
  const estimates = Object.fromEntries([...values].map(([name, items]) => [name, estimate(items)]))
  // The unfavorable side is the side that the rule checks: for min, a high value fails.
  const sides = new Map<string, Side>([[objective.name, objective.goal === 'min' ? 'upper' : 'lower'], ...constraints.map((item): [string, Side] => [item.name, item.max !== undefined ? 'upper' : 'lower'])])
  const bounds = Object.fromEntries([...values].map(([name, items]) => [name, bound(items, sides.get(name)!, confidence)]))
  const reasons: string[] = []
  const score = bounds[objective.name]!
  const what = (name: string) => `the ${sides.get(name)} bound at ${confidence}`
  if (!beats(score, reference, objective.goal, objective.margin))
    reasons.push(`${objective.name}: ${what(objective.name)} ${score} does not beat the reference ${reference} by the margin ${objective.margin} (goal ${objective.goal})`)
  for (const constraint of constraints) {
    const reason = constraintReason(constraint, bounds[constraint.name]!, what(constraint.name))
    if (reason !== null) reasons.push(reason)
  }
  return { passed: reasons.length === 0, estimates, bounds, reasons }
}

// The math below has no dependencies, so that the core runs on each platform.

const lanczos = [0.99999999999980993, 676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7]

/** The natural log of the gamma function for x > 0, by the Lanczos approximation (g = 7). */
function logGamma(x: number): number {
  if (x < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * x)) - logGamma(1 - x)
  const z = x - 1
  let sum = lanczos[0]!
  for (let i = 1; i < lanczos.length; i++) sum += lanczos[i]! / (z + i)
  const t = z + 7.5
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(sum)
}

/** The continued fraction of the incomplete beta function, by the modified Lentz method (betacf of Numerical Recipes). */
function betaFraction(a: number, b: number, x: number): number {
  const tiny = 1e-300
  const qab = a + b
  const qap = a + 1
  const qam = a - 1
  let c = 1
  let d = 1 - (qab * x) / qap
  if (Math.abs(d) < tiny) d = tiny
  d = 1 / d
  let h = d
  // The count of terms grows as the square root of the larger of a and b, so a rate with many trials needs more.
  for (let m = 1; m <= 100_000; m++) {
    const m2 = 2 * m
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2))
    d = 1 + aa * d
    if (Math.abs(d) < tiny) d = tiny
    c = 1 + aa / c
    if (Math.abs(c) < tiny) c = tiny
    d = 1 / d
    h *= d * c
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2))
    d = 1 + aa * d
    if (Math.abs(d) < tiny) d = tiny
    c = 1 + aa / c
    if (Math.abs(c) < tiny) c = tiny
    d = 1 / d
    const delta = d * c
    h *= delta
    if (Math.abs(delta - 1) < 1e-15) return h
  }
  throw new Error(`the incomplete beta function did not converge for a = ${a}, b = ${b}, x = ${x}`)
}

/** The regularized incomplete beta function I_x(a, b). */
function incompleteBeta(x: number, a: number, b: number): number {
  if (x <= 0) return 0
  if (x >= 1) return 1
  const front = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log1p(-x))
  // The fraction converges fast only below this point. Above it, the symmetry I_x(a, b) = 1 - I_{1-x}(b, a) applies.
  return x < (a + 1) / (a + b + 2) ? (front * betaFraction(a, b, x)) / a : 1 - (front * betaFraction(b, a, 1 - x)) / b
}

/** The x where I_x(a, b) = p, the quantile of the Beta(a, b) distribution. Bisection gives the nearest double. */
export function betaQuantile(p: number, a: number, b: number): number {
  if (!(p >= 0 && p <= 1)) throw new Error(`a probability must be from 0 to 1, not ${p}`)
  if (!(a > 0 && b > 0)) throw new Error(`the parameters of a Beta distribution must be positive, not ${a} and ${b}`)
  if (p === 0 || p === 1) return p
  let low = 0
  let high = 1
  for (let i = 0; i < 2_000; i++) {
    const middle = (low + high) / 2
    if (middle <= low || middle >= high) break
    if (incompleteBeta(middle, a, b) < p) low = middle
    else high = middle
  }
  return (low + high) / 2
}

/** The quantile of the Student t distribution with `df` degrees of freedom at `p`. */
export function tQuantile(p: number, df: number): number {
  checkOpenUnit('p', p)
  if (!(df > 0)) throw new Error(`the degrees of freedom must be positive, not ${df}`)
  if (p === 0.5) return 0
  if (p < 0.5) return -tQuantile(1 - p, df)
  // P(|T| > t) = I_x(df / 2, 1 / 2) with x = df / (df + t^2).
  const x = betaQuantile(2 * (1 - p), df / 2, 0.5)
  return Math.sqrt((df * (1 - x)) / x)
}
