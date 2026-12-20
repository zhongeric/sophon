import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { treeInputs } from '../core/fanout.ts'
import type { OpenHand } from '../core/workflows/swarm/hand.ts'

const exec = promisify(execFile)
const bytes = 64 * 1024 * 1024

// Copy only file bytes. No mounts, repository metadata, environment, SSH socket or provider credentials.
const install = `
const fs = require('node:fs')
const { dirname } = require('node:path')
for (const [name, content, mode] of JSON.parse(fs.readFileSync(0, 'utf8'))) {
  fs.mkdirSync(dirname(name), { recursive: true })
  fs.writeFileSync(name, Buffer.from(content, 'base64'), { flag: 'wx', mode })
}
`

export function sandboxOptions(name: string, image: string) {
  return [
    'run', '-d', '--rm', '--init', '--name', name, '--network', 'none', '--read-only', '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges', '--pids-limit', '128', '--cpus', '1', '--memory', '1g',
    '--tmpfs', '/tmp:rw,nosuid,nodev,size=128m,mode=1777', '--tmpfs', '/work:rw,exec,nosuid,nodev,size=512m,mode=1777',
    '--user', '65534:65534', '-e', 'HOME=/tmp', '-w', '/work', image, 'sleep', '900',
  ]
}

function command(args: string[], input: string, signal: AbortSignal) {
  return new Promise<{ exit_code: number | null; output: string }>((resolve, reject) => {
    const proc = spawn('docker', ['exec', '-i', ...args], { signal, timeout: 75_000 })
    let output = ''
    const add = (chunk: Buffer) => { output = (output + chunk.toString()).slice(-20000) }
    proc.stdout.on('data', add)
    proc.stderr.on('data', add)
    proc.on('error', reject)
    proc.stdin.on('error', (error: NodeJS.ErrnoException) => { if (error.code !== 'EPIPE') reject(error) })
    proc.stdin.end(input)
    proc.once('close', code => resolve({ exit_code: code, output }))
  })
}

/** A process that dies can leave a container only until its 15-minute deadline. */
export function dockerHands(image: string, slots: number): OpenHand {
  if (!/^sha256:[0-9a-f]{64}$/.test(image)) throw new Error('hands require a Docker image ID')
  if (!Number.isSafeInteger(slots) || slots < 1) throw new Error('hands require a positive slot count')
  let active = 0
  return async (tree, signal) => {
    signal.throwIfAborted()
    if (active >= slots) throw new Error('all hand slots are in use')
    active++
    const name = 'sophon-hand-' + randomUUID()
    let container = false
    let cleanup: Promise<void> | undefined
    const close = () => cleanup ??= (async () => {
      signal.removeEventListener('abort', cancel)
      try {
        if (container) await exec('docker', ['rm', '-f', name], { timeout: 15000 }).catch(error => {
          if (!String(error.stderr).includes('No such container')) throw error
        })
      } finally {
        active--
      }
    })()
    const cancel = () => { void close().catch(() => {}) }
    try {
      // Refuse an oversized tree while walking it, before retaining the file bytes.
      let total = 0
      let count = 0
      const files = await treeInputs({
        ...tree,
        stat: (path) => tree.stat(path),
        list: (path) => tree.list(path),
        ...(tree.lstat ? { lstat: (path: string) => tree.lstat!(path) } : {}),
        ...(tree.readlink ? { readlink: (path: string) => tree.readlink!(path) } : {}),
        async read(path) {
          signal.throwIfAborted()
          const limit = bytes - total - Buffer.byteLength(path)
          if (++count > 50000 || ((await tree.stat(path))?.size ?? 0) > limit)
            throw new Error('hand snapshot exceeds 64 MiB or 50000 files')
          const data = await tree.read(path)
          if (data.length > limit) throw new Error('hand snapshot exceeds 64 MiB')
          total += data.length + Buffer.byteLength(path)
          return data
        },
      }, [])
      const entries: [string, string, number][] = []
      for (const file of files) {
        signal.throwIfAborted()
        if (file.path.split('/').some(part => !part || ['.', '..', '.git'].includes(part))) throw new Error('invalid hand path')
        const mode = (await tree.stat('/' + file.path))?.mode ?? 0
        entries.push([file.path, Buffer.from(file.data).toString('base64'), mode & 0o111 ? 0o700 : 0o600])
      }
      signal.throwIfAborted()
      container = true
      await exec('docker', sandboxOptions(name, image), { timeout: 30000 })
      signal.addEventListener('abort', cancel, { once: true })
      signal.throwIfAborted()
      const result = await command([name, 'node', '-e', install], JSON.stringify(entries), signal)
      if (result.exit_code !== 0) throw new Error('hand snapshot failed: ' + result.output)
      return {
        close,
        run(line) {
          if (cleanup) throw new Error('hand is closed')
          return command([name, 'timeout', '-k', '5', '60', 'sh', '-c', line], '', signal)
        },
      }
    } catch (error) {
      await close()
      throw error
    }
  }
}
