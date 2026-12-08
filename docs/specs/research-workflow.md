# Spec: the research workflow

Status: R1 is built, locally and on Cloudflare: part 1 (stages 0 to 4) and part 2 (stages 5, 6, 9 and 11). Section 11
is the build plan.

The **research workflow** is the third workflow of agent-factory. A swarm of agents reads large public data, makes
hypotheses, tests them, and reports a candidate or a calibrated null. The design is domain-neutral. A domain, for
example transit searches in public sky data, is config and guides in the research repository, never in agent-factory.

Terms:

- **The notebook**: the research repository that a run reads and writes, as a target repository is for the other
  workflows. It holds the programs, preregistrations, analysis code and dossiers.
- **A program**: one research question, a GitHub issue in the notebook.
- **The domain**: the research config of the notebook (section 6.3): its data origins, holdout, guides, checklist and
  commands.
- **An artifact**: a file that a run made or fetched, stored by the hash of its bytes, with its source.

## 1. Principles

The principles of the development workflow apply. These come from them.

1. **The host fans out.** A swarm is many agents that the host schedules. No agent decides the next stage or starts
   the agents of another stage.
2. **Code searches, agents judge.** A frozen pipeline sweeps the data. Agents write the pipeline, make the hypotheses,
   screen the top candidates and vet the top few. Agent turns scale with hypotheses and candidates, not with the data.
3. **Research rules are rails.** Preregistration, blinding, known-object recovery, injection-recovery, a fresh-session
   challenge and reproduction are host checks, not prompts (section 4).
4. **A calibrated result passes.** A null with its coverage and completeness is a PASS. An agent cannot pass a run
   because it finds something, so no agent has a reason to overclaim.
5. **Evidence is an artifact.** Each claim cites an artifact that a recorded command or fetch made, with a quote that
   the host finds in it.

## 2. A research run, next to a development run

| | Development run | Research run |
| --- | --- | --- |
| Ask | an issue in the target repository | a program: an issue in the notebook |
| Unit of work | a plan task | a hypothesis, then its candidates |
| Fan-out | at most 8 tasks, from the plan | hypotheses, candidate batches and data partitions |
| Agents read | the repository | the notebook, artifacts, and allowlisted origins through the host egress |
| Commands run on | the build box | the build box, with the notebook's setup |
| Check | CI, then the review loop | calibration, skeptic review, the holdout test, reproduction |
| Output | a ready PR | a dossier PR in the notebook: a candidate, or a calibrated null |
| Outward action | the user merges | the user merges. Submission to an outside body is a later workflow with a `/go` |

## 3. The lifecycle

```
0 Intake ─▶ 1 Survey ─▶ 2 Hypotheses (swarm) ─▶ 3 Pick (the user)
  ─▶ 4 Prereg (freeze) ─▶ 5 Build the search ─▶ 6 Calibrate
  ─▶ 7 Sweep (code, fan-out) ─▶ 8 Screen (swarm) ─▶ 9 Vet: skeptic loop, x2 with the family swap
  ─▶ 10 Holdout test ─▶ 11 Dossier PR ─▶ the user merges
```

| Stage | Like | Who | What the host enforces |
| --- | --- | --- | --- |
| 0 Intake | intake | intake agent, read-only, with the domain's egress | No spend before the user confirms the program. The same batch asks the cost cap, a guideline (D23): a notice at the cap and at each doubling of it. |
| 1 Survey | spec | surveyors at the same time, one for each lens of the domain (for example literature, known objects, data coverage) | Each claim cites an artifact with a quote that the host finds in it. |
| 2 Hypotheses | step 1 reviewers | generators on different model families and lenses | Schema: statement, why past work missed it, data, test, kill criterion, cost. The host merges duplicates by their data and test. |
| 3 Pick | gate, held findings | the user | No spend on a hypothesis that the user did not pick. |
| 4 Prereg | plan (one planner, D7) | one preregistrar | The core sections and the domain's sections. The host commits `prereg/<hypothesis>-v<n>.md`, records its hash and protects the path. A change is a new version with a reason. |
| 5 Build | build | builder, on a branch of the notebook | Writes only `analysis/<id>/`, so a prereg puts a changed search there, not in the domain's package. Checkpoints and static rules as in a development run. |
| 6 Calibrate | done-looks-like | host | Runs `known` and `inject` on the search partition. With a fan-out config (section 6.3), the box runs `plan`, then `fetch` for each target. The units run on scan boxes in a pool of `parallel` (default 32), and `merge` gives the `known` and `inject` outputs. Recall under the prereg threshold goes back to the builder, two rounds at most, then the host stops with a blocker and asks the user. After a calibration passes, the host runs `analyze` as a detached job on a new clean checkout of the calibrated commit. A failed analysis goes back to the builder one time, in a round of its own, then the host stops with a blocker. |
| 7 Sweep | none | host, on scan boxes | One time for each frozen prereg, after the analysis passes. `fetch` runs for each target on a scan box with egress, in a pool of `fetch_parallel`. `unit` runs on a scan box without egress, and fails without a start when its fetch failed. `merge` gives the candidate table, an artifact. The data files go to the data store. A failed sweep stops the run with a blocker. |
| 8 Screen | light reviewer | screeners, in batches | Each label cites an artifact. One screener labels each batch. A `not sure` label goes to a second screener on the other family. |
| 9 Vet | full review loop | skeptic tracks, then the analyst answers as the patch agent does, then late skeptics on the other family | Context-free skeptics. The evidence check on artifacts. The analyst marks each objection addressed or conceded. A conceded critical or high objection goes to the user. The domain's checks are host findings. Skeptics, analyst and writer get the analysis outputs as artifacts. After analyst changes, the analysis runs again, and a failure stops the run with a blocker. |
| 10 Holdout | none | host | Only `evaluate` in stage 10 and `reproduce` in stage 11 can read the holdout (section 4). The host runs `evaluate` on the holdout with the frozen prereg. Its output is the outcome: recovered, inconsistent, excluded or insufficient. |
| 11 Dossier | ready PR | writer, then the code review loop on the analysis code | Each number cites an artifact. Each item of the domain's checklist is ruled out, open or not tested. Coverage and completeness. After review fixes, the analysis runs again, and a failure or a changed analysis hash fails the run, with the PR as a draft. The host runs `reproduce` on a clean box and compares the calibration and analysis hashes. |

The fan-out of stage 6 and the sweep of stage 7 share these rules:

- `plan` runs on a clean checkout. A plan target in the holdout file fails the round before a fetch or a unit starts.
- Each fetch and each unit is a ledger step. A job over 3 times its expected time, on a lost box, or with a non-zero
  exit starts again on another box, at most 3 times. Then `merge` gets it as failed.
- `merge` runs on a new clean checkout, with the declared `fetch` outputs of each done fetch at their paths.
- A `fetch` output in the units directory, or a file and a directory at the same path, fails the round.

With the standing answers of D11 (`questions: "recommended"` in the notebook config), no stage asks the user. The host
confirms the program, takes the recommended cap, picks the first hypothesis, approves each prereg and accepts each
conceded objection. A blocker still stops the run.

### Scout

Scout is a smaller, read-only workflow on a cron trigger and a Durable Object alarm (phase R4). It reads the domain's
`feeds`, for example new papers, alerts and data releases. Screeners match each item to the open programs and the
notebook's interests. The host posts a weekly digest issue and opens proposal issues. A proposal becomes a program
only when the user labels it.

## 4. Research rules as rails

| Rule | How the host enforces it |
| --- | --- |
| Recover known objects before you trust a search | The prereg names a known set and a recall threshold. Stage 6 runs it. The sweep does not start under the threshold. |
| Measure completeness and false positives with injections | The `inject` command of the domain. The dossier requires the completeness and false-positive artifacts. |
| Write thresholds and predictions before the data | The prereg is frozen: a hash in the ledger and a protected path. The domain config on the base branch defines the holdout. The egress refuses the holdout to agents from the run's start, before a prereg exists. It refuses the holdout to box commands only after RG1. Only the host uses the holdout, in stages 10 and 11. |
| A fresh session challenges the analysis | Skeptics are new sessions that never see the analyst's conversation. Late skeptics use the other model family. |
| Reproduce | Each fetch is an artifact with its URL, query, time and hash. The host runs `reproduce` before the dossier PR. |
| Publish nulls | A calibrated null is a PASS, with coverage, completeness and the count of trials in the program. |
| Say what is ruled out | The dossier gives each item of the domain's checklist a status and its evidence. |

## 5. The swarm

- **Breadth:** the host maps one role over many items (lenses, candidate batches, partitions) in a bounded pool. Each
  item is a ledger step, so a resumed run does not run it again.
- **Depth:** in one turn, a surveyor or the analyst can start nanocode subagents, as builders can. Only the root agent
  submits. In each root turn, `openAgent` limits the subagents that run at the same time, the subagents that start,
  and their tokens. In `roles.ts`, a role gets limits, no subagents, or no limit. A spawn over a limit fails with an
  error that the agent sees.
- **Diversity:** generators and skeptics get different model families and lenses, because agents of one family can
  share a mistake. The family-swap check applies to the skeptic passes.
- **Models:** each role uses a model of the one allowed list of agent-factory (SD10 of the swarm spec).

## 6. Fit with the code

### 6.1 Reuse without change

| Part | Use |
| --- | --- |
| `agent.ts`: `runTurn`, `submitOnce` | every role |
| `ledger.ts`: `step` | every stage, partition and batch |
| `questions.ts`: `Channel`, `asker`, `/answer` | intake, pick, prereg approval, held objections |
| `workspace.ts`: `readOnly`, `guard`, `allowFiles` | read-only skeptics, the builder's scope, the protected `prereg/` |
| `cloudflare/box.ts`: `Box`. Locally, `Machine` (`checks.ts`, `node/machine.ts`) | the box of each run on Cloudflare, and the machine of a local run |
| `platform.ts`: `Branches`, `PullRequests` | the notebook is a git repository. The dossier is a PR |
| the code review loop | the analysis code of the dossier PR |
| `cloudflare/runs.ts` | a `ResearchRuns` object, one for each program |

### 6.2 Core changes

Each is a separate PR, useful to the other workflows or off for them.

| Change | Where | Why |
| --- | --- | --- |
| Usage and a cost budget | `agent.ts` (`model.call.completed` events), the ledger, the reports | G6, RG2. |
| Artifacts | `platform.ts` and both platforms | A content-addressed store. Local: a directory. Cloudflare: the object storage of the run. The ledger holds IDs, never bulk data. |
| Egress with provenance | `agent.ts` (`web_search`, `fetch`), `workspace.ts` (shell `fetch`), `egress.ts` (the egress and the run lock) | A role can reach allowlisted origins. Other roles stay offline. The egress refuses the holdout to agents from intake, and sets a maximum size for each response and each request (`max_request_bytes`, default 8 KiB for the URL, headers and body). Each response body is an artifact, and its JSON provenance record is a second artifact, with its ID in the `x-provenance-id` header. `openAgent` uses the egress. The shell uses it only when the host gives `hostFetch` to the workspace layout. |
| Evidence on artifacts | `findings.ts` | A location can be `artifact:<id>` with a line or no line. The fragment rules stay. |
| `python` profile | `profiles.ts`, the build image | Notebooks are Python. The setup of the repository installs the domain's packages. |
| Roles by workflow | `roles.ts` | The research roles in a table of their own. |
| A bounded pool | `plan.ts` (`waves`) | Sweeps, screens and generators. |
| Subagent limits | `agent.ts` (`openAgent`), `subagents.ts`, `roles.ts` | RD1. Section 5 gives the limits. |

### 6.3 The domain, in the notebook

The research config is a `research` field of `.agent-factory.json` in the notebook, with files beside it. The host
reads it from the base branch, so a run cannot change its own rails.

```json
{
  "research": {
    "egress": ["archive.example.org", "export.arxiv.org"],
    "holdout": "research/holdout.json",
    "lenses": { "survey": ["literature", "known objects", "data coverage"], "skeptic": ["systematics", "contamination", "known", "statistics"] },
    "guides": "research/guides",
    "checklist": "research/checklist.md",
    "prereg_sections": ["Known set", "Injection grid", "Holdout"],
    "commands": {
      "known": "python -m search.known {prereg}",
      "inject": "python -m search.inject {prereg}",
      "analyze": "python -m search.analyze {prereg}",
      "evaluate": "python -m search.evaluate {prereg}",
      "reproduce": "python -m search.reproduce {prereg}",
      "plan": "python -m search.plan {prereg}",
      "fetch": "python -m search.fetch {prereg} {target}",
      "unit": "python -m search.unit {prereg} {unit}",
      "merge": "python -m search.merge {prereg} {units}"
    },
    "sweep": {
      "plan": "python -m sweep.plan {prereg}",
      "fetch": "python -m sweep.fetch {prereg} {target}",
      "unit": "python -m sweep.unit {prereg} {unit}",
      "merge": "python -m sweep.merge {prereg} {units}",
      "fetch_rate": 5,
      "fetch_parallel": 16
    },
    "timeouts": { "known": 7200000, "analyze": 3600000, "reproduce": 7200000, "unit": 1800000 },
    "feeds": ["https://export.arxiv.org/rss/astro-ph"]
  }
}
```

- `holdout`: the file that names the targets and the query ranges that the egress refuses. The host reads it at
  intake. The prereg section "Holdout" refers to this file and does not define the holdout.
- `commands`: the host takes them from the base branch. It replaces `{prereg}` with the quoted path of the frozen
  prereg, `{target}` with the quoted name of a plan target, `{unit}` with the quoted unit ID, and `{units}` with the
  quoted path of the units directory.
- `plan`, `fetch`, `unit` and `merge` are optional, but a config has all four or none. With all four, stage 6 fans
  out. `fetch`, `unit` and `merge` must use `{target}`, `{unit}` and `{units}`.
- `analyze` is optional. Without it, the host runs `python analysis/<id>/analyze.py {prereg}`, where `<id>` is the
  hypothesis.
- `sweep` is optional: the stage 7 commands, with the same placeholders and timeout keys. `fetch_rate` is the limit of
  egress requests in each second (default 5). `fetch_parallel` is the size of the fetch pool (default 16).
- Only a sweep `fetch` gets `AGENT_FACTORY_EGRESS`. A request to `$AGENT_FACTORY_EGRESS/<host>/<path>?<query>` goes to
  `https://<host>/<path>?<query>` through the host egress.
- `timeouts`: the timeout in ms of each domain command. A missing key takes `timeout_ms`, else 30 minutes. The time
  limit of a unit is the smallest of 3 times its `expected_seconds`, `timeouts.unit` when set, and the 60-minute box
  limit. `timeout_ms` and the 30-minute default do not apply to a unit.
- `feeds`: the sources of scout (section 3).

The last line of a command output that is not empty is a JSON object:

| Command | Last line |
| --- | --- |
| `known` | `{"recall": <number 0..1>, "outputs": {"<path>": "<sha256 hex>"}, "reads": ["<path prefix>"]}` |
| `inject` | `{"outputs": {"<path>": "<sha256 hex>"}, "reads": ["<path prefix>"]}` |
| `analyze`, `reproduce`, `fetch`, `unit`, sweep `fetch` | `{"outputs": {"<path>": "<sha256 hex>"}}` |
| `plan` | `{"targets": ["<name>"], "units": [{"id": "<id>", "targets": ["<name>"], "expected_seconds": <number more than 0>}]}` |
| `merge` | `{"known": <last line of known>, "inject": <last line of inject>}` |
| sweep `unit` | `{"outputs": {"<path>": "<sha256 hex>"}, "tls_passes": <integer 0 or more>}` |
| sweep `merge` | `{"candidates": [<JSON object>]}` |

- The calibration passes only when the `known` recall is equal to or more than the `known_recall` of the prereg. The
  `inject` outputs are the artifacts for completeness and false positives.
- `reads` is optional: the path prefixes that the command reads. When both lists exist and do not match the changed
  paths, the host does not run the calibration again (stages 6 and 9).
- A non-zero exit, a timeout, or a last line that is not a JSON object of this shape is a failed round. The failure
  text gives the end of the output.
- An analysis also fails when its `outputs` is empty, or when it gives a calibration output path with a different hash.
  `analyze` does not read the holdout.
- `reproduce` on a clean checkout must give the same hashes as the calibration and the analysis. A missing hash is a
  failure.
- A unit ID is 1 to 64 of the characters A-Z, a-z, 0-9, `_` and `-`. Each unit target is a target of the plan. Zero
  units is valid.
- The units directory has `<unit id>/<output path>` for each output of each done unit, and `units.json`:
  `{"units": [{"id": "<id>", "status": "done" | "failed", "attempts": <n>, "reason": "<text>"}]}`. Only a failed unit
  has a `reason`.

agent-factory holds the roles and their generic guides (`agents/research/*.md`). The guides of the domain add to
them, as profile guides do.

### 6.4 New code

- `src/core/workflows/research.ts`.
- `src/core/research-steps.ts`: surveyor, generator, preregistrar, screener, skeptic, analyst and writer. The builder
  step is reused.
- `src/core/prereg.ts`: `submit_prereg` and the freeze.
- `src/core/claims.ts`: the submit tools of the survey, hypotheses, labels, objections and the dossier.
- `src/core/research-sweep.ts`: the stage 7 sweep, the candidate table and the trial count.
- `src/cloudflare`: `ResearchRuns` and `/research` on a notebook issue.
- `src/core/workflows/scout.ts`, and its cron trigger in `src/cloudflare` (phase R4).

## 7. Platforms

- **Cloudflare first.** One `ResearchRuns` Durable Object for each program issue holds the ledger, the sessions and
  the artifacts. The run ID is `research-<issue>-<stamp>`.
  - The box is the build container of the object, as for development runs. The calibration, the analysis and
    `reproduce` run in a new clean checkout of the commit in the same container.
  - The agent egress is an `EgressHost` over the object's artifacts. Archive credentials come from Worker
    secrets. A credential with the name of a host secret or of a Worker setting stops the run before the first fetch.
  - Three start paths: a `/research` comment or the `agent-research` label on a notebook issue,
    `POST /research/<owner>/<repo>/<issue>`, and `npm run remote -- research <issue>`.
- **Local** runs the same workflow, for tests and workflow development.
- **Scan boxes**: one small container with no network for each slot of a pool, in the Durable Object `ScanBoxes`.
  The units of stages 6 and 7 run on them. A sweep `fetch` runs in a pool of its own and reaches the network only
  through the host egress. The sweep data files go to the R2 bucket `SWEEP_DATA`. On Cloudflare, a sweep config stops
  at the start (RG11). Local runs the units on the local machine, in the same pools, with an egress proxy on 127.0.0.1
  and a directory for the data files, but without network isolation.
  - The first attempt of a unit runs in a pool lane, so that the next unit uses the same box. A retry runs on a new
    box.
  - The compute meter counts a unit from its start to the end of its job. After its last unit, a box stays on until
    its inactivity timeout (the unit time limit plus 10 minutes), and the meter does not count this time.
  - **TLS pass time on a scan box** (one pass of the droplet example): TO FILL IN AFTER DEPLOY.
- **No mirrors.** Runs fetch queries, cutouts and per-target data. A program never copies a whole archive.

## 8. Trust boundary

- **Agents reach the network** only through the host egress: the domain's origins, with small GET and query requests,
  each one logged as an artifact.
- **Sweep fetch requests** go through the same egress and holdout lock, at most `fetch_rate` in each second. The
  egress logs each request, and the response bodies go to the data store.
- **The box reaches the network directly** today (`enableInternet`), for setup. Thus the holdout lock binds agents
  and not commands, and a box command can send notebook data or holdout data out of the run. RG1 closes these two
  problems.
- **Web search runs at the model provider**, outside the egress. The holdout lock does not bind it, and the egress
  does not log it. Research roles with egress get open web search all the same (RD9, RG10).
- **Credentials for a registered archive** stay in the egress, as model keys stay in the dispatch.
- **Fetched text can carry prompt injection.** The agents that read it write only in their scope, and only the host
  posts. Two outward channels stay: agent egress requests, and the box network for builder code. RG1 closes the box
  channel.

## 9. Decisions

| # | Conflict | Decision |
| --- | --- | --- |
| RD1 | A swarm that agents steer, or fan-out that the host schedules | The host schedules. Agents get bounded subagents in a turn. |
| RD2 | Agents that look at each target, or code that sweeps | Code sweeps. Agents write the search, screen and vet. |
| RD3 | Blinding by prompt, or by data access | By data access: the domain config defines the holdout, and the egress refuses it (section 4). Only the host evaluates it, in stage 10. Web search is outside the lock (RD9). |
| RD4 | What counts as evidence | An artifact that a recorded command or fetch made, with a quote. |
| RD5 | PASS means a discovery, or a calibrated result | A calibrated result. |
| RD6 | The domain in agent-factory, or in the notebook | In the notebook. agent-factory holds only the workflow, the roles and the rails. |
| RD7 | Local or Cloudflare first | Cloudflare. Local for tests and development. |
| RD8 | One model tier, or tiers | One allowed list for all workflows (SD10 of the swarm spec). The family swap applies to skeptics. |
| RD9 | Web search for research roles: off while the holdout is locked, or open | Open. Web search runs at the provider, outside the egress and the lock. The user accepts that it can reach holdout data (RG10). |

## 10. Gaps

| # | Gap | Default |
| --- | --- | --- |
| RG1 | The network access of the box | The box reaches the network through the host egress, after setup. Until then, the report says that the holdout lock binds agents only, and that box commands can send data out of the run. |
| RG2 | Cost (G6) | A budget for each program, set at intake, for the model cost from `MODEL_PRICES` only, with the rule of G6 and D23: a notice at the budget and at each doubling of it. No pause and no stop. |
| RG3 | Data volume | No mirrors. Artifacts over a size limit stay on the box and are named by hash. The sweep data files go to the data store by SHA-256: R2 on Cloudflare, a directory locally. Their provenance records stay in the run artifacts (SQLite on Cloudflare). |
| RG4 | Archives change | Each fetch records its hash and time. `reproduce` reports a drift. |
| RG5 | Many trials in one program | The host counts the trials of the sweep: the targets and the `tls_passes` of each done unit. The dossier shows this count in place of the count of the writer. |
| RG6 | Submission to outside bodies | A later workflow with a `/go` for an exact scope. |
| RG7 | New developments: papers, alerts and data releases | Scout (section 3), in phase R4. |
| RG8 | Large sweeps on a rented machine | Not in R0. The sweep runs on scan boxes (section 7). A remote box for a rented machine is a later change. |
| RG9 | Programs in one notebook share the holdout | After the first outcome, the holdout is not blind to later programs. The dossier reports the count of holdout tests across the notebook. |
| RG10 | Web search and the holdout | The report says that the holdout lock does not bind web search (RD9). |
| RG11 | Sweep egress on Cloudflare | The installed Worker types do not have the outbound HTTP interception of Containers, so the scan slots have no egress. Until they have it, a sweep config stops at the start on Cloudflare, and stage 7 runs only locally. |

## 11. Build plan

| Phase | Scope | Exit |
| --- | --- | --- |
| R0 | The core changes of section 6.2, with the holdout lock for agents. | Each rail has tests. A scripted run fetches through the egress and cites an artifact. |
| R1 | The research workflow on Cloudflare: stages 0 to 6, 9 and 11, per-target analysis, no sweep and no holdout test. Part 1 builds stages 0 to 4 locally, with the CLI `src/node/research.ts`. Part 2 builds stages 5, 6, 9 and 11 locally, with one pass of the code review loop on the dossier PR. Part 3 runs R1 on Cloudflare (section 7): `ResearchRuns`, the Worker egress and the three start paths. | A notebook run recovers a known set blind, with a completeness curve, in a dossier PR. |
| R2 | The sweep, the screeners, the holdout test (stage 10) and the trial count. | A program over thousands of targets ends in a vetted top few or a calibrated null. |
| R3 | Submission with a `/go`. | One submission that the user approved. |
| R4 | Scout: the domain's feeds, the weekly digest and proposal issues. | Four weekly digests, and one proposal that the user takes. |
