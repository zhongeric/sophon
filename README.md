# agent-factory

agent-factory runs workflows of specialized agents on [nanocode-ts](https://github.com/nanocodexyz/nanocode-ts).
A host program owns the flow and the rules. Each agent gets one role, a new session, its own workspace, and a submit
tool whose input the host checks. No agent sees another agent's conversation. A swarm agent directs only its own units.

| Workflow | What it does | Status |
| --- | --- | --- |
| Code review loop | Context-free reviewers at the same time, a gate, patch agents, and a second pass on another model family | Built |
| Development workflow | From an issue to a reviewed PR: intake, plan, builders, CI, then the review loop | Built |
| Research workflow | Hypotheses and tests on public data, with preregistration and blinding | In progress |
| Swarm workflow | Units at the same time, each checked by an oracle that it cannot change, directed by their managers, then one draft PR | In progress, locally |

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

- **Triage.** A change to docs and tests only takes the light loop. Solidity `src/` and `script/`, agent prompts and
  rule files (`agents/`, `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING*`) take the strict loop. `--full` forces the strict
  loop. All other changes take the standard loop.
- **Scale.** A diff over 600 lines splits across up to 4 bugs reviewers. Patch agents split the bug findings by file.
- **Static rules.** Each profile has mechanical rules, for example a fixed Solidity pragma, or no `.env` file in the
  change. The host checks the added lines and gives each break to the patch agent.
- **Models.** Step 1 runs on Opus 5.5, with the rules track on Sol. Step 2 and late bugs roles swap the model family.
- **Resume.** Each step's result goes to the run's ledger, so a stopped run continues where it stopped.

## Rules the host enforces

| Rule | How |
| --- | --- |
| Reviewers are context-free and read-only | Each agent is a new session. Writes to the reviewed tree fail. |
| Findings need evidence | `submit_findings` refuses a finding whose quote is not at its file and line. |
| Every finding gets an answer | The patch log lists each finding as applied or skipped, with a reason. A skipped critical or high finding fails the run. |
| Questions only when they need you | A run asks only when a choice changes the scope of the ask, what agents can reach or do, spend or a public action, or a recorded decision (D11). It takes the recommendation for every other question, posts nothing, and lists it in the report. |
| Agents stay in their workspace | An in-process shell, with no network, a hidden `.git`, and no writes through a symlink. |
| Checks stay strong | Agents cannot write `.agent-factory.json`, protected paths or `.github/`. Check commands come from the config. |
| A PR cannot change its own rules | On Cloudflare, the config comes from the base branch. |
| Allowed models | Opus 5.5, Astra 6, Astra 6.2, Sol 6.2 and Fable 5.2, or the list in `ALLOWED_MODELS`. Step 2 must use the other family. |
| Keys stay in the host | A key goes only to its own provider. Check commands get an allowlisted environment. |

Checks run the repository's code, as CI does. Locally, a Docker container of `containers/build` runs them with only
the worktree mounted (`--host-machine`: on this machine). On Cloudflare, code under review never runs in the Worker.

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

- `{files}` is the changed files that match `files`. `{tests}` runs the targeted tests in one command, and `{test}`
  runs one command for each test file.
- `protect` lists paths that agents cannot write. A `*` matches inside one path segment.
- `env` lists extra environment variables for the checks. `guides` mounts reference material at `/guides/<name>`. The
  STE dictionary is optional: see [agents/guides/ste/README.md](agents/guides/ste/README.md).
- `answerers` limits who can answer questions. `research` configures a research notebook. Its commands print a JSON
  last line, `research.timeouts` gives their timeouts in ms, `plan`, `fetch`, `unit` and `merge` fan out stage 6 in a
  pool of `--parallel` units (default 32), and `research.sweep` runs stage 7, only locally ([spec, 6.3](docs/specs/research-workflow.md#63-the-domain-in-the-notebook), RG11).
- Targeted tests are the changed test files, and the test files whose import lines name a changed file. A changed
  file that no test imports gets the test files that have its base name as a word. The `run_checks` of builders,
  patch agents and light agents runs only the checks. Their targeted tests run one time, when they submit their log.
- `ci` has the form of `checks`. Its commands run at each submit of an editing agent, after the targeted tests, and
  as the final checks of a review run. On Cloudflare, they replace GitHub CI for a review run.
- `merge` (`"squash"`, `"merge"` or `"rebase"`) is the standing permission for the host to merge a ready development
  PR with that method. Without it, the host does not merge.
- `questions: "recommended"` is the standing answer to every question of a run: the host takes the recommendation and
  asks nobody. The report lists the answers. `--hotfix` does the same for one run.

## Run locally

```bash
npm run review -- --repo ~/src/app --pr 123     # review a PR, add --ship to push the fixes and mark it ready on PASS
npm run review -- --repo ~/src/app --base main --ask-file ask.md
npm run develop -- --repo ~/src/app --ask "Add a fee switch, off by default"
node --disable-warning=ExperimentalWarning src/node/research.ts --repo ~/src/notebook --program-file program.md  # ends in a dossier PR, needs gh auth login
npm run swarm -- --repo ~/src/app --ask-file ask.md   # units at the same time: docs/specs/swarm-workflow.md
npm run swarm-watch -- --run <id>                     # a live view of a swarm run, or of one unit with --unit <id>
```

- **Questions** that need you (D11) go to the PR, the terminal, or `runs/<run>/questions-<batch>.md`. Answer with `/answer` and one
  line for each question (`Q1: b`, or your own words), or with `/answer recommended`.
- **Results** are in `runs/<run>/`: `report.md`, `gate-log.txt`, the ledger, and the journal of each agent. Review
  fixes stay on `factory/<run>`. The run deletes it at its end after `--ship` or a closed PR.
- **Models:** `--models file.json` sets the model of each role. `--run <id>` resumes a run of each CLI.
- **Budget:** `--budget <usd>` sets a guideline for the spend of a run: a notice at the budget and at each doubling of
  it (on Cloudflare, in the status comment). No budget stops a run. `MODEL_PRICES` is JSON with the USD per million
  tokens of each model ID (`input`, `cached_input`, `cache_write`, `output`), and `MACHINE_PRICES` the USD for each
  hour of each container type. A budget counts only the model cost. A model without a price costs as `claude-opus-5-5`.
- **Issues:** `npm run develop -- --issue <n>` puts `Closes #<n>` in the PR body, so the merge closes the issue.
- **Commits:** the host commits unsigned, unless a GitHub rule requires signed commits on a branch that the run pushes.
  Then signing must work without a prompt.
- **Rex:** in [Rex](https://www.superlogical.com/rex/docs/what-is-rex), the tab of a run shows its stage or unit turns,
  questions and result. Rex asks the questions and resumes the run after a restart: see `scripts/rex/agent-factory.lua`.

## Cloudflare

You need Workers Paid, Containers for development runs, research runs and review runs whose config has tests, and
Docker on the machine that deploys. When you set `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY`, the Worker calls
GitHub as that GitHub App. The key must be PKCS#8 (`openssl pkcs8 -topk8 -nocrypt`). Without them, the Worker uses
`GITHUB_TOKEN`, a fine-grained token with read and write access to Contents, Pull requests, Issues and Actions, and read
access to Commit statuses. Each target repository needs CI on pull requests and on pushes to `factory/**`. Fork
PRs are refused, because that CI would run fork code with the repository secrets.

```bash
git switch main && git pull --ff-only && npx wrangler deploy
for name in GITHUB_TOKEN GITHUB_WEBHOOK_SECRET ANTHROPIC_API_KEY OPENAI_API_KEY ADMIN_TOKEN ALLOWED_USERS; do
  npx wrangler secret put $name
done
```

`ALLOWED_USERS` is the GitHub logins, comma-separated, that can start runs and answer questions. Budgets need a `MODEL_PRICES`
secret. The `secret` of a research credential is the name of a Worker secret that you set with
`npx wrangler secret put <NAME>`. It cannot be a host secret or a Worker setting.

`npm run remote` starts and follows runs. It reads `FACTORY_URL` and `ADMIN_TOKEN` from the environment or from
`.secrets/cloudflare.env`. For other tools, `https://<worker>/openapi.json` describes the same routes. A run that stops on
an error that can pass starts again by itself after 30 minutes, at most three times.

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

Every 5 minutes, a sweep finds the open issues with the `agent-develop` or `agent-research` label and the open PRs with
the `agent-review` label. It starts a run for each one that has no run, when a login in `ALLOWED_USERS` added the
label. The sweep also prunes the factory/* branches of each repository, and it needs the App. The webhook is optional:
it makes labels, comments and answers take effect at once. Without it, runs poll for answers and CI. One App webhook
replaces the webhook of each repository: point it at `https://<worker>/github/webhook` and set its secret as
`GITHUB_APP_WEBHOOK_SECRET`. Without that secret, the Worker checks the webhook of each repository with
`GITHUB_WEBHOOK_SECRET`. Use the events Issue comments, Issues, Pull requests, Workflow runs and Statuses. The Worker
ignores the comment, issue and PR events of its own bot.

A Cloudflare Container with no secrets runs the commands of development, research and review runs. Commits go
through the GitHub API. A development PR says `Closes #<issue>`. A run edits one status comment, and posts a new
comment only when you must act.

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
