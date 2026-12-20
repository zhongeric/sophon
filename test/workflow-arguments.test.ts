import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

for (const [name, field] of [['swarm', 'ask'], ['research', 'program']] as const) {
  test(name + ' rejects ambiguous input before opening a repository or a saved run', () => {
    const cli = fileURLToPath(new URL('../src/node/' + name + '.ts', import.meta.url))
    const refuse = (args: string[], message: RegExp) => {
      const child = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' })
      assert.equal(child.status, 2, child.stderr)
      assert.match(child.stderr, message)
    }
    refuse(['--' + field, 'change', '--' + field + '-file', 'missing'], /choose --/)
    refuse(['--run', 'missing', '--base', 'different'], /from the saved run/)
    if (name === 'swarm') refuse(['--delivery', 'other'], /single or stacked/)
  })
}
