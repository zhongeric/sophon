// Standalone user-editable programs. Each receives one JSON request on stdin.
const read = `import { readFileSync } from 'node:fs'
const request = JSON.parse(readFileSync(0, 'utf8'))
`

const worker = read + `
const { workers, chunk } = JSON.parse(request.base)
const proposals = [
  [Math.min(8, workers * 2), chunk],
  [workers, Math.max(1, chunk / 2)],
  [Math.min(8, workers * 2), Math.max(1, chunk / 2)],
  [8, 1 + (request.wave * 3) % 8],
]
const [w, c] = proposals[(request.slot + request.wave) % proposals.length]
console.log(JSON.stringify({ artifact: JSON.stringify({ workers: w, chunk: Math.floor(c) }) }))
`

// Each job has a variable service time. A large batch amortizes dispatch but can leave one core busy.
const evaluator = read + `
function makespan(artifact, jobs) {
  const { workers, chunk } = JSON.parse(artifact)
  if (!Number.isInteger(workers) || workers < 1 || workers > 8 ||
      !Number.isInteger(chunk) || chunk < 1 || chunk > 64) throw Error('bad pool settings')
  const ready = Array(workers).fill(workers * 2)
  for (let i = 0; i < jobs.length; i += chunk) {
    const slot = ready.indexOf(Math.min(...ready))
    ready[slot] += 3 + jobs.slice(i, i + chunk).reduce((a, b) => a + b, 0)
  }
  return Math.max(...ready)
}

function traces(seed, count) {
  let state = seed >>> 0
  const time = () => 1 + ((state = (Math.imul(1664525, state) + 1013904223) >>> 0) >>> 26)
  return Array.from({ length: count }, () => Array.from({ length: 100 + time() }, time))
}
`

/** A synthetic benchmark. The evaluator never runs code from a proposed artifact. */
export const example = {
  'optimize.json': JSON.stringify({
    goal: 'Minimize the time in ms to drain a queue of 101 to 164 jobs of 1 to 64 ms each. Return JSON with integers workers (1 to 8) and chunk (1 to 64). Each chunk costs 3 ms to dispatch.',
    direction: 'min', margin: 10, budget: 33, width: 4, waves: 3, policy: 'fixed', confirmations: 2, cache: true,
  }, null, 2) + '\n',
  'artifact.txt': '{"workers":1,"chunk":16}\n',
  'worker.mjs': worker,
  'screen.mjs': evaluator + `
const scores = traces(19, 8).map(jobs => makespan(request.artifact, jobs))
console.log(JSON.stringify({ score: scores.reduce((a, b) => a + b, 0) / scores.length }))
`,
  'confirm.mjs': evaluator + `
// Evaluate the candidate and the original on the same jobs. Use new traces for each batch.
let seed = 71
for (const c of request.batch) seed = Math.imul(31, seed) + c.charCodeAt(0)
const samples = traces(seed, 32).map(jobs => [makespan(request.original, jobs), makespan(request.artifact, jobs)])
console.log(JSON.stringify({ samples }))
`,
}
