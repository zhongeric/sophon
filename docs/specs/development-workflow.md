# Spec: the development workflow

Status: phases 0, 1 and 3 are built. Phases 2 and 4 are not (section 10).

The development workflow goes from a confirmed ask to a PR that is ready for review. **Profiles** give each stack its
rules. "The user" gives the ask, answers questions and merges: a login in `ALLOWED_USERS` or in `answerers`.

## 1. Scope

- One lifecycle for each change (section 3). The code review loop is step 5.
- The host enforces plan parts, builder write scope, static rules and forbidden paths. `agents/` holds judgment.

## 2. Principles

1. **The flow is code.** The host decides what runs next, never an agent.
2. **A rule that a program can check is a rail, not a prompt.** Guidelines carry only judgment.
3. **Context isolation.** The author of code never reviews it. One builder session for each task.
4. **The approvals of the user come from the user:** a go, a waiver or an answer only from an allowed login, through
   a signed webhook or the admin route. An agent never relays one.
5. **Quiet.** Only the host posts: questions, blockers, the result.
6. **One workflow, many stacks.** Stack differences are in profiles (section 4).

## 3. The lifecycle

The host runs steps 0 to 9. The deploy workflow (phase 4) adds steps 10 to 14.

```
0 Intake ─▶ 1 Spec (--spec) ─▶ 2 Plan ─▶ 3 Triage ─▶ Build ─▶ Split
  ─▶ 4 Freeze ─▶ 5 Review loop (light or full, x1 or x2) ─▶ 6 Auditor (Solidity src/)
  ─▶ 7 PR hygiene ─▶ 8 CI green ─▶ 9 Ready for the user (the user merges)
```

### 0. Intake

- **Input:** `npm run develop -- --ask "<ask>"`, `npm run remote -- develop`, the `agent-develop` label on an
  issue, or a `/develop` comment. The host records the ask verbatim.
- **Work:** the intake turn of the planner session (D19). It reads the code first, so it does not ask what the
  code answers. It submits questions with recommendations, a summary, a title, a slug, and the review passes (P4).
- **Rails:**
  - No plan and no code until the ask is **confirmed**.
  - The host adds two route questions (D11): "Is this the ask?" with the summary, and the review passes. When the
    batch has a `user` question, the `/answer` to the batch confirms the ask. A free-text correction is a decision
    for the planner. The stop option stops the run.
  - The host records the profiles that apply (section 4).

### 1. Spec, with `--spec`

- A read-only spec agent, as a product manager, after the intake answers. Only with `--spec` on a step 0 entry,
  or the `spec` option of the admin route.
- Output: a short spec with edge cases, each product surface, out-of-scope items, and product decisions, each a
  question with a level (D11).

### 2. Plan

- The planner session, in a follow-up turn (D7).
- Output, through a checked submit tool: smallest change, goals, non-goals, and done-looks-like. Each done item is a
  command (a test, a typecheck, a CI job) or a statement that the intent reviewer verifies.
- The host refuses a plan with a missing part, with no checkable done item, with a protected path in the files of a
  task, or with the targeted test of a task only in the files of another task.
- Profiles add plan sections. A Solidity plan lists interfaces before implementations, and the deployment sequence.

### 3. Triage

Profile rules select the fixed routes. For other code changes, the questions agent classifies the frozen diff before reviewers start. The host records its route for resume.

- **Light loop:** when each matched profile allows it and the diff matches its light rule, for example "docs or tests
  only, no behavior change". One context-free reviewer on Opus 5.5 makes only anti-slop and STE fixes, and applies or
  rejects host findings. The host refuses its writes outside docs and tests. No step 2, no intent check. Green checks.
- **Strict loop (D20):** `--full`, or one strict path, also without `foundry.toml`: `src/**/*.sol` and
  `script/**/*.sol` at the root, `agents/`, and `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING*` at any level.
- A change to component boundaries, public contracts, or data ownership also gets strict review.
- A uniform, behavior-preserving edit gets one bugs reviewer for the whole diff. The usual host findings, gate, patch, late review of fixes, checks, and intent review apply.
- **Standard loop (D20):** other changes, including an uncertain classification or an empty diff.
- Triage checks deleted paths and the old paths of renames, and runs again at freeze.
- The gate log and the PR description get a line such as `TRIAGE path=light reason=docs-or-tests-only` or
  `TRIAGE path=full reason=not-docs-or-tests loop=standard files=...`. A resumed run with no loop in its triage
  record runs the strict loop.

| Change | Review loop | Auditor |
| --- | --- | --- |
| Docs or tests only | light, x1 | no |
| A feature in any stack | per triage, x1 at least | Solidity only |
| Solidity `src/`, also a merge resolution in it | full, x1 at least | always |
| A larger Solidity feature set: a new module or strategy, parameters across many files, economic or tick math, a new launch path | full, x2 with the model swap | always |
| A deploy or broadcast script | full, on each change | a quick pass |
| An audit-fix PR | x2 at least, and the Solidity rows for `src/` (D5) | always |

The words of the user for one task come first: "heavy" is x2 with several reviewers, "double loop" is x2 and then the
Auditor, and "no code review loop" is a waiver that only the user gives.

### Build

- One builder for each task, with a worktree and a real machine (section 7). Its nanocode subagents cannot checkpoint
  or submit.
- A task starts when its dependencies are merged, a builder is free (`--parallel`, default 6), and no running task
  has a common file. Each task runs on `factory/task-<run>-<task>`. The host merges each task into
  `factory/dev-<slug>` when it ends, so a long task does not stop the start of the next tasks (P3).
- A lazy first draft: the narrowest change that meets done-looks-like, with the repository patterns and profile rules.
  The builder gets the problem, constraints and done criteria, not line edits.
- **Rails:**
  - A builder writes only the files and directories of its task.
  - Protected paths (check config, CI workflows, the profile list) refuse writes.
  - The host commits a checkpoint on request, so `run_tests` can run new test files.
  - Forbidden paths (`out/`, `cache/`, logs, broadcast dumps) and static rules (section 4.3) fail a checkpoint, as a
    tool error.
  - No secrets: the environment allowlist of the checks applies.
- The host pushes and opens a draft PR. The review loop starts at once, while CI runs (D14).

### Split

- A change in two repositories gets one PR for each, with its own profiles, checks and review loop. The intake records
  the split, so the plan covers both.

### 4. Freeze

- The host records the frozen package (verbatim ask, plan, triage, head SHA) and closes the builder session. The
  review loop reads only this package.

### 5. Review loop

- The loop and pass count from triage. The evidence check filters (D1). Only allowed models (D3).

### 6. Auditor

- Required for Solidity `src/`. Phase 2: a sub-workflow, PR-delta mode first, then Core and Thorough.

### 7. PR hygiene

- Host checks: review threads resolved ("N of N, 0 open"), no excess output in the diff, no leftover code that the ask
  does not need (a Minimize finding in the final pass blocks), no force-push on a shared branch.
- The PR changes from draft to ready only after PASS (D4).

### Evidence for the plan

An ask can name the outcome in product terms. For example, “Deliver one notification for an event even if the sender
retries. Keep separate events independent.” The planner gives each observable behavior a row in `done`. The host
numbers these rows in plan order (`D1`, `D2`, …) and checks the owner, either a task ID or `@parent` for joint work.

- For a new behavior, the planner gives `evidence` with `kind: "case"`, the `owner`, `base: "fails"` and a `test` in
  the four-field format below. An existing guarantee uses `base: "passes"`. Each case has its own test path.
- To use the operator's case for a row, give `kind: "supplied"` and its owner. For a criterion that needs judgment,
  give `kind: "review"`, its owner and a `reason`. The report lists it for review.
- The host checks every planned baseline before the first builder starts. It checks all cases again on each pushed
  candidate SHA, including repairs and base merges. A pass on an earlier SHA cannot satisfy the gate on a later one.
  The **Plan evidence** section names missing results, owners, test paths, revisions, exit codes and diagnostics.

### Optional acceptance case

Give `--acceptance case.json` to local or remote develop. The admin route takes the same object in `acceptance`.
The operator supplies four strings. `path` is a repository-relative file that matches the base test pattern.
`source` is its full UTF-8 text. The test prints `failText` when its assertion fails and `passText` after all assertions
pass. Give each message its own line. The host also checks the exit code. A case can use an existing test path only
when the bytes already match. [Example and replay](../replays/217/report.md).

Before intake, the host runs the case with the test command of the base commit in a separate checkout. A passing base,
a setup failure, or a different failure stops the run. Builders get the case with the ask. The host protects its path,
adds the test to the assembled branch, and checks its bytes and result on each pushed head, including review fixes and
base merges. A failed candidate enters the repair loop. Each result is a ledger step keyed by phase and commit. The
report gives the revision, command, exit code and diagnostic. The PR keeps the passing test.

### 8. CI green

- All checks pass on the head SHA (D14). A fix that needs more token scope, for example in `.github/workflows`, is a
  blocker.

### 9. Ready for the user

- The report: PR link, head SHA, triage line, verdicts and models of each step, checks. "Ready for human review"
  is not "merge-ready".
- The PR body of a run with an issue says `Closes #<issue>`.
- **Merge:** only with standing permission in the `merge` field of `.agent-factory.json` (`"squash"`, `"merge"` or
  `"rebase"`), read as the other rails are, so a run cannot give it to itself. Only on PASS, after the PR is ready, at
  the head SHA that CI checked. One try for each run, as a ledger step. The report gives the merge commit, or the reason
  for a refusal (D16). Review runs never merge the PR of a person.
- **Branches:** the host deletes a task branch after its merge, and the merged, applied and stranded branches when the
  run ends, and the report lists them. Branches of an open PR, or of a run that can go on, stay until the
  `pull_request` closed webhook or the sweep.

## 4. Profiles

A **profile** holds the rules of one stack: guidelines, policy, checks and rails. To add a stack, add a profile, not a
workflow change.

### 4.1 What a profile holds

- The design: a match (markers and paths), guides for each role, a policy (light path allowed, review passes, Auditor
  `never`, `always` or `when-matched`, plan sections), checks, tests (pattern, command, a naming regex), rails
  (protected paths, forbidden paths, static rules of section 4.3), and the machine (section 7).
- Profiles are in `src/core/profiles.ts` and `agents/profiles/<id>.md`. `.agent-factory.json` can override fields.
  The host reads both from the base branch, so a PR cannot change its own rules.
- Built: `markers`, `files`, `light`, `guides`, `forbidden`, `rules` and `defaults` (checks, tests, setup,
  protected paths). With `markerMatch: 'any'`, one marker is sufficient (`python`: `pyproject.toml` or
  `requirements.txt`).

### 4.2 Resolution

- Each changed file matches zero or more profiles. A monorepo matches for each package (G8).
- With several profiles, the **strictest value wins**: the light path only when each profile allows it, the maximum
  pass count and Auditor, and the union of guides, checks, protected paths and static rules.
- Precedence, from strongest: the words of the user for this task > the repository config on the base branch > the
  profile > global defaults.

### 4.3 Static rules

The host checks these on each builder checkpoint and patch commit, before review.

| Rule | Check |
| --- | --- |
| Fixed pragma | no floating pragma in `src/**/*.sol`, `test/**/*.sol` or `script/**/*.sol` |
| Custom errors only | no `require(..., "...")` or `revert("...")` in `src/**/*.sol` |
| Named imports | no imports without braces in `src/**/*.sol`, `test/**/*.sol` or `script/**/*.sol` |
| Forbidden constructs | no `tx.origin` or `selfdestruct` in `src/**/*.sol`. Planned: `abi.encodePacked` with dynamic types |
| NatSpec on public and external | the logic of the evm-cortex `natspec-enforcer` hook |
| Test names in `test/**/*.sol` and `script/**/*.sol` | plain `^test_[a-z][A-Za-z0-9]*_[a-z][A-Za-z0-9]*$`, or branching tree `^test_[A-Z][A-Za-z0-9]*(_(When\|Given)[A-Z][A-Za-z0-9]*)+_(succeeds\|revertsWith[A-Z][A-Za-z0-9]*)$`, and the same shapes for `testFuzz_`, `testFork_` and `invariant_` (D9.1) |
| `unchecked` and `assembly` have a reason | a comment on the same line or the line before, in `src/**/*.sol` |
| No excess output | `forbiddenInDiff` globs |
| Builds clean | `forge build --deny-warnings`, `forge fmt --check` |

- [evm-cortex](https://github.com/ccashwell/evm-cortex) hooks implement several of these.
- The review loop checks each row on the lines that each diff adds, except the build, and NatSpec and
  `abi.encodePacked`, which need a Solidity parser. Each break is a `host-NNN` finding of the rules track.
- Solidity rules apply only with `foundry.toml`. Tests and scripts get only the pragma, import and test name rules.
- The `docs` profile checks `.md`, `.mdx` and `.rst` files for Latin abbreviations.
- Forbidden paths: `.log` and `.env` files, except `.env.example`, `.env.sample` and `.env.template`. Foundry
  repositories also forbid `out/`, `cache/` and `broadcast/`.

### 4.4 First profiles

| Profile | Matches | Policy | Checks | Notes |
| --- | --- | --- | --- | --- |
| `solidity` | `foundry.toml`, `src/**/*.sol` | no light path, x2 for a larger feature set, Auditor always, plan sections: interfaces, deployment sequence | `forge build`, `forge fmt --check`, `forge test --match-path`, coverage in CI | Style: D9. |
| `solidity-support` | `test/**/*.sol`, `script/**/*.sol` | light path, except deploy scripts | same | |
| `typescript` | `package.json` + `tsconfig.json` | light path | typecheck, lint, tests of changed files | Needs G1, G3. |
| `nextjs-frontend` | `next.config.*` | light path | typecheck, lint, build | App Router and UI copy rules. Needs G2. |
| `docs` | `.md`, `.mdx`, `.rst` | light path, STE and anti-slop only | none | Not agent prompts or rule files (step 3). |
| `ci-infra` | `.github/**` | full loop, the user approves the merge | none | |

## 5. Roles

- **Spec** and **planner:** the strongest writer, read-only (steps 0 to 2).
- **Builder:** an allowed model (D3), with the worktree, `run_tests` and `checkpoint`. Output: commits and a build log.
- **Auditor roles (phase 2):** different models, read-only, PoC tests only. Output: threads, PoCs, findings.

Each role gets the shared guidelines, the guidelines of its profiles, and STE when it
writes text that ships.

## 6. Where the user takes part

Through PR or issue comments, or the local terminal:

- `user` questions of the intake, which confirm the ask, and of the spec (D11).
- Held findings in the gate. Each names a D11 rule.
- Blockers: token scope, missing secrets, failed budgets.
- The merge, on GitHub.
- A paid, external or mainnet action: only a `/go` for the exact scope, in the deploy workflow. An agent never
  approves spend or a broadcast.

## 7. Platforms

- **Local (Node):** a git worktree. Commands run in a Docker container of `containers/build` that mounts only the
  worktree, or on this machine with `--host-machine`.
- **Cloudflare (phase 3):** one `DevelopmentRuns` Durable Object for each issue holds the ledger, the sessions, the
  GitHub token, and each branch as a tree in SQL with in-process git. Builders keep the shell and the local rails.
  - One Container for each run only runs `setup`, checks and tests on a branch copy that the object syncs in, with no
    secret and no git remote. One image (Node 22, git, Foundry) serves all profiles. The object keeps the sync state
    in SQL, so after a restart a sync sends only changed files and skips the setup.
  - Pushes go through the Git Data API. The review loop is a review run of the PR in its own object, with its own
    container when its config has tests. The final checks stay CI.
  - The issue is the ask (step 0). Its comments carry the questions and the report.

## 8. Decisions

Each row is a conflict between two rules, and the choice.

| # | Conflict | Decision |
| --- | --- | --- |
| D1 | **Findings filter.** A score, or evidence. | **No scoring gate.** The evidence check filters. Patch agents apply or reject each finding. The rejection of a critical or high finding is a `run` question with the recommendation "Do not accept" (D11), so it fails the run. Reviewers mark findings for the user with a D11 rule. |
| D2 | **Evidence track.** A rule in four tracks, or a fifth reviewer. | Four tracks. The host evidence check (real quotes at real lines) is stronger. |
| D3 | **Models and variance.** | Step 1: Rules on Sol. Minimize, Bugs, Anti-slop, Cleanup and Patch on Opus 5.5. Each step 2 role swaps family. No default role uses Fable 5.2, because its tokens cost more, but a models file or `MODELS` can give it a role. The host refuses models outside the allowed list, which `ALLOWED_MODELS` replaces. |
| D4 | **Draft during review.** | Draft while the run works, ready after PASS. |
| D5 | **Audit-fix PRs in `src/`.** Two passes, or the Solidity rules. | The stricter Solidity rules win. |
| D6 | **Local test scope.** Touched tests, or the full evm-cortex pre-PR list. | Touched tests locally, the full suite in CI. The evm-cortex pre-PR list (full suite, Slither, coverage) is a CI requirement of `solidity`. |
| D7 | **Plan in parallel.** Four planners, or one. | One planner writes all four parts in one checked output. |
| D8 | **Tests first, or a lazy first draft.** | The draft includes its tests, and done-looks-like names them. A bug fix starts with a failing test. |
| D9 | **Solidity style.** | Repository rules > the `solidity` profile > evm-cortex. The D9 picks below are the profile values, in `agents/profiles/solidity.md`. |
| D10 | **Questions at once or one at a time.** Each async round trip costs hours. | A batch for each stage. |
| D11 | **Which questions go to the user.** Runs posted 137 questions in one afternoon. Two needed the user. | A question is `user` level, with its rule, only when the choice: (1) `scope`: removes or adds scope (a reading of an unclear ask that keeps its intent does not), (2) `capability`: changes what agents can get to or do across workflows (network and web search, protected paths, secrets, allowed models, blinding), (3) `spend`: commits spend over the budget, or a permanent or public action (a merge without standing permission, a deploy, a publication), or (4) `decision`: does not agree with a recorded D or RD row. Else it is `run` level: the host takes the recommendation at once, with no post or pause, and records it as a decision of the run. Always `run`: the step 0 route questions, and the rejection of a critical or high finding. Always `user`: "Is this the ask?" (`scope`) in a batch with a `user` question, a held finding (its rule), and a question with no level from an older ledger. **Standing answers:** `questions: "recommended"` in `.agent-factory.json` on the base branch, or `--hotfix` for one development run, takes the recommendations of `user` questions too, and the report lists them. |
| D12 | **Alarm budget.** Cloudflare stops an alarm call after 15 minutes, as a crash restart. | **Each turn fits in one alarm call.** `ALARM_BUDGET_SECONDS` (default 780) is the wall time of one call. Each role has a turn time (`turnMs` in `roles.ts`) above its longest turn. The host stops at a safe point (before a step, an agent turn or a nudge) when the budget is spent or the next turn does not fit. Each call records at least one step or turn, and the next call starts at once from the ledger and journals. A planned stop does not change `attempts` or `restarts`. Agent tool commands end with the budget. With less than 60 s left, builder tools start no command: the builder submits the rest in `remaining` and continues in a new turn of the same session, at most 4 for each task. When the call end stops the targeted tests or `ci` of a submit, the host accepts the log with `remaining`. For a patch or light agent, it commits the edits, and the next call runs the gate again. A failure, also with no exit code, starts a new turn in the same session. After 4 turns for an agent, the run fails. A longer turn logs a warning. The report counts planned stops and crash restarts. **Box jobs:** the ledger records a long box command (check, setup, domain command) as a container job before it starts. A host step pauses the run, and each pause poll checks the job. An agent tool job waits in the turn, and the next call kills it when the call stops first. |
| D13 | **A run that stops on an error.** A user who checks rarely loses days. | **The host starts the run again** from its ledger after 30 minutes, at most three times, after an error that can pass: a failure in three attempts (for example a lost job), a crash loop, or a development run that waits for CI. A restart resets the counts of attempts, crash restarts and job starts, as the admin resume does, and posts the error and the restart time. A finished step resets the restart count. A review run in `error` causes a parent error, and each parent restart or resume resumes it. A refused credential or permission, or a stop rule, stops the run at once. Then, or after the third restart, the run waits with `error` for `npm run remote -- resume`, which also starts a waiting restart at once. |
| D14 | **A failed pass or a red CI.** In four PRs, the user made the fix by hand. In #229, a run waited 20 minutes for CI before a pass of 1 minute. | **The run repairs and tries again.** A fixer gets the cause (failed criteria, intent gaps, refused rejections, CI failures): the builder session of a single task, else one session with the union of the task files. Then CI runs again. After a cause from a review pass or the final CI, a new pass reviews the changes after the last pass (D22). Before a round whose only cause is failed checks or red CI, and after a blocked fixer, the host runs the failed checks one more time on the same head (box checks on the box, Actions with rerun-failed-jobs). When they pass, no round runs, and the Reruns section of the report names the flaky check. One rerun for each check on a head, none for a commit status. A GitHub 403 cancels it. The run ends at PASS with green CI, at a fixer blocker after a failed rerun, at a stop rule, or after 5 rounds (P5). The report lists each round and cause. A fixer cannot repair a required Auditor, so the PR stays draft. **No review pass waits for CI.** A pass starts as soon as its head is pushed, and the box runs the checks during the pass (D15). The host reads the CI of the head when no pass is due. A red CI is the cause of a round, and the round gets its pass before the host reads CI again. Only the CI of the current head counts. |
| D15 | **Where CI runs.** The most frequent FAIL was red GitHub CI after the review loop, where no agent can fix it. | **The box runs the CI, and GitHub CI confirms it.** The optional config field `ci` names the CI commands, as `checks` does, for example `{ "check": "npm run check", "test": "npm test" }`. The submit of each agent that edits (builder, fixer, patch, light) runs `ci` on the box after the targeted tests, and fails with the end of the output while a command fails. A review run with `ci` gets the build container and uses `ci` as its final checks, not GitHub CI. A development run still reads GitHub CI before the ready step and the merge, and red GitHub CI is a repair cause (D14). |
| D16 | **The base moves.** In #74 and #77, the user fix started with "Merge main". | **The run merges the base and tries again.** Before the ready step, the merge, and a repair round for red CI (GitHub tests the PR merged with the base), the host merges a moved base into the run branch. A conflict goes to the fixer (D14), in that round when there is one, with the conflicting files in the prompt. The fixer submit gate skips the targeted tests of files that the merge brings unchanged. Then CI and the checks run again. A merge with a conflict gets a new review pass, a clean merge none (D22). When GitHub refuses the merge because the branch is not current, the host does the same, at most 3 times. |
| D17 | **Missing prerequisites.** #80 stopped 6 times on "no container for builds". | **The host checks before the first agent turn:** a key for each model provider of the run (one small request that the provider accepts), the container that the run needs, the GitHub App installation, and a workflow file in `.github/workflows` on the base when the run reads GitHub CI. A failure posts one comment with each failed check and its fix, and the run waits with `error`. The admin resume and each D13 restart check again. |
| D18 | **How work starts.** A missed webhook delivery leaves work that nothing starts. | **A sweep starts the work.** Every 5 minutes, a cron trigger lists, for each repository of the App installations, open issues labeled `agent-develop` or `agent-research` and open PRs labeled `agent-review`. It starts a run for each one with no run, when a login in `ALLOWED_USERS` added the label. A run from the admin route or a comment adds the label of its kind, and the host makes missing labels. The sweep never starts a run again (D13 does). The same cron runs the branch sweep. The webhook stays, so a label starts a run at once. |
| D19 | **The stages before the build.** Each stage adds a session and a wait. | **One planner session** does the intake (step 0). With a `user` question, the run pauses and the answers go to the same session. Then the session submits the plan (step 2). The spec stage runs only with `--spec` or the `spec` option of the admin route. |
| D20 | **Review tracks.** In 38 reports, 347 of about 607 applied findings came from the minimize, anti-slop, late-minimize and late-rules tracks. | **The strict loop only where the risk is high.** The strict loop is the full loop: four step 1 tracks, and late-minimize, late-rules and late bugs passes, for the strict paths of step 3 and `--full`. Architecture changes also get strict review. Mechanical changes get one bugs reviewer. Other full-path changes get the standard loop: step 1 runs bugs, rules, and cleanup (minimize and anti-slop in one track), then the gate, the patch, late bugs on each fix on the other model family, the checks and the intent check. The `TRIAGE` line and the report name the loop. |
| D21 | **Posts on GitHub.** 77 runs posted 330 comments. | **One status comment for each run, and an inbox.** The host posts it at the start and edits it at each change: the stage, a pause and its cause, a stop, the restart time (D13), the result. A new comment comes only when the user must act: a `user` question batch, which mentions the answerers, or a result that is failed, blocked, error, or ready without merge permission. The same error does not post again. `npm run remote -- inbox` lists these items for all repositories, through the labels (D18). |
| D22 | **Review cost.** In one week, review was $172 of $314, and 6 of 7 extra passes came after a clean base merge. | **Review only what changed, with fewer patch agents.** A clean base merge gets no pass, because CI tests it. After a repair, triage, the reviewers and the host checks read only the changes after the last pass. The checks, the intent check and the route passes read the whole change, and so does a pass whose new changes hold base changes (a merge with a conflict, or in a repair round). Only a bug finding gets a patch agent for its file. Other findings go to the agent of their file, or to one agent for the rest. |
| D23 | **A budget that stops work, or a guideline.** The user prefers finished good work to an exact budget. | **A guideline.** No budget pauses, asks or stops a run. The host posts a notice at the budget and each doubling (G6), and the run goes on. A resume with `--budget` gives a new budget with its own notices. A missing price for a model of the run stops the run before any work. The campaign workflow uses the same rule (CD10). |
| D24 | **A local run in the terminal.** Its questions wait in one terminal, and a terminal restart ends the host. | **The terminal shows the run, as the status comment does (D21).** Each Node host reports with two escape sequences that Rex implements and other terminals ignore. OSC 7501 gives the stage or the swarm summary, a record for each running agent turn, open questions as blocked, a budget notice, and the result. OSC 7577 gives `node <options> <script> --run <id>`, so Rex resumes the run after a restart when a trust rule allows it. In Rex, questions go first to the command palette of each connected app, and back to the terminal or the file on a cancel or with no app. `scripts/rex/agent-factory.lua` holds the trust rules and palette actions. `npm run swarm-watch` (a swarm run or unit) and `npm run remote -- watch` (the inbox) only read, so no person directs a unit through them (SD1). |

### D9 picks

| # | Topic | Pick |
| --- | --- | --- |
| 1 | Test names | Plain: `test_{action}_{scenario}` (`test_swap_revertsWhenAmountIsZero`). Branching tree: `test_{Function}_{WhenCondition}[_{WhenCondition}...]_{outcome}`, outcome `succeeds` or `revertsWith{Error}` (`test_Swap_WhenLocked_revertsWithManagerLocked`). |
| 2 | Error names | Descriptive PascalCase, no module prefix (`ManagerLocked`). |
| 3 | Event names | Past tense (`Deposited`). Existing repositories keep their style. |
| 4 | Immutables | camelCase (`poolManager`). |
| 5 | Compiler | Fixed everywhere, at the version that `foundry.toml` pins. |
| 6 | NatSpec | Full on the interface, `@inheritdoc` on implementations, `@dev` on internal and private functions only when needed. |
| 7 | Coverage | 90% line, 80% branch, 95% function, in CI. Repositories can raise it. |
| 8 | ReentrancyGuard | Only where checks-effects-interactions cannot hold. |
| 9 | Gas | No gas check or findings unless the ask is about gas. |
| 10 | Layout | using, structs and enums, constants, immutables, state, events, errors, modifiers, constructor, external, public, internal, private. View and pure last in each visibility group. |
| 11 | Imports | Named imports everywhere, also in tests and PoCs. |

### Phase 1 picks

- **P1** `npm run develop`. Issues and `/develop` come in phase 3.
- **P2** The local platform.
- **P3** `factory/dev-<slug>` from the base, and a draft PR through `gh`.
- **P4** The intake recommends one or two review passes, with a reason, as a `run` question (D11).
- **P5** 5 repair rounds for all causes, then the run fails (D14).
- **P6** Spec, planner and builders on Opus 5.5.
- **P7** Static rules gate each builder checkpoint (section 4.3).
- **P8** The gap defaults of section 9.

## 9. Gaps

Each default applies until the user replaces it.

| # | Gap | Default |
| --- | --- | --- |
| G1 | Backend tests | A test next to the code for each behavior change. Integration tests for external interfaces. No coverage number. |
| G2 | Frontend tests | Typecheck, lint and build. Component tests for logic. No e2e. |
| G3 | Backend conventions | Follow the repository. Validate external input at the boundary. Additive migrations first. |
| G4 | Security outside Solidity | Dependency and secret scans as host checks of `typescript`. A security track for auth and data paths. |
| G5 | Frontend and backend deploys | Out of scope until the deploy workflow. |
| G6 | Budgets | Repair rounds: P5. The ledger records tokens for each agent and run, and the report Usage section gives USD from `MODEL_PRICES`. A cost budget (`--budget`, or `budget` of the admin routes) is a guideline (D23). Each notice gives the spend, the budget and the three most expensive steps. A nested review pass spends from its run. |
| G7 | The place of the frozen package and notes | The PR description and the run ledger. |
| G8 | Mixed-stack monorepos | Profiles match for each package. The strictest policy of a package applies to its files. |
| G9 | Docs, config and CI changes | `docs` and `ci-infra` (section 4.4). |
| G10 | Accessibility and i18n | None. |

## 10. Build plan

| Phase | Scope | Exit |
| --- | --- | --- |
| 0 | Built: the review loop with D1 and D3, the light loop, first profiles, static rules. | A real run on a real PR. |
| 1 | Built: `npm run develop`, steps 0 to 9 locally, parallel builders, base merges (D16), profiles `solidity`, `solidity-support`, `typescript`, `docs`, overrides in `.agent-factory.json`. Not built: review thread checks. | A small real feature from ask to ready PR. |
| 2 | The Auditor sub-workflow. | A Solidity change with the review loop and the Auditor. |
| 3 | Built: section 7, Cloudflare. | The phase 1 feature from `npm run remote`. |
| 4 | The deploy workflow (steps 10 to 14): dry run, a `/go` for an exact scope, broadcast in chunks with a progress file, live verify, record. | A testnet deploy. |

## 11. Notes and limits

- The late bugs pass reviews each patch fix since the freeze.
- When the step 1 patch changes nothing, the run records that step 2 has no diff.
- On Cloudflare:
  - In-process git reads a symlink as its target content, so reviewers see no change of a symlink target alone. Fixes
    never change a symlink.
  - A PR with 3,000 or more files stops. Files over the tree size limit are skipped. The freeze holds the whole tarball
    in memory, under the 128 MB limit.
- Not built: the review bot loop after the PR is ready.

## Plan scheduling

The S4 scheduler in `src/core/workflows/swarm/schedule.ts` keeps a dependency pending until its branch merges.
It limits builders and excludes overlapping file scopes. After a blocked task or an error preparing, building
or merging, it drains the running builders before cleanup. The existing ledger keys and D12 recovery stay in use.
