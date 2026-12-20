import type { FileSystem } from 'nanocode-ts/bash'
import type { HostTools } from '../../agent.ts'

/** One disposable command workspace for one manager turn. Only stdout, stderr and an exit code return to the unit. */
export type Hand = {
  run(command: string): Promise<{ exit_code: number | null; output: string }>
  close(): Promise<void>
}
export type OpenHand = (tree: FileSystem.FileSystem, signal: AbortSignal) => Promise<Hand>

/** Open on the first command. Never attach a checkout to a builder, a subagent or a later turn. */
export function turnHand(kind: 'build' | 'program' | 'plan', open: OpenHand, tree: FileSystem.FileSystem, signal: AbortSignal) {
  let current: Promise<Hand> | undefined
  let tail = Promise.resolve()
  let count = 0
  let closed = false
  const check = () => {
    if (closed || signal.aborted) throw new Error('the hand turn ended')
  }
  const tools: HostTools = {}
  if (kind !== 'build') tools.run_hand = {
    definition: {
      name: 'run_hand',
      description: 'Run a diagnostic command in an offline container. The first call copies the current /repo to /work. Commands share only this scratch copy until the turn ends. No edits return. No setup. At most 12 calls of 60 seconds.',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'], additionalProperties: false },
    },
    async call(input, info) {
      check()
      if (info.subagent) throw new Error('only the manager can run a hand command')
      const command = (input as { command?: unknown } | null)?.command
      if (typeof command !== 'string' || !command.trim() || command.includes('\0') || command.length > 8192)
        throw new Error('a hand needs a command of 1 to 8192 characters')
      if (++count > 12) throw new Error('hand limit of 12 calls for this turn')
      const answer = tail.then(async () => {
        check()
        const hand = await (current ??= open(tree, signal))
        check()
        const result = await hand.run(command)
        check()
        return result
      })
      tail = answer.then(() => {}, () => {})
      return answer
    },
  }
  return {
    tools,
    async close() {
      if (closed) return
      closed = true
      await tail
      const hand = await current?.catch(() => undefined)
      await hand?.close()
    },
  }
}
