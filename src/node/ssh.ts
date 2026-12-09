import { spawn } from 'node:child_process'
import { commandResult, execJobs, type Box } from '../core/box.ts'
import { quote } from '../core/checks.ts'

/** The address of a machine over SSH. `alias` names its host key, in place of the host and the port. */
export type SshTarget = { host: string; port: number; user: string; alias?: string }

/** The SSH identity of a run: its private key, and the file of the host keys that its machines gave. */
export type SshIdentity = { key: string; knownHosts: string }

/** Runs one command on the machine, with `stdin`, and gives its exit code (255 for an SSH failure) and the end of its output. */
export type SshRun = (remote: string, options: { stdin?: Uint8Array; timeoutMs: number }) => Promise<{ code: number; output: string }>

const outputTailChars = 20_000
/** The host ends an SSH command that the time limit on the machine did not end after this margin, for a lost connection. */
const graceMs = 30_000

/**
 * Runs commands with the ssh client of this machine. The first connection keeps the host key of the machine in the
 * file of the run, and a later connection refuses another key. BatchMode refuses a password prompt. The ssh config of
 * the user does not apply, so that no agent or port of this machine goes to the machine.
 */
export function sshRun(target: SshTarget, identity: SshIdentity): SshRun {
  const options = [
    ...(target.alias ? [['HostKeyAlias', target.alias]] : []),
    ['IdentitiesOnly', 'yes'],
    ['ForwardAgent', 'no'],
    ['ClearAllForwardings', 'yes'],
    ['BatchMode', 'yes'],
    ['StrictHostKeyChecking', 'accept-new'],
    ['UserKnownHostsFile', identity.knownHosts],
    ['ConnectTimeout', '20'],
    ['ServerAliveInterval', '30'],
    ['ServerAliveCountMax', '4'],
    ['LogLevel', 'ERROR'],
  ].flatMap(([name, value]) => ['-o', `${name}=${value}`])
  return (remote, { stdin, timeoutMs }) =>
    new Promise((resolve) => {
      const child = spawn('ssh', ['-F', '/dev/null', '-i', identity.key, ...options, '-p', String(target.port), `${target.user}@${target.host}`, remote], { stdio: ['pipe', 'pipe', 'pipe'] })
      let output = ''
      const collect = (chunk: Buffer) => {
        output = (output + chunk.toString()).slice(-outputTailChars)
      }
      child.stdout.on('data', collect)
      child.stderr.on('data', collect)
      const timer = setTimeout(() => {
        output += `\n[host] the SSH command did not end in ${timeoutMs + graceMs} ms`
        child.kill('SIGKILL')
      }, timeoutMs + graceMs)
      const end = (code: number) => {
        clearTimeout(timer)
        resolve({ code, output })
      }
      child.on('error', (error) => {
        output += `\n[host] ${error.message}`
        end(255)
      })
      child.on('close', (code) => end(code ?? 255))
      child.stdin.on('error', () => {})
      child.stdin.end(stdin ?? new Uint8Array())
    })
}

/**
 * A machine over SSH (docs/specs/machines.md): each command runs as the SSH user in `root`/`cwd`, with only the
 * environment that the call gives and the time limit of `timeout`. Jobs are the jobs of execJobs. With `user`, a job
 * runs as that user, who owns its directory, so that the job cannot read the files of the SSH user, for example the
 * process environment of the machine with its provider key (MG4).
 */
export function sshBox(run: SshRun, options: { root: string; user?: string }): Box {
  const exec: Box['exec'] = async (argv, { cwd, env, stdin, timeoutMs }) => {
    const dir = cwd === '' ? options.root : `${options.root}/${cwd}`
    const variables = Object.entries(env).map(([name, value]) => quote(`${name}=${value}`))
    const seconds = String(Math.ceil(timeoutMs / 1_000))
    const remote = [
      `mkdir -p -- ${quote(options.root)} && cd -- ${quote(dir)} &&`,
      'exec env -i',
      ...variables,
      'timeout -k 10',
      seconds,
      ...argv.map(quote),
    ].join(' ')
    const started = Date.now()
    const { code, output } = await run(remote, { timeoutMs, ...(stdin ? { stdin } : {}) })
    return commandResult(code, output, Date.now() - started, timeoutMs)
  }
  const jobs = execJobs(exec)
  const { user } = options
  return {
    async start() {},
    exec,
    ...jobs,
    async startJob(id, argv, jobOptions) {
      if (user === undefined) return jobs.startJob(id, argv, jobOptions)
      const owned = await exec(['chown', '-R', `${user}:${user}`, '--', '.'], { cwd: jobOptions.cwd, env: jobOptions.env, timeoutMs: 60_000 })
      if (owned.exit_code !== 0) throw new Error(`the chown of ${jobOptions.cwd} to ${user} failed: ${owned.output.slice(-2000)}`)
      return jobs.startJob(id, ['setpriv', `--reuid=${user}`, `--regid=${user}`, '--init-groups', '--', ...argv], jobOptions)
    },
  }
}
