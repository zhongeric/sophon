import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** A test context, or `{ after }` from node:test for a directory that the tests of a file share. */
export type TempOwner = { after(fn: () => void): void }

/** Makes a directory with `prefix` in the temporary directory of the system, and removes it with its files when the test of `t` ends. */
export function tempDir(t: TempOwner, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  return dir
}
