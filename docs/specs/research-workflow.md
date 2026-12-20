# Spec: the research workflow

R1 runs on Node and Cloudflare. On Node, stage 7 supports sweeps. Enable [private confirmation](research-confirmation.md)
for stages 8 and 10. [Scout and release](research-release.md) run separately on Node. See the
[fan-out comparison](research-performance.md) for measured host time and recovery.

A swarm of agents reads large public data, makes hypotheses, tests them, and reports a candidate or a calibrated null.
The workflow is domain-neutral (RD6).

- **Notebook**: the research repository of a run, with its programs, preregistrations, analysis code and dossiers.
- **Program**: one research question, an issue in the notebook.
- **Domain**: the research config of the notebook (section 6.3), for example transit searches in public sky data.
- **Artifact**: a file that a run made or fetched, stored by the hash of its bytes, with its source.

## 1. Principles

The principles of the development workflow apply. Also:

1. **The host fans out** (RD1). No agent starts a stage.
2. **Code searches, agents judge** (RD2), so agent turns scale with hypotheses and candidates, not with the data.
3. **Research rules are rails** (section 4).
4. **A calibrated result passes** (RD5), so no agent has a reason to overclaim.
5. **Evidence is an artifact** (RD4).
6. **No run is a dead end** (RD10). Each run that ends leaves a record that later runs read, with its results, the
   reason of its end and the next step. A run that stops after a freeze also keeps its work in a pushed branch.

## 2. A research run, next to a development run

- The ask is a program, not an issue. The units are hypotheses, then candidates, not at most 8 plan tasks.
- The check is calibration, skeptics, the holdout test and reproduction, not CI and the review loop.
- The output is a dossier PR with a candidate or a calibrated null (RG6).

## 3. The lifecycle

- **0 Intake** (an intake agent, read-only, with the domain egress): no spend before the user confirms the program. The
  same batch asks the cost cap (RG2).
- **1 Survey** (one surveyor for each domain lens, at the same time): each claim cites an artifact, with a quote that
  the host finds in it.
- **2 Hypotheses** (generators, section 5): statement, why past work missed it, data, test, kill criterion and cost.
  The host merges duplicates by data and test.
- **3 Pick** (the user): no spend on a hypothesis that the user did not pick.
- **4 Prereg** (one preregistrar, D7): the core and the domain sections. The host commits and protects
  `prereg/<hypothesis>-v<n>.md`, and records its hash. A change is a new version with a reason.
- **5 Build** (a builder, on a notebook branch): writes only `analysis/<id>/`, not the domain package.
  Checkpoints and static rules apply.
- **6 Calibrate** (the host) runs `known` and `inject` on the search partition, or a fan-out.
  Section 6.3 describes which failures permit a single implementation repair. After a pass, `analyze` runs
  as a detached job on a new clean checkout of the calibrated commit. A failed analysis gets one builder round of its
  own, then a blocker stops the run.
- **7 Sweep** (the host, on scan boxes): after stage 9 for all hypotheses, use one vetted commit for every sweep. `merge` gives the
  candidate table, an artifact. A failure stops the run.
- **8 Screen** (with `research.confirmation`, in batches): one screener labels each batch, and each label cites an artifact. A `not sure`
  label goes to a second screener on the other family.
- **9 Vet** (skeptics, then the analyst as the patch agent, then late skeptics on the other family): the evidence check
  on artifacts. The analyst marks each objection as addressed or conceded. A conceded critical or high objection goes
  to the user. Domain checks are host findings. Skeptics, analyst and writer get the analysis outputs as artifacts.
  After analyst changes, the analysis runs again. A failure stops the run.
- **10 Holdout** (with `research.confirmation`). The host binds one selection to the sweep revision, accepted
  rows, trial count and private digest. The base evaluator reports recovered, inconsistent, excluded or insufficient.
  The private reproducer must agree after review. The reservation survives a crash and a failed command.
- **11 Dossier** (a writer, then the code review loop on the analysis code): each number cites an artifact. After
  review fixes, the analysis runs again. A failed analysis or a changed analysis hash fails the run, and the PR stays
  a draft. `reproduce` runs on a clean box.
- **End** (the host, at each end: ready, blocked, failed or stopped): a run with a frozen prereg pushes its branch and
  opens a draft PR, also when it did not get to the dossier. With `records`, the host writes `<records>/<run>.md` on a
  branch of the current base: the report without the holdout lock and the usage, the next step, and the text of each
  frozen prereg. It opens a PR, and merges it at once with the `merge` method of the config, with no review and no
  wait for CI, because the PR changes only the record. Without `merge`, or when GitHub refuses the merge, the PR stays
  open. The intake, the surveyors, the generators and the preregistrar read the records of earlier runs first, as data
  and not as instructions (RD10). A failure of the push or the record goes into the report, and a resume tries again.
  A resume that ends the same way writes no second record. A later ready end writes the description of G7 into the
  draft PR that an earlier end opened.

A fan-out uses the commands of section 6.3:

- `plan` runs on a clean checkout. A plan target in the holdout file fails the round before a fetch or a unit starts.
- Stage 6: the box runs `fetch` for each target. The units run on scan boxes, in a pool of `parallel` (default 32).
- Stage 7: `fetch` runs on scan boxes with egress, in a pool of `fetch_parallel`. The units run on scan boxes without
  egress. A unit whose fetch failed fails without a start. The data files go to the data store.
- Each unit and each stage 7 fetch is a ledger step. A unit over its time limit, on a lost box, or with a non-zero exit
  starts again on another box, at most 3 times, then `merge` gets it as failed. Exit code 75 is not an attempt (RD11).
  After an attempt over its time limit, the next attempt gets two times that limit, up to the box limit and
  `timeouts.unit`. Such an attempt counts only when its limit was already the largest (RD13).
- `merge` runs on a new clean checkout, with the declared outputs of each done fetch at their paths. A `fetch` output
  in the units directory, or a file and a directory at the same path, fails the round.

With `questions: "recommended"` (D11), the host confirms the program, takes the recommended cap, picks the first
hypothesis, approves each prereg and accepts each conceded objection. Blockers still stop the run.

### Scout

Use `./sophon scout --repo notebook` in a weekly job (R4, RG7). It compares public feeds to notebook interests
and open programs, then previews a digest and up to three proposals. A designated approver must authorize
each issue with `/go` and its digest. Only a separate label starts a program. [Setup and approval](research-release.md).

## 4. Research rules as rails

- **Recover known objects first:** the prereg names a known set and a recall threshold. Stage 6 runs it. The sweep does
  not start under the threshold.
- **Measure completeness and false positives with injections:** the domain `inject` command. The dossier requires
  its outputs.
- **Write thresholds and predictions before the data:** stage 4 freezes the prereg. The domain config on the base branch
  defines public exclusions. Agent egress and private sweep fetches enforce them from the start (RG1).
  Only the trusted evaluator and the private reproducer receive the external partition.
- **A fresh session challenges the analysis:** skeptics are new sessions that never see the conversation of the
  analyst. Late skeptics use the other model family.
- **Reproduce:** each fetch is an artifact with its URL, query, time and hash. `reproduce` runs before the dossier PR.
- **Publish nulls:** a calibrated null is a PASS, with coverage, completeness and the trial count (RG5).
- **Say what is ruled out:** the dossier gives each item of the domain checklist a status (ruled out, open or not
  tested) and its evidence.

## 5. The swarm

- **Breadth:** the host maps one role over many items in a bounded pool. Each item is a ledger step, so a resumed
  run does not run it again.
- **Depth:** a surveyor or the analyst can start nanocode subagents in a turn. Only the root agent submits. In each root
  turn, `openAgent` limits the subagents that run at the same time, the subagents that start, and their tokens.
  `roles.ts` gives a role limits, no subagents, or no limit. A spawn over a limit gives an error to the agent.
- **Diversity:** generators and skeptics get different model families (RD8) and lenses, because agents of one family
  can share a mistake.

## 6. Fit with the code

### 6.1 Reuse without change

- `agent.ts` (`runTurn`, `submitOnce`) for every role, and `ledger.ts` (`step`) for every stage, partition and batch.
- `questions.ts` (`Channel`, `asker`, `/answer`): intake, pick, prereg approval, held objections.
- `workspace.ts` (`readOnly`, `guard`, `allowFiles`): read-only skeptics, the builder scope, the protected `prereg/`.
- `Box` (`cloudflare/box.ts`), `Machine` (`checks.ts`, `node/machine.ts`), `Branches` and `PullRequests`
  (`platform.ts`), `cloudflare/runs.ts`, and the code review loop for the analysis code.

### 6.2 Core changes

Each change is also useful to the other workflows, or off for them.

- **Usage and a cost budget** (`agent.ts` `model.call.completed` events, the ledger, the reports): G6, RG2.
- **Artifacts** (`platform.ts`): a content-addressed store, a directory locally and the run object storage on
  Cloudflare. The ledger holds IDs, never bulk data.
- **Egress with provenance** (`egress.ts`, `agent.ts` `web_search` and `fetch`, the shell `fetch` of `workspace.ts`):
  - Only roles with egress reach allowlisted origins. `egress.ts` has the egress and the holdout lock.
  - The egress limits each request (`max_request_bytes`, default 8 KiB for the URL, the headers and the body) and
    each response.
  - Each response body is an artifact. Its JSON provenance record is a second artifact, with its ID in the
    `x-provenance-id` header.
  - `openAgent` uses the egress. The shell uses it only when the host gives `hostFetch` to the workspace layout.
- **Evidence on artifacts** (`findings.ts`): a location can be `artifact:<id>`, with or without a line. The fragment
  rules stay.
- **`python` profile** (`profiles.ts`, the build image): the repository setup installs the domain packages.
- **Research roles** in a table of their own, with subagent limits (section 5): `roles.ts`, `subagents.ts`, `openAgent`.
- **A bounded pool** (`plan.ts` `waves`): sweeps, screens and generators.

### 6.3 The domain in the notebook

The research config is a `research` field of `.agent-factory.json` in the notebook, with files next to it. The host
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

- `holdout`: the file of targets and query ranges that the egress refuses. The host reads it at intake, before a prereg
  exists. The prereg section "Holdout" refers to it and does not define the holdout.
- Placeholders, each quoted: `{prereg}` is the path of the frozen prereg, `{target}` a plan target, `{unit}` a unit
  ID, and `{units}` the path of the units directory.
- `plan`, `fetch`, `unit` and `merge` are optional, all four or none. With all four, stage 6 fans out. `fetch`,
  `unit` and `merge` must use `{target}`, `{unit}` and `{units}`.
- `analyze` is optional. The default is `python analysis/<id>/analyze.py {prereg}`, with the hypothesis as `<id>`.
- Set `calibration_policy` to `frozen` when calibration uses the notebook's fixed detector, or `detector` when
  calibration depends on builder code. Both require verified gates as described below. An omitted policy retains
  the original command contract and single repair for existing notebooks.
- `calibration_retry` chooses the first repair of an eligible detector failure. For notebooks without a policy this
  choice applies only to a measured recall below threshold, with other failures using the original session.
  `resume` (default) keeps the session. `fresh` starts a new session with the same failure report.
  `metrics` starts a new session with the failed measurements or gates. The output tail stays in the log.
  `clean` also discards new files in the analysis directory except the files in `calibration_keep`.
  Give exact paths relative to that directory, for example `["analyze.py", "model/fit.py"]`.
  Missing files, links or changes to a base file outside that list block the handoff. The first commit stays in history.
  With a policy, a discard must also be outside the declared calibration inputs. Before dispatching a fresh worker
  the host runs the calibration again on the reduced commit. Recall, threshold, failed gates and all output hashes
  must reproduce. Failure blocks the worker. The ledger stores this extra work under `handoff.<id>.verify`, with
  command meters and artifact labels using round 0. Unit reuse still requires the same commit and frozen prereg.
  Existing notebook files remain visible. A later analysis fix uses the session that passed calibration.
- A sweep records its input commit. A review edit after the sweep keeps the PR in draft. Start a new run to refresh the table.
- `sweep` is optional: the stage 7 commands, with the same placeholders and timeout keys. `fetch_rate` limits the
  egress requests in each second (default 5). `fetch_parallel` is the fetch pool size (default 16).
- Only a sweep `fetch` gets `AGENT_FACTORY_EGRESS`. A request to `$AGENT_FACTORY_EGRESS/<host>/<path>?<query>` goes to
  `https://<host>/<path>?<query>` through the host egress.
- `timeouts`: the timeout in ms of each command. A missing key takes `timeout_ms`, or 30 minutes. A unit does not use
  these two. Its limit is the smallest of 3 times its `expected_seconds`, `timeouts.unit`, and the 60-minute box limit.
- `feeds`: the sources of scout (section 3).
- `records`: the directory of the run records (section 3, End, and RD10), for example `research/runs`. Optional. Git
  must not ignore it: a record that the `.gitignore` of the notebook ignores fails with that cause.
- The domain guides add to the generic guides of the roles (`agents/research/*.md`), as profile guides do.

The last line of a command output that is not empty is a JSON object:

| Command | Last line |
| --- | --- |
| `known` | `{"recall": <number 0..1>, "outputs": {"<path>": "<sha256 hex>"}, "reads": ["<path prefix>"]}` |
| `inject` | `{"outputs": {"<path>": "<sha256 hex>"}, "reads": ["<path prefix>"]}` |
| `analyze`, `reproduce`, `fetch`, `unit`, sweep `fetch` | `{"outputs": {"<path>": "<sha256 hex>"}}` |
| `plan` | `{"targets": ["<name>"], "units": [{"id": "<id>", "targets": ["<name>"], "expected_seconds": <number more than 0>}], "machine": "<key of research.machines>"}`. `machine` is optional (section 2.1 of the machines spec). |
| `merge` | `{"known": <last line of known>, "inject": <last line of inject>}` |
| sweep `unit` | `{"outputs": {"<path>": "<sha256 hex>"}, "tls_passes": <integer 0 or more>}` |
| sweep `merge` | `{"candidates": [<JSON object>]}` |

- The calibration passes only when the `known` recall is at least the `known_recall` of the prereg. The `inject`
  outputs are the completeness and false-positive artifacts.
- `reads` is optional: the path prefixes that the command reads. When both lists exist and do not match the changed
  paths, the host does not run the calibration again (stages 6 and 9).
- A timeout, a malformed last line or a non-zero exit fails the round, subject to the verified gate and service
  rules below. The ledger keeps the output tail.
- The private evaluator and reproducer each spend their reservation before setup. Any failure, including exit
  75, stops the private test. Never retry a private observation to change the outcome.
- For public commands, exit code 75 (EX_TEMPFAIL) means an outside service that the command needs did not answer after the
  retries of the command, for example a timeout, a lost connection or an HTTP 5xx (RD11). The step does not end, and the
  run runs it again after 10 minutes. The Node host waits in its process for up to 24 hours, then pauses the run (exit
  3), and `--run` resumes it. On Cloudflare, the run pauses, and its alarm tries again 10 minutes later. A unit or a
  stage 7 fetch that exits 75 starts again after 10 minutes without an attempt, and fails after 24 hours. A fetch only
  downloads, so a fetch over its time limit counts as exit 75 too: its service is slow. A fetch that is too large for
  its limit thus waits for 24 hours, and then the run pauses with the cause, so that the owner raises `timeouts.fetch`.
- A failed setup is not a failure of the round either: the setup is the environment of the run, not its research
  (RD12). Before its first agent turn, the run runs the setup of the config one time on a clean checkout of the base,
  and on a scan box when it has a sweep. A failed setup there, on a later checkout, or on a scan box (whose job then
  exits 78, EX_CONFIG), and a lease pool that never got a machine, throw SetupFailed. The step does not end, and the run
  stops with the setup, where it ran, and the end of its output. The owner fixes the setup and resumes the run.
- An analysis also fails when its `outputs` is empty, or when it gives a calibration output path with a different hash.
  `analyze` does not read the holdout.
- `reproduce` on a clean checkout must give the same hashes as the calibration and the analysis. A missing hash fails.
- A unit ID is 1 to 64 of A-Z, a-z, 0-9, `_` and `-`. Each unit target is a plan target. Zero units is valid.
- The units directory has `<unit id>/<output path>` for each output of each done unit, and `units.json`:
  `{"units": [{"id": "<id>", "status": "done" | "failed", "attempts": <n>, "reason": "<text>"}]}`. Only a failed unit
  has a `reason`.

#### Verified calibration gates

For either `calibration_policy`, add a `gate` object to the last line of **both** `known` and `inject`.
Use the same objects as the two parts of `merge`. For example, a merge can report a recall miss alongside a
successful injection test. Use the actual SHA-256 hex strings in place of the placeholders.

```json
{
  "known": {
    "recall": 0.5,
    "outputs": { "run/known.json": "<sha256>" },
    "gate": { "passed": false, "result": "run/known.json" }
  },
  "inject": {
    "outputs": { "run/inject.json": "<sha256>" },
    "gate": { "passed": true, "result": "run/inject.json" }
  }
}
```

Exit 0 means every reported gate passed. Exit 1 means at least one failed. This rule applies only to the three
calibration commands. A command crash, an absent or inconsistent declaration, or a result that cannot be
verified remains an operational error. The host checks each declared file's hash and archives its bytes on the
same checkout. Each `result` must name a declared UTF-8 JSON file with `command` (`known` or `inject`),
`prereg_sha256` of the frozen Markdown and a boolean `pass` matching `gate.passed`.

- The known result also carries `recall` and `threshold`. They must match stdout and the frozen cutoff. When
  reported, `recovered`/`total` or `counts.passed`/`counts.matched` must agree with recall to six decimal places
  and give the same cutoff decision before rounding. A contradictory rounded decision fails verification.
- If injection measures completeness without a decision rule, omit `pass` from the result file and set
  `"measured_only": true` and `"passed": true` in its gate. The report calls this a measurement. The notebook
  remains responsible for computing domain-specific statistics and applying any injection rule.
- A zero known denominator, a nonempty `failed_units` list in a result, or failed or conflicting planned units
  give incomplete coverage. The report keeps the measurements and distinguishes coverage gaps from a negative.

The ledger and report give `passed`, `negative`, `incomplete` or `error`, plus separate verified gate results
and hashes. Only `passed` can advance to analysis and a sweep. A negative calibration alone cannot decide the
scientific hypothesis. A frozen detector stops on any failure. A detector notebook may request a single repair
only for a complete negative where every failed gate's `reads` includes an exact, unprotected regular file under
`analysis/<id>/`. Declare all dependencies honestly. The host can check paths and hashes, while only the
notebook knows which files its detector actually reads. Keep reference data outside the analysis directory or
add it to `protect`. The builder must identify an implementation discrepancy with the prereg and preserve the
evidence, references and decision rules. Before the first sweep the host rechecks any calibration whose inputs
changed during later hypotheses. Changed results block all sweeps until a new run vets the method.

The host saves a local RD10 `record.md` in the run directory even when `research.records` is absent. The usual
record publication setting still controls the notebook copy. Run
`node src/node/forks.ts init <path-to-record.md> <new-directory>` from Sophon to investigate the reasoning.
The five questions cover implementation, study design, reference integrity, alternative hypotheses and replication.
Freeze any new test separately. A child program's exact `Sophon parent checkpoint <64 lowercase hex>` line is
copied into the child record immediately after its base commit. A child with this line also gets a local record.
Resume uses the original program and base. A changed question needs a separate run.

#### Prospective retry comparison

Before collecting any cases, commit `calibration_policy: "detector"`, the files for `calibration_keep` and
`calibration_trial: {"id": "trial-1", "seed": "<64 lowercase hex digits>"}` in the trusted research config.
Use a single random seed for the whole experiment and omit `calibration_retry`. Keep the same model, pricing
and eligibility criteria throughout the study. The public seed makes assignment repeatable and visible.

Only a first, verified, repairable recall miss with a passed injection gate enters the study. Each frozen
hypothesis gets one mode. The host hashes the JSON array of the hypothesis ID and prereg SHA-256. It then hashes
the JSON array of the experiment ID, seed and first hash. Both hashes use SHA-256 over compact UTF-8 JSON.
The first hex digit modulo four selects `resume`, `fresh`, `metrics` or `clean` in order. Rerunning the same
case keeps its assignment. The four arms have equal probability and can have different sample sizes.

The ledger records assignment before any handoff. The run's `trial.json` includes pending assignments, blocked
attempts and failed retries. Costs cover the worker, any clean check and the next calibration, using rates
pinned at entry. Unpriced amounts stay null. Local compute has no rental charge. The success endpoint is the
second calibration. Downstream reproduction is reported separately for unchanged calibration outputs. Missing
checks stay null and any mismatch prevents a reproduction success. Count each case once in an experiment.
These measurements concern implementation repair. They do not establish that a hypothesis is correct.

### 6.4 New code

- `src/core/`: `workflows/research.ts`, `workflows/scout.ts` (R4), `research-steps.ts` (the roles, with the builder
  step reused), `prereg.ts` (`submit_prereg` and the freeze), `claims.ts` (the submit tools) and `research-sweep.ts`
  (stage 7, the candidate table and the trial count).
- `src/cloudflare` runs `ResearchRuns` on a notebook issue. Scout uses a Node schedule.

## 7. Platforms

- **Cloudflare** (RD7): one `ResearchRuns` Durable Object for each program issue holds the ledger, the sessions and the
  artifacts. The run ID is `research-<issue>-<stamp>`.
  - The box is the build container of the object, with the notebook setup. The calibration, the analysis and
    `reproduce` run in a new clean checkout of the commit in this container.
  - The agent egress is an `EgressHost` over the artifacts of the object. Archive credentials come from Worker
    secrets. A credential with the name of a host secret or a Worker setting stops the run before the first fetch.
  - Start paths: a `/research` comment or the `agent-research` label on a notebook issue,
    `POST /research/<owner>/<repo>/<issue>`, and `npm run remote -- research <issue>`.
- **Local** runs the same workflow with the CLI `src/node/research.ts`, for tests and development.
- **Scan boxes**: one small container with no network for each pool slot, in the Durable Object `ScanBoxes`. They run
  the units of stages 6 and 7, and the sweep `fetch` jobs in a pool of their own. The sweep data files go to the R2
  bucket `SWEEP_DATA`. On Cloudflare, a sweep config stops at the start (RG11).
  - Local runs the units on the local machine in the same pools, with an egress proxy on 127.0.0.1 and a directory for
    the data files. Local has no network isolation.
  - The first attempt of a unit runs in a pool lane, so that the next unit uses the same box. A retry runs on a new box.
  - The compute meter counts a unit from its start to the end of its job. After its last unit, a box stays on for its
    inactivity timeout (the unit time limit plus 10 minutes), which the meter does not count.
  - The TLS pass time on a scan box (the droplet example) is not measured yet.
- **Placement** ([machines spec](machines.md)): `research.placement` puts the stage 6 or the stage 7 units on the
  leases of a kind of machine in `research.machines`, for example vast.ai GPUs from a Node host. A plan can name the
  machine of its units, for example a CPU machine for a prereg with a CPU method. The fetches stay on the scan boxes.

## 8. Trust boundary

- **Agents** reach the network only through the host egress (section 6.2): GET and query requests to the domain origins.
- **Sweep fetch jobs** get the host proxy with the holdout lock and `fetch_rate`. Ordinary local scan processes require trusted commands. Private scans use a network-disabled Linux container with a single socket for a fetch.
- **The box** reaches the network directly (`enableInternet`), for setup (RG1).
- **Web search** runs at the provider outside the egress (RD9, RG10). Confirmation disables it.
- **Archive credentials** stay in the egress, as model keys stay in the dispatch.
- **Fetched text can carry prompt injection.** The agents that read it write only in their scope, and only the host
  posts. Two outward channels stay: the egress requests of agents (allowlisted, small, logged) and the box network
  (RG1).

## 9. Decisions

| # | Conflict | Decision |
| --- | --- | --- |
| RD1 | A swarm that agents steer, or fan-out that the host schedules | The host schedules. Agents get bounded subagents in a turn. |
| RD2 | Agents that look at each target, or code that sweeps | Code sweeps. Agents write the search, screen and vet. |
| RD3 | Blinding by prompt, or by data access | By data access: the domain config defines the holdout, and the egress locks it (section 4). Only the host evaluates the private partition (stage 10). Confirmation disables provider search (RD9). |
| RD4 | What counts as evidence | An artifact that a recorded command or fetch made, with a quote. |
| RD5 | PASS means a discovery, or a calibrated result | A calibrated result. |
| RD6 | The domain in agent-factory, or in the notebook | In the notebook. agent-factory holds only the workflow, the roles and the rails. |
| RD7 | Local or Cloudflare first | Cloudflare. Local for tests and development. |
| RD8 | One model tier, or tiers | One allowed list for all workflows (SD10 of the swarm spec). The family swap applies to skeptics. |
| RD9 | Web search for research roles: off under the holdout lock, or open | Open for public runs. Provider search is outside the lock (RG10). Disable it for confirmation. |
| RD10 | A blocked run keeps its work local, or publishes it | Publishes it. The progress of each run is visible to later runs: a record on the base branch, and the branch and a draft PR of a run with a frozen prereg. A later run builds on it, and does not repeat a dead end. |
| RD11 | An outside service that does not answer: a failed round, or a wait | For public commands the host waits and retries exit 75 (section 6.3). Private commands stop on any failure. A slow or down archive is not a result of the research, so it never ends a run as blocked. The domain says which failures are temporary, so the host needs no rule of any archive. |
| RD12 | A failed setup: a failed round, or a stop of the run | A stop, with the cause. A setup is the environment of the run: a version that does not match or a missing tool is never a research result, and the builder cannot fix it. The run checks the setup on each kind of machine before its first turn, so that such an error stops it in the first minutes and not after hours of work. |
| RD13 | A unit over its time limit: a failed attempt, or a longer limit | A longer limit. Rented machines of one type differ in speed by 3 to 5 times (the CPU leases of droplet runs R3 and R4), and the expected time of a unit comes from the domain before it sees the data. A slow machine is the environment of the run, not a failed unit, so each timeout doubles the next limit, and only a timeout at the largest limit counts. |

## 10. Gaps

| # | Gap | Default |
| --- | --- | --- |
| RG1 | The network access of the box | General command boxes still have network access. Trust the base and setup. Private evaluation and reproduction run offline. Local confirmation scans use isolated containers and a fetch-only route to the host proxy. |
| RG2 | Cost (G6) | A budget for each program, set at intake, for the model cost from `MODEL_PRICES` only. As G6 and D23: a notice at the budget and at each doubling of it, with no pause and no stop. |
| RG3 | Data volume | No mirrors: runs fetch queries, cutouts and per-target data, never a whole archive. Artifacts over a size limit stay on the box, with their hash as the name. Sweep data files go to the data store by SHA-256 (section 7). Their provenance records stay in the run artifacts (SQLite on Cloudflare). |
| RG4 | Archives change | Each fetch records its hash and time (section 4). `reproduce` reports a drift. |
| RG5 | Many trials in one program | The host counts the sweep trials: the targets and the `tls_passes` of each done unit. The dossier shows this count, not the count of the writer. |
| RG6 | Submission to outside bodies | Node release verifies a merged, reproduced candidate and an authorized `/go` for one exact issue. |
| RG7 | New developments: papers, alerts and data releases | Node scout (section 3), with a weekly preview and separate approval. |
| RG8 | Large sweeps on a rented machine | `research.placement.sweep` puts the sweep units on leases from a Node host (section 7, machines spec). A Cloudflare host has no leases (MG1). |
| RG9 | Programs in one notebook share the holdout | A Git clone reserves one evaluation and its verification per private digest. The dossier gives the local test number. A fresh clone cannot detect prior use elsewhere. |
| RG10 | Web search and the holdout | The lock cannot check provider searches (RD9). Confirmation disables them. The report states which policy applied. |
| RG11 | Sweep egress on Cloudflare | Container interception needs an authenticated route to the run egress with the holdout lock, rate control and provenance at each hop. Until verified, the Worker refuses sweeps before the first turn. |
| RG12 | A run that never reaches an end: a lost host, a kill, or a stop error | It has no record. A resume that ends the run writes it. The owner writes the record of a run that is not resumed. |

### Local confirmation check

The [private confirmation fixture](research-confirmation.md) ran 2,000 synthetic targets through the host,
including a plan longer than the command output limit. The host counted 2,020 trials, ran ten primary
screening sessions and one independent follow-up, recovered the planted row and verified reproduction.
This used local processes, scripted models and synthetic private data. Use the separate Docker tests for isolation.

## 11. Build plan

These exits include field evidence. Fixture tests use synthetic targets and simulated approvals.
A real submission and four weekly digests require an operator and an approved notebook.

- **R0**: the core changes of section 6.2. Exit: each rail has tests. A scripted run fetches through the egress and
  cites an artifact.
- **R1**: stages 0 to 6, 9 and 11, locally and on Cloudflare, without the sweep and the holdout test. Exit: a notebook
  run recovers a known set blind, with a completeness curve, in a dossier PR.
- **R2**: the sweep, the screeners, the holdout test and the trial count. Exit: a program over thousands of targets ends
  in a vetted top few or a calibrated null.
- **R3**: submission with a `/go`. Exit: one submission that the user approved.
- **R4**: scout. Exit: four weekly digests, and one proposal that the user takes.
