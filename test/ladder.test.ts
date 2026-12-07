import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  acceptanceConfidence,
  acceptancePasses,
  beats,
  betaQuantile,
  bound,
  estimate,
  lowerTierPasses,
  parseTierOutput,
  tQuantile,
  type Constraint,
  type Objective,
  type TierOutput,
  type Value,
} from '../src/core/ladder.ts'

// The reference values come from scipy 1.10.1: stats.t.ppf and stats.beta.ppf.
const close = (actual: number, expected: number, tolerance: number) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not within ${tolerance} of ${expected}`)

const run = (objective: Value, constraints: Record<string, Value> = {}): TierOutput => ({ objective, constraints })

test('tQuantile gives the one-sided Student t quantiles of scipy', () => {
  close(tQuantile(0.975, 1), 12.706204736432095, 1e-6)
  close(tQuantile(0.975, 2), 4.302652729911275, 1e-6)
  close(tQuantile(0.95, 10), 1.8124611228107335, 1e-6)
  close(tQuantile(0.99, 30), 2.4572615424005697, 1e-6)
  close(tQuantile(0.995, 1), 63.65674116287399, 1e-6)
  close(tQuantile(0.025, 2), -4.302652729911275, 1e-6)
  assert.equal(tQuantile(0.5, 3), 0)
  assert.throws(() => tQuantile(1, 3), /p must be between 0 and 1/)
  assert.throws(() => tQuantile(0.9, 0), /degrees of freedom must be positive/)
})

test('betaQuantile inverts the regularized incomplete beta function', () => {
  close(betaQuantile(0.3, 2.5, 4), 0.2740342469010002, 1e-10)
  close(betaQuantile(0.95, 6, 5), 0.7775588989918706, 1e-10)
  close(betaQuantile(0.99, 19, 9006), 0.0033864944082646615, 1e-10)
  assert.equal(betaQuantile(0, 2, 3), 0)
  assert.equal(betaQuantile(1, 2, 3), 1)
  assert.throws(() => betaQuantile(0.5, 0, 1), /must be positive/)
})

test('a rate has a one-sided Clopper-Pearson bound on the pooled failures and trials', () => {
  close(bound([{ failures: 0, trials: 10 }], 'upper', 0.95), 1 - 0.05 ** (1 / 10), 1e-10)
  assert.equal(bound([{ failures: 0, trials: 10 }], 'lower', 0.95), 0)
  close(bound([{ failures: 10, trials: 10 }], 'lower', 0.95), 0.05 ** (1 / 10), 1e-10)
  assert.equal(bound([{ failures: 10, trials: 10 }], 'upper', 0.95), 1)
  close(bound([{ failures: 5, trials: 10 }], 'upper', 0.95), 0.7775588989918706, 1e-10)
  close(bound([{ failures: 2, trials: 4 }, { failures: 3, trials: 6 }], 'lower', 0.95), 0.2224411010081294, 1e-10)
  close(bound([{ failures: 18, trials: 9024 }], 'upper', 0.99), 0.0033864944082646615, 1e-10)
  close(bound([{ failures: 9, trials: 4512 }, { failures: 9, trials: 4512 }], 'upper', 0.95), 0.002956439935380769, 1e-10)
  assert.equal(estimate([{ failures: 9, trials: 4512 }, { failures: 9, trials: 4512 }]), 18 / 9024)
})

test('a number with one repeat has no noise, and two or more repeats get a Student t bound on the mean', () => {
  assert.equal(estimate([7.5]), 7.5)
  assert.equal(bound([7.5], 'upper', 0.99), 7.5)
  assert.equal(bound([7.5], 'lower', 0.99), 7.5)
  // The mean is 13, s = sqrt(13) and t(0.95, 2) = 2.919985580355516.
  assert.equal(estimate([10, 12, 17]), 13)
  close(bound([10, 12, 17], 'upper', 0.95), 13 + (2.919985580355516 * Math.sqrt(13)) / Math.sqrt(3), 1e-9)
  close(bound([10, 12, 17], 'upper', 0.95), 19.078434701557462, 1e-9)
  close(bound([10, 12, 17], 'lower', 0.95), 6.921565298442539, 1e-9)
  // s / sqrt(n) = 1, so the bound is the mean plus t(0.975, 1).
  close(bound([0, 2], 'upper', 0.975), 1 + 12.706204736432095, 1e-6)
  assert.equal(bound([885258414, 885258414], 'upper', 0.999), 885258414)
})

test('estimate and bound refuse an empty list, a mix of numbers and rates, and a confidence outside (0, 1)', () => {
  assert.throws(() => estimate([]), /at least one repeat/)
  assert.throws(() => estimate([1, { failures: 0, trials: 1 }]), /mix numbers and rates/)
  assert.throws(() => bound([1, 2], 'upper', 1), /the confidence must be between 0 and 1, not 1/)
  assert.throws(() => bound([1, 2], 'upper', 0), /the confidence must be between 0 and 1/)
  assert.throws(() => bound([1, 2], 'upper', Number.NaN), /the confidence must be between 0 and 1/)
})

test('acceptanceConfidence applies the Bonferroni correction, and beats applies the margin for each goal', () => {
  assert.equal(acceptanceConfidence(1), 0.95)
  close(acceptanceConfidence(5), 0.99, 1e-15)
  close(acceptanceConfidence(4, 0.1), 0.975, 1e-15)
  assert.throws(() => acceptanceConfidence(0), /k must be an integer of 1 or more/)
  assert.throws(() => acceptanceConfidence(1.5), /k must be an integer/)
  assert.throws(() => acceptanceConfidence(1, 1), /alpha must be between 0 and 1/)
  assert.ok(beats(9, 10, 'min', 1))
  assert.ok(!beats(9.5, 10, 'min', 1))
  assert.ok(beats(11, 10, 'max', 1))
  assert.ok(!beats(10.5, 10, 'max', 1))
  assert.ok(beats(10, 10, 'max', 0))
})

test('parseTierOutput reads the last non-empty line, with numbers and rates', () => {
  const output = `compiling\n{"objective": 3}\n{"objective": 12.5, "constraints": {"fail_rate": {"failures": 3, "trials": 1000}, "seconds": 41}}\n\n`
  assert.deepEqual(parseTierOutput(output, ['fail_rate', 'seconds']), { objective: 12.5, constraints: { fail_rate: { failures: 3, trials: 1000 }, seconds: 41 } })
  assert.deepEqual(parseTierOutput('{"objective": {"failures": 0, "trials": 1}}', []), { objective: { failures: 0, trials: 1 }, constraints: {} })
  assert.deepEqual(parseTierOutput('{"objective": 1, "constraints": {}}', []), { objective: 1, constraints: {} })
})

test('parseTierOutput refuses a bad last line, and lists each problem in one error', () => {
  const refuses = (output: string, problem: RegExp, constraints = ['fail_rate']) => assert.throws(() => parseTierOutput(output, constraints), problem)
  refuses('', /the tier printed nothing/)
  refuses('{"objective": 1}\ndone', /the last line of the tier is not JSON/)
  refuses('[1, 2]', /the last line of the tier is not a JSON object/)
  refuses('{"objective": 1}', /constraints must be an object of name to value/)
  refuses('{"objective": 1, "constraints": {}}', /constraints has no value for fail_rate/)
  refuses('{"objective": 1, "constraints": {"fail_rate": 0, "speed": 2}}', /constraints has speed, which the contract does not have/)
  refuses('{"objective": "fast", "constraints": {"fail_rate": 0}}', /objective must be a number or/)
  refuses('{"constraints": {"fail_rate": 0}}', /objective must be a number or/)
  refuses('{"objective": 1, "constraints": {"fail_rate": {"failures": 5, "trials": 4}}}', /constraints.fail_rate.failures must be at most constraints.fail_rate.trials/)
  refuses('{"objective": 1, "constraints": {"fail_rate": {"failures": 0, "trials": -1}}}', /constraints.fail_rate.trials must be an integer of 1 or more/)
  refuses('{"objective": 1, "constraints": {"fail_rate": {"failures": 0, "trials": 0}}}', /constraints.fail_rate.trials must be an integer of 1 or more/)
  refuses('{"objective": 1, "constraints": {"fail_rate": {"failures": 0, "trials": "NaN"}}}', /constraints.fail_rate.trials must be an integer of 1 or more/)
  refuses('{"objective": {"failures": 1.5, "trials": 4, "seed": 1}, "constraints": {"fail_rate": 0}}', /objective has unknown keys seed, objective.failures must be an integer of 0 or more/)
  refuses('{"objective": 1, "constraints": {"fail_rate": [0]}}', /constraints.fail_rate must be a number or/)
  assert.throws(
    () => parseTierOutput('{"objective": null, "constraints": {"speed": 1}}', ['fail_rate']),
    (error: Error) => error.message === 'the last line of the tier: objective must be a number or {"failures": <n>, "trials": <n>}, constraints has no value for fail_rate, constraints has speed, which the contract does not have',
  )
})

const qubits: Objective = { name: 'toffoli_x_qubits', goal: 'min', margin: 1 }
const accuracy: Objective = { name: 'accuracy', goal: 'max', margin: 0.01 }
const failRate: Constraint = { name: 'fail_rate', max: 0.003 }

test('a lower tier passes on the estimates: the constraints, and a gain over the parent by the margin', () => {
  const runs = [run(100, { fail_rate: { failures: 1, trials: 1000 } }), run(104, { fail_rate: { failures: 2, trials: 1000 } })]
  assert.deepEqual(lowerTierPasses(runs, null, qubits, [failRate]), { passed: true, estimates: { toffoli_x_qubits: 102, fail_rate: 0.0015 }, reasons: [] })
  assert.equal(lowerTierPasses(runs, 103, qubits, [failRate]).passed, true)
  assert.deepEqual(lowerTierPasses(runs, 102.5, qubits, [failRate]).reasons, ['toffoli_x_qubits: the estimate 102 does not beat the parent 102.5 by the margin 1 (goal min)'])

  const slow = lowerTierPasses([run(0.9, { latency: 30 }), run(0.92, { latency: 50 })], 0.9, accuracy, [{ name: 'latency', max: 35 }])
  assert.deepEqual(slow, { passed: false, estimates: { accuracy: 0.91, latency: 40 }, reasons: ['latency: the estimate 40 is above the max 35'] })
  const low = lowerTierPasses([run(0.935, { recall: 0.4 })], 0.93, accuracy, [{ name: 'recall', min: 0.5 }])
  assert.deepEqual(low.reasons, ['accuracy: the estimate 0.935 does not beat the parent 0.93 by the margin 0.01 (goal max)', 'recall: the estimate 0.4 is below the min 0.5'])
  assert.equal(lowerTierPasses([run(0.95, { recall: 0.5 })], 0.93, accuracy, [{ name: 'recall', min: 0.5 }]).passed, true)
})

test('the pass rules refuse a bad contract and runs without a value of a constraint', () => {
  assert.throws(() => lowerTierPasses([], null, qubits, []), /at least one run/)
  assert.throws(() => lowerTierPasses([run(1)], null, qubits, [failRate]), /some runs have no value for fail_rate/)
  assert.throws(() => lowerTierPasses([run(1)], null, qubits, [{ name: 'x' }, { name: 'y', max: 1, min: 0 }]), /exactly one of max and min: x, y/)
  assert.throws(() => acceptancePasses([run(1)], 2, 1, qubits, [{ name: 'toffoli_x_qubits', max: 1 }]), /repeat toffoli_x_qubits/)
})

test('a run of the acceptance tier passes on the bounds of the unfavorable side, and Bonferroni makes it stricter', () => {
  // The mean is 102, and s / sqrt(n) = 2 / sqrt(3). The upper bound is 105.37 at 0.95 and 110.04 at 0.99.
  const runs = [run(100, { fail_rate: 0.001 }), run(102, { fail_rate: 0.001 }), run(104, { fail_rate: 0.001 })]
  const one = acceptancePasses(runs, 108, 1, qubits, [failRate])
  assert.equal(one.passed, true)
  assert.deepEqual(one.estimates, { toffoli_x_qubits: 102, fail_rate: 0.001 })
  close(one.bounds.toffoli_x_qubits!, 102 + (2.919985580355516 * 2) / Math.sqrt(3), 1e-9)
  const five = acceptancePasses(runs, 108, 5, qubits, [failRate])
  assert.equal(five.passed, false)
  assert.match(five.reasons.join('\n'), /^toffoli_x_qubits: the upper bound at 0.99 110\.0\d+ does not beat the reference 108 by the margin 1 \(goal min\)$/)

  // For max, the lower bound of the objective counts, and the lower bound of a min constraint.
  const scores = [run(0.9, { recall: 0.7 }), run(0.94, { recall: 0.5 })]
  const verdict = acceptancePasses(scores, 0.5, 1, accuracy, [{ name: 'recall', min: 0.2 }])
  close(verdict.bounds.accuracy!, 0.92 - 6.313751514800932 * 0.02, 1e-9)
  close(verdict.bounds.recall!, 0.6 - 6.313751514800932 * 0.1, 1e-9)
  assert.deepEqual(verdict.reasons, [`recall: the lower bound at 0.95 ${verdict.bounds.recall} is below the min 0.2`])
})

test('the ECDSA.fail candidate: exact repeats and a pooled fail rate pass against a higher reference, and fail against 880540172', () => {
  const runs = [run(885258414, { fail_rate: { failures: 9, trials: 4512 } }), run(885258414, { fail_rate: { failures: 9, trials: 4512 } })]
  const passed = acceptancePasses(runs, 890000000, 1, qubits, [failRate])
  assert.equal(passed.passed, true)
  assert.equal(passed.bounds.toffoli_x_qubits, 885258414)
  close(passed.bounds.fail_rate!, 0.002956439935380769, 1e-10)

  const refused = acceptancePasses(runs, 880540172, 1, qubits, [failRate])
  assert.equal(refused.passed, false)
  assert.deepEqual(refused.reasons, ['toffoli_x_qubits: the upper bound at 0.95 885258414 does not beat the reference 880540172 by the margin 1 (goal min)'])

  // At k = 3 the confidence is 0.9833, and the upper bound of the fail rate is 0.003257.
  const third = acceptancePasses(runs, 890000000, 3, qubits, [failRate])
  assert.equal(third.passed, false)
  assert.equal(third.reasons.length, 1)
  assert.match(third.reasons[0]!, /^fail_rate: the upper bound at 0\.983\d* 0\.003257\d* is above the max 0\.003$/)
})
