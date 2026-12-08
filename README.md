# agent-factory

agent-factory runs workflows of specialized agents on [nanocode-ts](https://github.com/nanocodexyz/nanocode-ts). A host
program owns the flow and the rules. Each agent gets one role, a new session, its own workspace, and a submit tool whose
input the host checks. No agent sees the conversation of another agent. A swarm agent directs only its own units.

| Workflow | What it does | Status |
| --- | --- | --- |
| Code review loop | Context-free reviewers at the same time, a gate, patch agents, and a second pass on another model family | Built |
| Development workflow | From an issue to a reviewed PR: intake, plan, builders, CI, then the review loop | Built |
| Research workflow | Hypotheses and tests on public data, with preregistration and blinding | In progress |
| Swarm workflow | Units at the same time, each checked by an oracle that it cannot change, then one draft PR | In progress, locally |

Each workflow runs locally as a CLI, or on Cloudflare as a Worker with one Durable Object for each PR or issue. The
designs and their decisions are in [docs/specs](docs/specs).

## The review loop

```
freeze ─▶ triage: light, standard or strict

strict:   step 1: minimize │ rules │ bugs ×1-4 │ anti-slop     read-only, at the same time
          ─▶ gate ─▶ patch ×1-4 by file ─▶ commit
          ─▶ step 2: late-minimize │ late-rules on the new diff   each on the other model family
          ─▶ gate ─▶ patch ─▶ commit ─▶ late bugs on every fix ─▶ gate ─▶ patch ─▶ commit
          ─▶ checks ─▶ intent ─▶ PASS or FAIL

standard: step 1: rules │ bugs ×1-4 │ cleanup                   read-only, at the same time
          ─▶ gate ─▶ patch ×1-4 by file ─▶ commit
          ─▶ late bugs on every fix, on the other model family ─▶ gate ─▶ patch ─▶ commit
          ─▶ checks ─▶ intent ─▶ PASS or FAIL

light:    one reviewer that also fixes ─▶ commit ─▶ checks ─▶ PASS or FAIL
```

- **Triage:** docs and tests only take the light loop. Solidity `src/` and `script/`, `agents/`, `AGENTS.md`,
  `CLAUDE.md` and `CONTRIBUTING*` take the strict loop, and so does `--full`. All other changes take the standard loop.
- **Scale:** a diff over 600 lines splits across up to 4 bugs reviewers. Patch agents split the findings by file.
- **Static rules:** the host checks the added lines against the mechanical rules of each profile, for example a fixed
  Solidity pragma.
- **Models:** step 1 runs on Opus 5.5, with the rules track on Sol. Step 2 and late bugs use the other model family.
- **Resume:** the ledger of the run records each step, so a stopped run continues where it stopped.

## Rules the host enforces

- Reviewers are new, read-only sessions. `submit_findings` refuses a finding whose quote is not at its file and line.
- The patch log lists each finding as applied or skipped, with a reason. A skipped critical or high finding fails the run.
- A run asks you only when a choice changes the scope, the access of agents, spend, a public action or a recorded
  decision (D11). For all other questions, it takes the recommendation and lists it in the report.
- Agents work in an in-process shell, with no network, a hidden `.git`, and no writes through a symlink. They cannot
  write `.agent-factory.json`, protected paths or `.github/`. Check commands come from the config, and on Cloudflare,
  the config comes from the base branch.
- Allowed models: Opus 5.5, Astra 6, Astra 6.2, Sol 6.2 and Fable 5.2, or the list in `ALLOWED_MODELS`.
- A key goes only to its own provider. Check commands get an allowlisted environment.
- Checks run the code of the repository, as CI does. Locally, a Docker container of `containers/build` runs them with
  only the worktree mounted (`--host-machine`: on this machine). On Cloudflare, code under review never runs in the Worker.

## Setup

```bash
npm install                                       # local runs also need Docker
export ANTHROPIC_API_KEY=... OPENAI_API_KEY=...   # or --claude-plan (nc Claude login), --codex-plan (Codex CLI login)
```

A repository needs no config when a profile knows its stack:

| Profile | Applies when | Checks and tests |
| --- | --- | --- |
| `solidity` | `foundry.toml` | `forge build`, `forge fmt --check`, `forge test` |
| `typescript` | `package.json` and `tsconfig.json` | the `typecheck` script or `tsc`, `eslint`, `vitest` or `jest` |
| `python` | `pyproject.toml` or `requirements.txt` | `ruff` or a compile check, and `pytest`, in a `.venv` |

For another stack, or to change a default, add `.agent-factory.json` at the root. Each field replaces its default:

```json
{
  "stack": "TypeScript",
  "checks": { "typecheck": "npm run typecheck", "lint": { "command": "npx eslint {files}", "files": "\\.tsx?$" } },
  "tests": { "pattern": "\\.test\\.tsx?$", "command": "npx vitest run {tests}" },
  "setup": "npm ci",
  "protect": ["package.json", "tsconfig.json"]
}
```

| Field | Use |
| --- | --- |
| `checks` | `{files}` is the changed files that match `files`. Agents get them from `run_checks`, with no tests. |
| `tests` | `{tests}` runs the targeted tests in one command, `{test}` one command for each file. They run when an agent submits its log. |
| `protect` | Paths that agents cannot write. A `*` matches in one path segment. |
| `env` | Extra environment variables for the checks. |
| `guides` | Reference material at `/guides/<name>`. The STE dictionary is optional: see [agents/guides/ste/README.md](agents/guides/ste/README.md). |
| `answerers` | Who can answer questions. |
| `ci` | The form of `checks`. Runs at each submit of an editing agent after the targeted tests, and as the final checks of a review run. On Cloudflare, it replaces GitHub CI for a review run. |
| `merge` | `"squash"`, `"merge"` or `"rebase"`: the host merges a ready development PR with that method. Without it, the host does not merge. |
| `questions` | `"recommended"`: the host takes the recommendation for every question and lists the answers in the report. `--hotfix` does the same for one run. |
| `research` | The research notebook. Its commands print a JSON last line. `research.timeouts` gives their timeouts in ms. `plan`, `fetch`, `unit` and `merge` fan out stage 6 in a pool of `--parallel` units (default 32). `research.sweep` runs stage 7, only locally ([spec, 6.3](docs/specs/research-workflow.md#63-the-domain-in-the-notebook), RG11). |

Targeted tests are the changed test files and the test files that import a changed file. A changed file that no test
imports gets the test files that have its base name as a word.

## Run locally

```bash
npm run review -- --repo ~/src/app --pr 123     # review a PR, add --ship to push the fixes and mark it ready on PASS
npm run review -- --repo ~/src/app --base main --ask-file ask.md
npm run develop -- --repo ~/src/app --ask "Add a fee switch, off by default"   # --issue <n> adds Closes #<n> to the PR
node --disable-warning=ExperimentalWarning src/node/research.ts --repo ~/src/notebook --program-file program.md  # ends in a dossier PR, needs gh auth login
npm run swarm -- --repo ~/src/app --ask-file ask.md   # units at the same time: docs/specs/swarm-workflow.md
npm run swarm-watch -- --run <id>                     # a live view of a swarm run, or of one unit with --unit <id>
```

- **Questions** (D11) go to the PR, the terminal, or `runs/<run>/questions-<batch>.md`. Answer with `/answer` and one
  line for each question (`Q1: b`, or your own words), or with `/answer recommended`.
- **Results** go to `runs/<run>/`: `report.md`, `gate-log.txt`, the ledger, and the journal of each agent. Review
  fixes stay on `factory/<run>`. The run deletes this branch at its end after `--ship` or a closed PR.
- **Options:** `--models file.json` sets the model of each role. `--run <id>` resumes a run of each CLI.
- **Budget:** `--budget <usd>` gives a notice at the budget and at each doubling of it. It never stops a run, and it
  counts only the model cost. `MODEL_PRICES` is JSON with the USD per million tokens of each model ID (`input`,
  `cached_input`, `cache_write`, `output`). A model without a price costs as `claude-opus-5-5`. `MACHINE_PRICES`
  gives the USD for each hour of each container type.
- **Commits** are unsigned, unless a GitHub rule requires signed commits on a branch that the run pushes. Then signing
  must work without a prompt.
- **Rex:** in [Rex](https://www.superlogical.com/rex/docs/what-is-rex), the tab of a run shows its turns, questions and
  result. Rex asks the questions and resumes the run after a restart: see `scripts/rex/agent-factory.lua`.

## Cloudflare

You need Workers Paid, Containers for development, research and review runs whose config has tests, and Docker on the
deploy machine. With `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` (PKCS#8: `openssl pkcs8 -topk8 -nocrypt`), the
Worker calls GitHub as that GitHub App. If not, it uses `GITHUB_TOKEN`, a fine-grained token with read and write access to
Contents, Pull requests, Issues and Actions, and read access to Commit statuses. Each target repository needs CI on
pull requests and on pushes to `factory/**`. The Worker refuses fork PRs, because that CI runs fork code with the
repository secrets.

```bash
git switch main && git pull --ff-only && npx wrangler deploy
for name in GITHUB_TOKEN GITHUB_WEBHOOK_SECRET ANTHROPIC_API_KEY OPENAI_API_KEY ADMIN_TOKEN ALLOWED_USERS; do
  npx wrangler secret put $name
done
```

- `ALLOWED_USERS`: the comma-separated GitHub logins that can start runs and answer questions.
- Budgets need a `MODEL_PRICES` secret.
- The `secret` of a research credential is the name of a Worker secret (`npx wrangler secret put <NAME>`), not a
  host secret or a Worker setting.

`npm run remote` reads `FACTORY_URL` and `ADMIN_TOKEN` from the environment or from `.secrets/cloudflare.env`.
`https://<worker>/openapi.json` describes the same routes for other tools. A run that stops on an error that can pass
starts again after 30 minutes, at most three times.

```bash
npm run remote -- start acme/app#123     # a review run on a PR (--ship, --full, --budget)
npm run remote -- develop acme/app#45    # a development run on an issue (--base, --hotfix, --spec, --full, --parallel, --budget)
npm run remote -- research acme/app#45   # a research run on a program issue (--base, --parallel, --budget)
npm run remote -- resume acme/app#45     # wake a paused run, or start a run that stopped on an error
npm run remote -- status acme/app#45     # or report
npm run remote -- prune acme/app         # delete the merged, applied and stranded factory/* branches
npm run remote -- inbox                  # the questions, stops, failures and PRs to merge that wait for you (needs the App)
npm run remote -- watch                  # the inbox in a terminal tab, one record for each item (inbox --json for scripts)
npm run metrics                          # CPU, memory and network of each build container
```

- **Sweep:** every 5 minutes, the Worker starts a run for each open issue with the `agent-develop` or `agent-research`
  label and each open PR with the `agent-review` label, when a login in `ALLOWED_USERS` added the label. It also
  prunes the factory/* branches. The sweep needs the App.
- **Webhook** (optional): labels, comments and answers take effect at once. Without it, runs poll for answers and CI.
  Point one App webhook at `https://<worker>/github/webhook` with the secret `GITHUB_APP_WEBHOOK_SECRET`. Without that
  secret, the Worker checks the webhook of each repository with `GITHUB_WEBHOOK_SECRET`. Events: Issue comments,
  Issues, Pull requests, Workflow runs and Statuses. The Worker ignores the events of its own bot.
- A Cloudflare Container with no secrets runs the commands. Commits go through the GitHub API. A development PR says
  `Closes #<issue>`. A run edits one status comment, and posts a new comment only when you must act.

## Layout

```
agents/            the guidelines of each role, with profiles/ for each stack and research/ for the research roles
src/core/          the workflows, the rules and the agent host, with no platform code
src/node/          the local CLIs
src/cloudflare/    the Worker and the Durable Objects
containers/build/  the build image of development and review runs
docs/specs/        the designs and their decisions
```

## Development

```bash
npm run check   # types: Node, the core without Node types, and the Worker
npm test        # unit tests, both workflows against scripted models, and the Worker under wrangler dev
```

[AGENTS.md](AGENTS.md) has the rules for changes to this repository. MIT license: see [LICENSE](LICENSE).
