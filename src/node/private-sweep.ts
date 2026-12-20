import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const requestLimit = 1024 * 1024

/** Read one bounded request. The sweep policy still applies its own request limit. */
async function requestOf(message: IncomingMessage, path: string, signal: AbortSignal): Promise<Request> {
  const headers = new Headers()
  for (const name of ['accept', 'content-type', 'range', 'if-none-match', 'if-modified-since']) {
    const value = message.headers[name]
    if (typeof value === 'string') headers.set(name, value)
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of message) {
    size += chunk.length
    if (size > requestLimit) throw new Error('request too large')
    chunks.push(chunk)
  }
  const body = size ? Buffer.concat(chunks) : undefined
  return new Request('http://127.0.0.1' + path, { method: message.method, headers, body, signal })
}

/**
 * A socket for one fetch container. Only the host sweep handler can send a request upstream.
 * The container can talk to the socket directly, so the host checks every request.
 */
export async function privateSweep(handler: (request: Request) => Promise<Response>) {
  const dir = mkdtempSync(join(tmpdir(), 'sweep-'))
  const socket = join(dir, 'gate.sock')
  const prefix = '/' + randomBytes(32).toString('hex')
  const controller = new AbortController()
  const server = createServer({ requestTimeout: 30_000 }, async (message, reply) => {
    const url = message.url ?? ''
    if (!url.startsWith(prefix + '/') || (message.method !== 'GET' && message.method !== 'POST')) {
      message.resume()
      reply.writeHead(403).end()
      return
    }
    try {
      const request = await requestOf(message, url.slice(prefix.length), controller.signal)
      controller.signal.throwIfAborted()
      const response = await handler(request)
      const body = new Uint8Array(await response.arrayBuffer())
      reply.writeHead(response.status, Object.fromEntries(response.headers))
      reply.end(body)
    } catch {
      reply.writeHead(502).end()
    }
  })
  server.maxConnections = 8
  server.maxRequestsPerSocket = 1
  server.on('connect', (_, socket) => socket.destroy())
  server.on('upgrade', (_, socket) => socket.destroy())
  try {
    if (Buffer.byteLength(socket) > 107) throw new Error('the temporary directory path is too long for a private sweep socket')
    await new Promise<void>((done, fail) => {
      server.once('error', fail)
      server.listen(socket, done)
    })
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
  return {
    socket,
    prefix,
    async close() {
      controller.abort()
      const closed = new Promise<void>((done) => server.close(() => done()))
      server.closeAllConnections()
      await closed
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
