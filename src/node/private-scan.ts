import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { artifactSizeLimit } from '../core/artifacts.ts'
import { commandOptions, type RepoConfig } from '../core/checks.ts'
import type { ScanBoxes, ScanPoll } from '../core/fanout.ts'
import { SetupFailed } from '../core/setup-check.ts'
import { buildImage } from './machine.ts'
import { privateSweep } from './private-sweep.ts'
import { writeInputs } from './scan-boxes.ts'

// Docker runs this fixed program as PID 1. Commands and the optional token arrive on stdin.
// Only control bytes go to stdout. Both shell output streams go to stderr. The internal
// deadline still ends the container if the host process dies. The host has its own deadline.
const program = String.raw`
const net = require('node:net')
const { spawn } = require('node:child_process')
const { command, setup, setupMs, unitMs, prefix } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'))
function run() {
  const script = (setup ? '{\n' + setup + '\n} 3>&- && ' : '') + '{\nprintf R >&3\nexec 3>&-\n' + command + '\n}'
  const shell = spawn('bash', ['-c', script], { stdio: ['ignore', 2, 2, 'pipe'] })
  const timeout = () => process.stdout.write('T', () => process.exit(124))
  let timer = setTimeout(timeout, setupMs)
  shell.stdio[3].once('data', () => {
    clearTimeout(timer)
    timer = setTimeout(timeout, unitMs)
    process.stdout.write('R')
  })
  shell.on('close', code => {
    clearTimeout(timer)
    process.stdout.write('D', () => process.exit(code ?? 1))
  })
}
if (prefix) {
  const server = net.createServer(client => {
    const gate = net.connect('/scan.sock')
    client.on('error', () => gate.destroy())
    gate.on('error', () => client.destroy())
    client.on('close', () => gate.destroy())
    gate.on('close', () => client.destroy())
    client.pipe(gate).pipe(client)
  })
  server.maxConnections = 8
  server.listen(0, '127.0.0.1', () => {
    process.env.AGENT_FACTORY_EGRESS = 'http://127.0.0.1:' + server.address().port + prefix
    run()
  })
} else {
  delete process.env.AGENT_FACTORY_EGRESS
  run()
}
`

const docker = promisify(execFile)

function mount(path: string, target: string): string {
  if (/[,"\r\n]/.test(path)) throw new SetupFailed('the path of the private scan cannot be a Docker bind source')
  return 'type=bind,src=' + path + ',dst=' + target
}

/** The only writable host directory is a fresh unit directory. No check environment is forwarded. */
export function privateScanArgs(name: string, root: string, image: string, socket?: string): string[] {
  const uid = process.getuid?.()
  const gid = process.getgid?.()
  if (!uid || gid === undefined || process.platform !== 'linux') throw new SetupFailed('private scans need a non-root Linux user with local Docker')
  if (!/^[a-z0-9][a-z0-9._:/@-]*$/i.test(image)) throw new SetupFailed('invalid private scan image')
  const proxy = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'FTP_PROXY']
  return [
    'run', '--rm', '--pull=never', '--name', name, '--interactive', '--network=none',
    '--user', uid + ':' + gid, '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
    '--pids-limit=256', '--tmpfs=/tmp:rw,nosuid,nodev,size=64m', '--workdir=/work', '--env=HOME=/tmp',
    ...proxy.flatMap(key => ['--env=' + key + '=', '--env=' + key.toLowerCase() + '=']),
    '--mount', mount(root, '/work'),
    ...(socket ? ['--mount', mount(socket, '/scan.sock') + ',readonly'] : []),
    '--entrypoint=node', image, '-e', program,
  ]
}

/** Read only after the container has gone. A link can otherwise point back into the host. */
export function privateScanOutput(root: string, path: string): Uint8Array {
  let file = root
  for (const part of path.split('/')) {
    if (!part || part === '.' || part === '..') throw new Error('invalid private scan output path')
    file = join(file, part)
    if (lstatSync(file).isSymbolicLink()) throw new Error('private scan output contains a symlink')
  }
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > artifactSizeLimit) throw new Error('invalid private scan output file')
  return readFileSync(file)
}

type Job = {
  root: string
  closed: Promise<void>
  stop(): Promise<void>
  result?: Extract<ScanPoll, { state: 'done' }>['result']
  failure?: SetupFailed
}

/** A private scan never falls back to a host shell, even when the image or the daemon is missing. */
export function privateScanBoxes(
  dir: string,
  config: RepoConfig,
  options: { image?: string; pollMs?: number; egress?: (request: Request) => Promise<Response> } = {},
): ScanBoxes {
  const jobs = new Map<string, Job>()
  const setupMs = commandOptions(config).timeoutMs
  const maxUnitMs = 2 ** 31 - 1
  const forget = async (slot: string) => {
    const job = jobs.get(slot)
    if (!job) return
    await job.stop()
    rmSync(job.root, { recursive: true, force: true })
    jobs.delete(slot)
  }
  return {
    instance: null,
    maxUnitMs,
    pollMs: options.pollMs ?? 1000,
    egress: !!options.egress,
    async start(slot, unit) {
      if (!/^[a-zA-Z0-9_-]{1,64}\/[a-zA-Z0-9_-]{1,64}$/.test(slot)) throw new SetupFailed('invalid private scan slot')
      if (unit.egress && !options.egress) throw new SetupFailed('no private sweep egress configured')
      if (!Number.isInteger(unit.timeoutMs) || unit.timeoutMs <= 0 || unit.timeoutMs > maxUnitMs) throw new SetupFailed('invalid private scan deadline')
      await forget(slot)
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const root = mkdtempSync(join(resolve(dir), 'unit-'))
      const name = 'sophon-scan-' + randomUUID()
      let gate: Awaited<ReturnType<typeof privateSweep>> | undefined
      try {
        writeInputs(root, unit.inputs)
        if (unit.egress && options.egress) gate = await privateSweep(options.egress)
        const args = privateScanArgs(name, root, options.image ?? buildImage, gate?.socket)
        const child = spawn('docker', args, { stdio: 'pipe' })
        let ready!: () => void
        const started = new Promise<void>(done => { ready = done })
        let output = ''
        let running = false
        let stopped = false
        let removal: Promise<void> | undefined
        const remove = async () => {
          for (let attempt = 0; ; attempt++) {
            try {
              await docker('docker', ['rm', '-f', name], { timeout: 15_000 })
              return
            } catch (error) {
              const message = (error as { stderr?: string }).stderr ?? ''
              if (message.includes('No such container: ' + name)) return
              // Docker's --rm can already be disposing of the container after its internal deadline.
              if (attempt >= 30 || !message.includes('removal of container ' + name + ' is already in progress')) {
                throw new SetupFailed('cannot verify removal of ' + name)
              }
              await delay(250)
            }
          }
        }
        const job: Job = {
          root,
          closed: Promise.resolve(),
          async stop() {
            if (!job.result && !job.failure) {
              stopped = true
              removal ??= remove().catch(() => { child.kill('SIGKILL') })
              await removal
            }
            await job.closed
          },
        }
        let timer = setTimeout(() => void job.stop(), Math.min(maxUnitMs, setupMs + 30_000))
        child.stderr.on('data', chunk => { output = (output + chunk.toString()).slice(-20_000) })
        child.stdout.on('data', chunk => {
          const flags = chunk.toString()
          if (!running && flags.includes('R')) {
            running = true
            clearTimeout(timer)
            timer = setTimeout(() => void job.stop(), unit.timeoutMs)
            ready()
          }
          if (flags.includes('T')) stopped = true
          if (flags.includes('D') || flags.includes('T')) {
            clearTimeout(timer)
            timer = setTimeout(() => void job.stop(), 15_000)
          }
        })
        child.on('error', () => { job.failure = new SetupFailed('Docker could not start a private scan') })
        child.stdin.on('error', () => {}) // The Docker client can exit before reading the command.
        child.stdin.end(JSON.stringify({ command: unit.command, setup: config.setup, setupMs, unitMs: unit.timeoutMs, prefix: gate?.prefix }))
        job.closed = new Promise<number | null>(done => child.once('close', done)).then(async code => {
          clearTimeout(timer)
          await gate?.close()
          // A disconnected Docker client is not proof that writers have stopped.
          if (!job.failure) await remove()
          if (!running) job.failure = new SetupFailed('private scan setup failed. Check local Docker, the prebuilt image and the offline setup')
          else job.result = { exit_code: stopped ? null : code, output, ended_at: Date.now() }
        }).catch(() => {
          job.failure = new SetupFailed('could not close private scan ' + name)
        }).finally(ready)
        jobs.set(slot, job)
        await started
        if (job.failure) throw job.failure
        return { job: name }
      } catch (error) {
        if (jobs.has(slot)) await forget(slot)
        else {
          await gate?.close()
          rmSync(root, { recursive: true, force: true })
        }
        throw error
      }
    },
    async poll(slot) {
      const job = jobs.get(slot)
      if (!job) return { state: 'missing' }
      if (job.failure) throw job.failure
      return job.result ? { state: 'done', result: job.result } : { state: 'running' }
    },
    async kill(slot) {
      await jobs.get(slot)?.stop()
    },
    async read(slot, path) {
      const job = jobs.get(slot)
      if (!job?.result) throw new Error('no closed private scan to read')
      return privateScanOutput(job.root, path)
    },
    async release() {
      await Promise.all(Array.from(jobs.keys(), forget))
    },
  }
}
