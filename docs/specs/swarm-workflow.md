# Spec: the swarm workflow

Status: S1 is built on Node, and its exit runs are done (section 16.1). Interface versions (`interfaces`, section 4.6) are built on Node. S2.1 to S2.7 are built on Node, and S2.8 has its first three steps (section 16.2). Section 16 is the build plan.

This spec defines how agent-factory does work of any size, up to millions of units in one run, when the work divides
that far. Agents select how to do the work. Programs and many agents do it. Machines check it. The host starts the
root, and each agent directs only its own children.

The spec starts from first principles. When a part of the current system cannot operate at this scale, the spec
replaces it (section 11). The design rules of `AGENTS.md`, the principles of the development workflow and D11 stay. In
swarm runs, SD1 replaces RD1.

Terms:

- **A unit** is one part of the work, with a scope, an oracle and a model. A run is a tree of units.
- **The scope** of a unit is the list of paths that it can write.
- **The oracle** of a unit is the commands and the frozen test files that decide whether the unit passes.
- **An interface** is a file that a plan unit freezes before its children start, for example a type, a signature or
  a schema.
- **The manager** of a unit is the agent of its parent, a plan or program agent. The host manages only the root.
- **A tree** is a manifest of paths and blob IDs. **An overlay** is the changes of one unit to its base tree.
- **A job** is one command on one tree, on a machine of **the pool**.
- **A shard** is one part of the files of a program, for example 10 files. Each shard is one job.
- **A sample** is a random part of the build units that passed, 2% by default and at least 1. A new reviewer reads it
  after a union.
- **A unit object** holds one unit: its log, its agent session and the state of its children. On Cloudflare, it is a
  Durable Object. On Node, it is an actor in the process.

## 1. The directive

- The cost of each unit is the same in a run of 10 units and in a run of 10^6 units.
- Fan-out and depth are settings. Only the work limits the size of a run. The run budget gives notices (D23).
- Most model calls go to decisions about the work. Code does the work that repeats.

## 2. First principles

1. **No part holds all units.** Each object and each log holds one unit and the state of its direct children. Thus
   the cost of each unit stays the same when the run becomes larger.
2. **Code before agents, agents before machines.** A model call costs the most, machine time costs less, and storage
   costs the least. One agent writes a program, and machines apply it to many files. Agents plan, read, write and
   review without a machine. A machine runs only the work of implementation or research: programs, oracles, tests,
   setups and research commands.
3. **Checks give trust, not reviews.** Nobody can read 10^6 diffs. Each unit has an oracle that it did not write.
   Reviewers read only the parts that affect many units: interfaces, oracles and programs. A sample covers the rest.
4. **Units have only frozen interfaces in common.** Their scopes do not overlap, so the union of their overlays has no
   conflicts.
5. **A failure stays local, and it is data.** A lost machine, a reset or a bad unit causes a retry, a repair or a
   report to the manager. Only a failure of the root fails the run.
6. **The log is the truth.** Each unit object adds events to its log and never changes them. States, reports and the
   inbox are views of logs. Recovery is a replay.
7. **Hub and spoke.** The host starts the root. Each agent with children directs only those children, and their
   reports go only to it. Peer units never direct or send messages to each other, and build units direct nobody. Thus
   the host sees only the root.
8. **Rails, not trust in managers.** Each direction of an agent is a tool call that the host checks against the rails
   (section 5). Agents submit plans, programs and overlays as data.
9. **The attention of the user stays the same.** Questions go up the tree, and the host removes duplicates. The user
   sees decisions, not units.

## 3. Where the current system stops

| Part | Today | Limit | Swarm |
| --- | --- | --- | --- |
| Brain | One object for each issue or PR holds the ledger, the trees and all sessions | 128 MB of memory, one alarm call at a time | One object for each unit |
| Direction | The host directs each step | Each report and each decision goes through the host | Hub and spoke: each agent directs only its own children |
| Run state | `Ledger` keeps the last value of each key | No history. Key names are a compatibility contract | An append-only log in each object, with views |
| Trees | Git trees in the SQL of the run object | 3,000 files. The freeze holds the tarball in memory | Blobs by hash in R2, with manifests and overlays |
| Machines | One container for each run. The object pushes the files to it | One machine for each run | A pool. Machines pull blobs by hash. The pool keeps job results |
| Fan-out | 4 bugs reviewers, 4 patch agents, `--parallel` builders, 32 research units | Fixed in code | Fan-out to the power of the depth |
| Review | The review loop on each change | The cost increases with the diff | Interfaces, oracles, programs and samples |
| Turns | Each turn fits in one alarm call (D12) | Turn times, planned stops, killed jobs | A reset in a turn costs one replay |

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

The root is a plan unit. Its scope is the repository, minus the protected paths. Its oracle is the `ci` of the base
config and the checks of the confirmed ask.

### 4.2 Kinds

| Kind | Agent | Submits | Then the host |
| --- | --- | --- | --- |
| plan | One session, which then manages its children | Interfaces, oracle files and child units | Checks the rails (section 5), commits the interfaces and the oracle files, runs the strict review on them, and starts the children |
| program | One session, which then manages its build units | A script, its shards and an oracle mode | Runs the script on each shard in the pool, then the oracle. The failed shards go to the program agent in one report |
| build | One session | An overlay in its scope | Runs the oracle on the base tree with the overlay. A pass goes to the manager |

- The oracle mode of a program is `shard` or `unit`. With `shard`, the oracle runs on each shard, with the files of
  the shard in `{files}`. With `unit`, the oracle runs one time on all shards, and the host finds the failed shards by
  the paths in the output, or by a base name that only one file has. A failure without a name fails no shard, but the
  union of the program must still pass its oracle.
- For failed shards, the program agent can change the script and run it again, or start build units. A build unit for
  a failed shard gets the output of the script as its first overlay.
- The union of a program unit is the outputs of its passed shards and the overlays of its build units.
- The script of a program is in `.program/` in the tree of each of its jobs. The output of a shard is the changes of
  the script to the files of the shard. Thus delivery never gets the script.

### 4.3 Direction

Each plan or program agent, also the root agent, manages its own children with these tools. Each tool acts only on
the children of the caller.

| Tool | Effect |
| --- | --- |
| `start` | Starts child units. They must pass the rails of section 5 |
| `message` | Gives a child a new turn, with the text of the manager |
| `replace` | Stops a child and starts a new unit in its place, on the same model or another model |
| `cancel` | Stops a child |
| `answer` | Answers the `run` questions of the children. A `user` question goes up (D11) |
| `interfaces` | Gives a new version of the interfaces that the unit froze (section 4.6) |
| `report` | Sends the result of the unit to its manager: `done`, `failed` or `blocked`. `done` needs the union (section 4.4) |
| `wait_reports` | Ends the turn of the manager. Its next turn gets the reports of its children. The host refuses it when no child can send a report |

- **Wake-ups.** Between turns, a manager session waits and costs nothing. When reports of its children wait, the host
  starts one turn with all of them, at most one time in each 60 s.
- **The host keeps these steps at all levels:** the job retries, the oracle gates, the union check, the sample and the
  limits. A manager cannot change or skip them.
- Before its first `start`, a plan writes in its scope. Its files at that start are its frozen files. After that
  start, it writes only its frozen files, in a draft (section 4.6). A new child also reads the changes of the siblings
  that reported `done`, for example to fix a union that failed.
- A turn that ends with an error is a `failed` report to the manager of the unit. For the root, the run fails.
- **nanocode subagents** work inside a unit, for example scouts that survey a scope, or helpers for a few files. They
  share the workspace, the scope and the oracle of the unit, and they can send messages to each other. They cannot call
  the direction tools or `report`, so they never reach another unit (SD14). The guidelines tell an agent when to use
  them. A subagent takes a small part that needs no oracle of its own. A unit takes a part that needs its own scope or
  oracle.

### 4.4 The union

The union is the gate of a `done` report.

1. The host makes the union of the overlays of the children of the unit. It makes sure again that no two overlays
   write one path.
2. The host runs the oracle of the unit on the new tree.
3. On a pass, the report goes to the manager. For the root, delivery starts (section 10.3).
4. On a failure, the host refuses the report and gives the failed output to the agent of the unit. The agent can then
   direct its children again, for example with a repair unit.

### 4.5 Failures

| Failure | Who answers | Answer |
| --- | --- | --- |
| A job: a lost machine or a timeout | The pool | It runs the job again on another machine, at most 3 times |
| A turn: no network, a stalled stream or a busy provider | The host | It asks again in the same session, for about 40 minutes. Then the turn fails |
| A unit fails | Its manager | A message, a replacement, a new plan or a cancel. When the manager cannot make its subtree pass, it reports `failed` |
| The root fails | The host | The run fails, with its report |

### 4.6 Interface changes

A child cannot write an interface, because interfaces are outside its scope. When it needs a change, it reports
`blocked` with an interface request: the file, the change and the reason. The request goes up the tree, through each
manager, to the plan unit that froze the file. That agent examines all its requests in one turn. It gives a new
version with `interfaces`, or a reason to refuse each request.

- **The draft.** After its first `start`, each write of a plan goes to its draft (`overlay:<id>/draft`), on its
  overlay. The host refuses each write outside its frozen files, also a new file in its scope. Only the plan reads its
  draft. Its children and its union do not.
- **Versions.** The first `start` gives version 1. `interfaces` with a reason puts the draft into the overlay of the
  plan, removes all entries from the draft, and gives the next version. The host refuses it when the draft changes
  nothing. The record of the plan keeps the version.

After a new version:

- The strict review loop reads the interface diff.
- Each idle child whose last report is `done` runs its oracle again on the new version, with its overlay, or with its
  union for a manager. A pass keeps its report. A failure adds a `failed` report of the child, with the version and
  the failed output. Its manager gets it at its next turn. `wait_reports` accepts a manager with such reports.
- Each child that runs reads the new version in its oracle runs, and in its workspace at its next turn.

**No loop.** The run fails when the root reports `blocked` with questions 3 times in a row, and nothing changes between
these reports. A change is an accepted `start`, `message`, `replace`, `cancel`, `answer` or `interfaces` of the
root, or a new report of a unit. The report of the run gives the reason. The record of the root keeps the count, so a
resumed run keeps it.

## 5. Rails

The host checks each rule. No rule is a prompt.

| Rule | When |
| --- | --- |
| The scope of a child is inside the scope of its parent. The scopes of siblings do not overlap | Each new unit, and the union |
| A unit writes only in its scope. The interfaces and the oracle files of a plan are outside the scope of each child | Each write (`guard`, `allowFiles`) |
| A manager directs only its own children. Siblings never send messages to each other. A build unit has no direction tools | Each tool call |
| Only the agent of a unit calls the direction tools and `report`. Its nanocode subagents cannot (SD14) | Each tool call |
| Each child has an oracle. Each oracle command is a command of the base config or of the root oracle, with `{files}` or `{tests}` for frozen files | Each new unit |
| The oracle gives its `base` result on the base tree. Thus the host refuses a `fails` oracle that cannot fail | Each new unit, as jobs |
| Each unit and each subagent uses a model of the allowed list (section 9.1) | Each new unit, and each model request |
| At most 200 children for each plan unit, a depth of 5, and 100,000 shards for each program | Each new unit |
| The static rules of the matched profiles pass on each overlay | Each `done` report, on the changes that the unit made itself |
| The strict review loop passes on the interfaces and the oracle files before the children start | Host step |
| A build unit with a strict path (D20) gets the strict review loop on its overlay, not a sample | The union |
| A manager answers each finding of a sample: fixed, with the change, or skipped, with the reason | `report` |
| A job gets no secret and no network. Its token reads only the blobs of its tree | Each job |

## 6. Logs and views

- Each unit object has one append-only log. Its events record each change of a unit: proposed, accepted, refused,
  started, passed and failed. The log also records turns, jobs, submits, directions, questions, answers, interface
  versions, spend and messages.
- Views are caches of the log: the table of children, the queue of children that are ready, the spend of the subtree
  and the summary. The host makes a lost or wrong view again from the log.
- **Reports go to the manager, and summaries go up.** A unit sends its results, failures and questions only to its
  manager. It also sends a summary up the tree, at most one time in each 10 s. A summary has the counts by state, the
  spend and the open `user` questions. The status comment, the inbox (D21), the report and the terminal of a host
  (D24) show the root summary. Thus the host gets counts from the deep levels, not reports.
- **Messages** between objects are events too. The sender adds a message with a sequence number to its log, and sends
  it again until the receiver accepts it. The receiver records each pair of sender and sequence one time. Thus each
  message has one effect.
- **The current `Ledger` becomes a view.** `put` adds an event, and `get` gives the last value of the key. Thus the
  current workflows get a history, with no change to their calls.

## 7. Trees

- **Blobs** are bytes with their SHA-256 as their name: in R2 on Cloudflare, and in a directory on Node (`DataStore`).
- **A manifest** is a sorted map of paths to blob IDs and modes. It is a blob too, so the ID of a tree is the hash of
  its manifest.
- **An overlay** is a manifest of the changed paths, with a list of the deleted paths.
- **The workspace** of an agent is the in-process shell over the base tree and the overlay. The agent writes only the
  overlay, in its scope. The shell gets a blob only when the agent reads its file. The object keeps a cache of blobs.
- **Git is only an export.** The host writes git objects at delivery (section 10.3). The run keeps no git trees in SQL.
- The run freezes its base at the start: the tree of the base commit.

## 8. Machines

### 8.1 Jobs

```ts
type Job = { tree: string; command: string; image: string; env: string[]; timeout_ms: number; outputs?: string[] }
type JobResult = { exit_code: number | null; output: string; outputs: string | null; ended_at: number } // outputs: a manifest ID
```

- **The key of a job is the SHA-256 of the job.** The same key gives the same result, so the pool keeps each result.
  A result from the pool costs nothing. On Node, the key also includes the setup command, which is not a job there
  (section 8.2).
- A failed key runs again one time in a run, before a repair (D14). A pass after a failure marks the command as flaky
  in the report.
- **A job runs to its end when its caller stops.** A tool call that waits for a job can stop in a reset. The model
  then gets an unknown outcome from nanocode. When it calls again with the same inputs, the call finds the job by its
  key. Thus a reset in a turn costs one replay, and swarm units need no turn times, planned stops or killed jobs (D12).

### 8.2 The pool

- Machines take jobs from a queue. A machine gets the manifest of the job, then only the blobs that are not in its
  cache. The cache is always correct, because each blob has its hash as its name.
- The setup of a repository is a job too. Its key includes the hashes of the lock files, and its output is an archive,
  for example of `node_modules`. Thus the pool runs each setup one time, and the machines get its archive.
- The queue gives a job to a free machine that has its base, when there is one.
- The pool size is a setting. When the capacity refuses a start, the job waits, as in the scan pool today.
- **On Node, the pool is Docker containers** of `containers/build`. No command runs on the machine of the host.
  Today, test code can read `.secrets/`, the ledger and the journals of a run. In the pool, it cannot.

### 8.3 nanocode hands

When its work needs real commands, a plan or program agent can get a machine of the pool for one turn. Examples
are a build or a profiler. The machine attaches to the session of the agent as a nanocode hand, with the tree of the
unit. At the end of the turn, the pool removes the tree from the machine. Build agents get no hand. Their only
commands are the oracle and the tests, as jobs.

## 9. Agents and review

### 9.1 Models

- The allowed list of agent-factory, for all workflows, is Opus 5.5, Astra 6, Astra 6.2, Sol 6.2 and Fable 5.2. The
  host refuses each other model. Opus 5.6 joins the list when the pinned nanocode-ts build lists it (SG14).
- Each unit names its model. The default is Opus 5.5 for each kind.
- The build units of one parent get the same start of the prompt: the role, the interfaces and the oracle. Thus the
  prompt cache of the provider serves it.

### 9.2 Review

- **The oracle chain.** The root oracle comes from the base config and the confirmed ask. Each plan sets the oracles of
  its children. Each union runs the oracle of the unit. Thus each level finds the errors of the level below it.
- **The strict review loop** reads the parts that affect many units: the interfaces and oracle files of each plan, and
  each program.
- **Samples.** After a union, the host selects the sample, and a context-free bugs reviewer reads it. Each finding with
  evidence goes to the manager of the unit, which must answer it (section 5). A finding also makes the sample rate of
  that unit two times larger, to at most 100%.

## 10. The user

### 10.1 Questions

- D11 stays. A unit asks only in a `blocked` result, with questions, each with a rule and a recommendation.
- A `run` question goes to the manager of the unit. For the root, the host takes the recommendation.
- A `user` question goes up through each manager to the host. The host removes duplicates, that is, questions with the
  same rule and text. Thus the user answers each question one time, and the answer goes to each unit that asked it.

### 10.2 Budget

- Each unit meters the cost of its model tokens (`MODEL_PRICES`). Each summary gives the spend of its subtree.
- The run budget of G6 is a guideline (D23): a notice at the budget and at each doubling of it. Units and subtrees
  have no budget of their own, so a retry never stops at a limit of a unit (SG15).

### 10.3 Delivery

- The interfaces of the root go first, in one PR. Then each subtree of a child of the root goes in a PR of its own,
  after its union, in the sequence of its dependencies.
- Each PR gets CI and the base merge of D16, as a development PR does. Its report lists the reviews of its
  interfaces, programs and samples.
- The user merges, or the `merge` permission of the config lets the host merge.

## 11. Fit with the current system

### 11.1 Keep

| Part | Use |
| --- | --- |
| The design rules, D11, G6, the evidence check, the egress, and the keys in the host | All units |
| `openAgent`, `runTurn`, `submitOnce` | The agent of each unit |
| The review loop | Interfaces, oracle files, programs, strict paths and samples |
| Profiles | Default oracles (the checks and the targeted tests), static rules and strict paths |
| The rails of `workspace.ts` | The scope of each unit |
| `usage.ts` | The spend of each unit |
| The simulation test | The engine at scale, with faults |

### 11.2 Replace

| Today | Replacement | Phase |
| --- | --- | --- |
| `Ledger` keeps the last value | A log with views, with the same interface | S0, all workflows |
| One box for each run, with files pushed to it | The pool, with blobs pulled and results kept | S0, all workflows. Node first |
| The allowed list: Fable 5.2, Opus 5.5 and Sol 6.1 | The list of section 9.1 | S0, all workflows |
| The host directs each step | Hub and spoke: each agent directs only its own children | S1 for swarm runs |
| Git trees in the run object | Blobs, manifests and overlays. Git only at delivery | S1 for swarm runs, S4 for all |
| D12 turn times and killed jobs | Jobs that run to their end | S2 for swarm runs, S4 for all |
| The fixed stages of the development workflow | A root plan unit of depth 1 | S4 |
| The units of research stages 6 and 7 | Program units on the pool | S4 |

## 12. Examples

### 12.1 A program and its residue

Ask: replace `log.info(msg, meta)` with `logger.info({ msg, ...meta })` at 12,000 call sites in 3,000 files.

1. The root plan makes one program unit for each of 40 packages, with no interfaces. The oracle of each is the
   typecheck and the targeted tests of its package. The root agent manages these 40 units.
2. Each program writes a codemod. The pool runs it on its package, with one file in each shard. Then the pool runs
   the oracle one time (mode `unit`).
3. 150 shards fail in all. Each program agent gets its failed shards in one report.
4. Each program agent starts a build unit for each of its failed shards, with the output of the codemod as its start.
   It manages these build units. Neither the root agent nor the host sees their reports.
5. Each program unit reports `done` after its union. Then the root agent reports `done`, and its union runs `ci`.

Sessions: 1 plan, 40 programs and about 150 build units, for 3,000 files.

### 12.2 A rewrite with a differential oracle

Ask: port `src/parser/` (60 modules) to Rust, with the old parser as the oracle.

1. The root plan writes the interfaces: the layout of the crate and the FFI signatures. It also writes the oracle
   files: for each module, a differential test that compares the old and the new output on a corpus.
2. The strict review loop reads the interfaces and the tests.
3. The root plan makes 6 plan units, one for each group of 10 modules. The root agent manages these 6 units.
4. Each of the 6 agents starts a build unit for each module of its group, and manages them. Each test `fails` on
   the base, because the module does not exist.
5. Each build unit can read the interfaces and its test, but cannot write them. It passes its test.
6. Each group reports `done` after its union. The union of the root runs all differential tests and the benchmarks of
   the root oracle.

## 13. Measurements

The directive is true only when the numbers show it. Each report gives these:

| Measure | Target |
| --- | --- |
| Control cost for each unit: object requests, log rows and storage | At most 5% of the model cost of a build unit |
| Scheduler time for each unit, from 10^3 to 10^6 scripted units | The same, within 20% |
| Model cost for each build unit, median | S1 measures it |
| Spend for each subtree | In the report |
| Shards that fail a program | In the report |
| Build units that pass in their first session, for each model | In the report (SG4) |
| Jobs that the pool answers from its results | In the report |
| Union failures, new plans and manager turns for each plan unit | In the report (SG1) |
| Findings in samples, for each 100 build units | In the report |
| Reports that reach the root agent, for each 1,000 units | In the report |
| Plans with scouts and without them: union failures, new plans and cost | S1 compares them |
| `user` questions for each 1,000 units | At most 1 |

## 14. Decisions

| # | Conflict | Decision |
| --- | --- | --- |
| SD1 | The host directs each unit, or agents direct the units below them | Hub and spoke. The host starts the root. Each agent directs only its own children, with tools that the host checks. Peers never direct or send messages to each other, and build units direct nobody. Reports go only to the manager. In swarm runs, SD1 replaces RD1. |
| SD2 | One agent for each unit, or code first | Code first. A program unit does the work that a script can do, and agents do the residue. |
| SD3 | A review of each unit, or a check of each unit | An oracle that the unit did not write checks each unit. Reviews go to the interfaces, the oracles, the programs and the strict paths. Samples cover the other build units. |
| SD4 | Siblings work together, or have only frozen interfaces in common | Frozen interfaces and separate scopes. A change goes up to the agent that froze the interface, as a new version. |
| SD5 | Run state as the last value of each key, or as a log | A log with views. The `Ledger` interface stays, as a view. |
| SD6 | One object for each run, or one for each unit | One for each unit. Each plan unit manages its children and makes their union. |
| SD7 | Git trees in the run object, or blobs by hash | Blobs, manifests and overlays. Git only at delivery. |
| SD8 | One box for each run, nanocode hands for all agents, or a pool of jobs | A pool of jobs, with each key from its inputs. A machine runs only the work of implementation or research. A plan or program agent can get a machine as a nanocode hand for one turn, when its work needs real commands. |
| SD9 | Each turn fits in one alarm call (D12), or a reset in a turn is normal | Normal. A job runs to its end when its caller stops, so the next call finds it. D12 stays for the current workflows until S4. |
| SD10 | Cheap models for build units, or one list of frontier models | One allowed list for all workflows: Opus 5.5, Astra 6, Astra 6.2, Sol 6.2 and Fable 5.2, and Opus 5.6 when nanocode-ts lists it. Each unit names its model. |
| SD11 | One PR for each run, or one for each subtree of a child of the root | The root interfaces first, then one PR for each subtree of a child of the root. Only the user or the `merge` permission merges. |
| SD12 | A budget for each subtree, or one for the run | One for the run (G6). Units and subtrees meter their spend, but have no limit. A later policy layer can add limits and smart retries (SG15). |
| SD13 | Each unit asks the user, or the tree answers first | The manager answers `run` questions. For the root, the host takes the recommendation (D11). The host removes duplicate `user` questions. |
| SD14 | nanocode subagents in swarm agents, or none | Inside a unit only. Subagents share the workspace, the scope and the oracle of their unit, and can send messages to each other. Each unit has its own session, so their messages stay in the unit. They cannot call the direction tools or `report`, so hub and spoke holds between units. |

## 15. Gaps

| # | Gap | Default |
| --- | --- | --- |
| SG1 | No host check can tell a good plan or a good manager from a bad one | The report gives the union failures, the new plans and the manager turns of each plan unit. The limits come from these numbers. |
| SG2 | Work without a mechanical oracle, for example UI, docs and product decisions | It is not a build unit. It stays in the development workflow, with the review loop. |
| SG3 | Flaky oracles | One more run for each failed key in a run. The report names each flaky command. |
| SG4 | The model for each kind | Opus 5.5 for each kind, until S1 measures the pass rate in the first session and the cost of each allowed model. |
| SG5 | Rate limits of the providers | One object for each provider account counts the requests of all runs. A unit starts only when the account has capacity. |
| SG6 | The cost of one object for each build unit | S2 measures it. When the object cost is more than 5% of the model cost of a build unit, one object holds a group of build units. |
| SG7 | Delivery limits: files in a PR, blobs through the Git Data API, CI time | The host refuses a plan that gives a child of the root more than 3,000 files. |
| SG8 | Setup needs the network, and jobs have none | Setup jobs run with the network, on machines that run no other jobs. Other jobs get no network. |
| SG9 | A subtree that cannot pass the root oracle alone | The plan marks such subtrees, and they go in one PR. |
| SG10 | The base moves in a long run | The run base stays frozen. Each PR gets the base merge of D16. |
| SG11 | The job queue on Cloudflare | A queue in pool objects, divided by job key, until a measurement shows that Cloudflare Queues are necessary. |
| SG12 | A store for 10^6 logs on Node | SQLite for S1 and S2. Postgres when a scripted run of 10^6 units needs it. |
| SG13 | Open-weight models, for example Qwen and Kimi, for very simple tasks | Not in the allowed list. The user adds them later. |
| SG14 | Models that nanocode-ts does not list | S0 moved the pin to a build with Astra 6.2 and Sol 6.2. That build does not list Opus 5.6, and each turn on it fails, so Opus 5.6 stays off the allowed list until a build lists it. |
| SG15 | Limits on spend and retries for each unit or subtree | None in the core. The run budget of G6 gives notices and stops nothing (D23). A later policy layer can add limits and smart retries. |

## 16. Build plan

| Phase | Scope | Exit |
| --- | --- | --- |
| S0 | The log behind `Ledger`. The pool, with job keys from inputs and kept results, on Node (Docker) and on Cloudflare. The allowed list of section 9.1 for all workflows, on a nanocode-ts build that lists its models (SG14). The current workflows use all three. | All tests pass. A local run runs no command on the machine of the host. The simulation makes each run again from its log. No default role uses a model outside the list. |
| S1 | Units in one object: plan, program and build, the rails, the union, the direction tools and subagents of section 4.3, and blobs with overlays. A depth of at most 2. | One real program with residue and one real build fan-out, each with the measurements of section 13. Plans with and without scouts, compared. |
| S2 | One object for each unit, summaries, messages, wake-ups, jobs that run to their end, and questions without duplicates. | 10^5 scripted units on Cloudflare and 10^6 on Node, with the same cost for each unit. 10^3 real units. |
| S3 | Samples, interface versions, and nanocode hands for one turn. | The rewrite of one module with a differential oracle, delivered in PRs. |
| S4 | The development workflow as a root plan of depth 1. The research fan-out as program units. No git trees in SQL and no D12 in any workflow. | The tests of all workflows pass on the engine. |

### 16.1 The steps of S1

S1 runs on Node first. Each step is a PR of its own.

| Step | Scope |
| --- | --- |
| S1.1 | Overlays on a base tree (section 7), and a job pool of checkouts of the base on Node. |
| S1.2 | The unit record, and the rails of section 5 as checks. |
| S1.3 | Build units under the root plan: the union, the oracles, one PR for the run, and a CLI. Until S1.5, the host gives a failed unit one more session on the other model family, and a failed root oracle one repair unit. |
| S1.4 | Program units: the script, the shards, and the build units of the failed shards. |
| S1.5 | Managers at depth 2: the direction tools, wake-ups, questions, and subagents in a unit. |
| S1.6 | The static rules on each overlay, the measurements of section 13 in the report, and the real runs of the exit. |

The runs of the exit, each with the measurements of section 13 in its PR:

| Exit item | Run | Result |
| --- | --- | --- |
| A program with residue | #177 | The script did 19 of 44 files. A build unit did the other 25. The program then put the changes of the unit into its script, because a failure without a path blocked its union (fixed in #176). |
| A build fan-out | #172 | Three build units at the same time. The root gave one of them an oracle that needed the work of another, and replaced it when that work was done. |
| Plans with and without scouts | #185, #186 | One ask, two runs: the same counts of units, turns and refused reports, and the same cost. One run of each shows no difference. #185 merged, because its code reads the usage of one agent at the end of a turn, not of all agents. |

### 16.2 The steps of S2

S2 runs on Node first.

| Step | Scope |
| --- | --- |
| S2.1 | Job keys and kept results in the Node pool, one more run of a failed key, and the flaky commands in the report (section 8.1, SG3). |
| S2.2 | The scheduler visits only the units that changed. A scripted run of 100 and 1,000 units checks the reads of the ledger for each unit. |
| S2.3 | The limits of a real run of 10^3 units: the state file at most one time in each second above 1 MB, a depth of 5, and job slots that run at the same time. |
| S2.4 | The summary of each subtree: the units by state, the spend and the open user questions, in the log and the report (section 6). |
| S2.5 | One object for each unit: its log and views in the store, and no idle unit in memory. Messages between objects. Step 1 (built): no workspace for a queued turn, and the ledger of a swarm run in SQLite. A scripted run of 10^4 units holds less than 10 KB of heap for each unit, not 38 KB. Step 2 (built): the engine is a `UnitLogic` (src/core/unit-host.ts) for each unit, in src/core/workflows/swarm/, which changes other units only by the messages of src/core/messages.ts, and Node hosts these objects. At 1,000 and 10,000 scripted units, no object writes the ledger of another, and the messages for each unit stay within 1.2 times. |
| S2.6 | The usage of each agent under its own key. Today one key holds the usage of all agents, so each model call writes the usage of the whole run. |
| S2.7 | Jobs that run to their end when the process of the host stops. |
| S2.8 | One Durable Object for each unit on Cloudflare. Step 1 (built): the Durable Object of one unit object, with its message log, and a tree of 1,000 objects under wrangler dev. Step 2 (built): a Durable Object hosts any `UnitLogic`: its ledger, its messages, and `wakeAt` as its alarm. A tree of 1,000 objects with faults under wrangler dev. Step 3 (built): the swarm engine of S2.5 on this host, with scripted turns (src/cloudflare/swarm-objects.ts). Each object builds its services from the input of the run as a blob ID and its own ledger. Under wrangler dev with faults, at 100 and 991 units, each unit gets 4.02 and 3.86 requests, 30.40 and 30.56 rows, and 2.08 and 1.94 alarms. |
| S2.9 | The runs of the exit. Part 1 (built): `scripts/scale.ts` runs a scripted tree of depth 3 on the SQLite ledger. The view of the ledger now goes to its file at most one time in each second, not at each put. Each put wrote the whole state, so a run of 1,000 units took 10 times longer. At 2,955, 10,187 and 99,499 units, each unit takes 2.64, 2.87 and 2.17 ms, 34.9, 35.0 and 34.6 ledger rows, 14.3, 14.2 and 14.0 KB of ledger, and 2.00, 2.05 and 2.04 messages. The peak heap is 17.2, 19.6 and 85.1 MB, that is, 0.9 KB for each unit at 99,499 units. A run of 1,000,101 units on the machine of the host, not in a test job, ended ready with 34.3 ledger rows, 14.1 KB of ledger and 2.02 messages for each unit, and a peak heap of 624 MB (0.64 KB for each unit). Its time is not a measure, because the machine slept during the run. |
