# Spec: the research workflow

Status: R1 parts 1 and 2 are built, locally and on Cloudflare (section 11).

A swarm of agents reads large public data, makes and tests hypotheses, and reports a candidate or a calibrated null.
The domain, for example transit searches in public sky data, is config and guides in the notebook (section 6.3,
RD6).

- **Notebook**: the research repository of a run: programs, preregistrations, analysis code, dossiers.
- **Program**: a research question, as an issue in the notebook.
- **Artifact**: a file that a run made or fetched, stored by its hash, with its source.

## 1. Principles

The principles of the development workflow apply. Also:

1. **The host fans out** (RD1). No agent starts a stage.
2. **Code searches, agents judge** (RD2). Agent turns scale with hypotheses and candidates, not data size.
3. **Research rules are rails**: host checks, not prompts (section 4).
4. **A calibrated result passes** (RD5), also a null, so no agent has a reason to overclaim.
5. **Evidence is an artifact** (RD4).

## 2. A research run, next to a development run

| | Development run | Research run |
| --- | --- | --- |
| Unit of work | a plan task | a hypothesis, then its candidates |
| Fan-out | at most 8 plan tasks | hypotheses, candidate batches, data partitions |
| Output | a ready PR | a dossier PR: a candidate or a calibrated null |
| Outward action | the user merges | the user merges. Submission is a later workflow (RG6) |

## 3. The lifecycle

```
0 Intake ─▶ 1 Survey ─▶ 2 Hypotheses (swarm) ─▶ 3 Pick (the user)
  ─▶ 4 Prereg (freeze) ─▶ 5 Build the search ─▶ 6 Calibrate
  ─▶ 7 Sweep (code, fan-out) ─▶ 8 Screen (swarm) ─▶ 9 Vet: skeptic loop, x2 with the family swap
  ─▶ 10 Holdout test ─▶ 11 Dossier PR ─▶ the user merges
```

- **0 Intake**: an intake agent, read-only, with domain egress. No spend before the user confirms the program and
  the cost cap (RG2), in one batch.
- **1 Survey**: surveyors in parallel, one for each domain lens. Each claim cites an artifact, with a quote that the
  host finds.
- **2 Hypotheses**: generators on different model families and lenses. Schema: statement, why past work missed it,
  data, test, kill criterion, cost. Duplicates merge by data and test.
- **3 Pick**: the user. No spend on a hypothesis that the user did not pick.
- **4 Prereg**: one preregistrar (D7). Core and domain sections. The host commits `prereg/<hypothesis>-v<n>.md`,
  records its hash and protects the path. A change is a new version with a reason.
- **5 Build**: a builder, on a notebook branch. It writes only `analysis/<id>/`, also for a changed search.
  Checkpoints and static rules.
- **6 Calibrate**: the host. Domain `known` and `inject`, or a fan-out (section 6.3), on the search partition.
  Recall under the prereg threshold goes back to the builder, two rounds at most. Then `analyze` runs as a detached
  job on a new clean checkout of the calibrated commit. A failed analysis gets one builder round of its own.
- **7 Sweep**: the host, on scan boxes. The `sweep` fan-out (section 6.3), one time for each frozen prereg, after the
  analysis passes.
- **8 Screen**: screeners, in batches. One screener labels each batch, each label with an artifact. A `not sure`
  label goes to a second screener on the other family.
- **9 Vet**: skeptic tracks, the analyst (as the patch agent), then late skeptics on the other family. Evidence
  check on artifacts. The analyst marks each objection addressed or conceded. Conceded
  critical or high objections go to the user. Domain checks are host findings. Skeptics, analyst and writer get
  analysis outputs as artifacts. Analyst changes run the analysis again.
- **10 Holdout**: the host runs `evaluate` on the holdout (section 4) with the frozen prereg. Outcome: recovered,
  inconsistent, excluded or insufficient.
- **11 Dossier**: a writer, then the code review loop on the analysis code. Each number cites an artifact. Each
  domain checklist item is ruled out, open or not tested. Coverage and completeness. Review fixes run the analysis
  again. A failed analysis or a changed analysis hash fails the run, and the PR stays a draft.

A failure after its last round stops the run with a blocker to the user. Under D11 (`questions: "recommended"` in the
notebook config), the host answers for the user: it confirms the program, takes the recommended cap, picks the first
hypothesis, approves each prereg and accepts each conceded objection.

### Scout

A read-only workflow on a cron trigger and a Durable Object alarm (RG7). Screeners match each item of the domain
`feeds` to open programs and notebook interests. The host posts a weekly digest issue and opens proposal issues.

## 4. Research rules as rails

- **Recover known objects before you trust a search.** The prereg sets a known set and a recall threshold. Under it,
  stage 6 fails and no sweep starts.
- **Measure completeness and false positives with injections.** The dossier requires the domain `inject` artifacts.
- **Write thresholds and predictions before the data.** The prereg is frozen: a ledger hash and a protected path. The
  domain config on the base branch defines the holdout. The egress refuses it to agents from the run start, and to box
  commands only after RG1. Only `evaluate` (stage 10) and `reproduce` (stage 11) read it.
- **A fresh session challenges the analysis.** Skeptics never see the analyst conversation.
- **Reproduce.** Each fetch is an artifact with its URL, query, time and hash. `reproduce` runs before the dossier PR.
- **Publish nulls.** A calibrated null passes, with coverage, completeness and the program trial count.
- **Say what is ruled out.** Each checklist status in the dossier has its evidence (stage 11).

## 5. The swarm

- **Breadth:** one role over many items in a bounded pool. Each item is a ledger step that a resumed run skips.
- **Depth:** a surveyor or the analyst can start nanocode subagents in a turn. Only the root agent
  submits. `openAgent` limits concurrent subagents, started subagents and tokens in each root turn, by role
  (`roles.ts`): limits, no subagents, or no limit. A spawn over a limit fails with an error to the agent.
- **Diversity:** generators and skeptics get different model families and lenses, because one family can share a
  mistake.

## 6. Fit with the code

### 6.1 Reuse without change

- `agent.ts` (`runTurn`, `submitOnce`): every role.
- `ledger.ts` (`step`): every stage, partition and batch.
- `questions.ts` (`Channel`, `asker`, `/answer`): intake, pick, prereg approval, held objections.
- `workspace.ts` (`readOnly`, `guard`, `allowFiles`): read-only skeptics, builder scope, protected `prereg/`.
- `cloudflare/box.ts` (`Box`), locally `Machine` (`checks.ts`, `node/machine.ts`): the run box.
- `platform.ts` (`Branches`, `PullRequests`): notebook branches and the dossier PR.
- `cloudflare/runs.ts`: a `ResearchRuns` object for each program.

### 6.2 Core changes

Each is useful to the other workflows, or off for them.

- **Usage and a cost budget** (`agent.ts` `model.call.completed` events, ledger, reports): G6, RG2.
- **Artifacts** (`platform.ts`, both platforms): a content-addressed store, a directory locally, the run object storage
  on Cloudflare. The ledger holds IDs, never bulk data.
- **Egress with provenance** (`agent.ts` `web_search` and `fetch`, `workspace.ts` shell `fetch`, `egress.ts` with
  the egress and the run lock). Roles with egress send GET and query requests to allowlisted origins. Other roles stay
  offline. The egress limits each request (`max_request_bytes`, default 8 KiB for URL, headers and body) and each
  response. Each response body is an artifact, with a JSON provenance record as a second artifact (ID in the
  `x-provenance-id` header). `openAgent` uses the egress, and the shell only when the host gives `hostFetch` to the
  workspace layout.
- **Evidence on artifacts** (`findings.ts`): a location can be `artifact:<id>`, with or without a line. Fragment rules
  stay.
- **`python` profile** (`profiles.ts`, build image): the notebook setup installs the domain packages.
- **Roles by workflow** (`roles.ts`): a table of research roles.
- **A bounded pool** (`plan.ts` `waves`): sweeps, screens and generators.
- **Subagent limits** (`agent.ts` `openAgent`, `subagents.ts`, `roles.ts`): RD1, section 5.

### 6.3 The domain, in the notebook

The host reads the `research` field of `.agent-factory.json` in the notebook, and the files beside it, from the base
branch, so a run cannot change its own rails.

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

- `holdout`: targets and query ranges that the egress refuses from intake. The prereg section "Holdout" only
  refers to this file.
- Quoted placeholders: `{prereg}` the frozen prereg path, `{target}` a plan target, `{unit}` a unit ID,
  `{units}` the units directory path.
- `plan`, `fetch`, `unit` and `merge`: all four or none. With all four, stage 6 fans out. `fetch`,
  `unit` and `merge` must use `{target}`, `{unit}` and `{units}`.
- `sweep` (optional): stage 7 commands, with the same placeholders and timeout keys. `fetch_rate`: egress requests in
  each second (default 5). `fetch_parallel`: fetch pool size (default 16).
- Only a sweep `fetch` gets `AGENT_FACTORY_EGRESS`: a request to `$AGENT_FACTORY_EGRESS/<host>/<path>?<query>` goes
  to `https://<host>/<path>?<query>` through the host egress.
- `timeouts`: ms for each domain command. A missing key takes `timeout_ms`, else 30 minutes. A unit gets the
  smallest of 3 times its `expected_seconds`, `timeouts.unit` when set, and the 60-minute box limit.
- `analyze` (optional) defaults to `python analysis/<id>/analyze.py {prereg}`, with the hypothesis as `<id>`.
- `feeds`: scout sources (section 3).

Fan-out steps:

1. `plan` on a clean checkout. A plan target in the holdout file fails the stage before any fetch or unit.
2. `fetch` for each target: on the box in stage 6, and in stage 7 on a scan box with egress, in a pool of
   `fetch_parallel`.
3. `unit` for each unit, on a scan box without egress. Stage 6 has a pool of `parallel` units (default 32).
4. `merge` on a new clean checkout, with the declared outputs of each done `fetch` at their paths. It gives the
   `known` and `inject` outputs (stage 6) or the candidate table artifact (stage 7).

Each unit, and each stage 7 fetch, is a ledger step with at most 3 restarts. A unit restarts on another box when it
runs over 3 times its expected time, loses its box, or exits non-zero. Then `merge` gets it as failed. A stage 7 unit
whose fetch failed fails without a start. A `fetch` output in the units directory, or with a file and a directory at
one path, fails the stage.

The last non-empty line of a command output is a JSON object:

- `known`: `{"recall": <number 0..1>, "outputs": {"<path>": "<sha256 hex>"}, "reads": ["<path prefix>"]}`
- `inject`: `{"outputs": {"<path>": "<sha256 hex>"}, "reads": ["<path prefix>"]}`
- `analyze`, `reproduce`, `fetch`, `unit`, sweep `fetch`: `{"outputs": {"<path>": "<sha256 hex>"}}`
- `plan`: `{"targets": ["<name>"], "units": [{"id": "<id>", "targets": ["<name>"], "expected_seconds": <number more than 0>}]}`
- `merge`: `{"known": <last line of known>, "inject": <last line of inject>}`
- sweep `unit`: `{"outputs": {"<path>": "<sha256 hex>"}, "tls_passes": <integer 0 or more>}`
- sweep `merge`: `{"candidates": [<JSON object>]}`

Rules:

- The calibration passes only when the `known` recall is at least the prereg `known_recall`.
- `reads` (optional): path prefixes that the command reads. When both lists exist and miss the changed paths, the
  host does not run the calibration again (stages 6 and 9).
- A non-zero exit, a timeout, or a last line of another shape fails the round, with the output end as failure text.
- An analysis also fails with empty `outputs`, or with a calibration output path at a different hash. `analyze` does
  not read the holdout.
- `reproduce` on a clean checkout must give the calibration and analysis hashes. A missing hash fails.
- A unit ID is 1 to 64 of A-Z, a-z, 0-9, `_` and `-`. Each unit target is a plan target. Zero units is valid.
- The units directory has `<unit id>/<output path>` for each output of each done unit, and `units.json`:
  `{"units": [{"id": "<id>", "status": "done" | "failed", "attempts": <n>, "reason": "<text>"}]}`. Only a failed unit
  has a `reason`.

Domain guides add to the generic role guides (`agents/research/*.md`), as profile guides do.

### 6.4 New code

`src/core/workflows/research.ts` and, in `src/core`: `research-steps.ts` (the research roles, with the reused builder
step), `prereg.ts` (`submit_prereg`, the freeze), `claims.ts` (the submit tools) and `research-sweep.ts` (stage 7,
candidate table, trial count). `src/cloudflare`: `ResearchRuns` and `/research`. Phase R4:
`src/core/workflows/scout.ts` and its cron trigger.

## 7. Platforms

- **Cloudflare first** (RD7). Local runs the same workflow. A `ResearchRuns` Durable Object for each program issue
  holds the ledger, sessions and artifacts. Run ID: `research-<issue>-<stamp>`.
  - The box is the build container of the object. Calibration, analysis and `reproduce` run there in a new clean
    checkout of the commit.
  - The agent egress is an `EgressHost` over the object artifacts. Archive credentials come from Worker secrets. A
    credential named as a host secret or Worker setting stops the run before the first fetch.
  - Start paths: a `/research` comment or the `agent-research` label on a notebook issue,
    `POST /research/<owner>/<repo>/<issue>`, and `npm run remote -- research <issue>`.
- **Scan boxes** (the Durable Object `ScanBoxes`): one small container with no network for each pool slot. A sweep
  `fetch` has its own pool, with network only through the host egress and its holdout lock. Sweep data files go to
  the R2 bucket `SWEEP_DATA`. On Cloudflare, a sweep config stops at the start (RG11).
  - Locally, the same pools run on the local machine, with an egress proxy on 127.0.0.1, a data directory and no
    network isolation.
  - A first attempt runs in a pool lane, so the next unit uses the same box. A retry gets a new box.
  - The compute meter counts a unit from its start to its job end. After its last unit, a box stays on for its
    inactivity timeout (unit time limit plus 10 minutes), which the meter does not count.
  - **TLS pass time on a scan box** (one pass of the droplet example): TO FILL IN AFTER DEPLOY.
- **No mirrors** (RG3): queries, cutouts and per-target data, never a whole archive.

## 8. Trust boundary

- **Network:** agents use only the host egress (section 6.2). The box reaches the network directly for setup
  (`enableInternet`), outside the holdout lock (RG1).
- **Archive credentials** stay in the egress, as model keys stay in the dispatch.
- **Prompt injection** in fetched text: its readers write only in their scope, and only the host posts. The outward
  channels are agent egress requests and the box network for builder code (RG1).

## 9. Decisions

- **RD1**. A swarm that agents steer, or fan-out that the host schedules? The host schedules. Agents get bounded
  subagents in a turn.
- **RD2**. Agents that look at each target, or code that sweeps? Code sweeps. Agents write the search, screen and vet.
- **RD3**. Blinding by prompt, or by data access? By data access: the holdout lock of section 4. Only the host
  evaluates the holdout, in stage 10.
- **RD4**. What counts as evidence? An artifact that a recorded command or fetch made, with a quote.
- **RD5**. PASS means a discovery, or a calibrated result? A calibrated result.
- **RD6**. The domain in agent-factory, or in the notebook? In the notebook. agent-factory holds only the workflow,
  roles and rails.
- **RD7**. Local or Cloudflare first? Cloudflare. Local for tests and development.
- **RD8**. One model tier, or tiers? One allowed list for all workflows (SD10 of the swarm spec). The family swap
  holds for skeptics.
- **RD9**. Web search for research roles: off while the holdout is locked, or open? Open, for roles with egress. Web
  search runs at the provider, outside the egress and the lock. The user accepts that it can reach holdout data
  (RG10).

## 10. Gaps

- **RG1**. Network access of the box. After setup, the box uses the host egress. Until then, the report says that the
  holdout lock binds only agents, and box commands can send notebook or holdout data out.
- **RG2**. Cost (G6). A program budget, set at intake, for model cost from `MODEL_PRICES` only. As in G6 and D23: a
  notice at the budget and at each doubling, no pause and no stop.
- **RG3**. Data volume. No mirrors. Artifacts over a size limit stay on the box, named by hash. Sweep data files go to
  the data store by SHA-256 (section 7), and their provenance records to the run artifacts (SQLite on Cloudflare).
- **RG4**. Archives change. Each fetch records its hash and time. `reproduce` reports a drift.
- **RG5**. Many trials in one program. The host counts sweep trials: the targets plus the `tls_passes` of each done
  unit. The dossier shows this count, not the writer count.
- **RG6**. Submission to outside bodies. A later workflow with a `/go` for an exact scope.
- **RG7**. New developments: papers, alerts and data releases. Scout (section 3), phase R4. A proposal becomes a
  program only when the user labels it.
- **RG8**. Large sweeps on a rented machine. Not in R0. Sweeps run on scan boxes (section 7). A remote box comes later.
- **RG9**. Programs in one notebook share the holdout. After the first outcome, the holdout is not blind to later
  programs. The dossier reports the holdout test count of the notebook.
- **RG10**. Web search and the holdout. The report says that the holdout lock does not bind web search (RD9).
- **RG11**. Sweep egress on Cloudflare. The installed Worker types do not have the outbound HTTP interception of
  Containers, so scan slots have no egress. Until they do, stage 7 runs only locally.

## 11. Build plan

- **R0**: the core changes of section 6.2, with the holdout lock for agents. Exit: each rail has tests, and a scripted
  run fetches through the egress and cites an artifact.
- **R1**: stages 0 to 6, 9 and 11, with per-target analysis, no sweep and no holdout test. Part 1: stages 0 to 4
  locally, CLI `src/node/research.ts`. Part 2: stages 5, 6, 9 and 11 locally, one code review pass on the dossier PR.
  Part 3: Cloudflare (section 7). Exit: a notebook run recovers a known set blind, with a completeness curve, in a
  dossier PR.
- **R2**: the sweep, screeners, holdout test (stage 10) and trial count. Exit: a program over thousands of targets ends
  in a vetted top few or a calibrated null.
- **R3**: submission with a `/go`. Exit: one submission that the user approved.
- **R4**: scout (section 3). Exit: four weekly digests, and one proposal that the user takes.
