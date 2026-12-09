import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { campaignProblems, defaultCampaignParallel, defaultFeedMinutes, defaultTryBudget, parseCampaignConfig } from '../src/core/campaign-config.ts'
import { isProtected, parseRepoConfig, resolveRepoConfig, type RepoConfig } from '../src/core/checks.ts'
import { StopError } from '../src/core/stop.ts'

const source = '.agent-factory.json on main'

/** The example of section 3 of docs/specs/campaign-workflow.md. */
function specExample(): Record<string, unknown> {
  const spec = readFileSync(new URL('../docs/specs/campaign-workflow.md', import.meta.url), 'utf8')
  const section = spec.slice(spec.indexOf('## 3. '))
  const json = /```json\n([\s\S]*?)\n```/.exec(section)?.[1]
  assert.ok(json, 'section 3 has no JSON example')
  return (JSON.parse(json) as { campaign: Record<string, unknown> }).campaign
}

const example = {
  artifact: ['circuit/'],
  evaluator: ['eval/'],
  objective: { name: 'toffoli_x_qubits', goal: 'min', margin: 1 },
  gates: ['check:build', 'ci:test'],
  tiers: [
    { name: 'screen', command: 'python -m eval.quick {seed}' },
    { name: 'accept', command: 'python -m eval.shots {seed} --data {holdout}', repeats: 2, holdout: 'accept', queries: 50 },
  ],
}

const parse = (campaign: unknown) => parseRepoConfig(JSON.stringify({ stack: 'Python', campaign }), source).campaign
const campaign = (patch: Record<string, unknown>) => ({ ...example, ...patch })
const tier = (index: number, patch: Record<string, unknown>) => campaign({ tiers: example.tiers.map((item, at) => (at === index ? { ...item, ...patch } : item)) })

function rejects(value: unknown, key: string, problem: RegExp) {
  assert.throws(
    () => parse(value),
    (error: unknown) => {
      assert.ok(error instanceof StopError, String(error))
      assert.ok(error.message.startsWith(`${source}: ${key} `), error.message)
      assert.match(error.message, problem)
      return true
    },
  )
}

test('the example of section 3 in the spec parses, with normalized paths and defaults', () => {
  const written = specExample()
  const parsed = parse(written)
  assert.ok(parsed)
  assert.deepEqual(parsed.artifact, ['circuit'])
  assert.deepEqual(parsed.evaluator, ['eval'])
  assert.deepEqual(parsed.gates, ['check:build', 'ci:test'])
  assert.deepEqual(parsed.objective, written.objective)
  assert.deepEqual(parsed.constraints, written.constraints)
  assert.equal(parsed.tiers.at(0)?.repeats, 1)
  assert.deepEqual(parsed.tiers.at(-1), (written.tiers as unknown[]).at(-1))
  assert.deepEqual(parsed.reference, written.reference)
  assert.deepEqual(parsed.deliver, written.deliver)
  assert.deepEqual(parsed.machines, written.machines)
  assert.equal(parsed.parallel, defaultCampaignParallel)
  assert.deepEqual(parseCampaignConfig(written, source), parsed)
})

test('the parser fills in the defaults, so that later code reads one shape', () => {
  assert.deepEqual(parse(example), {
    artifact: ['circuit'],
    evaluator: ['eval'],
    objective: example.objective,
    constraints: [],
    gates: example.gates,
    tiers: [{ name: 'screen', command: 'python -m eval.quick {seed}', repeats: 1 }, example.tiers[1]],
    try_budget: defaultTryBudget,
    parallel: defaultCampaignParallel,
  })
  assert.equal(defaultTryBudget, 5)
  assert.equal(defaultCampaignParallel, 2)
  assert.deepEqual(parse(campaign({ reference: { feed: 'python -m board.best' } }))?.reference, { feed: 'python -m board.best', every_minutes: defaultFeedMinutes })
  assert.equal(defaultFeedMinutes, 60)
})

test('a config without campaign is the same as before, and research still parses', () => {
  const text = JSON.stringify({ stack: 'TypeScript', checks: { typecheck: 'npm run check' }, tests: null })
  const config = parseRepoConfig(text, source)
  assert.deepEqual(config, JSON.parse(text))
  assert.equal('campaign' in config, false)
  const research = {
    egress: ['export.arxiv.org'],
    holdout: 'research/holdout.json',
    lenses: { survey: ['literature'], skeptic: ['statistics'] },
    guides: 'research/guides',
    checklist: 'research/checklist.md',
    prereg_sections: ['Holdout'],
    commands: { known: 'k {prereg}', inject: 'i {prereg}', evaluate: 'e {prereg}', reproduce: 'r {prereg}' },
  }
  const both = parseRepoConfig(JSON.stringify({ stack: 'Python', research, campaign: example }), source)
  assert.deepEqual(both.research, research)
  assert.deepEqual(both.campaign?.artifact, ['circuit'])
})

test('campaign must be an object, and unknown keys are errors at each level', () => {
  rejects(null, 'campaign', /must be an object/)
  rejects([], 'campaign', /must be an object/)
  rejects(campaign({ screen: 'x' }), 'campaign.screen', /not a known key/)
  rejects(campaign({ objective: { ...example.objective, unit: 'qubits' } }), 'campaign.objective.unit', /not a known key/)
  rejects(tier(0, { seeds: 3 }), 'campaign.tiers[0].seeds', /not a known key/)
  rejects(campaign({ reference: { value: 1, source: 'x' } }), 'campaign.reference.source', /not a known key/)
  rejects(campaign({ deliver: { post: 'x' } }), 'campaign.deliver.post', /not a known key/)
  rejects(campaign({ machines: { gpu: { provider: 'p', type: 't', cost: 1 } } }), 'campaign.machines["gpu"].cost', /not a known key/)
  rejects(campaign({ timeouts: { shots: 1000 } }), 'campaign.timeouts.shots', /not a known key/)
})

test('artifact, evaluator and tools are relative paths that do not overlap', () => {
  for (const key of ['artifact', 'evaluator']) {
    rejects(campaign({ [key]: undefined }), `campaign.${key}`, /non-empty list of paths/)
    rejects(campaign({ [key]: [] }), `campaign.${key}`, /non-empty list of paths/)
    rejects(campaign({ [key]: ['/abs'] }), `campaign.${key}[0]`, /relative to the repository root/)
    rejects(campaign({ [key]: ['a/../..'] }), `campaign.${key}[0]`, /goes above the repository root/)
  }
  rejects(campaign({ evaluator: ['circuit'] }), 'campaign.evaluator[0]', /overlaps campaign.artifact: circuit/)
  rejects(campaign({ evaluator: ['ok', 'circuit/eval'] }), 'campaign.evaluator[1]', /overlaps campaign.artifact/)
  rejects(campaign({ evaluator: ['.'] }), 'campaign.evaluator[0]', /names the repository root/)
  rejects(campaign({ artifact: ['eval/circuit.py'] }), 'campaign.evaluator[0]', /overlaps campaign.artifact/)
  assert.deepEqual(parse(campaign({ artifact: ['circuit', 'evaluation'] }))?.artifact, ['circuit', 'evaluation'])
  assert.deepEqual(parse(campaign({ tools: ['tools/'] }))?.tools, ['tools'])
  rejects(campaign({ tools: [] }), 'campaign.tools', /non-empty list of paths/)
  rejects(campaign({ tools: ['circuit/tools'] }), 'campaign.tools[0]', /overlaps campaign.artifact/)
  rejects(campaign({ tools: ['.', 'x'] }), 'campaign.tools[0]', /names the repository root/)
  rejects(campaign({ tools: ['x', 'eval'] }), 'campaign.tools[1]', /overlaps campaign.evaluator/)
})

test('the objective has a name, a goal and a margin of 0 or more', () => {
  const objective = (patch: Record<string, unknown>) => campaign({ objective: { ...example.objective, ...patch } })
  rejects(campaign({ objective: undefined }), 'campaign.objective', /must be an object/)
  rejects(objective({ name: '' }), 'campaign.objective.name', /non-empty string/)
  rejects(objective({ goal: 'lower' }), 'campaign.objective.goal', /"min" or "max"/)
  rejects(objective({ margin: -1 }), 'campaign.objective.margin', /0 or more/)
  rejects(objective({ margin: '1' }), 'campaign.objective.margin', /finite number/)
  assert.equal(parse(objective({ goal: 'max', margin: 0 }))?.objective.margin, 0)
})

test('each constraint has a unique name and one of max and min', () => {
  assert.deepEqual(parse(campaign({ constraints: [{ name: 'fail_rate', max: 0.001 }, { name: 'depth', min: 2 }] }))?.constraints, [{ name: 'fail_rate', max: 0.001 }, { name: 'depth', min: 2 }])
  rejects(campaign({ constraints: {} }), 'campaign.constraints', /must be a list/)
  rejects(campaign({ constraints: [{ name: 'a' }] }), 'campaign.constraints[0]', /one of max and min/)
  rejects(campaign({ constraints: [{ name: 'a', max: 1, min: 0 }] }), 'campaign.constraints[0]', /one of max and min/)
  rejects(campaign({ constraints: [{ name: 'a', max: 'x' }] }), 'campaign.constraints[0].max', /finite number/)
  rejects(campaign({ constraints: [{ name: '', max: 1 }] }), 'campaign.constraints[0].name', /non-empty string/)
  rejects(campaign({ constraints: [{ name: 'a', max: 1 }, { name: 'a', min: 0 }] }), 'campaign.constraints[1].name', /repeats the constraint a/)
  rejects(campaign({ constraints: [{ name: 'toffoli_x_qubits', max: 1 }] }), 'campaign.constraints[0].name', /name of the objective/)
})

test('each gate is check:<name> or ci:<name>', () => {
  rejects(campaign({ gates: [] }), 'campaign.gates', /non-empty list/)
  rejects(campaign({ gates: undefined }), 'campaign.gates', /non-empty list/)
  rejects(campaign({ gates: ['check:build', 'tests'] }), 'campaign.gates[1]', /must be check:<name> or ci:<name>/)
  rejects(campaign({ gates: ['ci:'] }), 'campaign.gates[0]', /must be check:<name> or ci:<name>/)
})

test('the ladder has two or more tiers, and only the last tier has a holdout', () => {
  rejects(campaign({ tiers: [example.tiers[0]] }), 'campaign.tiers', /at least two tiers/)
  rejects(campaign({ tiers: undefined }), 'campaign.tiers', /at least two tiers/)
  rejects(tier(1, { name: 'screen' }), 'campaign.tiers[1].name', /repeats the tier screen/)
  rejects(tier(0, { name: 'a b' }), 'campaign.tiers[0].name', /letters, digits/)
  rejects(tier(0, { name: 'feed' }), 'campaign.tiers[0].name', /name of a command/)
  rejects(tier(0, { command: '' }), 'campaign.tiers[0].command', /non-empty string/)
  rejects(tier(0, { command: 'run {data}' }), 'campaign.tiers[0].command', /placeholder \{data\}, but only \{seed\} are permitted/)
  rejects(tier(0, { repeats: 0 }), 'campaign.tiers[0].repeats', /integer of 1 or more/)
  rejects(tier(0, { repeats: 1.5 }), 'campaign.tiers[0].repeats', /integer of 1 or more/)
  rejects(tier(0, { machine: '' }), 'campaign.tiers[0].machine', /non-empty string/)
  rejects(tier(0, { holdout: 'screen', queries: 5, command: 'run {holdout}' }), 'campaign.tiers[0].holdout', /only on the last tier/)
  rejects(tier(0, { command: 'run {holdout}' }), 'campaign.tiers[0].command', /has no holdout/)
  rejects(tier(0, { queries: 5 }), 'campaign.tiers[0].queries', /needs a holdout/)
  rejects(tier(1, { queries: undefined }), 'campaign.tiers[1].queries', /necessary with a holdout/)
  rejects(tier(1, { queries: 0 }), 'campaign.tiers[1].queries', /integer of 1 or more/)
  rejects(tier(1, { holdout: '../data' }), 'campaign.tiers[1].holdout', /letters, digits/)
  rejects(tier(1, { command: 'run {seed}' }), 'campaign.tiers[1].command', /must use the placeholder \{holdout\}/)
  // A shell variable is not a placeholder.
  assert.equal(parse(tier(0, { command: 'run ${HOME} {seed}' }))?.tiers[0]?.command, 'run ${HOME} {seed}')
  const plain = parse(tier(1, { holdout: undefined, queries: undefined, command: 'run {seed}' }))?.tiers[1]
  assert.deepEqual(plain, { name: 'accept', command: 'run {seed}', repeats: 2 })
})

test('the reference is a fixed value or a feed with an optional import', () => {
  assert.deepEqual(parse(campaign({ reference: { value: 12 } }))?.reference, { value: 12 })
  assert.deepEqual(parse(campaign({ reference: { feed: 'f', import: 'i {id}', every_minutes: 5 } }))?.reference, { feed: 'f', import: 'i {id}', every_minutes: 5 })
  rejects(campaign({ reference: {} }), 'campaign.reference', /a value or a feed/)
  rejects(campaign({ reference: { value: 1, feed: 'f' } }), 'campaign.reference.feed', /not permitted with a fixed value/)
  rejects(campaign({ reference: { value: 'x' } }), 'campaign.reference.value', /finite number/)
  rejects(campaign({ reference: { import: 'i {id}' } }), 'campaign.reference.import', /needs a feed/)
  rejects(campaign({ reference: { feed: 'f', import: 'i' } }), 'campaign.reference.import', /must use the placeholder \{id\}/)
  rejects(campaign({ reference: { feed: 'f {seed}' } }), 'campaign.reference.feed', /permits no placeholder/)
  rejects(campaign({ reference: { feed: 'f', every_minutes: 0 } }), 'campaign.reference.every_minutes', /integer of 1 or more/)
})

/** A machine in the shape of docs/specs/machines.md. */
const gpu = { provider: 'vast', type: 'RTX_4090', image: 'nvidia/cuda:12.9.1-devel-ubuntu24.04', max_usd_per_hour: 4 }

test('deliver, submit, machines and egress', () => {
  assert.deepEqual(parse(campaign({ deliver: { check: 'c' }, submit: 'standing' }))?.deliver, { check: 'c' })
  rejects(campaign({ deliver: {} }), 'campaign.deliver', /at least one of prepare, check and submit/)
  rejects(campaign({ deliver: { submit: '' } }), 'campaign.deliver.submit', /non-empty string/)
  rejects(campaign({ deliver: { submit: 'post {id}' } }), 'campaign.deliver.submit', /permits no placeholder/)
  rejects(campaign({ submit: true }), 'campaign.submit', /must be "standing"/)
  rejects(campaign({ machines: [] }), 'campaign.machines', /must be an object/)
  rejects(campaign({ machines: { 'g p u': { provider: 'p', type: 't' } } }), 'campaign.machines["g p u"]', /letters, digits/)
  rejects(campaign({ machines: { gpu: { type: 't' } } }), 'campaign.machines["gpu"].provider', /non-empty string/)
  rejects(campaign({ machines: { gpu: { ...gpu, expected_hours: 0 } } }), 'campaign.machines["gpu"].expected_hours', /more than 0/)
  rejects(campaign({ machines: { gpu: { ...gpu, provider: 'p' } } }), 'campaign.machines["gpu"].provider', /must be one of vast/)
  assert.deepEqual(parse(campaign({ egress: ['Board.Example.org'] }))?.egress, ['board.example.org'])
  rejects(campaign({ egress: ['https://board.example.org'] }), 'campaign.egress[0]', /host name only/)
  rejects(campaign({ egress: ['a.org', 'A.org'] }), 'campaign.egress[1]', /repeats the host a.org/)
})

test('budgets, parallel, deadline and timeouts', () => {
  const parsed = parse(campaign({ try_budget: 2.5, parallel: 4, budget: 300, deadline: '2026-12-31T00:00:00Z', timeouts: { screen: 60_000, accept: 600_000, feed: 1000 } }))
  assert.equal(parsed?.try_budget, 2.5)
  assert.equal(parsed?.parallel, 4)
  assert.equal(parsed?.budget, 300)
  assert.equal(parsed?.deadline, '2026-12-31T00:00:00Z')
  assert.deepEqual(parsed?.timeouts, { screen: 60_000, accept: 600_000, feed: 1000 })
  assert.equal(parse(campaign({ deadline: '2026-12-31' }))?.deadline, '2026-12-31')
  rejects(campaign({ try_budget: 0 }), 'campaign.try_budget', /more than 0/)
  rejects(campaign({ parallel: 0 }), 'campaign.parallel', /integer of 1 or more/)
  rejects(campaign({ parallel: 1.5 }), 'campaign.parallel', /integer of 1 or more/)
  rejects(campaign({ budget: -1 }), 'campaign.budget', /more than 0/)
  rejects(campaign({ deadline: 'Dec 31 2026' }), 'campaign.deadline', /ISO 8601/)
  rejects(campaign({ deadline: '2026-12-31T00:00:00' }), 'campaign.deadline', /ISO 8601/)
  rejects(campaign({ deadline: '2026-13-45' }), 'campaign.deadline', /ISO 8601/)
  rejects(campaign({ timeouts: { screen: 0 } }), 'campaign.timeouts.screen', /positive integer of milliseconds/)
})

const resolved = (patch: Record<string, unknown>, config: Partial<RepoConfig> = {}): RepoConfig =>
  resolveRepoConfig({ stack: 'Python', checks: { build: 'make' }, ...config }, parseRepoConfig(JSON.stringify({ campaign: campaign(patch) }), source))

test('campaignProblems resolves the gates and the tier machines from the resolved config', () => {
  assert.deepEqual(campaignProblems(resolved({ gates: ['check:build', 'ci:test'] }, { ci: { test: 'pytest' } })), [])
  assert.deepEqual(campaignProblems(resolved({ gates: ['check:lint', 'ci:test', 'check:toString'] })), [
    'campaign.gates[0] check:lint names no check of the repository config',
    'campaign.gates[1] ci:test names no ci command of the repository config',
    'campaign.gates[2] check:toString names no check of the repository config',
  ])
  const machines = { gpu }
  assert.deepEqual(campaignProblems(resolved({ gates: ['check:build'], machines, tiers: [{ ...example.tiers[0], machine: 'gpu' }, { ...example.tiers[1], machine: 'tpu' }] })), [
    'campaign.tiers[1].machine tpu is not a key of campaign.machines',
  ])
  assert.deepEqual(campaignProblems(resolved({ gates: ['check:build'], tiers: [{ ...example.tiers[0], machine: 'gpu' }, example.tiers[1]] })), [
    'campaign.tiers[0].machine gpu is not a key of campaign.machines',
  ])
  assert.deepEqual(campaignProblems({ stack: 'Python', checks: {} }), ['the config has no campaign field'])
})

test('no agent writes the evaluator: its paths are protected with the usual entries', () => {
  const config = resolved({ evaluator: ['eval/', 'score.py'] }, { protect: ['ci/'] })
  assert.equal(isProtected(config, '/eval'), true)
  assert.equal(isProtected(config, '/eval/'), true)
  assert.equal(isProtected(config, '/eval/quick.py'), true)
  assert.equal(isProtected(config, '/eval/data/x.csv'), true)
  assert.equal(isProtected(config, '/score.py'), true)
  assert.equal(isProtected(config, '/evaluation.py'), false)
  assert.equal(isProtected(config, '/src/eval/x.py'), false)
  assert.equal(isProtected(config, '/score.py.bak'), false)
  assert.equal(isProtected(config, '/circuit/main.py'), false)
  assert.equal(isProtected(config, '/.agent-factory.json'), true)
  assert.equal(isProtected(config, '/ci/check.sh'), true)
})
