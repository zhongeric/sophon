# Detector search with separate confirmation

This is a local experiment for astronomy research. It runs beside the research workflow. It cannot publish a result or change a preregistration.

## Run the experiment

From the repository root, use Node 24.

```sh
node scripts/relay-benchmark.ts compare 17
```

The command writes JSON for three policies. The serial policy uses one slot. Fixed uses up to four. Adaptive starts with four, halves the width on a gain of at least the margin, and returns to four on a stall. The final planned wave has one slot in adaptive mode. The budget can end the run sooner.

The benchmark generates synthetic stars with transit depth and repetition features. A detector is a JSON pair of threshold and weight in [0,2]. It predicts a transit if depth plus weight times repeats reaches the threshold. The score is the gain in balanced accuracy over the same starting detector. All arms use the same ordered proposals, data, screen and 64 credits. They can apply changes to different parents. Credits measure work, not dollars. This fixture has no model calls.

## Host contract

Use `search(plan, host, transferBases)` in `src/core/research-relay.ts`. Keep the search partition and the confirmation partition separate. The host supplies these operations.

- `propose` gets a parent artifact, a numeric target, a slot and a wave. It must give a complete candidate. A real worker needs a fresh session and a clean workspace. Never mount holdouts or prior scripts there.
- `screen` returns a finite number. Higher is better. Share only the best artifact with the next wave. Order equal scores by proposal order. No worker sees the evidence of the confirmation step.
- `replay` is optional. Resolve technique names only in a trusted host registry. Try the technique on at least two distinct other bases. Require the margin on each before reuse. Screen a replay on the current leader before promotion.
- `confirm` gets each finalist twice, each time with a separate batch ID. Use new independent data for each request. Give at least two numeric observations per batch. A candidate must pass both one-sided Student t bounds against the reference plus margin. Choose the first passing finalist in screen order. A null verified value means no confirmed improvement in this search. A scientific null needs the full research workflow.

Set each price to a positive integer upper bound. Reserve all confirmation calls first and reserve every job in a wave before it starts. Charge the reservation even on a failed job. Use the host to enforce resource limits within each operation. A cost in this experiment includes no unmetered provider charges. The result gives the attempts, parents, costs, transfer checks, confirmation samples and errors. Save it as a record.

Set the maximum count of finalists before looking at confirmation data. Use this fixed count for the Bonferroni correction on every finalist. The two checks use the same level. Do not reuse the same batch for another comparison or infer independence from different IDs alone. The synthetic data test the handoff, not the statistical validity of a real observation.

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
