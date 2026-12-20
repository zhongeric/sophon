/** The texts that the agents of a swarm run read: the tool definitions, /review/unit.md, the prompts of the turns, and the log lines (S2.5). */
import type { Contracts } from 'nanocode-ts'
import type { RepoConfig } from '../../checks.ts'
import { questionsSchema } from '../../questions.ts'
import { unitInputSchema, type Unit } from '../../units.ts'
import { formatUsd } from '../../usage.ts'
import { programDir, type ChildReport, type Prompts, type ToolName, type UnitRecord, type UnitSummary } from './types.ts'

const strings = { type: 'array', items: { type: 'string' } }
const unitRef = { type: 'string', description: 'The ID of one of your units, for example r.2' }
const noInput = { type: 'object', properties: {}, additionalProperties: false }
const resolutions = {
  type: 'array',
  description: 'Answer review findings when retrying a refused call. Give the reason and, for a fix, the new location and an exact code quote.',
  items: {
    type: 'object',
    properties: {
      id: { type: 'string' }, status: { type: 'string', enum: ['fixed', 'skipped'] }, reason: { type: 'string' },
      location: { type: 'string' }, evidence: { type: 'string' },
    },
    required: ['id', 'status', 'reason'],
    additionalProperties: false,
  },
}

const reportQuestions = {
  ...questionsSchema,
  items: {
    ...questionsSchema.items,
    properties: {
      ...questionsSchema.items.properties,
      level: { ...questionsSchema.items.properties.level, description: 'D11: user only for a choice that only the user can make (its rule). Your manager answers a run question.' },
    },
  },
}

const toolDefinitions: Record<ToolName, Contracts.HostTool> = {
  start: {
    name: 'start',
    description:
      'Start units as your children. The host checks the rails of each unit, and runs each oracle on the start tree of the unit to compare it with its base value. It refuses the call and lists each problem when one fails. ' +
      'The first start of a plan unit freezes the files that it wrote: give them in frozen. After it, the plan writes only these files, in a draft, and gives them a new version with interfaces. The first start of the root also gives the root oracle.',
    parameters: {
      type: 'object',
      properties: {
        units: { type: 'array', items: unitInputSchema },
        resolutions,
        frozen: { ...strings, description: 'A plan unit, at its first start: each file that you wrote in /repo for your units, relative to the repository root' },
        oracle: { ...unitInputSchema.properties.oracle, description: 'The root only, at its first start: the checks that show that the whole change works' },
      },
      required: ['units'],
      additionalProperties: false,
    },
  },
  message: {
    name: 'message',
    description: 'Give one of your units a new turn with your text. A unit that runs gets the text when its turn ends.',
    parameters: { type: 'object', properties: { unit: unitRef, text: { type: 'string' } }, required: ['unit', 'text'], additionalProperties: false },
  },
  replace: {
    name: 'replace',
    description:
      'Stop one of your units and its children, and start a new unit in its place: the same kind, scope and oracle, with a new ID. ' +
      'Give a model or a task to change them. With keep, a build unit starts from the changes of the unit that it replaces.',
    parameters: {
      type: 'object',
      properties: { unit: unitRef, model: { type: 'string' }, task: { type: 'string' }, keep: { type: 'boolean' } },
      required: ['unit', 'keep'],
      additionalProperties: false,
    },
  },
  cancel: {
    name: 'cancel',
    description: 'Stop one of your units and its children. Their changes do not go into your union.',
    parameters: { type: 'object', properties: { unit: unitRef }, required: ['unit'], additionalProperties: false },
  },
  answer: {
    name: 'answer',
    description: 'Answer the run questions of the last report of one of your units. The unit gets a new turn with the answers. The host asks the user each user question.',
    parameters: {
      type: 'object',
      properties: {
        unit: unitRef,
        answers: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, answer: { type: 'string' } }, required: ['id', 'answer'], additionalProperties: false } },
      },
      required: ['unit', 'answers'],
      additionalProperties: false,
    },
  },
  interfaces: {
    name: 'interfaces',
    description:
      'Give a new version of the files that you froze. After your first start, your writes to these files go to a draft that only you read. This tool makes the draft the new version for your units. ' +
      'Each unit that reported done runs its oracle again on it. A failure comes to you as a failed report of that unit. The host refuses the call when the draft changes nothing.',
    parameters: { type: 'object', properties: { reason: { type: 'string', description: 'Why the frozen files change' }, resolutions }, required: ['reason'], additionalProperties: false },
  },
  wait_reports: {
    name: 'wait_reports',
    description: 'End this turn. The host starts your next turn with the reports of your units, at most one time in each minute, or with a message.',
    parameters: noInput,
  },
  report: {
    name: 'report',
    description:
      'End this turn and send your result to your manager. With done, the host first runs your oracle: on your changes, or for a manager on the union of the changes of its units. It refuses the report while the oracle fails. ' +
      'With blocked, give the questions that you need answered. With failed, give the reason in summary. The root gives the title of the PR with done.',
    parameters: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['done', 'failed', 'blocked'] },
        summary: { type: 'string', description: 'What you did, or why you failed or are blocked' },
        questions: reportQuestions,
        resolutions,
        title: { type: 'string', description: 'The root only, with done: the title of the PR, as the recent commit titles of the repository write it' },
      },
      required: ['status', 'summary'],
      additionalProperties: false,
    },
  },
  run_oracle: {
    name: 'run_oracle',
    description: 'Run the oracle of your unit on its start tree with your changes. It gives the name, the status, and the start and the end of the output of each command.',
    parameters: noInput,
  },
  run_program: {
    name: 'run_program',
    description:
      'Run your script on each shard, then your oracle, and get the failed shards in one report. Each run starts from the base tree with the frozen files and your files in .program/. ' +
      'The command runs at the repository root, and {files} gets the files of the shard. The host keeps only the changes of the script to the files of each shard. ' +
      'With mode shard, the oracle runs on each shard, with the files of the shard in {files}. With mode unit, it runs one time on the output of all shards, and a shard fails when the output of a failed command names one of its files. ' +
      'After the run, /repo shows its output. The host refuses a run while one of your units is not cancelled.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'For example: node .program/codemod.mjs {files}' },
        shards: { type: 'array', items: strings, description: 'Lists of files in your scope, relative to the repository root. Each file is in one shard' },
        mode: { type: 'string', enum: ['shard', 'unit'] },
        resolutions,
      },
      required: ['command', 'shards', 'mode'],
      additionalProperties: false,
    },
  },
}

const summaryText = (summary: UnitSummary) => {
  const spend = summary.missingUsage ? 'unknown (missing usage)' : summary.usd === undefined ? 'no price' : formatUsd(summary.usd)
  return `${summary.units} units: ${summary.states.map(([state, count]) => `${count} ${state}`).join(', ')}; spend ${spend}${summary.questions > 0 ? `; ${summary.questions} open user questions` : ''}`
}

/** The oracle commands of the config, for the agents that write oracles. */
function oracleCommandList(config: RepoConfig): string {
  const command = (check: RepoConfig['checks'][string]) => (typeof check === 'string' ? check : check.command)
  return [
    ...Object.entries(config.checks).map(([name, check]) => `check:${name}  ${command(check)}`),
    ...Object.entries(config.ci ?? {}).map(([name, check]) => `ci:${name}  ${command(check)}`),
    ...(config.tests ? [`tests  ${config.tests.command} (on the files of the oracle)`] : []),
  ].join('\n')
}

function unitText(record: UnitRecord): string {
  const { unit, manager } = record
  const write = { plan: 'you can write before your first start (after it, only your frozen files, with interfaces)', program: 'your script can change', build: 'you can write' }[unit.kind]
  return [
    `# Unit ${unit.id}`,
    '',
    unit.task,
    '',
    `- Your scope, the only files that ${write}: ${unit.scope.join(', ')}`,
    `- Your oracle: ${unit.oracle.commands.join(', ')}${unit.oracle.files.length > 0 ? `, on ${unit.oracle.files.join(', ')}` : ''}`,
    `- Your manager: ${manager?.id ?? 'none'}. You can read the files that it froze, and cannot change them: ${manager?.frozen.join(', ') || 'none'}`,
    ...(manager?.kind === 'program' ? [`- Your scope starts with the output of the script of ${manager.id}. It did not pass the oracle of the program.`] : []),
    ...(manager ? ['', `## The task of ${manager.id}`, '', manager.task] : []),
  ].join('\n')
}

function firstPrompt(record: UnitRecord, allowedModels: string[]): string {
  const { unit } = record
  const models = `- The models for units: ${allowedModels.join(', ')}`
  if (record.parent === null)
    return [
      'Plan and direct this swarm run. Nobody has planned or written code yet.',
      '',
      '- The ask: /review/ask.md',
      '- The repository: /repo, at the base commit. Before your first start, write here only the files that the units share.',
      '- The oracle commands: /review/oracle-commands.txt',
      models,
      '',
      'Call start with the root oracle, the files that you froze and your units, then call wait_reports. Later turns give you the reports of your units. When the work is done, call report with done and the title of the PR.',
    ].join('\n')
  const head = [`Do your ${unit.kind} unit ${unit.id} of this swarm run.`, '', '- Your unit: /review/unit.md', '- The ask: /review/ask.md']
  if (unit.kind === 'plan')
    return [
      ...head,
      '- The repository: /repo. Before your first start, write in your scope only the files that your units share.',
      '- The oracle commands: /review/oracle-commands.txt',
      models,
      '',
      'Call start with the files that you froze and your units, then call wait_reports. When your units are done, call report.',
    ].join('\n')
  if (unit.kind === 'program')
    return [
      ...head,
      `- The repository: /repo, with the frozen files and the output of your last run. You can write only in /repo/${programDir}/.`,
      '- The oracle commands: /review/oracle-commands.txt',
      models,
      '',
      `Write your script in /repo/${programDir}/. Use run_program to run it on your shards. Start build units for the failed shards, then call wait_reports. When the work is done, call report.`,
    ].join('\n')
  return [...head, '', 'Edit the files of your scope in /repo. Call report when the unit is ready.'].join('\n')
}

function reportLines({ child, report }: ChildReport): string[] {
  return [
    `- ${child.id} (${child.kind}, ${child.model}, ${child.scope.join(', ')}): ${report.status}. ${report.summary}`,
    ...report.questions.map(
      (question) =>
        `  - ${question.id} (${question.level}): ${question.question} Options: ${question.options.join(' | ')}. Recommendation: ${question.recommendation}.${question.level === 'user' ? ' The host asks the user.' : ''}`,
    ),
  ]
}

function nextPrompt(record: UnitRecord, reports: ChildReport[]): string {
  const end = record.unit.kind !== 'build' ? 'Direct your units, then call wait_reports, or call report.' : 'Then call report.'
  return [
    ...(record.inbox.length > 0 ? ['## Messages', '', ...record.inbox.map((text) => `- ${text}`), ''] : []),
    ...(reports.length > 0 ? ['## Reports of your units', '', ...reports.flatMap(reportLines), ''] : []),
    end,
  ].join('\n')
}

/** The log line of a tool call that changes the tree or tells a result, so that a person can follow the run. */
function callLine(name: string, input: Record<string, unknown>, result: unknown): string | null {
  const output = result as Record<string, unknown>
  if (name === 'start') return `started ${(output.started as Pick<Unit, 'id' | 'kind'>[]).map((unit) => `${unit.id} (${unit.kind})`).join(', ')}`
  if (name === 'report') return `reported ${String(input.status)}`
  if (name === 'run_program') return `script run ${String(output.run)}: ${String(output.passed)} of ${String(output.shards)} shards passed`
  if (name === 'run_oracle') return `run_oracle ${(result as { status: string }[]).some((each) => each.status === 'fail') ? 'fails' : 'passes'}`
  if (name === 'replace') return `replaced ${String(output.replaced)} with ${String(output.started)}`
  if (name === 'cancel') return `cancelled ${String(output.cancelled)}`
  if (name === 'message') return `sent a message to ${String(output.sent)}`
  if (name === 'answer') return `answered ${String(input.unit)}`
  if (name === 'interfaces') return `interfaces version ${String(output.version)}: ${(output.files as string[]).join(', ')}`
  return null
}

export const prompts: Prompts = { toolDefinitions, unitText, firstPrompt, nextPrompt, oracleCommandList, summaryText, callLine }
