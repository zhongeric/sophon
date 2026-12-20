import type { Provider } from './providers.ts'
import { StopError } from './stop.ts'

export type ProviderLimits = Partial<Record<Provider, number>>

/** No limit applies unless the host has set a positive request count for this provider. */
export function parseProviderLimits(raw?: string): ProviderLimits {
  if (raw === undefined) return {}
  const invalid = new StopError('SOPHON_PROVIDER_RPM must be a JSON object with positive integer limits for claude, codex or antigravity.')
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw invalid
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw invalid
  const limits: ProviderLimits = {}
  for (const [provider, count] of Object.entries(parsed)) {
    if (provider !== 'claude' && provider !== 'codex' && provider !== 'antigravity') throw invalid
    if (!Number.isSafeInteger(count) || count < 1) throw invalid
    limits[provider] = count
  }
  return limits
}

/** A rolling minute. Reserve only an immediate send. A waiter must compete for capacity again after it wakes. */
export function nextRequest(times: readonly number[], now: number, limit: number): { times: number[]; waitMs: number } {
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(limit) || limit < 1 || !times.every(Number.isSafeInteger))
    throw new StopError('Invalid provider request window.')
  const current = times.filter(time => time > now - 60_000).sort((a, b) => a - b)
  if (current.length >= limit) {
    const free = current[current.length - limit]! + 60_000
    return { times: current, waitMs: Math.min(60_000, free - now) }
  }
  current.push(now)
  return { times: current, waitMs: 0 }
}
