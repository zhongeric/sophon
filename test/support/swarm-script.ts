/**
 * Scripted swarm turns with no model, and a job pool where each command passes. It imports no Node module, so that
 * swarm-scale.ts on Node and the Worker of swarm-objects-worker.js on Cloudflare use the same script.
 */
import type { Contracts } from 'nanocode-ts'
import type { AgentHost, AgentSpec, runTurn } from '../../src/core/agent.ts'
import type { JobPool, JobResult } from '../../src/core/overlay.ts'

/** What a scripted turn gets: the unit, the request and the prompt of the turn, the host tools of the unit, and its workspace. */
export type ScriptedTurn = {
  id: string
  /** task for the first turn of the unit, then turn-2, turn-3 and so on. */
  request: string
  prompt: string
  /** Calls a host tool of the unit, as its agent does. A refused call throws. */
  call(tool: string, input?: Record<string, unknown>): Promise<unknown>
  /** Writes a file in the workspace of the unit. The path is relative to the repository root. */
  write(path: string, content: string): Promise<void>
}

/**
 * Turns with the signature of runTurn that run `script` in place of a model. As in runTurn, the tool that ends the turn
 * writes its output under `turn.key`, and a recorded output returns at once.
 */
export function scriptedTurns(script: (turn: ScriptedTurn) => Promise<void>): typeof runTurn {
  return async <T>(
    host: AgentHost,
    spec: AgentSpec,
    prompt: string,
    tool: string,
    turn: { request: string; key: string; signal?: AbortSignal } = { request: 'task', key: `output:${spec.id}` },
  ): Promise<T> => {
    const recorded = host.ledger.get<T>(turn.key)
    if (recorded !== undefined) return recorded
    if (turn.signal?.aborted) throw new Error(`${spec.id}: the host stopped the turn`)
    // The script is the agent of the unit, not a subagent (SD14). The tools read only this field of the context.
    const context = { subagent: null } as unknown as Contracts.ToolCallContext
    await script({
      id: spec.id,
      request: turn.request,
      prompt,
      call: async (name, input = {}) => {
        const handler = spec.tools[name]
        if (!handler) throw new Error(`${spec.id} has no tool ${name}`)
        return handler.call(input, context)
      },
      write: async (path, content) => {
        await spec.workspace.write(`/repo/${path}`, content)
      },
    })
    const output = host.ledger.get<T>(turn.key)
    if (output === undefined) throw new Error(`${spec.id} did not call ${tool}`)
    return output
  }
}

const passed = (command: { name: string; command: string }): JobResult => ({ name: command.name, command: command.command, status: 'pass', exit_code: 0, output: '' })

/** A job pool that runs nothing: each command passes, and a script changes no file. */
export const passingPool: JobPool = {
  run: async (_layers, commands) => commands.map(passed),
  transform: async (_layers, command) => ({ result: passed(command), overlay: {} }),
}

const range = (count: number) => Array.from({ length: count }, (_, index) => index + 1)

/**
 * The script of a tree run: the root r starts `plans` plan units r.i, and each plan unit starts `builds` build units
 * r.i.j. A build unit writes src/pi/fj.ts and reports done. A manager waits while one of its units can still report,
 * and then reports done.
 */
export function treeScript(plans: number, builds: number): (turn: ScriptedTurn) => Promise<void> {
  const model = 'claude-opus-5-5'
  const oracle = { base: 'passes', commands: ['check:smoke'], files: [] }
  return async (turn) => {
    const [, plan, file] = turn.id.split('.')
    if (file !== undefined) {
      await turn.write(`src/p${plan}/f${file}.ts`, `export const f${file} = ${file}\n`)
      await turn.call('report', { status: 'done', summary: `wrote f${file}` })
      return
    }
    if (turn.request === 'task') {
      const units =
        plan === undefined
          ? range(plans).map((index) => ({ kind: 'plan', model, oracle, scope: [`src/p${index}`], task: `Write the files of src/p${index}.` }))
          : range(builds).map((index) => ({ kind: 'build', model, oracle, scope: [`src/p${plan}/f${index}.ts`], task: `Write src/p${plan}/f${index}.ts.` }))
      await turn.call('start', { frozen: [], units, ...(plan === undefined ? { oracle } : {}) })
      await turn.call('wait_reports')
      return
    }
    try {
      await turn.call('wait_reports')
    } catch {
      await turn.call('report', { status: 'done', summary: 'Each unit is done.', ...(plan === undefined ? { title: 'Write the files' } : {}) })
    }
  }
}

