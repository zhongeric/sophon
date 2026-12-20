import type { Contracts } from 'nanocode-ts'
import { StopError } from './stop.ts'

/** The providers that the host signs. `antigravity` runs the Gemini models. */
export type Provider = Contracts.ModelProvider

/** How the host signs one provider's model requests. The SDK never sees the secret. */
export type Credential = {
  endpoint: string
  subscription: boolean
  headers(): [string, string][]
  /** Reserve one HTTP request on this provider account (SG5). */
  admit?(signal: AbortSignal): Promise<void>
  /** Opens the model WebSockets of a session with this credential. Codex sessions on a ChatGPT plan use only these. */
  socket?: NonNullable<Contracts.RuntimeOptions['socket']>
}

export type Credentials = Partial<Record<Provider, Credential>>

export class MissingCredentialError extends StopError {
  override name = 'MissingCredentialError'
}

/** The Gemini endpoint is an origin: nanocode-ts adds the path of the Gemini API. */
export const defaultEndpoints: Record<Provider, string> = {
  claude: 'https://api.anthropic.com/v1/messages',
  codex: 'https://api.openai.com/v1',
  antigravity: 'https://generativelanguage.googleapis.com',
}

/** The environment variable of the API key of each provider. */
export const keyNames: Record<Provider, string> = { claude: 'ANTHROPIC_API_KEY', codex: 'OPENAI_API_KEY', antigravity: 'GEMINI_API_KEY' }

const families: Record<Provider, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Gemini' }

/** A provider API key credential. `endpoint` replaces the provider's own, for a gateway. */
export function apiKeyCredential(provider: Provider, key: string | undefined, endpoint = defaultEndpoints[provider]): Credential {
  if (!key) throw new MissingCredentialError(`${families[provider]} models need ${keyNames[provider]}`)
  const header: [string, string] = provider === 'claude' ? ['x-api-key', key] : provider === 'antigravity' ? ['x-goog-api-key', key] : ['authorization', `Bearer ${key}`]
  return { endpoint, subscription: false, headers: () => [header] }
}

/**
 * Sends the SDK's model requests. Credentials go only to their own provider's origin,
 * so a misdirected endpoint never receives a key.
 */
export function dispatcher(credentials: Credentials, fallback: Provider): Contracts.RuntimeOptions['dispatch'] {
  return async (request, signal) => {
    const provider = request.provider ?? fallback
    const credential = credentials[provider]
    if (!credential) throw new MissingCredentialError(`no credential for ${provider}`)
    if (new URL(request.endpoint).origin !== new URL(credential.endpoint).origin)
      throw new Error(`refusing to sign a ${provider} request to ${request.endpoint}`)
    // Read streams before reserving capacity. This also avoids a Node-only duplex option.
    const body = request.body instanceof Uint8Array ? (request.body as Uint8Array<ArrayBuffer>) : await new Response(request.body).arrayBuffer()
    if (credential.admit) await credential.admit(signal)
    return fetch(request.endpoint, {
      body,
      headers: mergeHeaders(request.headers, credential.headers()),
      method: request.method,
      // The SDK fails a 3xx answer itself. Workers do not implement redirect: 'error'.
      redirect: 'manual',
      signal,
    })
  }
}

/** The headers of a request with the headers of a credential. A credential header replaces the same header of the request. */
export function mergeHeaders(base: [string, string][], added: [string, string][]): [string, string][] {
  const merged = base.map(([name, value]): [string, string] => [name, value])
  for (const [name, value] of added) {
    const existing = merged.find(([key]) => key.toLowerCase() === name)
    if (existing && name === 'anthropic-beta') existing[1] = `${existing[1]},${value}`
    else if (existing) existing[1] = value
    else merged.push([name, value])
  }
  return merged
}
