# Spec: the campaign workflow

Status: C0 is built: machine prices, the ladder bounds and pass rules, and the `campaign` config. The rest is a
design (section 17).

The design of the layer above runs. [The autoresearch vision](autoresearch.md) gives the case, the criteria and the
terms. `AGENTS.md` and section 6 of the vision hold. New terms:

- **Candidate**: one version of the artifact in the archive, with its tree, parent and scores.
- **Base**: the candidate that a step starts from.
- **Lineage**: a candidate with no parent, its children, their children, and so on.
- **Technique**: a script that makes one change from the artifact, so it can apply to a new base.
- **Step**: one action of an operator. **Try**: a step that agents do.
- **Screen tier**: the first tier, which agents can run. **Acceptance tier**: the last tier, which only the host runs.
- **Official check**: an outside evaluator, for example of a public board.

## 1. Principles

1. **The campaign is code.** A host formula selects each step (SD1, RD1, CD1).
2. **Code first, also between runs** (SD2). Agents only make ideas, techniques and tools, and look for evaluator
   holes.
3. **Tries are short**, with equal budgets, and the host compares them by gain for each USD (section 3 of the vision).
4. **No agent reaches its evaluator** (CD2), **a budget stops only new steps** (CD10), and **no lease stays after its
   host stops** (CD6).
5. **The log is the truth** (SD5). A replay of the log gives the same selections.

## 2. The lifecycle

```
start ─▶ freeze the contract ─▶ first reference and base
  ─▶ each wake: due host steps ─▶ select and start steps
  ─▶ each report: the ladder, then the archive
  ─▶ delivery of the best accepted candidate
  ─▶ the end (section 7.3)
```

- One campaign object, a `UnitLogic` (`src/core/unit-host.ts`), holds the log, the archive and the scheduler state.
- Each step is a child object that does its swarm run, jobs or lease, and sends one report (SD1).
- The campaign object wakes for a report, a user answer, the next feed and each lease end.
- The first base is the base commit tree, and with a feed also the import of the outside best (section 8).

## 3. The task contract

The contract is the `campaign` field of `.agent-factory.json` on the base branch. The host records its hash and the
evaluator files hash at the start. The domain stays in the repository (RD6).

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
    "machines": { "gpu": { "provider": "vast", "type": "RTX_4090", "gpus": 8, "count": 2, "image": "nvidia/cuda:12.9.1-devel-ubuntu24.04", "disk_gb": 80, "max_usd_per_hour": 4, "expected_hours": 2 } },
    "egress": ["ecdsa.fail"],
    "try_budget": 10,
    "budget": 300,
    "deadline": "2026-12-31T00:00:00Z"
  }
}
```

Fields:

- Necessary: `artifact` (paths that tries can write), `evaluator` (section 5.2), `objective`, `gates` and
  `tiers` (two or more).
- `objective.margin` is the smallest gain that counts. A constraint has a `max` or a `min`.
- `gates` are `check:<name>` or `ci:<name>`, as in a swarm oracle.
- `tiers` go from the lowest cost. Only the last tier has `holdout` and `queries`.
- `tools`: paths that `tool` tries write. With none, there is no `tool` step.
- `reference`: `value` (fixed), or `feed`, `every_minutes` and `import` (section 8). Default: the best accepted
  candidate.
- `deliver`: `prepare`, `check` and `submit`, each optional (section 10).
- `submit`: `"standing"` submits with no `/go` (CD7).
- `machines`: the kinds of machine, in the shape of the [machines spec](machines.md) (section 9). Default: the job
  pool only.
- `egress`: origins for `feed`, `import`, `check` and `submit`, as in a research config.
- `try_budget` (default 5 USD), `budget` and `deadline` (a date, or a time with a zone) are guidelines (CD10).
  `--budget` replaces `budget`.
- `parallel` (default 2): steps that run at the same time. `timeouts` (default 30 minutes): ms by tier or command.

As in a research config, the last line of a command output that is not empty is a JSON object:

- A tier, with `{seed}` and `{holdout}`: `{"objective": <value>, "constraints": {"<name>": <value>}}`. A value is a
  number, or `{"failures": <n>, "trials": <n>}` for a rate. The shape gives the noise model (section 5.1).
- `feed`: `{"best": <number>, "id": "<id>", "at": "<ISO 8601 time>"}`.
- `import {id}`: `{"outputs": {"<path>": "<sha256 hex>"}}`, each path in `artifact`.
- `prepare`: `{"outputs": {"<path>": "<sha256 hex>"}}`.
- `check`: `{"accepted": <boolean>, "objective": <number>, "reason": "<text>"}`.
- `submit`: `{"receipt": "<text>"}`.

Also:

- `{seed}` is a random integer that the host makes and records. No agent gives a seed.
- `{holdout}` is the quoted path of the tier holdout in the job checkout (section 5.4).
- `prepare`, `check` and `submit` run on the delivery candidate tree.
- A non-zero exit, a timeout or a bad last line fails the command.

## 4. The archive

The archive is in the campaign ledger, one key for each record, so a change does few puts (`messages.ts`). Bulk data
goes to blobs and artifacts. Records:

- **Candidate**: `id`, `parent` (null for the base commit and an import), `reference` index, `overlay` blob,
  `step`, `techniques`, `tiers`, `state`, `transfers`, and `notes` (artifacts: try summary, findings, prior work).
- **Tier result**: `runs` (seed, machine, job, values), `estimate`, `bound` (acceptance tier only), `passed`.
- **Technique**: `source`, `script`, and `tries` (base, candidate, gain).
- **Reference**: `index`, `best`, `id`, `at`, and the `candidate` of its import.
- **Step**: `operator`, `base`, the `selection` terms of section 7.1, `state` (`running`, `done`, `failed`,
  `cancelled`), `usd`.
- **Lease**: `machine`, `started`, `ends`, `ended`, `idle_seconds`, `usd`.

Candidate states:

- `new`: no gate ran. `failed`: a gate failed. `screened`: a lower tier passed it. `refused`: a tier refused it.
- `accepted`: the acceptance tier passed it. `held`: a skeptic finding waits for the user. `stale`: section 7.2.
  `delivered`: section 10.
- Failed and refused candidates stay, with their notes.

Agents get an archive summary of limited size: the best candidate of each lineage, the last 20 failed tries with
reasons, and each technique with its transfer count.

## 5. The evaluator ladder

### 5.1 Tiers and noise

- The gates run first, as a swarm oracle. A failed gate gives `failed`.
- Then each tier runs its command `repeats` times (default 1) with new seeds, on its `machine` or in the job pool.
  Each value gets an estimate and a bound:
  - A number, one repeat: the number for both. It has no noise.
  - A number, two or more repeats: the mean, and a one-sided Student t bound.
  - A rate: the sum of failures over the sum of trials, and a one-sided Clopper–Pearson bound.

### 5.2 The evaluator layer

- Each tier job layers the base commit, the candidate overlay, then the frozen `evaluator` files. A later layer wins
  (`job-keys.ts`), so a candidate cannot change its evaluator.
- A change of the contract or the evaluator files is a new version, with a reason and a `user` question with rule
  `decision` (D11).

### 5.3 Pass rules

"Beats" means lower for `min`, higher for `max`.

- A lower tier passes a candidate when each constraint estimate is on the correct side, and the objective estimate
  beats the parent estimate at that tier by the margin (CD9). With no parent, only the constraints apply. A parent with
  no result at the tier gets the tier too.
- The acceptance tier runs only when the estimate at the tier below beats the reference by the margin.
- It runs two times, with new seeds, on two machines of its kind. Each run must pass alone (criterion 5.1.3 of
  the vision).
- A run passes when each bound at the level 1 − 0.05/k is on the correct side. For `min`, the upper bound of the
  objective is at most the reference minus the margin.
- k is the count of candidates that the acceptance tier tested against the same reference, this one included
  (Bonferroni, CG13).
- A pass gives `accepted`, a failure `refused`.

### 5.4 The holdout

- `holdout` names a data set that the user puts in the host data directory, outside the repository. On Node:
  `holdouts/<name>/` in the campaign directory.
- Only the job checkouts of its tier get a copy. Agents and other jobs never get it.
- Each tier job counts one query. A kept result does not count.
- At `queries`, a `user` question with rule `capability` asks to raise the limit or stop the acceptance.

### 5.5 The skeptic and the transfer tag

- After acceptance, a skeptic in a new session looks for a hole in the evaluator (criterion 5.1.4).
- A finding with evidence at a real line (`findings.ts`) gives `held` and a `user` question with rule `decision`.
- When the candidate has a technique (CD4), the host replays it at the screen tier on at most 3 other bases.
  `transfers` is true when one replay gives a gain (criterion 5.1.5).

## 6. Operators

- `idea`: a try on the base tree, with the idea of highest value as its ask. Gives a candidate, or notes.
- `replay`: a job: a technique script on a new base, then the gates. Gives a candidate. A failure can lead to an
  `idea` with the technique notes.
- `promote`: the jobs of the next tier. Gives scores.
- `import`: the feed, then `import` (section 8). Gives a reference, and a candidate with no parent.
- `propose`: generators on two model families, as in stage 2 of the research workflow, with no duplicates. Gives
  ideas, each with expected gain, cost, kill criterion and transfer estimate.
- `survey`: a research surveyor, with the contract egress. Gives prior work, for ideas and credits.
- `distill`: a try that writes the script of an accepted candidate in `.technique/`. The host runs it on the parent
  of its source, and accepts it when the gates pass and the two screen estimates differ by less than the margin.
- `tool`: a try with the `tools` paths as its scope. Gives a tools layer for the next tries.
- `skeptic`: one agent (section 5.5). Gives findings.
- `deliver`: section 10.

### 6.1 A try

- A swarm run with its own run ID. Layers: the tools layer and the base overlay. Root scope: `artifact`. Root oracle:
  `gates`.
- Units can call `run_screen`: the screen tier on the unit tree, with a host seed. No other tier is a tool.
- The run has no G6 budget. At `try_budget`, the root gets one message with the spend, and the try continues (CD10).
  At two times `try_budget`, the host posts a notice, and the user can end the try with
  `npm run campaign -- cancel <step>`.
- The root union goes to the archive as a candidate, not to a PR, with the root summary as its first note.

## 7. The scheduler

### 7.1 Selection

At each wake, while fewer than `parallel` steps run and no stop of section 7.3 applies, the scheduler starts the
possible step with the highest value `P × G × L / C`:

- **P**, the chance of a gain: a Thompson draw from a Beta posterior (prior Beta(1, 1)) of earlier steps of the
  operator on the lineage, or of the technique of a replay. A success is a pass at the next tier.
- **G**, the expected gain: the mean gain of earlier successes of the operator. Before the first: the margin, or the
  proposal estimate.
- **L**, the part of the gain with value at delivery: the interval between reference moves over the expected time of
  the step and delivery, at most 1.
- **C**, the expected USD: the mean real cost of earlier steps of the operator (first: `try_budget`), plus tier
  machine cost.

Also:

- `promote`, `replay` and `import` are low-cost jobs, so they usually win.
- At least 20% of tries go to lineages other than the best (CG4). At most 20% of spend goes to `tool` steps (CG1).
- Successive halving: the second tier tests at most 8 candidates of the current reference, and each next tier at most
  half as many, at least 1. The best estimates go first.
- The log gets each selection with the terms of the 5 best steps. The draws use the campaign seed.

### 7.2 A move of the reference

1. The scheduler selects no more steps from an older base.
2. The host cancels a running try that cannot give a gain: its base does not beat the new reference by more than its
   expected gain.
3. Accepted candidates that do not beat the new reference by the margin get `stale`.
4. The scheduler adds a `replay` of each technique on the new base.

### 7.3 The stop

A stop ends only new steps. Running steps, their ladder and delivery finish (CD10).

- Deadline: a notice. When no step runs, the campaign ends.
- Budget: a notice. When no step runs, the host asks the user to end the campaign or raise the budget (recommended:
  two times the spend; D11, rule `spend`).
- When `P × G × L` of the best step is under 10% of the margin for 10 selections in a row, the host asks the user if
  the campaign continues, and recommends a stop (D11, rule `spend`).

## 8. The reference feed

- With `reference.value`, the reference is fixed. With no `reference`, it is the acceptance tier estimate of the
  best accepted candidate.
- `feed` runs each `every_minutes` (default 60) as a sweep fetch, with the `egress` origins.
- A new `id` with a better `best` is a move. The host logs a new reference and starts the steps of section 7.2.
- With `import`, the host runs `import {id}` and adds the files as a candidate with no parent. The ladder scores it,
  and next tries can start from it.
- After 3 failed feeds in a row, the host posts a notice, and the campaign continues on the last reference.
- Scout (R4 of the research workflow) can use these steps.

## 9. Leases and cost

- Leases are the lease pools of the [machines spec](machines.md), which research runs also use: a tier job on a
  machine of `machines` runs on the pool of that kind, and the other jobs run on the job pool. A GPU tier is a tier of
  its own, with its repeats on different leases (section 6.8 there).
- **A lease ends by itself (CD6).** While a lease job runs, the host moves the end time later each 10 minutes.
- A lease ends after its last job. Past `expected_hours`, it gets one notice.
- **vast.ai** (CD11) has no end time, so:
  - The instance label holds the end time, for example `af-lease <run> <machine> end=<epoch s>`.
  - Each minute, a watchdog on the machine reads the label with the instance key that vast.ai gives the container,
    as `deploy/autohunt.sh` of the ECDSA.fail notebook does. After the end time, it destroys the instance.
  - At each start, the host destroys each lease with a past end time.
  - Jobs run as a user that cannot read the instance key (CG14).
- A lease machine runs only jobs. It gets their inputs from the host, with no secret.
- A lease writes its job outputs, seconds, idle seconds and USD to the archive.
- `MACHINE_PRICES` gives USD for each hour of each instance type (CD5). With a budget, a machine kind with no price
  fails the preflight, as a model does.
- Campaign spend is model cost plus machine cost. The host compares it with the budget only before a new step.

## 10. Delivery

```
best accepted candidate ─▶ prepare (on a lease) ─▶ official check ─▶ /go ─▶ submit ─▶ receipt in the log
```

- The delivery candidate is the best accepted candidate that beats the current reference by the margin.
- `prepare` makes the files that the submission needs, for example a nonce, on the machine kind of the last tier.
- `check` sends the candidate to the official evaluator one time. A refusal gives `refused`, with its reason.
- `submit` starts only at a `/go` from an allowed login, or with `"submit": "standing"` (CD7).
- The `/go` request gives the candidate, scores, margin and credits: the prior work in its notes (lesson 8 of the
  vision).
- The host submits one time for each candidate, also across a restart (`postOnce`). The receipt goes to the log.
- The host pushes each delivered candidate tree to the branch `campaign/<campaign>/<candidate>`.

## 11. The host and the user

- **Start.** `npm run campaign -- --repo <path> [--base <branch>] [--budget <usd>]`. `--campaign <id>` resumes.
  `status` and `report` read a campaign. `import --branch <branch>` adds a candidate from a person or another run.
- **Platform (CD8).** Node first. Later, a Cloudflare Durable Object (`UnitLogicObject`) hosts the same logic, with
  its alarm as `wakeAt`.
- **Preflight (D17).** At each start, small requests check Docker, the egress origins and each provider key. The host
  refuses a credential that can ask a person for input, for example a signing key with a passphrase.
- **Restarts (D13).** A supervisor, for example systemd, starts the host again. The campaign continues from its log.
- **Questions (D11).** A contract version, the holdout limit, a skeptic finding, the budget, and the stop of section
  7.3. A `/go` is not a question.
- **Manual steps.** The host counts each answer, `/go`, resume, import and contract version of a person.

## 12. Measurements

Each metric of section 5.2 of the vision is a view of the log. These views need a rule:

- Cycle time: from each reference move to the first accepted candidate that beats it.
- Precision: accepted candidates that a later check (official check, rerun) confirms, over all checked candidates.
- Staleness: USD of cancelled steps and stale candidates, over all USD.
- Manual steps and waste: the count of section 11, and the idle seconds and USD of leases.
- Spend against the guidelines: each try over `try_budget`, and the campaign over `budget`.
- Replay: a test replays the log and compares the selections.

## 13. Replay benchmarks

- A benchmark gives a start date, its corpus (a repository commit and a snapshot of the egress origins), and a
  timeline: each reference move with its time, score and files.
- `scripts/replay.ts` runs a campaign on a simulated `Clock`. The feed reads the timeline at the clock time, and
  `import` gives the recorded files.
- The score is the margin over the recorded best at each time, with the measurements of section 12.
- Scripted turns test the engine, as `scripts/scale.ts` does. Models measure agent-factory (CG10).
- Web search is off, because it can reach later data (RD9).
- First timelines: the ECDSA.fail board, and the modded-nanogpt speedrun records.

## 14. Fit with the code

### 14.1 Reuse

Sections 2 to 11 name each part that a campaign uses again, for example `swarm()`, the job pool, the sweep fetch,
`usage.ts`, the research roles, `findings.ts` and `postOnce`.

### 14.2 Changes

- `usage.ts`: `MACHINE_PRICES`, and the machine cost in the Usage section, also of research runs (CD5).
- `checks.ts`: the `campaign` field (section 3).
- Section 6.1 in `swarm.ts`, `swarm/run.ts` and `swarm/services.ts`: a try base (`layers`), a root scope and a
  root oracle in `SwarmInput`, `run_screen`, and a `deliver` that gives a candidate, with no G6 budget and a root
  message at `try_budget`.

### 14.3 New code

`src/core/ladder.ts`, `src/core/workflows/campaign.ts` with `src/core/workflows/campaign/`, `src/node/campaign.ts`
(the CLI), `agents/campaign/` (the guides of the try root, `propose`, `distill` and the skeptic) and
`scripts/replay.ts`. The lease pools are in `src/node/leases.ts` (machines spec).

## 15. Decisions

| # | Conflict | Decision |
| --- | --- | --- |
| CD1 | Step selection: the host or an agent | The host, with the formula of section 7. It records the inputs. Agents only give ideas (SD1). |
| CD2 | The evaluator: in the candidate tree, or over it | Over it: frozen with a hash, protected, and the last layer of each tier job (section 5.2). |
| CD3 | The acceptance tier: the official evaluator, or our own last tier | Our own (section 5.3). The official check runs one time for each candidate before submission, and measures the precision. |
| CD4 | A technique: a diff, or a script that reads the artifact | A script, accepted only when it makes the gain again on its own base. A replay is a job, not an agent (SD2, lesson 4 of the vision). |
| CD5 | The budget: models only, or one cost | One cost: models plus machines (`MACHINE_PRICES` next to `MODEL_PRICES`). |
| CD6 | Leases: the host ends them, or they end by themselves | By themselves (section 9). A lease never stops a job of a live host. |
| CD7 | Submission: by the host or by the user | The user: a `/go` from an allowed login, also with standing answers (principle 4 of the development workflow). The standing permission is `"submit": "standing"` on the base branch, as `merge` is. |
| CD8 | The first platform: Cloudflare, or Node on a server | Node, on a server that does not sleep, because tries on Cloudflare wait for the exit of S2. The `UnitLogic` moves later with no logic change. |
| CD9 | A lower tier passes on a bound, or an estimate | An estimate: a strict bound at a low-cost tier loses real gains. Only the acceptance tier uses a corrected bound. |
| CD10 | The budget: a stop, or a guideline | A guideline, as D23: finished good work has more value than an exact budget. A budget or a deadline stops only new steps (section 7.3). C uses real spend. |
| CD11 | The first lease provider: a cloud with its own end time, or vast.ai | vast.ai: low-cost GPUs, billing by the second, and the ECDSA.fail notebook rents there (`deploy/cluster.sh`). A label and a watchdog give the end time. |

## 16. Gaps

| # | Gap | Default |
| --- | --- | --- |
| CG1 | Tools or direct tries (question 1 of the vision) | At most 20% of spend on `tool` steps. C4 measures the share. |
| CG2 | The value of a technique on a new base (question 2) | A Beta posterior from its transfer record. Screen replays are jobs, so each technique gets one on each new base. |
| CG3 | The acceptance tier with an outside official evaluator that has a rate limit (question 3) | CD3. |
| CG4 | Diversity (question 4) | Section 7.1. |
| CG5 | The stop (question 5) | Section 7.3. |
| CG6 | Campaigns that share an archive (question 6) | None. A person can copy a technique script to another campaign. |
| CG7 | Tasks with no hard evaluator | The research workflow. Tournaments and skeptics as tiers come later. |
| CG8 | One objective or more | One, with constraints. Pareto fronts come later. |
| CG9 | Reruns on Node without leases | Two pool slots on one machine. The report says so. |
| CG10 | Time in a replay with models | Real time on a timeline window, for example 7 days. |
| CG11 | The holdout with `--host-machine` | Commands can read each machine file, so the holdout lock does not bind them. The report says so, as in RG1. |
| CG12 | The feed on Cloudflare | It waits for RG11, as the sweep does. |
| CG13 | The correction for many tries | Bonferroni over the tries against one reference. It loses some real gains. Alpha-investing or a reusable holdout comes later. |
| CG14 | The vast.ai instance key on a lease machine | It can change and destroy its own instance, so jobs run as the user `job`, who cannot read it (MG4 of the machines spec). C2.1 checks what else it can do. |

## 17. Build plan

Each step is a PR of its own. Node comes first.

- **C0** (built): C0.1 machine prices, C0.2 `src/core/ladder.ts`, C0.3 the `campaign` config.
- **C1**, the campaign object on Node, with no agents and no feed. C1.1: the `UnitLogic` on `localHost`, archive
  records, step objects, `npm run campaign`. C1.2: the ladder (section 5). C1.3: `import --branch` and the report.
  Exit: the ladder refuses the ECDSA.fail candidate of section 1 of the vision against 880,540,172, as the official
  evaluator did.
- **C2**, leases and delivery. C2.1: the lease record, and the vast.ai pool of M2 of the machines spec. C2.2: jobs on a
  lease. C2.3: delivery. C2.4: the host on a server, with the preflight and a systemd unit. Exit: a nonce search on a
  lease runs past its `expected_hours` to its end. In a second search, a host kill ends the lease in 30 minutes, the
  report gives the waste, and a new host continues.
- **C3**, moving targets. C3.1: the feed and `import`, and reference records. C3.2: the steps of a move, and
  `replay` of techniques that a person adds. C3.3: `scripts/replay.ts` with scripted turns. Exit: a scripted replay
  of the December ECDSA.fail board gives the time from each move to an accepted replay.
- **C4**, agents. C4.1: tries and `run_screen`. C4.2: `propose` and `survey`. C4.3: `distill`. C4.4: the skeptic
  and the transfer tag. C4.5: the scheduler and `tool` steps. Exit: a campaign on a fixed target runs 24 hours with
  0 manual steps, and gets verified gains. A replay of its log gives the same selections.
- **C5**, Cloudflare. C5.1: a Durable Object for the campaign object, `npm run remote -- campaign`, the status
  comment and the inbox (D21). C5.2: replay benchmarks with models. Exit: a replay with models of 7 days of the
  ECDSA.fail board, with the measurements of section 12.
