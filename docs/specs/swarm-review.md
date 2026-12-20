# Review an engineering swarm

Add `--review` to a new Node swarm run. The run records this choice. A resume keeps it. With reviews off, strict
paths stay in the development workflow. Protected paths stay protected in either mode.

| Action | What the host reviews |
| --- | --- |
| `start` | The files the plan freezes and the files that its oracles name, before the baseline jobs. |
| `interfaces` | The draft before a new version can reach a child. |
| `run_program` | The script, command, mode and shard list before the workers run it. |
| `report` with `done` | Strict paths in a build or program output, plus a sample of ordinary builds on each manager's union. |

Strict reviews use four read-only NanoCode sessions for bugs, rules, minimize and anti-slop. After a finding, a
revised candidate also gets the three late passes for bugs, rules and minimize. They use the first allowed model
from another provider with credentials and a price, or the root model when none qualifies. The host runs one
session at a time in the owner's slot. The reviewers share the run budget. The owner makes the edits.

For each manager, the host ranks its ordinary builds by a digest of the run ID, base, manager ID and sorted scope.
It samples 2%, rounded up, with one independent bugs session for each selection. Each sample finding doubles
the manager's rate up to 100%, including in the current attempt. Replacing the same scope preserves its rank.
Strict builds get their own review. The mechanical checks and assembled oracle runs still apply to all builds.

On refusal, retry the same tool with `resolutions`. Each answer has the finding `id`, `status` and a `reason`.
For `fixed`, the host checks that the cited source changed and checks the new `location` and `evidence` quote.
A removed source needs no new quote. Only a finding below high severity without a decision can use `skipped`.
A decision needs an answer to a matching user question. The existing question policy applies.

The host checks the active units' review records, outputs, answers and revisions again before delivery. Read
`swarm-reviews.json` for sessions, findings, evidence and decisions. In `swarm-metrics.json`, `review` includes
the session, strict pass, model swap, eligible build, sampled build and finding counts, the maximum rate and the
fixed, skipped and open counts. The totals include work that stopped. `findingsPer100Builds` uses all build units.
`findingsPer100` uses eligible ordinary builds. A zero denominator gives null. One build can produce findings on
several revisions.

Limits for the report

- This implementation checks evidence and uses independent reviews. It cannot prove that a proposed fix is correct.
- All four initial tracks use the root model. A late pass sees the full revised candidate and prior findings.
- The CLI is wired separately in src/node/swarm.ts. No Worker deployment was tested. Scheduler-only time belongs
  in the host benchmark. Wall time of a run includes agents, jobs and waits.
- Local tests use scripted turns and offline model dispatch. They demonstrate the host gates, billing aggregation,
  deterministic selection, escalation, retry and refusal after lost evidence. They do not estimate live model quality.
