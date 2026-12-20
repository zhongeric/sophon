# Research fan-out performance

This local study compares `6721ee8` and `3bfabf2` across the change in PR #269.
It measures the host after a stage 6 plan and its target files are available.
It uses the same generated targets, eight lanes and the same retry rule for both revisions.

## Repeat the comparison

Use a full Sophon Git checkout with its dependencies installed. Run these commands from the repository root on Node 24.

```sh
node scripts/research-performance.ts --units 32,256,1024 --repeats 4 > mixed.json
node scripts/research-performance.ts --units 256 --shape unique --repeats 4 > unique.json
node --test test/research-performance.test.ts
```

Allow at least 1 GiB of temporary storage. Set `TMPDIR` to select the disk.
The script loads the host modules from pinned Git objects in separate Node processes.
It leaves the checkout in place. The two revisions use the same installed dependencies.
The experiment requires no model, credentials, container or network.

## Workload

- Each unit processes four synthetic light curves. Each target has a 2,048-byte flux series and a 2,048-byte validity mask.
- The mixed plan reuses four detector masks. The control gives each target its own mask.
- The scan service runs locally. It sums valid samples and records their count for each target.
  The first attempt of every 32nd unit, starting with unit zero, exits with code 2.
- The host uses `runUnits`, `unitInputs`, `nodeArtifacts` and `stageLedger(fileLedger)`.
  It verifies unit outputs and prepares the merge inputs with `unitsFiles`.

Each trial uses a new journal. A `PlannedStop` closes admission after half the units.
The pool waits for active jobs to finish. A second process opens the ledger and offers the whole plan again.
Only unfinished units can start. A third process opens the completed plan and must perform zero starts, polls, artifact reads or writes.

The script compares ordered results, attempts, output digests and the merge manifest across revisions and repeats.
It checks every expected meter step. Elapsed compute seconds vary across trials.
Within a trial, a reopen must preserve all compute rows, including their durations.

## Measurements

The script alternates which revision runs first in each pair. The JSON output contains every pair and the medians.
`wallMs` sums initial and resumed host time, including ledger open, execution, meter queries and merge input preparation.
`targetsPerSecond` divides target count by that time in seconds.
`processMs` also includes both Node startups, source loading, assertions and any final snapshot flushes.
The third open has its own time. Fixture generation is outside all three measurements.

`journalBytes` counts the append log on disk. `computeBytes` counts its compute entries, including line endings.
`snapshotBytes` measures the last JSON snapshot. These sizes exclude artifact storage and temporary rewrites.
`reads` counts input artifact lookups that reach the disk store.
The operating system can serve those reads from memory.

## Limits

The file ledger rewrites a small snapshot at each put. At one million characters it limits writes to about one per second.
This threshold can change the timing trend as a plan grows. Compare the same workload on the same disk.
The measurements exclude fetching, remote scans, scientific validation, model work and the final merge command.
They cannot predict the wall time or cost of a full study.

## Recorded comparison

These are medians of four pairs on Linux x64 with four available CPUs and Node 24.22.3.
Each cell gives the earlier value first. Log sizes use decimal MB. The reopen column covers the completed plan.

| Targets | Masks | Host seconds | Targets per second | Reopen ms | Log MB | Disk store reads |
| ---: | --- | ---: | ---: | ---: | ---: | ---: |
| 128 | Shared | 0.317 → 0.274 | 416 → 469 | 6.2 → 4.6 | 0.316 → 0.068 | 256 → 136 |
| 1,024 | Shared | 4.495 → 4.865 | 229 → 212 | 124 → 30 | 15.810 → 0.547 | 2,048 → 1,032 |
| 1,024 | Unique | 4.929 → 5.213 | 209 → 196 | 138 → 30 | 15.794 → 0.547 | 2,048 → 2,048 |
| 4,096 | Shared | 12.136 → 8.401 | 338 → 488 | 2,359 → 131 | 246.272 → 2.205 | 8,192 → 4,104 |

All 16 pairs produced identical unit results within each workload. The largest plan used 1,024 units and 32 retries.
Both hosts wrote 5,249 log lines. The median size of all compute entries fell from 244,554,446 bytes to 487,508 bytes.
The final snapshots were about 2.4 MB each. The new host read each of the four masks once per half of the plan.

The new host was faster in three of four pairs at 4,096 targets.
It was slower in three of four pairs for each 1,024-target case.
Smaller logs and fewer reads did not guarantee a faster run. The comparison changes both the input cache and the compute ledger.
It cannot attribute a time difference to either change alone.
