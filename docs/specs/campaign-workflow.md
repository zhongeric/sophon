# Spec: the campaign workflow

Status: C0 is built (section 17). The rest is design.

This spec is the design of the layer above runs. [The autoresearch vision](autoresearch.md) gives the case, lessons,
criteria and terms. Its section 6 and the `AGENTS.md` design rules apply. New terms:

- **Candidate**: one artifact version in the archive, with tree, parent and scores.
- **Base**: the candidate that a step starts from.
- **Lineage**: a candidate with no parent, its children, their children, and so on.
- **Technique**: a script that makes one change from the artifact itself, so it can apply to a new base.
- **Step**: one operator action. **Try**: a step that agents do, with its own budget.
- **Screen tier**: the first tier, which agents can run. **Acceptance tier**: the last tier, which only the host runs.
- **Official check**: an outside evaluator, for example of a public board.

## 1. Principles

1. **The campaign is code.** The host selects each step with a formula and logs its inputs (SD1, RD1, CD1).
2. **Code first, also between runs.** Ladder, feed, replays, leases and delivery are jobs and host steps. Agents make
   ideas, techniques and tools, and look for evaluator holes (SD2).
3. **An agent cannot reach the evaluator of its work** (SD3, CD2).
4. **Tries are short**, with equal guideline budgets, compared by gain for each USD. Agents do better on short budgets
   (section 3 of the vision).
5. **Good work finishes** (CD10).
6. **No machine outlives its host** (CD6).
7. **The log is the truth.** Archive, scheduler state and report are views of the log (SD5).

## 2. The lifecycle

```
start ─▶ freeze the contract ─▶ the first reference and the first base
  ─▶ each wake: the host steps that are due ─▶ select steps ─▶ start each step as a step object
  ─▶ each report: a candidate goes up the ladder, and a result goes to the archive
  ─▶ delivery of the best accepted candidate: prepare, official check, /go, submit
  ─▶ the end: no new steps (section 7.3), and the steps that run finish
```

- The campaign object, a `UnitLogic` (`src/core/unit-host.ts`), holds log, archive and scheduler state.
- Each step is a child object that does its swarm run, jobs or lease and sends one report. The campaign never waits, so
  steps run in parallel (SD1). It wakes for reports, user answers, feeds and lease ends.
- The first base is the base commit tree. With a feed, the imported outside best is also a base (section 8).

## 3. The task contract

The contract is the `campaign` field of `.agent-factory.json` on the base branch of the target repository. At start, the
host records its hash and the evaluator file hash. The domain stays in the repository (RD6).

```json
{
  "campaign": {
    "artifact": ["circuit/"],
    "evaluator": ["eval/"],
    "objective": { "name": "toffoli_x_qubits", "goal": "min", "margin": 1 },
    "constraints": [{ "name": "fail_rate", "max": 0.001 }],
    "gates": ["check:build", "ci:test"],
    "tiers": [
      { "name": "screen", "command": "python -m eval.quick {seed}" },
      { "name": "shots", "command": "python -m eval.shots {seed}", "repeats": 3, "machine": "gpu" },
      { "name": "accept", "command": "python -m eval.shots {seed} --data {holdout}", "repeats": 2, "machine": "gpu", "holdout": "accept", "queries": 50 }
    ],
    "reference": { "feed": "python -m board.best", "import": "python -m board.fetch {id}", "every_minutes": 30 },
    "deliver": { "prepare": "python -m submit.nonce", "check": "python -m submit.check", "submit": "python -m submit.post" },
    "machines": { "gpu": { "provider": "<provider>", "type": "<offer>", "expected_hours": 2 } },
    "egress": ["ecdsa.fail"],
    "try_budget": 10,
    "budget": 300,
    "deadline": "2026-12-31T00:00:00Z"
  }
}
```

Fields with no default are necessary:

- `artifact`: paths that tries can write.
- `evaluator`: protected evaluator paths (section 5.2).
- `tools` (default none: no `tool` step): paths that `tool` tries write.
- `objective`: `name`, `goal` (`min` or `max`), `margin` (smallest gain that counts).
- `constraints` (default none): each a `name`, and `max` or `min`.
- `gates`: repository `check:<name>` or `ci:<name>` commands, as in a swarm oracle.
- `tiers`: two or more, lowest cost first, each with `name`, `command`, `repeats`, `machine` (section 5). Only the
  last has `holdout` and `queries`.
- `reference` (default: best accepted candidate): `value` (fixed score), or `feed`, `every_minutes`, `import`
  (section 8).
- `deliver` (default: no delivery): `prepare`, `check`, `submit`, each optional (section 10).
- `submit` (default none): `"standing"` submits with no `/go` (CD7).
- `machines` (default: job pool only): machine kinds (section 9).
- `egress` (default none): origins for `feed`, `import`, `check`, `submit`, as in a research config.
- `try_budget` (default 5): USD of one try, a guideline (CD10).
- `parallel` (default 2): steps at the same time.
- `budget`, `deadline` (default none): guidelines (section 7.3). `--budget` replaces `budget`. `deadline`: a date, or a
  time with a zone.
- `timeouts` (default 30 minutes): command timeouts in ms, by tier or command name.

The last non-empty output line of a command is a JSON object, as in a research config:

- Tier, with `{seed}` and `{holdout}`: `{"objective": <value>, "constraints": {"<name>": <value>}}`
- `feed`: `{"best": <number>, "id": "<id>", "at": "<ISO 8601 time>"}`
- `import` (with `{id}`, paths in `artifact`) and `prepare`: `{"outputs": {"<path>": "<sha256 hex>"}}`
- `check`: `{"accepted": <boolean>, "objective": <number>, "reason": "<text>"}`
- `submit`: `{"receipt": "<text>"}`

- A value is a number, or `{"failures": <n>, "trials": <n>}` for a rate. Its shape sets its noise model (section 5.1).
- `{seed}`: a random integer that the host makes and records. No agent gives a seed.
- `{holdout}`: quoted path of the tier holdout in the job checkout (section 5.4).
- `prepare`, `check` and `submit` run on the delivery candidate tree.
- A non-zero exit, a timeout, or a last line of another shape fails the command.

## 4. The archive

The archive is in the campaign object ledger, one key for each record, so a change does a small constant count of puts
(`messages.ts`). Blobs and artifacts hold bulk data, by ID.

```ts
type Value = number | { failures: number; trials: number }

type Candidate = {
  id: string // 'c1', 'c2', ...
  parent: string | null // null for the base commit and for an import
  reference: number // the index of the reference at the start of its step
  overlay: string // the blob ID of its overlay on the base commit
  step: string
  techniques: string[]
  tiers: Record<string, TierResult> // by tier name
  state: 'new' | 'failed' | 'screened' | 'refused' | 'accepted' | 'held' | 'stale' | 'delivered'
  transfers: boolean | null // criterion 5.1.5 of the vision
  notes: string[] // artifact IDs: the summary of its try, the findings of the skeptic, the prior work that it used
}

type TierResult = {
  runs: { seed: number; machine: string; job: string; values: Record<string, Value> }[]
  estimate: Record<string, number>
  bound: Record<string, number> | null // the acceptance tier only
  passed: boolean
}

type Technique = { id: string; source: string; script: string; tries: { base: string; candidate: string | null; gain: number | null }[] }
type Reference = { index: number; best: number; id: string | null; at: number; candidate: string | null } // candidate: the import
type Step = {
  id: string
  operator: string // section 6
  base: string | null
  selection: { p: number; gain: number; life: number; cost: number } // the terms of section 7.1
  state: 'running' | 'done' | 'failed' | 'cancelled'
  usd: number
}

type Lease = { id: string; machine: string; started: number; ends: number; ended: number | null; idle_seconds: number; usd: number }
```

- `new`: no gate ran. `screened`: a lower tier passed it. Sections 5 and 7.2 give the other states.
- Failed and refused candidates stay, with notes.
- Agents get an archive summary of limited size: best candidate of each lineage, last 20 failed tries with reasons,
  techniques with transfer counts.

## 5. The evaluator ladder

### 5.1 Tiers and noise

- Gates run first, as a swarm oracle on the candidate tree. Failure gives `failed`.
- Tiers then run in sequence, each `repeats` times (default 1) with new seeds, on its `machine` or in the job pool.
- Each value gets an estimate and a bound:
  - Number, one repeat: the number is both (no noise).
  - Number, two or more repeats: the mean, and a one-sided Student t bound.
  - Rate: summed failures over summed trials, and a one-sided Clopper–Pearson bound.

### 5.2 The evaluator layer

- A tier job layers base commit, candidate overlay, then the frozen `evaluator` files. A later layer wins
  (`job-keys.ts`), so a candidate cannot change its evaluator.
- A contract or evaluator change is a new version. It needs a reason and a `user` question, rule `decision` (D11).

### 5.3 Pass rules

A value beats another when lower for goal `min`, higher for `max`.

- **Lower tier**: constraint estimates on the correct side, and the objective estimate beats the parent estimate at that
  tier by the margin (CD9). With no parent, only constraints. A parent with no tier result gets a run too.
- **Acceptance tier**: only when the estimate at the tier below beats the reference by the margin. Two runs, each with
  its repeats and new seeds, on two machines of its kind. Each must pass alone (criterion 5.1.3 of the vision).
- A run passes when each bound at level 1 − 0.05/k is on the correct side. For `min`: objective upper bound at most
  reference minus margin. k: candidates tested at the acceptance tier against the same reference, this one included
  (Bonferroni, CG13).
- Pass: `accepted`. Failure: `refused`. Both keep scores.

### 5.4 The holdout

- `holdout` names a data set that the user puts in the host data directory, outside the repository (on Node:
  `holdouts/<name>/` in the campaign directory). Only job checkouts of its tier get a copy.
- Each tier job counts one query. A kept result does not count: it gives no new information.
- At `queries`, a `user` question, rule `capability`: raise the limit, or stop acceptance. The report gives the count.

### 5.5 The skeptic and the transfer tag

- After acceptance, a skeptic in a new session reads the change, contract and tier outputs for an evaluator hole
  (criterion 5.1.4).
- Each finding needs evidence at a real line of a file or artifact (`findings.ts`). A finding with evidence gives `held`
  and a `user` question, rule `decision`.
- When the candidate has a technique (CD4), the host replays it at the screen tier on at most 3 other bases. `transfers`
  is true when one replay gives a gain (criterion 5.1.5).

## 6. Operators

- `idea`: a try on the base tree, one idea as its ask (section 6.1) → candidate, or failed step with notes.
- `replay`: a job, the technique script on a new base, then gates → candidate.
- `promote`: jobs of the next tier → scores.
- `import`: feed, then `import` (section 8) → reference, and candidate with no parent.
- `propose`: two or more generators on two model families, as in research stage 2 → ideas with expected gain, cost, kill
  criterion and transfer estimate.
- `survey`: one research surveyor, with the contract egress → prior work artifacts, for ideas and credits.
- `distill`: a try that writes the script of an accepted candidate in `.technique/` → technique, when its script makes
  the gain again (CD4).
- `tool`: a try with the `tools` paths as scope → tools layer for next tries.
- `skeptic`: one agent (section 5.5) → findings.
- `deliver`: `prepare`, `check`, `/go`, `submit` (section 10) → delivered candidate, or refusal.

- Only tries, `propose`, `survey` and `skeptic` use agents.
- The host removes duplicate ideas by text and data, as in research stage 2. `idea` takes the idea of highest value.
- A new technique passes when its script, on the parent of its source, passes the gates with screen estimates less than
  the margin apart.
- A failed `replay` can cause an `idea` with the technique notes.

### 6.1 A try

- A swarm run with its own run ID. Layers: tools layer, base overlay. Root scope: `artifact`. Root oracle: `gates`.
- Try units can call `run_screen`: the screen tier on the unit tree with a host seed, which gives values and estimate.
  No other tier is a tool.
- No G6 budget. At `try_budget`, the root gets one message with the spend, and the try continues (CD10). At two times
  `try_budget`, a notice. The user can end the try: `npm run campaign -- cancel <step>`.
- The root union goes to the archive as a candidate, not a PR, with the root summary as first note.

## 7. The scheduler

### 7.1 Selection

At each wake, while fewer than `parallel` steps run and no stop applies (section 7.3), the scheduler starts the possible
step of highest `P × G × L / C`:

- **P**, chance of a gain: Thompson sampling from a Beta posterior, prior Beta(1, 1), of earlier steps of the operator
  on the lineage. Success: a pass at the next tier. A replay uses its technique record.
- **G**, expected gain: mean gain of earlier operator successes. Before the first: the margin, or the proposal estimate.
- **L**, part of the gain with value at delivery, 0 to 1: interval between reference moves over the expected time of
  step and delivery, at most 1. Fixed reference: 1.
- **C**, expected USD cost: mean real cost of earlier operator steps (before the first: `try_budget`), plus machine cost
  of its tiers.
- `promote`, `replay` and `import` are low-cost jobs, so they usually have the highest value (principle 2).
- At least 20% of tries go to lineages other than the best (CG4). At most 20% of spend goes to `tool` steps (CG1).
- Successive halving: the second tier tests at most 8 candidates of the current reference, each next tier at most half
  as many as the tier before, at least 1. Best estimates first.
- The log records each selection with the terms of the 5 best steps. Draws use the campaign seed, so a log replay gives
  the same selections.

### 7.2 A move of the reference

1. The scheduler selects no more steps from an older base.
2. The host cancels a running try whose base does not beat the new reference by more than its expected gain.
3. Accepted candidates that do not beat the new reference by the margin become `stale`.
4. The scheduler adds a `replay` of each technique on the new base.

### 7.3 The stop

A stop ends only the start of new steps. Running steps finish, and their candidates go up the ladder and to delivery
(CD10).

- **Deadline**: a notice. When no step runs, the campaign ends.
- **Budget**: a notice. When no step runs, the host asks the user to raise the budget (recommended: to two times the
  spend) or end the campaign (D11, rule `spend`).
- **Low value**: when `P × G × L` of the best step stays less than 10% of the margin for 10 selections in a row, the
  host asks the user if the campaign continues. Recommended: stop (D11, rule `spend`, CG5).

## 8. The reference feed

- `reference.value` gives a fixed reference. With no `reference`, it is the acceptance tier estimate of the best
  accepted candidate.
- `feed` runs each `every_minutes` (default 60) as a sweep fetch: on a box, with `AGENT_FACTORY_EGRESS` and the `egress`
  origins.
- A new `id` with a better `best` is a move. The host logs a new reference and starts section 7.2.
- `import {id}` adds the files as a candidate with no parent, for the ladder and later tries.
- After 3 failed feeds in a row, the host posts a notice and keeps the last reference.
- Scout (R4 of the research workflow) can use the same feed steps.

## 9. Leases and cost

- `machines` names machine kinds: `provider`, `type`, `expected_hours` (for cost estimates). A platform adapter for each
  provider gets, polls and releases machines. Provider keys are host secrets.
- **A lease ends by itself (CD6).** At start, the provider gets an end time 30 minutes later, and the machine a shutdown
  timer for that time. While a lease job runs, the host moves the end time later every 10 minutes.
- The host releases a lease when its last job ends. A lease past `expected_hours` gets one notice.
- **vast.ai** (CD11) has no end time of its own, so:
  - The instance label holds the end time, for example `af-lease <campaign> end=<epoch s>`. A new label moves it.
  - Each minute, a watchdog on the machine reads the label through the vast.ai API with the container instance key, as
    `deploy/autohunt.sh` of the ECDSA.fail notebook does. After the end time, it destroys the instance.
  - At each start, the host destroys campaign instances past their end time.
  - Jobs run as a user that cannot read the instance key (CG14).
- A lease machine runs only jobs, pulled with blobs by hash (section 8.2 of the swarm spec). No secret, no other
  network. It writes job outputs and its `Lease` record to the archive.
- `MACHINE_PRICES` gives USD for each hour of each instance type, as `MODEL_PRICES` does for models (CD5). Spend is
  model plus machine cost, compared with the budget only before a new step.
- With a budget, a machine kind with no price fails the preflight, as a model does.

## 10. Delivery

```
best accepted candidate ─▶ prepare (on a lease) ─▶ official check ─▶ /go ─▶ submit ─▶ receipt in the log
```

- Candidate: the best accepted candidate that beats the current reference by the margin, with no open skeptic finding.
- `prepare` makes files that the submission needs, for example a nonce, on the machine kind of the last tier.
- `check` sends the candidate to the official evaluator, one time. A refusal gives `refused` with its reason.
- Only a `/go` from an allowed login starts `submit`, also with standing answers. `"submit": "standing"` removes the
  `/go` (CD7). A `/go` is not a D11 question.
- The `/go` request gives candidate, scores, margin, and credits: prior work in its step notes (lesson 8 of the vision).
- The host submits one time for each candidate, also across restarts (`postOnce`), and logs the receipt.
- The host pushes each delivered candidate tree to the branch `campaign/<campaign>/<candidate>`.

## 11. The host and the user

- **Start.** `npm run campaign -- --repo <path> [--base <branch>] [--budget <usd>]`. `--campaign <id>` resumes. `status`
  and `report` read. `import --branch <branch>` adds a candidate from a person or another run.
- **Platform (CD8).** Later, a Cloudflare Durable Object (`UnitLogicObject`) hosts the same logic, with its alarm as
  `wakeAt`.
- **Preflight (D17).** At each start and restart, one small request checks Docker, egress origins and each provider key.
  Credentials that can ask a person for input fail, for example `--claude-plan` or a signing key with a passphrase.
- **Restarts (D13).** A supervisor, for example systemd, restarts the host. The campaign continues from its log.
- **Manual steps.** The host counts each person action: answer, `/go`, resume, import, new contract version.

## 12. Measurements

Each measure of section 5.2 of the vision is a view of the log:

- **Verified margin over the reference, over time**: best accepted candidate and reference at each time.
- **Verified gain for each dollar and each hour**: gains of accepted candidates over parents, over spend and hours.
- **Time to the first verified gain**: start to first accepted candidate.
- **Cycle time**: each reference move to the first accepted candidate that beats it.
- **Precision**: accepted candidates that a later check (official check, rerun) confirms, over all checked.
- **Staleness**: USD of cancelled steps and stale candidates, over all USD.
- **Transfer of techniques, and the life of tools**: bases and gains of technique replays, tries that used each tool.
- **Manual steps and waste**: the count of section 11, lease idle seconds and USD.
- **Spend against the guidelines**: spend of each try over `try_budget`, campaign spend over `budget`.
- **Replay of the campaign from its log**: a test replays the log and compares selections.

## 13. Replay benchmarks

- A benchmark gives a start date, the corpus of that date (a repository commit and a snapshot of the egress origins),
  and a timeline of reference moves, each with time, score and files.
- `scripts/replay.ts` runs a campaign on a simulated `Clock`. The feed reads the timeline at clock time. `import` gives
  the recorded files.
- Score: margin over the recorded best at each time, and section 12 measurements.
- Scripted turns test the engine, as `scripts/scale.ts` does. Models measure agent-factory (CG10).
- Web search is off, because it can reach later data (RD9). The egress gives only the snapshot.
- First timelines: the ECDSA.fail board, and the modded-nanogpt speedrun records.

## 14. Fit with the code

### 14.1 Reuse

Sections 2 to 11 name most reused code. Also: `swarm()`, `localHost`, `research-commands.ts`, the compute meter of
`usage.ts`, `questions.ts`, artifacts, and the research skeptic role.

### 14.2 Changes

- `usage.ts`: `MACHINE_PRICES`, and machine cost in the Usage section and campaign spend (CD5). Research reports get it
  too.
- `checks.ts`: the `campaign` field (section 3).
- For section 6.1: a try base (`layers`), root scope and root oracle in `SwarmInput` (`swarm.ts`, `swarm/run.ts`),
  `run_screen` (`swarm/`), and the try `deliver` (`swarm.ts`, `swarm/services.ts`). Today the root starts on the base
  commit, with the whole repository as scope.

### 14.3 New code

- `src/core/ladder.ts`: tier last-line parse, estimates, bounds, pass rules.
- `src/core/workflows/campaign.ts`, `src/core/workflows/campaign/`: campaign and step objects, archive, scheduler, feed,
  leases, delivery.
- `src/node/campaign.ts`: the CLI. `src/node/leases.ts`: machine provider adapters.
- `agents/campaign/`: guides of the try root, `propose`, `distill`, skeptic.
- `scripts/replay.ts`.

## 15. Decisions

- **CD1**. *Host or agent selects steps?* The host, with the formula of section 7, as in SD1. Agents give ideas.
- **CD2**. *Evaluator in or over the candidate tree?* Over it, frozen and protected (section 5.2).
- **CD3**. *Official evaluator or our own last tier for acceptance?* Our own, with a corrected bound (section 5.3). The
  official check comes only before submission and measures precision.
- **CD4**. *Technique as diff or script?* A script that reads the artifact (section 6). A replay is a job, not an agent
  (SD2, lesson 4 of the vision).
- **CD5**. *Budget for models only, or one cost?* One cost: models plus machines (section 9).
- **CD6**. *Who ends a lease?* The lease itself, when the host stops (section 9), never during a job of a live host.
- **CD7**. *Submission by the host, or by the user?* The user, with a `/go` (section 10), as principle 4 of the
  development workflow. `"submit": "standing"` on the base branch is standing permission, as `merge` is.
- **CD8**. *Cloudflare first, or Node on a server?* Node, on a server that does not sleep, because tries on Cloudflare
  wait for the exit of S2. A `UnitLogic` moves to Cloudflare later with no logic change.
- **CD9**. *Lower tier passes on a bound, or on an estimate?* An estimate, because a strict bound at a low-cost tier
  loses real gains. Only the acceptance tier uses a corrected bound.
- **CD10**. *Budget that stops work, or a guideline?* A guideline, as D23: finished good work has more value than an
  exact budget. Budget and deadline stop only new steps (section 7.3).
- **CD11**. *First lease provider: a cloud with its own end time, or vast.ai?* vast.ai: consumer GPUs for less than
  other clouds, billed by the second, and the ECDSA.fail notebook rents there (`deploy/cluster.sh`).

## 16. Gaps

Answers are defaults.

- **CG1**. *Tools or direct tries (vision question 1)?* At most 20% of spend on `tool` steps (section 7.1). C4 measures
  the share.
- **CG2**. *Technique value on a new base before a try (question 2)?* A Beta posterior from its transfer record. Screen
  tier replays are jobs, so each technique replays on each new base.
- **CG3**. *Acceptance tier with an outside, rate-limited official evaluator (question 3)?* CD3.
- **CG4**. *Diversity (question 4)?* Thompson sampling, 20% of tries off the best lineage, successive halving (section
  7.1).
- **CG5**. *Campaign stop (question 5)?* Section 7.3 (CD10).
- **CG6**. *Campaigns that share an archive (question 6)?* None. A person can copy a technique script.
- **CG7**. *Tasks with no hard evaluator?* They stay in the research workflow. A later phase adds tournaments and
  skeptics as tiers.
- **CG8**. *One objective or more?* One, with constraints. An archive of Pareto fronts comes later.
- **CG9**. *Reruns on Node without leases?* The two acceptance runs use two pool slots on one machine, as the report
  says.
- **CG10**. *Time in a replay with models?* Real time, on a timeline window, for example 7 days. Scripted replays use
  the simulated clock.
- **CG11**. *Holdout with `--host-machine`?* Commands can read each machine file, so the report says that the holdout
  lock does not bind them, as in RG1.
- **CG12**. *Feed on Cloudflare?* Waits for RG11, as the sweep does. Until then, a campaign with a feed runs on Node.
- **CG13**. *Correction for many tries?* Bonferroni over tries against one reference. It accepts fewer real gains than
  other methods. Alpha-investing or a reusable holdout comes later.
- **CG14**. *vast.ai instance key on a lease machine?* The key can change and destroy its own instance. Jobs run as a
  user that cannot read it. C2.1 checks what else it can do.

## 17. Build plan

One PR for each step. Node first.

- **C0**. Exit: each part has tests. A research run with scan boxes reports its machine cost in USD.
  - C0.1: `MACHINE_PRICES`, machine cost in the Usage section.
  - C0.2: `src/core/ladder.ts` (sections 5.1 and 5.3).
  - C0.3: the `campaign` field, its checks, protection of `evaluator` paths.
- **C1**: no agents, no feed. Exit: the ladder refuses the ECDSA.fail candidate of section 1 of the vision against
  880,540,172, as the official evaluator did.
  - C1.1: the campaign object on `localHost`, archive records, step objects, `npm run campaign`.
  - C1.2: the ladder (section 5).
  - C1.3: `import --branch`, and the report with the measurements that C1 can give.
- **C2**. Exit: a nonce search on a lease runs past `expected_hours` to its end. In a second search, a host kill ends
  the lease in 30 minutes, the report gives the waste, and a new host continues. `submit` waits for the `/go`.
  - C2.1: lease record, vast.ai adapter, label end time, watchdog.
  - C2.2: jobs on a lease, pulled with blobs by hash.
  - C2.3: delivery (section 10).
  - C2.4: the host on a server: preflight (section 11), systemd unit.
- **C3**. Exit: a scripted replay of the December ECDSA.fail board gives the time from each move to an accepted replay.
  - C3.1: feed and `import` as sweep fetches, reference records.
  - C3.2: move steps (section 7.2), `replay` of techniques that a person adds.
  - C3.3: `scripts/replay.ts` with scripted turns (section 13).
- **C4**. Exit: a campaign on a fixed target runs 24 hours with no person, gets verified gains with 0 manual steps, and
  a log replay gives the same selections.
  - C4.1: tries: section 14.2, `run_screen`.
  - C4.2: `propose`, `survey`, guides in `agents/campaign/`.
  - C4.3: `distill`, technique check.
  - C4.4: skeptic, transfer tag.
  - C4.5: scheduler (section 7), `tool` steps.
- **C5**. Exit: a replay with models of 7 days of the ECDSA.fail board, with the measurements of section 12.
  - C5.1: a Durable Object for the campaign object, `npm run remote -- campaign`, status comment, inbox (D21). Tries on
    Cloudflare wait for the exit of S2.
  - C5.2: replay benchmarks with models (section 13).
