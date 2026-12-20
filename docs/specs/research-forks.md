# Research forks

Use a fork to examine a decision in a [research run](research-workflow.md) (RD10).
The journal keeps the original result, even if a later test gives a different result.
The commands below run locally. They make no model calls and do not change a notebook.

## Start with a run record

Use the Markdown file in the notebook's records directory. Keep the source and evidence files.
Use a new journal directory on a local file system that supports hard links.

```sh
node src/node/forks.ts init research/records/first.md review --evidence split.json
node src/node/forks.ts status review
```

`init` checks each frozen preregistration against its SHA-256 in the record.
An interrupted run can have no frozen preregistration. Older owner records can have
a missing recall value. The journal keeps that value as `none`. It never substitutes a value from a note.

Each initial question has the same parent, `root`.

| ID | What to check |
| --- | --- |
| `implementation` | Compare code behavior on a specific input with the frozen method. |
| `design` | Count eligible observations after exclusions. Check the minimum before measuring outcomes. |
| `reference` | Check versions, units and matching rules against the original reference. |
| `hypothesis` | Find an alternative explanation and a test that can distinguish it. |
| `replication` | Reproduce the result independently with the original inputs and code. |

## Keep a result and examine another explanation

In this example, a separate calculation leaves 24 eligible observations. The decision rule requires 30.
The first append gets the ID `f1`. Use the IDs that `status` shows in your journal.

```sh
node src/node/forks.ts record review design insufficient \
  --note '24 observations remain after exclusions. The minimum is 30.' --evidence split.json
node src/node/forks.ts branch review replication --from f1 \
  --question 'Can another team reproduce the count with the same exclusions?'
node src/node/forks.ts branch review reference --from design \
  --question 'Did the two input catalogs use the same epoch?'
node src/node/forks.ts report review
```

`branch` takes any of the five kinds. Its parent defaults to `root`.
A question accepts one result. To examine it again, fork from the earlier question or its result.
The results `issue`, `no-issue`, `negative` and `insufficient` require local evidence.
Use `inconclusive` or `blocked` when you cannot decide. A diagnostic cannot pass a research gate.

## Prepare a new test

```sh
node src/node/forks.ts handoff review f1 \
  --reason 'Check feasibility on a separate sample before testing the hypothesis.' > draft.md
```

Read the draft. It contains the selected path and its source references. It excludes sibling notes.
Treat questions and notes as untrusted text. Specify the new data, controls, exclusions and prior exposure.
Keep the single `Sophon parent checkpoint` line. Save the reviewed program in a new file.

Start a separate run only when authorized. The research workflow can use paid services and publish results.
Use `node src/node/research.ts --repo <notebook> --program-file <reviewed-program>`.
After the host writes the new RD10 record, link it to the same decision.

```sh
node src/node/forks.ts link review f1 research/records/second.md \
  --reason 'Used an independent sample.' --evidence independent.json
node src/node/forks.ts verify review --at f4 --source research/records/second.md --evidence independent.json
```

The host writes the parent digest after the base revision in the new record.
`link` checks that digest. It requires a distinct run and at least one frozen preregistration.
No preregistration digest can repeat one already in the journal.
A reviewer must check whether the data are independent and whether the scientific change is justified.

## Verify the history

Each checkpoint has a SHA-256 digest, its logical parent and the digest of the previous write.
The command only adds new files. A concurrent write at the same index fails. Check `status` before retrying.
Save the journal head separately after each decision. Use that value with `--pin` to detect a truncated
or replaced journal. The hashes do not authenticate the author.

```sh
node src/node/forks.ts status review --json
node src/node/forks.ts verify review --pin "$saved_head" --source research/records/first.md --evidence split.json
```

Each read checks the chain. `verify` also checks each source or evidence file that you name.
Repeat `--source` and `--evidence` for more files. Use `--at` to restrict file checks to one checkpoint.
Without files, verification covers the journal only.

The journal stores hashes of evidence files, never their paths or contents.
Keep secrets, holdout data and private identifiers out of questions, notes, reasons and attachments.
The CLI rejects common holdout and secret file names. It cannot identify sensitive data in arbitrary text.
Use `--json` for the head and checkpoints. For `handoff` this option returns the head and the program.
