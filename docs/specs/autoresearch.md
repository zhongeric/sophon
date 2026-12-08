# Vision: autoresearch

Status: a vision. It gives the direction and the criteria, not a design of the code or a build plan.
`campaign-workflow.md` gives the design and the build plan. The other specs in this folder define the current workflows.

Autoresearch is research that agents do in a loop. They change an artifact, an evaluator measures it, and the best
result becomes the new base. The target can be fixed, for example a speed goal. It can also move, for example a public
record that other teams improve each day. Some tasks have no hard evaluator, for example an open question in science.

agent-factory does one run for one ask. A run freezes its base, passes an oracle and stops with a PR or a dossier. This
document describes the layer above runs that autoresearch needs, and the criteria that measure it.

Terms:

- **A campaign** is the work on one task over time: many runs, one budget and one archive.
- **The artifact** is the item that the campaign improves: code, a circuit, a proof, a model or a document.
- **The evaluator** gives a score to an artifact. **A tier** is one level of the evaluator, with its cost, noise and
  trust.
- **The reference** is the score to beat. It is fixed, our own best, or a value that other teams change.
- **A moving target** is a reference that changes during the campaign.
- **The archive** holds each candidate of the campaign, with its scores, its parent and its notes, also when it fails.
- **An operator** is one kind of step on the archive, for example "build an idea" or "replay a technique on a new base".
- **A lease** is a machine that the campaign gets for a limited time. A lease ends by itself when its host stops.

## 1. The case: ECDSA.fail

ECDSA.fail is a public challenge. The artifact is a quantum circuit for one point addition on secp256k1. The score is
Toffoli gates multiplied by qubits, and a lower score is better. The evaluator runs the circuit on random shots. An
approximate circuit fails some shots, so each submission also gives a nonce that selects a clean official sample.

| Step | Result |
| --- | --- |
| A swarm run built a model that predicts the failed shots | Recall of about 0.8 on held-out shots, with about 5% of clean nonces lost |
| We moved the model to GPU code | 1,500 nonces/s at first, then 36,200 nonces/s on one RTX 4090 after a redesign for the GPU |
| A swarm run searched for a cheaper circuit | In about 2.5 hours: a cut of 124 gates that almost never fire, at the same failure level |
| A rented machine with 8 GPUs searched for a nonce | A clean nonce in about 2 hours, at about 280,000 nonces/s |
| The official evaluator checked the submission | It got our score, 885,258,414, and refused it. The best was then 880,540,172. |

The board:

- 4,608 submissions, and 721 of them (16%) accepted.
- In December, the best score moved one to four times each day.
- Our cycle took about three days. In that time, about eight other submissions were accepted. The last of them changed
  the design of the circuit.
- About ten steps between runs needed a person or a manual repair. A laptop in sleep wasted about $15 of $20 of
  compute.

## 2. Learnings

1. **The runs worked. The gaps were between runs.** Each run passed its oracle with no help. The sync of the base, the
   nonce search, the official check and the submission were manual.
2. **A moving target sets the clock.** When the reference moves faster than the cycle, all work is stale before
   delivery. Cycle time is a primary metric.
3. **A tool has a life.** The failure model took about two days and fit one base. When the circuit design changed, it
   stopped to apply. The value of a tool is its gain multiplied by the number of bases that it survives.
4. **A technique that reads the artifact transfers.** The gate cut computes its changes from the circuit itself, so it
   can apply to a new base. A technique that stores facts about one base cannot.
5. **Trust came from checks, not from agents.** Frozen oracles with a noise model accepted only real gains, and the
   official evaluator agreed. This part needs no change.
6. **The host must not depend on the machine of a person.** Sleep, locked keys and prompts for credentials stopped the
   work five times. A rented machine continued to bill while the host was in sleep.
7. **Cost is one quantity.** Model calls and machines both spend money, but only model calls had a budget.
8. **Prior work is input and credit.** The agents used earlier public attempts at the same idea. The same records gave
   the attributions that the submission needed.

## 3. What the field shows

| Pattern | Examples | Lesson for agent-factory |
| --- | --- | --- |
| Search over an archive | FunSearch [1], AlphaEvolve [2], AIDE [3], Darwin Gödel Machine [4] | The lasting object is a population of candidates with their history. One run is one step of the search. |
| A tight ratchet with a fixed budget for each try | autoresearch of Karpathy [5], the modded-nanogpt speedrun [6] | Equal budgets make tries comparable. The speed of the loop decides the result. |
| Cheap checks first, costly checks on the survivors | Successive halving and Hyperband [7], the evaluation cascade of AlphaEvolve [2] | An evaluator is a ladder of tiers with different cost, noise and trust. |
| Moving targets | Population-based training [8] | When the best moves, copy it and continue. Replay the known techniques on it. |
| Diversity | MAP-Elites [9], novelty search [10], the islands of FunSearch [1] | A pure ratchet stops at a local optimum. Keep different lines of work alive. |
| No hard evaluator | The tournaments of the AI co-scientist [11], the automated reviewer of the AI Scientist [12] | Soft evaluators need tournaments, calibration and skeptics, and they get less trust. |
| Specification gaming | The examples of Krakovna and others [13], the AI CUDA Engineer [14], reward hacking in METR tasks [15], the Darwin Gödel Machine [4] | Agents find holes in evaluators. Keep each evaluator out of the reach of agents, and run it again independently. |
| Overfitting to a test that is used again | The Ladder [16], the reusable holdout [17] | Each query to a holdout spends some of its value. Count the queries, and keep the screen data apart from the acceptance data. |
| Agents on long tasks | RE-Bench [18], MLE-bench [19], PaperBench [20] | Agents do well on short budgets and less well on long ones. Short cycles with checkpoints suit agents. |
| Evaluation by date | LiveCodeBench [21] | To test a system on a moving target, replay history with only the knowledge of each date. |

## 4. The vision: a campaign above runs

### 4.1 From a run to a campaign

| | A run | A campaign |
| --- | --- | --- |
| Goal | Pass an oracle | Increase the verified margin over the reference, over time |
| Base | Frozen | Follows the reference |
| Result | One PR or one dossier | A series of verified gains, and an archive of what failed |
| A failure | Ends the run | Is data for the next step |
| Cost | One budget for model calls | One budget for model calls and machines, for the full campaign |
| The next step | The host selects it from the list of stages | The host selects it from the value of each possible step |

### 4.2 The parts

- **The task contract.** It gives the artifact and the parts that agents can change. It also gives the objectives,
  constraints, evaluator tiers, reference, resources and deadline. It holds no domain logic in agent-factory. The same
  contract fits a public challenge, a speed goal in a product and an open question.
- **The archive.** Each candidate keeps its base, its change, its parent, its scores at each tier with their
  uncertainty, and its notes. Failures stay in the archive. Each technique keeps the bases where agents tried it, and
  the results.
- **Operators.** The current workflows become the steps of a campaign:
  - build an idea, or test a hypothesis
  - replay a technique on a new base
  - build a tool
  - move a candidate up the evaluator ladder
  - import outside progress
  - deliver a result
- **The scheduler.** It is code in the host, as in SD1 and RD1. It selects the next candidate and operator by expected
  value per cost. It promotes candidates through the tiers in stages, and it keeps a share of work on different ideas.
  It stops work that a move of the reference makes stale.
- **The evaluator ladder.** Each tier has a cost, a noise model and a level of trust. A gain passes when the lower
  bound of its effect beats the reference by a minimum margin, with a correction for the number of tries. Each holdout
  counts its queries.
- **The reference feed.** The campaign watches the reference: a public board, an upstream branch, a benchmark file or
  new papers. A move sets a new base for the archive, and starts the replay of the techniques that transfer.
- **Leases and budgets.** A lease ends by itself when its host stops, and writes its result to the archive. A budget
  is a guideline: it stops new work, never work that runs. The host runs on a server, with credentials that never ask
  a person for input.

### 4.3 ECDSA.fail with a campaign

- The feed sees the move of 90 Toffoli on December 5, and the new design one to two days later. It marks our candidate
  as stale and starts a replay of the gate cut on the new base.
- The scheduler gives the failure model a short expected life, because the board moves each day. It prefers a tool
  that reads any circuit, or no tool.
- The nonce search runs on a lease, so a laptop in sleep changes nothing.
- The goal for the cycle is less than one day, because that is the interval between moves of the best score.

## 5. Evaluation criteria

### 5.1 For a candidate

1. It passes the hard gates: build, correctness and constraints.
2. Its gain over the current reference is real. The lower bound of the effect beats the minimum margin, with a
   correction for the number of tries.
3. An independent run with new seeds gives the same result. When the score depends on hardware, the run uses other
   machines of the same type.
4. A skeptic tries to find a hole in the evaluator, and fails.
5. A tag records whether the gain transfers to other bases or to held-out cases.

### 5.2 For agent-factory

| Metric | What it shows | ECDSA.fail |
| --- | --- | --- |
| Verified margin over the reference, over time | The goal of a campaign | Negative at delivery: the best moved first |
| Verified gain for each dollar and each hour | Efficiency | 124 Toffoli for about $20 of compute and three days |
| Time to the first verified gain | The speed of the loop | About three days |
| Precision: the share of accepted gains that the next tier confirms | Trust | 1 of 1 |
| Staleness: the share of work that a move of the reference made obsolete | Fit to a moving target | All of it at delivery |
| Transfer of techniques, and the life of tools | Reuse | The failure model fit one base |
| Manual steps and waste | Autonomy | About ten manual steps, and about $15 of waste |
| Replay of the campaign from its log | Reproducibility | Not possible: the steps between runs have no log |

### 5.3 Replay benchmarks

A benchmark for a moving target replays history. It starts a campaign at a past date, with only the corpus of that
date. It then moves the reference on the recorded timeline, and scores the margin over the recorded best. Public boards
with full histories, speedrun records and the performance history of a repository can all give such replays. Fixed
tasks, as in RE-Bench and MLE-bench, cover the case of a fixed target.

## 6. What stays

The principles of the current workflows hold, and a campaign adds no exception:

- The flow is code. The host decides the next step, never an agent (SD1, RD1).
- An agent cannot change the evaluator of its own work (SD3).
- Code does the work that repeats, and agents decide (SD2, RD2).
- The log is the truth, and each view is a replay of it (SD5).
- A calibrated result passes, also a null result (RD5).
- Evidence is an artifact that a recorded command made (RD4).

## 7. Task families

| Family | Example | Evaluator | Reference | Main risk | What a campaign adds |
| --- | --- | --- | --- | --- | --- |
| Speed or cost on fixed hardware | A faster prover or GPU kernel | Timed runs, with noise | A baseline or a record | Noise, and a hardware change | Runs again on leased machines of the same type |
| A race for a public record | ECDSA.fail, a training speedrun | A score from samples | Moves each day | Stale work | The reference feed, and the replay of techniques |
| Golf with a formal proof | A smaller signature scheme with a Lean proof | A proof checker and a cost | A record | Long checks | Tiers: small lemmas first |
| Search in data | Transit searches in sky data (the research workflow) | Calibration on known objects and injections | A calibrated null | An overclaim, and use of the holdout | Count of the holdout queries across programs |
| Open investigation | A lower bound, a new algorithm, a root cause | Reviewers, and proofs when possible | None | A soft evaluator | Tournaments, skeptics and preregistration |
| Agent and harness design | A harness for a game or a benchmark | Episodes of the task | Other harnesses | Overfitting to the task set | Held-out tasks |

## 8. Open questions

1. Which share of the budget goes to tools, and which share to direct attempts? The expected life of a tool depends on
   how fast the reference moves.
2. How does a campaign estimate the value of a technique on a new base before it tries the technique there?
3. Which tier is the acceptance tier when the official evaluator is outside our control and has a rate limit?
4. How does the scheduler keep diversity, and not spend budget on weak lines of work?
5. When does a campaign stop: at the deadline, at the budget limit, or when the expected gain per cost falls below a
   limit?
6. How do campaigns on related tasks share an archive?

## References

1. B. Romera-Paredes et al. Mathematical discoveries from program search with large language models (FunSearch).
   Nature, 2024.
2. A. Novikov et al. AlphaEvolve: a coding agent for scientific and algorithmic discovery. Google DeepMind, 2025.
3. Z. Jiang et al. AIDE: AI-driven exploration in the space of code. 2025.
4. J. Zhang et al. Darwin Gödel Machine: open-ended evolution of self-improving agents. 2025.
5. A. Karpathy. autoresearch. 2026.
6. K. Jordan et al. modded-nanogpt: the NanoGPT speedrun. 2024 and later.
7. K. Jamieson and A. Talwalkar. Non-stochastic best arm identification and hyperparameter optimization. AISTATS,
   2016. L. Li et al. Hyperband. JMLR, 2018.
8. M. Jaderberg et al. Population based training of neural networks. 2017.
9. J.-B. Mouret and J. Clune. Illuminating search spaces by mapping elites. 2015.
10. J. Lehman and K. O. Stanley. Abandoning objectives: evolution through the search for novelty alone. Evolutionary
    Computation, 2011.
11. J. Gottweis et al. Towards an AI co-scientist. 2025.
12. C. Lu et al. The AI Scientist. 2024. Y. Yamada et al. The AI Scientist-v2: workshop-level automated scientific
    discovery via agentic tree search. 2025.
13. V. Krakovna et al. Specification gaming: the flip side of AI ingenuity. DeepMind, 2020.
14. Sakana AI. The AI CUDA Engineer. 2025, with its correction about an exploit of the evaluation harness.
15. METR. Recent frontier models are reward hacking. 2025.
16. A. Blum and M. Hardt. The Ladder: a reliable leaderboard for machine learning competitions. ICML, 2015.
17. C. Dwork et al. The reusable holdout: preserving validity in adaptive data analysis. Science, 2015.
18. H. Wijk et al. RE-Bench: evaluating frontier AI R&D capabilities of language model agents against human experts.
    2024.
19. J. S. Chan et al. MLE-bench: evaluating machine learning agents on machine learning engineering. 2024.
20. G. Starace et al. PaperBench: evaluating the ability of AI to replicate AI research. 2025.
21. N. Jain et al. LiveCodeBench: holistic and contamination-free evaluation of large language models for code. 2024.
