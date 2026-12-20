# Replay of PR #217

The parent and the landed commit both give a notice at a $1 budget. At $2 the parent asks the
operator for a decision. The landed change continues with the original $1 budget. The test also
checks spend below the budget and concurrent and repeated checks at the thresholds. [PR #217](https://github.com/zhongeric/sophon/pull/217)

The section below came from the development report renderer. The host ran the same frozen test
in detached checkouts of the two historical commits using the parent’s test command. Dependencies
were installed from each lockfile. This replay exercises the budget gate with recorded spend
and an in-memory notification channel. No agent calls or GitHub writes were needed.

## Acceptance case

Test: `test/acceptance-budget.test.ts`

- Base `d97cfef479df09c8934cf243804bb5ed6c13a346` — expected failure (exit 1)
  Command: `node --disable-warning=ExperimentalWarning --test --test-timeout=300000 'test/acceptance-budget.test.ts'`

      Budget gate asked for a decision at twice the budget

- Candidate `657ece81610308029f1d2063241cd1236955d1a8` — pass (exit 0)
  Command: `node --disable-warning=ExperimentalWarning --test --test-timeout=300000 'test/acceptance-budget.test.ts'`

      Run continued with one notice at $1 and one at $2

## Reproduce

From the checkout that contains this report, run the commands below with Node 22.18 or newer.
They create two detached worktrees in a temporary directory. Each receives the test from the
same [case file](case.json). The parent test exits 1 and the candidate test exits 0.

```bash
case_file="$PWD/docs/replays/217/case.json"
replay_dir="$(mktemp -d)"
git worktree add --detach "$replay_dir/base" d97cfef479df09c8934cf243804bb5ed6c13a346
git worktree add --detach "$replay_dir/candidate" 657ece81610308029f1d2063241cd1236955d1a8
for revision in base candidate; do
  (
    cd "$replay_dir/$revision" || exit 1
    npm ci --no-audit --no-fund || exit 1
    node -e 'const fs = require("node:fs"); const c = JSON.parse(fs.readFileSync(process.argv[1])); fs.writeFileSync(c.path, c.source, {flag:"wx"})' "$case_file" || exit 1
    node --disable-warning=ExperimentalWarning --test --test-timeout=300000 test/acceptance-budget.test.ts
  )
done
```
