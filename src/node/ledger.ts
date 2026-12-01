import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, truncateSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Ledger } from '../core/ledger.ts'

/** The serialized size from which the file gets at most one write in each interval. */
const largeSize = 1_000_000
const intervalMs = 1_000

/** The pending writes of the file of each large state. The exit of the process does them. */
const pending = new Set<() => void>()
let hooked = false

function hookExit(): void {
  if (hooked) return
  hooked = true
  process.on('exit', () => {
    for (const write of pending) write()
  })
}

/**
 * The ledger as a JSON file and a log beside it, <name>.log.jsonl. Each put goes to the log first: the log is the truth.
 * A small state goes to the file at each put. A state of 1 MB or more goes to the file at most one time in each second,
 * and at the exit of the process. Each write replaces the file atomically. At open, the ledger reads the file, then
 * applies each line of the log.
 */
export function fileLedger(path: string): Ledger {
  const log = `${path.replace(/\.json$/, '')}.log.jsonl`
  let state: Record<string, unknown> = {}
  try {
    state = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  // The serialized size of each entry, so that a put does not serialize the whole state.
  const sizes = new Map<string, number>()
  let size = 0
  const record = (key: string, line: string): void => {
    size += line.length - (sizes.get(key) ?? 0)
    sizes.set(key, line.length)
  }
  for (const [key, value] of Object.entries(state)) record(key, JSON.stringify({ key, value }))
  if (existsSync(log)) {
    const text = readFileSync(log, 'utf8')
    const end = text.lastIndexOf('\n') + 1
    // A crash in an append can leave a partial last line. Remove it, so that the next append starts a new line.
    if (end < text.length) truncateSync(log, Buffer.byteLength(text.slice(0, end)))
    for (const line of text.slice(0, end).split('\n')) {
      if (!line) continue
      const { key, value } = JSON.parse(line) as { key: string, value: unknown }
      state[key] = value
      record(key, line)
    }
  }
  let written = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const write = (): void => {
    clearTimeout(timer)
    timer = undefined
    pending.delete(write)
    writeFileSync(`${path}.tmp`, JSON.stringify(state, null, 2))
    renameSync(`${path}.tmp`, path)
    written = Date.now()
  }
  return {
    get: <T>(key: string) => state[key] as T | undefined,
    put(key, value) {
      const line = JSON.stringify({ key, value })
      mkdirSync(dirname(path), { recursive: true })
      appendFileSync(log, `${line}\n`)
      state[key] = value
      record(key, line)
      const wait = written + intervalMs - Date.now()
      if (size < largeSize || (wait <= 0 && !timer)) return write()
      if (timer) return
      hookExit()
      pending.add(write)
      timer = setTimeout(write, Math.max(wait, 0))
      timer.unref()
    },
  }
}
