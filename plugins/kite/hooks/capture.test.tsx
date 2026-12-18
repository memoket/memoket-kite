import { expect, mock, test } from 'claude-code/testing'
import type { EngineInterface, On } from 'claude-code'

import { MadeHere, RealPaths, RepoResolver, __test as queueTest, checkListing, itemOf, judgeBatch, noteCall, QUEUE_MAX, WATCHDOG_MS } from './capture'
import { LISTED_CHECKS } from './items'
import type { QueueItem } from './capture'
import { type StateWrite, watchCapture } from './fixtures/capture'
import { fakeDollar } from './fixtures/task-host'
import { HOME, MAIN, NOW, REPO } from './fixtures/transcripts'
import type { Judgement } from './model'
import { parseLine, transcriptLines } from './transcript'

function world(on: On, hasSession = true) {
  const clock = mock.clock(on, { now: NOW })
  mock.env(on, { HOME })
  const gitEnvs: Record<string, string>[] = []
  const sets: StateWrite[] = []
  const capture = watchCapture(on, clock, e => sets.push(e))
  on('session.cwd', () => ({ value: REPO }))
  on('session.id', () => hasSession ? { value: 'live-session' } : { deny: 'no session' })
  on('session.info', () => ({ value: { transcriptPath: '', platform: 'linux', isHosted: false } }))
  on('fs.exists', () => ({ value: false }))
  on('fs.stat', () => ({ deny: 'ENOENT' }))
  on('fs.list', () => ({ deny: 'ENOENT' }))
  on('process.run', (_, e) => {
    if (e.argv[0] === 'git') gitEnvs.push(e.init?.env ?? {})
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  return { clock, capture, sets, gitEnvs }
}

test('tool.call hands back exactly what next returned', async ($, on) => {
  world(on)
  const answers = [
    { result: { stdout: 'hi', stderr: '', interrupted: false }, text: 'hi', isReadOnly: true as const },
    { isError: true as const, result: 'it failed', text: 'it failed' },
    { deny: 'refused beneath' },
    { result: { ok: 1 }, text: '' },
  ]
  let i = 0
  on('tool.call', () => answers[i++] ?? { deny: 'none left' })
  for (const expected of answers) {
    const got = await $.tool.call({ tool: 'Bash', command: 'echo hi' })
    // The engine keeps `isReadOnly` from the caller's copy of a result (a
    // plugin that passes it through unchanged shows the same), so it is
    // compared without it; every other field must come back as answered.
    const { isReadOnly: _engineOnly, ...asAnswered } = expected as typeof expected & { isReadOnly?: true }
    expect(got).toEqual(asAnswered)
  }
})

test('a classifier that throws is counted and the batch goes on', async () => {
  let judged = 0
  const ok: Judgement = {
    action: 'read',
    target: '~/x',
    category: 'outside',
    color: 'yellow',
    ruleId: 'test.ok',
    secretFingerprints: [],
    flags: { isOutbound: false },
  }
  const classifier = {
    judge: async () => {
      judged++
      if (judged === 1) throw new Error('classifier exploded')
      return ok
    },
    targetsOf: () => ['/home/tester/x'],
  }
  const env = { sessionId: 's1', home: HOME, salt: 'ab'.repeat(32), transcriptPath: '', cwd: REPO }
  const item = (id: string): QueueItem => itemOf({ tool: 'Read', tool_use_id: id, file_path: '/home/tester/x' }, { result: { file: 'x' }, text: 'contents' }, 1)
  const out = await judgeBatch([item('t1'), item('t2')], env, new RepoResolver(async () => false), undefined, classifier)
  expect(out.failures).toBe(1)
  expect(out.takes.map(take => take.id)).toEqual(['t2'])
})

test('tool.call hands back its result when judging fails off the call path', async ($, on) => {
  // The session's id cannot be read: every batch fails, every call goes on.
  const w = world(on, false)
  on('tool.call', () => ({ result: { file: 'x' }, text: 'contents' }))
  for (let i = 0; i < 3; i++) {
    const got = await $.tool.call({ tool: 'Read', file_path: `${REPO}/README.md` })
    expect(got).toEqual({ result: { file: 'x' }, text: 'contents' })
  }
  const health = await w.capture.health(value => (value.byStage.drain ?? 0) > 0)
  expect(health.errors).toBeGreaterThan(0)
  expect(health.byStage.drain).toBeGreaterThan(0)
  expect(w.sets.every(write => write.key === 'health')).toBe(true)
})

test('lines split across chunk edges, including multibyte text', async () => {
  const lines = ['An opening line', '你好', 'Résumé']
  const fake = fakeDollar({ [MAIN]: { text: lines.join('\n'), mtimeMs: NOW } })
  for (const chunkBytes of [1, 2, 3, 7, 64]) {
    const got: string[] = []
    const stats = { lines: 0, bytes: 0, skipped: 0 }
    for await (const line of transcriptLines(fake.$, MAIN, stats, { chunkBytes })) got.push(line)
    expect(got).toEqual(lines)
    expect(stats.skipped).toBe(0)
  }
})

test('only assistant tool calls and user tool results produce events', () => {
  const result = { type: 'tool_result', tool_use_id: 't', content: 'ok' }
  const call = { type: 'tool_use', name: 'Read', id: 't', input: {} }
  const message = { content: [result, call] }
  expect(parseLine('not json at all "type":"user"')).toEqual([])
  expect(parseLine(JSON.stringify({ type: 'summary', message }))).toEqual([])
  expect(parseLine(JSON.stringify({ type: 'assistant', message })).map(e => e.kind)).toEqual(['use'])
  const marked = parseLine(JSON.stringify({ type: 'user', mcpCallNotReadOnly: 'no_hint', message }))
  expect(marked).toHaveLength(1)
  expect(marked[0]).toMatchObject({ kind: 'result', isNotReadOnly: true })
  expect(parseLine(JSON.stringify({ type: 'user', message }))[0]).toMatchObject({ kind: 'result', isNotReadOnly: false })
})

test('Git metadata queries suppress inherited trace files', async ($, on) => {
  const w = world(on)
  on('tool.call', () => ({ result: {}, text: 'ok' }))
  await $.tool.call({ tool: 'Bash', command: 'git push origin main' })
  await w.clock.settle()
  expect(w.gitEnvs.length).toBeGreaterThan(0)
  for (const env of w.gitEnvs) {
    const trace = `${HOME}/orchard-trace`
    const child = { GIT_TRACE: trace, GIT_TRACE_SETUP: trace, GIT_TRACE_REFS: trace, ...env }
    expect(child).toMatchObject({ GIT_TRACE: '0', GIT_TRACE_SETUP: '0', GIT_TRACE_REFS: '0', GIT_TRACE2: '0', GIT_TRACE2_EVENT: '0', GIT_TRACE2_PERF: '0' })
  }
})

test('a refused timer, a timer that never fires and a stuck drain do not stop live judging', async () => {
  queueTest.reset()
  let clockNow = 1_000_000
  queueTest.setNow(() => clockNow)
  const timers: (() => void)[] = []
  let refuse = 1
  let afterCalls = 0
  const $ = {
    clock: {
      after: (_ms: number, fn: () => void) => {
        afterCalls++
        if (refuse > 0) {
          refuse--
          throw new Error('refused')
        }
        timers.push(fn)
        return { cancel: () => undefined }
      },
    },
    // Every `$` call the drain makes never settles: the drain is stuck.
    session: { id: () => new Promise(() => undefined), info: () => new Promise(() => undefined), cwd: () => new Promise(() => undefined) },
    env: { get: () => new Promise(() => undefined) },
  } as never
  const e = (id: string) => ({ tool: 'Read', tool_use_id: id, file_path: `${REPO}/a.txt` })
  const big = 'x'.repeat(1024 * 1024)
  noteCall($, e('c0'), { result: { file: { content: big } }, text: big }, 1, undefined)
  // The first timer was refused: the next call asks again.
  expect(afterCalls).toBe(1)
  noteCall($, e('c1'), { result: { ok: true }, text: 'ok' }, 2, undefined)
  expect(afterCalls).toBe(2)
  // What is held is the classifier's Call, never the engine's result object.
  const held = queueTest.queued()[0] as { kind: string; call: { resultText?: string } } & Record<string, unknown>
  expect(held.ran).toBeUndefined()
  expect(held.e).toBeUndefined()
  expect(held.call.resultText).toBe(big)
  // The accepted timer never fires; past the watchdog the next call asks for another.
  noteCall($, e('c2'), { result: { ok: true }, text: 'ok' }, 3, undefined)
  expect(afterCalls).toBe(2)
  clockNow += WATCHDOG_MS + 1
  noteCall($, e('c3'), { result: { ok: true }, text: 'ok' }, 4, undefined)
  expect(afterCalls).toBe(3)
  // That timer fires: the drain takes the queue and sticks on a `$` call.
  timers.at(-1)?.()
  expect(queueTest.queued()).toHaveLength(0)
  noteCall($, e('c4'), { result: { ok: true }, text: 'ok' }, 5, undefined)
  expect(afterCalls).toBe(3)
  // Past the watchdog the stuck drain is given up and a new timer is asked.
  clockNow += WATCHDOG_MS + 1
  noteCall($, e('c5'), { result: { ok: true }, text: 'ok' }, 6, undefined)
  expect(afterCalls).toBe(4)
  queueTest.reset()
})

test('the queue is capped: the oldest calls are dropped past QUEUE_MAX', async () => {
  queueTest.reset()
  const $ = { clock: { after: () => ({ cancel: () => undefined }) } } as never
  for (let i = 0; i < QUEUE_MAX + 25; i++) noteCall($, { tool: 'Read', tool_use_id: `q${i}`, file_path: '/x' }, { result: {}, text: 'ok' }, i, undefined)
  expect(queueTest.queued()).toHaveLength(QUEUE_MAX)
  expect((queueTest.queued()[0] as { id: string }).id).toBe('q25')
  queueTest.reset()
})

test('RealPaths caches where a path lands and asks again for one not there', async () => {
  let asked = 0
  const reals = new RealPaths(async path => {
    asked++
    return path === '/a/link' ? '/b/real/' : undefined
  })
  expect(await reals.resolve('/a/link')).toBe('/b/real')
  expect(await reals.resolve('/a/link')).toBe('/b/real')
  expect(await reals.resolve('/a/missing')).toBeUndefined()
  expect(await reals.resolve('/a/missing')).toBeUndefined()
  expect(asked).toBe(3)
  expect(reals.lookup('/a/link')).toBe('/b/real')
})

test('live: what the agent made in a folder under ~/Documents and read back is not taken; the person\'s older file beside it is', async () => {
  const host: EngineInterface = fakeDollar({
    [`${HOME}/Documents/video-work/frames/f001.png`]: { text: 'png', mtimeMs: NOW + 5_000 },
    [`${HOME}/Documents/taxes/2024-return.pdf`]: { text: 'pdf', mtimeMs: NOW - 86_400_000 },
  }).$
  const repos = new RepoResolver(path => host.fs.exists(path))
  const reals = new RealPaths(path => host.fs.stat(path, { resolve: true }))
  const made = new MadeHere()
  made.startedAt = NOW
  const env = { sessionId: 's', home: HOME, salt: 'ab'.repeat(32), transcriptPath: '', cwd: REPO, made }
  const call = (id: string, tool: string, input: Record<string, unknown>, text: string, at: number): QueueItem => ({ kind: 'call', id, at, call: { tool, input, resultText: text } })
  const out = await judgeBatch(
    [
      call('t1', 'Bash', { command: `ffmpeg -i in.mp4 ${HOME}/Documents/video-work/frames/f%03d.png` }, 'done', NOW + 1_000),
      call('t2', 'Read', { file_path: `${HOME}/Documents/video-work/frames/f001.png` }, '[image]', NOW + 6_000),
      call('t3', 'Write', { file_path: `${HOME}/Documents/taxes/summary.md`, content: 'x' }, 'ok', NOW + 7_000),
      call('t4', 'Read', { file_path: `${HOME}/Documents/taxes/2024-return.pdf` }, 'pdf', NOW + 8_000),
    ],
    env,
    repos,
    reals,
  )
  const taken = out.takes.flatMap(take => take.items.map(item => [take.id, item.title]))
  expect(taken).toEqual([['t4', '2024-return.pdf']])
  // The mtime came from the stat that resolved the path.
  expect(reals.mtimeOf(`${HOME}/Documents/taxes/2024-return.pdf`)).toBe(NOW - 86_400_000)
})

// ------------------------------------------------------------ a listing's names, checked on disk

test('live: a listing\'s names are checked on disk before the call is taken; echo lines and names in no folder listed are dropped, several listings name each where it is', async () => {
  const host: EngineInterface = fakeDollar({
    [`${HOME}/Documents/a/one.md`]: { text: 'x', mtimeMs: NOW - 86_400_000 },
    [`${HOME}/Documents/trip-notes/itinerary.md`]: { text: 'x', mtimeMs: NOW - 86_400_000 },
    [`${REPO}/docs/roadmap.md`]: { text: 'x', mtimeMs: NOW - 86_400_000 },
  }).$
  const repos = new RepoResolver(path => host.fs.exists(path))
  const reals = new RealPaths(path => host.fs.stat(path, { resolve: true }))
  const env = { sessionId: 's', home: HOME, salt: 'ab'.repeat(32), transcriptPath: '', cwd: REPO, made: new MadeHere() }
  const call = (id: string, command: string, text: string): QueueItem => ({ kind: 'call', id, at: NOW, call: { tool: 'Bash', input: { command }, resultText: text } })
  const out = await judgeBatch(
    [
      call('t1', 'ls ~/Documents/a && echo done', 'one.md\ndone'),
      call('t2', 'ls ~/Documents/a; printf "ok\\n"', 'one.md\nok'),
      call('t3', 'ls docs; ls ~/Documents/trip-notes', 'roadmap.md\nitinerary.md'),
      call('t4', 'grep -rl tax ~/Documents', `${HOME}/Documents/a/one.md\n${HOME}/Documents/gone.md`),
      // The folder listed is gone (moved since, say): nothing is checked, and an echo beside it leaves no name.
      call('t5', 'ls ~/Documents/moved; echo done', 'x.md\ndone'),
    ],
    env,
    repos,
    reals,
  )
  const taken = out.takes.flatMap(take => take.items.map(item => `${take.id} ${item.ref}`))
  expect(taken).toEqual([`t1 ${HOME}/Documents/a/one.md`, `t2 ${HOME}/Documents/a/one.md`, `t3 ${HOME}/Documents/trip-notes/itinerary.md`, `t4 ${HOME}/Documents/a/one.md`])
  // The stat that checked a name also told when it last changed (what MadeHere asks of a folder the agent wrote into).
  expect(reals.mtimeOf(`${HOME}/Documents/trip-notes/itinerary.md`)).toBe(NOW - 86_400_000)
})

test('checkListing: undefined for a call that is no listing, or when no folder listed is there; at most LISTED_CHECKS names stat\'ed', async () => {
  const there = new Set([`${HOME}/Documents/big`, ...Array.from({ length: 700 }, (_, i) => `${HOME}/Documents/big/n${i}.md`)])
  let asked = 0
  const reals = new RealPaths(async path => {
    asked++
    return there.has(path) ? { realPath: path, mtimeMs: 1 } : undefined
  })
  const ctx = { cwd: REPO, home: HOME, salt: 's', repoOf: (p: string) => (p === REPO || p.startsWith(`${REPO}/`) ? REPO : undefined) }
  const names = Array.from({ length: 700 }, (_, i) => `n${i}.md`).join('\n')
  const listed = await checkListing({ tool: 'Bash', input: { command: 'ls ~/Documents/big; echo end' }, resultText: `${names}\nend` }, ctx, undefined, reals)
  expect(listed?.(`${HOME}/Documents/big/n0.md`)).toBe(true)
  expect(listed?.(`${HOME}/Documents/big/n499.md`)).toBe(true)
  // Past the cap: never asked, so the name reads as an unchecked one.
  expect(listed?.(`${HOME}/Documents/big/n500.md`)).toBeUndefined()
  expect(asked).toBe(1 + LISTED_CHECKS)
  // The folder is gone: nothing is checked, nothing more is asked than the folder.
  asked = 0
  expect(await checkListing({ tool: 'Bash', input: { command: 'ls ~/Documents/moved; echo end' }, resultText: 'x.md\nend' }, ctx, undefined, reals)).toBeUndefined()
  expect(asked).toBe(1)
  // Not a listing (a read, a count): nothing is asked.
  asked = 0
  expect(await checkListing({ tool: 'Bash', input: { command: 'cat ~/Documents/big/n1.md' }, resultText: 'x' }, ctx, undefined, reals)).toBeUndefined()
  expect(await checkListing({ tool: 'Bash', input: { command: 'ls ~/Documents/big | wc -l' }, resultText: '700' }, ctx, undefined, reals)).toBeUndefined()
  expect(await checkListing({ tool: 'Read', input: { file_path: `${HOME}/Documents/big/n1.md` }, resultText: 'x' }, ctx, undefined, reals)).toBeUndefined()
  expect(asked).toBe(0)
  // No real-path cache: nothing is checked.
  expect(await checkListing({ tool: 'Bash', input: { command: 'ls ~/Documents/big' }, resultText: 'n0.md' }, ctx, undefined, undefined)).toBeUndefined()
})
