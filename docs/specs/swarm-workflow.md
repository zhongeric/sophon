# Spec: the swarm workflow

Status: S1 with its exit runs, interface versions (`interfaces`, section 4.6), and S2.1 to S2.7 are built on Node. S2.8 has its first three steps (section 16).

The swarm workflow does work of any size. Agents select how to do the work, programs and agents do it, and machines
check it. The design rules of `AGENTS.md`, the principles of the development workflow and D11 stay.

Terms:

- **Unit**: one part of the work, with a scope, an oracle and a model. A run is a tree of units.
- **Scope**: the paths that a unit can write.
- **Oracle**: the commands and frozen test files that decide whether a unit passes.
- **Interface**: a file that a plan unit freezes before its children start, for example a type, a signature or a schema.
- **Manager**: the agent of the parent unit.
- **Job**: one command on one tree (section 7), on a machine of **the pool**.
- **Unit object**: the log, agent session and child state of one unit. A Durable Object on Cloudflare, an actor in the
  process on Node.

## 1. The directive

- The cost of each unit is the same in a run of 10 units and of 10^6 units.
- Fan-out and depth are settings: fan-out to the power of the depth. Only the work limits the run size.
- Most model calls go to decisions. Code does the work that repeats.

## 2. First principles

1. **No part holds all units.** An object or a log holds one unit and its direct children.
2. **Code before agents, agents before machines.** Model calls cost most, machine time less, storage least.
3. **Checks give trust, not reviews.** Each unit has an oracle that it did not write.
4. **Units have only frozen interfaces in common.** Scopes do not overlap.
5. **A failure stays local, and it is data.** Only a root failure fails the run.
6. **The log is the truth.** States, reports and the inbox are views of logs. Recovery is a replay.
7. **Hub and spoke.** The host starts and sees only the root. Each agent directs only its own children, and only they
   report to it.
8. **Rails, not trust in managers.** The host checks each direction (section 5).
9. **The attention of the user stays the same.** Questions go up without duplicates.

## 3. Where the current system stops

Today one object for each issue or PR holds the ledger, trees and sessions, in 128 MB and one alarm call at a time.
`Ledger` keeps only the last value of each key, and key names are a contract. Git trees in SQL stop at 3,000 files, and
the freeze holds the tarball in memory. Fan-out is fixed: 4 bugs reviewers, 4 patch agents, `--parallel` builders, 32
research units. The review loop cost increases with the diff. Each turn fits in one alarm call (D12), with turn times,
planned stops and killed jobs.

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

The root is a plan unit. Scope: the repository minus the protected paths. Oracle: `ci` of the base config and the checks
of the confirmed ask.

### 4.2 Kinds

Each unit has one agent session.

- **plan** submits interfaces, oracle files and child units. The host checks the rails, commits the interfaces and
  oracle files, and starts the children.
- **program** submits a script, shards and an oracle mode. The host runs the script on each shard, then the oracle, and
  sends the failed shards to the agent in one report.
- **build** submits an overlay in its scope. The host runs the oracle on the base tree with the overlay.
- **A shard** is a job on part of the files of a program, for example 10 files.
- Oracle mode `shard` runs the oracle on each shard, with its files in `{files}`. Mode `unit` runs it one time. A shard
  fails when the output names it by path, or by a base name that only one file has. A failure with no name fails no
  shard, but the union must pass.
- The agent repairs failed shards with a changed script, or with build units whose first overlay is the script output.
- The union of a program is the outputs of its passed shards and the overlays of its build units.
- The script is in `.program/` in each job tree, and not in shard outputs, so delivery never gets it.

### 4.3 Direction

Plan and program agents, also the root, have these tools:

- `start`: starts child units.
- `message`: gives a child a new turn with a text.
- `replace`: stops a child and starts a new unit in its place, on the same or another model.
- `cancel`: stops a child.
- `answer`: answers the `run` questions of children (section 10.1).
- `interfaces`: gives a new interface version (section 4.6).
- `report`: sends `done` (after the union, section 4.4), `failed` or `blocked` to the manager.
- `wait_reports`: ends the turn until child reports come. Refused when no child can report.

Also:

- **Wake-ups.** Waiting reports start one manager turn, at most one time in each 60 s. Idle managers cost nothing.
- Managers cannot change or skip the host steps: job retries, oracle gates, the union check, the sample and limits.
- A plan writes in its scope until its first `start`. Then its files are frozen, and it writes only them, in a draft
  (section 4.6).
- A new child also reads the changes of siblings that reported `done`.
- A turn that ends with an error is a `failed` report, or a failed run for the root.
- **nanocode subagents** (SD14), for example scouts for a scope, share the workspace, scope and oracle of their unit,
  and can send messages to each other. A part that needs its own scope or oracle is a unit. The guidelines tell an agent
  when to use which.

### 4.4 The union

The gate of a `done` report:

1. The host makes the union of the child overlays, and checks again that no two overlays write one path.
2. It runs the oracle of the unit on the new tree.
3. A pass sends the report to the manager. For the root, delivery starts (section 10.3).
4. A failure refuses the report, with the output, so the agent can direct its children again.

### 4.5 Failures

- **A job** (a lost machine or a timeout): the pool runs it again on another machine, at most 3 times.
- **A turn** (no network, a stalled stream or a busy provider): the host asks again in the same session for about 40
  minutes, then fails the turn.
- **A unit**: its manager sends a message, a replacement, a new plan or a cancel, or reports `failed`.
- **The root**: the run fails, with its report.

### 4.6 Interface changes

A child that needs an interface change reports `blocked` with a request: the file, the change and the reason. The
request goes up to the plan that froze the file. In one turn, that agent gives a new version with `interfaces`, or a
reason to refuse each request.

- **The draft.** After the first `start`, plan writes go to its draft (`overlay:<id>/draft`), on its overlay, and only
  to frozen files. Only the plan reads the draft.
- **Versions.** The first `start` gives version 1. `interfaces` with a reason moves the draft into the plan overlay as
  the next version. It is refused when the draft changes nothing. The plan record keeps the version.
- **After a new version**, the strict review loop reads the interface diff. Each idle child whose last report is `done`
  runs its oracle again with its overlay, or its union for a manager. A failure adds a `failed` report with the version
  and output, which `wait_reports` accepts. Running children get the new version in their oracle runs and workspace.
- **No loop.** The run fails when the root reports `blocked` with questions 3 times in a row with no accepted `start`,
  `message`, `replace`, `cancel`, `answer` or `interfaces` of the root, and no new unit report, between them. The run
  report gives the reason. The root record keeps the count for a resumed run.

## 5. Rails

The host checks each rule. No rule is a prompt.

- **At each new unit:**
  - A child scope is inside its parent scope. Sibling scopes do not overlap (also at the union).
  - Each child has an oracle. Its commands come from the base config or the root oracle, with `{files}` or `{tests}` for
    frozen files.
  - The oracle gives its `base` result on the base tree, as jobs. A `fails` oracle that cannot fail is refused.
  - At most 200 children for each plan, a depth of 5, and 100,000 shards for each program.
  - Each unit uses an allowed model (section 9.1), as does each subagent and model request.
- **At each write** (`guard`, `allowFiles`): a unit writes only in its scope. Plan interfaces and oracle files are
  outside each child scope.
- **At each tool call:** a manager directs only its own children. Siblings send no messages to each other. Build units
  have no direction tools. Subagents cannot call the direction tools or `report` (SD14).
- **Before the children start:** the strict review loop passes on the interfaces and oracle files.
- **At each `done` report:** the static rules of the matched profiles pass on the changes of the unit itself. The
  manager answers each sample finding: fixed, with the change, or skipped, with the reason.
- **At the union:** a build unit with a strict path (D20) gets the strict review loop on its overlay, not a sample.
- **At each job:** no secret and no network. The job token reads only the blobs of its tree.

## 6. Logs and views

- Each unit object has one append-only log: each change of a unit (proposed, accepted, refused, started, passed,
  failed), turns, jobs, submits, directions, questions, answers, interface versions, spend and messages.
- Views are caches of the log: the child table, the ready queue, the subtree spend and the summary. The host makes a
  lost or wrong view again from the log.
- **Summaries go up** at most one time in each 10 s: counts by state, spend and open `user` questions. The status
  comment, the inbox (D21), the report and the host terminal (D24) show the root summary.
- **Messages** between objects are log events with a sequence number, sent again until the receiver accepts. The
  receiver applies each pair of sender and sequence one time.
- **`Ledger` becomes a view**: `put` adds an event, and `get` gives the last value of the key.

## 7. Trees

- **Blobs** are bytes with their SHA-256 as their name: in R2 on Cloudflare, in a directory on Node (`DataStore`).
- **A tree** is a manifest, a sorted map of paths to blob IDs and modes. A manifest is a blob, so its hash is the tree
  ID.
- **An overlay** is the changes of one unit to its base tree: a manifest of the changed paths, and the deleted paths.
- **The workspace** of an agent is the in-process shell over the base tree and the overlay. It gets a blob only when the
  agent reads its file, through the cache of the object.
- **Git is only an export**, at delivery (section 10.3). No git trees in SQL.
- The run freezes its base, the tree of the base commit, at the start.

## 8. Machines

### 8.1 Jobs

```ts
type Job = { tree: string; command: string; image: string; env: string[]; timeout_ms: number; outputs?: string[] }
type JobResult = { exit_code: number | null; output: string; outputs: string | null; ended_at: number } // outputs: a manifest ID
```

- **The job key is the SHA-256 of the job.** The pool keeps the result of each key, at no cost for a second run. On
  Node, the key also includes the setup command, which is not a job there.
- A failed key runs again one time in a run, before a repair (D14, SG3).
- **A job runs to its end when its caller stops.** After a reset, a new call with the same inputs finds the job by its
  key. A reset costs one replay, so swarm units need no turn times, planned stops or killed jobs (D12).

### 8.2 The pool

- Machines run only programs, oracles, tests, setups and research commands.
- The queue gives a job to a free machine that has its base, when there is one. A machine pulls only blobs that are not
  in its cache.
- Repository setup is a job, with the hashes of the lock files in its key. Its output is an archive, for example of
  `node_modules`, so each setup runs one time.
- The pool size is a setting. When the capacity refuses a start, the job waits.
- **On Node, the pool is Docker containers** of `containers/build`. No command runs on the host machine, so test code
  cannot read `.secrets/`, the ledger or the run journals.

### 8.3 nanocode hands

A plan or program agent that needs real commands, for example a build or a profiler, can get a pool machine with the
tree of the unit for one turn, as a nanocode hand. The pool then removes the tree. Build agents get no hand.

## 9. Agents and review

### 9.1 Models

- The allowed list for all workflows: Opus 5.5, Astra 6, Astra 6.2, Sol 6.2 and Fable 5.2. Opus 5.6 joins when the
  pinned nanocode-ts build lists it (SG14).
- Each unit names its model, by default Opus 5.5.
- The build units of one parent share the prompt start (role, interfaces, oracle), for the provider prompt cache.

### 9.2 Review

- **The oracle chain.** Each plan sets the oracles of its children. Each union runs the oracle of its unit, so each
  level finds the errors of the level below.
- **The strict review loop** reads the interfaces and oracle files of each plan, and each program.
- **Samples.** After a union, a new context-free bugs reviewer reads a random 2% (at least 1) of the passed build units.
  Each finding with evidence goes to the manager (section 5), and doubles the sample rate of the unit, up to 100%.

## 10. The user

### 10.1 Questions

- A unit asks only in a `blocked` result, with questions, each with a rule and a recommendation.
- A `run` question goes to the manager. For the root, the host takes the recommendation.
- A `user` question goes up to the host, which removes duplicates (the same rule and text). The answer goes to each unit
  that asked.

### 10.2 Budget

- Each unit meters its model token cost (`MODEL_PRICES`).
- The run budget of G6 is a guideline (D23): a notice at the budget and at each doubling. Units and subtrees have no
  budget (SG15).

### 10.3 Delivery

- The root interfaces go first, in one PR. Then each subtree of a child of the root gets a PR after its union, in the
  sequence of its dependencies.
- Each PR gets CI and the base merge of D16. Its report lists the reviews of its interfaces, programs and samples.
- The user merges, or the host with the `merge` permission of the config.

## 11. Fit with the current system

### 11.1 Keep

- For all units: the design rules, D11, G6, the evidence check, the egress and the keys in the host.
- `openAgent`, `runTurn`, `submitOnce` for each unit agent. `workspace.ts` rails for scopes. `usage.ts` for spend.
- The review loop for interfaces, oracle files, programs, strict paths and samples.
- Profiles for default oracles (the checks and the targeted tests), static rules and strict paths.
- The simulation test for the engine at scale, with faults.

### 11.2 Replace

- **S0, all workflows:** a log with views behind the same `Ledger` interface. The pool, with blobs pulled and results
  kept, not one box for each run with pushed files (Node first). The list of section 9.1, not Fable 5.2, Opus 5.5 and
  Sol 6.1.
- **S1 for swarm runs:** hub and spoke, not host direction of each step. Blobs, manifests and overlays, not git trees in
  the run object (S4 for all).
- **S2 for swarm runs:** jobs that run to their end, not D12 turn times and killed jobs (S4 for all).
- **S4:** a root plan of depth 1, not the fixed stages of the development workflow. Program units on the pool, not the
  units of research stages 6 and 7.

## 12. Examples

### 12.1 A program and its residue

Ask: replace `log.info(msg, meta)` with `logger.info({ msg, ...meta })` at 12,000 call sites in 3,000 files.

1. The root plan starts 40 program units with no interfaces, one for each package, each with the typecheck and the
   targeted tests of the package as its oracle.
2. Each program runs a codemod with one file in each shard, then the oracle one time (mode `unit`).
3. For each of the 150 failed shards, its program agent starts a build unit on the codemod output.
4. The unions pass up to the root, whose union runs `ci`. Sessions: 1 plan, 40 programs and about 150 build units.

### 12.2 A rewrite with a differential oracle

Ask: port `src/parser/` (60 modules) to Rust, with the old parser as the oracle.

1. The root plan writes the interfaces (the crate layout and the FFI signatures) and, for each module, a differential
   test of the old and new output on a corpus, for the strict review loop.
2. The root starts 6 plan units for groups of 10 modules. Each starts a build unit for each module, whose test `fails`
   on the base, because the module does not exist.
3. The root union runs all differential tests and the benchmarks of the root oracle.

## 13. Measurements

Each report gives:

- Control cost for each unit (object requests, log rows, storage): at most 5% of the model cost of a build unit.
- Scheduler time for each unit, from 10^3 to 10^6 scripted units: the same, within 20%.
- `user` questions for each 1,000 units: at most 1.
- From S1: the median model cost of a build unit, and plans with and without scouts (union failures, new plans, cost).
- With no target: subtree spend, failed shards, first-session pass rate for each model (SG4), jobs answered from kept
  results, union failures, new plans and manager turns for each plan unit (SG1), sample findings for each 100 build
  units, and reports to the root agent for each 1,000 units.

## 14. Decisions

- **SD1** (the host or agents direct the units): Hub and spoke (principle 7), with tools that the host checks (section
  5). In swarm runs, SD1 replaces RD1.
- **SD2** (one agent for each unit, or code first): Code first: program units, and agents for the residue.
- **SD3** (a review or a check of each unit): An oracle that the unit did not write. Reviews and samples as in section
  9.2.
- **SD4** (siblings work together, or share only frozen interfaces): Frozen interfaces and separate scopes. Changes go
  up as new versions (section 4.6).
- **SD5** (run state as the last value of each key, or a log): A log with views. `Ledger` stays, as a view.
- **SD6** (one object for each run, or for each unit): For each unit.
- **SD7** (git trees in the run object, or blobs by hash): Blobs by hash (section 7).
- **SD8** (one box for each run, nanocode hands for all agents, or a pool of jobs): A pool of jobs (section 8), and
  hands for one turn (section 8.3).
- **SD9** (each turn fits in one alarm call (D12), or a reset in a turn is normal): Normal (section 8.1). D12 stays for
  the current workflows until S4.
- **SD10** (cheap models for build units, or one list of frontier models): One allowed list (section 9.1).
- **SD11** (one PR for each run, or for each subtree of a child of the root): For each such subtree (section 10.3).
- **SD12** (a budget for each subtree, or for the run): For the run (section 10.2).
- **SD13** (each unit asks the user, or the tree answers first): The tree first (section 10.1).
- **SD14** (nanocode subagents in swarm agents, or none): Inside a unit only, in its session, with no direction tools or
  `report` (section 4.3). Hub and spoke holds between units.

## 15. Gaps

- **SG1** (no host check tells a good plan or manager from a bad one): The report gives the union failures, new plans
  and manager turns of each plan unit, and limits come from them.
- **SG2** (work with no mechanical oracle, for example UI, docs and product decisions): It stays in the development
  workflow.
- **SG3** (flaky oracles): One more run for each failed key in a run. A pass after a failure marks the command as flaky
  in the report.
- **SG4** (the model for each kind): Opus 5.5, until S1 measures the first-session pass rate and cost of each allowed
  model.
- **SG5** (provider rate limits): One object for each provider account counts the requests of all runs. A unit starts
  only when its account has capacity.
- **SG6** (the cost of one object for each build unit): S2 measures it. Above 5% of the model cost of a build unit, one
  object holds a group of build units.
- **SG7** (delivery limits: files in a PR, blobs through the Git Data API, CI time): The host refuses a plan that gives
  a child of the root more than 3,000 files.
- **SG8** (setup needs the network, and jobs have none): Setup jobs get the network, on machines that run no other jobs.
- **SG9** (a subtree that cannot pass the root oracle alone): The plan marks such subtrees, and they go in one PR.
- **SG10** (the base moves in a long run): The run base stays frozen. Each PR gets the base merge of D16.
- **SG11** (the job queue on Cloudflare): A queue in pool objects, divided by job key, until a measurement shows a need
  for Cloudflare Queues.
- **SG12** (a store for 10^6 logs on Node): SQLite for S1 and S2. Postgres when a scripted run of 10^6 units needs it.
- **SG13** (open-weight models, for example Qwen and Kimi, for very simple tasks): Not in the allowed list. The user
  adds them later.
- **SG14** (models that nanocode-ts does not list): S0 moved the pin to a build with Astra 6.2 and Sol 6.2. Turns on
  Opus 5.6 fail on it, so Opus 5.6 stays off the list until a build lists it.
- **SG15** (limits on spend and retries for each unit or subtree): None in the core. The G6 run budget only gives
  notices (D23). A later policy layer can add limits and smart retries.

## 16. Build plan

- **S0**: For all workflows: the log behind `Ledger`, the pool (job keys, kept results) on Node (Docker) and Cloudflare,
  and the allowed list on a nanocode-ts build that lists its models (SG14). Exit: All tests pass. A local run runs no
  command on the host machine. The simulation makes each run again from its log. No default role uses a model outside
  the list.
- **S1**: Units in one object (section 16.1), at a depth of at most 2. Exit: One real program with residue and one real
  build fan-out, with the measurements of section 13. Plans with and without scouts, compared.
- **S2**: One object for each unit, summaries, messages, wake-ups, jobs that run to their end, and questions without
  duplicates. Exit: 10^5 scripted units on Cloudflare and 10^6 on Node, at the same cost for each unit. 10^3 real units.
- **S3**: Samples, interface versions, and nanocode hands for one turn. Exit: The rewrite of one module with a
  differential oracle, delivered in PRs.
- **S4**: The development workflow as a root plan of depth 1. The research fan-out as program units. No git trees in SQL
  and no D12 in any workflow. Exit: The tests of all workflows pass on the engine.

### 16.1 The steps of S1

On Node first, one PR for each step:

- **S1.1**: overlays on a base tree, and a job pool of checkouts of the base on Node.
- **S1.2**: the unit record, and the rails as checks.
- **S1.3**: build units under the root plan, the union, the oracles, one PR for the run, and a CLI. Until S1.5, a failed
  unit gets one more session on the other model family, and a failed root oracle one repair unit.
- **S1.4**: program units, shards, and build units for failed shards.
- **S1.5**: managers at depth 2: the direction tools, wake-ups, questions, and subagents.
- **S1.6**: the static rules on each overlay, the measurements of section 13, and the exit runs:
  - #177, a program with residue: the script did 19 of 44 files, a build unit the other 25, after the fix of #176.
  - #172, a build fan-out of three units. The root replaced one, because its oracle needed the work of another.
  - #185 and #186, plans with and without scouts: the same counts and cost.

### 16.2 The steps of S2

On Node first:

- **S2.1**: job keys and kept results in the Node pool, one more run of a failed key, and flaky commands in the report.
- **S2.2**: the scheduler visits only changed units. Scripted runs of 100 and 1,000 units check the ledger reads for
  each unit.
- **S2.3**: the limits of a real run of 10^3 units: the state file at most one time in each second above 1 MB, a depth
  of 5, and job slots that run at the same time.
- **S2.4**: the summary of each subtree in the log and the report.
- **S2.5**: one object for each unit, with its log and views in the store, no idle unit in memory, and messages between
  objects.
  - Step 1 (built): no workspace for a queued turn, and the swarm ledger in SQLite. Less than 10 KB of heap for each
    unit at 10^4 scripted units, not 38 KB.
  - Step 2 (built): a `UnitLogic` (src/core/unit-host.ts) for each unit, in src/core/workflows/swarm/, changes other
    units only by the messages of src/core/messages.ts. Node hosts these objects. At 1,000 and 10,000 scripted units, no
    object writes the ledger of another, and the messages for each unit stay within 1.2 times.
- **S2.6**: the usage of each agent under its own key.
- **S2.7**: jobs that run to their end when the host process stops.
- **S2.8**: one Durable Object for each unit on Cloudflare.
  - Step 1 (built): the Durable Object of one unit object with its message log, in a tree of 1,000 objects under
    wrangler dev.
  - Step 2 (built): a Durable Object hosts any `UnitLogic`, with `wakeAt` as its alarm, in a tree of 1,000 objects with
    faults.
  - Step 3 (built): the swarm engine of S2.5 under wrangler dev, with scripted turns (src/cloudflare/swarm-objects.ts).
    Each object builds its services from its own ledger and the run input as a blob ID. With faults, at 100 and 991
    units, each unit gets 4.02 and 3.86 requests, 30.40 and 30.56 rows, and 2.08 and 1.94 alarms.
- **S2.9**: the exit runs. Part 1 (built): `scripts/scale.ts` runs a scripted tree of depth 3 on the SQLite ledger. The
  ledger view goes to its file at most one time in each second, not at each put (10 times slower at 1,000 units).
  - For each unit at 2,955, 10,187 and 99,499 units: 2.64, 2.87 and 2.17 ms, 34.9, 35.0 and 34.6 ledger rows, 14.3, 14.2
    and 14.0 KB of ledger, and 2.00, 2.05 and 2.04 messages. Peak heap: 17.2, 19.6 and 85.1 MB (0.9 KB for each unit at
    99,499).
  - 1,000,101 units on the host machine: ready, with 34.3 ledger rows, 14.1 KB of ledger and 2.02 messages for each
    unit, and a peak heap of 624 MB (0.64 KB for each unit). The machine slept, so the time is not a measure.
