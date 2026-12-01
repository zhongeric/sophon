import { FileSystem } from 'nanocode-ts/bash'
import type { CheckResult } from './checks.ts'
import type { DataStore } from './platform.ts'

/** One path of an overlay: the blob of its bytes, its size and its mode, or null when the unit removed the path. */
export type OverlayEntry = { blob: string; size: number; mode: number } | null

/** The changes of one unit to its base tree (SD7). Each key is a path relative to the root, without a leading slash. */
export type Overlay = Record<string, OverlayEntry>

/** Where the overlay of a unit is kept, for example its ledger, so that a resumed turn keeps the edits of the turn before. */
export type OverlayState = { get(): Overlay; set(overlay: Overlay): void }

/**
 * A result of the job pool. `kept`: the pool gave a result that it kept by its key, and ran nothing (section 8.1).
 * `flaky`: the key failed, and then passed when the pool ran it one more time (D14, SG3).
 */
export type JobResult = CheckResult & { kept?: boolean; flaky?: boolean }

export type JobOptions = {
  /**
   * Run a failed key one more time: a kept failure, or a failure of this call. The pool does this at most one time for
   * each key in a run, also after a resume. A pass replaces the kept failure and is flaky. Only a caller whose failure
   * refuses a done report or fails a shard asks for it (D14, SG3).
   */
  retry?: boolean
}

/**
 * Runs commands on the base tree with overlays on it: later layers win. Each platform has its own. The pool keeps each
 * result by its job key (jobKey in job-keys.ts), and a call with a kept key runs nothing.
 */
export type JobPool = {
  run(layers: Overlay[], commands: { name: string; command: string }[], options?: JobOptions): Promise<JobResult[]>
  /** Runs one command, and gives its changes to `files` as an overlay on the layers. A program unit runs its script with it. */
  transform(layers: Overlay[], command: { name: string; command: string }, files: string[], options?: JobOptions): Promise<{ result: JobResult; overlay: Overlay }>
}

const key = (path: string) => FileSystem.normalize(path).replace(/^\/+/, '')
const absolute = (path: string) => `/${path}`
const parentOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '')
const join = (dir: string, name: string) => (dir === '' ? name : `${dir}/${name}`)
const inside = (path: string, dir: string) => dir === '' || path.startsWith(`${dir}/`)

/**
 * A file system that reads the base and keeps each change in an overlay: written files as blobs in `store`, and
 * removed files as null entries. The base never changes. Directories behave as on disk: a write needs its parent, and
 * a directory must be empty before its removal. Git keeps no empty directory, so only files go into the overlay.
 */
export function overlayFileSystem(base: FileSystem.FileSystem, store: DataStore, state: OverlayState): FileSystem.FileSystem {
  // Empty directories that mkdir made, and directories that a removal took away. They are not in the overlay.
  const made = new Set<string>()
  const gone = new Set<string>()
  const files = (dir: string) => Object.entries(state.get()).filter(([path, entry]) => entry !== null && inside(path, dir) && path !== dir)
  const baseKind = async (path: string) => (await base.stat(absolute(path)))?.kind

  const isDirectory = async (path: string): Promise<boolean> => {
    if (path === '') return true
    if (state.get()[path] !== undefined) return false
    if (files(path).length > 0 || made.has(path)) return true
    if (gone.has(path)) return false
    return (await baseKind(path)) === 'directory' && (await isDirectory(parentOf(path)))
  }

  const stat = async (path: string): Promise<FileSystem.FileStat | null> => {
    const entry = state.get()[path]
    if (entry === null) return null
    if (entry) return { kind: 'file', mode: entry.mode, mtime: 0, size: entry.size }
    if (await isDirectory(path)) return (await base.stat(absolute(path))) ?? { kind: 'directory', mode: 0o755, mtime: 0, size: 0 }
    if (!(await isDirectory(parentOf(path)))) return null
    const found = await base.stat(absolute(path))
    return found?.kind === 'file' ? found : null
  }

  const list = async (path: string): Promise<string[]> => {
    if (!(await isDirectory(path))) throw new FileSystem.FsError((await stat(path)) ? 'ENOTDIR' : 'ENOENT', absolute(path))
    const names = new Set<string>()
    if ((await baseKind(path)) === 'directory') for (const name of await base.list(absolute(path))) names.add(name)
    const prefix = path === '' ? '' : `${path}/`
    for (const entry of [...Object.keys(state.get()), ...made]) if (entry.startsWith(prefix) && entry !== path) names.add(entry.slice(prefix.length).split('/')[0]!)
    const visible: string[] = []
    for (const name of [...names].sort()) if (await stat(join(path, name))) visible.push(name)
    return visible
  }

  const write = async (path: string, data: Uint8Array, mode?: number) => {
    if (!(await isDirectory(parentOf(path)))) throw new FileSystem.FsError('ENOENT', absolute(path))
    const current = await stat(path)
    if (current?.kind === 'directory') throw new FileSystem.FsError('EISDIR', absolute(path))
    const blob = await store.put(data)
    state.set({ ...state.get(), [path]: { blob, mode: (mode ?? current?.mode ?? 0o644) & 0o777, size: data.length } })
  }

  const read = async (path: string): Promise<Uint8Array> => {
    const entry = state.get()[path]
    if (entry) {
      const bytes = await store.get(entry.blob)
      if (!bytes) throw new FileSystem.FsError('EIO', absolute(path))
      return bytes
    }
    if ((await stat(path))?.kind !== 'file') throw new FileSystem.FsError('ENOENT', absolute(path))
    return base.read(absolute(path))
  }

  /** Removes a file: a base file gets a null entry, and a file that only the overlay has goes away. */
  const removeFile = async (path: string) => {
    const next = { ...state.get() }
    if ((await baseKind(path)) === 'file') next[path] = null
    else delete next[path]
    state.set(next)
  }

  return {
    stat: (path) => stat(key(path)),
    async lstat(path) {
      const at = key(path)
      if (state.get()[at] !== undefined || (await isDirectory(at))) return stat(at)
      if (!(await isDirectory(parentOf(at)))) return null
      return base.lstat ? base.lstat(absolute(at)) : base.stat(absolute(at))
    },
    async readlink(path) {
      const at = key(path)
      if (state.get()[at] !== undefined || !base.readlink) return null
      return base.readlink(absolute(at))
    },
    read: (path) => read(key(path)),
    list: (path) => list(key(path)),
    async write(path, data, append) {
      const at = key(path)
      if (!append || !(await stat(at))) return write(at, data)
      const before = await read(at)
      const joined = new Uint8Array(before.length + data.length)
      joined.set(before)
      joined.set(data, before.length)
      return write(at, joined)
    },
    async mkdir(path) {
      const at = key(path)
      if (await stat(at)) throw new FileSystem.FsError('EEXIST', path)
      if (!(await isDirectory(parentOf(at)))) throw new FileSystem.FsError('ENOENT', path)
      gone.delete(at)
      made.add(at)
    },
    async remove(path) {
      const at = key(path)
      const current = await stat(at)
      if (!current) throw new FileSystem.FsError('ENOENT', path)
      if (current.kind === 'file') return removeFile(at)
      if ((await list(at)).length > 0) throw new FileSystem.FsError('ENOTEMPTY', path)
      made.delete(at)
      gone.add(at)
    },
    async rename(from, to) {
      const [source, target] = [key(from), key(to)]
      const current = await stat(source)
      if (!current) throw new FileSystem.FsError('ENOENT', from)
      if (current.kind === 'file') {
        await write(target, await read(source), current.mode)
        return removeFile(source)
      }
      // A directory moves file by file. Its directories stay, empty, in `made` and `gone`.
      const move = async (dir: string) => {
        const moved = dir === source ? target : join(target, dir.slice(source.length + 1))
        if (!(await isDirectory(moved))) {
          if (await stat(moved)) throw new FileSystem.FsError('ENOTDIR', to)
          gone.delete(moved)
          made.add(moved)
        }
        for (const name of await list(dir)) {
          const child = join(dir, name)
          const found = (await stat(child))!
          if (found.kind === 'directory') await move(child)
          else {
            await write(join(moved, name), await read(child), found.mode)
            await removeFile(child)
          }
        }
        made.delete(dir)
        gone.add(dir)
      }
      if (await stat(target)) throw new FileSystem.FsError('EEXIST', to)
      await move(source)
    },
    async chmod(path, mode) {
      const at = key(path)
      const current = await stat(at)
      if (!current) throw new FileSystem.FsError('ENOENT', path)
      if (current.kind === 'file') await write(at, await read(at), mode)
    },
  }
}

/**
 * The union of the overlays of siblings. Their scopes do not overlap (SD4), so a path in two overlays is a conflict
 * that the host names, never a merge.
 */
export function unionOverlays(overlays: Overlay[]): { overlay: Overlay; conflicts: string[] } {
  const overlay: Overlay = {}
  const conflicts = new Set<string>()
  for (const each of overlays)
    for (const [path, entry] of Object.entries(each)) {
      if (path in overlay) conflicts.add(path)
      overlay[path] = entry
    }
  return { overlay, conflicts: [...conflicts].sort() }
}

/** Writes an overlay into a file system that holds its base, for example the checkout of a slot of the job pool. */
export async function applyOverlay(target: FileSystem.FileSystem, overlay: Overlay, store: DataStore): Promise<void> {
  for (const [path, entry] of Object.entries(overlay).sort(([a], [b]) => a.localeCompare(b))) {
    if (entry === null) {
      if (await target.stat(absolute(path))) await target.remove(absolute(path))
      continue
    }
    const bytes = await store.get(entry.blob)
    if (!bytes) throw new Error(`the blob of ${path} is not in the store`)
    let dir = ''
    for (const part of parentOf(path).split('/').filter(Boolean)) {
      dir = join(dir, part)
      if (!(await target.stat(absolute(dir)))) await target.mkdir(absolute(dir))
    }
    await target.write(absolute(path), bytes)
    if (entry.mode & 0o111) await target.chmod?.(absolute(path), entry.mode)
  }
}

/** True for each line of `after` that `before` does not hold: a new file holds an added line more times than the old file. */
export function addedLines(before: string[], after: string[]): boolean[] {
  const left = new Map<string, number>()
  for (const line of before) left.set(line, (left.get(line) ?? 0) + 1)
  return after.map((line) => {
    const count = left.get(line) ?? 0
    if (count === 0) return true
    left.set(line, count - 1)
    return false
  })
}

/**
 * The changes of an overlay to the files of `base`, as a diff that staticFindings reads: one hunk with each line of
 * each written file. A moved line is not added. Removed files and files with a NUL byte give no lines.
 */
export async function overlayDiff(base: FileSystem.FileSystem, overlay: Overlay, store: DataStore): Promise<string> {
  const decoder = new TextDecoder()
  const sections: string[] = []
  for (const [path, entry] of Object.entries(overlay).sort(([a], [b]) => a.localeCompare(b))) {
    if (!entry) continue
    const bytes = await store.get(entry.blob)
    if (!bytes || bytes.includes(0)) continue
    const old = (await base.stat(absolute(path)))?.kind === 'file' ? decoder.decode(await base.read(absolute(path))) : ''
    const lines = (text: string) => (text === '' ? [] : text.replace(/\n$/, '').split('\n'))
    const after = lines(decoder.decode(bytes))
    const added = addedLines(lines(old), after)
    sections.push(`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,${after.length} @@\n${after.map((line, index) => (added[index] ? '+' : ' ') + line).join('\n')}\n`)
  }
  return sections.join('')
}

