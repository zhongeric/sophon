import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { Machine } from '../core/checks.ts'
import { StopError } from '../core/stop.ts'
import { isUnder } from './git.ts'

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

/** The result of a command on a machine. */
type Ended = { exit_code: number | null; output: string }

/**
 * A machine that runs each job detached, so that the job runs to its end also when this process stops (section 8.1,
 * SD9). The machine keeps the output and the exit code of a job by its key, until the next start of the key.
 */
export type JobMachine = Machine & {
  /** Starts the job of `key` and gives its result at its end. */
  runJob(key: string, command: string, options: { env: string[]; timeoutMs: number }): Promise<Ended>
  /**
   * Gives the result of the job of `key` that an earlier process started, after its end. Null when the machine cannot
   * find the job, for example a lost container. The machine then stops what is left of it.
   */
  findJob(key: string, options: { timeoutMs: number }): Promise<Ended | null>
}

/** Gives the machine of each checkout of a job pool. */
export type JobMachineFactory = (tree: string) => JobMachine

/** The environment of this process with only the `allowed` names. */
const allowedEnv = (allowed: string[]) => {
  const names = new Set(allowed)
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => names.has(name)))
}

const killedOutput = (output: string, timeoutMs: number) => `${output}\n[host] killed after ${timeoutMs} ms`

/** The result of an ended job. `killed`: the time limit ended the job. */
const endOf = (exit_code: number | null, killed: boolean, output: string, timeoutMs: number): Ended =>
  killed ? { exit_code: null, output: killedOutput(output, timeoutMs) } : { exit_code, output }

/** The time between two looks at a running job. */
const localPollMs = 100
const dockerPollMs = 500
/** The host stops a job that its time limit on the machine did not end after this time. */
const graceMs = 30_000

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))

/** What a look at a job finds: its result, or the start of the job that runs (ms since the epoch), or `lost`. */
type Look = { ended: Ended } | { started: number } | 'lost'

/** Waits for the end of a job. At its start + the time limit + graceMs, `stop` ends it as killed. */
async function waitJob(look: () => Look | Promise<Look>, stop: () => Promise<void>, options: { timeoutMs: number; pollMs: number }): Promise<Ended | null> {
  for (;;) {
    const state = await look()
    if (state === 'lost') {
      await stop()
      return null
    }
    if ('ended' in state) return state.ended
    if (Date.now() > state.started + options.timeoutMs + graceMs) {
      await stop()
      return endOf(null, true, '', options.timeoutMs)
    }
    await sleep(options.pollMs)
  }
}

/** The last characters of a file of output. It reads only the end of a large file. */
function tail(path: string): string {
  if (!existsSync(path)) return ''
  const fd = openSync(path, 'r')
  try {
    const size = fstatSync(fd).size
    const bytes = Buffer.alloc(Math.min(size, outputTailChars * 4))
    readSync(fd, bytes, 0, bytes.length, size - bytes.length)
    return bytes.toString().slice(-outputTailChars)
  } finally {
    closeSync(fd)
  }
}

/** The process ID in a file, or null. A value that is not a positive integer also gives null, because kill(0) and kill(-1) reach many processes. */
function pidIn(path: string): number | null {
  const pid = existsSync(path) ? Number(readFileSync(path, 'utf8')) : NaN
  return Number.isInteger(pid) && pid > 0 ? pid : null
}

/** True when the process runs. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: the process runs as another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * The wrapper of a local job: a Node script that gets the path of the job files as its argument. It runs the command in
 * a process group of its own, kills that group at the time limit, and writes the exit file at the end. The host does not
 * hold the wrapper, so the job runs to its end also when the host stops.
 */
const localWrapper = `
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const base = process.argv[process.argv.length - 1]
const job = JSON.parse(fs.readFileSync(base + '.job', 'utf8'))
const out = fs.openSync(base + '.out', 'w')
let killed = false
const child = spawn('sh', ['-c', job.command], { cwd: job.cwd, detached: true, stdio: ['ignore', out, out] })
const timer = setTimeout(() => {
  killed = true
  try { process.kill(-child.pid, 'SIGKILL') } catch {}
}, job.timeoutMs)
if (child.pid) fs.writeFileSync(base + '.group', String(child.pid))
const end = (code) => {
  clearTimeout(timer)
  fs.writeFileSync(base + '.exit.tmp', JSON.stringify({ exit_code: killed ? null : code, killed }))
  fs.renameSync(base + '.exit.tmp', base + '.exit')
}
child.on('error', (error) => {
  fs.appendFileSync(base + '.out', String(error) + '\\n')
  end(null)
})
child.on('exit', end)
`

export function runCommand(cwd: string, command: string, timeoutMs: number, allowed: string[]): Promise<Ended> {
  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', command], { cwd, detached: true, env: allowedEnv(allowed), stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    const collect = (chunk: Buffer) => {
      output = (output + chunk.toString()).slice(-outputTailChars)
    }
    child.stdout.on('data', collect)
    child.stderr.on('data', collect)
    const timer = setTimeout(() => {
      output = killedOutput(output, timeoutMs)
      process.kill(-child.pid!, 'SIGKILL')
    }, timeoutMs)
    child.on('error', reject)
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ exit_code: code, output })
    })
  })
}

/**
 * This machine, running commands in the run's worktree. The files of its jobs go to `<tree>.jobs/<key>.*`: the job,
 * the output, the exit code, and the process IDs of the wrapper and of the command group.
 */
export function localMachine(tree: string): JobMachine {
  const jobs = `${tree}.jobs`
  const look = (key: string, timeoutMs: number): Look => {
    const base = join(jobs, key)
    const wrapper = pidIn(`${base}.pid`)
    const running = wrapper !== null && alive(wrapper)
    // The wrapper writes the exit file before it ends, so this look after the look at the wrapper finds the file.
    if (existsSync(`${base}.exit`)) {
      const exit = JSON.parse(readFileSync(`${base}.exit`, 'utf8')) as { exit_code: number | null; killed: boolean }
      return { ended: endOf(exit.exit_code, exit.killed, tail(`${base}.out`), timeoutMs) }
    }
    return running ? { started: (JSON.parse(readFileSync(`${base}.job`, 'utf8')) as { started: number }).started } : 'lost'
  }
  const stop = async (key: string) => {
    const wrapper = pidIn(join(jobs, `${key}.pid`))
    const group = pidIn(join(jobs, `${key}.group`))
    for (const pid of [wrapper, group === null ? null : -group])
      try {
        if (pid !== null) process.kill(pid, 'SIGKILL')
      } catch {
        // The process ended.
      }
  }
  return {
    run: (command, { env, timeoutMs }) => serialize(() => runCommand(tree, command, timeoutMs, env)),
    runJob: (key, command, { env, timeoutMs }) =>
      serialize(async () => {
        const base = join(jobs, key)
        mkdirSync(jobs, { recursive: true })
        for (const file of ['exit', 'out', 'pid', 'group']) rmSync(`${base}.${file}`, { force: true })
        writeFileSync(`${base}.job`, JSON.stringify({ command, cwd: tree, timeoutMs, started: Date.now() }))
        const wrapper = spawn(process.execPath, ['-e', localWrapper, base], { cwd: jobs, detached: true, env: allowedEnv(env), stdio: 'ignore' })
        if (wrapper.pid) writeFileSync(`${base}.pid`, String(wrapper.pid))
        await new Promise<void>((resolve, reject) => {
          wrapper.on('error', reject)
          wrapper.on('exit', () => resolve())
        })
        const state = look(key, timeoutMs)
        if (typeof state === 'string' || !('ended' in state)) throw new Error(`the job ${key} in ${tree} ended without an exit code`)
        return state.ended
      }),
    findJob: (key, { timeoutMs }) => serialize(() => waitJob(() => look(key, timeoutMs), () => stop(key), { timeoutMs, pollMs: localPollMs })),
  }
}

/** Gives the machine that runs the commands of one worktree. */
export type MachineFactory = (tree: string) => Machine

/** The machine of the CLIs: a container for each worktree, or this machine with --host-machine. */
export function cliMachine(host: boolean | undefined, log: (line: string) => void): JobMachineFactory {
  return host ? localMachine : (tree) => dockerMachine(tree, { log })
}

/**
 * A machine factory and the identity of its image, which is part of each job key (section 8.1). `release` removes what
 * the machines of the trees under a directory leave, for example the containers of a run that ended.
 */
export type ImageMachine = { factory: JobMachineFactory; image: string; release?: (dir: string) => Promise<void> }

/** The image of the local build container. The first local run builds it from containers/build. */
export const buildImage = 'agent-factory-build'

const buildContext = fileURLToPath(new URL('../../containers/build/', import.meta.url))

/** Environment names of this machine. The image sets its own, so they do not go into the container. */
const machineEnv = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR'])

/** A container ends by itself after this time, also when a killed process left it behind. */
const containerSeconds = 24 * 60 * 60

const docker = promisify(execFile)
const images = new Map<string, Promise<void>>()
/** The containers of this process without a detached job. The others stay for their jobs (section 8.1). */
const containers = new Set<string>()
let removesAtExit = false

/**
 * Removes the containers of this process when it exits, or when SIGINT or SIGTERM ends it, but not a container that runs
 * a detached job. Then the signal ends the process as before.
 */
function removeAtExit(name: string): void {
  if (!removesAtExit) {
    removesAtExit = true
    const remove = () => {
      for (const container of containers)
        try {
          execFileSync('docker', ['rm', '-f', container], { stdio: 'ignore' })
        } catch {
          // The container ends by itself after containerSeconds.
        }
      containers.clear()
    }
    process.once('exit', remove)
    for (const signal of ['SIGINT', 'SIGTERM'] as const)
      process.once(signal, () => {
        remove()
        process.kill(process.pid, signal)
      })
  }
  containers.add(name)
}

/** Removes the containers of the worktrees under `dir`, for example of the job pool of a run that ended. */
export async function removeContainersUnder(dir: string): Promise<void> {
  let listed: string
  try {
    listed = (await docker('docker', ['ps', '-a', '--filter', 'label=agent-factory.tree', '--format', '{{.Names}}\t{{.Label "agent-factory.tree"}}'])).stdout
  } catch {
    // Docker does not run, so it has no containers to remove.
    return
  }
  const names = listed
    .split('\n')
    .map((line) => line.split('\t'))
    .filter(([name, tree]) => name && tree && isUnder(tree, dir))
    .map(([name]) => name!)
  // A container that the remove misses ends by itself after containerSeconds.
  if (names.length > 0) await docker('docker', ['rm', '-f', ...names]).catch(() => {})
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
  return { factory, image: stdout.trim(), release: removeContainersUnder }
}

/** The -e options of docker exec for the `allowed` names. The value comes from the environment of the docker client, so no value shows in a command line. */
const containerEnv = (allowed: string[]) => allowed.filter((name) => !machineEnv.has(name) && process.env[name] !== undefined).flatMap((name) => ['-e', name])

const timeoutSeconds = (timeoutMs: number) => Math.max(1, Math.ceil(timeoutMs / 1000))

/** The files of the jobs in a container. They go with the container. */
const containerJobs = '/tmp/agent-factory-jobs'

/**
 * Starts a job in the background of the container and ends at once, so that the job runs to its end also when the docker
 * client stops. Arguments: the key, the time limit in seconds, the command. timeout gives 124 at the limit, or 137 when
 * its SIGKILL follows.
 */
const startScript = `d=${containerJobs}
mkdir -p "$d" && rm -f "$d/$1.exit" "$d/$1.out" "$d/$1.pid" || exit 1
(
  start=$(date +%s)
  timeout -k 10 "$2" sh -c "$3" > "$d/$1.out" 2>&1
  code=$?
  killed=0
  if [ "$code" = 124 ] || { [ "$code" = 137 ] && [ $(($(date +%s) - start)) -ge "$2" ]; }; then killed=1; fi
  echo "$code $killed" > "$d/$1.exit.tmp" && mv "$d/$1.exit.tmp" "$d/$1.exit"
) < /dev/null > /dev/null 2>&1 &
echo "$! $(date +%s)" > "$d/$1.pid"`

/** Gives `<exit code> <killed>` and the end of the output of an ended job, or `running <start in s>`, or `lost`. Argument: the key. */
const lookScript = `d=${containerJobs}
if [ -e "$d/$1.exit" ]; then cat "$d/$1.exit"; tail -c ${outputTailChars * 4} "$d/$1.out"; exit; fi
if [ -e "$d/$1.pid" ]; then read pid start < "$d/$1.pid"; [ -e "/proc/$pid" ] && echo "running $start" && exit; fi
echo lost`

/** Runs one command in a running container. The time limit applies in the container, so that its kill also stops the children. */
function containerCommand(container: string, command: string, timeoutMs: number, allowed: string[], clean = false): Promise<Ended> {
  const env = clean ? [] : containerEnv(allowed)
  const prefix = clean ? ['/usr/bin/env', ...privateEnv] : []
  const seconds = timeoutSeconds(timeoutMs)
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const child = spawn('docker', ['exec', ...env, container, ...prefix, 'timeout', '-k', '10', String(seconds), 'sh', '-c', command], { stdio: ['ignore', 'pipe', 'pipe'] })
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
      resolve(endOf(code, killed, output, timeoutMs))
    })
  })
}

/**
 * Runs the commands of one worktree in a Docker container, as the user of this process. The worktree is the only mount,
 * so a command cannot read the ledger, the journals or the secrets of the run directory. The container gets only the
 * environment names of the config, never a host secret. It runs one command at a time, and the containers of other
 * worktrees run at the same time: the slots of a job pool limit the parallel jobs. A container with a detached job stays
 * when this process exits, and the release of the run removes it.
 */
export function dockerMachine(tree: string, options: { image?: string; log?: (line: string) => void } = {}): JobMachine {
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
  const begin = () => {
    ready ??= start().catch((error: unknown) => {
      ready = undefined
      throw error
    })
    return ready
  }
  const look = async (key: string, timeoutMs: number): Promise<Look> => {
    let stdout: string
    try {
      stdout = (await docker('docker', ['exec', name, 'sh', '-c', lookScript, 'sh', key], { maxBuffer: 8 * 1024 * 1024 })).stdout
    } catch {
      // The container is not there, or it does not run.
      return 'lost'
    }
    const [state = '', ...output] = stdout.split('\n')
    const [first, second] = state.split(' ')
    if (first === 'lost') return 'lost'
    if (first === 'running') return { started: Number(second) * 1000 }
    return { ended: endOf(Number(first), second === '1', output.join('\n').slice(-outputTailChars), timeoutMs) }
  }
  const wait = (key: string, timeoutMs: number) =>
    waitJob(
      () => look(key, timeoutMs),
      async () => {
        // The time limit in the container did not end the job, or the job is lost: a new container replaces this one.
        await docker('docker', ['rm', '-f', name]).catch(() => {})
        ready = undefined
      },
      { timeoutMs, pollMs: dockerPollMs },
    )
  return {
    run: (command, { env, timeoutMs }) =>
      serial(async () => {
        await begin()
        return containerCommand(name, command, timeoutMs, env)
      }),
    runJob: (key, command, { env, timeoutMs }) =>
      serial(async () => {
        await begin()
        containers.delete(name)
        await docker('docker', ['exec', ...containerEnv(env), name, 'sh', '-c', startScript, 'sh', key, String(timeoutSeconds(timeoutMs)), command])
        const ended = await wait(key, timeoutMs)
        if (!ended) throw new Error(`the container ${name} lost the job ${key}`)
        return ended
      }),
    findJob: (key, { timeoutMs }) => serial(() => wait(key, timeoutMs)),
  }
}

/** Finish public setup and seal the machine before the host creates either private input. */
export type PrivateMachine = { setup: Machine; seal(): Promise<Machine>; release(): Promise<void> }
export type PrivateMachineFactory = (tree: string) => PrivateMachine

const privateEnv = ['-i', 'HOME=/tmp', 'PATH=/root/.foundry/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin']

/**
 * Use a dedicated temporary worktree. Setup can fetch dependencies, then every container of that tree must end.
 * Start the evaluator in a new network namespace with only a read-only mount and scratch space.
 */
export function privateDockerMachine(tree: string, options: { image?: string; log?: (line: string) => void } = {}): PrivateMachine {
  const serial = serializer()
  const setup = dockerMachine(tree, options)
  const image = options.image ?? buildImage
  const label = 'agent-factory.tree=' + tree
  const list = async () => (await docker('docker', ['ps', '-aq', '--no-trunc', '--filter', 'label=' + label])).stdout.trim().split('\n').filter(Boolean)
  let phase: 'public' | 'sealing' | 'private' | 'closed' = 'public'
  let id: string | undefined
  const stop = async () => {
    const ids = await list()
    if (ids.length) await docker('docker', ['rm', '-f', ...ids])
    if ((await list()).length) throw new StopError('A container still has the private worktree mounted.')
    if (id) containers.delete(id)
    containers.delete('agent-factory-' + createHash('sha256').update(tree).digest('hex').slice(0, 12))
  }
  return {
    setup: {
      run: (command, options) => serial(async () => {
        if (phase !== 'public') throw new StopError('Private setup is closed.')
        return setup.run(command, { ...options, env: [] })
      }),
    },
    seal: () => serial(async () => {
      if (phase !== 'public') throw new StopError('Private setup is closed.')
      phase = 'sealing'
      await stop()
      await ensureImage(image, options.log ?? (() => {}))
      const user = process.getuid && process.getgid ? ['--user', String(process.getuid()) + ':' + process.getgid()] : []
      id = (await docker('docker', ['run', '--detach', '--rm', '--pull=never', '--label', label, '--network', 'none',
        '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev,mode=1777', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
        '--log-driver', 'none', '-v', tree + ':/work:ro', '-w', '/work', ...user, '--entrypoint', '/usr/bin/env',
        image, ...privateEnv, 'sleep', String(containerSeconds)])).stdout.trim()
      removeAtExit(id)
      const state = (await docker('docker', ['inspect', '--format', '{{.HostConfig.NetworkMode}} {{.State.Running}} {{.HostConfig.ReadonlyRootfs}}', id])).stdout.trim()
      const mounted = await list()
      if (state !== 'none true true' || mounted.length !== 1 || mounted[0] !== id) throw new StopError('The private worktree is not isolated.')
      phase = 'private'
      return {
        run: (command, { timeoutMs }) => serial(async () => {
          if (phase !== 'private' || !id) throw new StopError('The private machine is closed.')
          return containerCommand(id, command, timeoutMs, [], true)
        }),
      }
    }),
    release: () => serial(async () => {
      phase = 'closed'
      await stop()
    }),
  }
}
