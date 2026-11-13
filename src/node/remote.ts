import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { StopError } from '../core/stop.ts'

const usage = `Usage: npm run remote -- <command> <number> [options]

Drives the Cloudflare Worker without the GitHub webhook.

Commands:
  start <pr>        Start a review run on the PR (--ship: on PASS, push the fixes to the PR branch and mark it ready;
                    --full: the full loop, also when triage allows the light loop)
  develop <issue>   Start a development run on the issue: its title and body are the ask (--base <branch>,
                    --hotfix, --full, --parallel <n>, as in npm run develop)
  resume <number>   Wake a paused run of the PR or issue now, for example after you answered its questions
  status <number>   Print the runs of the PR or issue
  report <number>   Print the report of the latest run

<pr>, <issue> and <number> are owner/repo#123, or a GitHub PR or issue URL.

Environment: FACTORY_URL and ADMIN_TOKEN, or the same keys in .secrets/cloudflare.env.`

const secretsFile = new URL('../../.secrets/cloudflare.env', import.meta.url)

export function parseTarget(text: string): { owner: string; repo: string; pr: number } {
  const match = /^(?:https:\/\/github\.com\/)?([\w.-]+)\/([\w.-]+)(?:#|\/pull\/|\/issues\/)(\d+)\/?$/.exec(text.trim())
  if (!match) throw new StopError(`${text} is not owner/repo#123 or a GitHub PR or issue URL`)
  return { owner: match[1]!, pr: Number(match[3]), repo: match[2]! }
}

function setting(name: string): string {
  const fromFile = existsSync(secretsFile)
    ? Object.fromEntries(
        readFileSync(secretsFile, 'utf8')
          .split('\n')
          .filter((line) => line.includes('='))
          .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
      )[name]
    : undefined
  const value = process.env[name] ?? fromFile
  if (!value) throw new StopError(`set ${name}, in the environment or in .secrets/cloudflare.env`)
  return value
}

async function main(): Promise<number> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      base: { type: 'string' },
      full: { type: 'boolean' },
      help: { short: 'h', type: 'boolean' },
      hotfix: { type: 'boolean' },
      parallel: { type: 'string' },
      ship: { type: 'boolean' },
    },
  })
  const [command, target] = positionals
  if (values.help || !command || !target) {
    console.log(usage)
    return values.help ? 0 : 2
  }
  const { owner, repo, pr } = parseTarget(target)
  const factory = setting('FACTORY_URL').replace(/\/$/, '')
  const url = `${factory}/runs/${owner}/${repo}/${pr}`
  const headers = { authorization: `Bearer ${setting('ADMIN_TOKEN')}`, 'content-type': 'application/json' }
  const develop = { base: values.base, full: values.full === true, hotfix: values.hotfix === true, parallel: values.parallel ? Number(values.parallel) : undefined }
  const requests: Record<string, () => Promise<Response>> = {
    develop: () => fetch(`${factory}/develop/${owner}/${repo}/${pr}`, { body: JSON.stringify(develop), headers, method: 'POST' }),
    report: () => fetch(`${url}/report`, { headers }),
    resume: () => fetch(`${url}/resume`, { headers, method: 'POST' }),
    start: () => fetch(url, { body: JSON.stringify({ full: values.full === true, ship: values.ship === true }), headers, method: 'POST' }),
    status: () => fetch(url, { headers }),
  }
  const send = requests[command]
  if (!send) throw new StopError(`unknown command ${command}\n\n${usage}`)
  const response = await send()
  console.log(await response.text())
  return response.ok ? 0 : 1
}

if (fileURLToPath(import.meta.url) === process.argv[1])
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof StopError ? `stop: ${error.message}` : error)
      process.exit(2)
    },
  )
