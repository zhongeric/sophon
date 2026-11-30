import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MemoryFileSystem } from 'nanocode-ts/bash'
import { allowFiles, createWorkspace, guard } from '../src/core/workspace.ts'
import { addedLines, applyOverlay, overlayDiff, overlayFileSystem, unionOverlays, type Overlay } from '../src/core/overlay.ts'
import { profiles, staticFindings } from '../src/core/profiles.ts'
import { memoryData } from './support/research.ts'

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes)
const bytes = (value: string) => new TextEncoder().encode(value)
const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected

/** A base tree, a store and an overlay state that a second file system can read again, as a resumed turn does. */
function setup() {
  const base = MemoryFileSystem.create({ files: { '/README.md': 'readme', '/src/a.ts': 'a', '/src/lib/b.ts': 'b', '/scripts/run.sh': 'echo run' } })
  const store = memoryData()
  let overlay: Overlay = {}
  const state = { get: () => overlay, set: (next: Overlay) => void (overlay = next) }
  return { base, store, state, overlay: () => overlay, fs: () => overlayFileSystem(base, store, state) }
}

test('an overlay keeps writes and removals as entries, and the base does not change', async () => {
  const run = setup()
  const fs = run.fs()
  await fs.write('/src/a.ts', bytes('a2'))
  await fs.write('/src/new.ts', bytes('new'))
  await fs.write('/src/new.ts', bytes('+'), true)
  await fs.remove('/README.md')
  assert.equal(text(await fs.read('/src/a.ts')), 'a2')
  assert.equal(text(await fs.read('/src/new.ts')), 'new+')
  assert.equal(await fs.stat('/README.md'), null)
  await assert.rejects(fs.read('/README.md'), code('ENOENT'))
  assert.deepEqual(await fs.list('/'), ['scripts', 'src'])
  assert.deepEqual(await fs.list('/src'), ['a.ts', 'lib', 'new.ts'])
  assert.deepEqual(Object.keys(run.overlay()).sort(), ['README.md', 'src/a.ts', 'src/new.ts'])
  assert.equal(run.overlay()['README.md'], null)
  assert.equal(text(await run.base.read('/src/a.ts')), 'a')
  assert.ok(await run.base.stat('/README.md'))
  // A new file system on the same state, as after a restart, shows the same tree.
  assert.equal(text(await run.fs().read('/src/new.ts')), 'new+')
  // A new file that goes away again leaves no entry.
  await fs.remove('/src/new.ts')
  assert.equal(run.overlay()['src/new.ts'], undefined)
})

test('directories behave as on disk: a write needs its parent, and a directory must be empty before its removal', async () => {
  const fs = setup().fs()
  await assert.rejects(fs.write('/docs/guide.md', bytes('x')), code('ENOENT'))
  await fs.mkdir('/docs')
  await assert.rejects(fs.mkdir('/docs'), code('EEXIST'))
  assert.deepEqual(await fs.list('/docs'), [])
  await fs.write('/docs/guide.md', bytes('x'))
  await assert.rejects(fs.remove('/src/lib'), code('ENOTEMPTY'))
  await fs.remove('/src/lib/b.ts')
  assert.deepEqual(await fs.list('/src/lib'), [])
  await fs.remove('/src/lib')
  assert.equal(await fs.stat('/src/lib'), null)
  await assert.rejects(fs.list('/src/lib'), code('ENOENT'))
  await assert.rejects(fs.list('/src/a.ts'), code('ENOTDIR'))
  await assert.rejects(fs.write('/src', bytes('x')), code('EISDIR'))
})

test('a rename moves files and directories, and keeps the mode', async () => {
  const run = setup()
  const fs = run.fs()
  await fs.chmod?.('/scripts/run.sh', 0o755)
  await fs.rename('/scripts/run.sh', '/scripts/start.sh')
  assert.equal((await fs.stat('/scripts/start.sh'))?.mode, 0o755)
  await fs.rename('/src', '/lib')
  assert.deepEqual(await fs.list('/'), ['README.md', 'lib', 'scripts'])
  assert.deepEqual(await fs.list('/lib'), ['a.ts', 'lib'])
  assert.equal(text(await fs.read('/lib/lib/b.ts')), 'b')
  assert.equal(await fs.stat('/src/a.ts'), null)
  assert.equal(run.overlay()['src/lib/b.ts'], null)
})

test('the shell of a workspace works on an overlay, and the rails of a scope apply to it', async () => {
  const run = setup()
  const scoped = allowFiles(guard(run.fs()), (path) => path.startsWith('src/'))
  const workspace = await createWorkspace({ repo: scoped, review: {} })
  const shell = (command: string) => workspace.run({ command, cwd: '/repo', timeout_ms: 10_000 } as never, new AbortController().signal)
  await shell("printf 'c' > src/c.ts && sed -i 's/a/A/' src/a.ts && cat src/a.ts src/c.ts > /tmp/out.txt")
  assert.equal(text(await run.fs().read('/src/a.ts')), 'A')
  assert.equal(text(await run.fs().read('/src/c.ts')), 'c')
  await shell("printf 'x' > README.md")
  assert.equal(text(await run.fs().read('/README.md')), 'readme')
  assert.deepEqual(Object.keys(run.overlay()).sort(), ['src/a.ts', 'src/c.ts'])
})

test('the union of sibling overlays names each path in two of them, and an overlay applies onto a copy of its base', async () => {
  const run = setup()
  const fs = run.fs()
  await fs.write('/src/a.ts', bytes('a2'))
  await fs.remove('/src/lib/b.ts')
  await fs.mkdir('/docs')
  await fs.write('/docs/guide.md', bytes('guide'))
  const first = run.overlay()
  const second: Overlay = { 'src/a.ts': null, 'scripts/x.sh': first['docs/guide.md']! }
  assert.deepEqual(unionOverlays([first, second]).conflicts, ['src/a.ts'])
  assert.deepEqual(unionOverlays([first, { 'scripts/x.sh': first['docs/guide.md']! }]).conflicts, [])

  const copy = MemoryFileSystem.create({ files: { '/README.md': 'readme', '/src/a.ts': 'a', '/src/lib/b.ts': 'b', '/scripts/run.sh': 'echo run' } })
  await applyOverlay(copy, first, run.store)
  assert.equal(text(await copy.read('/src/a.ts')), 'a2')
  assert.equal(text(await copy.read('/docs/guide.md')), 'guide')
  assert.equal(await copy.stat('/src/lib/b.ts'), null)
})

test('an overlay diff marks the lines that the overlay adds, and the static rules of a profile read it', async () => {
  const base = MemoryFileSystem.create({ files: { '/src/A.sol': 'pragma solidity 0.8.28;\nimport {B} from "./B.sol";\ncontract A {}\n' } })
  const store = memoryData()
  const entry = async (value: string) => ({ blob: await store.put(bytes(value)), mode: 0o644, size: value.length })
  const overlay: Overlay = {
    'src/A.sol': await entry('contract A {}\npragma solidity 0.8.28;\nimport "./C.sol";\nimport {B} from "./B.sol";\n'),
    'src/New.sol': await entry('pragma solidity ^0.8.0;\n'),
    'src/Old.sol': null,
  }
  const diff = await overlayDiff(base, overlay, store)
  assert.equal(
    diff,
    [
      'diff --git a/src/A.sol b/src/A.sol',
      '--- a/src/A.sol',
      '+++ b/src/A.sol',
      '@@ -1 +1,4 @@',
      ' contract A {}',
      ' pragma solidity 0.8.28;',
      '+import "./C.sol";',
      ' import {B} from "./B.sol";',
      'diff --git a/src/New.sol b/src/New.sol',
      '--- a/src/New.sol',
      '+++ b/src/New.sol',
      '@@ -1 +1,1 @@',
      '+pragma solidity ^0.8.0;',
      '',
    ].join('\n'),
  )
  assert.deepEqual(addedLines(['a', 'b', 'a'], ['a', 'a', 'a', 'c']), [false, false, true, true])
  const solidity = profiles.filter((profile) => profile.id === 'solidity')
  assert.deepEqual(
    staticFindings(diff, ['src/A.sol', 'src/New.sol'], solidity).map((finding) => [finding.location, finding.title]),
    [
      ['src/A.sol:3', 'Use a named import'],
      ['src/New.sol:1', 'Pin the pragma to the version in foundry.toml'],
    ],
  )
})
