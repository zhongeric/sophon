import { createHash } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import { nextRequest, parseProviderLimits } from '../core/provider-limits.ts'
import type { Credential, Provider } from '../core/providers.ts'
import { StopError } from '../core/stop.ts'

type Options = { directory: string; account: string; provider: Provider; rpm: number }
type Clock = { now(): number; sleep(ms: number, signal?: AbortSignal): Promise<void> }
const system: Clock = { now: () => Date.now(), sleep: (ms, signal) => sleep(ms, undefined, { signal }) }

/**
 * Each transaction reserves at most one model request. No lock spans a sleep, HTTP call or socket write.
 * A provider account can span processes, models, repositories and runs. The database contains no credentials.
 */
export function requestWindow(options: Options, clock: Clock = system) {
  const { directory, provider, rpm } = options
  const key = createHash('sha256').update(provider + '\0' + options.account).digest('hex')
  const reserve = () => {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const db = new DatabaseSync(join(directory, 'provider-limits.sqlite'))
    try {
      db.exec('PRAGMA busy_timeout = 5000')
      db.exec('BEGIN IMMEDIATE')
      db.exec('CREATE TABLE IF NOT EXISTS windows (account TEXT PRIMARY KEY, times TEXT NOT NULL, rpm INTEGER NOT NULL, expires INTEGER NOT NULL)')
      const row = db.prepare('SELECT times, rpm, expires FROM windows WHERE account = ?').get(key)
      const now = clock.now()
      // In a rolling restart, keep the stricter cap until the last process with that cap has been quiet for a minute.
      const stricter = row && Number(row.expires) > now && Number(row.rpm) < rpm
      const effective = stricter ? Number(row.rpm) : rpm
      const expires = stricter ? Number(row.expires) : now + 60_000
      const current: unknown = row ? JSON.parse(String(row.times)) : []
      if (!Array.isArray(current)) throw new StopError('Invalid stored provider request window.')
      const { times, waitMs } = nextRequest(current, now, effective)
      db.prepare('INSERT OR REPLACE INTO windows VALUES (?, ?, ?, ?)').run(key, JSON.stringify(times), effective, expires)
      db.exec('COMMIT')
      return waitMs
    } finally {
      db.close()
    }
  }
  return {
    reserve,
    async admit(signal?: AbortSignal) {
      for (;;) {
        signal?.throwIfAborted()
        const waitMs = reserve()
        if (!waitMs) return
        await clock.sleep(waitMs, signal)
      }
    },
  }
}

/** NanoCode asks for socket admission on each send, also on a reused Codex connection. */
export function limitedCredential(provider: Provider, auth: Credential, env: NodeJS.ProcessEnv, clock?: Clock): Credential & { admit?(signal: AbortSignal): Promise<void> } {
  const rpm = parseProviderLimits(env.SOPHON_PROVIDER_RPM)[provider]
  if (rpm === undefined) return auth
  const directory = env.SOPHON_LIMITS_DIR ?? join(homedir(), '.sophon')
  const account = env.SOPHON_PROVIDER_ACCOUNT ?? 'default'
  if (!account.trim() || !directory.trim()) throw new StopError('Set nonempty SOPHON_PROVIDER_ACCOUNT and SOPHON_LIMITS_DIR or omit them.')
  const window = requestWindow({ directory, account, provider, rpm }, clock)
  const socket = auth.socket
  return {
    ...auth,
    admit: window.admit,
    ...(socket ? { socket: {
      ...socket,
      async admit(...args) {
        await socket.admit(...args)
        await window.admit()
      },
    } } : {}),
  }
}
