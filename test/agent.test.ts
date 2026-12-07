import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { test } from 'node:test'
import { AgentRuntime, type Contracts } from 'nanocode-ts'
import { MemoryFileSystem } from 'nanocode-ts/bash'
import { openAgent, runTurn, submitOnce, TransportError, type AgentHost, type AgentSpec } from '../src/core/agent.ts'
import { systemClock } from '../src/core/clock.ts'
import { runLock, type Egress } from '../src/core/egress.ts'
import { callBudget } from '../src/core/planned-stop.ts'
import { StopError } from '../src/core/stop.ts'
import { usageOf } from '../src/core/usage.ts'
import { createWorkspace } from '../src/core/workspace.ts'
import { fileLedger } from '../src/node/ledger.ts'
import { sqliteStore } from '../src/node/platform.ts'
import { memoryArtifacts } from './support/artifacts.ts'
import { credentials, module } from './support/fixture.ts'
import { scriptedDispatch, webSearch, type Script, type Turn } from './support/scripted-model.ts'
import { tempDir, type TempOwner } from './support/temp.ts'

const submitNote: Contracts.HostTool = {
  name: 'submit_note',
  description: 'Submit the note one time.',
  parameters: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'], additionalProperties: false },
}

/** Two hosts on the same files, as a run and its resumed run. Each logs to `lines`, and each submit_note call counts. */
function resumeSetup(t: TempOwner) {
  const dir = tempDir(t, 'factory-agent-resume-')
  const lines: string[] = []
  let submits = 0
  const host = (dispatch: Contracts.RuntimeOptions['dispatch']): AgentHost => ({
    module,
    store: sqliteStore(join(dir, 'agents.sqlite'), join(dir, 'agents')),
    ledger: fileLedger(join(dir, 'state.json')),
    credentials,
    dispatch,
    log: (line) => lines.push(line),
  })
  const spec = async (on: AgentHost): Promise<AgentSpec> => ({
    id: 'note',
    provider: 'claude',
    model: 'claude-opus-5-5',
    instructions: 'Agent role: note',
    workspace: await createWorkspace({ repo: MemoryFileSystem.create(), review: {} }),
    tools: submitOnce(on, 'output:note', submitNote, async (input) => {
      submits++
      return input
    }),
  })
  const changed = () => lines.filter((line) => /prompt of turn/.test(line))
  return { host, spec, changed, lines, submits: () => submits }
}

test('a turn that failed on a model error asks again under a new request ID when the run resumes', async (t) => {
  const run = resumeSetup(t)
  const turns: Turn[] = []
  const scripted = scriptedDispatch((turn) => (turn.output === null ? { cell: "await tools.submit_note({ note: 'done' }); text('submitted')" } : { text: 'done' }), turns)
  let credit = false
  const dispatch: Contracts.RuntimeOptions['dispatch'] = async (...args) =>
    credit
      ? scripted(...args)
      : new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low' } }), {
          headers: { 'content-type': 'application/json' },
          status: 400,
        })

  const first = run.host(dispatch)
  await assert.rejects(runTurn(first, await run.spec(first), 'Write a note.', 'submit_note'), /note: turn failed/)
  assert.equal(turns.length, 0)

  credit = true
  const second = run.host(dispatch)
  assert.deepEqual(await runTurn(second, await run.spec(second), 'Write a note.', 'submit_note'), { note: 'done' })
  assert.ok(turns.length > 0)
  assert.match(turns[0]!.request, /Your last turn stopped with an error/)
  assert.equal(second.ledger.get('retries:note:task'), 1)
})

test('a turn that failed on the network waits and asks again in the same call, and another failure throws at once', async (t) => {
  const run = resumeSetup(t)
  const turns: Turn[] = []
  const scripted = scriptedDispatch((turn) => (turn.output === null ? { cell: "await tools.submit_note({ note: 'done' }); text('submitted')" } : { text: 'done' }), turns)
  let down = true
  const dispatch: Contracts.RuntimeOptions['dispatch'] = async (...args) => {
    if (down) throw new TypeError('fetch failed')
    return scripted(...args)
  }
  // The network comes back during the second wait.
  const slept: number[] = []
  const clock = { ...systemClock, sleep: async (ms: number) => void (down = slept.push(ms) < 2) }
  const host = { ...run.host(dispatch), clock, transportWaits: [5, 7, 11] }
  assert.deepEqual(await runTurn(host, await run.spec(host), 'Write a note.', 'submit_note'), { note: 'done' })
  assert.deepEqual(slept, [5, 7])
  assert.equal(host.ledger.get('retries:note:task'), 2)
  assert.match(turns[0]!.request, /Your last turn stopped with an error/)
  assert.equal(run.lines.filter((line) => /^note: turn failed: .*fetch failed.*; asks again in 0 s \(\d of 3\)$/.test(line)).length, 2)

  // When the waits run out, the error goes to the caller.
  const out = resumeSetup(t)
  const never = { ...out.host(async () => Promise.reject(new TypeError('fetch failed'))), clock: { ...systemClock, sleep: async () => {} }, transportWaits: [1] }
  await assert.rejects(runTurn(never, await out.spec(never), 'Write a note.', 'submit_note'), TransportError)

  // A model error does not pass with time, so it throws without a wait.
  const refused = resumeSetup(t)
  const credit = async () => new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low' } }), { headers: { 'content-type': 'application/json' }, status: 400 })
  const broke = { ...refused.host(credit), clock: { ...systemClock, sleep: async () => assert.fail('no wait') }, transportWaits: [1] }
  const error = await runTurn(broke, await refused.spec(broke), 'Write a note.', 'submit_note').catch((caught: unknown) => caught)
  assert.ok(error instanceof Error && !(error instanceof TransportError), String(error))
})

test('a turn that ends without its submit, also after the nudge, asks again under a new request ID, and the second such turn stops the run', async (t) => {
  const run = resumeSetup(t)
  const turns: Turn[] = []
  let submits = false
  const dispatch = scriptedDispatch((turn) => (submits && turn.output === null ? { cell: "await tools.submit_note({ note: 'done' }); text('submitted')" } : { text: 'done' }), turns)

  // The turn and its nudge end without the submit. A plain error lets the next attempt of the run ask again.
  const first = run.host(dispatch)
  const missed = await runTurn(first, await run.spec(first), 'Write a note.', 'submit_note').catch((error: unknown) => error)
  assert.ok(missed instanceof Error && !(missed instanceof StopError), String(missed))
  assert.match(missed.message, /note did not call submit_note$/)
  assert.equal(first.ledger.get('retries:note:task'), 1)

  // A replay of the journal would end the same way, so the next call asks under a new request ID.
  submits = true
  const asked = turns.length
  const second = run.host(dispatch)
  assert.deepEqual(await runTurn(second, await run.spec(second), 'Write a note.', 'submit_note'), { note: 'done' })
  assert.match(turns[asked]!.request, /Your last turn ended without a call to submit_note/)

  // Two such turns stop the run, so that D13 does not restart a run that ends the same way each time.
  const other = resumeSetup(t)
  const never = scriptedDispatch(() => ({ text: 'done' }), [])
  for (const expected of [/note did not call submit_note$/, /note did not call submit_note in 2 turns/]) {
    const host = other.host(never)
    const error = await runTurn(host, await other.spec(host), 'Write a note.', 'submit_note').catch((caught: unknown) => caught)
    assert.ok(error instanceof Error, String(error))
    assert.match(error.message, expected)
    assert.equal(error instanceof StopError, expected.source.includes('2 turns'))
  }
})

const changedLine = 'note: the prompt of turn task changed, so the turn continues with the prompt of its journal'

test('a resumed ask with a changed prompt drives the pending journal turn without a new request for its finished cell', async (t) => {
  const run = resumeSetup(t)
  // The submit cell, then a second cell, then the end of the turn.
  const script: Script = (turn) => {
    // The cell builds the word, so that only the cell output, not the cell code, has it.
    if (turn.output === null) return { cell: "await tools.submit_note({ note: 'done' }); text('sub' + 'mitted')" }
    return turn.output.includes('submitted') ? { cell: "text('checked')" } : { text: 'done' }
  }
  const firstTurns: Turn[] = []
  const scripted = scriptedDispatch(script, firstTurns)
  let held = () => {}
  const holding = new Promise<void>((resolve) => (held = resolve))
  let release = () => {}
  // The first run stops at its third model request, after both cells, as a host that crashed: the request ends only at release.
  const holdThird: Contracts.RuntimeOptions['dispatch'] = async (request, signal, timing) => {
    if (firstTurns.length < 2) return scripted(request, signal, timing)
    held()
    return new Promise<Response>((_resolve, reject) => (release = () => reject(new Error('the first host stopped'))))
  }
  const first = run.host(holdThird)
  const firstAgent = await openAgent(await run.spec(first), first)
  const stopped = firstAgent.ask('task', 'Write note A.').catch(() => null)
  await holding
  assert.equal(run.submits(), 1)

  const resumedTurns: Turn[] = []
  const second = run.host(scriptedDispatch(script, resumedTurns))
  const agent = await openAgent(await run.spec(second), second)
  try {
    const report = await agent.ask('task', 'Write note B.')
    assert.equal(report.status, 'completed')
    assert.deepEqual(second.ledger.get('report:note:task'), report)
  } finally {
    await agent.close()
    release()
    await stopped
    await firstAgent.close()
  }
  assert.deepEqual(second.ledger.get('output:note'), { note: 'done' })
  assert.equal(run.submits(), 1)
  assert.equal(firstTurns.length, 2)
  // One request after the resume: the held third request, with the output of the submit cell in its history.
  assert.equal(resumedTurns.length, 1)
  assert.match(resumedTurns[0]!.request, /submitted/)
  assert.doesNotMatch(resumedTurns[0]!.request, /abandoned: 1 submit_note/)
  assert.match(resumedTurns[0]!.request, /Write note A\./)
  assert.doesNotMatch(resumedTurns[0]!.request, /Write note B\./)
  assert.deepEqual(run.changed(), [changedLine])
})

test('a resumed ask with a changed prompt returns the report of the finished journal turn with no model request', async (t) => {
  const run = resumeSetup(t)
  const turns: Turn[] = []
  const dispatch = scriptedDispatch((turn) => (turn.output === null ? { cell: "await tools.submit_note({ note: 'done' }); text('submitted')" } : { text: 'done' }), turns)
  const first = run.host(dispatch)
  const firstAgent = await openAgent(await run.spec(first), first)
  const finished = await firstAgent.ask('task', 'Write note A.')
  await firstAgent.close()
  assert.equal(finished.status, 'completed')
  const requests = turns.length

  const second = run.host(dispatch)
  const agent = await openAgent(await run.spec(second), second)
  try {
    assert.deepEqual(await agent.ask('task', 'Write note B.'), finished)
  } finally {
    await agent.close()
  }
  assert.equal(turns.length, requests)
  assert.equal(run.submits(), 1)
  assert.deepEqual(run.changed(), [changedLine])
})

test('a resumed ask with a changed prompt still fails when the journal has no turn for the request ID', async (t) => {
  const run = resumeSetup(t)
  const dispatch = scriptedDispatch((turn) => (turn.output === null ? { cell: "await tools.submit_note({ note: 'done' }); text('submitted')" } : { text: 'done' }), [])
  const first = run.host(dispatch)
  const firstAgent = await openAgent(await run.spec(first), first)
  assert.equal((await firstAgent.ask('task', 'Write note A.')).status, 'completed')
  await firstAgent.close()

  // The submit of the resumed runtime gets a conflict from the journal, but its turn view is empty.
  const second: AgentHost = {
    ...run.host(dispatch),
    async instantiate(...args) {
      const runtime = await AgentRuntime.instantiate(...args)
      t.mock.method(runtime, 'turn', async () => null)
      return runtime
    },
  }
  const agent = await openAgent(await run.spec(second), second)
  try {
    await assert.rejects(agent.ask('task', 'Write note B.'), /note: turn task exists with another prompt/)
  } finally {
    await agent.close()
  }
  assert.deepEqual(run.changed(), [])
})

test('openAgent gives the runtime the model sockets of the credential, and none without them', async (t) => {
  const dir = tempDir(t, 'factory-agent-')
  const socket: NonNullable<Contracts.RuntimeOptions['socket']> = { open: async () => ({ status: 502, headers: [], text: async () => 'unused' }), admit: async () => {} }
  const seen: unknown[] = []
  for (const sockets of [true, false]) {
    const host: AgentHost = {
      module,
      store: sqliteStore(join(dir, `agents-${sockets}.sqlite`), join(dir, `agents-${sockets}`)),
      ledger: fileLedger(join(dir, `state-${sockets}.json`)),
      credentials: { claude: { ...credentials.claude!, ...(sockets ? { socket } : {}) } },
      log: () => {},
      async instantiate(...args) {
        const runtime = await AgentRuntime.instantiate(...args)
        const open = runtime.open.bind(runtime)
        t.mock.method(runtime, 'open', (config: Contracts.AgentConfiguration, options: Contracts.RuntimeOptions) => {
          seen.push(options.socket)
          return open(config, options)
        })
        return runtime
      },
    }
    const workspace = await createWorkspace({ repo: MemoryFileSystem.create(), review: {} })
    const agent = await openAgent({ id: 'note', provider: 'claude', model: 'claude-opus-5-5', instructions: 'Agent role: note', workspace, tools: {} }, host)
    await agent.close()
  }
  assert.deepEqual(seen, [socket, undefined])
})

/** A rejection of beforeTurn. */
class Refused extends Error {}

test('a rejected beforeTurn opens no agent, and a completed turn leaves the usage of the agent in the ledger', async (t) => {
  const dir = tempDir(t, 'factory-agent-')
  const turns: Turn[] = []
  const dispatch = scriptedDispatch((turn) => (turn.output === null ? { cell: "await tools.submit_note({ note: 'done' }); text('submitted')" } : { text: 'done' }), turns)
  const host: AgentHost = {
    module,
    store: sqliteStore(join(dir, 'agents.sqlite'), join(dir, 'agents')),
    ledger: fileLedger(join(dir, 'state.json')),
    credentials,
    dispatch,
    beforeTurn: async () => {
      throw new Refused('no turn now')
    },
    log: () => {},
  }
  const spec: AgentSpec = {
    id: 'note',
    provider: 'codex',
    model: 'gpt-5.5',
    instructions: 'Agent role: note',
    workspace: await createWorkspace({ repo: MemoryFileSystem.create(), review: {} }),
    tools: submitOnce(host, 'output:note', submitNote, async (input) => input),
  }

  await assert.rejects(runTurn(host, spec, 'Write a note.', 'submit_note'), Refused)
  assert.equal(turns.length, 0)
  assert.equal(host.ledger.get('session:note'), undefined)

  host.beforeTurn = async () => {}
  assert.deepEqual(await runTurn(host, spec, 'Write a note.', 'submit_note'), { note: 'done' })
  // Two model calls (the cell and the final text), each with input 8 and output 4.
  const tokens = { input: 16, cached: 0, cache_write: 0, output: 8 }
  assert.deepEqual(usageOf(host.ledger), { agents: [{ step: 'note', model: 'gpt-5.5', tokens }], total: tokens })
  assert.deepEqual(usageOf(fileLedger(join(dir, 'state.json'))).total, tokens)
})

test('beforeTurn also runs before the nudge turn, so a rejection after the first turn opens no nudge', async (t) => {
  const dir = tempDir(t, 'factory-agent-')
  const turns: Turn[] = []
  // The model ends each turn with a text and never calls the submit tool.
  const dispatch = scriptedDispatch(() => ({ text: 'done' }), turns)
  let checks = 0
  const host: AgentHost = {
    module,
    store: sqliteStore(join(dir, 'agents.sqlite'), join(dir, 'agents')),
    ledger: fileLedger(join(dir, 'state.json')),
    credentials,
    dispatch,
    beforeTurn: async () => {
      if (++checks > 1) throw new Refused('no turn now')
    },
    log: () => {},
  }
  const spec: AgentSpec = {
    id: 'note',
    provider: 'codex',
    model: 'gpt-5.5',
    instructions: 'Agent role: note',
    workspace: await createWorkspace({ repo: MemoryFileSystem.create(), review: {} }),
    tools: submitOnce(host, 'output:note', submitNote, async (input) => input),
  }

  await assert.rejects(runTurn(host, spec, 'Write a note.', 'submit_note'), Refused)
  assert.equal(checks, 2)
  assert.equal(turns.length, 1)
  assert.ok(!turns.some((turn) => /You ended the turn without calling/.test(turn.request)))
  assert.equal(host.ledger.get('retries:note:task'), undefined)
})

test('in a call with a time budget, a turn longer than the turn time of its spec logs a warning, and a short turn or a host without a budget logs none', async (t) => {
  const run = resumeSetup(t)
  const lines: string[] = []
  // Each model request moves the injected clock of the host 8 minutes forward.
  let offset = 0
  const clock = { ...systemClock, now: () => offset }
  const scripted = scriptedDispatch((turn) => (turn.output === null ? { cell: "await tools.submit_note({ note: 'done' }); text('submitted')" } : { text: 'done' }), [])
  const slow: Contracts.RuntimeOptions['dispatch'] = async (...args) => {
    offset += 8 * 60_000
    return scripted(...args)
  }
  const base = run.host(slow)
  const host: AgentHost = { ...base, ledger: callBudget(base.ledger, { budgetMs: Infinity, startedAt: 0, now: clock.now }), clock, log: (line) => lines.push(line) }
  assert.deepEqual(await runTurn(host, { ...(await run.spec(host)), turnMs: 7 * 60_000 }, 'Write a note.', 'submit_note'), { note: 'done' })
  assert.equal(lines.filter((line) => /warning/.test(line)).length, 1)
  assert.match(lines.find((line) => /warning/.test(line))!, /^note: warning: turn task took \d+ s, more than the turn time of 420 s$/)

  // A Node run has no call budget, so the same slow turn logs no warning.
  const node = resumeSetup(t)
  const nodeLines: string[] = []
  const unbudgeted: AgentHost = { ...node.host(slow), clock, log: (line) => nodeLines.push(line) }
  await runTurn(unbudgeted, { ...(await node.spec(unbudgeted)), turnMs: 7 * 60_000 }, 'Write a note.', 'submit_note')
  assert.deepEqual(nodeLines.filter((line) => /warning/.test(line)), [])

  const quick = resumeSetup(t)
  const quickLines: string[] = []
  const fast: AgentHost = { ...quick.host(scripted), log: (line) => quickLines.push(line) }
  await runTurn(fast, { ...(await quick.spec(fast)), turnMs: 7 * 60_000 }, 'Write a note.', 'submit_note')
  assert.deepEqual(quickLines.filter((line) => /warning/.test(line)), [])
})

const archive: Egress = { hosts: ['archive.example.org'], web_search: true }
const page = 'archive page'

/** A host with an EgressHost over an injected fetch that records each URL. Without `egress`, the host has no EgressHost. */
function egressSetup(t: TempOwner, script: Script, options: { egress?: boolean; lock?: string[] } = {}) {
  const dir = tempDir(t, 'factory-agent-egress-')
  const turns: Turn[] = []
  const fetched: string[] = []
  const artifacts = memoryArtifacts()
  const ledger = fileLedger(join(dir, 'state.json'))
  const injected = async (input: string | URL | Request): Promise<Response> => {
    fetched.push(input instanceof Request ? input.url : String(input))
    return new Response(page, { headers: { 'content-type': 'text/plain' } })
  }
  const host: AgentHost = {
    module,
    store: sqliteStore(join(dir, 'agents.sqlite'), join(dir, 'agents')),
    ledger,
    credentials,
    dispatch: scriptedDispatch(script, turns),
    log: () => {},
    ...(options.egress === false
      ? {}
      : { egress: { artifacts, secret: () => undefined, fetch: injected, ...(options.lock ? { lock: runLock(ledger, options.lock) } : {}) } }),
  }
  const spec = async (egress?: Egress): Promise<AgentSpec> => ({
    id: 'note',
    provider: 'claude',
    model: 'claude-opus-5-5',
    instructions: 'Agent role: note',
    workspace: await createWorkspace({ repo: MemoryFileSystem.create(), review: {} }),
    tools: submitOnce(host, 'output:note', submitNote, async (input) => input),
    ...(egress ? { egress } : {}),
  })
  return { host, spec, turns, fetched, artifacts }
}

test('an egress agent fetches an allowed URL in a cell, gets the body and the artifact ID, and has web search', async (t) => {
  const cell = [
    `const response = await fetch('https://archive.example.org/paper')`,
    `await tools.submit_note({ note: (await response.text()) + ' ' + response.headers.get('x-artifact-id') })`,
    `text('submitted')`,
  ].join('\n')
  const run = egressSetup(t, (turn) => (turn.output === null ? { cell } : { text: 'done' }))
  const output = await runTurn<{ note: string }>(run.host, await run.spec(archive), 'Read the paper.', 'submit_note')
  const id = createHash('sha256').update(page).digest('hex')
  assert.equal(output.note, `${page} ${id}`)
  assert.deepEqual(run.fetched, ['https://archive.example.org/paper'])
  assert.deepEqual((await run.artifacts.meta(id))?.source, { url: 'https://archive.example.org/paper', method: 'GET' })
  assert.match(run.turns[0]!.request, webSearch)
})

test('openAgent refuses an egress spec when the host has no EgressHost', async (t) => {
  const run = egressSetup(t, () => ({ text: 'done' }), { egress: false })
  await assert.rejects(openAgent(await run.spec(archive), run.host), /^Error: note: .*no egress/)
  assert.equal(run.host.ledger.get('session:note'), undefined)
  assert.equal(run.turns.length, 0)
})

test('openAgent allows web_search while the lock has a pending pattern: web search is outside the lock (RD9)', async (t) => {
  const run = egressSetup(t, () => ({ text: 'done' }), { lock: ['https://archive.example.org/holdout/'] })
  const agent = await openAgent(await run.spec(archive), run.host)
  await agent.close()
  assert.notEqual(run.host.ledger.get('session:note'), undefined)
})

test('an agent without egress is offline: the cell fetch fails, the request has no web search, the host fetch is never called', async (t) => {
  const cell = [
    `let note = 'FETCHED'`,
    `try { await fetch('https://archive.example.org/paper') } catch (error) { note = String(error) }`,
    `await tools.submit_note({ note })`,
    `text('submitted')`,
  ].join('\n')
  const run = egressSetup(t, (turn) => (turn.output === null ? { cell } : { text: 'done' }))
  const output = await runTurn<{ note: string }>(run.host, await run.spec(), 'Read the paper.', 'submit_note')
  assert.match(output.note, /network access is off for agents/)
  assert.deepEqual(run.fetched, [])
  assert.deepEqual(await run.artifacts.list(), [])
  assert.ok(run.turns.length > 0)
  for (const turn of run.turns) assert.doesNotMatch(turn.request, webSearch)
})
