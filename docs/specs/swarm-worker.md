# Swarm runs on the Worker

This is the live Worker path of S2.8 in [the swarm design](swarm-workflow.md). Use it for a GitHub issue that
fits in a bounded checkout. The Worker runs NanoCode on the same unit engine, scopes, file protections, base
oracles and assembled checks as the Node host. Its output is an authenticated download. Review it before applying
the changes to the named base. This path never pushes a branch, opens a pull request or publishes a comment.

## Configure the host

Use the `SwarmUnits` and `SwarmJobs` SQLite migration, bindings and job container in `wrangler.jsonc`.
Set the following values on the Worker.

* Set `ADMIN_TOKEN` and configure GitHub read access with the App or `GITHUB_TOKEN`. Restrict the installation
  to repositories that the token holder can use. An administrator can read the private output of any run.
* Set `SWARM_IMAGE` to a fixed identifier of the actual build image, such as its digest. Change it on a rebuild.
  With no identifier, the Worker refuses new swarm runs. An old run cannot continue on a different image.
  `MACHINE_URL` is for an isolated local test service only. Leave it unset on a deployment.
* Set API keys for the desired models. The host permits only models with keys from `ALLOWED_MODELS` or the
  default list. Keep these credentials and choices available while a run is active. Set `MODEL_PRICES` for
  estimates from token usage. Missing usage or prices can leave the cost unknown.
* Optionally set `SOPHON_PROVIDER_RPM`, for example `{"claude":30,"codex":40}`. One object for each configured
  provider holds a rolling 60-second window of model request starts for all swarm, development, review and
  research agent turns on this Worker. A waiter checks again before each send. Other deployments, direct
  provider use, preflight probes and Node processes have separate accounting.

The container runs setup and the command with internet access disabled. Preinstall the needed dependencies
and use an offline setup. Put no key in the repository, image or commands. Only the Worker signs requests.
The run object stores its private GitHub archive, inputs and overlay bytes in chunks in SQLite. No bucket is
required. The administrator controls the retention of this data in Cloudflare.

## Start and follow a run

Send `Authorization: Bearer <ADMIN_TOKEN>` on every request. Never put a token in the URL. The base path is
`/swarm/{owner}/{repo}/{issue}/{id}`. Use a new ID for a new attempt. It accepts 1 to 48 letters, digits,
underscores or hyphens. For example, with a configured Worker and credentials in environment variables,

```sh
run="$FACTORY_URL/swarm/acme/app/5/subtraction-1"
curl --fail-with-body -H "Authorization: Bearer $ADMIN_TOKEN" \
  --json '{"model":"claude-opus-5-5","calls":128,"jobs":64}' "$run"
curl --fail-with-body -H "Authorization: Bearer $ADMIN_TOKEN" "$run"
curl --fail-with-body -H "Authorization: Bearer $ADMIN_TOKEN" "$run/report"
curl --fail-with-body -H "Authorization: Bearer $ADMIN_TOKEN" "$run/artifact" -o checked-changes.json
```

| Request relative to the base path | Effect |
| --- | --- |
| POST | Queue the issue. An empty object uses the default root model, 128 calls and 64 jobs. |
| GET | Read the state, pinned commit, work limits, counts, errors and open question batch. |
| POST `/answer` | Send a batch and an explicit answer to every question, for example `{"batch":"swarm-1","answers":{"Q1":"Keep add"}}`. |
| POST `/resume` | Wake a run after fixing an error. Send an empty body. |
| POST `/cancel` | Block further work admissions and downloads. An in-flight provider call can finish. |
| GET `/report` | Read the root report, active unit tree, estimated spend per unit when known and assembled verdicts. |
| GET `/artifact` | Download the verified changes after the root reports done. |

The issue title and body specify the task. The host pins the default branch and reads its checks and protections
at that SHA. It accepts no user-supplied shell command, model endpoint, base or evidence on these routes.
A repeated POST with the same ID and settings returns the existing run. A different configuration returns 409.
Check `pending` when paused. An answer must use the current batch ID and every listed question ID. Give answer
text directly. The Worker never accepts a missing or stale answer as a recommendation.

`calls` and `jobs` accept integers from 1 to 10000. The run object charges before a provider dispatch attempt or
a physical checkout attempt. A failed or interrupted attempt can consume its reservation. Exceeding a limit stops
the run. A retry of a cached job spends no new checkout unless it needs a fresh attempt. There is no global USD
cap on this host. The API rejects a `budget` parameter.

## Recovery and release

The run and every unit have separate durable ledgers. Each unit reopens its SDK journal after an eviction.
Messages use the engine's durable outbox and deduplicated delivery. A watchdog covers interrupted alarms.
After repeated wake failures the run lists affected objects in `errors`. Check the pinned input, image, model
policy, credentials and machine availability, then use `/resume`. A terminal or cancelled run cannot resume.

One job object owns a command key within a run. The key includes the base SHA, ordered overlay effect, command,
setup, image, timeout, environment names and declared outputs. Its private job runs independently of the caller.
The alarm polls it after a restart. A lost job can get a new checkout, up to three starts. An explicitly requested
retry can replace a failing result once. Transform output is restricted to the declared regular files.

A status of `done` means the root reported completion. Download repeats the release checks. Every active unit
must have a done report, valid child entries and passing evidence on the assembled revision. The host checks
the union digest and each content hash. JSON includes `base`, `revision` and `files`. A file contains a relative
`path`, `mode`, `sha256` and `base64` bytes, or `remove: true` for a deletion. A failed or incomplete run cannot
export. Treat filenames and bytes as untrusted when applying them.

This host bounds the archive at 8 MiB compressed, 16 MiB expanded and 20000 files. It rejects symlinks. The
limit for a blob or the total download payload before encoding is 8 MiB. The coordinator admits up to 256
units. Worker CPU, alarm, memory, subrequest and SQLite row limits still apply. The local integration test uses
the production Worker with mock GitHub, model and machine endpoints. It does not measure deployed capacity.

## Research sweep boundary

RG11 remains closed. The installed Container types now declare outbound interception. A sweep still needs a
fetch-only binding that authenticates the slot and maps each request to the right research run. The run must
apply the holdout lock, per-hop redirect and credential policy, rate limit and provenance capture. The serving
path also needs to prove that a scan unit cannot reach the internet or a fetch slot directly. Until verified
on an isolated deployment, the existing Worker scan pool rejects sweep egress.
