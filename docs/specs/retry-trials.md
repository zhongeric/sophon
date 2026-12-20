# Compare four calibration retries

Use a trial for prospective detector development. A fixed scientific test must retain its negative or inconclusive
result. A new method, exposure rule, reference or sample needs its own preregistration. A Git commit alone
cannot recreate a historical model session.

## Before starting

1. Define the eligible cases, primary measure, sample size, stopping rule and handling of missing data.
   Fix the same model, tools, data access, prices, compute limits and setup across arms.
2. Run `./sophon trials seed detector-pilot` once. Archive its output before any assignments. Merge that object
   into the notebook's `research` settings along with these fields. Change the keep list to your detector files.

```json
{
  "calibration_policy": "detector",
  "calibration_keep": ["analyze.py"]
}
```

3. Remove the fixed `calibration_retry` setting for this experiment. The notebook must implement the
   [paired gate protocol](research-workflow.md#verified-calibration-gates). Check that calibration reads the
   detector and that the keep list contains all required new dependencies.
4. Start research as usual. Keep the configuration, ledger and receipt for every run, including blocks.

## Assignment

The first calibration must have a verified recall miss, a passing injection test and a writable detector input.
The host pins one assignment before a repair starts. It hashes the question ID and frozen preregistration hash,
then the experiment ID, seed and case digest. Two bits choose one of four modes. The same frozen question stays
in the same arm across restarts. Small experiments can have uneven counts or empty arms.

| Arm | Builder sees | Files |
| --- | --- | --- |
| resume | Original session, diagnostic details | All |
| fresh | New session, diagnostic details | All |
| metrics | New session, numeric feedback | All |
| clean | New session, numeric feedback | Original notebook plus declared new detector files |

Clean verifies the reduced detector against the failed calibration before giving it to the builder. A failed
handoff counts as an assigned block. All four arms keep the same single-repair limit. Other workflow failures
use their normal handling. A trial receipt with zero assignments is valid.

## Compare the receipts

```sh
./sophon trials report runs/research-*/trial.json
./sophon trials report runs/research-*/trial.json --json > comparison.json
```

Pass receipts from one experiment, seed and builder model. Include unfinished cases. The host checks
assignments, cost sums and evidence fields. Duplicate runs and repeated frozen questions fail. The report lists
SHA-256 digests of the source receipts. Preserve them with the ledgers outside the agents' workspaces. A digest
cannot show that receipts were collected without selection or that different preregistrations are independent.

- Success counts passing retries over all assignments. Blocks and unfinished attempts stay in the denominator.
- Coverage counts clean-checkout checks over passes. Reproduction counts matches over checks. The fraction
  reproduced per assignment includes earlier failures. Missing evidence cannot count as successful replication.
- Cost includes recorded builder usage and metered instance charges from assignment through the second
  calibration or block. It includes the clean handoff check. It excludes the original build, later review,
  reproduction, unmetered local resources, storage and charges absent from usage events.
- An empty denominator gives `null`. Missing pricing or pending work prevents a complete total. Cost per
  reproduced repair also requires a check for every pass and at least one reproduced repair.

Use the report for descriptive comparisons. Check balance, confidence intervals and shared inputs before
making a claim about a better policy. Never pick a seed after inspecting outcomes.
