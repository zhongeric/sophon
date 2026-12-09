import { errorMessage } from '../core/errors.ts'

// The vast.ai REST API that leases use (section 4 of docs/specs/machines.md): search offers, create, label and destroy
// an instance, and attach the SSH key of the run. The calls are those of the vastai CLI 1.14.

export const vastHost = 'https://console.vast.ai'

/**
 * One rentable offer. `dph_total` is its USD for each hour. `resource_type` is `gpu` for compute and `disk` for storage,
 * which also has `num_gpus` 0. `cpu_cores_effective` is the cores that a rent gets, and `cpu_ram` its memory in MB.
 */
export type VastOffer = {
  id: number
  dph_total: number
  gpu_name?: string
  num_gpus?: number
  reliability?: number
  resource_type?: string
  cpu_cores_effective?: number
  cpu_ram?: number
}

/**
 * One instance of the account. `ports` maps a port of the container, for example `22/tcp`, to its ports on the host.
 * `ssh_host` and `ssh_port` are the address through the vast.ai proxy.
 */
export type VastInstance = {
  id: number
  actual_status?: string | null
  label?: string | null
  status_msg?: string | null
  dph_total?: number | null
  public_ipaddr?: string | null
  ssh_host?: string | null
  ssh_port?: number | null
  ports?: Record<string, { HostPort?: string }[]> | null
}

/** The body of an instance create: see build_create_instance_payload of the vastai CLI. */
export type VastCreate = { image: string; disk: number; label: string; onstart: string; runtype: string; env: Record<string, string> }

export type VastApi = {
  /** The offers that match `query`, a query of the /bundles/ endpoint, in its order. */
  offers(query: Record<string, unknown>): Promise<VastOffer[]>
  /** Rents an offer and gives the ID of the new instance. A refusal of vast.ai throws VastRefused. */
  create(offer: number, body: VastCreate): Promise<number>
  /** One instance, or null when the account has no instance with the ID. */
  show(id: number): Promise<VastInstance | null>
  /** All instances of the account. */
  list(): Promise<VastInstance[]>
  label(id: number, label: string): Promise<void>
  /** Destroys an instance. An instance that is gone is not an error. */
  destroy(id: number): Promise<void>
  /** Lets an SSH public key into an instance. */
  attachSsh(id: number, publicKey: string): Promise<void>
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

/** The statuses that vast.ai gives for a call that it did not do, so that the call can go again, as the vastai SDK does. */
const busy = new Set([429, 502, 503, 504])
const retries = 3
const requestTimeoutMs = 60_000

/**
 * Which failures a call tries again after: `all` for a call that does the same when it runs two times, `refused` for
 * a create. vast.ai can do a create before a lost answer or a gateway error, so only a 429 refusal goes again.
 */
type Retry = 'all' | 'refused'

/** An answer of vast.ai with an HTTP error status. */
class VastHttpError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

/**
 * vast.ai answered that it does not rent the offer, so no instance exists. A lost answer, a timeout or a gateway error
 * of a create is not a refusal, because vast.ai can rent before it.
 */
export class VastRefused extends Error {}

/** The vast.ai API with the API key `key`. Each error gives the method, the path and the HTTP status, never the key. */
export function vastApi(key: string, options: { fetch?: typeof fetch; host?: string; wait?: (ms: number) => Promise<void> } = {}): VastApi {
  const send = options.fetch ?? fetch
  const host = options.host ?? vastHost
  const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const call = async (method: string, path: string, body?: unknown, retry: Retry = 'all'): Promise<{ status: number; json: unknown }> => {
    const where = `vast.ai ${method} ${path.split('?')[0]}`
    let response: Response
    for (let attempt = 0; ; attempt++) {
      try {
        response = await send(`${host}${path}`, {
          method,
          headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
          signal: AbortSignal.timeout(requestTimeoutMs),
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
      } catch (error) {
        if (retry === 'all' && attempt < retries) {
          await wait(2_000 * 2 ** attempt)
          continue
        }
        throw new Error(`${where} failed: ${errorMessage(error)}`)
      }
      const again = retry === 'all' ? busy.has(response.status) : response.status === 429
      if (!again || attempt >= retries) break
      await response.text()
      await wait(2_000 * 2 ** attempt)
    }
    const text = await response.text()
    let json: unknown = null
    try {
      json = text ? JSON.parse(text) : null
    } catch {
      json = null
    }
    if (!response.ok && response.status !== 404) throw new VastHttpError(`${where} answered HTTP ${response.status}: ${text.slice(0, 300)}`, response.status)
    return { status: response.status, json }
  }
  const instance = (value: unknown): VastInstance | null => (isRecord(value) && typeof value.id === 'number' ? (value as VastInstance) : null)
  return {
    async offers(query) {
      const { status, json } = await call('POST', '/api/v0/bundles/', query)
      if (status === 404 || !isRecord(json) || !Array.isArray(json.offers)) throw new Error(`vast.ai POST /api/v0/bundles/ answered without offers: ${JSON.stringify(json).slice(0, 300)}`)
      return json.offers.filter((offer): offer is VastOffer => isRecord(offer) && typeof offer.id === 'number' && typeof offer.dph_total === 'number')
    },
    async create(offer, body) {
      let json: unknown
      try {
        ;({ json } = await call('PUT', `/api/v0/asks/${offer}/`, { client_id: 'me', cancel_unavail: true, ...body }, 'refused'))
      } catch (error) {
        // A 4xx answer is a refusal: vast.ai checked the request and rented nothing. A 5xx or a lost answer is not.
        if (error instanceof VastHttpError && error.status >= 400 && error.status < 500) throw new VastRefused(error.message)
        throw error
      }
      if (isRecord(json) && json.success === true && typeof json.new_contract === 'number') return json.new_contract
      if (isRecord(json) && json.success === false) throw new VastRefused(`vast.ai did not rent the offer ${offer}: ${JSON.stringify(json).slice(0, 300)}`)
      throw new Error(`vast.ai answered the rent of the offer ${offer} without an instance: ${JSON.stringify(json).slice(0, 300)}`)
    },
    async show(id) {
      const { status, json } = await call('GET', `/api/v0/instances/${id}/?owner=me`)
      return status === 404 || !isRecord(json) ? null : instance(json.instances)
    },
    async list() {
      const all: VastInstance[] = []
      let after: string | undefined
      for (let page = 0; page < 100; page++) {
        const query = new URLSearchParams({ select_filters: '{}', order_by: JSON.stringify([{ col: 'id', dir: 'asc' }]), limit: '25', ...(after ? { after_token: after } : {}) })
        // The list is on API v1, as in the vastai CLI: v0 has no pages.
        const { json } = await call('GET', `/api/v1/instances/?${query}`)
        if (!isRecord(json) || !Array.isArray(json.instances)) throw new Error(`vast.ai GET /api/v1/instances/ answered without instances: ${JSON.stringify(json).slice(0, 300)}`)
        for (const item of json.instances) {
          const found = instance(item)
          if (found) all.push(found)
        }
        if (typeof json.next_token !== 'string' || json.next_token === '') return all
        after = json.next_token
      }
      return all
    },
    async label(id, label) {
      await call('PUT', `/api/v0/instances/${id}/`, { label })
    },
    async destroy(id) {
      await call('DELETE', `/api/v0/instances/${id}/`, {})
    },
    async attachSsh(id, publicKey) {
      await call('POST', `/api/v0/instances/${id}/ssh/`, { ssh_key: publicKey })
    },
  }
}
