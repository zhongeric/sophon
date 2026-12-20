# Optimize one artifact

Run this in a Sophon checkout after `npm ci`. The demo uses a synthetic queue. It needs no model key.

```sh
./sophon demo queue
./sophon optimize status queue
./sophon optimize report queue --json
./sophon optimize export queue best.json
```

The demo changes the worker pool size and batch size. Its simulator measures how long the pool takes to drain the
queue. A large batch saves dispatch time but can leave one core busy while the others wait. The first score comes
from eight fixed traces. Two new batches of 32 traces each test a finalist against the original pool. These numbers
describe the simulation. Measure a real service before changing its settings.

Use `./sophon demo` without a directory to get a temporary project and its absolute path. Each command also accepts
`--json`. The standalone command is `node src/node/optimize.ts` with the same arguments after `optimize`.

## Start from your own files

Prepare trusted programs that implement the [local protocol](#local-programs). Copy the files and check the
original in two commands. Substitute your paths and goal.

```sh
./sophon optimize init experiment --keep pool.json --min "Minimize queue time in ms" \
  --screen time.mjs --screen-data training.json --confirm check.mjs --confirm-data held-out.json \
  --margin 10 --budget 33 --width 4 --waves 3 --worker propose.mjs
./sophon optimize eval experiment
```

Choose `--max "goal"` for a higher score. To use a model, replace `--worker propose.mjs` with `--model ID`
and optionally `--plan` for a supported subscription. Use `--live` when starting or resuming that project.
The width, wave count and both data files are optional. The default minimum budget is 11 credits.

Initialization copies the input files into a new directory without executing them. Use regular files without
symbolic or hard links. Sophon rejects identical screen and confirmation data even if JSON spacing or key order
differs. Check for partially overlapping cases yourself. The `eval` command runs only the original screen and
needs no provider key or confirmation files. It creates no run. The run measures the original again and charges
that screen to its budget.

## Start from the example

```sh
./sophon optimize init experiment
# Edit the files, review the scripts and fix the two data partitions before the first run.
./sophon optimize run experiment --pause-after 1
./sophon optimize status experiment
./sophon optimize resume experiment
./sophon optimize export experiment verified.txt
```

Use a new directory for each experiment. `init` writes the complete example. Replace `artifact.txt` with your original
UTF-8 file, such as a scheduling policy or a set of model parameters. Describe the goal and legal changes in
`optimize.json`. Replace the evaluator scripts. Make them check every hard constraint before scoring a candidate.
For a scientific task, keep observations, references, data splits and scoring rules in the trusted evaluator. Let a
worker change only the reasoning, method or candidate parameters.

A small configuration for a deterministic screen follows.

```json
{
  "goal": "Minimize queue time in ms. Return JSON with workers 1 to 8 and chunk 1 to 64.",
  "direction": "min",
  "margin": 10,
  "budget": 33,
  "width": 4,
  "waves": 3,
  "confirmations": 2,
  "cache": true
}
```

The first four fields are required. `direction` is `min` or `max`. A positive `margin` is the smallest useful
improvement in the units of the score. The remaining settings are optional.

| Setting | Default | Effect |
| --- | --- | --- |
| `width`, `waves` | 4, 10 | At most 128 proposals per wave. The budget can reduce the width. |
| `policy` | `fixed` | `serial` uses one proposal. `adaptive` reduces width after improvement and restores it on a stall. |
| `sharing` | `shared` | Each proposal starts from the best parent. `isolated` keeps separate lanes. `periodic` exchanges the best parent every `shareEvery` waves. |
| `patience`, `restarts` | off, 0 | After this many flat waves, restart from the original if a restart remains. Otherwise stop. Keep all evidence. |
| `narrow` | on for adaptive | Request a final serial wave when possible. |
| `cache` | false | Reuse identical screens and release duplicate screen credits. Enable only with a deterministic screen. |
| `confirmations` | 2 | Maximum number of distinct finalists. Each gets two separate checks. |
| `maxBytes` | 65536 | Size limit of one artifact, at most 1 MiB. |
| `timeoutMs` | 10000, or 180000 with an agent | Time limit per program or agent attempt, at most one hour. |

## Local programs

Use only reviewed, standalone Node programs. Each call runs in a fresh temporary directory with the script,
an empty environment and Node permissions that restrict file access and child processes. The host passes one JSON
object on stdin and expects one JSON object on stdout, up to 8 MiB. Any extra logs on stdout make the call fail.
The host discards stderr. Node permissions cannot isolate hostile code or guarantee network isolation. Do not run
untrusted scripts. Treat candidate text as data. For executable candidates use a separate hardened evaluator.

| File | Request | Reply |
| --- | --- | --- |
| `worker.mjs` | `{base, target, slot, wave, goal}` plus `techniques` if configured | `{"artifact":"full file text"}` with an optional registered `technique` |
| `screen.mjs` | `{artifact, data}` | `{"score":24.5}` |
| `confirm.mjs` | `{original, artifact, batch, data}` | `{"samples":[[30,22],[31,23],[29,22]]}` |
| `replay.mjs` | `{base, technique}` | `{"artifact":"full file text"}` |

The parent text is `base`. The absolute target is in the units of the evaluator. Slots and waves start at zero.
Only the screen receives optional `screen.json` as `data`. Only the confirmation program receives optional
`confirm.json`. Each data file can hold up to 32 MiB of JSON. All other input files must fit in 1 MiB each.

For each batch, evaluate both files on the same cases. Each pair is `[original, candidate]`. Return 2 to 10000
finite pairs. The host sends distinct keys such as `finalist-0-batch-0` and `finalist-0-batch-1`. The evaluator
must map each key to fresh independent cases. The host cannot infer statistical independence from numbers.
Keep holdout results out of worker prompts and future decisions about the same data.

For optional transfer, register a finite list such as `"replay":{"techniques":["batch"],"bases":["a","b"]}`.
Use real alternate artifact texts for the bases. Implement each named change in `replay.mjs`. A worker can name a
change. The host tests it on at least two other bases before it can apply to the leader. Replay runs only when
workers share results and the budget covers the checks.

## Use NanoCode

Run `./sophon doctor` to find a configured model. Set the following field in `optimize.json` in a new project.
Replace the model placeholder with a permitted model ID. Increase the budget to include the extra screens.

```json
"agent": { "model": "<model-id>", "maxTurns": 5, "screens": 1, "plan": false }
```

Run `./sophon optimize run experiment --live` and add `--live` on resume. This sends the goal, parent artifact,
target and available technique names to the provider. Keep secrets out of these fields. Each attempt starts a new
NanoCode session with private memory. The host evaluates the submission. The optional screening tool reveals only
a numeric screen score. `agent.screens` defaults to zero. `agent.maxTurns` limits provider calls per proposal and
defaults to five. Use `plan: true` for a supported subscription login. A configured agent replaces `worker.mjs`.

## Cost, checkpoints and evidence

The integer budget counts work credits. Default `costs` are one for `proposal`, one for `screen`, one for `replay`
and two per `confirmation` batch. The host measures the original once. It sets aside both checks for every
possible finalist before search. It reserves a proposal, all allowed intermediate screens and a final screen
per slot before dispatch. Failed and interrupted work can consume its full reservation. Set `MODEL_PRICES`
for estimated USD from reported token usage. The credit limit cannot cap a provider bill. The report includes
receipts for failed calls, priced spend and an unknown total when an attempt lacks a price or receipt.

The host saves the private checkpoint, artifacts and receipts under `.sophon/`. Keep this directory out of source
control. Only one writer can own a run. Use `--pause-after N` to stop after N more proposal waves. On resume, any
interrupted reservation counts as failed. The host never retries a partially observed confirmation batch.
Resume and export check the saved digest against the inputs and Node version, platform and architecture.
Use trusted local storage. Digests detect accidental changes and give no protection from a malicious host owner.

The status shows the best exploratory score and a separate verified artifact ID. The report records SHA-256
artifact IDs and trial scores as gains over the original. Positive means better in both directions. Screening
ends before confirmation starts. Each check must independently beat the margin with a one-sided Student's t
lower confidence bound on the paired gains at `1 - 0.05 / confirmations`. This rule assumes independent samples
and an appropriate model for the mean. The first passing finalist in screen rank wins. Export requires a completed
run and two passes. It verifies the exact bytes and refuses to overwrite a file. If `verified` is null, there is
no artifact to release.
