import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, linkSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { exchange } from '../src/node/exchange.ts'
import { optimize } from '../src/node/optimize.ts'
import { processTempDir } from './support/temp.ts'

test('NanoCLIMB receives only the screen and starter, and only bytes return to the original evaluator', async () => {
  const dir = processTempDir('climb-')
  const repo = join(dir, 'project')
  const share = join(dir, 'external')
  await optimize(['init', repo])
  writeFileSync(join(repo, 'confirm.json'), JSON.stringify({ secret: 'private-holdout' }))
  const config = join(repo, 'optimize.json')
  const plan = JSON.parse(readFileSync(config, 'utf8'))
  plan.agent = { model: 'claude-opus-5-5', screens: 2 }
  writeFileSync(config, JSON.stringify(plan))
  const info = JSON.parse(await exchange(['export', repo, share, '--json']))
  assert.ok(info.init.includes('--min'))
  assert.deepEqual(readdirSync(share).sort(), ['artifact.txt', 'eval.mjs', 'screen.mjs'])
  const score = () => JSON.parse(execFileSync(process.execPath, ['eval.mjs'], { cwd: share, encoding: 'utf8' })).score
  const baseline = score()
  const candidate = join(share, 'artifact.txt')
  const improved = '{"workers":8,"chunk":1}'
  writeFileSync(candidate, improved)
  const actual = score()
  assert.ok(actual < baseline)
  writeFileSync(join(share, 'eval.mjs'), 'throw Error("never execute the external evaluator")')
  writeFileSync(join(share, 'score.json'), '{"score":-100000}')
  const imported = JSON.parse(await exchange(['import', repo, candidate, '--json']))
  assert.equal(imported.baseline, baseline)
  assert.equal(imported.score, actual)
  assert.equal(imported.attempts, 1)
  assert.equal(imported.usage.calls, 0)
  assert.equal(imported.finalists[0].checks, 2)
  assert.ok(imported.verified)
  await assert.rejects(exchange(['import', repo, candidate]), /unused project/)
  const copy = join(dir, 'result')
  await optimize(['export', repo, copy])
  assert.equal(readFileSync(copy, 'utf8'), improved)
  writeFileSync(join(repo, '.sophon', 'import.json'), JSON.stringify(['changed']))
  await assert.rejects(optimize(['resume', repo]), /changed/)
})

test('an invalid batch does not consume the project or invoke a worker', async () => {
  const dir = processTempDir('climb-batch-')
  const repo = join(dir, 'unspent')
  await optimize(['init', repo])
  const candidate = join(repo, 'artifact.txt')
  await assert.rejects(exchange(['export', repo, join(repo, 'public')]), /outside/)
  const link = join(dir, 'link')
  symlinkSync(candidate, link)
  await assert.rejects(exchange(['import', repo, link]), /regular file/)
  await assert.rejects(exchange(['import', repo, candidate, candidate]), /distinct/)
  const files = Array.from({ length: 13 }, (_, i) => {
    const file = join(dir, 'candidate-' + i)
    writeFileSync(file, String(i))
    return file
  })
  await assert.rejects(exchange(['import', repo, ...files]), /budget/)
  assert.equal(existsSync(join(repo, '.sophon')), false)
  writeFileSync(join(repo, 'confirm.json'), '[]')
  linkSync(join(repo, 'confirm.json'), join(repo, 'screen.json'))
  await assert.rejects(exchange(['export', repo, join(dir, 'external')]), /linked public/)
})
