# Spec: the campaign workflow

Status: C0 is built: the machine prices, the bounds and the pass rules of the ladder, and the `campaign` config. The
rest is a design. Section 17 is the build plan.

This spec defines the campaign workflow: the layer above runs that [the autoresearch vision](autoresearch.md) asks
for. The vision gives the case, the lessons and the criteria. This spec gives the design. The design rules of
`AGENTS.md` and section 6 of the vision stay.

The terms of the vision hold. These terms are new:

- **A candidate** is one version of the artifact in the archive, with its tree, its parent and its scores.
- **The base** of a step is the candidate that the step starts from.
- **A lineage** is one line of work: a candidate with no parent, its children, their children, and so on.
- **A technique** is a script that makes one change from the artifact itself. Thus it can apply to a new base.
- **A step** is one action of an operator. **A try** is a step that agents do, with a budget of its own.
- **The screen tier** is the first tier, and agents can run it. **The acceptance tier** is the last tier, and only the
  host runs it.
- **The official check** is an evaluator outside agent-factory, for example the evaluator of a public board.

## 1. Principles

1. **The campaign is code.** The host selects each step with a formula, and records the inputs of each selection. No
   agent selects a step (SD1, RD1).
2. **Code first, also between runs.** The ladder, the feed, replays, leases and delivery are jobs and host steps.
   Agents build ideas, techniques and tools, and look for holes in the evaluator (SD2).
3. **An agent cannot reach the evaluator of its work.** The contract is frozen, its files are protected, and each tier
   job puts them over the candidate (SD3).
4. **Tries are short.** Each try gets the same budget as a guideline, and the host compares tries by their gain for
   each USD. Agents do better on short budgets (section 3 of the vision).
5. **Good work finishes.** A budget or a deadline stops only the start of new steps. It never stops a step that runs,
   the ladder of its candidate, or a delivery (CD10).
6. **No machine outlives its host.** A lease ends at its provider when the host stops.
7. **The log is the truth.** The archive, the scheduler state and the report are views of the log of the campaign
   (SD5). A replay of the log gives the same selections.

## 2. The lifecycle

```
start ─▶ freeze the contract ─▶ the first reference and the first base
  ─▶ each wake: the host steps that are due ─▶ select steps ─▶ start each step as a step object
  ─▶ each report: a candidate goes up the ladder, and a result goes to the archive
  ─▶ delivery of the best accepted candidate: prepare, official check, /go, submit
  ─▶ the end: no new steps (section 7.3), and the steps that run finish
```

- One campaign object holds the log, the archive and the scheduler state. It is a `UnitLogic`
  (`src/core/unit-host.ts`).
- The campaign object starts each step as a child object. The step object does its swarm run, its jobs or its lease,
  and sends one report to the campaign. Thus the campaign object never waits for a step, and steps run at the same
  time (SD1).
- The campaign object wakes for a report and for an answer of the user. It also wakes at the times that it sets: the
  next feed and the end of each lease.
- The first base is the tree of the base commit. With a feed, the import of the outside best is also a base
  (section 8).

## 3. The task contract

The contract is the `campaign` field of `.agent-factory.json` in the target repository. The host reads it from the
base branch at the start, and records its hash and the hash of the evaluator files. The domain stays in the
repository, as in RD6.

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

| Field | What it gives | Default |
| --- | --- | --- |
| `artifact` | The paths that tries can write | Necessary |
| `evaluator` | The paths of the evaluator. The host protects them, and puts them over each candidate in each tier job (section 5.2) | Necessary |
| `tools` | The paths that `tool` tries write (section 6) | None, and no `tool` step |
| `objective` | `name`, `goal` (`min` or `max`), and `margin`: the smallest gain that counts | Necessary |
| `constraints` | Each has a `name`, and a `max` or a `min` | None |
| `gates` | Commands of the repository config, as in a swarm oracle: `check:<name>` or `ci:<name>` | Necessary |
| `tiers` | The ladder, the lowest cost first: `name`, `command`, `repeats` and `machine`. Only the last tier has `holdout` and `queries` (section 5) | Necessary, at least two tiers |
| `reference` | `value`: a fixed score. Or `feed`, `every_minutes` and `import` (section 8) | The best accepted candidate |
| `deliver` | `prepare`, `check` and `submit`, each optional (section 10) | No delivery |
| `submit` | `"standing"` lets the host submit with no `/go` (CD7) | None |
| `machines` | The machine kinds: `provider`, `type` and `expected_hours` for the cost estimate (section 9) | The job pool only |
| `egress` | The origins that `feed`, `import`, `check` and `submit` can reach, as in a research config | None |
| `try_budget` | The USD of one try, as a guideline (CD10) | 5 |
| `parallel` | The steps that run at the same time | 2 |
| `budget`, `deadline` | The guidelines of the campaign (section 7.3). `--budget` replaces `budget`, as in the other workflows. `deadline` is a date, or a time with a zone | None |
| `timeouts` | The timeout in ms of each command, by tier or command name | 30 minutes |

The last line of a command output that is not empty is a JSON object, as in a research config:

| Command | Placeholders | Last line |
| --- | --- | --- |
| A tier | `{seed}`, `{holdout}` | `{"objective": <value>, "constraints": {"<name>": <value>}}` |
| `feed` | None | `{"best": <number>, "id": "<id>", "at": "<ISO 8601 time>"}` |
| `import` | `{id}` | `{"outputs": {"<path>": "<sha256 hex>"}}`, each path in `artifact` |
| `prepare` | None | `{"outputs": {"<path>": "<sha256 hex>"}}` |
| `check` | None | `{"accepted": <boolean>, "objective": <number>, "reason": "<text>"}` |
| `submit` | None | `{"receipt": "<text>"}` |

- A value is a number, or `{"failures": <n>, "trials": <n>}` for a rate. The shape of a value gives its noise model
  (section 5.1).
- `{seed}` is a random integer that the host makes and records. No agent gives a seed.
- `{holdout}` is the quoted path of the holdout of the tier in the checkout of the job (section 5.4).
- `prepare`, `check` and `submit` run on the tree of the candidate for delivery.
- A non-zero exit, a timeout, or a last line that does not have this shape fails the command, as in a research run.

## 4. The archive

The archive is in the ledger of the campaign object. Each record has its own key, so that each change does a small
constant count of puts (`messages.ts`). Bulk data goes to blobs and artifacts, and the ledger keeps their IDs.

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

- `new`: no gate ran. `failed`: a gate failed. `screened`: a lower tier passed it. `refused`: a tier refused it.
  `held`: a finding of the skeptic waits for the user. `stale`: it does not beat the new reference after a move
  (section 7.2).
- A failed or refused candidate stays in the archive, with its notes.
- Agents get a summary of the archive, with a maximum size. It gives the best candidate of each lineage, the last 20
  failed tries and their reasons, and each technique with its transfer count.

## 5. The evaluator ladder

### 5.1 Tiers and noise

- The gates run first, as a swarm oracle on the tree of the candidate. A failed gate gives the state `failed`.
- Then the tiers run in sequence. A tier runs its command `repeats` times (default 1), each time with a new seed, on
  its `machine` or in the job pool.
- The host calculates an estimate and a bound for each value:

| Value | Estimate | Bound |
| --- | --- | --- |
| A number, one repeat | The number | The number. The value has no noise |
| A number, two or more repeats | The mean | One-sided Student t |
| A rate | The sum of the failures over the sum of the trials | One-sided Clopper–Pearson |

### 5.2 The evaluator layer

- Each tier job runs on the base commit, then the overlay of the candidate, then the frozen `evaluator` files. A later
  layer wins (`job-keys.ts`), so a candidate cannot change its evaluator.
- A change of the contract or of the evaluator files is a new version. It needs a reason, and a `user` question with
  rule `decision` (D11).

### 5.3 Pass rules

A value beats another value when it is lower for the goal `min`, and higher for `max`.

- A lower tier passes a candidate when:
  - each constraint estimate is on the correct side, and
  - the objective estimate beats the estimate of its parent at that tier by the margin. A candidate with no parent
    needs only the constraints.
- When the parent has no result at the tier, the host runs the tier on the parent too.
- The acceptance tier runs only for a candidate whose estimate at the tier below beats the reference by the margin.
- The acceptance tier runs two times, each time with its repeats and new seeds, on two different machines of its kind.
  Each of the two runs must pass alone (criterion 5.1.3 of the vision).
- A run of the acceptance tier passes when each bound at the level 1 − 0.05/k is on the correct side. For `min`, the
  upper bound of the objective must be at most the reference minus the margin.
- k is the count of candidates that the acceptance tier tested against the same reference, this candidate included
  (Bonferroni, CG13).
- A pass gives the state `accepted`. A failure gives `refused`. Each keeps its scores.

### 5.4 The holdout

- `holdout` names a data set in the data directory of the host, outside the repository. On Node, it is
  `holdouts/<name>/` in the directory of the campaign. The user puts the data there.
- The host copies the data set only into the checkouts of the jobs of its tier. Agents and other jobs never get it.
- Each job of the tier counts one query. A kept result does not count, because it gives no new information.
- At `queries`, the host asks a `user` question with rule `capability`: raise the limit, or stop the acceptance. The
  report gives the count.

### 5.5 The skeptic and the transfer tag

- After acceptance, a skeptic in a new session reads the change, the contract and the outputs of the tiers. It tries
  to find a hole in the evaluator (criterion 5.1.4).
- Each finding needs evidence at a real line of a file or an artifact (`findings.ts`). A finding with evidence gives
  the state `held`, and a `user` question with rule `decision`.
- When the candidate has a technique (CD4), the host replays it at the screen tier on at most 3 other bases. `transfers`
  is true when one of these replays gives a gain (criterion 5.1.5).

## 6. Operators

| Operator | Runs as | Agents | Gives |
| --- | --- | --- | --- |
| `idea` | A try on the tree of the base, with one idea as its ask (section 6.1) | The units of the try | A candidate, or a failed step with its notes |
| `replay` | A job: the script of a technique on a new base, then the gates | None | A candidate |
| `promote` | The jobs of the next tier | None | Scores |
| `import` | The feed, then `import` (section 8) | None | A reference, and a candidate with no parent |
| `propose` | Generators on two model families, as in stage 2 of the research workflow | Two or more | Ideas, each with its expected gain, cost, kill criterion and an estimate of its transfer |
| `survey` | A surveyor of the research workflow, with the egress of the contract | One | Artifacts of prior work, for ideas and for credits |
| `distill` | A try that writes the script of an accepted candidate in `.technique/` | The units of the try | A technique, when its script makes the gain again (CD4) |
| `tool` | A try with the `tools` paths as its scope | The units of the try | A tools layer for the next tries |
| `skeptic` | One agent (section 5.5) | One | Findings |
| `deliver` | `prepare`, `check`, `/go` and `submit` (section 10) | None | A delivered candidate, or a refusal |

- The host removes duplicate ideas by their text and data, as in stage 2 of the research workflow. An `idea` step
  takes the idea with the highest value (section 7).
- The host runs the script of a new technique on the parent of its source. It accepts the technique when the result
  passes the gates, and the two screen estimates differ by less than the margin.
- A `replay` that fails can make the scheduler select an `idea` with the notes of the technique.

### 6.1 A try

- A try is a swarm run with a run ID of its own. Its layers are the tools layer and the overlay of its base. The scope
  of its root is `artifact`, and its root oracle is `gates`.
- The units of a try can call `run_screen`: the screen tier on the tree of the unit, with a host seed. It gives the
  values and the estimate. No other tier is a tool, so the data of the other tiers stays out of reach.
- `try_budget` is a guideline, and the run of a try has no G6 budget. When the spend of a try gets to `try_budget`, its
  root gets one message with the spend. The try continues to its end (CD10).
- At two times `try_budget`, the host also posts a notice to the user, who can end the try with
  `npm run campaign -- cancel <step>`.
- The union of the root goes to the archive as a candidate, not to a PR. The summary of the root is its first note.

## 7. The scheduler

### 7.1 Selection

At each wake, the scheduler starts the possible step with the highest value. It continues while fewer than `parallel`
steps run, and while no stop of section 7.3 applies. The value is `P × G × L / C`:

| Term | What it is | Source |
| --- | --- | --- |
| P | The chance of a gain | A draw from a Beta posterior of the earlier steps of the same operator on the same lineage, with the prior Beta(1, 1). A success is a pass at the next tier: the screen tier after a try or a replay, and the tier that a `promote` runs. A replay uses the record of its technique. This draw is Thompson sampling. |
| G | The expected gain | The mean gain of the earlier successes of the same operator. Before the first success, the margin, or the estimate of a proposal. |
| L | The part of the gain that has value at delivery, from 0 to 1 | The interval between moves of the reference, divided by the expected time of the step and of delivery, at most 1. With a fixed reference, 1. |
| C | The expected cost in USD | The mean real cost of the earlier steps of the same operator, or `try_budget` before the first, plus the machine cost of its tiers. A try that spends more than its budget thus lowers the value of the next tries of its operator. |

- `promote`, `replay` and `import` are jobs with a low cost, so they usually have the highest value (principle 2).
- At least 20% of the tries go to lineages other than the best one (CG4). At most 20% of the spend goes to `tool`
  steps (CG1).
- Successive halving: the second tier tests at most 8 candidates of the current reference. Each next tier tests at most
  half of the count of the tier before it, and at least 1. The best estimates go first.
- Each selection goes to the log with the terms of the 5 best steps. The draws come from a generator with the seed of
  the campaign, so a replay of the log gives the same selections.

### 7.2 A move of the reference

1. The scheduler selects no more steps from an older base.
2. The host cancels a try that runs when its base does not beat the new reference by more than the expected gain of
   the try. Such a try cannot give a gain over the new reference.
3. Each accepted candidate that does not beat the new reference by the margin gets the state `stale`.
4. The scheduler adds a `replay` of each technique on the new base.

### 7.3 The stop

A stop ends only the start of new steps. The steps that run continue to their end, and their candidates go up the
ladder and to delivery (CD10).

- At the deadline, the host posts a notice. When no step runs, the campaign ends.
- At the budget, the host posts a notice. When no step runs, the host asks the user to raise the budget or to end the
  campaign (D11, rule `spend`). The recommendation is a raise to two times the spend.
- The value of the best step can stay low: `P × G × L` less than 10% of the margin, for 10 selections in a row. Then
  the host asks the user if the campaign continues. The recommendation is to stop (D11, rule `spend`, CG5).

## 8. The reference feed

- With `reference.value`, the reference is fixed. With no `reference`, the reference is the estimate of the best
  accepted candidate at the acceptance tier.
- `feed` runs each `every_minutes` (default 60) as a sweep fetch: on a box, with `AGENT_FACTORY_EGRESS` and the origins
  of `egress`.
- A new `id` with a better `best` is a move. The host adds a reference to the log, and starts the steps of section 7.2.
- With `import`, the host runs `import {id}`, and adds the files as a candidate with no parent. The ladder gives it our
  own score, and the next tries can start from it.
- After 3 failed feeds in a row, the host posts a notice. The campaign continues on the last reference.
- Scout (R4 of the research workflow) can use the same feed steps.

## 9. Leases and cost

- `machines` names the machine kinds. An adapter in the platform code gets, polls and releases a machine of one
  provider. The key of each provider is a host secret.
- **A lease ends by itself (CD6).** At the start, the host gives the provider an end time 30 minutes later, and the
  machine gets a shutdown timer for the same time. While a job of the lease runs, the host moves the end time later
  every 10 minutes. Thus a lease never stops a job of a live host, and a host that stops does not keep a machine.
- The host releases a lease when its last job ends. A lease that runs longer than `expected_hours` gets one notice.
- **vast.ai** is the first provider (CD11). It has no end time of its own, so:
  - The label of the instance holds the end time, for example `af-lease <campaign> end=<epoch s>`. The host moves the
    end time with a new label.
  - A watchdog on the machine reads its own label each minute through the vast.ai API, with the instance key that
    vast.ai gives the container, as `deploy/autohunt.sh` of the ECDSA.fail notebook does. After the end time, it
    destroys the instance.
  - At each start, the host destroys each instance of the campaign whose end time is past.
  - Jobs run as a user that cannot read the instance key (CG14).
- The machine of a lease runs only jobs. It pulls the manifest and the blobs of each job by hash, as in section 8.2 of
  the swarm spec. It gets no secret, and no network other than the blob pulls.
- A lease writes its result to the archive: the outputs of its jobs, its seconds, its idle seconds and its USD.
- `MACHINE_PRICES` gives the USD for each hour of each instance type, as `MODEL_PRICES` does for models (CD5).
- The spend of a campaign is the cost of the models plus the cost of the machines. The host compares it with the budget
  only before it starts a new step (section 7.3).
- When a campaign has a budget and a machine kind has no price, the preflight fails, as it does for a model.

## 10. Delivery

```
best accepted candidate ─▶ prepare (on a lease) ─▶ official check ─▶ /go ─▶ submit ─▶ receipt in the log
```

- The candidate for delivery is the best accepted candidate that beats the current reference by the margin, with no
  finding of the skeptic open.
- `prepare` makes the files that the submission needs, for example a nonce. It runs on the machine kind of the last
  tier.
- `check` sends the candidate to the official evaluator, one time for each candidate. A refusal gives the state
  `refused`, with its reason. Each check is a data point of the precision (section 12).
- Only a `/go` from an allowed login starts `submit`, also with standing answers (CD7). With `"submit": "standing"` in
  the contract, the host submits with no `/go`.
- The post that asks for the `/go` gives the candidate, its scores and its margin. It also gives the credits: the prior
  work in the notes of its steps (lesson 8 of the vision).
- The host submits one time for each candidate, also across a restart (`postOnce`). The receipt goes to the log.
- The host pushes the tree of each delivered candidate to the branch `campaign/<campaign>/<candidate>`.

## 11. The host and the user

- **Start.** `npm run campaign -- --repo <path> [--base <branch>] [--budget <usd>]`. `--campaign <id>` resumes a
  campaign. `status` and `report` read it. `import --branch <branch>` adds a candidate that a person or another run
  made.
- **Platform (CD8).** Node first, on a server that does not sleep. Later, Cloudflare hosts the same logic in a Durable
  Object (`UnitLogicObject`), with its alarm as `wakeAt`.
- **Preflight (D17).** At the start and at each restart, the host checks Docker, the egress origins and each provider
  key, with one small request. It refuses each credential that can ask a person for input, for example `--claude-plan`
  or a signing key with a passphrase.
- **Restarts (D13).** A supervisor, for example systemd, starts the host again. The campaign continues from its log.
  Leases end by themselves in the meantime.
- **Questions (D11).** A campaign asks the user about a new contract version, the holdout limit, a skeptic finding,
  the budget, and the stop of section 7.3. A `/go` is not a question.
- **Manual steps.** The host counts each action of a person: an answer, a `/go`, a resume, an import, and a new
  version of the contract.

## 12. Measurements

Each measure of section 5.2 of the vision is a view of the log:

| Measure | View |
| --- | --- |
| Verified margin over the reference, over time | The best accepted candidate and the reference at each time |
| Verified gain for each dollar and each hour | The gains of accepted candidates over their parents, over the spend and the hours |
| Time to the first verified gain | From the start to the first accepted candidate |
| Cycle time | From each move of the reference to the first accepted candidate that beats it |
| Precision | The accepted candidates that a later check confirms (the official check, a rerun), over all checked candidates |
| Staleness | The USD of cancelled steps and stale candidates, over all USD |
| Transfer of techniques, and the life of tools | The bases and gains of the replays of each technique, and the tries that used each tool |
| Manual steps and waste | The count of section 11, and the idle seconds and USD of leases |
| Spend against the guidelines | The spend of each try over `try_budget`, and the spend of the campaign over `budget` |
| Replay of the campaign from its log | A test replays the log and compares the selections |

## 13. Replay benchmarks

- A benchmark gives a start date, the corpus of that date, and a timeline. The timeline gives each move of the
  reference, with its time, its score and its files. The corpus is a commit of the repository and a snapshot of the
  origins of the egress.
- `scripts/replay.ts` runs a campaign on a simulated `Clock`. The feed reads the timeline at the time of the clock, and
  `import` gives the recorded files.
- The score is the margin over the recorded best at each time, with the measurements of section 12.
- With scripted turns, a replay tests the engine, as `scripts/scale.ts` does. With models, a replay measures
  agent-factory (CG10).
- Web search is off in a replay, because it can reach later data (RD9). The egress gives only the snapshot.
- The first timelines: the board of ECDSA.fail, and the records of the modded-nanogpt speedrun.

## 14. Fit with the code

### 14.1 Reuse

| Part | Use |
| --- | --- |
| `unit-host.ts`, `localHost`, `UnitLogicObject` | The campaign object and the step objects, on Node and on Cloudflare |
| `swarm()` | The tries of `idea`, `distill` and `tool` |
| The job pool, job keys, overlays and blobs | Gates, tiers and replays |
| `research-commands.ts`, the sweep fetch and the egress | The last lines of commands, the feed and `import` |
| The prices and the compute meter of `usage.ts` | One spend for models and machines |
| The surveyor, generator and skeptic roles of the research workflow | `survey`, `propose` and the skeptic |
| `questions.ts`, `findings.ts`, artifacts and `postOnce` | Questions, the evidence of the skeptic, notes, and one submission |

### 14.2 Changes

| Change | Where | Why |
| --- | --- | --- |
| `MACHINE_PRICES`, and the machine cost in the Usage section and in the spend of a campaign | `usage.ts` | CD5. Research runs also get it in their report |
| The `campaign` field | `checks.ts` | Section 3 |
| A try base (`layers`), a root scope and a root oracle in `SwarmInput` | `swarm.ts`, `swarm/run.ts` | Section 6.1. Today the root starts on the base commit, with all of the repository as its scope |
| `run_screen` | `swarm/` | Section 6.1 |
| A `deliver` that gives a candidate, not a PR, no G6 budget, and a message to the root at `try_budget` | `swarm.ts`, `swarm/services.ts` | Section 6.1 |

### 14.3 New code

- `src/core/ladder.ts`: the parse of the last line of a tier, the estimates, the bounds and the pass rules.
- `src/core/workflows/campaign.ts` and `src/core/workflows/campaign/`: the campaign object, the step objects, the
  archive, the scheduler, the feed, leases and delivery.
- `src/node/campaign.ts`: the CLI. `src/node/leases.ts`: the adapters of the machine providers.
- `agents/campaign/`: the guides of the root of a try, `propose`, `distill` and the skeptic.
- `scripts/replay.ts`.

## 15. Decisions

| # | Conflict | Decision |
| --- | --- | --- |
| CD1 | The host selects each step of a campaign, or an agent plans the campaign | The host. The campaign object selects each step with the formula of section 7, and records its inputs. Agents give ideas, and the formula selects. The campaign is the manager of its steps, as in SD1. |
| CD2 | The evaluator in the tree of the candidate, or over it | Over it. The contract and the evaluator files are frozen at the start, with a hash, and protected. Each tier job puts them over the candidate as the last layer. A change is a new version that the user approves (D11, rule `decision`). |
| CD3 | The official evaluator as the acceptance tier, or our own last tier | Our own last tier. It runs two times with new host seeds on two machines of one kind. Its bound has a correction for the count of tries. The official check comes only before submission, one time for each candidate, and its result measures the precision. |
| CD4 | A technique as a diff, or as a script that reads the artifact | A script. The `distill` step writes it, and the host accepts it only when it makes the gain again on its own base. A replay is a job, not an agent (SD2, lesson 4 of the vision). |
| CD5 | A budget for models only, or one cost | One cost. `MACHINE_PRICES` is next to `MODEL_PRICES`, and the spend of a campaign is the sum of the two. Each try gets the same budget, as a guideline (CD10). |
| CD6 | Leases that the host ends, or leases that end by themselves | By themselves, when the host stops. The provider gets an end time 30 minutes later, and the host moves it later while a job runs. Thus a lease never stops a job of a live host. |
| CD7 | Submission by the host, or by the user | Only a `/go` from an allowed login starts `submit`, also with standing answers (principle 4 of the development workflow). `"submit": "standing"` in the contract on the base branch is the standing permission, as `merge` is. |
| CD8 | Cloudflare first, or Node on a server first | Node first, on a server that does not sleep, because tries on Cloudflare wait for the exit of S2. The campaign object is a `UnitLogic`, so Cloudflare hosts it later with no change to the logic. |
| CD9 | A lower tier passes on a bound, or on an estimate | On an estimate. Only the acceptance tier uses a bound with a correction. A strict bound at a tier with a low cost loses real gains. |
| CD10 | A budget that stops work, or a budget as a guideline | A guideline, as D23 is for the other workflows. Finished good work has more value than a budget that the host obeys exactly. A budget or a deadline stops only the start of new steps. No budget stops a step that runs, the ladder of its candidate, or a delivery. At `try_budget`, the root of the try gets a message. The scheduler uses the real spend in C, and the report gives the spend against each guideline. |
| CD11 | The first provider of leases: a cloud with its own end time, or vast.ai | vast.ai. It rents consumer GPUs for less than other clouds, bills by the second, and the ECDSA.fail notebook already rents there (\`deploy/cluster.sh\`). Its end time is in the label of the instance, and a watchdog on the machine enforces it (section 9). |

## 16. Gaps

| # | Gap | Default |
| --- | --- | --- |
| CG1 | Tools or direct tries (question 1 of the vision) | At most 20% of the spend goes to `tool` steps. C4 measures the share. |
| CG2 | The value of a technique on a new base before a try (question 2) | A Beta posterior from the transfer record of the technique. A replay at the screen tier is a job, so the scheduler replays each technique on each new base. |
| CG3 | The acceptance tier when the official evaluator is outside and has a rate limit (question 3) | CD3. |
| CG4 | Diversity (question 4) | Thompson sampling, and at least 20% of the tries on lineages other than the best one. Successive halving removes weak candidates at the tiers with a low cost. |
| CG5 | The stop of a campaign (question 5) | The deadline, the budget, or the question of section 7.3. Each stops only new steps (CD10). |
| CG6 | Campaigns that share an archive (question 6) | None. A technique is a script, so a person can copy it to another campaign. |
| CG7 | Tasks with no hard evaluator | Not in a campaign. They stay in the research workflow. A later phase adds tournaments and skeptics as tiers. |
| CG8 | One objective or more | One objective and its constraints. An archive of Pareto fronts comes later. |
| CG9 | Reruns on Node without leases | The two runs of the acceptance tier use two slots of the pool on one machine. The report says so. |
| CG10 | Time in a replay with models | Real time, on a window of the timeline, for example 7 days. Scripted replays use the simulated clock. |
| CG11 | The holdout with `--host-machine` | A command can read each file of the machine. The report says that the holdout lock does not bind commands then, as in RG1. |
| CG12 | The feed on Cloudflare | It waits for RG11, as the sweep does. Until then, a campaign with a feed runs on Node. |
| CG13 | The correction for many tries | Bonferroni over the tries against one reference. It accepts fewer real gains than other methods. Alpha-investing or a reusable holdout comes later. |
| CG14 | The instance key of vast.ai on the machine of a lease | The key can change and destroy its own instance. Jobs run as a user that cannot read it. C2.1 checks what else the key can do. |

## 17. Build plan

| Phase | Scope | Exit |
| --- | --- | --- |
| C0 | The machine cost in the spend, the bounds and the pass rules, and the `campaign` config. | Each part has tests. A research run with scan boxes reports its machine cost in USD. |
| C1 | The campaign object on Node: the archive, the ladder, `import --branch` and the report. No agents and no feed. | The ECDSA.fail candidate of section 1 of the vision goes through the ladder. The ladder refuses it against 880,540,172, as the official evaluator did. |
| C2 | Leases, jobs on a lease, delivery with a `/go`, and the host on a server. | A nonce search on a lease runs past its `expected_hours` to its end. In a second search, a kill of the host ends the lease in 30 minutes, the report gives the waste, and a new host continues. `submit` waits for the `/go`. |
| C3 | The feed, imports, moves of the reference, replays of techniques, and scripted replays. | A scripted replay of the ECDSA.fail board in December gives the time from each move to an accepted replay. |
| C4 | Tries, proposals, surveys, `distill`, the skeptic, the transfer tag, tools and the scheduler. | A campaign on a fixed target runs for 24 hours with no person. It gets verified gains with 0 manual steps, and a replay of its log gives the same selections. |
| C5 | The campaign object on Cloudflare, and replay benchmarks with models. | A replay with models of 7 days of the ECDSA.fail board, with the measurements of section 12. |

Each step is a PR of its own. Node comes first.

| Step | Scope |
| --- | --- |
| C0.1 | `MACHINE_PRICES`, and the machine cost in the Usage section. |
| C0.2 | `src/core/ladder.ts`: the parse of the last line of a tier, and the estimates, bounds and pass rules of sections 5.1 and 5.3. |
| C0.3 | The `campaign` field of `.agent-factory.json`, its checks, and the protection of the `evaluator` paths. |
| C1.1 | The campaign object as a `UnitLogic` on `localHost`, the records of the archive, step objects, and `npm run campaign`. |
| C1.2 | The ladder: the gates, the tiers, the evaluator layer, host seeds, the two runs of the acceptance tier, and the holdout queries. |
| C1.3 | `import --branch`, and the report with the measurements that C1 can give. |
| C2.1 | The lease record, the vast.ai adapter, its end time in the instance label, and the watchdog on the machine. |
| C2.2 | Jobs on a lease: the machine pulls jobs and blobs by hash. |
| C2.3 | Delivery: `prepare`, `check`, the `/go`, `submit`, and the branch of each delivered candidate. |
| C2.4 | The host on a server: the preflight of section 11, and a systemd unit. |
| C3.1 | The feed and `import` as sweep fetches, and the reference records. |
| C3.2 | The steps of a move (section 7.2), and `replay` of the techniques that a person adds. |
| C3.3 | `scripts/replay.ts`: a timeline, a simulated clock and scripted turns. |
| C4.1 | Tries: the changes of section 14.2 to the swarm, and `run_screen`. |
| C4.2 | `propose` and `survey`, with their guides in `agents/campaign/`. |
| C4.3 | `distill`, and the check of a technique. |
| C4.4 | The skeptic and the transfer tag. |
| C4.5 | The scheduler of section 7, and `tool` steps. |
| C5.1 | A Durable Object that hosts the campaign object, `npm run remote -- campaign`, the status comment and the inbox (D21). Tries on Cloudflare wait for the exit of S2. |
| C5.2 | Replay benchmarks with models: web search off, and the egress on a snapshot of the corpus. |
