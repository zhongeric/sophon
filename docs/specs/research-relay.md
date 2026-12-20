# Search with separate confirmation

Use the relay for a task with a numeric score. It proposes artifacts, tests them, then checks the finalists on fresh data. It cannot publish a result or change a preregistration.

## Run the astronomy example

From the repository root, use Node 24.

```sh
node scripts/relay-benchmark.ts compare 17
```

The command writes JSON for three policies. All use the same ordered proposals, data, screen and 64 credits. Each policy can apply the proposals to different parents. This fixture has no model calls.

The benchmark generates synthetic stars with transit depth and repetition features. A detector is a JSON pair of threshold and weight in [0,2]. It predicts a transit if depth plus weight times repeats reaches the threshold. The score is the gain in balanced accuracy over the same starting detector.

## Choose a search policy

Call `search(plan, host, transferBases, journal)` in `src/core/research-relay.ts`. The last two arguments are optional.

```ts
const result = await search({
  base: 'initial', reference: 0, margin: 0.01,
  policy: 'fixed', width: 4, waves: 12, sharing: 'periodic', shareEvery: 3,
  patience: 4, restarts: 1, narrow: true,
  confirmations: 2, budget: 100,
  costs: { proposal: 2, screen: 1, confirmation: 3, replay: 1 },
}, host)
```

| Plan field | Effect |
| --- | --- |
| `policy` | `serial` uses one slot. `fixed` uses up to `width` slots. `adaptive` starts at `width` and halves it after a gain of at least `margin`. A stall restores full width. |
| `sharing` | `shared` (default) gives each slot the current leader. `isolated` keeps a separate parent for each slot and disables transfer. `periodic` copies the leader to all slots after each `shareEvery` waves. Only these waves can transfer techniques. |
| `narrow` | Set `true` to reserve a final single proposal under the credit limit. By default, only adaptive search with multiple waves narrows the last planned wave. Set `false` to disable this step. |
| `patience` | Stop after this many waves without a gain of at least `margin`. A wave with no valid scores does not count. Omit this field to disable the limit. |
| `restarts` | Set the maximum number of times to reset all parents to `base` at a plateau. Search keeps all prior candidates, evidence and charges. The default is zero. |
| `cache` | Set `true` only for a deterministic screen. Equal artifact strings share a measurement, even across concurrent requests. The cache stores only finite scores. Confirmation never uses it. |

The scheduler uses one budget, one width and one plateau counter across all slots. Use fixed width without `patience` for a comparison of independent lineages. Give each slot its own random stream. Resolve ties in slot order.

## Host contract

Keep the search partition and the confirmation partition separate. The host supplies these operations.

- `propose` gets a parent artifact, numeric target, slot and wave. Return a complete candidate or its immutable ID. Give each worker a fresh session and a clean workspace. Exclude private data and remove secrets from proposal errors.
- `screen` returns a finite number. Higher is better. For a minimization task, use the baseline minus the candidate score.
- `replay` is optional. Resolve technique names only in a trusted host registry. Require the margin on at least two distinct other bases before reuse. Screen a replay on the current leader before promotion.
- `confirm` gets each finalist twice, each time with a separate batch ID. Use new independent data for each request. Give at least two numeric observations per batch. Never send confirmation data back to workers.

Fix the maximum count of finalists before search. The relay ranks distinct candidates by the first screen score that meets the margin. It freezes this list before confirmation. The same Bonferroni correction uses the planned maximum for every finalist. Each candidate must pass both one-sided Student t bounds against the reference plus margin. The first candidate in screen order to pass both checks becomes `verified`. A null value means no confirmed improvement in this search. A scientific null needs the full research workflow.

Different batch IDs alone do not guarantee independence. For a real study, use fresh partitions across runs too. Check the statistical assumptions for your observations.

## Budget and recovery

Set each price to a positive integer upper bound in credits. Enforce resource limits within each operation on the host. The relay sets aside two checks per planned finalist before search. It reserves a whole wave, transfer check or replay before dispatch. A failed job keeps its charge. A cache hit releases the screen price. Unused confirmation reserves do not enter `spent`.

Inspect `trials`, `widths` and `transfers` to trace the parents and scores. The `stop` field gives the reason search ended. The `stats` field reports screens, cache hits, credits saved, interruptions, restarts and exchanges. The counters cover durable results. Store the full result privately because it contains confirmation samples.

For recovery, supply a `RelayJournal` with one writer. Keep it outside every worker workspace.

1. Bind `identity` to the experiment, data versions, evaluator and host configuration. Use immutable artifacts.
2. Make `load` return the latest checkpoint. Return `undefined` only for a new run.
3. Make `save` replace the full checkpoint atomically and durably before it returns. Keep previous versions inaccessible to workers.
4. Resume with the same arguments. Use `verifyRelayCheckpoint(checkpoint, plan, transferBases, identity)` before a separate read or export. The digest detects accidental changes. The host must prevent forgery and rollback.

A failed save stops the run. On resume, the relay charges an interrupted operation once and marks it failed. This rule covers all slots of an interrupted wave. The relay never repeats an exposed confirmation batch. A completed run returns its stored result without new calls.

## NanoCLIMB exchange

Export only search fields, the starting detector and the evaluator to a new directory. Run these commands with the NanoCLIMB binary on PATH.

```sh
node scripts/relay-benchmark.ts export 17 ./detector-search
nanoclimb init --cd ./detector-search --keep detector.json --eval 'node eval.mjs' --max 'Maximize balanced accuracy gain with [threshold, weight] in [0,2]'
nanoclimb eval --cd ./detector-search
```

A real worker run uses provider credentials and can cost money. Set a budget. Use `--no-apply` to keep the original files. After a run, import only the selected detector. The host parses and screens the data again before confirmation.

```sh
node scripts/relay-benchmark.ts confirm 17 ./detector-search/.nanoclimb/best/detector.json
```

Use each confirmation set once. For an experiment with several finalists, declare all of them in one family. Do not repeatedly call the single-detector command until a detector passes. The script is an offline benchmark. For a real study, keep the host and its data outside the worker environment.
