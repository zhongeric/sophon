import { step, type Ledger } from '../../ledger.ts'
import { overlap, type PlanTask } from '../../plan.ts'
import { keepFailure } from '../../planned-stop.ts'
import { pool } from '../../pool.ts'

/** S4. Keep program results in input order. A saved step skips even the construction of its job. */
export function scheduleProgram<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T, index: number) => Promise<R>,
  journal?: { ledger: Ledger; keys: readonly string[] },
): Promise<R[]> {
  if (!journal) return pool(items, limit, run)
  const { ledger, keys } = journal
  if (keys.length !== items.length) throw new Error('each program item needs a step key')
  return pool(items, limit, (item, i) => step(ledger, keys[i]!, () => run(item, i)))
}

type Built<T> = { task: PlanTask; log: T }

type PlanHost<T> = {
  merged: Set<string>
  built: Built<T>[]
  prepare(task: PlanTask): Promise<string>
  build(task: PlanTask, from: string): Promise<T>
  merge(task: PlanTask): Promise<void>
}

/**
 * A depth-one plan (S4). Merge a completed task as soon as possible. Only a merge releases its dependents.
 * After a failure or a block, drain the builders before the host can prune their branches.
 */
export async function schedulePlan<T extends { blocked: string }>(tasks: readonly PlanTask[], limit: number, host: PlanHost<T>) {
  if (!Number.isInteger(limit) || limit < 1) throw new Error('the builder limit must be a positive integer')
  type Ended = Built<T> | { task: PlanTask; error: unknown }
  const running = new Map<PlanTask, Promise<Ended>>()
  const conflicts = (task: PlanTask) => {
    for (const other of running.keys()) if (overlap(other.files, task.files)) return true
    return false
  }
  const waiting = new Set(tasks)
  const blocked: Built<T>[] = []
  let failure: { error: unknown } | undefined
  for (;;) {
    if (!failure && !blocked.length) {
      for (const task of waiting) {
        if (running.size >= limit) break
        if (!task.depends_on.every(id => host.merged.has(id))) continue
        if (conflicts(task)) continue
        waiting.delete(task)
        try {
          const from = await host.prepare(task)
          running.set(task, host.build(task, from).then(
            log => ({ task, log }), (error: unknown) => ({ task, error }),
          ))
        } catch (error) {
          failure = keepFailure(failure, error)
          break
        }
      }
    }
    if (!running.size) break
    const ended = await Promise.race(running.values())
    running.delete(ended.task)
    if ('error' in ended) {
      failure = keepFailure(failure, ended.error)
      continue
    }
    host.built.push(ended)
    if (ended.log.blocked.trim()) blocked.push(ended)
    if (failure || blocked.length) continue
    try {
      await host.merge(ended.task)
      host.merged.add(ended.task.id)
    } catch (error) {
      failure = keepFailure(failure, error)
    }
  }
  if (failure) throw failure.error
  const order = new Map(tasks.map((task, i) => [task, i]))
  host.built.sort((a, b) => order.get(a.task)! - order.get(b.task)!)
  if (waiting.size && !blocked.length) throw new Error(`tasks that never became ready: ${[...waiting].map(task => task.id).join(', ')}`)
  return blocked
}
