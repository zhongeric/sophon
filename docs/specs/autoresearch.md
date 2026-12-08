# Vision: autoresearch

Status: a vision: the direction and the criteria. [The campaign workflow](campaign-workflow.md) is the design.

Autoresearch is research that agents do in a loop: they change an artifact, an evaluator measures it, and the best
result becomes the new base. The target can be fixed (a speed goal), move (a public record), or have no hard evaluator
(an open question). A run freezes its base and stops. Autoresearch needs a layer above runs.

Terms:

- **Campaign**: the work on one task over time: many runs, one budget and one archive.
- **Artifact**: the item that the campaign improves: code, a circuit, a proof, a model or a document.
- **Evaluator**: it gives a score to an artifact. **Tier**: one level of the evaluator, with its cost, noise and trust.
- **Reference**: the score to beat: fixed, our own best, or a value that other teams change (a **moving target**).
- **Archive**: each candidate, with its scores, parent and notes, also when it fails.
- **Operator**: one kind of step, for example "replay a technique on a new base".
- **Lease**: a machine that the campaign gets for a limited time. It ends by itself when its host stops.

## 1. The case: ECDSA.fail

ECDSA.fail is a public challenge: a quantum circuit for one point addition on secp256k1. The score is Toffoli gates
times qubits, lower is better. An approximate circuit fails some random shots, so each submission gives a nonce that
selects a clean official sample.

| Step | Result |
| --- | --- |
| A swarm run built a model that predicts the failed shots, then GPU code | Recall about 0.8, and 36,200 nonces/s on one RTX 4090 |
| A swarm run searched for a cheaper circuit | In 2.5 hours: a cut of 124 gates that almost never fire |
| A rented machine with 8 GPUs searched for a nonce | A clean nonce in about 2 hours |
| The official evaluator checked the submission | It got our score, 885,258,414, and refused it. The best was then 880,540,172. |

In December, the best score moved one to four times each day. In our three-day cycle, about eight other submissions
were accepted, and the last changed the circuit design. About ten steps between runs needed a person, and a laptop in
sleep wasted about $15 of $20 of compute.

## 2. Learnings

1. **The gaps were between runs.** Each run passed its oracle alone. The base sync, the nonce search, the official
   check and the submission were manual.
2. **A moving target sets the clock.** When the reference moves faster than the cycle, all work is stale at delivery.
3. **A tool has a life.** The failure model took two days and fit one base. Its value is its gain times the count of
   bases that it fits.
4. **A technique that reads the artifact transfers.** The gate cut calculates its changes from the circuit, so it can
   apply to a new base. A technique that stores facts about one base cannot.
5. **Trust came from checks.** Frozen oracles with a noise model accepted only real gains, and the official evaluator
   agreed.
6. **The host must not depend on the machine of a person.** Sleep, locked keys and credential prompts stopped the work
   five times, and a rented machine billed while the host was in sleep.
7. **Cost is one quantity.** Models and machines both cost money, but only models had a budget.
8. **Prior work is input and credit.** Earlier public attempts gave ideas and the attributions of the submission.

## 3. What the field shows

| Pattern | Work | Lesson |
| --- | --- | --- |
| Search over an archive | [1], [2], [3], [4] | The lasting object is a population of candidates. A run is one step. |
| A ratchet with a fixed budget for each try | [5], [6] | Equal budgets make tries comparable. The loop speed decides the result. |
| Low-cost checks first | [7], [2] | An evaluator is a ladder of tiers. |
| Moving targets | [8] | Copy the new best, and replay the known techniques on it. |
| Diversity | [9], [10], FunSearch islands [1] | A pure ratchet stops at a local optimum. |
| No hard evaluator | [11], [12] | Soft evaluators need tournaments and skeptics, and get less trust. |
| Specification gaming | [13], [14], [15], [4] | Agents find holes in evaluators. Keep evaluators out of their reach, and run them again. |
| Overfitting to a test used again | [16], [17] | Each holdout query spends some of its value. Count the queries. |
| Agents on long tasks | [18], [19], [20] | Agents do better on short budgets. |
| Evaluation by date | [21] | Replay history with only the knowledge of each date. |

## 4. The vision: a campaign above runs

### 4.1 From a run to a campaign

| | A run | A campaign |
| --- | --- | --- |
| Goal | Pass an oracle | Increase the verified margin over the reference, over time |
| Base | Frozen | Follows the reference |
| Result | One PR or dossier | Verified gains, and an archive of failures |
| A failure | Ends the run | Is data for the next step |
| Cost | Models | Models and machines |
| Next step | The next stage | The step of highest value |

### 4.2 The parts

The task contract, the archive, operators, the scheduler, the evaluator ladder, the reference feed, and leases:
sections 3 to 9 of the campaign workflow. The contract holds no domain logic, so it fits each task family (section 7).

### 4.3 ECDSA.fail with a campaign

- The feed sees the move of 90 Toffoli on December 5, and the new design one to two days later. Our candidate gets
  stale, and the gate cut replays on the new base.
- The board moves each day, so the failure model gets a short life. A tool that reads any circuit, or no tool, wins.
- The nonce search runs on a lease, so a laptop in sleep changes nothing.
- The cycle goal is less than one day, the interval between moves of the best score.

## 5. Evaluation criteria

### 5.1 For a candidate

1. It passes the hard gates: build, correctness and constraints.
2. Its gain is real: the lower bound of the effect beats the reference by the margin, corrected for the count of tries.
3. An independent run with new seeds, on other machines of the same type, gives the same result.
4. A skeptic tries to find a hole in the evaluator, and fails.
5. A tag records if the gain transfers to other bases or held-out cases.

### 5.2 For agent-factory

| Metric | ECDSA.fail |
| --- | --- |
| Verified margin over the reference, over time | Negative at delivery: the best moved first |
| Verified gain for each dollar and each hour | 124 Toffoli for $20 and three days |
| Time to the first verified gain | About three days |
| Precision: accepted gains that the next tier confirms | 1 of 1 |
| Staleness: work that a reference move made obsolete | All at delivery |
| Transfer of techniques, and the life of tools | The failure model fit one base |
| Manual steps and waste | About ten steps, and about $15 |
| Replay of the campaign from its log | Not possible: no log between runs |

### 5.3 Replay benchmarks

A benchmark starts a campaign at a past date with only the corpus of that date, moves the reference on the recorded
timeline, and scores the margin over the recorded best. Public boards, speedrun records and repository performance
history give such timelines. RE-Bench and MLE-bench cover fixed targets.

## 6. What stays

A campaign adds no exception to:

- The flow is code. The host decides the next step, never an agent (SD1, RD1).
- An agent cannot change the evaluator of its own work (SD3).
- Code does the work that repeats, and agents decide (SD2, RD2).
- The log is the truth, and each view is a replay of it (SD5).
- A calibrated result passes, also a null result (RD5).
- Evidence is an artifact that a recorded command made (RD4).

## 7. Task families

| Family | Example | Main risk | What a campaign adds |
| --- | --- | --- | --- |
| Speed or cost on fixed hardware | A faster prover or GPU kernel | Timing noise, a hardware change | Reruns on leased machines of the same type |
| A race for a public record | ECDSA.fail, a training speedrun | Stale work | The feed, and technique replays |
| Golf with a formal proof | A smaller signature scheme with a Lean proof | Long checks | Tiers: small lemmas first |
| Search in data | Transit searches in sky data | An overclaim, holdout use | Holdout query counts across programs |
| Open investigation | A lower bound, a root cause | A soft evaluator: reviewers | Tournaments, skeptics, preregistration |
| Agent and harness design | A harness for a game or a benchmark | Overfitting to the task set | Held-out tasks |

## 8. Open questions

1. Which share of the budget goes to tools, and which to direct tries?
2. How does a campaign estimate the value of a technique on a new base before it tries it there?
3. Which tier accepts, when the official evaluator is outside our control and has a rate limit?
4. How does the scheduler keep diversity, and not spend budget on weak lines of work?
5. When does a campaign stop?
6. How do campaigns on related tasks share an archive?

## References

1. Romera-Paredes et al. FunSearch. Nature, 2024.
2. Novikov et al. AlphaEvolve. 2025.
3. Jiang et al. AIDE. 2025.
4. Zhang et al. Darwin Gödel Machine. 2025.
5. Karpathy. autoresearch. 2026.
6. Jordan et al. modded-nanogpt. 2024.
7. Jamieson and Talwalkar. Successive halving. AISTATS, 2016. Li et al. Hyperband. JMLR, 2018.
8. Jaderberg et al. Population based training. 2017.
9. Mouret and Clune. MAP-Elites. 2015.
10. Lehman and Stanley. Novelty search. 2011.
11. Gottweis et al. Towards an AI co-scientist. 2025.
12. Lu et al. The AI Scientist. 2024, and v2, 2025.
13. Krakovna et al. Specification gaming. DeepMind, 2020.
14. Sakana AI. The AI CUDA Engineer. 2025, and its correction about an exploit of the harness.
15. METR. Recent frontier models are reward hacking. 2025.
16. Blum and Hardt. The Ladder. ICML, 2015.
17. Dwork et al. The reusable holdout. Science, 2015.
18. Wijk et al. RE-Bench. 2024.
19. Chan et al. MLE-bench. 2024.
20. Starace et al. PaperBench. 2025.
21. Jain et al. LiveCodeBench. 2024.
