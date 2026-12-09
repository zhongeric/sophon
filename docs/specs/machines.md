# Spec: machines

Status: M1 and M2 are built on Node. Section 6 (GPU jobs) is a design (section 9).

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
      "gpu": { "provider": "vast", "type": "RTX_4090", "gpus": 1, "count": 4, "image": "nvidia/cuda:12.9.1-runtime-ubuntu24.04", "cuda": 13, "disk_gb": 40, "max_usd_per_hour": 0.6, "setup": "apt-get update -qq && apt-get install -y -qq python3 python3-venv && python3 -m venv /opt/venv && /opt/venv/bin/pip install -q 'transitleastsquares[gpu]==2.3.0'", "expected_hours": 2 }
    },
    "placement": { "sweep": "gpu" }
  }
}
```

- `provider`: `vast`.
- `type`: the GPU name of the offer. An underscore is a space, as in the vastai CLI.
- `gpus` (default 1) and `count` (default 1): the GPUs of one lease, and the most leases of the kind at one time.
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

## 3. Platforms

| Platform | Platform pool | Lease providers |
| --- | --- | --- |
| Cloudflare | The scan boxes | None (MG1) |
| Node | This machine | `vast`, with `VAST_API_KEY` |

`VAST_API_KEY` is a host secret: no research credential can name it, and no job gets it.

## 4. Leases

`src/node/leases.ts` and `src/node/vast.ts`.

- **Rent.** A start with no free lease, and fewer than `count` leases, rents one in the background, and the fan-out
  waits (a `full` start). The pool searches the offers of `type` and `gpus` under `max_usd_per_hour`, verified,
  with a reliability of 0.98 or more, and takes the lowest price. An instance that does not answer over SSH in 20
  minutes goes back, and the pool tries the next offer, 3 offers at most.
- **A failed rent.** The lease ends. With no other lease, each later start fails with the reason, so the units fail
  and do not wait. A release lets the pool try again.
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

## 6. GPU jobs (design)

The design of a search on GPUs: the lowest cost for each target, with the rails of a search on CPUs. M5 to M8 build it
(section 9). The search code stays in the notebook (MD10). For droplet, it is TLS with its `events-gpu` backend
(`docs/gpu-search.md` of droplet).

### 6.1 The machine in the plan

- `plan` and the sweep `plan` get `AGENT_FACTORY_MACHINE`, the JSON of the machine of their units, for example
  `{"pool": "lease", "provider": "vast", "type": "RTX_4090", "gpus": 1, "slots": 1}`, or `{"pool": "platform",
  "type": "standard-4"}`. Thus the plan sizes its units for the machine, and its `expected_seconds` are seconds on
  that machine. A GPU unit holds a batch of targets only when one target does not fill the GPU: in G1 of droplet, one
  TLS target kept an RTX 4090 at 100%, so its units hold one target each.
- A unit gets the same variable, and `CUDA_VISIBLE_DEVICES` with the GPUs of its slot.

### 6.2 Slots

- `slots` (a new field of a machine, default 1) is the count of jobs that one lease runs at one time (MD7). Slot k
  runs as the user `job-<k>`, with `gpus / slots` GPUs in `CUDA_VISIBLE_DEVICES`. The kill of a slot stops only the
  processes of its user. Thus an 8-GPU box runs 8 units of one GPU each.
- A unit on a slot meters at the lease price divided by `slots`.
- `cpu_slots` (default 0) adds slots with no GPU, which share the CPUs of the box. In G1 of droplet, the 23 CPUs of an
  RTX 4090 box did almost nothing while the GPU search ran, and the CPU search cost less for sparse targets. A CPU slot
  runs the units of another placement, for example a prereg that keeps a CPU backend.

### 6.3 Data one time for each lease

- A lease keeps each input file once, in `/work/blobs/<sha256>`, owned by root and read-only. The host knows the
  hashes that each lease has, sends only the other files, and the lease links each file into the job directory. A job
  user cannot change a blob, because it is read-only and root owns it.
- The commit files are the same for each unit of a fan-out, so they go one time to each lease. A GPU unit of 64
  targets with 1 to 11 MB of data each needs this.

### 6.4 The image and the offers

- A research placement needs an image pinned by digest (`<name>@sha256:<hex>`), because the reproduction needs the
  same image.
- Two offer filters: `cuda`, the lowest CUDA version that the driver of the offer supports (`cuda_max_good` of
  vast.ai, built in #240), and `gpu_ram_gb` (new), the least memory of one GPU.

### 6.5 One machine for the calibration and the sweep

- A GPU statistic is equal to the CPU statistic only up to rounding, and sometimes it is another statistic (the
  `events` backend of TLS). So a threshold holds only on the kind of machine that calibrated it (MD8).
- The rail: when `research.placement.sweep` names a lease, `research.placement.unit` names a machine with the same
  provider, `type` and image. Else the config fails.
- The frozen prereg record gets the machine: provider, `type` and image digest. A later run on another kind of
  machine needs a new prereg version, with its reason.

### 6.6 The reproduction on the machine

- Stage 11 runs `reproduce` on the run box, which has no GPU. For a config with placed units, the host also runs a
  sample of the units again on a new lease of the same kind: 3 units, or 1% of them, the larger count. It compares the
  SHA-256 of their outputs with the recorded results. A difference fails the reproduction (MD9).

### 6.7 Cost

- The notice of a plan gives the expected USD: the sum of `expected_seconds`, at the price of the machine divided by
  `slots`.
- With placed units, the research budget counts the lease meter, as CD5 of the campaign spec does. As D23, it gives
  notices and stops nothing.
- `max_usd` (a new field of a machine) is the most lease spend of its kind in one run. At `max_usd`, the pool rents
  no new lease, and the jobs that run go to their end, as CD10. A unit that cannot start fails with the reason.

### 6.8 Campaign tiers

- A tier with `machine` runs its jobs on the lease pool of that kind (M3, M8).
- The repeats of a tier run on different leases (criterion 5.1.3 of the campaign spec): a start can name the leases
  to avoid.
- A GPU tier and a CPU tier of one command are two tiers, each with its own noise model.

### 6.9 Measurements

- For each pool, the report gives the units, the seconds, the USD and the USD for each target of the done units. Thus
  one plan on the platform pool and on a lease kind gives the cost of each, for the placement of the next run.
- The first measurement (G1 of droplet, `docs/gpu-search.md` there, 2026-12-09): on vast.ai RTX 4090 leases at $0.37
  an hour, the TLS `events-gpu` backend searched each known target in 100 to 150 seconds ($0.010 to $0.015), found the
  same planets as the exact CPU search with SDE values within 2.2%, and gave the same bytes in two runs on one GPU.

## 7. Decisions

| # | Conflict | Decision |
| --- | --- | --- |
| MD1 | One job interface for each workflow, or one for all | One: `ScanBoxes`. Research and campaign jobs use it, and a provider is one pool. |
| MD2 | The placement in the config, or a host setting | In the config, on the base branch: the notebook knows its jobs. The host stops at the start when it has no such provider. |
| MD3 | The path to a lease: SSH from the host, or an agent on the lease that pulls jobs | SSH, as `deploy/cluster.sh` of ECDSA.fail: no public endpoint and no TLS certificate on the host. A Worker has no SSH client (MG1). |
| MD4 | Leases end by the host, or by themselves | By themselves (CD6), with the label watchdog of CD11 and a file that the host also moves. |
| MD5 | Sweep fetches on a lease | No: the host egress and the holdout lock are on the platform pool (RG1). |
| MD6 | One job on a lease at a time, or many | One, as on a scan box. `gpus` gives one job more GPUs. MD7 replaces it from M5. |
| MD7 | One job for each lease, or slots | Slots, each with its own user and GPUs (section 6.2): most search code uses one GPU, and an 8-GPU box costs about 8 single GPUs. |
| MD8 | The calibration on any machine, or on the machine of the sweep | On the machine of the sweep (section 6.5): a threshold holds only for the statistic that calibrated it. |
| MD9 | The reproduction of GPU units on the run box, or on a lease | On a new lease of the same kind, for a sample of the units (section 6.6). |
| MD10 | GPU kernels in agent-factory, or in the notebook | In the notebook (RD6). agent-factory gives the machines, the slots, the data and the rails. |

## 8. Gaps

| # | Gap | Default |
| --- | --- | --- |
| MG1 | Leases from a Cloudflare host | None: a placement on a lease stops the run at the start. The fix: an agent on the lease that pulls jobs over HTTPS from the Worker. |
| MG2 | Lease time that is not job time: boot, setup and idle time | The meter counts the seconds of jobs. The log gives the rent, the price and the end of each lease. |
| MG3 | A restart of the host | The jobs of its leases are lost: the fan-out starts them again on new leases, and the new host destroys the old ones. |
| MG4 | The network and the instance key of a lease | A lease has the network of its provider. A scan box never gets a holdout target (RG1). Jobs run as `job`, who cannot read the instance key in the environment of PID 1 (CG14). |
| MG5 | Disk on a lease | Each slot keeps its directory until its next unit. A long sweep on few leases can fill `disk_gb`. |
| MG6 | Different bits from GPUs of one `type`, for example of another driver | The same `type` and image digest. The manifest gives the driver. A mismatch in the sample reproduction fails the run, and the report names the GPUs. |
| MG7 | Cloudflare GPUs | Cloudflare Containers have no GPU, so GPU jobs need a lease, and a Node host until MG1. |

## 9. Build plan

- **M1** (built): the shared `machines` config, `research.placement` and `researchPools`. Exit: a placement on a
  provider that the platform does not have stops the run at the start, and the platform pool runs as before.
- **M2** (built on Node): the vast.ai pool, SSH, the watchdog and the release. Exit: tests with a fake account and a
  local machine. Open: one sweep of the droplet example on one RTX 4090 lease, after the user approves its cost.
- **M3**: campaign tier jobs on the pools, with C2.2 of the campaign spec.
- **M4**: an agent on the lease for Cloudflare hosts (MG1).
- **M5**: `AGENT_FACTORY_MACHINE`, slots with their users and GPUs, CPU slots, the `gpu_ram_gb` filter, and images
  pinned by digest. The `cuda` filter is built (#240). Exit: an 8-GPU lease runs 8 units, and the kill of one stops no
  other.
- **M6**: the blobs of a lease. Exit: a fan-out of 100 units sends the commit files one time to each lease.
- **M7**: the rails of sections 6.5 to 6.7: one machine for the calibration and the sweep, the machine in the frozen
  prereg, the sample reproduction on a lease, the lease cost in the research budget, and `max_usd`. Exit: a config that
  places the sweep on another machine than the calibration fails, and a sample reproduction on a new lease passes.
- **M8**: campaign GPU tiers, with repeats on different leases (with M3). Exit: the droplet GPU sweep of G4 and one
  campaign tier on GPU leases.
