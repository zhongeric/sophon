import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { Machine } from '../core/checks.ts'
import { StopError } from '../core/stop.ts'

const outputTailChars = 20_000

/** Gives a function that runs one command at a time, in the order of the calls. */
function serializer(): <T>(run: () => Promise<T>) => Promise<T> {
  let queue: Promise<unknown> = Promise.resolve()
  return (run) => {
    const result = queue.then(run, run)
    queue = result.catch(() => undefined)
    return result
  }
}

/** Runs one command at a time across the whole host: parallel test runs slow each other down. */
const serialize = serializer()

export function runCommand(cwd: string, command: string, timeoutMs: number, allowed: string[]): Promise<{ exit_code: number | null; output: string }> {
  const names = new Set(allowed)
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => names.has(name)))
  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', command], { cwd, detached: true, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    const collect = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-outputTailChars)
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    const timer = setTimeout(() => {
      output += `\n[host] killed after ${timeoutMs} ms`
      process.kill(-child.pid!, 'SIGKILL')
    }, timeoutMs)
    child.on('error', reject)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ exit_code: code, output })
    })
  })
}

/** This machine, running commands in the run's worktree. */
export function localMachine(tree: string): Machine {
  return { run: (command, { env, timeoutMs }) => serialize(() => runCommand(tree, command, timeoutMs, env)) }
}

/** Gives the machine that runs the commands of one worktree. */
export type MachineFactory = (tree: string) => Machine

/** The machine of the CLIs: a container for each worktree, or this machine with --host-machine. */
export function cliMachine(host: boolean | undefined, log: (line: string) => void): MachineFactory {
  return host ? localMachine : (tree) => dockerMachine(tree, { log })
}

/** A machine factory and the identity of its image, which is part of each job key (section 8.1). */
export type ImageMachine = { factory: MachineFactory; image: string }

/** The image of the local build container. The first local run builds it from containers/build. */
export const buildImage = 'agent-factory-build'

const buildContext = fileURLToPath(new URL('../../containers/build/', import.meta.url))

/** Environment names of this machine. The image sets its own, so they do not go into the container. */
const machineEnv = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR'])

/** A container ends by itself after this time, also when a killed process left it behind. */
const containerSeconds = 24 * 60 * 60

const docker = promisify(execFile)
const images = new Map<string, Promise<void>>()
const containers = new Set<string>()

/** Removes the containers of this process when it exits. */
function removeAtExit(name: string): void {
  if (containers.size === 0)
    process.once('exit', () => {
      for (const container of containers)
        try {
          execFileSync('docker', ['rm', '-f', container], { stdio: 'ignore' })
        } catch {
          // The container ends by itself after containerSeconds.
        }
    })
  containers.add(name)
}

/** Makes sure that Docker runs and has the image. The build image comes from containers/build, another image from its registry. */
function ensureImage(image: string, log: (line: string) => void): Promise<void> {
  let ready = images.get(image)
  if (!ready) {
    ready = (async () => {
      try {
        await docker('docker', ['version', '--format', '{{.Server.Version}}'])
      } catch {
        throw new StopError('local runs run their commands in Docker: start Docker, or pass --host-machine to run them on this machine')
      }
      try {
        await docker('docker', ['image', 'inspect', image])
        return
      } catch {
        // The image is not on this machine yet.
      }
      log(`getting the image ${image} for the commands of the run, one time`)
      if (image === buildImage) await docker('docker', ['build', '-t', image, buildContext], { maxBuffer: 64 * 1024 * 1024 })
      else await docker('docker', ['pull', image], { maxBuffer: 64 * 1024 * 1024 })
    })()
    images.set(image, ready)
    ready.catch(() => images.delete(image))
  }
  return ready
}

/** The machine of the CLIs with its image: `host` with --host-machine, or else the ID of the build image, after it exists. */
export async function cliImageMachine(host: boolean | undefined, log: (line: string) => void): Promise<ImageMachine> {
  const factory = cliMachine(host, log)
  if (host) return { factory, image: 'host' }
  await ensureImage(buildImage, log)
  const { stdout } = await docker('docker', ['image', 'inspect', '--format', '{{.Id}}', buildImage])
  return { factory, image: stdout.trim() }
}

/** Runs one command in a running container. The time limit applies in the container, so that its kill also stops the children. */
function containerCommand(container: string, command: string, timeoutMs: number, allowed: string[]): Promise<{ exit_code: number | null; output: string }> {
  // With -e NAME, the value comes from the environment of the docker client, so no value shows in a command line.
  const env = allowed.filter((name) => !machineEnv.has(name) && process.env[name] !== undefined).flatMap((name) => ['-e', name])
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000))
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const child = spawn('docker', ['exec', ...env, container, 'timeout', '-k', '10', String(seconds), 'sh', '-c', command], { stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    const collect = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-outputTailChars)
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    // The time limit in the container ends the command. This timer only stops a docker client that does not return.
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs + 30_000)
    child.on('error', reject)
    child.on('close', (code) => {
      clearTimeout(timer)
      // timeout gives 124 at the limit, or 137 when its SIGKILL follows.
      const killed = code === null || code === 124 || (code === 137 && Date.now() - started >= timeoutMs)
      resolve(killed ? { exit_code: null, output: `${output}\n[host] killed after ${timeoutMs} ms` } : { exit_code: code, output })
    })
  })
}

/**
 * Runs the commands of one worktree in a Docker container, as the user of this process. The worktree is the only mount,
 * so a command cannot read the ledger, the journals or the secrets of the run directory. The container gets only the
 * environment names of the config, never a host secret. It runs one command at a time, and the containers of other
 * worktrees run at the same time: the slots of a job pool limit the parallel jobs.
 */
export function dockerMachine(tree: string, options: { image?: string; log?: (line: string) => void } = {}): Machine {
  const image = options.image ?? buildImage
  const serial = serializer()
  const name = `agent-factory-${createHash('sha256').update(tree).digest('hex').slice(0, 12)}`
  const user = process.getuid && process.getgid ? ['--user', `${process.getuid()}:${process.getgid()}`] : []
  let ready: Promise<void> | undefined
  const start = async () => {
    await ensureImage(image, options.log ?? (() => {}))
    // A container of an earlier process for the same worktree has old state, so a new one replaces it.
    await docker('docker', ['rm', '-f', name]).catch(() => {})
    await docker('docker', ['run', '-d', '--rm', '--init', '--name', name, '--label', `agent-factory.tree=${tree}`, '-v', `${tree}:/work`, '-w', '/work', ...user, '-e', 'HOME=/tmp', image, 'sleep', String(containerSeconds)])
    removeAtExit(name)
  }
  return {
    run: (command, { env, timeoutMs }) =>
      serial(async () => {
        ready ??= start().catch((error: unknown) => {
          ready = undefined
          throw error
        })
        await ready
        return containerCommand(name, command, timeoutMs, env)
      }),
  }
}
