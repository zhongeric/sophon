# Spec: machines

Status: M1 and M2 are built on Node (section 8).

Where the jobs of a run take place, for all workflows. A config names a kind of machine for each group of jobs, and the
platform gives a pool of that kind. Thus the place of a job changes in the config, and the workflow does not change:
CPU jobs with a clear command go to the low-cost scan boxes, and large GPU searches go to rented machines.

Terms:

- **Job**: one command in a clean directory, with input files, a time limit and output files. `ScanBoxes` of
  `src/core/fanout.ts` starts, polls, kills and reads jobs, by slot.
- **Pool**: the machines that run the jobs of one kind, one job on one machine at a time.
- **Platform pool**: the pool of the host platform. On Cloudflare, the scan boxes (`standard-4`, 4 vCPU, no network).
  On Node, this machine.
- **Lease**: a machine that the host rents from a provider for some jobs, and then gives back.
- **Placement**: the pool of each group of jobs.

## 1. Principles

1. **One job interface.** Research units, sweep units and campaign tier jobs use `ScanBoxes`. A new provider is one
   new pool, and no workflow changes (MD1).
2. **The config places, the platform provides.** The notebook knows which jobs need a GPU. The host knows which
   providers it has. A placement that the host cannot give stops the run at the start (MD2).
3. **A lease ends by itself** (CD6). A host that stops never leaves a machine that bills.
4. **A lease is outside the host.** It gets only job inputs and the SSH key of the run, never a host secret.

## 2. The config

`machines` has one shape in the `research` and the `campaign` fields (`src/core/machines.ts`):

```json
{
  "research": {
    "machines": {
      "gpu": { "provider": "vast", "type": "RTX_4090", "gpus": 1, "count": 4, "image": "nvidia/cuda:12.9.1-runtime-ubuntu24.04", "cuda": 13, "disk_gb": 40, "max_usd_per_hour": 0.6, "expected_hours": 2 },
      "cpu": { "provider": "vast", "gpus": 0, "cpus": 32, "ram_gb": 32, "count": 8, "image": "ubuntu:24.04", "max_usd_per_hour": 0.15 }
    },
    "placement": { "sweep": "cpu" }
  }
}
```

- `provider`: `vast`.
- `type`: the GPU name of the offer. An underscore is a space, as in the vastai CLI.
- `gpus` (default 1) and `count` (default 1): the GPUs of one lease, and the most leases of the kind at one time.
- `gpus` 0 is a **CPU machine**: its jobs use no GPU. It has no `type` and no `cuda`, and needs `cpus`. vast.ai rents
  no compute without a GPU: each offer with 0 GPUs is a disk, and the API refuses to rent it as compute. Thus a CPU
  machine takes the compute offer with the lowest price for each core, of any GPU, and the jobs get
  `CUDA_VISIBLE_DEVICES` empty, so they cannot use the GPU. On 2026-12-09, the lowest prices were $0.002 to $0.004 for
  each core and hour (a GTX 1070 or an RTX 3070 with 28 to 36 cores), against $0.024 on an RTX 4090 box with 16 cores.
- `cpus` and `ram_gb`: the least cores (`cpu_cores_effective`) and memory of a lease.
- `image`: the Docker image of the lease. The SSH launch of vast.ai installs openssh with apt-get, and in practice
  works only on Ubuntu images, for example `nvidia/cuda:12.9.1-runtime-ubuntu24.04`. It fails on Debian images such
  as `python:3.11-slim`. `disk_gb` (default 40).
- `cuda`: the lowest CUDA version that the driver of an offer supports, for example 13 for `numba-cuda[cu13]`.
- `max_usd_per_hour`: the highest price of one lease. The pool takes the lowest-price offer under it.
- `setup`: a command that runs one time on each lease, before its first job, as root, with the network. It cannot read
  the notebook files: each job gets them as inputs.
- `expected_hours`: a lease that runs longer gets one notice in the log.

`research.placement` maps a group of jobs to a key of `research.machines`. A group without a key runs on the platform pool.

| Group | Jobs | Needs |
| --- | --- | --- |
| `unit` | The stage 6 units | `plan`, `fetch`, `unit` and `merge` in `research.commands` |
| `sweep` | The stage 7 units | `research.sweep` |

The plan, the merge and the domain commands stay on the run box. The sweep fetches stay on the platform pool, because
they use the host egress and its holdout lock (MD5). A campaign tier names its machine with `machine`, as now.

### 2.1 The machine of a plan

The last line of `plan` and of the sweep `plan` can have `machine`, a key of `research.machines`. Then the units of
that plan run on the leases of that machine, in place of the placement (MD11). Thus one notebook sends the units of a
prereg with a CPU method to CPU machines, and the units of a prereg with a GPU method to GPU machines. The notice of the
plan names the machine. A name that `research.machines` does not have fails the round before a fetch. Because any
plan can name any machine of the config, a machine whose provider the platform does not have stops the run at the
start.

## 3. Platforms

| Platform | Platform pool | Lease providers |
| --- | --- | --- |
| Cloudflare | The scan boxes | None (MG1) |
| Node | This machine | `vast`, with `VAST_API_KEY` |

`VAST_API_KEY` is a host secret: no research credential can name it, and no job gets it.

## 4. Leases

`src/node/leases.ts` and `src/node/vast.ts`.

- **Rent.** A start with no free lease, and fewer than `count` leases, rents one in the background, and the fan-out
  waits (a `full` start). The pool rents one lease for each slot that waits, so a slot that starts again at each poll
  does not rent more (the first version of the pool rented up to `count` for one slot). The pool searches the offers of `type` and `gpus` under `max_usd_per_hour`, verified,
  with a reliability of 0.98 or more, and takes the lowest price (for a CPU machine, the lowest price for each core).
  An offer that vast.ai refuses at the create (a 4xx answer, or `success: false`), because someone rented it after the
  search, goes to the next offer, 8 offers at most. A lost answer, a timeout or a 5xx of a create fails the lease,
  because vast.ai can have rented: the watchdog of that instance ends it. The rents of one fan-out never ask for the
  same offer. An instance that does not answer over SSH in 20
  minutes goes back, and the pool tries the next offer, 3 boots at most.
- **A failed rent.** The lease ends, and the pool rents again after 5 minutes. When no lease of the pool was ever
  ready and no other lease is left, each later start throws SetupFailed with the reason, so a machine that vast.ai cannot
  give stops the run with that cause, and no unit fails (RD12 of the research spec). A pool that had a ready lease waits instead: a failed rent after that is an outage
  of the host or of vast.ai, and it must not use the attempts of the units. A release lets the pool try again.
- **Reach.** The host makes an SSH key for the run (`runs/<id>/lease-ssh/`) and attaches it to the instance. It
  tries the direct port first, then the vast.ai proxy, as `deploy/cluster.sh` of ECDSA.fail. The first connection
  keeps the host key under the alias of the instance, and a later connection refuses another key. The ssh config of
  the user does not apply, so no agent or port of the host goes to the lease.
- **API.** A call goes again after a 429, 502, 503 or 504 answer or a lost connection, 3 times at most, as the vastai
  SDK does. A create goes again only after a 429, because vast.ai can rent before a lost answer.
- **Jobs.** A job uses the job protocol of the scan boxes over SSH: the inputs as a tar archive, a job in a process
  group of its own, polls, and the outputs in base64. It runs in `/work` as the user `job`, who owns its directory and
  gets only the job environment and the PATH of the image (MG4). Before each job and at each kill, the host stops each
  process of `job`, so nothing of an earlier job shares the GPUs (MD6).
- **End time (CD6).** The label is `af-lease <run> <machine> end=<epoch s>`. The onstart script starts a watchdog
  that reads the end time each minute, the larger of the label and `/root/af-end`. After the end time, it destroys
  the instance with the instance key of the container. From the create to the end of a lease, the host moves both end
  times to 30 minutes after now, each 10 minutes, each one apart, so one failure does not stop the other. The
  watchdog uses the clock of the machine, which can be minutes off (11 minutes on a host of the first live run). Thus
  the first end time is 30 minutes after the start on that clock, and the host adds the difference of the clocks,
  which it measures when the machine first answers.
- **Ready.** A lease is ready only when the watchdog has read the label (`/root/af-watchdog.ok`), so a lease
  without a working watchdog goes back. The image needs bash, setsid, setpriv and curl, or apt-get to install curl.
  The watchdog installs curl in the background, after the SSH launch of vast.ai has used apt-get.
- **Release.** A ready lease with no job for 5 minutes ends, so the tail of a fan-out does not pay for it. After the
  units of a fan-out, no job runs, so the host destroys each lease. A lease that the pool releases while it boots
  ends at its next step.
- **Clean up.** Before the first lease, the host destroys each lease of this run from an earlier process, whose jobs
  are lost, and each lease of any run past its end time.
- **Errors.** A failed poll counts as a running job, so a short SSH failure does not stop a long GPU job. After 3
  failed polls in a row while the vast.ai API answers, the machine is lost: the host ends the lease, and its job is
  missing, so the fan-out starts it again (section 7 of the research spec). When the API does not answer either, the
  host has lost its network, as in the second live run: the job runs on, and the host waits until the end time,
  after which the watchdog ends the lease. A failed start keeps its lease until the kill of the fan-out. A failed kill
  ends the lease.
- **Meter.** A unit on a lease meters as `vast:<gpus>x<type>`, at its MACHINE_PRICES price, else at
  `max_usd_per_hour` (MG2).

## 5. Fit with the code

- `src/core/box.ts`: the `Box` of every platform, and `execJobs`, the jobs of a box over its `exec`. The Cloudflare
  Container and the SSH machine use them.
- `src/core/scan-slot.ts`: one slot over any `Box`, with the environment and the time limit of its platform.
- `src/core/machines.ts`: the config, the placement, and `researchPools`.
- `src/node/ssh.ts`, `src/node/vast.ts` and `src/node/leases.ts`: the SSH machine, the vast.ai API and the pool.

## 6. Decisions

| # | Conflict | Decision |
| --- | --- | --- |
| MD1 | One job interface for each workflow, or one for all | One: `ScanBoxes`. Research and campaign jobs use it, and a provider is one pool. |
| MD2 | The placement in the config, or a host setting | In the config, on the base branch: the notebook knows its jobs. The host stops at the start when it has no such provider. |
| MD3 | The path to a lease: SSH from the host, or an agent on the lease that pulls jobs | SSH, as `deploy/cluster.sh` of ECDSA.fail: no public endpoint and no TLS certificate on the host. A Worker has no SSH client (MG1). |
| MD4 | Leases end by the host, or by themselves | By themselves (CD6), with the label watchdog of CD11 and a file that the host also moves. |
| MD5 | Sweep fetches on a lease | No: the host egress and the holdout lock are on the platform pool (RG1). |
| MD6 | One job on a lease at a time, or many | One, as on a scan box. `gpus` gives one job more GPUs. |
| MD11 | The machine of a group of jobs: only the placement of the config, or also the plan | Also the plan (section 2.1): the frozen prereg decides if a search uses a GPU, and the plan reads it. The plan chooses only among the machines of the config on the base branch, each with its price limit and count. |

## 7. Gaps

| # | Gap | Default |
| --- | --- | --- |
| MG1 | Leases from a Cloudflare host | None: a placement on a lease stops the run at the start. The fix: an agent on the lease that pulls jobs over HTTPS from the Worker. |
| MG2 | Lease time that is not job time: boot, setup and idle time | The meter counts the seconds of jobs. The log gives the rent, the price and the end of each lease. |
| MG3 | A restart of the host | The jobs of its leases are lost: the fan-out starts them again on new leases, and the new host destroys the old ones. |
| MG4 | The network and the instance key of a lease | A lease has the network of its provider. A scan box never gets a holdout target (RG1). Jobs run as `job`, who cannot read the instance key in the environment of PID 1 (CG14). |
| MG5 | Disk on a lease | Each slot keeps its directory until its next unit. A long sweep on few leases can fill `disk_gb`. |

## 8. Build plan

- **M1** (built): the shared `machines` config, `research.placement` and `researchPools`. Exit: a placement on a
  provider that the platform does not have stops the run at the start, and the platform pool runs as before.
- **M2** (built on Node): the vast.ai pool, SSH, the watchdog and the release. Exit: tests with a fake account and a
  local machine. Open: one sweep of the droplet example on one RTX 4090 lease, after the user approves its cost.
- **M3**: campaign tier jobs on the pools, with C2.2 of the campaign spec.
- **M4**: an agent on the lease for Cloudflare hosts (MG1).

## Swarm and private research jobs

A Node [manager hand](swarm-workflow.md#83-nanocode-hands) gets an ephemeral offline snapshot. Its edits
never enter an oracle checkout. [Worker swarms](swarm-worker.md) use a separate pool with offline setup.
[Private evaluation](research-confirmation.md) uses a trusted checkout on Node, independent of the public
scan jobs. Keep private data out of machine images, leases, setup commands and run stores.

### Cleanup on a busy lease

One lease runs one job at a time (MD6). When a job ends, the host reads process owners in batches of
up to 512 entries. It rechecks each matching owner before it stops a remaining job process. A process
that disappeared or changed owners is left alone. This bounds the number of directory arguments and
avoids a new shell command for every unrelated process.
