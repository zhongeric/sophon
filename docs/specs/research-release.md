# Research scouting and submission

R4 prepares weekly research leads. R3 checks a finished local candidate for submission.
Each command has a preview. **Only an explicit publish or submit command with a verified
`/go` can create one GitHub issue.** Neither command applies a label, starts research, runs
a model, changes a notebook file or edits a run.

## Set up the notebook

Use one designated host with Node, Git, the GitHub CLI and persistent storage. Use a trusted
notebook clone with `origin` on github.com. Keep local `main` in sync with GitHub. The host
reads the policy and `.agent-factory.json` at the local `main` commit, even on a work branch.

Add `research/outreach.json` to the notebook's protected research files. For example

```json
{
  "repository": "owner/notebook",
  "approval_issue": 7,
  "approvers": ["owner"],
  "interests": ["nearby stars", "survey calibration"],
  "submission": "recipient/candidate-intake"
}
```

Use the exact GitHub owner and repository names. Choose an existing notebook issue for
approvals. Each approver needs write access to the notebook. Omit `submission` to disable
external candidate submissions. The target must accept issues and the host needs permission
to open them. This adapter supports GitHub issue intake. It has no generic webhook or mail
transport. For a recipient that uses another intake system, keep the dossier for manual review.

## Prepare the weekly digest

Set `research.feeds` in the existing notebook config to a list of public HTTPS feed URLs.
Run from the Sophon checkout. Replace the example paths throughout.

```sh
./sophon scout --repo /srv/notebook
./sophon scout --repo /srv/notebook --json
```

The first call of a UTC week reads the feeds and the open issues with the `agent-research`
label. Each interest matches when all its words occur in a title or summary. A program matches
on two distinct significant title words, or the only one in a short title. This is a keyword
screen. Inspect the source before treating a match as evidence.

The digest lists up to ten new matches, ranked by the number of matching interests and
programs. The JSON report includes all matches and source provenance. Of the leading items,
up to three that match an interest without an open program get separate proposal previews.
The host deduplicates matched URLs across weeks, ignoring fragments. A previously matched
URL stays seen when its text changes. A proposal becomes a program only through the existing
authorized research label process.

A week starts on Monday UTC. Each successful snapshot stores the source bytes, SHA-256,
URL, capture time, open program titles and matches. Another call that week reuses it.
A failed fetch leaves the week open. The reader supports simple Atom, RSS 2.0 and JSON
Feed documents with HTTPS item links. It skips entries without a title or usable link.
Each of 1 to 32 feeds may contain up to 1,000 entries and 2 MB of UTF-8 text. Use direct
public IPv4 HTTPS endpoints on port 443. No redirect, login, link follow or XML entity
resolution is available. Do not put secrets in feed URLs.

### Schedule a preview

A system cron entry can run each Monday at 08:00 on a host set to UTC. This example assumes
the checkout is already current, the host has GitHub read access and the log directory is
private. No schedule is installed by Sophon.

```cron
0 8 * * 1 cd /srv/sophon && ./sophon scout --repo /srv/notebook --json >> /srv/private/scout.jsonl
```

For GitHub Actions, use a trusted, persistent runner with the same home directory, a schedule
of `0 8 * * 1`, read-only `contents` and `issues` permissions, and the same preview command.
Keep the report in a private file. Check both checkouts before the job. Use a single concurrency
group per notebook. Keep publishing credentials and commands out of that job.

## Prepare a candidate submission

```sh
./sophon release --repo /srv/notebook --run /srv/sophon/runs/research-20261220-100000 --hypothesis hyp-001
```

Use the original run directory and notebook clone. Add `--json` to inspect the full request.
The preview works offline. It checks the ready ledger against its complete log, review,
frozen prereg bytes, final calibration, analysis, clean reproduction, dossier evidence
and the private confirmation receipt. It checks the archived selection and its table,
the recovered indexes, the program's trial count and the post-review verification. The host
uses archived evidence and the original holdout digest. It never opens the private partition.

Only a reviewed candidate with a verified `recovered` outcome can proceed. An unconfirmed run,
calibrated null, missing artifact, failed reproduction or insufficient holdout stops submission.
Keep those scientific results as recorded. A change of question or threshold needs its own
preregistration. The prereg and dossier must be present unchanged on local main. Submission also
checks that the same PR head merged into GitHub main.

The proposed issue links to the reviewed files and lists the candidate indexes, trial count,
holdout attempt and evidence hashes. No raw private observations or model logs are attached.
Review what the recipient can see, including the linked repository, before authorizing disclosure.

## Authorize one exact issue

1. Inspect the shown destination, title, body and supporting evidence. Use the full SHA-256
   for this **one** digest, proposal or candidate. Changing the payload, evidence, destination
   or policy changes the scope.
2. An approved person comments on the configured notebook issue. The complete comment must
   be `/go ` followed by the 64 lowercase hex digits from the preview. Copy the numeric ID
   after `#issuecomment-` in the comment link. A CLI argument containing the text of a comment,
   a run answer or a standing campaign permission cannot authorize submission.
3. To send the approved issue, use the matching command. Replace `$SCOPE` and `$COMMENT_ID`
   with the approved values.

```sh
./sophon scout --repo /srv/notebook --publish "$SCOPE" --comment "$COMMENT_ID"
./sophon release --repo /srv/notebook --run /srv/sophon/runs/research-20261220-100000 --hypothesis hyp-001 --submit "$SCOPE" --comment "$COMMENT_ID"
```

The host reads the unedited human comment from GitHub and checks current write access. The
comment must follow the preview. A request expires after seven days. A scout issue also
requires the current week's snapshot. A distinct proposal needs its own approval.

The host saves requests, source snapshots, claims and receipts under
`~/.sophon/outreach/<owner>/<repository>/outreach.sqlite`. Keep this private, back it up
and use one designated host. The journal commits a unique claim before the POST. A repeat
after success returns the stored receipt. A lost reply or crash after the claim leaves
delivery uncertain and blocks another send. Check the target and original journal. Do not
remove the claim or use another host to retry. The journal controls one host and cannot
deduplicate independent copies.

## Offline checks

```sh
node --test test/scout.test.ts test/research-release.test.ts
```

The tests use synthetic feeds, four weekly snapshots, simulated GitHub responses and
hash-linked confirmation artifacts. They create no real digest, proposal or submission.
