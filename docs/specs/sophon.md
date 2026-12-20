# Using Sophon

Use Node 22.18 or later. Run these commands in this checkout. You can also call the launcher by absolute path
from another directory. Use `node sophon` in place of `./sophon` if your shell cannot run it directly.

```sh
npm ci
./sophon doctor
./sophon demo queue
./sophon optimize report queue --json
./sophon optimize export queue best.json
```

The demo improves a simulated queue schedule. The host scores each proposal. It exports a file only after two
separate checks. Run the demo in a new directory each time. With no path, Sophon prints a temporary directory.
The doctor checks local tools, credentials and prices without contacting providers. A listed key can still be expired.

| Task | Start here |
| --- | --- |
| Improve a file against a fixed score | [Optimizer](optimize.md) |
| Compare many approaches with a limit on work | [Search policy and recovery](research-relay.md) |
| Check a scientific result or a stopped run | [Research forks](research-forks.md) |
| Compare eligible repairs without switching arms | [Retry trials](retry-trials.md) |
| Compare host time and recovery on fixed inputs | [Fan-out benchmark](research-performance.md) |
| Confirm a frozen selection against new data | [Private tests](research-confirmation.md) |
| Scout for new programs or submit a verified candidate | [Scout and release](research-release.md) |
| Register a new test and run the analysis | [Research](research-workflow.md) |
| Ship a multi-file change with independent checks | [Engineering swarm](swarm-workflow.md) |
| Plan, implement and review a change | [Development](development-workflow.md) |

## Use NanoCLIMB for search

You can take the same screen to NanoCLIMB. The private project must be valid and unused. Install the
[NanoCLIMB binary](https://github.com/paradigmxyz/nanoclimb) separately. The exchange needs no provider key.
A NanoCLIMB worker run can cost money. Set the limits in that runner before you start it.

```sh
./sophon optimize init private
./sophon optimize eval private
./sophon exchange export private public
# Inspect public, then use the nanoclimb init command Sophon printed.
nanoclimb eval --cd public
# After search with --no-apply, bring back just the file.
./sophon exchange import private public/.nanoclimb/best/artifact.txt
./sophon optimize report private
./sophon optimize export private verified.txt
```

The export writes the starter, the evaluator, a wrapper and optional screen data. The printed command includes
your goal. Inspect them for confidential material. Move the public directory to an isolated machine for untrusted
workers. A sibling directory on the same machine does not restrict what another process can read.

Pass all candidates to a single import. Sophon accepts up to 128 distinct regular UTF-8 files, 32 MiB for the
encoded batch, within the project's byte and credit limits. It charges a proposal and a screen per candidate,
with the usual cache rule. External spend stays in NanoCLIMB. Sophon scores the bytes with its own scripts.
It ignores external scores and runs no proposal worker. The receipt, candidate order and fingerprint stay in the
private directory. Use `optimize resume` after an interruption. Never copy a project or remove its run directory
to repeat a confirmation. Identical data across independent runs give no new evidence.

## Investigate a research run

Start from the host's RD10 Markdown record. Keep the record and all reference data in place.

```sh
./sophon forks init record.md inquiry
./sophon investigate inquiry
./sophon forks status inquiry --json
```

Each journal starts with five independent questions. Inspect the implementation, study design, reference,
alternative explanation and replication. Use `forks record` for a conclusion with supporting files. A blocked or
inconclusive result may lack a file. Save the journal head outside its directory. Use `--pin` to check it again.

For model help, supply a short, reviewed text file with no secrets or holdout data. A live call sends that file
and the selected ancestry to the named provider. No other files are mounted. Each agent has its own session.
An agent can suggest one question. It cannot write a verdict or change the journal.

```sh
./sophon investigate inquiry --kind design --live --model claude-opus-5-5 \
  --brief public-summary.txt --out suggestions --append
./sophon forks report inquiry
```

Without `--kind` the host starts all five roles. With `--from ID` it starts at a chosen decision and includes
its preceding notes, excluding sibling paths. Preview that selection offline before sending it. Only `--append`
adds new open questions. The host writes successful ones in fixed order, each with its receipt hash. Partial
failures return a nonzero exit. Inspect the receipt files and the journal before retrying. The default limit is six
model requests and two minutes per role. Use `--plan` for a supported plan login. Prices come from `MODEL_PRICES`.
Call counts and credits are separate from currency. Unpriced usage is unknown.

Use `forks handoff` to prepare a program for review. Run `research --program-file` only after review.
A follow-up needs its own frozen preregistration and an explicit reason. Use `forks link` to verify the resulting
record. An audit of an old sample cannot confirm a changed hypothesis.

For a fixed detector, use the [paired gate protocol](research-workflow.md#verified-calibration-gates)
and `research.calibration_policy` set to `frozen`. Enable this only with matching notebook commands.
Use `detector` when the builder actually owns a calibration input. Omit the setting for legacy notebooks.

## Build large changes

Start in a configured repository. For a swarm, describe the change, its acceptance tests and the behavior
it must preserve. Use independent scopes for pieces that must all work together. Use the optimizer for
alternatives that compete on one score.

```sh
./sophon swarm --repo /path/to/repo --ask-file change.md
./sophon watch --run RUN_ID --json
```

Swarm, research, review and development can use providers, create branches and open PRs.
Inspect repository settings, including automatic merge, before starting. Use `--help` for each command.
Read **Plan evidence** in the report to check that the assembled revision passed each owner's requirements.
See `swarm-metrics.json` for work counts, assembly failures and model spend. Shared submissions measure host
work. Use actual receipts for provider cost. Compute and provider charges can differ.

## Optional controls

Use an independent partition for a [private test](research-confirmation.md). On a trusted Node host, pin the digest
in the notebook, set `SOPHON_HOLDOUT_FILE` outside the notebook and start research with Docker. Check the signed-off
method and shortlist limit first. A failed private command spends the reservation. Keep the checkout and ledger.

```sh
./sophon scout --repo notebook
./sophon release --repo notebook --run runs/research-example --hypothesis hyp-001
./sophon swarm --repo app --ask-file change.md --review --hands --delivery stacked
```

The first two commands preview the proposed issues. See [approval steps](research-release.md).
The third uses model credits and opens drafts. Choose each flag independently. [Review](swarm-review.md)
adds independent passes. [Hands](swarm-workflow.md#83-nanocode-hands) give managers temporary offline Docker
commands. [Stacked delivery](swarm-delivery.md) checks each draft against its predecessors.
Use [provider limits](provider-limits.md) to share a request allowance. Read [Worker setup](swarm-worker.md)
before starting a remote swarm.

### Operate a Worker swarm

Use a Worker with swarm bindings and an allowed model. Set `FACTORY_URL` and `ADMIN_TOKEN`
as for the other remote commands. Use HTTPS or a loopback development server. Each action
names the same issue and run ID. An ID has 1 to 48 letters, digits, underscores or hyphens.
Omitting the action reads status. Only `start` creates work.

```sh
./sophon remote swarm start owner/repo#42 --id fix-1 --calls 128 --jobs 64
./sophon remote swarm status owner/repo#42 --id fix-1
./sophon remote swarm answer owner/repo#42 --id fix-1 --answers reply.json
./sophon remote swarm resume owner/repo#42 --id fix-1
./sophon remote swarm report owner/repo#42 --id fix-1
./sophon remote swarm artifact owner/repo#42 --id fix-1 --output changes.json
```

Start accepts `--model ID` and integer limits from 1 through 10,000. The example uses the
default call and job limits. A repeat with the same ID preserves the original settings.
To stop a run, use `./sophon remote swarm cancel owner/repo#42 --id fix-1`.

For a pending question batch, write a private JSON file such as
`{"batch":"swarm-1","answers":{"Q1":"Use the existing API"}}`. Copy the actual batch and
answer every listed question. The file limit is 32 KiB, with up to 4,096 characters per answer.
An answer wakes the run. Use resume for recoverable errors.

Responses are JSON. Artifact delivery verifies the base revision, file modes, SHA-256 hashes
and removals against the assembled revision. The optional output path must be new. Without it,
the CLI prints the verified JSON. Inspect the changes against the named base before applying
them, including entries with `remove: true`. The CLI never applies files or opens a PR.
