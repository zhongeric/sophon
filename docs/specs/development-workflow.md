# Spec: the development workflow

Status: phases 0, 1 and 3 are built, 2 and 4 are not (section 10).

The development workflow takes a confirmed ask to a PR that is ready for review. "The user" owns the work: gives the
ask, answers the questions and merges. On GitHub, the user is a login in `ALLOWED_USERS` or in the `answerers` of the
repository config.

## 1. Scope

One lifecycle for every change (section 3), with the existing code review loop as step 5.

## 2. Principles

1. **The flow is code.** The host decides what runs next, never an agent.
2. **A rule that a program can check is a rail, not a prompt.** The guidelines in `agents/` carry only judgment.
3. **Context isolation.** The author of code never reviews it. One builder session per task, with follow-ups.
4. **The user's approvals come from the user:** a go, a waiver or an answer counts only from an allowed login, through
   a signed webhook or the admin route, never from an agent.
5. **Quiet until there is a PR or a blocker.** Only the host posts: questions, blockers and the result.
6. **One workflow, many stacks.** Stack differences live in profiles (section 4), never in forks of the workflow.

## 3. The lifecycle

Steps 10 to 14 (dry run, the user's go, broadcast, live verify, records) become a separate deploy workflow (section
10).

```
0 Intake ─▶ 1 Spec (--spec) ─▶ 2 Plan ─▶ 3 Triage ─▶ Build ─▶ Split
  ─▶ 4 Freeze ─▶ 5 Review loop (light or full, x1 or x2) ─▶ 6 Auditor (Solidity src/)
  ─▶ 7 PR hygiene ─▶ 8 CI green ─▶ 9 Ready for the user (the user merges)
```

### 0. Intake

- **Who:** the host, with the intake turn of the read-only planner session (D19).
- **Input:** the ask. Locally: `npm run develop -- --ask "<ask>"`. On Cloudflare: `npm run remote -- develop`, the
  `agent-develop` label on a GitHub issue, or a `/develop` comment.
- **Work:** the host records the ask verbatim. The planner explores the repo instead of asking what the code answers.
  It submits open questions and product calls with recommendations, the summary, the title, the slug, and one or two
  review passes with the reason.
- **Rails:** no plan and no code until the ask is **confirmed**. The host adds the route questions "Is this the ask?"
  and the review passes (P4, D11). A free-text correction of the summary goes to the planner as a decision. The stop
  option stops the run. An `/answer` to a batch with a `user` question confirms the ask. The host records the
  profiles that apply.

### 1. Spec, with `--spec`

- A read-only spec agent (product manager) runs only with `--spec` (`npm run develop -- --spec`,
  `npm run remote -- develop --spec`, the `spec` option of the admin route, or `/develop --spec`), between the intake
  answers and the plan turn.
- **Output:** a short spec: edge cases, every product surface, out-of-scope items, and product decisions that the user
  can overrule, each a question with a level (D11).

### 2. Plan

- **Who:** the planner session (D7, D19) on the strongest writer model, after the intake turn. Read-only.
- **Output, through a checked submit tool:** smallest change, goals, non-goals, and done-looks-like: acceptance
  checks, each a command (a test, a typecheck, a CI job) or a statement for the intent reviewer.
- **Rails:** the host refuses a plan with a missing part, no checkable done item, a protected path in the files of a
  task, or a targeted test of one task only in the files of another. Profiles add plan sections (section 4.4).

### 3. Triage

- **Who:** the host, with profile rules. No model scores the change (D1).
- **Rails:** the light loop applies when every matched profile allows it and the diff matches its light rule (for
  example "docs or tests only, no behavior change"). Else the full loop, strict or standard (D20). `--full` or
  one of these paths makes the whole change strict, also without `foundry.toml`:

  - `src/**/*.sol` and `script/**/*.sol` at the root
  - agent prompts under `agents/`
  - rule files `AGENTS.md`, `CLAUDE.md` and `CONTRIBUTING*` at any level

  Triage includes deleted paths and old paths of renames, and runs again at freeze. The host writes
  `TRIAGE path=light reason=docs-or-tests-only` or `TRIAGE path=full reason=not-docs-or-tests loop=standard files=...`
  in the gate log and the PR description. A resumed run with no loop in its triage record runs the strict loop.
- **Standard loop:** step 1 runs bugs, rules and cleanup (minimize and anti-slop in one track), also on an empty diff.
  Then the gate, the patch, late bugs on every fix on the other model family, the checks and the intent check. No
  late-minimize or late-rules pass.
- **Light loop:** one context-free reviewer on Opus 5.5 makes only anti-slop and STE fixes, and applies or rejects the
  host findings. The host refuses its writes outside docs and tests. No step 2, no intent check. Checks must be green.
- **Count of review passes:**
  - Docs or tests only, per triage: light, x1, no Auditor.
  - A feature in any stack: full, or light per triage, x1 at least. Auditor only for Solidity.
  - Solidity `src/`, also a merge resolution that touches it: full, x1 at least, Auditor always.
  - A larger Solidity feature set (a new module or strategy, parameters across many files, economic or tick math, or
    a new launch path): full, x2 with the model swap, Auditor always.
  - A deploy or broadcast script: full on every change, a quick Auditor pass.
  - An audit-fix PR: x2 at least, and the Solidity rules for Solidity `src/` (D5). Auditor always.

  The user's words for one task come first: "heavy" is x2 with several reviewers, "double loop" is x2 and then the
  Auditor, and "no code review loop" is a waiver that only the user can give.

### Build

- **Who:** one builder per task, with a worktree and a real machine (section 7). The host runs tasks in waves: a task
  starts after its dependencies merge, and tasks with no shared files run at the same time, each on its own branch
  (`factory/task-<run>-<task>`) and worktree. Each wave merges into `factory/dev-<slug>` (P3). Only the builder, not
  its nanocode subagents, checkpoints and submits.
- **Work:** a lazy first draft: the narrowest change that meets done-looks-like, in the patterns of the repo and the
  coding rules of every matched profile at full strength. The builder gets the problem, the constraints and the done
  criteria, never line edits.
- **Rails:** writes go only to the files of the task, never to protected paths (check config, CI workflows, the list
  of the profile). A checkpoint commits on request, so new test files can run through `run_tests`. Forbidden committed
  paths (`out/`, `cache/`, logs, broadcast dumps) and static rules (section 4.3) fail it, as a tool error. No secrets:
  the allowlist of the checks applies.
- **CI:** the host pushes the branch, opens a draft PR and watches CI. A red CI goes with its logs to the fixer
  (D14).

### Split

- A change across frontend and backend, or two repos, gets one PR per repo, each with its own profiles, checks
  and review loop. The intake records the split, so the plan covers both.

### 4. Freeze

- The host records the frozen package (verbatim ask, plan, triage, head SHA) and closes the builder session. The
  review loop reads only this package.

### 5. Review loop

- The existing review loop, with the pass count and path from triage, the evidence check (D1) and the allowed models
  (D3).

### 6. Auditor

- Required when a matched profile says so (Solidity `src/`). Phase 2 builds it as a sub-workflow: PR-delta mode
  first, then Core and Thorough.

### 7. PR hygiene

- **Host checks:**
  - Review threads resolved, "N of N, 0 open", through the GitHub API.
  - No excess output in the diff.
  - No leftover code that the ask does not need: a Minimize finding in the final pass blocks.
  - No force-push on a shared branch.
- Draft to ready only after PASS (D4).

### 8. CI green

- All checks pass on the head SHA. A flaky job gets a rerun with no approval (D14). A fix that needs more token scope,
  for example in `.github/workflows`, goes to the user as a blocker.

### 9. Ready for the user

- The report: PR link, head SHA, triage line, review loop and Auditor verdicts with the models of each step, checks.
  "Ready for human review" is not "merge-ready".
- The host merges only with standing permission: the `merge` field of `.agent-factory.json` (`"squash"`, `"merge"` or
  `"rebase"`), from the same source as the other rails. It merges one time per run (a ledger step), only on PASS,
  after ready, at the head SHA that CI checked. The report gives the merge commit, or the reason of a refusal, after
  which the PR stays ready (D16).
- The PR body of a run with an issue says `Closes #<issue>`.
- The host deletes a task branch after its merge, and at the end of a run its merged, applied and stranded branches,
  which the report lists. Branches of an open PR, or of a run that can continue, stay until the `pull_request` closed
  webhook or the sweep.
- Review runs never merge a PR of a person.

## 4. Profiles

A **profile** holds the rules of one stack: guidelines, policy, checks and rails.

### 4.1 What a profile holds

```ts
type Profile = {
  id: string                               // 'solidity', 'typescript-backend', 'nextjs-frontend', 'docs', ...
  match: { markers: string[]; paths: string[] }  // for example foundry.toml + src/**/*.sol
  guides: Partial<Record<RoleId, string[]>>     // guideline files per role, added to the shared ones
  policy: {
    lightPathAllowed: boolean              // Solidity src/: false
    reviewPasses(change: Change): 1 | 2    // Solidity: 2 for a larger feature set
    auditor: 'never' | 'always' | 'when-matched'
    planSections: string[]                 // extra required plan sections
  }
  checks: Record<string, Check>            // commands, as in .agent-factory.json today
  tests: { pattern: string; command: string; naming?: string }  // naming is a regex the host checks
  rails: {
    protect: string[]                      // paths agents cannot write
    forbiddenInDiff: string[]              // paths that fail a checkpoint: out/, cache/, broadcast/
    staticRules: StaticRule[]              // section 4.3
  }
  machine: { image: string }               // the toolchain for builds and tests (section 7)
}
```

Profiles live in `src/core/profiles.ts` and `agents/profiles/<id>.md`, with the default checks, tests, setup and
protected paths of their stack. A repo overrides fields in `.agent-factory.json`. Both come from the base branch, so a
PR cannot change its own rules. The code has `markers`, `files`, `light`, `guides`, `forbidden`, `rules`, `defaults`
and `markerMatch: 'any'` (one marker is sufficient, for example `pyproject.toml` or `requirements.txt` for
`python`). Policy, checks, tests, protected paths, the machine and repo overrides come with phase 1.

### 4.2 Resolution

- Each changed file matches zero or more profiles. A monorepo matches per package (G8).
- When several match, the **strictest value wins** on each field: the light path only when all allow it, the maximum
  pass count and Auditor, and the union of guides, checks, protected paths and static rules.
- Precedence, strongest first: the user's words for this task (section 3, Triage) > the repo config on the base
  branch > the profile > global defaults.

### 4.3 Static rules

The host checks mechanical rules on every builder checkpoint and every patch commit, before a reviewer sees the code.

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

The profile can run the [evm-cortex](https://github.com/ccashwell/evm-cortex) hooks, which implement several of these
checks.

- The review loop checks the lines that each reviewed diff adds, with `host-NNN` findings of the rules track. NatSpec
  and `abi.encodePacked` need a Solidity parser, so they are not built.
- Solidity rules apply only when `foundry.toml` exists.
- The `docs` profile checks `.md`, `.mdx` and `.rst` files for Latin abbreviations.
- Forbidden paths: `.log` and `.env` files in every repository, except `.env.example`, `.env.sample` and
  `.env.template`. Foundry repositories also forbid `out/`, `cache/` and `broadcast/`.

### 4.4 First profiles

| Profile | Matches | Policy | Checks | Notes |
| --- | --- | --- | --- | --- |
| `solidity` | `foundry.toml`, `src/**/*.sol` | no light path, x2 for a larger feature set, Auditor always, plan sections: interfaces before implementations, deployment sequence | `forge build`, `forge fmt --check`, `forge test --match-path`, coverage in CI | Style from D9. |
| `solidity-support` | `test/**/*.sol`, `script/**/*.sol` | light path, except deploy scripts: review loop on every change | same | Foundry tests and scripts. |
| `typescript` | `package.json` + `tsconfig.json` | light path | typecheck, lint, tests of changed files | Thin. Needs G1 and G3. |
| `nextjs-frontend` | `next.config.*` | light path | typecheck, lint, build | App Router rules, UI copy rules. Needs G2. |
| `docs` | `.md`, `.mdx` and `.rst` files | light path, STE and anti-slop only | none | Agent prompts and rule files get the strict loop (section 3, Triage). |
| `ci-infra` | `.github/**` | full loop, the user approves the merge | none | Token scope often blocks these (step 8). |

## 5. Roles

- **Spec (product manager)** and **planner:** the strongest writer, read-only.
- **Builder:** an allowed model (D3), with worktree writes, `run_tests` and `checkpoint`. Output: commits, and a build
  log with what changed and why.
- **Review loop roles:** as the loop defines them.
- **Auditor roles (phase 2):** different models for variance, read-only, PoC tests only. Output: threads, PoCs,
  findings.

The host checks each output. Every role gets the shared guidelines, those of its matched profiles, and the STE rules
when it writes text that ships.

## 6. Where the user takes part

The user answers `user` questions (D11) and held findings, clears blockers (token scope, missing secrets, failed
budgets) and merges, in a PR or issue comment, the terminal, or GitHub. A paid, external or mainnet action needs a
`/go` for the exact scope (deploy workflow). Agents never approve spend or a broadcast.

## 7. Platforms

The builder needs a real toolchain (`forge`, `node`, package installs). The review loop needs one only for tests.

- **Local (Node):** a git worktree. Commands run as the user of this machine, in a Docker container of
  `containers/build` that mounts only the worktree, or on this machine with `--host-machine`.
- **Cloudflare (phase 3, built):** one `DevelopmentRuns` Durable Object per issue holds the ledger, the agent
  sessions, the GitHub token, and each branch as a tree in SQL with in-process git. Builders keep the in-process shell
  and the local rails. One Cloudflare Container per run runs only `setup`, checks and tests on a synced branch copy,
  with no secret or git remote. One image (Node 22, git, Foundry) serves every profile for now. The sync state of each
  container directory is in SQL, so a restart syncs only changed files and skips setup. Pushes use the Git Data API.
  The review loop is a review run of the new PR in its own object, with a container for `setup`, tests and agent
  checks when its config has tests. Final checks stay CI. The issue (`npm run remote -- develop owner/repo#<issue>`)
  is the ask, verbatim, and its comments carry the questions and the report.

## 8. Decisions

Each item gives a conflict between two rules, then the choice.

- **D1 Findings filter: no scoring gate.** The evidence check filters, and patch agents apply or reject every finding.
  The rejection of a critical or high finding is a `run` question that recommends "Do not accept" (D11), so it fails
  the run. Reviewers mark findings for the user with a D11 rule.
- **D2 Evidence track: four tracks, no fifth reviewer.** The evidence check of the host (real quotes at real lines) is
  stronger than a fifth agent.
- **D3 Models and variance.** Step 1: Rules on Sol. Minimize, Bugs, Anti-slop, Cleanup and Patch on Opus 5.5. Each
  step 2 role swaps family. No default role uses Fable 5.2, which costs more per token, but a models file or `MODELS`
  can give it one. The host refuses models outside the allowed list, which `ALLOWED_MODELS` replaces.
- **D4 Draft during review:** draft while the run works, ready after PASS.
- **D5 Audit-fix PRs in `src/`:** the stricter Solidity rules win over "two passes".
- **D6 Local test scope: touched tests locally, the full suite in CI.** The evm-cortex pre-PR list (the full suite,
  Slither and coverage) is a CI requirement of the `solidity` profile.
- **D7 Plan: one planner, not four in parallel.** It writes all four parts in one checked output.
- **D8 Tests first (evm-cortex), or a lazy first draft (the plan rules).** The draft includes its tests, and
  done-looks-like names them. A bug fix starts with a failing test.
- **D9 Solidity style: the sources disagree,** for example on the compiler (0.8.24, 0.8.26 or 0.8.28) and coverage
  (90% or 100%). Repo rules > the `solidity` profile > evm-cortex. The D9 picks are the profile values, in
  `agents/profiles/solidity.md`.
- **D10 Questions: a batch per stage, not one at a time.** On an async channel, each round trip costs minutes or
  hours.
- **D11 Which questions go to the user.** A question is `user` level, with its rule, only when the choice:
  1. `scope`: removes or adds scope compared with the ask, not a reading of an unclear ask that keeps its intent.
  2. `capability`: changes what agents can get to or do across workflows (network and web search, protected paths,
     secrets, allowed models, blinding).
  3. `spend`: commits spend over the budget, or a permanent or public action (a merge without standing permission, a
     deploy, a publication).
  4. `decision`: does not agree with a recorded D or RD row.

  Also `user` level: "Is this the ask?" (rule `scope`) in a batch with a `user` question, a held finding (its rule),
  and an older ledger question with no level. All others, also the route questions and the rejection of a critical or
  high finding, are `run` level: the host uses the recommendation at once, with no post or pause, and reports it as a
  decision that the run made. **Standing answers:** `questions: "recommended"` in `.agent-factory.json` on the base
  branch (so a run cannot set it), or `--hotfix` for one development run, do the same for `user` questions.
- **D12 Alarm budget: each turn fits in one alarm call.** Cloudflare cuts an alarm call after 15 minutes of wall time,
  as a crash restart.
  - `ALARM_BUDGET_SECONDS` (default 780) is the planned wall time of a call. Each role has a turn time (`turnMs` in
    `roles.ts`) above its longest earlier turn. A longer turn logs a warning.
  - The host stops at a safe point (before a step, an agent turn or a nudge) when the budget is spent or the next turn
    does not fit, so builder turns start only at the start of a call. Each call records one new step or turn at least,
    and the next call starts at once from the ledger and journals. Planned stops do not change `attempts` or
    `restarts`. The report counts them and the crash restarts.
  - Agent tool commands end with the budget. With less than 60 s left, builder tools start no command, and the
    builder submits the rest in `remaining` for a new turn of the same session, at most 4 per task.
  - When the call ends during the targeted tests or `ci` commands of a submit, the host accepts the log with
    `remaining`, and the next turn submits again. For a patch or light agent, the host commits the edits and stops the
    call, and the next call runs the gate again in the step.
  - A failure, also with no exit code, starts a new turn in the same session. After 4 turns per agent, the run fails.
  - Box jobs: the ledger records a long box command (check, setup or domain command) before it runs as a container
    job. A host step pauses the run, and each pause poll checks the job. An agent tool job waits in the turn, and the
    next call kills it when the call stops before the turn ends.
- **D13 A run that stops on an error: the host starts it again** from its ledger after 30 minutes, at most three times,
  after a failure in three attempts (for example a lost job), a crash loop, or a wait for CI in a development run. A
  restart, like the admin resume, resets the counts of attempts, crash restarts and job starts, and posts the error and
  the restart time. A finished step resets the restart count. A review run in `error` causes a parent error, and each
  parent restart or admin resume resumes it. A refused credential or permission, or a workflow stop rule, stops the run
  at once. Then, or after the third restart, the run waits with `error` for the admin resume
  (`npm run remote -- resume`), which also starts a waiting restart at once.
- **D14 A failed pass or a red CI: the run repairs and tries again.** A fixer session (the builder session for one
  task, else one session with the union of the task files) gets the cause: failed criteria, intent gaps, refused
  rejections, CI failures. Then CI runs again. A cause from a review pass or the final CI gets a new review pass of the
  changes after the last pass (D22).
  - Before a round only for failed checks or a red CI, and after a blocked fixer, the host reruns the failed checks one
    time on the same head (box checks on the box, Actions runs with rerun-failed-jobs). When they pass, no round
    follows, and the Reruns section of the report names the flaky check. One rerun per check and head, none for a
    commit status. A GitHub 403 cancels it.
  - The run ends at PASS with green CI, at a fixer blocker after a failed rerun, at a stop rule, or after 5 repair
    rounds (P5). The report lists each round and its cause. A fixer cannot repair a required Auditor, so the PR stays
    draft.
- **D15 Where CI runs: the box runs it, and GitHub CI confirms it.** The optional config field `ci` names the CI
  commands, as `checks` does, for example `{ "check": "npm run check", "test": "npm test" }`. The submit of each editing
  agent (builder, fixer, patch, light) runs `ci` on the box after the targeted tests, and fails with the end of the
  output while a command fails. A review run with `ci` gets the build container, and `ci` on the box is its final
  check, not GitHub CI. The development run still reads GitHub CI before the ready step and the merge, and a red
  result is a repair cause (D14).
- **D16 The base moves: the run merges it and tries again.**
  - Before the ready step and the merge, the host merges a moved base into the run's branch. A conflict goes with its
    files to the fixer (D14), whose submit gate skips the targeted tests of files that the merge brings unchanged.
    Then CI and the checks run again.
  - Before a repair round for a red CI, the host also merges a moved base, because GitHub tests the PR merged with
    the base. A conflict joins the round, its prompt names the merged files, and its push takes the merge and fix.
  - A merge with a conflict gets a new review pass, a clean merge none (D22).
  - When GitHub refuses the merge because the branch is not current, the host does this again, at most 3 times. After
    other refusals, the PR stays ready, and the report gives the reason.
- **D17 Missing prerequisites: the host checks all at the start**, before the first agent turn and the announcement: a
  key for each model provider of the run (one small request that the provider accepts), the container for the kind of
  run, the GitHub App installation, and a workflow file in `.github/workflows` on the base when the run reads GitHub
  CI. A failure posts one comment with each failed check and its fix, and the run waits with `error`. The admin resume
  and each D13 restart check again.
- **D18 How work starts: also from a sweep.** A cron trigger calls the Worker every 5 minutes. In each repository of
  the App installations, the sweep starts a run for each open issue labeled `agent-develop` or `agent-research`, and
  each open PR labeled `agent-review`, that has no run and got its label from a login in `ALLOWED_USERS`. A run from
  the admin route or a comment adds the label of its kind, and the host makes a missing label. The sweep never starts
  a run again (D13 does). The same cron runs the branch sweep of each repository. The webhook stays.
- **D19 The stages before the build: one planner session, not three.** It does the intake turn, then the plan turn
  (stages 0 and 2). With a `user` question in the batch, the run pauses, and the answers go to the same session. The
  spec stage runs only on request (stage 1), without the spec route question of P4. D7 does not change.
- **D20 Review tracks: the strict loop only where the risk is high.** The strict loop (the full loop of today) is only
  for the strict paths and `--full`. Other full-loop changes get the standard loop (section 3, Triage). The `TRIAGE`
  line and the report name the loop.
- **D21 Posts on GitHub: one status comment per run, and an inbox.** The host posts it at the start of the run and
  edits it at each change: the stage, a pause and its cause, a stop, the restart time (D13), and the result. A new
  comment, which mentions the answerers, comes only for a batch of `user` questions, or a result that is failed,
  blocked, error, or ready without merge permission. The same error does not post again. `npm run remote -- inbox`
  lists these items for all repositories, through the labels (D18).
- **D22 Review cost: review only what changed, with fewer patch agents.** A clean base merge, which CI tests, gets no
  review pass. After a repair, triage, the reviewers and the host checks read only the changes after the last pass.
  The checks, the intent check and the route passes read the whole change, and so does a pass whose new changes hold
  base changes (from a merge with a conflict or in a repair round). Only a bug finding gets a patch agent for its file.
  Each other finding goes to the agent of its file, or to one agent for the rest.
- **D23 A budget: a guideline, not a stop.** The user prefers finished good work to an exact budget. No budget pauses,
  asks or stops a run. Notices come at the budget and at each doubling (G6). A resume with `--budget` sets a new budget
  with its own notices. A missing model price stops the run before any work. The campaign workflow does the same (CD10).
- **D24 A local run: the terminal shows it (D21).** Each Node host reports with two escape sequences that Rex
  implements and other terminals ignore. OSC 7501: the stage or the swarm summary, a record for each running agent
  turn, the open questions as blocked, a budget notice, and the result. OSC 7577: `node <options> <script> --run <id>`,
  so Rex resumes the run after a restart when a trust rule allows it. Rex shows questions first in the command palette
  of each connected app, else (or after a cancel) in the terminal or the file. `scripts/rex/agent-factory.lua` holds
  the trust rules and palette actions. `npm run swarm-watch` shows a swarm run or unit, and `npm run remote -- watch`
  the inbox. Both only read, so no person directs a unit (SD1).

### D9 picks

1. **Test names:** plain `test_{action}_{scenario}` (`test_swap_revertsWhenAmountIsZero`), or branching tree
   `test_{Function}_{WhenCondition}[_{WhenCondition}...]_{outcome}` with outcome `succeeds` or `revertsWith{Error}`
   (`test_Swap_WhenLocked_revertsWithManagerLocked`).
2. **Error names:** descriptive PascalCase, no module prefix (`ManagerLocked`).
3. **Event names:** past tense (`Deposited`, `FeeUpdated`). Existing repos keep their style.
4. **Immutables:** camelCase (`poolManager`).
5. **Compiler:** fixed everywhere, at the version that `foundry.toml` pins.
6. **NatSpec:** full on the interface, `@inheritdoc` on implementations, `@dev` on internal and private functions
   only when needed.
7. **Coverage:** 90% line, 80% branch, 95% function, in CI. Repos can raise it.
8. **ReentrancyGuard:** only where checks-effects-interactions cannot hold.
9. **Gas:** no gas check or gas findings unless the ask is about gas.
10. **Layout:** using, structs and enums, constants, immutables, state, events, errors, modifiers, constructor,
    external, public, internal, private. View and pure last in each visibility group.
11. **Imports:** named imports everywhere, also in tests and PoCs.

### Phase 1 picks

- **P1 Entry point:** `npm run develop`. GitHub issues and `/develop` on Cloudflare in phase 3.
- **P2 Platform:** local.
- **P3 Branch and PR:** `factory/dev-<slug>` from the base, a draft PR through `gh`.
- **P4 Route:** one or two review passes, which the intake turn recommends as a `run` question (D11). Spec only
  with `--spec`.
- **P5 Repair budget:** 5 repair rounds for all causes (CI failures and failed review passes), then the run fails
  (D14).
- **P6 Models:** spec, planner and builders on Opus 5.5.
- **P7 Static rules:** they gate each builder checkpoint, and are host findings in the review loop.
- **P8 Gaps:** the defaults of section 9.

## 9. Gaps

Each default applies until the user replaces it.

- **G1 Backend tests** (framework, coverage, integration tests): tests next to the code. Every behavior change has a
  test. Integration tests for external interfaces. No coverage number.
- **G2 Frontend tests** (component, e2e, accessibility): typecheck, lint and build in the profile. Component tests for
  logic. No e2e by default.
- **G3 Backend conventions** (API shape, errors, logging, config, migrations): follow the repo. Validate external input
  at the boundary. Additive migrations first.
- **G4 A security path for code that is not Solidity:** dependency and secret scans as host checks in the `typescript`
  profile. A focused security track in the review loop for auth and data paths.
- **G5 Frontend and backend deploys:** out of scope until the deploy workflow. This workflow ends at the PR.
- **G6 Budgets** (repair rounds, cost): repair rounds in P5 and D14. Built: the ledger records the tokens of each
  agent and run, and the Usage section of each report gives the estimated USD from `MODEL_PRICES`. The optional cost
  budget per run (`--budget`, or `budget` of the admin routes) is a guideline (D23). A notice at the budget and at each
  doubling gives the spend, the budget and the three most expensive steps. The spend of a nested review pass counts
  in its run.
- **G7 Where the frozen package and notes live:** the PR description, written by the host, and the run ledger.
- **G8 Mixed-stack monorepos:** profiles match per package. The strictest policy of each package applies to its files.
- **G9 Docs, config and CI changes:** the `docs` and `ci-infra` profiles (section 4.4).
- **G10 Accessibility and i18n:** none by default.

## 10. Build plan

- **Phase 0, built:** the review loop matches D1 and D3. The light loop, first profiles and static rules. Exit: a real
  run on a real PR.
- **Phase 1:** profiles in code, stages 0 to 9 on the local platform, profiles `solidity`, `solidity-support`,
  `typescript`, `docs`. Built: `npm run develop`, parallel builders, base merges (D16), and repo overrides in
  `.agent-factory.json` (each set field replaces its profile default). Not built: review thread checks in hygiene.
  Exit: a small real feature from ask to ready PR.
- **Phase 2:** the Auditor as a sub-workflow, PR-delta mode first. Exit: a Solidity change with the review loop and
  the Auditor.
- **Phase 3:** the builder on Cloudflare, with a Container per run. Built: `DevelopmentRuns`, the build container,
  `/develop` on issues. Exit: the phase 1 feature, run from `npm run remote`.
- **Phase 4:** the deploy workflow: dry run, the user's `/go` for an exact scope, broadcast in chunks with a progress
  file, live verify, record. Exit: a testnet deploy.

## 11. Notes and limits

- The late bugs pass runs when a patch changed code after the freeze, and reviews every fix after it, also step 1
  fixes. When the step 1 patch changed nothing, step 2 has no diff: the run records that and continues.
- On Cloudflare:
  - A review run without tests in its config has no test runner. CI checks the result.
  - In-process git reads a symlink as the content of its target, so reviewers see no change when a PR only changes
    the target. Fixes never change a symlink.
  - A PR with 3,000 or more files stops. Files over the size limit of the tree are skipped. The freeze holds the whole
    tarball in memory, under the 128 MB limit.
- Not built: the review bot loop after the PR is ready, and the Auditor workflow.
