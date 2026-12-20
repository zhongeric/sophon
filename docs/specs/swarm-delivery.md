# Stacked draft PRs

The default swarm command opens one draft for the checked union.
Use `--delivery stacked` on Node to review a large change in smaller drafts (SD11).

```sh
npm run swarm -- --repo ../app --ask-file ask.md --delivery stacked
```

Each draft targets the branch of its predecessor. The first targets the base branch.
The host never marks drafts ready or merges them. Review each diff and check CI on GitHub.
Merge in stack order. Before merging a later draft, verify the base, head and checks again.
A squash merge or deletion of a branch can require a new comparison.

## How the host splits the change

1. Check that the recorded union matches the assembled revision. Reconcile the active owners,
   their done reports, their scopes and their changes with the records in each manager.
2. Put the root interfaces first, then each active subtree in order of start. A child can use
   completed work of earlier siblings. Empty groups go with a group that has changes.
3. Check the root oracle and every included owner on each proposed revision.
   Submit identical commands once per revision.
4. If an oracle fails on a partial revision, keep that group with the next group and check again (SG9).
   A missing or invalid result stops delivery. A failed final revision prevents every push.
5. Refuse a subtree or combined draft with more than 3,000 paths, including deletions (SG7).
   Scope checks catch explicit lists at the start. The host counts actual changes again after work in directories.
6. Create the drafts only after all proposed revisions pass. Each draft lists its checked revision,
   the manifest digest and the summary for the full run.

## Base changes and recovery

The original run base stays frozen (SG10). With `--review`, the manifest includes the digest of the active
owners' review receipts and the reviewed revision. A newer upstream commit needs a new reviewed run.
Without reviews, for a newer upstream commit the host refuses a history
rewrite or a change to the config, an oracle file or a path of the delivery. It uses a separate job
pool on the new base to check the drafts. The first branch keeps the original parent and merges
the new base (D16). The merge tree must equal the checked tree.

Read `swarm-delivery.json` in the run directory. The manifest gives the frozen and checked bases,
the assembled revision, owners and oracles, ordered files and branches, and reasons to combine groups.
Each draft has a digest of its check list. The SHA-256 of the compact manifest excludes the list of
published drafts. That list grows after each receipt. `report.md` gives all draft links in order.

After an interruption use `npm run swarm -- --run <id>`. The ledger keeps the manifest digest,
prepared commits and draft receipts. The host requires the same plan and checks the previous heads.
It can recover a pushed branch or a draft whose response was lost. It never uses a force push.
If a base moves again, a branch changes or the plan differs, inspect the drafts before starting a
new run. A conflict requires a new reviewed change. Previously published drafts stay in place.
