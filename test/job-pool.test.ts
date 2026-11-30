import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { RepoConfig } from '../src/core/checks.ts'
import type { Overlay } from '../src/core/overlay.ts'
import { nodeJobPool } from '../src/node/job-pool.ts'
import { localMachine } from '../src/node/machine.ts'
import { memoryData } from './support/research.ts'

/** A repository with one commit, whose setup appends to an ignored log, so that a test can count the setups. */
function repository() {
  const repo = mkdtempSync(join(tmpdir(), 'factory-pool-'))
  const run = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
  run('init', '-q', '-b', 'main')
  writeFileSync(join(repo, 'README.md'), 'readme\n')
  writeFileSync(join(repo, '.gitignore'), 'setup.log\n')
  run('add', '.')
  run('-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'base')
  return { repo, base: run('rev-parse', 'HEAD') }
}

const config: RepoConfig = { stack: 'TypeScript', checks: {}, setup: 'echo ran >> setup.log' }

test('a job runs its commands on the base with its overlays, and the next job gets a clean base with the setup kept', async () => {
  const { repo, base } = repository()
  const store = memoryData()
  const entry = async (text: string, mode = 0o644) => {
    const bytes = new TextEncoder().encode(text)
    return { blob: await store.put(bytes), mode, size: bytes.length }
  }
  const overlay: Overlay = { 'README.md': null, 'src/new.txt': await entry('new\n'), 'run.sh': await entry('echo script\n', 0o755) }
  const pool = nodeJobPool({ base, config, dir: join(repo, '.slots'), machine: localMachine, repo, size: 1, store })

  const [first] = await pool.run([overlay], [{ command: 'cat src/new.txt && test ! -e README.md && ./run.sh', name: 'look' }])
  assert.equal(first?.status, 'pass', first?.output)
  assert.equal(first?.output, 'new\nscript\n')

  const [second] = await pool.run([], [{ command: 'test ! -e src/new.txt && test ! -e run.sh && cat README.md && wc -l < setup.log | tr -d " "', name: 'clean' }])
  assert.equal(second?.status, 'pass', second?.output)
  assert.equal(second?.output, 'readme\n1\n')
})

test('jobs share the slots of the pool, and a later layer wins over an earlier one', async () => {
  const { repo, base } = repository()
  const store = memoryData()
  const blob = async (text: string) => ({ blob: await store.put(new TextEncoder().encode(text)), mode: 0o644, size: text.length })
  const pool = nodeJobPool({ base, config, dir: join(repo, '.slots'), machine: localMachine, repo, size: 2, store })
  const results = await Promise.all(
    ['one', 'two', 'three'].map(async (name) => {
      const layers: Overlay[] = [{ 'name.txt': await blob('parent') }, { 'name.txt': await blob(name) }]
      return (await pool.run(layers, [{ command: 'cat name.txt', name }]))[0]!
    }),
  )
  assert.deepEqual(
    results.map((result) => result.output),
    ['one', 'two', 'three'],
  )
})

test('a transform gives the changes of its command to the listed files as an overlay, and refuses a symlink', async () => {
  const { repo, base } = repository()
  const store = memoryData()
  const text = (bytes: Uint8Array | null) => (bytes ? new TextDecoder().decode(bytes) : null)
  const layer: Overlay = { 'a.txt': { blob: await store.put(new TextEncoder().encode('a\n')), mode: 0o644, size: 2 } }
  const pool = nodeJobPool({ base, config, dir: join(repo, '.slots'), machine: localMachine, repo, size: 1, store })

  const command = 'echo b >> a.txt && rm README.md && printf "#!/bin/sh\n" > new.sh && chmod 755 new.sh && echo out > outside.txt && echo ran'
  const { result, overlay } = await pool.transform([layer], { name: 'script', command }, ['a.txt', 'README.md', '.gitignore', 'new.sh', 'never.txt'])
  assert.equal(result.status, 'pass', result.output)
  assert.equal(result.output, 'ran\n')
  assert.deepEqual(Object.keys(overlay).sort(), ['README.md', 'a.txt', 'new.sh'])
  assert.equal(overlay['README.md'], null)
  assert.equal(text(await store.get(overlay['a.txt']!.blob)), 'a\nb\n')
  assert.equal(overlay['new.sh']?.mode, 0o755)

  const failed = await pool.transform([], { name: 'script', command: 'echo half > a.txt && exit 3' }, ['a.txt'])
  assert.equal(failed.result.status, 'fail')
  assert.equal(text(await store.get(failed.overlay['a.txt']!.blob)), 'half\n')

  const linked = await pool.transform([], { name: 'script', command: 'ln -s /etc/hosts a.txt' }, ['a.txt'])
  assert.equal(linked.result.status, 'fail')
  assert.match(linked.result.output, /a\.txt is a symlink, and the output of a script must be a file/)
  assert.deepEqual(linked.overlay, {})
})
