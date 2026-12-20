import type { DatabaseSync as SQLite, SQLInputValue } from 'node:sqlite'

type Digest = (s: string) => string
type Decision = { action: string; key?: string }
type Receipt = { source: string; output: string; validated: boolean; status: string }
type PollState = { scope: string; digest: string; etag: string | null }
const digestOK = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s)

/** Store verified outputs once. Publish the receipt and event under the same lease. */
export function journal(DatabaseSync: typeof SQLite, path: string, budget: number, sha: Digest, readOnly = false) {
  if (!Number.isSafeInteger(budget) || budget<1048576) throw Error('budget must be at least 1 MiB')
  const db = new DatabaseSync(path, {readOnly})
  db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL')
  const query = (s: string, ...a: SQLInputValue[]) => db.prepare(s).get(...a)
  const run = (s: string, ...a: SQLInputValue[]) => db.prepare(s).run(...a)
  const cap = Math.floor(budget / Number(query('PRAGMA page_size')?.page_size))
  if (Number(query('PRAGMA page_count')?.page_count) > cap) {
    db.close()
    throw Error('existing database exceeds budget')
  }
  if (!readOnly) db.exec('PRAGMA max_page_count='+cap)
  if (!readOnly) db.exec(`
    CREATE TABLE IF NOT EXISTS objects(id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS receipts(k TEXT PRIMARY KEY, id TEXT NOT NULL REFERENCES objects, owner TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY, target TEXT, owner TEXT, ts INTEGER, delta TEXT);
    CREATE INDEX IF NOT EXISTS by_target ON events(target, seq);
    CREATE TABLE IF NOT EXISTS leases(target TEXT PRIMARY KEY, token TEXT, expires INTEGER);
    CREATE TABLE IF NOT EXISTS polls(target TEXT PRIMARY KEY, row_json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS requests(k TEXT PRIMARY KEY, id TEXT REFERENCES objects, until_ms INTEGER);
  `)
  const atomic = <T>(fn: () => T): T => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const value = fn()
      db.exec('COMMIT')
      return value
    } catch (e) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw e
    }
  }
  const put = (s: string) => {
    const id = sha(s)
    run('INSERT OR IGNORE INTO objects VALUES (?,?)', id, s)
    if (get(id) !== s) throw Error('stored object conflict')
    return id
  }
  const get = (id: string): string => {
    const v = query('SELECT body FROM objects WHERE id=?', id)?.body
    if (typeof v !== 'string'||sha(v) !== id) throw Error('missing or corrupt object')
    return v
  }
  const history = (target: string, since = 0, limit = 100) => db.prepare(
    'SELECT * FROM events WHERE target=? AND seq>? ORDER BY seq LIMIT ?'
  ).all(target, since, Math.min(1000, Math.max(1, limit)))
  const claim = (target: string, token: string, ttl: number, now = Date.now()) => atomic(() => {
    if (!token || !target || !(Number.isSafeInteger(ttl)&&ttl>0)) throw Error('lease fields')
    const old = query('SELECT expires FROM leases WHERE target=?', target)
    if (old && Number(old.expires) > now) return false
    run('INSERT OR REPLACE INTO leases VALUES (?,?,?)', target, token, now+ttl)
    return true
  })
  const pollState = (target: string): PollState | null => {
    const row = query('SELECT row_json FROM polls WHERE target=?', target)
    return row ? JSON.parse(String(row.row_json)) as PollState : null
  }
  const unchanged = (target: string, owner: string, decision: Decision, live?: PollState) => {
    const last = query('SELECT delta,owner FROM events WHERE target=? ORDER BY seq DESC LIMIT 1', target)
    if (!last || last.owner !== owner || last.delta !== JSON.stringify({decision, id:null})) return false
    return !live || JSON.stringify(pollState(target)) === JSON.stringify(live)
  }
  const finish = (
    target: string, token: string, owner: string, decision: Decision, receipt: Receipt | null = null,
    now = Date.now(), live?: PollState, body?: string
  ) => atomic(() => {
    if (!owner || !query('SELECT 1 FROM leases WHERE target=? AND token=? AND expires>?', target, token, now))
      throw Error('stale writer')
    let id = null
    if (receipt !== null) {
      if (decision.action !== 'test' || !digestOK(decision.key) || receipt.validated !== true ||
         !digestOK(receipt.source) || !digestOK(receipt.output) || receipt.status !== 'complete')
        throw Error('invalid completion')
      if (body !== undefined && put(body) !== receipt.output) throw Error('value mismatch')
      id = put(JSON.stringify(receipt))
      run('INSERT OR IGNORE INTO receipts VALUES (?,?,?)', decision.key, id, owner)
      if (query('SELECT id FROM receipts WHERE k=?', decision.key)?.id !== id) throw Error('conflicting result')
    }
    if (live && JSON.stringify(pollState(target)) !== JSON.stringify(live))
      run('INSERT OR REPLACE INTO polls VALUES (?,?)', target, JSON.stringify(live))
    const delta = JSON.stringify({decision, id})
    const last = query('SELECT seq,delta,owner FROM events WHERE target=? ORDER BY seq DESC LIMIT 1', target)
    if (last?.delta !== delta || last.owner !== owner)
      run('INSERT INTO events(target,owner,ts,delta) VALUES (?,?,?,?)', target, owner, now, delta)
    run('DELETE FROM leases WHERE target=? AND token=?', target, token)
    return id
  })
  const receipt = (key: string): Receipt | null => {
    const r = query('SELECT id FROM receipts WHERE k=?', key)
    return r ? JSON.parse(get(String(r.id))) as Receipt : null
  }
  const lookup = (k: string) => {
    const r = query('SELECT * FROM requests WHERE k=?', k)
    return r ? { until: Number(r.until_ms), body: r.id === null ? null : get(String(r.id)) } : null
  }
  const cache = (key: string, body: string | null, until = 0) => atomic(() => {
    const old = lookup(key)
    if (old?.body != null && body !== old.body) throw Error('immutable cache conflict')
    run('INSERT OR REPLACE INTO requests VALUES (?,?,?)', key, body === null?null:put(body), until)
  })
  const release = (target: string, token: string) => run('DELETE FROM leases WHERE target=? AND token=?', target, token)
  return { get, history, pollState, unchanged, claim, finish, receipt, lookup, cache, release, close: () => db.close() }
}

type Range = { source: string; revision: string; first: number; last: number; total: number; digest: string; mirrors: string[] }
type Reply = { status: number; retryMs?: number; range?: string; body?: string }
type Transport = (mirror: string, first: number, last: number) => Promise<Reply>
type Cache = Pick<ReturnType<typeof journal>, 'lookup' | 'cache'>
type Delay = (ms: number) => Promise<void>
type Hash<T> = (s: string | T) => string
type Data = string | Uint8Array
type Unavailable = { status: 'unavailable'; retryAt: number }

// Binary ranges are stored as canonical base64, so their identity retains every byte.
// request() is an injected trusted transport with timeouts. Verify actual range metadata.
export function ranges<T extends Data>(store: Cache, sha: Hash<T>, decode: (s: string) => T, delay: Delay, clock = Date.now) {
  const pending = new Map<string, Promise<string | Unavailable>>()
  async function read(spec: Range, request: Transport) {
    const {source, revision, first, last, total, digest, mirrors} = spec
    if (!source || !revision || ![first, last, total].every(Number.isSafeInteger) ||
       first<0 || last<first || last>=total || !digestOK(digest) || !mirrors.length)
      throw Error('unversioned request')
    const key = sha(JSON.stringify(['range-v1', source, revision, first, last, total, digest]))
    const saved = store.lookup(key)
    function validate(body: string) {
      const bytes = decode(body)
      if (bytes.length !== last-first+1 || sha(bytes) !== digest) throw Error('integrity')
      return bytes
    }
    if (saved?.body != null) return validate(saved.body)
    if (saved && saved.until > clock()) return {status:'unavailable', retryAt:saved.until}
    if (!pending.has(key)) {
      const job = async (): Promise<string | Unavailable> => {
        let wait = 60000
        for (let i = 0;i<3;i++) {
          let r: Reply
          try { r = await request(mirrors[i % mirrors.length]!, first, last) }
          catch (e) {
            if (!(e instanceof Error && 'transient' in e && e.transient === true)) throw e
            r = { status: 503 }
          }
          if (r.status === 206) {
            if (typeof r.body !== 'string' || r.range !== 'bytes '+first+'-'+last+'/'+total) throw Error('range mismatch')
            validate(r.body)
            store.cache(key, r.body)
            return r.body
          }
          if (r.status === 429 || (r.retryMs ?? 0) > 0) {
            wait = Math.max(wait, Number.isSafeInteger(r.retryMs) ? r.retryMs! : 0)
            break
          }
          if (r.status !== 408 && !(r.status>=500 && r.status<600)) throw Error('archive HTTP '+r.status)
          if (i<2) await delay(250*2**i)
        }
        const until = clock()+wait
        store.cache(key, null, until)
        return {status:'unavailable', retryAt:until}
      }
      pending.set(key, job().finally(() => pending.delete(key)))
    }
    const value = await pending.get(key)!
    return typeof value === 'string'?validate(value):value
  }
  return read
}
// Keep immutable objects in an internal store. A standalone snapshot includes
// only the requested objects and verifies every byte before exposing any entries.
type Files = Record<string, string>

export function snapshot(entries: Files, sha: Digest, prior: Files = {}, budget = Infinity) {
  const index: [string, string][] = []
  const objects: Files = Object.create(null)
  let used = 0
  for (const [name, s] of Object.entries(entries)) {
    if (typeof s !== 'string'||!/^[-a-zA-Z0-9_.]+(\/[-a-zA-Z0-9_.]+)*$/.test(name) ||
       name.split('/').some(p => p === '.' || p === '..')) throw Error('invalid archive entry')
    const id = sha(s)
    if (!Object.hasOwn(objects, id) && !Object.hasOwn(prior, id)) {
      used += Buffer.byteLength(s)
      if (used>budget) throw Error('storage budget')
      objects[id] = s
    } else if (Object.hasOwn(prior, id) && sha(prior[id]!) !== id) throw Error('corrupt prior')
    index.push([name, id])
  }
  const manifest = JSON.stringify({version:1, index})
  return {manifest, root:sha(manifest), objects, used}
}
export function restore(pack: ReturnType<typeof snapshot>, root: string, sha: Digest, prior: Files = {}) {
  if (sha(pack.manifest) !== root) throw Error('manifest')
  const { version, index } = JSON.parse(pack.manifest) as { version: number; index: [string, string][] }
  if (version !== 1) throw Error('format')
  const entries: Files = Object.create(null)
  for (const [name, id] of index) {
    const s = pack.objects[id] ?? prior[id]
    if (typeof s !== 'string'||sha(s) !== id||Object.hasOwn(entries, name)) throw Error('object')
    entries[name] = s
  }
  if (snapshot(entries, sha).root !== root) throw Error('noncanonical archive')
  return entries
}

type Part = {
  group: string
  first: number
  last: number
  total: number
  mirror: string
  request: Transport
  resolve: (r: Reply) => void
  reject: (e: unknown) => void
}
type Batch = Part & { members: Part[] }

/** Join adjacent or overlapping misses from one version. Check every original slice. */
export function coalescedRanges<T extends Data>(
  store: Cache, hash: Hash<T>, decode: (s: string) => T, encode: (b: T) => string,
  delay: Delay, clock = Date.now, maxSpan = 4 << 20
) {
  const read = ranges(store, hash, decode, delay, clock)
  let queue: Part[] = []
  const flush = () => {
    const items = queue
    queue = []
    const batches: Batch[] = []
    const groups = new Map<string, Part[]>()
    for (const item of items) {
      const rows = groups.get(item.group) ?? []
      rows.push(item)
      groups.set(item.group, rows)
    }
    for (const groupRows of groups.values()) {
      let b: Batch | undefined
      for (const r of groupRows.sort((x, y) => x.first-y.first || x.last-y.last)) {
        if (!b || r.first>b.last+1 || Math.max(b.last, r.last)-b.first+1>maxSpan) {
          b = {...r, members:[]}
          batches.push(b)
        }
        b.last = Math.max(b.last, r.last)
        b.members.push(r)
      }
    }
    for (const b of batches) void deliver(b)
  }
  async function deliver(b: Batch) {
    try {
      const r = await b.request(b.mirror, b.first, b.last)
      if (r.status !== 206) {
        for (const m of b.members)m.resolve(r)
        return
      }
      if (typeof r.body !== 'string' || r.range !== 'bytes '+b.first+'-'+b.last+'/'+b.total) throw Error('range mismatch')
      const bytes = decode(r.body)
      if (bytes.length !== b.last-b.first+1) throw Error('range length')
      for (const m of b.members) {
        const piece = bytes.slice(m.first-b.first, m.last-b.first+1)
        m.resolve({status:206, range:'bytes '+m.first+'-'+m.last+'/'+b.total, body:encode(piece as T)})
      }
    } catch (e) {
      for (const m of b.members)m.reject(e)
    }
  }
  // A single reader belongs to one authorized transport and tenant.
  let sharedRequest: Transport | undefined
  return async (spec: Range, request: Transport) => {
    if (!sharedRequest)sharedRequest = request
    if (sharedRequest !== request) throw Error('scope changed')
    if (spec.last-spec.first+1 > maxSpan) throw Error('range exceeds budget')
    return read(spec, (mirror, first, last) => new Promise<Reply>((resolve, reject) => {
      const {source, revision, total} = spec
      const group = JSON.stringify([source, revision, total, mirror])
      queue.push({group, first, last, total, mirror, request, resolve, reject})
      if (queue.length === 1) void Promise.resolve().then(flush)
    }))
  }
}
