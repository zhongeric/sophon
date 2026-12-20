import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { MemoryFileSystem } from 'nanocode-ts/bash'
import { swarm, type SwarmDeps } from '../src/core/workflows/swarm.ts'
import type { DraftPart, SwarmStack } from '../src/core/workflows/swarm/delivery.ts'
import { swarmLedger } from '../src/node/ledger.ts'
import { dirFiles, sqliteStore } from '../src/node/platform.ts'
import { localHost } from '../src/node/unit-objects.ts'
import { credentials, memoryChannel, module } from './support/fixture.ts'
import { memoryData } from './support/research.ts'
import { fakeServices } from './support/swarm-objects.ts'
import { fanoutScript, passingPool, scriptedTurns } from './support/swarm-script.ts'
import { tempDir } from './support/temp.ts'

test('a swarm with nested plans opens only checked drafts and recovers a partial stack from SQLite', async t => {
  const dir = tempDir(t, 'swarm-stack-integration-')
  const input = { ...fakeServices().input, delivery: 'stacked' as const, config: { stack: 'TypeScript', checks: { smoke: 'true' } } }
  const drafts: DraftPart[] = []
  let interrupted = false
  const resume = async () => {
    const ledger = swarmLedger(dir)
    const deps: SwarmDeps & { stack: SwarmStack } = {
      module, ledger, credentials, files: dirFiles(dir), guides: { read: () => '', mounts: {} },
      store: sqliteStore(join(dir, 'agents.sqlite'), join(dir, 'agents')),
      channel: memoryChannel().channel,
      base: MemoryFileSystem.create({ files: { '/README.md': '# Test\n' } }),
      blobs, jobs: passingPool, wakeMs: 0, turn: scriptedTurns(fanoutScript([3, 5], { files: true })),
      log() {}, objects: localHost({ ledger }),
      async deliver() { throw new Error('unexpected single PR') },
      stack: {
        prepare: async () => ({ target: input.base }),
        async publish(draft) {
          if (!interrupted && draft.previous) {
            interrupted = true
            throw new Error('simulated interruption')
          }
          drafts.push(draft)
          return { number: drafts.length, url: 'https://example.org/' + drafts.length, head: 'sha' + drafts.length }
        },
      },
    }
    try {
      return await swarm(input, deps)
    } finally {
      ledger.close()
    }
  }
  const blobs = memoryData()
  await assert.rejects(resume, /simulated interruption/)
  assert.equal(drafts.length, 1)
  const result = await resume()
  assert.equal(result.status, 'ready', result.report)
  assert.equal(result.pr?.number, 3)
  assert.match(result.report, /Drafts in order/)
  const manifest = JSON.parse(readFileSync(join(dir, 'swarm-delivery.json'), 'utf8')).manifest
  assert.equal(manifest.owners.length, 19)
  assert.deepEqual(manifest.parts.map((p: { checkedOwners: number }) => p.checkedOwners), [7, 13, 19])
  await resume()
  assert.equal(drafts.length, 3)
})

test('reviewed stacks pin the run and base, retain review receipts on resume and refuse missing reviewer output', async t => {
  const dir = tempDir(t, 'swarm-reviewed-stack-')
  const input = { ...fakeServices().input, delivery: 'stacked' as const, review: true, config: { stack: 'TypeScript', checks: { smoke: 'true' } } }
  const drafts: DraftPart[] = []
  const sessions: string[] = []
  const blobs = memoryData()
  let target = 'advanced'
  let interrupted = false
  const script = fanoutScript([2, 2], { files: true })
  const resume = async (baseRef = input.baseRef) => {
    const ledger = swarmLedger(dir)
    try {
      return await swarm({ ...input, baseRef }, {
        module, ledger, credentials, files: dirFiles(dir), guides: { read: () => '', mounts: {} },
        store: sqliteStore(join(dir, 'agents.sqlite'), join(dir, 'agents')),
        channel: memoryChannel().channel, base: MemoryFileSystem.create({ files: { '/README.md': '# Test\n' } }),
        blobs, jobs: passingPool, wakeMs: 0, log() {}, objects: localHost({ ledger }),
        turn: scriptedTurns(async turn => {
          if (!turn.id.startsWith('review.')) return script(turn)
          sessions.push(turn.id)
          await turn.call('submit_findings', { findings: [] })
        }),
        async deliver() { throw new Error('unexpected single PR') },
        stack: {
          prepare: async () => ({ target, jobs: passingPool }),
          async publish(draft) {
            if (draft.previous && !interrupted) {
              interrupted = true
              throw new Error('interrupted after one draft')
            }
            drafts.push(draft)
            return { number: drafts.length, url: 'https://example.org/' + drafts.length, head: 'sha' + drafts.length }
          },
        },
      })
    } finally {
      ledger.close()
    }
  }
  await assert.rejects(resume(), /reviewed base changed/)
  assert.equal(drafts.length, 0)
  target = input.base
  await assert.rejects(resume('another-branch'), /original run ID/)
  await assert.rejects(resume(), /interrupted after one draft/)
  const manifest = () => JSON.parse(readFileSync(join(dir, 'swarm-delivery.json'), 'utf8'))
  const saved = manifest()
  assert.match(saved.manifest.review, /^[0-9a-f]{64}$/)
  assert.equal(drafts.length, 1)
  assert.equal((await resume()).status, 'ready')
  assert.equal(manifest().sha256, saved.sha256)
  assert.equal(drafts.length, 2)
  assert.equal(sessions.length, 2)
  const ledger = swarmLedger(dir)
  ledger.put('output:' + sessions[0], undefined)
  ledger.close()
  await assert.rejects(resume(), /complete review evidence/)
  assert.equal(drafts.length, 2)
})
