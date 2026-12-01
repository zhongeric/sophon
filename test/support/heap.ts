import { getHeapStatistics, setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'

// The test command has no --expose-gc. A new context gets the gc function when the flag is set.
setFlagsFromString('--expose-gc')
const found: unknown = runInNewContext('gc')
if (typeof found !== 'function') throw new Error('V8 gives no gc function')
const collect = found as () => void

/** The bytes of the used heap after a full GC. */
export function heapAfterGc(): number {
  collect()
  return getHeapStatistics().used_heap_size
}
