# Optional private confirmation for Node research runs

Use this path when a trusted notebook can test an approved shortlist against an external partition. Existing programs keep the old behavior when `research.confirmation` is absent. A sweep alone does not turn on private testing.

## Prepare one partition

1. Freeze the scientific method, screening rules, prior references, detection thresholds and testing budget before observing results. Keep the external data away from the notebook, run store, agents, archives they can query and machine images. Store the bytes in a regular file outside the repository. Use an isolated host and Docker worker boxes. The host probes the clean checkout and scan pool before model work even without setup. Keep the original `research.holdout` file as public routing metadata containing prohibited targets and query ranges.
2. Set `SOPHON_HOLDOUT_FILE` to the file's absolute path on the Node host. Use `sha256sum "$SOPHON_HOLDOUT_FILE"` to compute its digest. Pin the actual 64 lowercase hexadecimal characters in the trusted base commit. Commit the trusted evaluator and separate reproduction entry point there too. Keep the existing `research.commands.reproduce` for the public calibration and analysis.
3. Merge the following fields into the base notebook's `research` settings. Retain its other commands, full sweep configuration, guides, checklist, credentials and verified calibration policy (`frozen` or `detector`). This fragment illustrates a frozen method.

```json
{
  "calibration_policy": "frozen",
  "commands": {
    "evaluate": "python3 research/evaluate.py {selection} {holdout}"
  },
  "confirmation": {
    "sha256": "<digest of the private file>",
    "batch_size": 20,
    "max_candidates": 5,
    "reproduce": "python3 research/recheck.py {selection} {holdout}"
  }
}
```

4. Run the existing research command. Node verifies the pin before spending on models and before each authorized private command. A missing or changed file, a byte-identical copy in the base tree, a previous reservation under another run ID, or an unsupported host stops before model work. Keep the same run ID, original checkout, frozen data, run ledger and artifact store when resuming. Cloudflare has no private host adapter.

## Larger sweep plans and candidate tables

In confirmation mode the plan must assign every target to a unit and every unit must have targets. Plan and merge commands with output larger than the 20,000-character machine tail can write their usual JSON objects to `.sophon-sweep-plan.json` or `.sophon-sweep-merge.json` in the current checkout. Emit only `{"sweep_sha256":"<64 lowercase hex>"}` on the last output line. The host checks the file against that digest and applies the normal schema. Ordinary inline results work as before.

To exercise the offline Node path in a Sophon checkout, set `SOPHON_R2_PROOF` to a new file and use the opt-in test.

```sh
SOPHON_R2_PROOF="$PWD/research-scale.json" node --test --test-name-pattern='scale proof' test/research-confirmation.test.ts
```

The fixture uses scripted model replies and a synthetic archive. It starts 2,000 local fetch jobs for distinct targets, checks them in 20 groups and totals 2,020 trials. The saved JSON includes the public selection, table, result and verification bytes, the dossier, report and confirmation receipt. Different temporary Git hashes, run metadata and timing mean separate invocations need not yield identical reports. This exercise measures the orchestration path only.

## What gets tested

After vetting, all frozen hypotheses use the same sweep revision. Confirmation requires successful sweep coverage. The host sums the number of targets plus `tls_passes` for done units across every hypothesis. This count measures work searched and includes repeated target visits. The notebook's statistical procedure remains responsible for any multiple-testing correction.

Each fresh screener sees only the preregistration and a batch of up to `batch_size` rows (1–100). It must label every row `keep`, `reject` or `not sure`, citing the table SHA-256 and an exact substring of that row's JSON. A second provider independently reviews only uncertain rows, without the earlier votes. Any remaining uncertainty stops the run. The host preserves all votes and their model identifiers. If more than `max_candidates` rows (1–1000 across the program) survive, it stops before reserving private data. It never silently truncates the selection. The trusted method must define the meaning of an empty shortlist.

The host freezes a single public selection artifact and passes two shell-quoted file paths, `{selection}` and `{holdout}`, to each trusted command in a disposable checkout of the base revision. It excludes builder changes. Selection is UTF-8 JSON with a trailing newline.

- The top level contains `version` (1), `run`, `base`, `head` (the sweep revision), `holdout` (SHA-256), `trials` and `items`.
- Each item contains `hypothesis`, `prereg` (SHA-256), `markdown` (the approved preregistration), `table` (the table digest), `trials` for that hypothesis, `labels` and `candidates`.
- A label contains `index`, `label`, `artifact` (the table digest), `quote`, `model` and `provider`. Primary labels precede independent votes. The last vote for an index decides. Candidates are objects with the original `row` and zero-based table `index`.

Each command must exit 0 and return exactly one compact JSON object, with no logs on either output stream. Keep it under the machine's 20,000-character limit. Return a result for every item in order. This example adapter assumes a domain-specific `decide` function already implements the frozen method. Supply an independent implementation in the reproducer.

```python
import hashlib, json, pathlib, sys
from frozen_method import decide

selection, data = [pathlib.Path(arg).read_bytes() for arg in sys.argv[1:]]
digest = lambda b: hashlib.sha256(b).hexdigest()
program = json.loads(selection)
assert digest(data) == program["holdout"]
results = []
for item in program["items"]:
    assert digest(item["markdown"].encode()) == item["prereg"]
    outcome, recovered = decide(item, data, program["trials"])
    results.append(dict(hypothesis=item["hypothesis"], prereg=item["prereg"],
                        outcome=outcome, recovered=recovered))
print(json.dumps(dict(selection=digest(selection), holdout=digest(data),
                      trials=program["trials"], results=results), separators=(",", ":")))
```

Only `recovered` accepts a nonempty list of unique selected row indexes. It requires a candidate dossier. The other decisions require an empty list. Use `excluded` for an adequately tested null. Use `inconsistent` or `insufficient` to record evidence that blocks a decision. Both block release. A command error or timeout, including exit 75, spends the reservation without generating a scientific outcome.

## Review and reuse

A writer must cite the exact public result row in a claim. The host inserts the total trials, the notebook's test ordinal, hashes and recovered indexes into the dossier. It checks the committed dossier bytes, reproduces the public measurements, then opens a draft for review. A change to the analysis after the sweep invalidates the result. After a passing review, the private reproducer receives the same inputs in a fresh checkout, without the first answer. Its canonical output digest must agree. Drift leaves the draft unverified.

The run ledger preserves `confirmation.<hypothesis>`. Its `selection`, `table`, `artifact` and `verified` fields point to public content-addressed artifacts. Only successful post-review verification fills `verified` and `final` (the reviewed dossier commit). The first observation remains available if verification fails. No raw private result logs enter the research artifacts.

The registry at `sophon-holdouts.sqlite` in the repository's common Git directory permits one evaluation and one post-review verification per partition digest. Tests are numbered across partitions, including reserved attempts that fail. A crash with a reservation and no completed receipt blocks automatic reuse. Retain the registry with the notebook. This boundary covers one Git clone and its worktrees. Independent clones, deleted state, aliases of the underlying data or earlier observations elsewhere require the operator's scientific controls. A new hypothesis or repair needs a fresh preregistration and independent partition.

Keep setup, the trusted base commands, their dependencies and the host under the notebook owner's control. Provider web search is disabled for this workflow. Screeners have no network, repository or artifact mount. The private path is excluded from worker environments. General public command boxes retain their existing network permissions (RG1). The CLI refuses `--host-machine` for private tests. Use an isolated host for public analysis jobs. An abrupt host kill may require the operator to secure leftover temporary checkouts. This protocol checks evidence identity and consistency. Scientific adequacy, privacy of the original data source, separation from prior references and independent implementation of the method require domain review.

## Isolation of the private commands

The host removes the setup container and starts a fresh one before it creates the private inputs.
A change to tracked base files stops the attempt. Evaluation and reproduction each get a separate
checkout. The container has a read-only root and checkout, loopback only, a fixed PATH and HOME,
and no host credentials. Write temporary files under `/tmp`. The host checks input hashes again
after each command. Use `node --test test/private-machine.test.ts` to check Docker with synthetic inputs.

### Local scans with private confirmation

Run Sophon as a non-root Linux user with a trusted local Docker daemon. Prebuild the image with `docker build -t agent-factory-build containers/build`. Install the required tools and dependencies in the image ahead of time. Setup runs in the same Bash shell as the unit, offline. A missing image or a failed setup stops the scan. There is no automatic fallback to running a unit on the host.

Each local unit receives a fresh directory of staged inputs under `/work`, temporary space in `/tmp` and a read-only image. The container drops Linux capabilities, disables privilege escalation and has only loopback networking. It receives no host environment variables from the notebook, working checkout, Docker control socket or confirmation store. A fetch unit alone receives `AGENT_FACTORY_EGRESS`. Its loopback listener connects to a per-job Unix socket. The host authenticates each request and applies the existing sweep host policy, lock, rate limit and provenance capture. The bridge accepts GET and POST with up to 1 MiB of request body, subject to the stricter sweep limits.

Use a trusted image and an up-to-date Docker daemon with ordinary local bind mounts. The run and temporary directories must be visible to the daemon. Keep the temporary path short enough for a Linux Unix socket. The scan checks output files after container cleanup and rejects links, special files and files over 32 MiB. A host crash can leave staged directories on disk. Retain the usual host access controls and disk quotas. This isolation covers scan units, not arbitrary host commands or other users with Docker access.

Run `node --test test/private-scan.test.ts` for the policy and path checks. With the local image `node:22-bookworm-slim` installed, run `SOPHON_TEST_DOCKER=1 node --test test/private-scan.test.ts` to exercise the Docker path. All upstream responses in this test are in-memory fixtures.
