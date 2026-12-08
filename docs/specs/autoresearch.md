# Vision: autoresearch

Status: a vision, with direction and criteria. `campaign-workflow.md` gives the design and build plan.

Autoresearch is a loop: agents change an artifact, an evaluator scores it, and the best becomes the new base. Targets
are fixed (a speed goal), moving (a public record), or without a hard evaluator (an open science question).

Terms:

- **Campaign**: work on one task over time: many runs, one budget, one archive.
- **Artifact**: what the campaign improves: code, circuit, proof, model or document.
- **Evaluator**: scores an artifact. **Tier**: one evaluator level, with its cost, noise model and trust.
- **Reference**: the score to beat: fixed, our best, or set by others. A **moving target** changes during the campaign.
- **Archive**: all candidates, failed ones too (section 4.2).
- **Operator**: a kind of archive step (section 4.2).
- **Lease**: a time-limited machine that ends by itself when its host stops.

## 1. The case: ECDSA.fail

ECDSA.fail is a public challenge: a quantum circuit for one point addition on secp256k1, scored as Toffoli gates ×
qubits (lower is better). Approximate circuits fail some random shots, so a submission gives a nonce that selects a
clean official sample.

1. A swarm run built a failed-shot predictor: recall about 0.8 on held-out shots, about 5% of clean nonces lost.
2. On GPU: 1,500, then 36,200 nonces/s on one RTX 4090 after a redesign.
3. A swarm run cut 124 gates that almost never fire, in about 2.5 hours, at the same failure level.
4. A rented 8-GPU machine found a clean nonce in about 2 hours, at about 280,000 nonces/s.
5. The official evaluator got our score, 885,258,414, and refused it: the best was 880,540,172.

The board: 4,608 submissions, 721 (16%) accepted. In December the best moved one to four times each day. In our
three-day cycle, about eight others were accepted, the last with a new circuit design. About ten steps between runs
needed a person or manual repair. A laptop in sleep wasted about $15 of $20 of compute.

## 2. Learnings

1. **Runs worked. Gaps were between runs.** Base sync, nonce search, official check and submission were manual, with no
   log for a replay.
2. **A moving target sets the clock.** When the reference moves faster than the cycle, all work is stale at delivery.
   Cycle time is a primary metric.
3. **A tool has a life.** The failure model took about two days, fit one base, and stopped to apply when the design
   changed. Tool value = gain × bases survived.
4. **Techniques that read the artifact transfer.** The gate cut reads the circuit, so it fits a new base. Stored facts
   about one base do not.
5. **Trust came from checks, not agents.** Frozen oracles with a noise model accepted only real gains, and the official
   evaluator agreed (precision 1 of 1).
6. **The host must not depend on a personal machine.** Sleep, locked keys and credential prompts stopped work five
   times.
7. **Cost is one quantity.** Machines spend money too, but only model calls had a budget.
8. **Prior work is input and credit.** Earlier public attempts helped the agents and gave the attributions.

## 3. What the field shows

- **Search over an archive** [1–4]: the candidate population and its history last. A run is one step.
- **Tight ratchet, fixed budget per try** [5, 6]: equal budgets make tries comparable. Loop speed decides.
- **Cheap checks first, costly checks on survivors** [7, 2]: the evaluator is a ladder of tiers.
- **Moving targets** [8]: copy the new best and replay known techniques on it.
- **Diversity** [9, 10, 1]: a pure ratchet stops at a local optimum. Keep different lines of work alive.
- **No hard evaluator** [11, 12]: use tournaments, calibration and skeptics. Trust the result less.
- **Specification gaming** [13–15, 4]: agents find evaluator holes. Keep evaluators out of agent reach. Run them again
  independently.
- **Overfitting to a reused test** [16, 17]: each holdout query spends value. Count queries. Keep screen and acceptance
  data apart.
- **Agents on long tasks** [18–20]: agents do better on short budgets. Use short cycles with checkpoints.
- **Evaluation by date** [21]: replay history with only the knowledge of each date.

## 4. The vision: a campaign above runs

### 4.1 From a run to a campaign

A run passes an oracle on a frozen base and stops with a PR or dossier. A campaign increases the verified margin over
the reference, over time, on a base that follows the reference. A failure is data for the next step. One budget covers
model calls and machines.

### 4.2 The parts

- **Task contract**: artifact, changeable parts, objectives, constraints, evaluator tiers, reference, resources,
  deadline. No domain logic, so it fits a challenge, a product speed goal or an open question.
- **Archive**: per candidate, its base, change, parent, notes and per-tier scores with uncertainty. Per technique: bases
  tried, results.
- **Operators**: the current workflows: build an idea or test a hypothesis, replay a technique on a new base, build a
  tool, move a candidate up the ladder, import outside progress, deliver.
- **Scheduler**: host code (SD1, RD1). It picks the next candidate and operator by expected value per cost, promotes
  through tiers in stages, keeps a share of work on different ideas, and stops stale work after a reference move.
- **Evaluator ladder**: a gain passes by criterion 5.1.2. Each holdout counts its queries.
- **Reference feed**: watches a public board, upstream branch, benchmark file or new papers. A move sets a new archive
  base and replays transferable techniques.
- **Leases and budgets**: a lease writes its result to the archive. A budget is a guideline: it stops new work, never
  running work. The host runs on a server, and its credentials never prompt a person.

### 4.3 ECDSA.fail with a campaign

The feed sees the 90-Toffoli move on December 5 and the new design one to two days later. It marks our candidate stale
and replays the gate cut on the new base. On a board that moves each day, the scheduler gives the failure model a short
life and prefers a tool that reads any circuit, or none. A lease runs the nonce search. Cycle goal: under one day, the
interval between moves of the best.

## 5. Evaluation criteria

### 5.1 For a candidate

1. It passes the hard gates: build, correctness, constraints.
2. Its gain is real: the lower bound of its effect over the current reference beats the minimum margin, corrected for
   the number of tries.
3. An independent run with new seeds agrees, on other machines of the same type if the score depends on hardware.
4. A skeptic fails to find an evaluator hole.
5. A tag records whether the gain transfers to other bases or held-out cases.

### 5.2 For agent-factory

- Verified margin over the reference, over time (campaign goal).
- Verified gain per dollar and hour (efficiency).
- Time to first verified gain (loop speed).
- Precision: accepted gains that the next tier confirms (trust).
- Staleness: work that a reference move made obsolete (fit to a moving target).
- Technique transfer and tool life (reuse).
- Manual steps and waste (autonomy).
- Campaign replay from its log (reproducibility).

### 5.3 Replay benchmarks

A moving-target benchmark starts a campaign at a past date with only that date's corpus, moves the reference on the
recorded timeline, and scores the margin over the recorded best. Sources: public boards with full histories, speedrun
records, repository performance history. Fixed tasks (RE-Bench, MLE-bench) cover fixed targets.

## 6. What stays

These principles of the current workflows hold without exception:

- The flow is code. The host, never an agent, decides the next step (SD1, RD1).
- An agent cannot change its own evaluator (SD3).
- Code does repeated work. Agents decide (SD2, RD2).
- The log is the truth. Each view replays it (SD5).
- A calibrated result passes, also a null result (RD5).
- Evidence is an artifact of a recorded command (RD4).

## 7. Task families

| Family (example) | Evaluator | Reference | Main risk | Campaign adds |
| --- | --- | --- | --- | --- |
| Speed or cost on fixed hardware (prover, GPU kernel) | Timed runs, with noise | Baseline or record | Noise, hardware change | Reruns on leased machines of one type |
| Race for a public record (ECDSA.fail, training speedrun) | Score from samples | Moves each day | Stale work | Reference feed, technique replay |
| Golf with a formal proof (smaller Lean-proved signature scheme) | Proof checker, cost | Record | Long checks | Tiers: small lemmas first |
| Search in data (sky transit search, research workflow) | Calibration on known objects, injections | Calibrated null | Overclaim, holdout use | Holdout query count across programs |
| Open investigation (lower bound, algorithm, root cause) | Reviewers, proofs if possible | None | Soft evaluator | Tournaments, skeptics, preregistration |
| Agent and harness design (game or benchmark harness) | Task episodes | Other harnesses | Overfitting to the task set | Held-out tasks |

## 8. Open questions

1. What budget share goes to tools or to direct attempts? Tool life depends on how fast the reference moves.
2. How can a campaign estimate the value of a technique on a new base before a try?
3. Which tier accepts when the official evaluator is outside our control and rate-limited?
4. How does the scheduler keep diversity without budget on weak lines?
5. When does a campaign stop: deadline, budget limit, or expected gain per cost below a limit?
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
