import { artifactId } from './artifacts.ts'
import type { Ledger } from './ledger.ts'
import type { JobPool, JobResult, Overlay } from './overlay.ts'

/** The inputs of one job (section 8.1). Two jobs with the same inputs give the same result. */
export type Job = {
  /** The base commit. */
  base: string
  /** The overlays on the base, in order: a later layer wins. */
  layers: Overlay[]
  command: string
  /** The identity of the machine image: a Docker image ID, or `host` for this machine. */
  image: string
  /** The setup command of the config, if there is one. */
  setup: string | undefined
  /** The names of the environment variables that the command gets. Their order has no effect. */
  env: string[]
  timeoutMs: number
  /** The files whose changes a transform gives as an overlay. A run has none. */
  outputs?: string[]
}

const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)

/** The layers as one overlay: a later layer wins, and the paths are sorted. */
export function flattenLayers(layers: Overlay[]): Overlay {
  const tree: Overlay = {}
  for (const layer of layers) Object.assign(tree, layer)
  return Object.fromEntries(Object.keys(tree).sort(byCode).map((path) => [path, tree[path] ?? null]))
}

/**
 * The key of a job: the SHA-256 of its inputs, with the tree as the flattened layers. Thus two stacks of layers that
 * give the same overlay give the same key. The size of an entry follows from its blob, so it is not in the key. A
 * removal of a path that the base does not have stays in the key: the key then differs, and the job runs again.
 */
export async function jobKey(job: Job): Promise<string> {
  const tree = Object.entries(flattenLayers(job.layers)).map(([path, entry]) => [path, entry ? [entry.blob, entry.mode] : null])
  const text = JSON.stringify({
    base: job.base,
    tree,
    command: job.command,
    image: job.image,
    setup: job.setup ?? null,
    env: [...new Set(job.env)].sort(byCode),
    timeout_ms: job.timeoutMs,
    outputs: job.outputs ? [...new Set(job.outputs)].sort(byCode) : null,
  })
  return artifactId(new TextEncoder().encode(text))
}

/** The jobs of a run: all results, the results that the pool gave from its kept results, and each flaky command line. */
export type JobCounts = { jobs: number; kept: number; flaky: string[] }

const countsKey = 'job-counts'

/** The counts of the run in the ledger, so that they stay correct after a resume. */
export function jobCounts(ledger: Ledger): JobCounts {
  return ledger.get<JobCounts>(countsKey) ?? { jobs: 0, kept: 0, flaky: [] }
}

/**
 * The pool, with each result counted in the ledger: one job for each result, kept when the result is kept, and its
 * command line when the result is flaky. The options go to the pool unchanged.
 */
export function countJobs(pool: JobPool, ledger: Ledger): JobPool {
  const count = (result: JobResult) => {
    const counts = jobCounts(ledger)
    const flaky = result.flaky === true && !counts.flaky.includes(result.command) ? [...counts.flaky, result.command].sort(byCode) : counts.flaky
    ledger.put(countsKey, { jobs: counts.jobs + 1, kept: counts.kept + (result.kept === true ? 1 : 0), flaky })
  }
  return {
    async run(layers, commands, options) {
      const results = await pool.run(layers, commands, options)
      for (const result of results) count(result)
      return results
    },
    async transform(layers, command, files, options) {
      const done = await pool.transform(layers, command, files, options)
      count(done.result)
      return done
    },
  }
}
