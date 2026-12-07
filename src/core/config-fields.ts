import { StopError } from './stop.ts'

// The field parsers of the research and campaign configs of .agent-factory.json. Each error names the source and the bad key.

export type Fail = (key: string, problem: string) => never

export const failAt = (source: string): Fail => (key, problem) => {
  throw new StopError(`${source}: ${key} ${problem}`)
}

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))

/** The object at `key`. A key that is not in `keys` fails, so that a typo does not silently keep a default. */
export function object(value: unknown, key: string, keys: string[], fail: Fail, child = (name: string) => `${key}.${name}`): Record<string, unknown> {
  if (!isObject(value)) return fail(key, 'must be an object')
  for (const name of Object.keys(value)) if (!keys.includes(name)) fail(child(name), `is not a known key (known: ${keys.join(', ')})`)
  return value
}

export const nonEmptyString = (value: unknown, key: string, fail: Fail): string =>
  typeof value === 'string' && value.trim() !== '' ? value : fail(key, 'must be a non-empty string')

export function stringList(value: unknown, key: string, fail: Fail): string[] {
  if (!Array.isArray(value) || value.length === 0) return fail(key, 'must be a non-empty list of strings')
  return value.map((item, index) => nonEmptyString(item, `${key}[${index}]`, fail))
}

const dnsLabel = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/

function hostName(value: unknown, key: string, fail: Fail): string {
  const host = nonEmptyString(value, key, fail).toLowerCase()
  if (host.length > 253 || !host.split('.').every((label) => dnsLabel.test(label)))
    fail(key, `must be a host name only, without a scheme, path, port, user or query: ${JSON.stringify(value)}`)
  return host
}

/** Lowercase host names without repeats. */
export function egressList(value: unknown, key: string, fail: Fail): string[] {
  if (!Array.isArray(value) || value.length === 0) return fail(key, 'must be a non-empty list of host names')
  const hosts: string[] = []
  value.forEach((item, index) => {
    const host = hostName(item, `${key}[${index}]`, fail)
    if (hosts.includes(host)) fail(`${key}[${index}]`, `repeats the host ${host}`)
    hosts.push(host)
  })
  return hosts
}

/** A placeholder is {name} that does not follow a $, so that a shell ${VAR} stays permitted. */
export const placeholder = /(?<!\$)\{([A-Za-z_][A-Za-z0-9_]*)\}/g

/** The placeholders that a command uses, without the braces. */
export const placeholders = (text: string): string[] => [...text.matchAll(placeholder)].map(([found]) => found.slice(1, -1))

/** `required` is a placeholder that the command must use, because without it each call runs the same command. */
export function command(value: unknown, key: string, permitted: string[], fail: Fail, required?: string): string {
  const text = nonEmptyString(value, key, fail)
  const used = placeholders(text)
  for (const name of used) {
    if (permitted.length === 0) fail(key, `uses the placeholder {${name}}, but it permits no placeholder`)
    if (!permitted.includes(name)) fail(key, `uses the placeholder {${name}}, but only ${permitted.map((item) => `{${item}}`).join(' and ')} are permitted`)
  }
  if (required !== undefined && !used.includes(required)) fail(key, `must use the placeholder {${required}}`)
  return text
}

/** Normalizes . and .. segments and extra slashes. The path must stay in the repository. */
export function relativePath(value: unknown, key: string, fail: Fail): string {
  const path = nonEmptyString(value, key, fail)
  if (path.startsWith('/')) fail(key, `must be relative to the repository root: ${path}`)
  if (path.includes('\\')) fail(key, `must use / and not a backslash: ${path}`)
  const segments: string[] = []
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment !== '..') segments.push(segment)
    else if (segments.pop() === undefined) fail(key, `goes above the repository root: ${path}`)
  }
  if (segments.length === 0) fail(key, `names the repository root, not a path in it: ${path}`)
  return segments.join('/')
}
