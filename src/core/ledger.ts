/** Run state. Each platform stores it durably, and each write is complete before the next step starts. */
export type Ledger = {
  get<T>(key: string): T | undefined
  put(key: string, value: unknown): void
  /** In insertion order. Forward this when the store supplies it. */
  keys?(): Iterable<string>
  /**
   * A point between steps and agent turns where the journal holds all finished work. The host can stop the run here (it
   * throws) and continue it in a new call. `nextMs` is the most wall time that the next work takes (D12).
   */
  safePoint?(nextMs?: number): void
  /** The wall time that the current host call has left, or undefined on a platform whose calls have no time limit (D12). */
  timeLeft?(): number
}

/**
 * Posts one time, also across a reset between the post and the record of its result. The mark before the post tells
 * the next call that the post can exist without its record. Then `find` looks for it, and only a post that `find`
 * does not find goes out again. The caller records the result.
 */
export async function postOnce<T>(ledger: Ledger, key: string, post: () => Promise<T>, find: () => Promise<T | null | undefined>): Promise<T> {
  const mark = `posting:${key}`
  if (ledger.get(mark) === true) {
    const found = await find()
    if (found) return found
  }
  ledger.put(mark, true)
  return post()
}

/** Runs `run` once per ledger. A resumed run returns the recorded result instead of running the step again. */
export async function step<T>(ledger: Ledger, name: string, run: () => Promise<T>): Promise<T> {
  const key = `step:${name}`
  const done = ledger.get<{ result: T }>(key)
  if (done) return done.result
  ledger.safePoint?.()
  const result = await run()
  ledger.put(key, { result })
  return result
}

/** The stage of a step key: the step name before its first '.' or ':'. */
const stageOf = (key: string) => key.slice('step:'.length).split(/[.:]/)[0] ?? ''

/**
 * The ledger with a call of `onStage` after each put of a step key. The status comment of a run on Cloudflare (D21)
 * and the terminal of a host on Node show the stage.
 */
export function stageLedger(ledger: Ledger, onStage: (stage: string) => void): Ledger {
  return {
    ...(ledger.safePoint ? { safePoint: ledger.safePoint.bind(ledger) } : {}),
    ...(ledger.timeLeft ? { timeLeft: ledger.timeLeft.bind(ledger) } : {}),
    ...(ledger.keys ? { keys: ledger.keys.bind(ledger) } : {}),
    get: <T>(key: string) => ledger.get<T>(key),
    put(key, value) {
      ledger.put(key, value)
      if (key.startsWith('step:')) onStage(stageOf(key))
    },
  }
}
