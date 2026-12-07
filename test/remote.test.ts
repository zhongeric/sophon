import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { InboxItem, InboxKind } from '../src/cloudflare/inbox.ts'
import type { StatusReport } from '../src/core/live-status.ts'
import {
  inboxChanges,
  inboxOutcome,
  inboxParts,
  inboxSummary,
  parseEvery,
  parseRepo,
  parseTarget,
  pruneOutcome,
  remoteRequest,
  resumeOutcome,
  watchInbox,
  type WatchIo,
} from '../src/node/remote.ts'

test('a PR or an issue is owner/repo#number or its GitHub URL', () => {
  assert.deepEqual(parseTarget('acme/app#7'), { owner: 'acme', pr: 7, repo: 'app' })
  assert.deepEqual(parseTarget('https://github.com/acme/my.app/pull/12/'), { owner: 'acme', pr: 12, repo: 'my.app' })
  assert.deepEqual(parseTarget('https://github.com/acme/app/issues/5'), { owner: 'acme', pr: 5, repo: 'app' })
  assert.throws(() => parseTarget('acme/app'), /not owner\/repo#123/)
})

test('resume exits 0 when the run woke', () => {
  const body = JSON.stringify({ reason: 'woke the paused run', resumed: true, state: 'paused' })
  assert.deepEqual(resumeOutcome(body), { code: 0, text: 'resumed: latest run was paused: woke the paused run' })
})

test('resume exits 1 and prints the state and the reason when the run did not wake', () => {
  const body = JSON.stringify({ reason: 'the run is running now', resumed: false, state: 'running' })
  assert.deepEqual(resumeOutcome(body), { code: 1, text: 'not resumed: latest run is running: the run is running now' })
})

test('resume exits 1 and prints none when the PR has no run', () => {
  const body = JSON.stringify({ reason: 'the PR has no run. Start a run first', resumed: false, state: null })
  assert.deepEqual(resumeOutcome(body), { code: 1, text: 'not resumed: latest run is none: the PR has no run. Start a run first' })
})

test('resume exits 1 and prints the raw text when the body has no boolean resumed', () => {
  for (const body of ['{"reason":"x","resumed":"yes","state":null}', '{"reason":"x","state":null}', 'null', 'not json'])
    assert.deepEqual(resumeOutcome(body), { code: 1, text: body })
})

test('resume prints the raw text and takes the exit code from resumed when the state or the reason is missing', () => {
  assert.deepEqual(resumeOutcome('{"resumed":true}'), { code: 0, text: '{"resumed":true}' })
  assert.deepEqual(resumeOutcome('{"resumed":false}'), { code: 1, text: '{"resumed":false}' })
  assert.deepEqual(resumeOutcome('{"reason":"x","resumed":true,"state":3}'), { code: 0, text: '{"reason":"x","resumed":true,"state":3}' })
})

test('a prune target is owner/repo or its GitHub URL', () => {
  assert.deepEqual(parseRepo('acme/app'), { owner: 'acme', repo: 'app' })
  assert.deepEqual(parseRepo('https://github.com/acme/my.app/'), { owner: 'acme', repo: 'my.app' })
  assert.deepEqual(parseRepo('https://github.com/acme/app.git'), { owner: 'acme', repo: 'app' })
  assert.throws(() => parseRepo('acme/app#7'), /not owner\/repo or a GitHub repository URL/)
})

test('prune prints each deleted, kept and failed branch, and exits 0 also with failed deletes', () => {
  const body = JSON.stringify({
    deleted: [{ name: 'factory/pr-7-1', rule: 'merged' }],
    failed: [{ name: 'factory/dev-add', reason: 'HTTP 403: protected' }],
    kept: [{ name: 'factory/pr-8-1', reason: 'open PR' }],
  })
  assert.deepEqual(pruneOutcome({ ok: true, text: body }), {
    code: 0,
    text: ['deleted factory/pr-7-1 (merged)', 'kept factory/pr-8-1: open PR', 'failed factory/dev-add: HTTP 403: protected'].join('\n'),
  })
  assert.deepEqual(pruneOutcome({ ok: true, text: '{"deleted":[],"kept":[],"failed":[]}' }), { code: 0, text: 'no factory/* branches' })
})

test('prune exits 1 and prints the raw text when the route fails or the body is not the prune result', () => {
  assert.deepEqual(pruneOutcome({ ok: false, text: 'unauthorized' }), { code: 1, text: 'unauthorized' })
  for (const text of [
    'not json',
    'null',
    '{"deleted":[],"kept":[]}',
    '{"deleted":[1],"kept":[],"failed":[]}',
    '{"deleted":[{}],"kept":[],"failed":[]}',
    '{"deleted":[{"name":"factory/a","rule":"kept"}],"kept":[],"failed":[]}',
    '{"deleted":[],"kept":[{"name":7,"reason":"open PR"}],"failed":[]}',
    '{"deleted":[],"kept":[],"failed":[{"name":"factory/a"}]}',
  ])
    assert.deepEqual(pruneOutcome({ ok: true, text }), { code: 1, text })
})

test('research posts the base, the parallel count and the budget to the research route of the issue', () => {
  const request = remoteRequest('research', 'acme/app#45', { base: 'main', budget: '12.5', parallel: '3' })
  assert.deepEqual(request, { body: '{"base":"main","parallel":3,"budget":12.5}', method: 'POST', path: '/research/acme/app/45' })
  assert.deepEqual(JSON.parse(remoteRequest('research', 'https://github.com/acme/app/issues/45', {}).body ?? ''), {})
})

test('research refuses --hotfix, --spec, --full and --ship', () => {
  for (const flag of ['hotfix', 'spec', 'full', 'ship'] as const)
    assert.throws(() => remoteRequest('research', 'acme/app#45', { [flag]: true }), { message: `research does not take --${flag}`, name: 'StopError' })
})

test('research refuses a --parallel of 0 and one that is not a number', () => {
  for (const parallel of ['0', 'two']) assert.throws(() => remoteRequest('research', 'acme/app#45', { parallel }), /--parallel must be an integer of 1 or more/)
})

test('only start, develop and research take --budget', () => {
  assert.throws(() => remoteRequest('status', 'acme/app#45', { budget: '5' }), /only start, develop and research take --budget/)
  assert.equal(JSON.parse(remoteRequest('develop', 'acme/app#45', { budget: '5' }).body ?? '').budget, 5)
  assert.equal(JSON.parse(remoteRequest('start', 'acme/app#7', { budget: '5' }).body ?? '').budget, 5)
})

test('the other commands keep their requests', () => {
  assert.deepEqual(remoteRequest('develop', 'acme/app#45', { base: 'dev', hotfix: true, parallel: '2' }), {
    body: '{"base":"dev","full":false,"hotfix":true,"spec":false,"parallel":2}',
    method: 'POST',
    path: '/develop/acme/app/45',
  })
  assert.equal(JSON.parse(remoteRequest('develop', 'acme/app#45', { spec: true }).body ?? '').spec, true)
  assert.deepEqual(remoteRequest('start', 'acme/app#7', { ship: true }), { body: '{"full":false,"ship":true}', method: 'POST', path: '/runs/acme/app/7' })
  assert.deepEqual(remoteRequest('status', 'acme/app#7', {}), { method: 'GET', path: '/runs/acme/app/7' })
  assert.deepEqual(remoteRequest('report', 'acme/app#7', {}), { method: 'GET', path: '/runs/acme/app/7/report' })
  assert.deepEqual(remoteRequest('resume', 'acme/app#7', {}), { method: 'POST', path: '/runs/acme/app/7/resume' })
  assert.deepEqual(remoteRequest('prune', 'acme/app', {}), { method: 'POST', path: '/prune/acme/app' })
  assert.throws(() => remoteRequest('toString', 'acme/app#7', {}), /unknown command toString/)
})

test('inbox sends GET /inbox with no target, and refuses a target and --budget', () => {
  assert.deepEqual(remoteRequest('inbox', undefined, {}), { method: 'GET', path: '/inbox' })
  assert.throws(() => remoteRequest('inbox', 'acme/app#7', {}), { message: /inbox takes no target/, name: 'StopError' })
  assert.throws(() => remoteRequest('inbox', undefined, { budget: '5' }), /only start, develop and research take --budget/)
  assert.throws(() => remoteRequest('status', undefined, {}), { message: /^status needs a target/, name: 'StopError' })
  assert.throws(() => remoteRequest('status', undefined, {}), { message: /status needs a target/, name: 'StopError' })
})

test('inbox prints one line for each item and each skipped entry', () => {
  const body = JSON.stringify({
    items: [
      { cause: 'the questions intake wait for your /answer', kind: 'question', link: 'https://github.com/acme/app/issues/5#issuecomment-1', number: 5, repository: 'acme/app' },
      { cause: 'PR #10 is ready and waits for your merge', kind: 'ready', link: '', number: 9, repository: 'acme/app' },
    ],
    skipped: [{ reason: 'HTTP 500', what: 'installation 1' }],
  })
  assert.deepEqual(inboxOutcome({ ok: true, text: body }), {
    code: 0,
    text: [
      'question acme/app#5: the questions intake wait for your /answer https://github.com/acme/app/issues/5#issuecomment-1',
      'ready acme/app#9: PR #10 is ready and waits for your merge',
      'skipped installation 1: HTTP 500',
    ].join('\n'),
  })
})

test('inbox prints that nothing waits for you when both lists are empty', () => {
  assert.deepEqual(inboxOutcome({ ok: true, text: '{"items":[],"skipped":[]}' }), { code: 0, text: 'nothing waits for you' })
})

test('inbox exits 1 and prints the raw text when the route fails or the body is not the inbox', () => {
  const text = 'the inbox needs the GitHub App: GITHUB_APP_ID is not set'
  assert.deepEqual(inboxOutcome({ ok: false, text }), { code: 1, text })
  for (const body of [
    'not json',
    'null',
    '[]',
    '{"items":[]}',
    '{"items":[null],"skipped":[]}',
    '{"items":[{"kind":"other","repository":"acme/app","number":5,"cause":"x","link":""}],"skipped":[]}',
    '{"items":[{"kind":"error","repository":"acme/app","number":"5","cause":"x","link":""}],"skipped":[]}',
    '{"items":[{"kind":"error","repository":"acme/app","number":5,"cause":"x"}],"skipped":[]}',
    '{"items":[],"skipped":[{"what":"installation 1"}]}',
  ]) {
    assert.deepEqual(inboxOutcome({ ok: true, text: body }), { code: 1, text: body })
    assert.deepEqual(inboxOutcome({ ok: true, text: body }, { json: true }), { code: 1, text: body })
  }
  assert.deepEqual(inboxOutcome({ ok: false, text }, { json: true }), { code: 1, text })
})

const item = (kind: InboxKind, number: number, cause = `cause ${String(number)}`, repository = 'acme/app'): InboxItem => ({ cause, kind, link: `https://github.com/${repository}/issues/${String(number)}`, number, repository })

test('inbox --json prints the inbox as one JSON line with only the fields of each entry, and exits 0', () => {
  const body = JSON.stringify({ extra: 1, items: [{ ...item('ready', 9), state: 'x' }], skipped: [{ reason: 'HTTP 500', what: 'installation 1', more: true }] })
  const outcome = inboxOutcome({ ok: true, text: body }, { json: true })
  assert.equal(outcome.code, 0)
  assert.ok(!outcome.text.includes('\n'))
  assert.deepEqual(JSON.parse(outcome.text), { items: [item('ready', 9)], skipped: [{ what: 'installation 1', reason: 'HTTP 500' }] })
  assert.deepEqual(inboxOutcome({ ok: true, text: '{"items":[],"skipped":[]}' }, { json: true }), { code: 0, text: '{"items":[],"skipped":[]}' })
})

test('only inbox takes --json, and only watch takes --every of 10 seconds or more', () => {
  assert.throws(() => remoteRequest('status', 'acme/app#7', { json: true }), { message: 'only inbox takes --json', name: 'StopError' })
  assert.throws(() => remoteRequest('inbox', undefined, { every: '30' }), { message: 'only watch takes --every', name: 'StopError' })
  assert.deepEqual(remoteRequest('watch', undefined, { every: '30' }), { method: 'GET', path: '/inbox' })
  assert.throws(() => remoteRequest('watch', 'acme/app#7', {}), { message: /watch takes no target/, name: 'StopError' })
  for (const every of ['9', 'soon', '1.5']) assert.throws(() => remoteRequest('watch', undefined, { every }), /--every must be an integer of 10 or more seconds/)
  assert.equal(parseEvery(undefined), 60)
  assert.equal(parseEvery('10'), 10)
})

test('the watch counts the items of each kind in the run report', () => {
  const inbox = { items: [item('ready', 1), item('question', 2), item('ready', 3), item('error', 4), item('error', 5)], skipped: [] }
  assert.deepEqual(inboxSummary(inbox), { message: '5 items wait for you: 1 question, 2 errors, 2 ready', state: 'working' })
  assert.deepEqual(inboxSummary({ items: [item('failed', 1)], skipped: [{ reason: 'HTTP 500', what: 'installation 1' }] }), {
    message: '1 item waits for you: 1 failed (1 skipped)',
    state: 'working',
  })
  assert.deepEqual(inboxSummary({ items: [], skipped: [] }), { message: 'nothing waits for you', state: 'working' })
})

test('the watch shows each issue or PR as a part with the state of its kind', () => {
  const inbox = { items: [item('question', 1), item('blocked', 2), item('failed', 3), item('error', 4), item('ready', 5, 'PR #6 is ready', 'big-org/a#repo')], skipped: [] }
  const reports = [...inboxParts(inbox)].map(([id, part]) => [id, part.report])
  assert.deepEqual(reports, [
    ['acme-app-1', { kind: 'question', message: 'question: cause 1', state: 'blocked', title: 'acme/app#1' }],
    ['acme-app-3', { message: 'failed: cause 3', state: 'error', title: 'acme/app#3' }],
    ['acme-app-2', { message: 'blocked: cause 2', state: 'blocked', title: 'acme/app#2' }],
    ['acme-app-4', { message: 'error: cause 4', state: 'error', title: 'acme/app#4' }],
    ['big-org-a-repo-5', { message: 'ready: PR #6 is ready', state: 'done', title: 'big-org/a#repo#5' }],
  ])
})

test('an issue or PR with more than one item shows its most urgent item and the count of the others', () => {
  const inbox = { items: [item('ready', 1, 'PR #2 is ready'), item('question', 1, 'batch a'), item('question', 1, 'batch b')], skipped: [] }
  assert.deepEqual([...inboxParts(inbox).values()].map((part) => part.report), [
    { kind: 'question', message: 'question: batch a (and 2 more)', state: 'blocked', title: 'acme/app#1' },
  ])
})

test('the diff of two inboxes gives the new, changed and removed parts with a line for each', () => {
  const before = { items: [item('question', 1), item('ready', 2), item('error', 3)], skipped: [] }
  const after = { items: [item('ready', 2), item('error', 3, 'a new cause'), item('failed', 4)], skipped: [] }
  assert.deepEqual(inboxChanges(before, after), [
    { id: 'acme-app-4', line: 'new acme/app#4: failed: cause 4 https://github.com/acme/app/issues/4', report: { message: 'failed: cause 4', state: 'error', title: 'acme/app#4' } },
    { id: 'acme-app-3', line: 'changed acme/app#3: error: a new cause https://github.com/acme/app/issues/3', report: { message: 'error: a new cause', state: 'error', title: 'acme/app#3' } },
    { id: 'acme-app-1', line: 'removed acme/app#1: question: cause 1 https://github.com/acme/app/issues/1', report: null },
  ])
  assert.deepEqual(inboxChanges(after, after), [])
})

test('the watch polls until the signal aborts, shows each change, and keeps the records when a poll fails', async () => {
  const controller = new AbortController()
  const body = (...items: object[]) => ({ ok: true, text: JSON.stringify({ items, skipped: [] }) })
  const responses: (() => { ok: boolean; text: string })[] = [
    () => body(item('question', 1), item('ready', 2)),
    () => {
      throw new TypeError('fetch failed')
    },
    () => ({ ok: false, text: 'HTTP 502\n<html>bad gateway</html>' }),
    () => body(item('ready', 2), item('error', 3)),
  ]
  const calls: [string, string | null, StatusReport | null][] = []
  const [printed, waits]: [string[], number[]] = [[], []]
  let polls = 0
  const io: WatchIo = {
    get: async () => responses[polls++]!(),
    now: () => new Date(Date.UTC(2026, 11, 7, 9, 0, polls)),
    print: (line) => printed.push(line),
    status: {
      end: (report) => calls.push(['end', null, report]),
      part: (id, report) => calls.push(['part', id, report]),
      run: (report) => calls.push(['run', null, report]),
    },
    wait: async (ms) => {
      waits.push(ms)
      if (waits.length === responses.length) controller.abort()
    },
  }
  await watchInbox(io, 30, controller.signal)
  assert.equal(polls, 4)
  assert.deepEqual(waits, [30_000, 30_000, 30_000, 30_000])
  assert.deepEqual(printed, [
    '2026-12-07T09:00:00.000Z the watch polls the inbox every 30 seconds',
    '2026-12-07T09:00:01.000Z new acme/app#1: question: cause 1 https://github.com/acme/app/issues/1',
    '2026-12-07T09:00:01.000Z new acme/app#2: ready: cause 2 https://github.com/acme/app/issues/2',
    '2026-12-07T09:00:02.000Z the poll failed: fetch failed',
    '2026-12-07T09:00:03.000Z the inbox failed: HTTP 502 <html>bad gateway</html>',
    '2026-12-07T09:00:04.000Z new acme/app#3: error: cause 3 https://github.com/acme/app/issues/3',
    '2026-12-07T09:00:04.000Z removed acme/app#1: question: cause 1 https://github.com/acme/app/issues/1',
  ])
  assert.deepEqual(calls, [
    ['part', 'acme-app-1', { kind: 'question', message: 'question: cause 1', state: 'blocked', title: 'acme/app#1' }],
    ['part', 'acme-app-2', { message: 'ready: cause 2', state: 'done', title: 'acme/app#2' }],
    ['run', null, { message: '2 items wait for you: 1 question, 1 ready', state: 'working' }],
    ['part', 'acme-app-3', { message: 'error: cause 3', state: 'error', title: 'acme/app#3' }],
    ['part', 'acme-app-1', null],
    ['run', null, { message: '2 items wait for you: 1 error, 1 ready', state: 'working' }],
    ['end', null, { message: 'the watch stopped', state: 'idle' }],
  ])
})

test('the watch stops without a line when the signal aborts during a poll', async () => {
  const controller = new AbortController()
  const printed: string[] = []
  const calls: string[] = []
  const io: WatchIo = {
    get: async () => {
      controller.abort()
      throw new Error('aborted')
    },
    now: () => new Date(0),
    print: (line) => printed.push(line),
    status: { end: () => calls.push('end'), part: () => calls.push('part'), run: () => calls.push('run') },
    wait: async () => assert.fail('no wait after the abort'),
  }
  await watchInbox(io, 60, controller.signal)
  assert.equal(printed.length, 1)
  assert.deepEqual(calls, ['end'])
})
