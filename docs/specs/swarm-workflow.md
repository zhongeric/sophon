# Spec: the swarm workflow

Node supports plan, program and build units, optional reviews, hands and stacked drafts.
The [Worker](swarm-worker.md) supports bounded issue runs and artifact delivery. See section 16 for scale targets.
Use [provider limits](provider-limits.md) to share capacity across runs.

The design targets up to a million units per run. Agents select how to do the work, programs
and agents do it, and machines check it. Section 11 lists the parts of the current system that this spec replaces.
The design rules of `AGENTS.md`, the principles of the development workflow and D11 stay. In swarm runs, SD1
replaces RD1.

Terms:

- **Unit**: one part of the work, with a scope, an oracle and a model. A run is a tree of units.
- **Scope**: the paths that a unit can write.
- **Oracle**: the commands and the frozen test files that decide if a unit passes.
- **Interface**: a file, for example a type or a schema, that a plan freezes before its children start.
- **Manager**: the agent of the parent of a unit. The host manages the root.

## 1. The directive

- The cost of each unit is the same in a run of 10 units and in a run of 10^6 units.
- Fan-out and depth are settings. Only the work limits the size of a run. The run budget gives notices (D23).
- Most model calls go to decisions about the work. Code does the work that repeats.

## 2. First principles

1. **No part holds all units** (SD6).
2. **Code before agents, agents before machines.** Model calls cost the most, and storage costs the least (SD2, SD8).
3. **Checks give trust, not reviews.** Nobody can read 10^6 diffs (SD3).
4. **Units have only frozen interfaces in common** (SD4).
5. **A failure stays local, and it is data** (section 4.5).
6. **The log is the truth.** Recovery is a replay (SD5, section 6).
7. **Hub and spoke** (SD1).
8. **Rails, not trust in managers** (section 5).
9. **The attention of the user stays the same** (section 10.1).

## 3. Limits of the original development host

- **Brain**: one object for each issue or PR holds all state and sessions, in 128 MB and one alarm call at a time.
- **Direction**: each report and each decision goes through the host.
- **Run state**: `Ledger` keeps only the last value of each key.
- **Trees**: git trees in SQL hold at most 3,000 files, and the freeze holds the tarball in memory.
- **Machines**: one container for each run, with files pushed to it.
- **Fan-out**: fixed in code, for example 4 bugs reviewers and 32 research units.
- **Review**: the review loop reads each change, so the cost increases with the diff.
- **Turns**: each turn fits in one alarm call (D12).

## 4. Units

### 4.1 The record

```ts
type Unit = {
  id: string // the path in the tree: 'r', 'r.4', 'r.4.17'
  kind: 'plan' | 'program' | 'build'
  task: string
  scope: string[] // inside the scope of the parent
  oracle: {
    commands: string[] // commands of the base config or of the root oracle
    files: string[] // test files that the parent froze, outside this scope
    base: 'fails' | 'passes' // the result of the oracle on the base tree
  }
  model: string // from the allowed list (section 9.1)
}
```

The root is a plan unit. Its scope is the repository minus the protected paths. Its oracle is the `ci` of the base
config and the checks of the confirmed ask.

### 4.2 Kinds

- **plan**: submits interfaces, oracle files and child units. The host checks the rails, commits the interfaces and
  oracle files, reviews them when enabled, and starts the children.
- **program**: submits a script, its shards and an oracle mode. The host runs the script on each shard, then the
  oracle, and sends the failed shards to the agent in one report.
- **build**: submits an overlay in its scope. The host runs the oracle on the base tree with the overlay, and sends a
  pass to the manager.

For programs:

- Oracle mode `shard` runs the oracle on each shard, with its files in `{files}`.
- Oracle mode `unit` runs the oracle one time on all shards. The host finds failed shards by their paths in the output,
  or by a base name that only one file has. A failure without a name fails no shard, but the union must still pass.
- For failed shards, the agent runs a changed script, or starts build units from the script output. The union of a
  program is the outputs of its passed shards and the overlays of its build units.
- The script is in `.program/` in each job tree. A shard output holds only the changes to its files, not the script.

### 4.3 Direction

Plan and program agents, also the root agent, direct their children with these tools:

- `start` starts child units, and `message` gives a child a new turn with a text.
- `cancel` stops a child. `replace` stops a child and starts a new unit, on any model.
- `answer` answers the `run` questions of the children. A `user` question goes up (D11).
- `interfaces` gives a new version of the frozen interfaces (section 4.6).
- `report` sends `done`, `failed` or `blocked` to the manager. `done` needs the union (section 4.4).
- `wait_reports` ends the turn, and the next turn gets the reports of the children. The host refuses it when no child
  can send a report.

Rules:

- **Wake-ups.** An idle manager costs nothing. The host starts one turn with all the reports that wait, at most one
  time in each 60 s.
- A manager cannot change or skip the job retries, the oracle gates, the union check, the sample or the limits.
- A plan writes in its scope until its first `start`. After it, the plan writes only its files at that start, in a
  draft (section 4.6).
- A new child also reads the changes of siblings that reported `done`.
- A turn that ends with an error is a `failed` report. For the root, the run fails.
- **nanocode subagents** (SD14) do small parts of a unit, for example as scouts. A part that needs its own scope or
  oracle is a unit.

### 4.4 The union

The host makes the union of the overlays of the children, makes sure again that no two overlays write one path, and
runs the oracle of the unit on the new tree.

- On a pass, the report goes to the manager. For the root, delivery starts (section 10.3).
- On a failure, the host refuses the report and gives the output to the agent, which can direct its children again,
  for example with a repair unit.

### 4.5 Failures

- **A job** (a lost machine or a timeout): the pool runs it again on another machine, at most 3 times.
- **A turn** (no network, a stalled stream or a busy provider): the host asks again in the same session for about 40
  minutes, then fails the turn.
- **A unit**: its manager sends a message, a replacement, a new plan or a cancel. When the subtree cannot pass, the
  manager reports `failed`.
- **The root**: the run fails, with its report.

### 4.6 Interface changes

A child that needs an interface change reports `blocked` with the file, the change and the reason. The request goes up
to the plan that froze the file, which answers all its requests in one turn: a new version, or a reason to refuse.

- **The draft.** After its first `start`, a plan writes only its frozen files, to its draft (`overlay:<id>/draft`) on
  its overlay. Only the plan reads its draft.
- **Versions.** The first `start` gives version 1. `interfaces` with a reason moves the draft into the overlay of the
  plan and gives the next version, which the record of the plan keeps. The host refuses it when the draft changes
  nothing.
- **After a new version**, optional reviewers read the interface diff. Each idle child with a `done` report runs
  its oracle again on its overlay, or its union for a manager. A failure adds a `failed` report with the version and
  the output, which `wait_reports` accepts. A busy child gets the new version in its oracle runs and next turn.
- **No loop.** The run fails when the root reports `blocked` with questions 3 times in a row with no change between.
  A change is a new report of a unit, or an accepted direction of the root other than `report` and `wait_reports`.
  The run report gives the reason. The record of the root keeps the count for a resumed run.

## 5. Rails

The host checks each rule.

- **Each new unit:**
  - The scope of a child is inside the scope of its parent. Sibling scopes do not overlap, also at the union.
  - Each child has an oracle of commands of the base config or of the root oracle, with `{files}` or `{tests}` for
    frozen files. The host runs it on the base tree, as jobs, and refuses it when the result is not its `base`.
  - At most 200 children for each plan unit, a depth of 5, and 100,000 shards for each program.
- **Each new unit and each model request:** the model of each unit and subagent is on the allowed list (section 9.1).
- **Each write** (`guard`, `allowFiles`): a unit writes only in its scope. The interfaces and the oracle files of a
  plan are outside the scope of each child.
- **Each tool call:** a manager directs only its own children. Siblings never send messages to each other. Build
  units have no direction tools, and subagents cannot call them or `report` (SD14).
- **Each `done` report:** the static rules of the matched profiles pass on the changes of the unit itself.
- **Before the children start** with `--review`, reviewers check interfaces and oracle files.
- **The union** requires a full review for a strict path (D20). Without `--review`, that path is refused.
- **`report`:** a manager answers each sample finding: fixed, with the change, or skipped, with the reason.
- **Isolation** depends on the machine. Worker swarm jobs and manager hands run offline. Use trusted check commands for Node jobs.

## 6. Logs and views

A unit object holds the log, the session and the state of the children of one unit. It is a Durable Object on
Cloudflare, and an actor in the process on Node.

- **The log** is append-only. It records the state changes of a unit, and its turns, jobs, submits, directions,
  questions, answers, interface versions, spend and messages.
- **Views**, for example the table of children, are caches. The host makes a lost or wrong view again from the log.
- **Summaries go up.** At most one time in each 10 s, a unit sends its manager the counts by state, the spend and the
  open `user` questions. The status comment, the inbox (D21), the report and the host terminal (D24) show the root
  summary.
- **Messages** between objects are events with a sequence number. The sender sends each again until the receiver
  accepts it, and the receiver records each sender and sequence one time. Thus each message has one effect.
- **`Ledger` becomes a view.** `put` adds an event, and `get` gives the last value of the key, so the current
  workflows get a history.

## 7. Trees

- **Blobs** are bytes with their SHA-256 as their name: in chunked SQLite storage on the Worker and in a directory on Node (`DataStore`).
- **A tree** is a manifest: a sorted map of paths to blob IDs and modes. It is a blob, so its ID is its hash.
- **An overlay** is the changes of one unit to its base tree: a manifest of changed paths, and the deleted paths.
- **The workspace** of an agent is the in-process shell over the base tree and its overlay, which is the only part
  that it writes. The shell gets a blob only when the agent reads its file, through the blob cache of the object.
- **Git is only an export**, at delivery (section 10.3). The run keeps no git trees in SQL.
- The run freezes its base at the start: the tree of the base commit.

## 8. Machines

### 8.1 Jobs

A job is one command on one tree, on a machine of the pool. A shard is one job of a program, on a part of its files,
for example 10 files.

```ts
type Job = { tree: string; command: string; image: string; env: string[]; timeout_ms: number; outputs?: string[] }
type JobResult = { exit_code: number | null; output: string; outputs: string | null; ended_at: number } // outputs: a manifest ID
```

- **The key of a job is the SHA-256 of the job.** The pool keeps each result, and a kept result costs nothing. On Node,
  the key also includes the setup command (section 8.2).
- A failed key runs again one time in a run, before a repair (D14). A pass after a failure marks the command as flaky
  in the report.
- **A job runs to its end when its caller stops.** After a reset, a new call finds the job by its key. Thus swarm
  units need no turn times, planned stops or killed jobs (D12).

### 8.2 The pool

- The Node pool reuses checkouts. The Worker keeps a job object for each run and job key.
- Worker setup runs offline as a separate phase before the command. A failed setup gives no baseline evidence.
  The host keeps the active phase and job ID across restarts.
- The pool size is a setting. A job waits when the capacity refuses a start.
- A manager submits at most 8 calls at a time for each batch of baselines, program shards, interface checks or
  assembled checks. The Node CLI raises this to `--slots` when larger. The pool still runs at most `--slots` jobs.
  If a call throws, the host stops that batch and waits for the other calls in progress. A failed check returns
  a result and the host continues the batch. An interrupted interface check keeps the previous version and draft.
- **On Node, the pool is Docker containers** of `containers/build`. Thus test code cannot read `.secrets/`, the ledger
  or the journals of a run.

### 8.3 nanocode hands

On Node, add `--hands` to a new swarm run with Docker. A plan or program agent can call `run_hand` up to
12 times per turn. The first command copies the current unit files to `/work` (64 MiB and 50,000 files maximum).
The commands share that scratch copy for this turn only. Each has 60 seconds. The host returns the exit status
and the last 20,000 output characters. No edits go back. Check the final change with an oracle.

A hand has no setup, network, host mounts, Git metadata or host environment. It runs as a non-root user.
The host limits concurrent hands to `--slots`. Hands expire after 15 minutes if the host dies.
Builders, subagents, the Worker and `--host-machine` have no hand.

## 9. Agents and review

### 9.1 Models

- The allowed list for all workflows: Opus 5.5, Astra 6, Astra 6.2, Sol 6.2, Fable 5.2, Gemini 4 Neon and Gemini 4 Carbon (SG14).
- Each unit names its model. The default is Opus 5.5.
- The build units of one parent get the same prompt start (the role, the interfaces and the oracle), for the prompt
  cache.

### 9.2 Review

- Each plan assigns one observable promise and an oracle to each child. A manager owns checks that span its children.
  The host records the oracle result on the unit's start tree, including a file filter that matched nothing.
  Siblings in a batch share a baseline only when the base and flattened overlays give the same revision and the
  resolved command matches. This includes separate shards that give identical start trees.
- When the root reports done, the host runs every active unit's oracle on the assembled tree. Each manager sends its
  parent a blob ID for its children's checks. The host runs identical commands on that tree once and attributes the
  result to every owner. A missing result or a failure refuses the root report and gives the affected unit IDs.
- The **Plan evidence** section lists each unit's task, oracle, baseline and assembled result. The tree digest identifies
  the base and overlay before Git export. Cancelled and replaced work stays visible in the report.
- With [`--review`](swarm-review.md), **the strict review loop** reads each program, and the interfaces and oracle files of each plan (section 5).
- **Samples with review on.** A fresh bugs reviewer reads 2% of each manager’s eligible builds, rounded up.
  A digest fixes the order across retries. Each finding doubles the rate up to 100%. The host checks the owner's
  evidence before it accepts a resolution. Read `swarm-reviews.json` and the review counts in `swarm-metrics.json`.

## 10. The user

### 10.1 Questions

- A unit asks only in a `blocked` result, with questions, each with a rule and a recommendation.
- A `run` question goes to the manager. For the root, the host takes the recommendation.
- A `user` question goes up to the host, which removes duplicates (the same rule and text). The answer goes to each
  unit that asked it.

### 10.2 Budget

- Each unit meters the cost of its model tokens (`MODEL_PRICES`), and its summary gives the spend of its subtree.
- The run budget of G6 gives a notice at the budget and at each doubling of it (D23). Units and subtrees have no budget
  (SG15).

### 10.3 Delivery

Node opens one draft PR by default. Use [`--delivery stacked`](swarm-delivery.md) for a sequence of drafts.
The root interfaces go first, then each active subtree in start order. The host checks each proposed revision
and combines groups until their oracles pass. Read `swarm-delivery.json`, check CI and merge in order.
The host never merges a swarm draft. The Worker returns the checked overlay to its administrator.

For a single draft, the host limits the description. Above 200 units or 60,000 bytes of PR text, it gives a
short summary with the assembled revision. The complete evidence stays in `report.md` in the run directory.

## 11. Fit with the current system

### 11.1 Keep

- For all units: the design rules, D11, G6, the evidence check, the egress, and the keys in the host.
- For the agent of each unit: `openAgent`, `runTurn` and `submitOnce`.
- The review loop, for interfaces, oracle files, programs, strict paths and samples.
- Profiles, for default oracles (the checks and the targeted tests), static rules and strict paths.
- `workspace.ts` rails and `usage.ts`, for the scope and the spend of each unit.
- The simulation test, for the engine at scale with faults.

### 11.2 Replace

Section 3 parts, replaced by phase:

- **S0**, for all workflows: a log with views behind the `Ledger` interface, the pool (Node first), and the list of
  section 9.1 in place of Fable 5.2, Opus 5.5 and Sol 6.1.
- **S1**, for swarm runs: hub and spoke, and blobs, manifests and overlays in place of git trees (S4 for all).
- **S2**, for swarm runs: jobs that run to their end in place of D12 turn times and killed jobs (S4 for all).
- **S4**: a root plan unit of depth 1 in place of the stages of the development workflow, and program units on the
  pool in place of the units of research stages 6 and 7.

## 12. Examples

### 12.1 A program and its residue

Ask: replace `log.info(msg, meta)` with `logger.info({ msg, ...meta })` at 12,000 call sites in 3,000 files.

1. The root plan makes one program unit for each of 40 packages, with the typecheck and the package tests as oracle.
2. Each program writes a codemod. The pool runs it with one file in each shard, then the oracle (mode `unit`).
3. Each program agent starts a build unit for each failed shard, 150 in all.
4. After the unions of the programs, the union of the root runs `ci`.

Sessions: 1 plan, 40 programs and about 150 build units.

### 12.2 A rewrite with a differential oracle

Ask: port `src/parser/` (60 modules) to Rust, with the old parser as the oracle.

1. The root plan writes the interfaces (the crate layout and the FFI signatures) and a differential test for each
   module, and the strict review loop reads them.
2. 6 plan units of 10 modules start one build unit for each module. Each test `fails` on the base.
3. Each build unit passes its test, which it cannot write. The union of the root runs all tests and the benchmarks.

## 13. Measurements

Targets:

- Control cost for each unit (object requests, log rows and storage): at most 5% of the model cost of a build unit.
- Scheduler time for each unit, from 10^3 to 10^6 scripted units: the same, within 20%.
- `user` questions: at most 1 for each 1,000 units.

Each report also gives:

- The median model cost of a build unit, and the spend of each subtree.
- The jobs from kept results, and the failed shards.
- The sample findings for each 100 build units.
- The first-session passes for each model (SG4).
- The union failures, new plans and manager turns of each plan unit (SG1).
- The root reports for each 1,000 units.

### 13.1 Read the progress of a run

Use `npm run -s swarm-watch -- --run <id> --json` for one read-only snapshot. For a new run, replace `--run <id>`
with `--new`. The JSON gives the state, open question count, unit counts from subtree summaries, the last reported
spend, the budget, token counts and check counts. Summaries can lag. The watch reads up to 2,000 child entries and
lists up to 20 unit IDs with their states, failures and blocks first. `truncated` marks an entry or display limit.
Use `--unit <unit-id>` in place of `--json` to inspect a unit.

At a ready or failed result, the host writes `swarm-metrics.json` next to `report.md`. These fields are in version 1.

- `modelCost.missingUsage` counts agents with turns but no usage row. `modelCost.usd` is null if usage is missing
  or if a model has no price. An explicit zero row counts as measured. `pricedUsd` counts the known part.
  `budgetReached` uses the run budget of section 10.2. Machine costs are separate.
- `ended` counts cancelled and replaced units, their turns and model cost. A replacement can keep work from
  the previous unit. `shards` counts the last run of each program.
- `jobs.total` counts pool results. `kept` counts those from saved results and `flakyCommands` counts distinct
  flaky commands. These counts include all stages.
- `assembly` is null before the first measured root check. `owners` and `failedOwners` describe the latest check.
  `attempts`, `failedAttempts`, `commands`, `submitted` and `shared` sum completed checks. `shared` counts identical
  command requests combined before submission. `repeatedRevision` counts consecutive checks on the same tree.
  Each attempt checks all current obligations, including on a repeated revision. `lastFailure` keeps the revision,
  count and up to 10 owner IDs of the last rejection, also after a successful repair.

### 13.2 Measure the scheduler locally

Run `node --disable-warning=ExperimentalWarning scripts/scale.ts --units 10000 --json`.
The three-level fixture rounds to 10,187 units. One development run reached READY with 21,361 messages,
362,265 ledger rows, 160,448,512 bytes on disk and 31.4 MiB peak sampled heap. It took 255.3 seconds
excluding forced garbage collection, with other tests on the same host. This checks the scheduler only.
No model calls, build jobs or comparison to a different revision enter this number.

## 14. Decisions

| # | Conflict | Decision |
| --- | --- | --- |
| SD1 | The host or the agents direct the units | Hub and spoke. Each agent directs only its own children, with tools that the host checks. Peers never direct or send messages to each other. Build units direct nobody. Reports go only to the manager. In swarm runs, SD1 replaces RD1. |
| SD2 | One agent for each unit, or code first | Code first. A program unit does the work that a script can do. Agents do the residue. |
| SD3 | A review or a check of each unit | An oracle that the unit did not write checks each unit. Reviews go to interfaces, oracles, programs and strict paths. Samples cover the other build units. |
| SD4 | Siblings work together, or share only frozen interfaces | Frozen interfaces and separate scopes. A change goes up to the agent that froze the interface, as a new version. |
| SD5 | Run state as last values, or as a log | A log with views. The `Ledger` interface stays, as a view. |
| SD6 | One object for each run, or for each unit | One for each unit. Each plan unit manages its children and makes their union. |
| SD7 | Git trees in the run object, or blobs by hash | Blobs, manifests and overlays. Git only at delivery. |
| SD8 | One box for each run, hands for all agents, or a job pool | A pool of jobs, with keys from their inputs. A machine runs only implementation or research work. A plan or program agent can get a nanocode hand for one turn. |
| SD9 | Turns fit in one alarm call (D12), or a reset is normal | Normal. A job runs to its end when its caller stops (section 8.1). D12 stays for the current workflows until S4. |
| SD10 | Cheap models for build units, or frontier models | One allowed list for all workflows (section 9.1). Each unit names its model. |
| SD11 | One PR for each run, or for each subtree | Node defaults to one draft. Stacked drafts start with root interfaces and combine subtrees until their checks pass. The user merges. |
| SD12 | A budget for each subtree, or for the run | One for the run (G6). Units and subtrees meter their spend, with no limit (SG15). |
| SD13 | Each unit asks the user, or the tree answers first | The manager answers `run` questions, and the host for the root, with the recommendation (D11). The host removes duplicate `user` questions. |
| SD14 | nanocode subagents in swarm agents, or none | Inside a unit only. Subagents share the workspace, scope, oracle and session of their unit, so their messages stay in it. They cannot call the direction tools or `report`, so hub and spoke holds between units. |

## 15. Gaps

| # | Gap | Default |
| --- | --- | --- |
| SG1 | No host check tells a good plan or manager from a bad one | The report gives the union failures, new plans and manager turns of each plan unit, and the limits come from them. |
| SG2 | Work without a mechanical oracle, for example UI or docs | It stays in the development workflow. |
| SG3 | Flaky oracles | One more run for each failed key in a run. The report names each flaky command. |
| SG4 | The model for each kind | Opus 5.5, until S1 measures the first-session pass rate and cost of each model. |
| SG5 | Provider rate limits | Optional rolling windows before a model request. Node shares SQLite per account, the Worker shares a Durable Object per provider. |
| SG6 | The cost of one object for each build unit | S2 measures it. Above 5% of the model cost of a build unit, one object holds a group of them. |
| SG7 | Delivery limits: files in a PR, Git Data API blobs, CI time | Stacked delivery limits each group to 3,000 files. |
| SG8 | Setup needs the network, and jobs have none | Worker swarm setup runs offline. Put dependencies in the image. |
| SG9 | A subtree that cannot pass the root oracle alone | The host combines groups until the prefix passes. |
| SG10 | The base moves in a long run | The run base stays frozen. See [delivery](swarm-delivery.md) for the checks on a moved base. |
| SG11 | The job queue on Cloudflare | Worker swarm jobs use a Durable Object per run and job key. |
| SG12 | A store for 10^6 logs on Node | SQLite for S1 and S2. Postgres when a scripted run of 10^6 units needs it. |
| SG13 | Open-weight models, for example Qwen and Kimi, for simple tasks | Not in the allowed list. The user adds them later. |
| SG14 | Models that nanocode-ts does not list | The pinned build does not list Opus 5.6, so Opus 5.6 turns fail, and it stays off the list until a build lists it. |
| SG15 | Limits on spend and retries for each unit or subtree | None in the core (D23). A later policy layer can add them. |

## 16. Build plan

The exit runs below are acceptance targets. A scripted run measures scheduling, without live model calls.
S4 shares the depth-one scheduler for development and the ordered program pool for swarm checks and research.
A completed research step skips job construction. Development still uses Git branches. D12 still applies to
older Worker hosts. Keep their recovery paths until in-flight runs can migrate safely.

- **S0**, for all workflows: the log behind `Ledger`, the pool on Node (Docker) and on Cloudflare, and the allowed list
  (SG14). Exit: all tests pass, no local command runs on the host machine, the simulation makes each run again from
  its log, and each default role uses an allowed model.
- **S1**: units in one object, with the three kinds, the rails, the union, the direction tools, subagents and
  overlays, at a depth of at most 2. Exit: one real program with residue, one real build fan-out, and plans with and
  without scouts, with the measurements of section 13.
- **S2**: one object for each unit, summaries, messages, wake-ups, jobs that run to their end, and questions without
  duplicates. Exit: 10^5 scripted units on Cloudflare and 10^6 on Node at the same cost for each unit, and 10^3 real
  units.
- **S3**: samples, interface versions and nanocode hands. Exit: one module rewritten with a differential oracle, in
  PRs.
- **S4**: the development workflow as a root plan of depth 1, and the research fan-out as program units, with no git
  trees in SQL and no D12. Exit: the tests of all workflows pass on the engine.

### 16.1 The steps of S1

Each step is one PR, on Node first.

- **S1.1**: overlays on a base tree (section 7), and a job pool of checkouts of the base.
- **S1.2**: the unit record, and the rails of section 5.
- **S1.3**: build units under the root plan: the union, the oracles, one PR for the run, and a CLI.
- **S1.4**: program units: the script, the shards, and the build units of the failed shards.
- **S1.5**: managers at depth 2: the direction tools, wake-ups, questions, and subagents.
- **S1.6**: the static rules on each overlay, the measurements of section 13, and the exit runs #177, #172, #185 and
  #186.

### 16.2 The steps of S2

- **S2.1**: job keys and kept results in the Node pool, and flaky commands (section 8.1, SG3).
- **S2.2**: the scheduler visits only the units that changed.
- **S2.3**: the limits of a real run of 10^3 units: the state file at most one time in each second above 1 MB, a depth
  of 5, and job slots.
- **S2.4**: the summary of each subtree in the log and the report (section 6).
- **S2.5**: one object for each unit, with its log and views in the store, and no idle unit in memory. Built on Node:
  each unit is a `UnitLogic` (src/core/unit-host.ts) that changes other units only by messages.
- **S2.6**: the usage of each agent under its own key.
- **S2.7**: jobs that run to their end when the process of the host stops.
- **S2.8**: one Durable Object per unit, private questions, bounded model and job starts, SQLite recovery and a
  checked artifact. See [Worker setup](swarm-worker.md) and [the CLI](sophon.md#operate-a-worker-swarm).
- **S2.9**: the exit runs. Built: `scripts/scale.ts` runs scripted trees of up to 1,000,101 units on the SQLite ledger.
