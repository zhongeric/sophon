# Sophon

Sophon (Agent Factory) runs [NanoCode](https://github.com/nanocodexyz/nanocode-ts) agents in separate workspaces. The host checks their work.

**Start locally** with Node 22.18+ and `npm ci`. Run `./sophon demo` without credentials. Use `./sophon doctor` to check model access.
[Quick start](docs/specs/sophon.md) · [Optimize](docs/specs/optimize.md) · [Investigate](docs/specs/research-forks.md) · [All designs](docs/specs)

| Workflow | What it does | Status |
| --- | --- | --- |
| Code review loop | Context-free reviewers at the same time, a gate, patch agents, and a second pass on another model family | Built |
| Development workflow | From an issue to a reviewed PR: intake, plan, builders, then the review loop while CI runs | Built |
| [Research](docs/specs/research-workflow.md) | Preregister, calibrate, sweep, screen and reproduce a candidate or null | Node. Worker through calibration and dossier review |
| [Swarm](docs/specs/swarm-workflow.md) | Check independent units together and deliver one draft or a stack | Node. [Worker](docs/specs/swarm-worker.md) returns a verified artifact |

Use `./sophon swarm --help` for [review](docs/specs/swarm-review.md), [offline commands](docs/specs/swarm-workflow.md#83-nanocode-hands) and [stacked drafts](docs/specs/swarm-delivery.md). All three are optional. Set [`SOPHON_PROVIDER_RPM`](docs/specs/provider-limits.md) for shared request limits.

## The review loop

```
light:    one reviewer that also fixes ─▶ commit ─▶ checks ─▶ PASS or FAIL
standard: step 1: rules │ bugs ×1-4 │ cleanup ─▶ gate ─▶ patch ×1-4 by file ─▶ commit
          ─▶ late bugs on every fix, other family ─▶ gate ─▶ patch ─▶ commit ─▶ checks ─▶ intent ─▶ PASS or FAIL
strict:   step 1: minimize │ rules │ bugs ×1-4 │ anti-slop ─▶ gate ─▶ patch ×1-4 by file ─▶ commit
          ─▶ step 2, other family: late-minimize │ late-rules on the new diff ─▶ gate ─▶ patch ─▶ commit
          ─▶ late bugs on every fix, other family ─▶ gate ─▶ patch ─▶ commit ─▶ checks ─▶ intent ─▶ PASS or FAIL
```

- **Triage** keeps docs and tests light. Solidity `src/` and `script/`, `agents/`, rule files, and `--full` get strict review.
- For other code changes, the questions agent classifies the frozen diff before review. An architectural change gets strict review. A uniform, behavior-preserving edit gets one bugs reviewer across all files, then the usual gates, checks, and intent review.
- Other changes get standard review. Standard and strict reviews can use up to four bugs reviewers on large diffs.

## Rules the host enforces

| Rule | How |
| --- | --- |
| Findings need evidence | `submit_findings` refuses a finding whose quote is not at its file and line. |
| Every finding gets an answer | The patch log marks each finding applied or skipped, with a reason. A skipped critical or high finding fails the run. |
| Static rules | Each profile has mechanical rules, for example a fixed Solidity pragma or no `.env` file. The patch agent gets each break in the added lines. |
| Questions only when they need you | Only for a change to the scope, the reach of agents, spend, a public action or a recorded decision (D11). For other questions, the run takes the recommendation, posts nothing, and lists it in the report. |
| Agents stay in their workspace | A new session and an in-process shell, with no network, a hidden `.git`, and no writes through a symlink. Writes of reviewers to the reviewed tree fail. |
| Checks stay strong | Agents cannot write `.agent-factory.json`, protected paths or `.github/`. Check commands come from the config. On Cloudflare, the config comes from the base branch. |
| Code under review stays isolated | Checks run the code, as CI does. Locally, a Docker container of `containers/build` runs them with only the worktree mounted (`--host-machine`: on this machine). On Cloudflare, a Container with no secrets runs them, never the Worker. |
| Allowed models | Opus 5.5, Astra 6, Astra 6.2, Sol 6.2, Fable 5.2, Gemini 4 Neon and Gemini 4 Carbon, or the list in `ALLOWED_MODELS`. Step 1 runs on Opus 5.5, with the rules track on Sol. Step 2 and the late roles must use the other family. |
| Keys stay in the host | A key goes only to its own provider. Check commands get an allowlisted environment. |

## Setup

```bash
npm install                                       # local runs also need Docker
export ANTHROPIC_API_KEY=... OPENAI_API_KEY=... GEMINI_API_KEY=...   # or --claude-plan (nc Claude login), --codex-plan (Codex CLI login)
```

A repository needs no config when a profile knows its stack:

| Profile | Applies when | Checks and tests |
| --- | --- | --- |
| `solidity` | `foundry.toml` | `forge build`, `forge fmt --check`, `forge test` |
| `typescript` | `package.json` and `tsconfig.json` | the `typecheck` script or `tsc`, `eslint`, `vitest` or `jest` |
| `python` | `pyproject.toml` or `requirements.txt` | `ruff` or a compile check, and `pytest`, in a `.venv` |

For another stack, or to change a default, add `.agent-factory.json` at the root. Each field replaces its default:

```json
{ "stack": "TypeScript", "setup": "npm ci", "protect": ["package.json", "tsconfig.json"],
  "checks": { "typecheck": "npm run typecheck", "lint": { "command": "npx eslint {files}", "files": "\\.tsx?$" } },
  "tests": { "pattern": "\\.test\\.tsx?$", "command": "npx vitest run {tests}" } }
```

| Field | Meaning |
| --- | --- |
| `checks` | `{files}` is the changed files that match `files`. The `run_checks` of builders, patch agents and light agents runs only the checks. |
| `tests` | `{tests}` runs the targeted tests in one command, `{test}` one command for each file. Targeted tests are the changed test files and the test files whose import lines name a changed file. A changed file that no test imports gets the test files that have its base name as a word. They run one time, when an agent submits its log. |
| `ci` | The form of `checks`. Runs at each submit of an editing agent, after the targeted tests, and as the final checks of a review run. On Cloudflare, it replaces GitHub CI for a review run. |
| `protect` | Paths that agents cannot write. A `*` matches inside one path segment. |
| `env`, `guides` | Extra environment variables for the checks. Reference material at `/guides/<name>`. The STE dictionary is optional: see [agents/guides/ste/README.md](agents/guides/ste/README.md). |
| `answerers` | Who can answer questions. |
| `questions` | `"recommended"`: the host takes the recommendation for every question, asks nobody, and lists the answers in the report. `--hotfix` does the same for one run. |
| `merge` | `"squash"`, `"merge"` or `"rebase"`: the host merges a ready development PR with that method. With `research.records`, it also merges the record PR of each research run at once. Without it, the host does not merge. |
| `research` | The research notebook. Its commands print a JSON last line. The host waits and retries public commands on exit 75 (RD11). Private tests stop on any failure. A run checks its `setup` on each kind of machine before its first turn, and a failed setup stops the run with the cause, never as a research result (RD12). `research.timeouts` are in ms. `plan`, `fetch`, `unit` and `merge` fan out stage 6 to `--parallel` units (default 32). `research.sweep` runs stage 7, only locally ([spec, 6.3](docs/specs/research-workflow.md#63-the-domain-in-the-notebook), RG11). `research.placement`, or the `machine` of a plan, puts the units on vast.ai leases of `research.machines` (GPU, or CPU with `gpus: 0`), locally with `VAST_API_KEY` ([machines spec](docs/specs/machines.md)). `research.records` is a directory where each run writes its record at its end, also when it is blocked, for later runs. The host merges the record PR with `merge`, with no review (RD10). |

## Run locally

```bash
npm run review -- --repo ~/src/app --pr 123     # review a PR, add --ship to push the fixes and mark it ready on PASS
npm run review -- --repo ~/src/app --base main --ask-file ask.md
npm run develop -- --repo ~/src/app --ask "A retried event sends one notification. Two distinct events still send two."  # --issue <n> links the PR
node --disable-warning=ExperimentalWarning src/node/research.ts --repo ~/src/notebook --program-file program.md  # ends in a dossier PR, needs gh auth login
npm run swarm -- --repo ~/src/app --ask-file ask.md   # name the outcomes that must hold when the units work together
npm run swarm-watch -- --run <id>                     # a live view of a swarm run, or of one unit with --unit <id>
```

- **Questions** go to the PR, the terminal, or `runs/<run>/questions-<batch>.md`. Use `/answer` with one line per question (`Q1: b` or your own words), or `/answer recommended`.
- **Results** are in `runs/<run>/`: `report.md`, `gate-log.txt`, the ledger, and the journal of each agent. Review
  fixes stay on `factory/<run>`. The run deletes that branch at its end after `--ship` or a closed PR.
- **Development** asks work best when they name what should change and what should keep working. The planner writes cases automatically. The host checks each baseline before building and requires each case to pass on the final SHA. To bring your own test, add `--acceptance case.json`. [Case format and replay](docs/replays/217/report.md).
- **Research** can use a [private partition](docs/specs/research-confirmation.md) for one frozen selection. Use a trusted notebook and Docker. Keep the original evidence and preregistration. [Scout and release](docs/specs/research-release.md) preview issues. Publishing requires approval of the exact text.
- **Swarm** checks each active unit's promise on the assembled tree before opening the PR. In either workflow, read **Plan evidence** in `report.md` for the owner, baseline, and final result.
- **Flags:** `--models file.json` sets the model of each role. `--run <id>` resumes a stopped run from its ledger.
- **Budget:** `--budget <usd>` gives a notice at the budget and at each doubling of it (on Cloudflare, in the status
  comment). It stops nothing and counts only the model cost. `MODEL_PRICES` (on Cloudflare, a secret) is JSON with the
  USD per million tokens of each model ID (`input`, `cached_input`, `cache_write`, `output`). A model without a price
  costs as `claude-opus-5-5`. `MACHINE_PRICES` gives the USD for each hour of each container type.
- **Commits** are unsigned, unless a GitHub rule requires signed commits. Then signing must work without a prompt.
- **Rex:** in [Rex](https://www.superlogical.com/rex/docs/what-is-rex), the tab of a run shows its stage or unit turns,
  questions and result. Rex asks the questions and resumes the run after a restart: see `scripts/rex/agent-factory.lua`.

## Cloudflare

```bash
# needs Workers Paid, Containers and local Docker. For swarms set SWARM_IMAGE and prepare offline setup.
git switch main && git pull --ff-only && npx wrangler deploy
for name in GITHUB_TOKEN GITHUB_WEBHOOK_SECRET ANTHROPIC_API_KEY OPENAI_API_KEY ADMIN_TOKEN ALLOWED_USERS; do
  npx wrangler secret put $name
done
```

| Name | Meaning |
| --- | --- |
| `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` | The Worker calls GitHub as this GitHub App. The key must be PKCS#8 (`openssl pkcs8 -topk8 -nocrypt`). |
| `GITHUB_TOKEN` | Without the App: a fine-grained token with read and write access to Contents, Pull requests, Issues and Actions, and read access to Commit statuses. |
| `ALLOWED_USERS` | The GitHub logins, comma-separated, that can start runs and answer questions. |
| `agent-develop`, `agent-research`, `agent-review` | Labels. Every 5 minutes, a sweep starts a run for each open issue (develop, research) or PR (review) with the label, when it has no run and a login in `ALLOWED_USERS` added the label. The sweep also prunes the `factory/*` branches of each repository. It needs the App. |
| `GITHUB_APP_WEBHOOK_SECRET` | Optional. The secret of one App webhook at `https://<worker>/github/webhook`, with the events Issue comments, Issues, Pull requests, Workflow runs and Statuses. Without it, the Worker checks the webhook of each repository with `GITHUB_WEBHOOK_SECRET`. With a webhook, labels, comments and answers take effect at once. Without one, runs poll for answers and CI. The Worker ignores the comment, issue and PR events of its own bot. |
| `factory/**` | Each target repository needs CI on pull requests and on pushes to these branches. Fork PRs are refused, because that CI runs fork code with the repository secrets. |
| `FACTORY_URL`, `ADMIN_TOKEN` | `npm run remote` reads them from the environment or `.secrets/cloudflare.env`. `https://<worker>/openapi.json` describes its routes for other tools. |
| research credential `secret` | The name of a Worker secret that you set with `npx wrangler secret put <NAME>`, not a host secret or a Worker setting. |

A run edits one status comment, and posts a new comment only when you must act. A development PR says `Closes #<issue>`.
A run that stops on an error that can pass starts again after 30 minutes, at most three times.

```bash
npm run remote -- start acme/app#123     # a review run on a PR (--ship, --full, --budget)
npm run remote -- develop acme/app#45    # a development run on an issue (--base, --hotfix, --spec, --full, --parallel, --budget)
./sophon remote swarm status acme/app#45 --id run-1   # private status of an existing swarm
npm run remote -- research acme/app#45   # a research run on a program issue (--base, --parallel, --budget)
npm run remote -- resume acme/app#45     # wake a paused run, or start a run that stopped on an error
npm run remote -- status acme/app#45     # or report
npm run remote -- prune acme/app         # delete the merged, applied and stranded factory/* branches
npm run remote -- inbox                  # the questions, stops, failures and PRs to merge that wait for you (needs the App)
npm run remote -- watch                  # the inbox in a terminal tab, one record for each item (inbox --json for scripts)
npm run metrics                          # CPU, memory and network of each build container
```

[AGENTS.md](AGENTS.md) has the layout, `npm run check`, `npm test` and the rules for changes. License: [MIT](LICENSE).
