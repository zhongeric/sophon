import type { FileSystem } from 'nanocode-ts/bash'
import { cutOutput, isProtected, type RepoConfig } from './checks.ts'
import { failAt, nonEmptyString, object } from './config-fields.ts'
import type { Checker } from './platform.ts'
import { StopError } from './stop.ts'

/** A test supplied with the ask. Both revisions run the same source with the test command of the base. */
export type AcceptanceCase = { path: string; source: string; failText: string; passText: string }
export type BaseExpectation = 'fails' | 'passes'
export type AcceptanceResult = { phase: 'base' | 'candidate'; sha: string; ok: boolean; detail: string; command: string; exit: number | null }

export function parseAcceptance(value: unknown): AcceptanceCase {
  const fail = failAt('acceptance')
  const item = object(value, 'case', ['path', 'source', 'failText', 'passText'], fail)
  const path = nonEmptyString(item.path, 'path', fail)
  if (!path.split('/').every((part) => /^\w[\w .-]*$/.test(part))) fail('path', 'must be a relative test path with plain file names')
  const source = nonEmptyString(item.source, 'source', fail)
  const failText = nonEmptyString(item.failText, 'failText', fail).trim()
  const passText = nonEmptyString(item.passText, 'passText', fail).trim()
  if (/[\r\n]/.test(failText + passText) || failText === passText) fail('failText and passText', 'must be distinct single lines of test output')
  return { path, source, failText, passText }
}

export function checkAcceptanceConfig(item: AcceptanceCase, config: RepoConfig): void {
  if (!config.tests || !new RegExp(config.tests.pattern).test(item.path) || isProtected(config, item.path))
    throw new StopError(`acceptance file ${item.path} must match the base test pattern and be outside protected paths`)
}

/** Check each component before reading or writing the host's file. Existing files must match byte for byte. */
export async function acceptanceFile(tree: FileSystem.FileSystem, item: AcceptanceCase, install: boolean): Promise<string | null> {
  const parts = item.path.split('/')
  let path = ''
  for (const part of parts.slice(0, -1)) {
    path += `/${part}`
    const parent = await tree.lstat!(path)
    if (!parent && install) await tree.mkdir(path)
    else if (parent?.kind !== 'directory') return `${path} must be a directory`
  }
  path = `/${item.path}`
  const info = await tree.lstat!(path)
  const bytes = new TextEncoder().encode(item.source)
  if (!info && install) {
    await tree.write(path, bytes, false)
    return null
  }
  if (info?.kind !== 'file') return `${item.path} is missing or is not a regular file`
  const found = await tree.read(path)
  return bytes.length === found.length && bytes.every((byte, index) => byte === found[index]) ? null : `${item.path} differs from the frozen case`
}

/** Judge the output of the configured test runner. Setup errors, skips and unrelated failures cannot establish the baseline. */
export async function verifyAcceptance(item: AcceptanceCase, phase: AcceptanceResult['phase'], sha: string, runTests: NonNullable<Checker['tests']>, base: BaseExpectation = 'fails'): Promise<AcceptanceResult> {
  const results = await runTests([item.path])
  const result = results[0]
  const expectFailure = phase === 'base' && base === 'fails'
  const expected = expectFailure ? item.failText : item.passText
  const ran = results.length === 1 && (result?.name === 'tests' || result?.name === `test ${item.path}`)
  const failedTest = result?.status === 'fail' && result.exit_code !== null && result.exit_code > 0 && result.exit_code < 124
  const status = expectFailure ? failedTest : result?.status === 'pass' && result.exit_code === 0
  // TAP prefixes stdout lines with "# ". A source excerpt containing the marker does not count.
  const lines = result?.output.split('\n').map((line) => line.trim().replace(/^# /, '')) ?? []
  const opposite = expectFailure ? item.passText : item.failText
  const matched = lines.includes(expected) && !lines.includes(opposite)
  const ok = Boolean(ran && status && matched)
  const detail = ok ? expected : cutOutput(`Expected ${expectFailure ? 'failure' : 'pass'} with "${expected}". ${result?.name ?? 'No test ran'}: ${result?.output.trim() ?? ''}`, 1400)
  return { phase, sha, ok, detail, command: result?.command ?? '', exit: result?.exit_code ?? null }
}

/** Run in a checkout of the recorded SHA, away from the builders and the development branch. */
export async function checkRevision(item: AcceptanceCase, phase: AcceptanceResult['phase'], sha: string, tree: FileSystem.FileSystem, runTests: NonNullable<Checker['tests']>, base: BaseExpectation = 'fails'): Promise<AcceptanceResult> {
  const problem = await acceptanceFile(tree, item, phase === 'base')
  if (problem) return { phase, sha, ok: false, detail: problem, command: '', exit: null }
  return verifyAcceptance(item, phase, sha, runTests, base)
}

export function acceptanceLines(item: AcceptanceCase, results: AcceptanceResult[]): string[] {
  return [
    '## Acceptance case', '', `Test: \`${item.path}\``, '',
    ...results.flatMap((row) => [
      `- ${row.phase === 'base' ? 'Base' : 'Candidate'} \`${row.sha}\` — ${row.ok ? (row.phase === 'base' ? 'expected failure' : 'pass') : 'gate failed'}${row.command ? ` (exit ${row.exit ?? 'none'})` : ''}`,
      ...(row.command ? [`  Command: \`${row.command}\``] : []),
      '', ...row.detail.split('\n').map((line) => `      ${line}`), '',
    ]),
  ]
}
