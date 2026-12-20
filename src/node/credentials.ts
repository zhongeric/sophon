import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { apiKeyCredential, defaultEndpoints, mergeHeaders, MissingCredentialError, type Credential, type Provider } from '../core/providers.ts'

import { limitedCredential } from './provider-limits.ts'

const claudeOauthBeta = 'oauth-2025-04-20'
const planRefreshMarginMs = 60_000
/** The endpoint of the Codex models of a ChatGPT plan. nanocode-ts uses it for a codex session with `subscription`. */
export const codexPlanEndpoint = 'https://chatgpt.com/backend-api/codex'

export type CredentialOptions = {
  claudePlan?: boolean
  codexPlan?: boolean
  env?: NodeJS.ProcessEnv
}

export function credential(provider: Provider, options: CredentialOptions = {}): Credential {
  return limitedCredential(provider, sign(provider, options), options.env ?? process.env)
}

function sign(provider: Provider, options: CredentialOptions): Credential {
  const env = options.env ?? process.env
  if (provider === 'antigravity') return apiKeyCredential('antigravity', env.GEMINI_API_KEY)
  if (provider === 'codex') {
    if (!options.codexPlan) {
      if (!env.OPENAI_API_KEY) throw new MissingCredentialError('Codex models need OPENAI_API_KEY, or --codex-plan with a Codex CLI login')
      return apiKeyCredential('codex', env.OPENAI_API_KEY)
    }
    const home = env.CODEX_HOME ?? join(homedir(), '.codex')
    codexToken(home)
    const headers = (): [string, string][] => {
      const { access, account } = codexToken(home)
      return [
        ['authorization', `Bearer ${access}`],
        ['chatgpt-account-id', account],
      ]
    }
    return { endpoint: codexPlanEndpoint, subscription: true, headers, socket: codexSockets(headers) }
  }
  if (!options.claudePlan) {
    if (!env.ANTHROPIC_API_KEY) throw new MissingCredentialError('Claude models need ANTHROPIC_API_KEY, or --claude-plan with an nc login')
    return apiKeyCredential('claude', env.ANTHROPIC_API_KEY)
  }
  const home = env.NANOCODE_HOME ?? join(homedir(), '.nanocode')
  planToken(home)
  return {
    endpoint: defaultEndpoints.claude,
    subscription: true,
    headers: () => [
      ['authorization', `Bearer ${planToken(home)}`],
      ['anthropic-beta', claudeOauthBeta],
    ],
  }
}

/**
 * Reads the access token of the Claude plan that `nc` signed in. The host never refreshes it:
 * a refresh rotates the token, and `nc` would lose its login.
 */
function planToken(home: string): string {
  type Stored = { claude?: { payload?: string } }
  type Envelope = { state?: { kind?: string; token?: { access?: string; expires_at?: number } } }
  let stored: Stored
  try {
    stored = JSON.parse(readFileSync(join(home, 'claude.json'), 'utf8')) as Stored
  } catch {
    throw new MissingCredentialError(`no Claude login in ${home}; run nc and /login claude`)
  }
  const envelope = JSON.parse(stored.claude?.payload ?? '{}') as Envelope
  const token = envelope.state?.kind === 'Ready' ? envelope.state.token : undefined
  if (!token?.access || !token.expires_at) throw new MissingCredentialError('the nc Claude login is not ready; run nc and /login claude')
  if (token.expires_at < Date.now() + planRefreshMarginMs)
    throw new MissingCredentialError('the nc Claude login expired; run nc once so that it refreshes the login')
  return token.access
}

/**
 * Reads the access token and the account of the ChatGPT plan that the Codex CLI signed in (auth.json in CODEX_HOME).
 * As for the Claude plan, the host never refreshes it: a refresh rotates the token, and the Codex CLI would lose its
 * login.
 */
function codexToken(home: string): { access: string; account: string } {
  type Stored = { tokens?: { access_token?: string; account_id?: string } }
  let stored: Stored
  try {
    stored = JSON.parse(readFileSync(join(home, 'auth.json'), 'utf8')) as Stored
  } catch {
    throw new MissingCredentialError(`no Codex login in ${home}; run codex login`)
  }
  const access = stored.tokens?.access_token
  const account = stored.tokens?.account_id
  if (!access || !account) throw new MissingCredentialError(`the Codex login in ${home} has no ChatGPT plan token; run codex login`)
  const expires = tokenExpiry(access)
  if (expires === undefined || expires < Date.now() + planRefreshMarginMs)
    throw new MissingCredentialError('the Codex login expired; run codex once so that it refreshes the login')
  return { access, account }
}

/** The expiry of a JWT in ms, or undefined when the token is not a JWT with an exp claim. */
function tokenExpiry(token: string): number | undefined {
  try {
    const claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { exp?: unknown }
    return typeof claims.exp === 'number' ? claims.exp * 1000 : undefined
  } catch {
    return undefined
  }
}

type Sockets = NonNullable<Credential['socket']>

/** The WebSocket of Node (undici) takes the headers of the handshake. The DOM type of the global does not show them. */
const HeaderWebSocket = WebSocket as unknown as new (url: string, init: { headers: [string, string][] }) => WebSocket

/**
 * The model WebSockets of the Codex models of a ChatGPT plan: nanocode-ts sends their turns only on the Responses
 * WebSocket of the plan. The WebSocket API gives no status for a refused handshake, only an error event, so its message
 * stands for the answer.
 */
export function codexSockets(headers: () => [string, string][], url = `${codexPlanEndpoint.replace(/^https:/, 'wss:')}/responses`): Sockets {
  return {
    open: (request, signal) =>
      new Promise((resolve, reject) => {
        if (signal.aborted) return reject(signal.reason)
        const socket = new HeaderWebSocket(url, { headers: mergeHeaders(request.headers, headers()) })
        let settled = false
        const settle = () => {
          settled = true
          signal.removeEventListener('abort', abort)
        }
        const refused = (detail: string) => {
          if (settled) return
          settle()
          resolve({ status: 502, headers: [], text: async () => `the WebSocket handshake with ${url} failed: ${detail}` })
        }
        const abort = () => {
          settle()
          socket.close()
          reject(signal.reason)
        }
        signal.addEventListener('abort', abort, { once: true })
        socket.addEventListener('open', () => {
          if (settled) return
          settle()
          resolve({ status: 101, headers: [], socket, text: async () => '' })
        })
        socket.addEventListener('error', (event) => refused((event as ErrorEvent).message || 'a network error'))
        socket.addEventListener('close', (event) => refused(`the socket closed with code ${event.code}`))
      }),
    admit: async () => {},
  }
}
