import { errorMessage } from './errors.ts'
import { keyNames, MissingCredentialError, type Credential, type Provider } from './providers.ts'
import type { ModelChoice } from './roles.ts'

/** One failed prerequisite of a run and its fix, for the comment and the state note (D17). */
export type FailedCheck = { check: string; problem: string; fix: string }

export type ProbeOptions = { fetch?: typeof fetch; timeoutMs?: number }

/**
 * The output limit of each provider probe (D17). The Responses API refuses a limit below 16,
 * so 16 is its smallest accepted request.
 */
export const probeOutputTokens: Record<Provider, number> = { claude: 1, codex: 16, antigravity: 1 }

/** The URL and the body of the probe of each provider. */
const probes: Record<Provider, (endpoint: string, model: string) => { url: string; body: unknown }> = {
  claude: (endpoint, model) => ({ url: endpoint, body: { model, max_tokens: probeOutputTokens.claude, messages: [{ role: 'user', content: 'ping' }] } }),
  codex: (endpoint, model) => ({ url: `${endpoint}/responses`, body: { model, input: 'ping', max_output_tokens: probeOutputTokens.codex } }),
  antigravity: (endpoint, model) => ({
    url: `${endpoint}/v1beta/models/${model}:generateContent`,
    body: { contents: [{ role: 'user', parts: [{ text: 'ping' }] }], generationConfig: { maxOutputTokens: probeOutputTokens.antigravity } },
  }),
}

const openaiQuotaCodes = new Set(['insufficient_quota', 'billing_hard_limit_reached', 'billing_not_active'])

/**
 * Reads the structured error of the reply, not its free text: the message of a plain OpenAI rate
 * limit can contain "billing" or "quota", and that 429 is transient.
 */
function noCredit(provider: Provider, status: number, text: string): boolean {
  let error: { code?: unknown; type?: unknown; message?: unknown } | undefined
  try {
    error = (JSON.parse(text) as { error?: typeof error }).error
  } catch {
    return false
  }
  if (typeof error !== 'object' || error === null) return false
  if (provider === 'claude') return status === 400 && typeof error.message === 'string' && /credit balance/i.test(error.message)
  // A Gemini project without quota for the model, for example a free tier project, gets a 429 with a limit of 0.
  if (provider === 'antigravity') return status === 429 && typeof error.message === 'string' && /\blimit: 0\b/.test(error.message)
  return (status === 400 || status === 429) && [error.code, error.type].some((value) => typeof value === 'string' && openaiQuotaCodes.has(value))
}

export function failedChecksText(failed: FailedCheck[]): string {
  return failed.map(({ check, problem, fix }) => `- **${check}**: ${problem}. Fix: ${fix}`).join('\n')
}

/**
 * Sends one small model request (D17). A refusal is a failed check. A network error, a timeout,
 * a 408, a 429 without a quota cause and a 5xx are transient.
 */
export async function probeProvider(
  provider: Provider,
  credential: Credential,
  model: string,
  options: ProbeOptions = {},
): Promise<{ failed: FailedCheck | null; transient: string | null }> {
  const send = options.fetch ?? fetch
  const { url, body } = probes[provider](credential.endpoint, model)
  const headers: [string, string][] = [...credential.headers(), ['content-type', 'application/json']]
  if (provider === 'claude') headers.push(['anthropic-version', '2023-06-01'])
  let status: number
  let text: string
  try {
    const response = await send(url, {
      body: JSON.stringify(body),
      headers,
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
    })
    status = response.status
    if (status >= 200 && status < 300) {
      await response.body?.cancel()
      return { failed: null, transient: null }
    }
    text = await response.text()
  } catch (error) {
    return { failed: null, transient: `the ${provider} probe of ${model} failed: ${errorMessage(error)}` }
  }
  const excerpt = text.replace(/\s+/g, ' ').trim().slice(0, 200)
  const failed = (problem: string) => ({
    failed: { check: `Provider key (${provider})`, problem, fix: `check ${keyNames[provider]} and the credit or quota of its account` },
    transient: null,
  })
  if (status === 401 || status === 403) return failed(`${provider} refused the key (HTTP ${status})`)
  if (noCredit(provider, status, text))
    return failed(`the ${provider} account has no credit or quota (HTTP ${status}: ${excerpt})`)
  if (status === 408 || status === 429 || status >= 500)
    return { failed: null, transient: `the ${provider} probe of ${model} got HTTP ${status}: ${excerpt}` }
  return failed(`the ${provider} probe of ${model} got HTTP ${status} (${excerpt})`)
}

/**
 * Probes each provider of `models` at the same time, with its first model (D17). A missing key gets no request.
 * `missingKeyFix` gives the fix for a missing key, because only the caller knows where the key comes from.
 */
export async function checkProviders(
  models: ModelChoice[],
  credential: (provider: Provider) => Credential,
  options: ProbeOptions & { missingKeyFix?: (key: string, provider: Provider) => string } = {},
): Promise<{ failed: FailedCheck[]; transient: string[] }> {
  const first = new Map<Provider, string>()
  for (const choice of models) if (!first.has(choice.provider)) first.set(choice.provider, choice.model)
  const results = await Promise.all(
    [...first].map(async ([provider, model]) => {
      let signer: Credential
      try {
        signer = credential(provider)
      } catch (error) {
        if (!(error instanceof MissingCredentialError)) throw error
        const key = keyNames[provider]
        const fix = options.missingKeyFix?.(key, provider) ?? `set ${key}`
        return { failed: { check: `Provider key (${provider})`, problem: error.message, fix }, transient: null }
      }
      return probeProvider(provider, signer, model, options)
    }),
  )
  return {
    failed: results.flatMap(({ failed }) => (failed ? [failed] : [])),
    transient: results.flatMap(({ transient }) => (transient ? [transient] : [])),
  }
}
