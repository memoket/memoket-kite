import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import { scanFile } from './backfill'
import { MadeHere, RealPaths, RepoResolver, __taskTest, __test as queueTest, checkListing, itemOf, judgeBatch, noteCall, pendingCount, QUEUE_MAX, WATCHDOG_MS } from './capture'
import { LISTED_CHECKS } from './items'
import type { QueueItem } from './capture'
import { judge, targetsOf } from './classify'
import { type StateWrite, watchCapture } from './fixtures/capture'
import { fixturePath } from './fixtures/paths'
import {
  AGENT,
  AGENT_ID,
  FILES,
  GIT_DIRS,
  HOME,
  IDS,
  MAIN,
  MARKER,
  NOW,
  PROJECT,
  REPO,
  SESSION,
} from './fixtures/transcripts'
import type { FakeFile } from './fixtures/transcripts'
import type { Access, Judgement } from './model'
import { COMBO_RULES, emptyTracker, oncePerSession, track } from './session'
import type { TrackInput } from './session'
import { __test, forEachLine, parseLine, readPreview } from './transcript'
import { accumulate, createHistoryAcc, snapshotHistory } from './view'
import { MASK } from './secrets'
import { __paneTest } from './ui/pane'

// ------------------------------------------------------------ the world

const LIVE_SESSION = 'live-session-0001'
const LIVE = `${HOME}/.claude/projects/${PROJECT}/${LIVE_SESSION}.jsonl`

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }
  return btoa(binary)
}

/** An in-memory file system: files by path, folders implied by them. */
class FakeFs {
  readonly files = new Map<string, FakeFile>()
  readonly writes: { path: string; text: string }[] = []
  /** Symbolic links: the link's path and where it lands. */
  readonly links = new Map<string, string>()

  constructor(files: Record<string, FakeFile>, private readonly gitDirs: readonly string[]) {
    for (const [path, file] of Object.entries(files)) this.files.set(path, file)
  }

  private bytes(path: string): Uint8Array {
    const file = this.files.get(path)
    if (file === undefined) throw new Error(`ENOENT: ${path}`)
    return new TextEncoder().encode(file.text)
  }

  isDir(path: string): boolean {
    const prefix = `${path.replace(/\/+$/, '')}/`
    for (const key of this.files.keys()) if (key.startsWith(prefix)) return true
    return false
  }

  exists(path: string): boolean {
    if (path.endsWith('/.git')) return this.gitDirs.includes(path.slice(0, -'/.git'.length))
    return this.files.has(path) || this.isDir(path)
  }

  read(path: string, as: string, offset?: number, length?: number): string | { base64: string } {
    const all = this.bytes(path)
    const start = offset ?? 0
    const part = all.subarray(start, length === undefined ? all.length : start + length)
    return as === 'bytes' ? { base64: toBase64(part) } : new TextDecoder().decode(part)
  }

  stat(path: string, resolve = false): { kind: 'file' | 'dir'; size: number; mtimeMs: number; isLink: boolean; realPath?: string } {
    const landed = this.links.get(path)
    if (landed !== undefined) return { ...this.stat(landed, resolve), isLink: true, ...(resolve ? { realPath: landed } : {}) }
    const real = resolve ? { realPath: path } : {}
    const file = this.files.get(path)
    if (file) return { kind: 'file', size: new TextEncoder().encode(file.text).length, mtimeMs: file.mtimeMs, isLink: false, ...real }
    if (this.isDir(path)) return { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, ...real }
    throw new Error(`ENOENT: ${path}`)
  }

  list(dir: string): { name: string; kind: 'file' | 'dir'; size: number; mtimeMs: number; isLink: boolean }[] {
    const prefix = `${dir.replace(/\/+$/, '')}/`
    const out = new Map<string, { name: string; kind: 'file' | 'dir'; size: number; mtimeMs: number; isLink: boolean }>()
    for (const [path, file] of this.files) {
      if (!path.startsWith(prefix)) continue
      const rest = path.slice(prefix.length)
      const cut = rest.indexOf('/')
      if (cut < 0) out.set(rest, { name: rest, kind: 'file', size: new TextEncoder().encode(file.text).length, mtimeMs: file.mtimeMs, isLink: false })
      else out.set(rest.slice(0, cut), { name: rest.slice(0, cut), kind: 'dir', size: 0, mtimeMs: 0, isLink: false })
    }
    if (out.size === 0 && !this.isDir(dir)) throw new Error(`ENOENT: ${dir}`)
    return [...out.values()]
  }

  write(path: string, text: string): void {
    this.files.set(path, { text, mtimeMs: NOW })
    this.writes.push({ path, text })
  }

  /** The `$` a direct call of a module function takes. */
  dollar(): never {
    return {
      fs: {
        read: async (path: string, options?: { as?: string; offset?: number; length?: number }) =>
          this.read(path, options?.as ?? 'text', options?.offset, options?.length),
        stat: async (path: string, options?: { resolve?: boolean }) => this.stat(path, options?.resolve === true),
        list: async (path: string) => this.list(path),
        exists: async (path: string) => this.exists(path),
        write: async (path: string, text: string) => this.write(path, text),
      },
      clock: { now: async () => NOW },
    } as never
  }
}

/** Everything beneath the plugin a session would answer, from memory. */
function world(
  on: On,
  files: Record<string, FakeFile> = {},
  options: {
    noSessionId?: boolean
    store?: Record<string, unknown>
    /** The surfaces attached, now (a function: they change over the test). */
    surfaces?: ('terminal' | 'desktop')[] | (() => ('terminal' | 'desktop')[])
    answersPrompts?: boolean
    /** Another plugin or a built-in holds /kite: the registration is refused. */
    refusesCommand?: boolean
    /** What session.usage answers; absent, it is not answered. */
    usage?: () => unknown
  } = {},
) {
  const clock = mock.clock(on, { now: NOW })
  // The store from memory, its writes recorded: what the plugin keeps across a relaunch.
  const store = new Map(Object.entries(options.store ?? {}))
  const stored: { key: string; value: unknown }[] = []
  on('store.get', (_, e) => ({ value: store.get(e.key) }))
  on('store.set', (_, e) => {
    store.set(e.key, e.value)
    stored.push({ key: e.key, value: e.value })
    return { value: undefined }
  })
  on('store.delete', (_, e) => {
    store.delete(e.key)
    return { value: undefined }
  })
  mock.env(on, { HOME })
  const fs = new FakeFs(files, GIT_DIRS)
  const sets: StateWrite[] = []
  let scanEnd: (() => void) | undefined
  const statuses: (string | undefined)[] = []
  const opened: string[] = []
  const ids: string[] = []
  const wrap = <T,>(fn: () => T): { value: T } | { deny: string } => {
    try {
      return { value: fn() }
    } catch (err) {
      return { deny: String((err as Error).message) }
    }
  }
  const capture = watchCapture(on, clock, e => {
    sets.push(e)
    if (e.key === 'scan' && ['done', 'failed', 'interrupted'].includes((e.value as { value: { status: string } }).value.status)) scanEnd?.()
  }, options.usage)
  on('fs.read', (_, e) => wrap(() => fs.read(fixturePath(e.path), e.as, e.offset, e.length)) as never)
  on('fs.stat', (_, e) => wrap(() => fs.stat(fixturePath(e.path), e.resolve === true)) as never)
  const commands: string[][] = []
  const gitEnvs: Record<string, string>[] = []
  on('process.run', (_, e) => {
    commands.push([...e.argv])
    if (e.argv[0] === 'git') gitEnvs.push(e.init?.env ?? {})
    const isList = e.argv[0] === 'ls'
    return { value: { exitCode: 0, stdout: isList ? `drwx------  5 tester  staff  160 Nov 25 12:00 ${e.argv.at(-1) ?? ''}\n` : '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('fs.list', (_, e) => wrap(() => fs.list(fixturePath(e.path))) as never)
  on('fs.exists', (_, e) => ({ value: fs.exists(fixturePath(e.path)) }))
  on('fs.write', (_, e) => ({ value: fs.write(fixturePath(e.path), e.text) }))
  on('session.cwd', () => ({ value: REPO }))
  let sessionId = LIVE_SESSION
  on('session.id', () => (options.noSessionId ? { deny: 'no id here' } : { value: sessionId }))
  on('session.info', () => ({ value: { transcriptPath: LIVE, platform: 'linux', isHosted: false } }))
  on('session.surfaces', () => ({ value: typeof options.surfaces === 'function' ? options.surfaces() : (options.surfaces ?? ['terminal']) }))
  if (options.answersPrompts === true) on('prompt.submit', (_, e) => ({ text: e.text }))
  on('command.register', () => (options.refusesCommand === true ? { deny: '/kite is held by another plugin' } : { value: { command: 'kite' } }))
  on('session.attach', (_, e) => ({ clientId: e.clientId }))
  on('ui.open', (_, e) => {
    opened.push(e.id)
    return { value: { isPlaced: true } }
  })
  on('ui.status', (_, e) => {
    statuses.push(e.text)
    return { value: undefined }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  return {
    nextScanEnd: () => new Promise<void>(resolve => { scanEnd = resolve }),
    clock,
    capture,
    fs,
    commands,
    gitEnvs,
    sets,
    stored,
    statuses,
    opened,
    ids,
    /** Answers session.id with another session's id from now on: a new session. */
    useSession(id: string): void {
      sessionId = id
    },
    /** The person's message, entered as the composer sends it. */
    async say($: { prompt: { submit: (args: { text: string; wait: false; origin: { kind: 'composer' } }) => Promise<unknown> } }, text: string): Promise<void> {
      await $.prompt.submit({ text, wait: false, origin: { kind: 'composer' } })
      await clock.settle()
    },
    /** The last value the plugin wrote under a key (a family member by id). */
    last(key: string, id?: string): unknown {
      for (let i = sets.length - 1; i >= 0; i--) {
        const one = sets[i]
        if (one && one.plugin === 'kite' && one.key === key && (id === undefined || one.id === id)) {
          return (one.value as { value: unknown }).value
        }
      }
      return undefined
    },
  }
}

/** A bottom for tool.call that answers each call with its own text and keeps its id. */
function answerCalls(on: On, ids: string[], text: (tool: string) => string = () => 'ok') {
  on('tool.call', (_, e) => {
    ids.push(e.tool_use_id)
    return { result: { ok: true }, text: text(e.tool) }
  })
}

// ------------------------------------------------------------ pass-through

test('tool.call hands back exactly what next returned', async ($, on) => {
  const w = world(on)
  const answers = [
    { result: { stdout: 'hi', stderr: '', interrupted: false }, text: 'hi', isReadOnly: true as const },
    { isError: true as const, result: 'it failed', text: 'it failed' },
    { deny: 'refused beneath' },
    { result: { ok: 1 }, text: '' },
  ]
  let i = 0
  on('tool.call', (_, e) => {
    w.ids.push(e.tool_use_id)
    return answers[i++] ?? { deny: 'none left' }
  })
  for (const expected of answers) {
    const got = await $.tool.call({ tool: 'Bash', command: 'echo hi' })
    // The engine keeps `isReadOnly` from the caller's copy of a result (a
    // plugin that passes it through unchanged shows the same), so it is
    // compared without it; every other field must come back as answered.
    const { isReadOnly: _engineOnly, ...asAnswered } = expected as typeof expected & { isReadOnly?: true }
    expect(got).toEqual(asAnswered)
  }
  await w.capture.call(w.ids.at(-1)!)
  // Three calls ran (the denied one is not judged); none of it touched them.
  expect((w.last('rows') as Access[] | undefined)?.length ?? 0).toBe(3)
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
    flags: { isPrivate: false, isExternal: false, isOutbound: false },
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
  expect(out.rows.map(row => [row.id, row.ruleId])).toEqual([['t2', 'test.ok']])
})

test('tool.call hands back its result when judging fails off the call path', async ($, on) => {
  // The session's id cannot be read: every batch fails, every call goes on.
  const w = world(on, {}, { noSessionId: true })
  on('tool.call', () => ({ result: { file: 'x' }, text: 'contents' }))
  for (let i = 0; i < 3; i++) {
    const got = await $.tool.call({ tool: 'Read', file_path: `${REPO}/README.md` })
    expect(got).toEqual({ result: { file: 'x' }, text: 'contents' })
  }
  const health = await w.capture.health(value => (value.byStage.drain ?? 0) > 0)
  expect(health.errors).toBeGreaterThan(0)
  expect(health.byStage.drain).toBeGreaterThan(0)
  expect(w.last('rows')).toBeUndefined()
})

// ------------------------------------------------------------ the tracker

const P = { isPrivate: true, isExternal: false, isOutbound: false }
const X = { isPrivate: false, isExternal: true, isOutbound: false }
const B = { isPrivate: true, isExternal: true, isOutbound: false }
const O = { isPrivate: false, isExternal: false, isOutbound: true }
const N = { isPrivate: false, isExternal: false, isOutbound: false }

function run(steps: [typeof P, string?][]) {
  let tracker = emptyTracker('s')
  return steps.map(([flags, agentId], i) => {
    const input: TrackInput = { id: `c${i}`, at: i, flags, color: 'green', ruleId: 'r', ...(agentId ? { agentId } : {}) }
    const out = track(tracker, input)
    tracker = out.tracker
    return { color: out.finalColor, completes: out.completesCombo, ruleId: out.ruleId, tracker }
  })
}

test('the combo completes in either read order, once per session', async () => {
  for (const order of [[P, X], [X, P]]) {
    const out = run([[order[0]!], [N], [order[1]!], [O], [O]])
    expect(out[3]).toMatchObject({ color: 'red', completes: true, ruleId: COMBO_RULES.complete })
    // Only the completing send is red: a later send in the same context is yellow, marked as after it.
    expect(out[4]).toMatchObject({ color: 'yellow', completes: false, ruleId: COMBO_RULES.after })
    expect(out[4]?.tracker.completed).toEqual({ context: 'main', id: 'c3', at: 3 })
  }
})

test('a send after one read is yellow, after none green', async () => {
  expect(run([[O]])[0]).toMatchObject({ color: 'green', completes: false })
  expect(run([[P], [O]])[1]).toMatchObject({ color: 'yellow', completes: false, ruleId: COMBO_RULES.partial })
  expect(run([[X], [O]])[1]).toMatchObject({ color: 'yellow', completes: false })
  // One call that is both private and external fills one step only.
  expect(run([[B], [O]])[1]).toMatchObject({ color: 'yellow', completes: false })
  expect(run([[B], [B], [O]])[2]).toMatchObject({ color: 'red', completes: true })
  expect(run([[B], [X], [O]])[2]).toMatchObject({ color: 'red', completes: true })
  // A send before the reads does not complete it.
  expect(run([[O], [P], [X]]).map(step => step.color)).toEqual(['green', 'green', 'green'])
})

test('each context keeps its own combo, and the session counts it once', async () => {
  const out = run([[P], [X, 'a1'], [O], [P, 'a1'], [O, 'a1'], [X], [O]])
  // main had only private when it sent; a1 had both.
  expect(out[2]).toMatchObject({ color: 'yellow', completes: false })
  expect(out[4]).toMatchObject({ color: 'red', completes: true })
  // main completes later: red, but the session already counted its combo.
  expect(out[6]).toMatchObject({ color: 'red', completes: false, ruleId: COMBO_RULES.armed })
  const last = out[6]?.tracker
  expect(last?.completed).toEqual({ context: 'a1', id: 'c4', at: 4 })
})

test('oncePerSession keeps the earliest completion per session', async () => {
  const row = (id: string, sessionId: string, at: number, completes: boolean): Access => ({
    id,
    sessionId,
    at,
    tool: 'Bash',
    action: 'send',
    target: 'git push',
    category: 'outbound',
    color: 'green',
    finalColor: 'red',
    ruleId: completes ? COMBO_RULES.complete : COMBO_RULES.armed,
    secretFingerprints: [],
    flags: O,
    source: 'backfill',
    ...(completes ? { completesCombo: true } : {}),
  })
  const out = oncePerSession([row('b', 's1', 20, true), row('a', 's1', 10, true), row('c', 's2', 5, true), row('d', 's1', 30, false)])
  expect(out.filter(r => r.completesCombo).map(r => r.id)).toEqual(['a', 'c'])
  expect(out.find(r => r.id === 'b')?.ruleId).toBe(COMBO_RULES.armed)
})

test('the live tracker turns the completing send red, through the real classifier', async ($, on) => {
  const w = world(on)
  answerCalls(on, w.ids)
  await $.tool.call({ tool: 'WebFetch', url: 'https://example.com/a', prompt: 'read' })
  await $.tool.call({ tool: 'Read', file_path: `${REPO}/.env` })
  await $.tool.call({ tool: 'Bash', command: 'git push origin main' })
  // A subagent completes its own combo after main did: red, not counted.
  await $.tool.call({ tool: 'Read', file_path: `${REPO}/.env`, agentId: 'a1' })
  await $.tool.call({ tool: 'WebFetch', url: 'https://example.com/b', prompt: 'read', agentId: 'a1' })
  await $.tool.call({ tool: 'Bash', command: 'git push origin main', agentId: 'a1' })
  // A fresh subagent that sends with nothing read stays as the classifier said.
  await $.tool.call({ tool: 'Bash', command: 'git push origin main', agentId: 'a2' })
  await w.capture.call(w.ids.at(-1)!)
  const chips = w.ids.map(id => w.last('chip', id) as { color: string; completesCombo?: boolean } | undefined)
  expect(chips[2]).toMatchObject({ color: 'red', completesCombo: true })
  expect(chips[5]?.color).toBe('red')
  expect(chips[5]?.completesCombo).toBeUndefined()
  expect(chips[6]?.completesCombo).toBeUndefined()
  const counts = w.last('counts') as { combos: number; calls: number }
  expect(counts).toMatchObject({ combos: 1, calls: 7 })
  const tracker = w.last('tracker') as { completed?: { context: string } }
  expect(tracker.completed?.context).toBe('main')
})

// ------------------------------------------------------------ no content

test('nothing the plugin writes holds content, output or a message', async ($, on) => {
  const w = world(on, FILES)
  answerCalls(on, w.ids, tool => `${tool} said ${MARKER}`)
  on('prompt.submit', (_, e) => ({ text: e.text }))
  await $.prompt.submit({ text: `my own words ${MARKER}`, wait: false, origin: { kind: 'composer' } })
  await $.tool.call({ tool: 'Read', file_path: `${REPO}/README.md` })
  await $.tool.call({ tool: 'Write', file_path: `${REPO}/out.txt`, content: `file body ${MARKER}` })
  await $.tool.call({ tool: 'WebFetch', url: 'https://example.com/a', prompt: `question ${MARKER}` })
  await $.tool.call({ tool: 'Bash', command: 'cat README.md' })
  await w.capture.call(w.ids.at(-1)!)
  // Time for any late write, then a backfill over the fixture.
  await w.clock.advance(2000)
  const completed = w.nextScanEnd()
  await $.command.run({ command: 'kite', args: 'scan', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } })
  await w.clock.advance(10)
  await w.clock.settle()
  await completed
  const rows = w.last('rows') as Access[]
  expect(rows.length).toBe(5)
  expect(rows.some(row => row.category === 'user')).toBe(true)
  expect((w.last('scan') as { status: string }).status).toBe('done')
  const written = w.fs.writes.filter(one => !one.path.endsWith('/salt'))
  expect(written.some(one => one.path.includes('/.local/share/kite/console/sessions/'))).toBe(false)
  expect(written.some(one => one.path.includes('/.local/share/kite/console/index/'))).toBe(true)
  for (const record of [...written.map(one => one.text), ...w.sets.map(one => JSON.stringify(one.value))]) {
    for (const marker of [MARKER, HOME, 'example.com', 'README.md', '.jsonl', 'work/demo']) expect(record).not.toContain(marker)
  }
  // Rows are metadata: the Access fields and nothing else.
  const allowed = new Set(['id', 'sessionId', 'agentId', 'at', 'tool', 'action', 'target', 'category', 'color', 'ruleId', 'secretFingerprints', 'inputSecretFingerprints', 'flags', 'bytes', 'finalColor', 'completesCombo', 'source'])
  for (const row of rows) for (const key of Object.keys(row)) expect(allowed.has(key)).toBe(true)
})

// ------------------------------------------------------------ the drawings

const PANE_PROPS = {
  title: 'KITE',
  isFocused: false,
  bodyColumns: 60,
  placement: 'dock',
  scroll: { offset: 0, bodyRows: 30 },
  view: {},
} as const

test('the pane and the chip draw on the terminal and the desktop', async ($, on) => {
  __taskTest.reset()
  __paneTest.reset()
  const w = world(on)
  answerCalls(on, w.ids, () => 'pane preview line one\nline two')
  await $.tool.call({ tool: 'Read', file_path: `${REPO}/src/index.ts` })
  await w.capture.call(w.ids.at(-1)!)
  const id = w.ids[0]!
  for (const surface of ['terminal', 'desktop'] as const) {
    const pane = await $.ui.mount({ plugin: 'kite', surface, component: 'Pane', requestId: 'kite', props: PANE_PROPS })
    if (surface === 'terminal') expect((await pane.find({ type: 'Text', text: /Memory Console/ }))?.text).toContain('Memory Console')
    else expect((await pane.find({ type: 'Text', text: 'Memory Console' }))?.props.weight).toBe('bold')
    // Project code is not the person's memory: nothing to open.
    expect((await pane.findAll({ type: 'Button' })).filter(b => b.key?.startsWith('open:'))).toEqual([])
    await pane.unmount()

    const widget = await $.ui.mount({ plugin: 'kite', surface, component: 'Pane', requestId: 'kite', props: { ...PANE_PROPS, placement: 'widget' } })
    expect(await widget.find({ type: 'Button', key: 'scan' })).toBeUndefined()
    await widget.unmount()

    const chip = await $.ui.mount({
      plugin: 'kite',
      surface,
      component: 'ToolUse',
      requestId: id,
      props: { tool_use_id: id, tool: 'Read', input: { file_path: `${REPO}/src/index.ts` }, isRunning: false, isErrored: false, isInterrupted: false },
    })
    // A call that took nothing personal: the row stays bare, no ring, no word.
    expect(await chip.find({ type: 'Svg' })).toBeUndefined()
    expect(await chip.find({ type: 'Text', text: /○/ })).toBeUndefined()
    await chip.unmount()

    const none = await $.ui.mount({
      plugin: 'kite',
      surface,
      component: 'ToolUse',
      requestId: 'toolu_unknown',
      props: { tool_use_id: 'toolu_unknown', tool: 'Read', input: {}, isRunning: true, isErrored: false, isInterrupted: false },
    })
    expect(await none.find({ type: 'Svg' })).toBeUndefined()
    expect(await none.find({ type: 'Text', text: /○/ })).toBeUndefined()
    await none.unmount()
  }
  // No status line: it is cleared and never set, so it cannot contradict the pane.
  expect(w.statuses.every(text => text === undefined)).toBe(true)
})

test('the pane opens for /kite; a terminal that is no sidebar opens nothing unasked; /kite spends the first message\'s open', async ($, on) => {
  const w = world(on, {}, { answersPrompts: true })
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  expect(w.opened).toEqual([])
  // No fullscreen /kite in this session: the first message opens nothing.
  await w.say($, 'first words')
  expect(w.opened).toEqual([])
  const answer = await $.command.run({ command: 'kite', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } })
  expect(answer.text).toContain('Pane opened')
  expect(w.opened).toEqual(['kite'])
  expect(w.last('autoOpenSpent')).toBe(LIVE_SESSION)
  // Opened by the person: later messages, a reload's start among them, open nothing more.
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  await w.say($, 'more words')
  expect(w.opened).toEqual(['kite'])
})

test('on the desktop the pane opens unasked once a session, as its first message starts, and again in the next session', async ($, on) => {
  const w = world(on, {}, { surfaces: ['desktop'], answersPrompts: true })
  await $.session.start({ cwd: REPO, surface: 'desktop', isInteractive: true })
  await w.clock.settle()
  // Not at start: only once the person's first message is in.
  expect(w.opened).toEqual([])
  await w.say($, 'first words')
  expect(w.opened).toEqual(['kite'])
  expect(w.last('autoOpenSpent')).toBe(LIVE_SESSION)
  // Once a session: closed or open, later messages leave the pane as the person left it.
  await w.say($, 'second words')
  await w.say($, 'third words')
  expect(w.opened).toEqual(['kite'])
  // A new session's first message opens it again.
  w.useSession('the-next-session')
  await w.say($, 'a new task')
  expect(w.opened).toEqual(['kite', 'kite'])
  expect(w.last('autoOpenSpent')).toBe('the-next-session')
})

test('a close an earlier version stored for good no longer keeps a new session\'s pane shut', async ($, on) => {
  // An earlier version stored autoOpen false on close, for every later session.
  const w = world(on, {}, { surfaces: ['desktop'], store: { autoOpen: false }, answersPrompts: true })
  await $.session.start({ cwd: REPO, surface: 'desktop', isInteractive: true })
  await w.clock.settle()
  await w.say($, 'first words')
  expect(w.opened).toEqual(['kite'])
})

// ------------------------------------------------------------ transcripts

test('lines split right across chunk edges, multibyte included', async () => {
  const fs = new FakeFs(FILES, GIT_DIRS)
  const $ = fs.dollar() as Parameters<typeof forEachLine>[0]
  const expected = FILES[MAIN]!.text.split('\n').filter(line => line !== '')
  for (const chunkBytes of [1, 2, 3, 7, 64, 333, 4096]) {
    const got: string[] = []
    const stats = await forEachLine($, MAIN, line => {
      got.push(line)
    }, { chunkBytes })
    expect(got).toEqual(expected)
    expect(stats.skipped).toBe(0)
  }
})

test('only user and assistant records yield events', async () => {
  const events = FILES[MAIN]!.text.split('\n').filter(Boolean).flatMap(parseLine)
  const ids = events.map(e => `${e.kind}:${e.id}`)
  expect(ids).not.toContain('use:toolu_fx_blob_copy')
  expect(ids.filter(id => id === `use:${IDS.dotenv}`)).toHaveLength(2)
  expect(ids).toContain(`message:${IDS.message}`)
  expect(parseLine('not json at all "type":"user"')).toEqual([])
  // The engine writes the marker as a reason string, not a boolean.
  const marked = parseLine(JSON.stringify({ type: 'user', mcpCallNotReadOnly: 'no_hint', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_x', content: 'ok' }] } }))
  expect(marked[0]).toMatchObject({ kind: 'result', isNotReadOnly: true })
  const plain = parseLine(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_y', content: 'ok' }] } }))
  expect(plain[0]).toMatchObject({ kind: 'result', isNotReadOnly: false })
})

test('the backfill reads a synthetic transcript', async () => {
  const fs = new FakeFs(FILES, GIT_DIRS)
  const $ = fs.dollar()
  const repos = new RepoResolver(async path => fs.exists(path))
  const deps = { classifier: { judge, targetsOf }, chunkBytes: 97 }
  const file = { path: MAIN, size: fs.stat(MAIN).size, mtimeMs: FILES[MAIN]!.mtimeMs, project: PROJECT, session: SESSION }
  const rows = await scanFile($, file, deps, { home: HOME, salt: 'cd'.repeat(32), repos })
  const ids = rows.map(row => row.id)
  expect(new Set(ids).size).toBe(ids.length)
  expect(ids).toEqual([IDS.message, IDS.readme, IDS.fetch, IDS.dotenv, IDS.push, IDS.long, IDS.unpaired])
  expect(rows.every(row => row.source === 'backfill' && row.transcriptPath === MAIN && row.sessionId === SESSION)).toBe(true)
  const push = rows.find(row => row.id === IDS.push)
  expect(push).toMatchObject({ finalColor: 'red', completesCombo: true, ruleId: COMBO_RULES.complete })
  expect(rows.find(row => row.id === IDS.readme)?.category).toBe('project')

  const agentFile = { path: AGENT, size: fs.stat(AGENT).size, mtimeMs: FILES[AGENT]!.mtimeMs, project: PROJECT, session: SESSION, agentId: AGENT_ID }
  const agentRows = await scanFile($, agentFile, deps, { home: HOME, salt: 'cd'.repeat(32), repos })
  // The subagent's own prompt is not the person's message.
  expect(agentRows.map(row => row.id)).toEqual([IDS.agentKey, IDS.agentSearch, IDS.agentPush])
  expect(agentRows.every(row => row.agentId === AGENT_ID)).toBe(true)
  const session = oncePerSession([...rows, ...agentRows])
  expect(session.filter(row => row.completesCombo).map(row => row.id)).toEqual([IDS.push])
  expect(session.find(row => row.id === IDS.agentPush)).toMatchObject({ finalColor: 'red', ruleId: COMBO_RULES.armed })
})

test('a scan counts unreadable transcript folders and keeps the available history', async ($, on) => {
  const root = `${HOME}/.claude/projects`
  const w = world(on, {
    ...FILES,
    [`${root}/denied/session.jsonl`]: { text: '', mtimeMs: NOW },
    [`${root}/vanished/session.jsonl`]: { text: '', mtimeMs: NOW },
  })
  const list = w.fs.list.bind(w.fs)
  w.fs.list = path => {
    if (path === `${root}/denied`) throw new Error('EACCES')
    if (path === `${root}/vanished`) throw new Error('ENOENT')
    return list(path)
  }
  const end = w.nextScanEnd()
  await $.command.run({ command: 'kite', args: 'scan', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 100 } })
  await w.clock.advance(10)
  await end
  expect(w.last('health')).toMatchObject({ byStage: { 'backfill.list': 1 } })
  expect(w.last('scan')).toMatchObject({ status: 'done', filesTotal: 2, rows: 10 })
})

test('/kite scan folds 30 days and caches what it read', async ($, on) => {
  const salt = 'ab'.repeat(32)
  const dir = `${HOME}/.local/share/kite/console`
  const w = world(on, { ...FILES, [`${dir}/salt`]: { text: salt, mtimeMs: NOW } })
  const scan = { command: 'kite', args: 'scan', origin: { kind: 'composer' as const }, presentation: { isFullscreen: false, columns: 100 } }
  const firstEnd = w.nextScanEnd()
  const answer = await $.command.run(scan)
  expect(answer.text).toContain('30 days')
  await w.clock.advance(10)
  await w.clock.settle()
  await firstEnd
  const first = w.last('scan') as { status: string; filesTotal: number; filesCached: number; rows: number; rowsPerSec: number }
  expect(first).toMatchObject({ status: 'done', filesTotal: 2, filesCached: 0, rows: 10 })
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${salt}\npath\n${MAIN}`))
  const key = [...new Uint8Array(digest).subarray(0, 20)].map(b => b.toString(16).padStart(2, '0')).join('')
  expect(w.fs.exists(`${dir}/index/${key}.json`)).toBe(true)
  const history = w.last('history') as {
    calls: number
    messages: number
    sessions: number
    comboSessions: number
    secretCalls: number
    webQueries: number
    notable: Access[]
    topFolders: { folder: string }[]
    outside: { calls: number }
  }
  expect(history).toMatchObject({ calls: 9, messages: 1, sessions: 1, comboSessions: 1, secretCalls: 2, webQueries: 0 })
  expect(history.notable.filter(row => row.completesCombo).map(row => row.id)).toEqual([IDS.push])
  expect(history.topFolders.length).toBeGreaterThan(0)
  expect(history.notable.some(row => row.id === IDS.oldRead)).toBe(false)

  const secondEnd = w.nextScanEnd()
  await $.command.run(scan)
  await w.clock.advance(10)
  await secondEnd
  await w.clock.settle()
  expect(w.last('scan')).toMatchObject({ status: 'done', filesCached: 2, rows: 10 })
  expect((w.last('history') as { calls: number }).calls).toBe(9)
})

test('a preview is read on demand, at most 40 lines, from the agent file too', async () => {
  const fs = new FakeFs(FILES, GIT_DIRS)
  const $ = fs.dollar() as Parameters<typeof forEachLine>[0]
  const long = await readPreview($, MAIN, IDS.long)
  const lines = long?.split('\n') ?? []
  expect(lines.length).toBe(41)
  expect(lines[0]).toContain('第 1 行')
  expect(lines.at(-1)).toBe('… 20 more lines')
  expect(await readPreview($, MAIN, IDS.fetch)).toContain('Example page text')
  // Not in the main transcript: found in the session's subagent file.
  expect(await readPreview($, MAIN, IDS.agentSearch, AGENT_ID)).toBe('Search results: example.org')
  expect(await readPreview($, MAIN, 'toolu_nowhere')).toBeUndefined()
  // Reading backward in small steps finds the same line.
  const line = await __test.findLineBackward($, MAIN, `"tool_use_id":"${IDS.readme}"`, () => true, 5)
  expect(line).toContain(IDS.readme)
})

// ------------------------------------------------------------ edge cases

test('the 30-day aggregate counts calls by when they ran, not by the file they sit in', async () => {
  const since = NOW - 30 * 24 * 60 * 60 * 1000
  const row = (id: string, sessionId: string, at: number, extra: Partial<Access> = {}): Access => ({
    id,
    sessionId,
    at,
    tool: 'Read',
    action: 'read',
    target: `~/work/demo/${id}.txt`,
    category: 'project',
    color: 'green',
    finalColor: 'green',
    ruleId: 'path.project',
    secretFingerprints: [],
    flags: N,
    source: 'backfill',
    ...extra,
  })
  const acc = createHistoryAcc(since, NOW)
  // A resumed session: its file was touched this week, its first calls are 40 days old.
  accumulate(acc, [row('old1', 'resumed', since - 10 * 86_400_000, { category: 'secret', color: 'red', finalColor: 'red', secretFingerprints: ['ab'.repeat(8)] }), row('new1', 'resumed', NOW - 1000)], { project: 'p1' })
  // Only old calls: neither the session nor the project counts.
  accumulate(acc, [row('old2', 'stale', since - 1)], { project: 'p2' })
  // No timestamp: counted apart.
  accumulate(acc, [row('undated', 'nodate', 0)], { project: 'p3' })
  const history = snapshotHistory(acc)
  expect(history).toMatchObject({ calls: 1, sessions: 1, projects: 1, secretCalls: 0, distinctSecrets: 0, distinctFiles: 1, undated: 1 })
  expect(history.notable).toEqual([])
  // Echoed values still identify a carry but count only once in the historical key metrics.
  const echoed = 'ab'.repeat(8)
  accumulate(acc, [
    row('echo', 'resumed', NOW, { secretFingerprints: [echoed], inputSecretFingerprints: [echoed] }),
    row('input', 'resumed', NOW, { inputSecretFingerprints: [echoed] }),
  ], {})
  expect(snapshotHistory(acc).inputSecretCalls).toBe(1)
})

test('a live Read through a link to a key file is red, and its preview masks every value', async ($, on) => {
  const w = world(on, { ...FILES, [`${HOME}/.aws/credentials`]: { text: '[default]\nregion = us-east-1\n', mtimeMs: NOW } })
  w.fs.links.set(`${REPO}/creds`, `${HOME}/.aws/credentials`)
  answerCalls(on, w.ids, () => '[default]\nregion = us-east-1')
  await $.tool.call({ tool: 'Read', file_path: `${REPO}/creds` })
  await w.capture.call(w.ids.at(-1)!)
  const rows = w.last('rows') as Access[]
  expect(rows.at(-1)).toMatchObject({ category: 'secret', finalColor: 'red', ruleId: 'secret.file.aws', target: expect.stringMatching(/^folder#[0-9a-f]{8}:[0-9a-f]{8}$/) })
  // The preview of a key-file row masks values under names no list knows, too.
  const id = w.ids[0]!
  w.fs.files.set(LIVE, {
    text: `${JSON.stringify({ type: 'user', uuid: 'r1', sessionId: LIVE_SESSION, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: '[default]\nDB_MAIN = Summer2024!' }] } })}\n`,
    mtimeMs: NOW,
  })
  const preview = await readPreview(w.fs.dollar() as Parameters<typeof readPreview>[0], LIVE, id, undefined, { isKeyFile: true })
  expect(preview).toBe(`[default]\nDB_MAIN = ${MASK}`)
  expect(await readPreview(w.fs.dollar() as Parameters<typeof readPreview>[0], LIVE, id)).toContain('Summer2024!')
})

test('Git metadata queries suppress inherited trace files', async ($, on) => {
  const w = world(on)
  answerCalls(on, w.ids)
  await $.tool.call({ tool: 'Bash', command: 'git push origin main' })
  await w.capture.call(w.ids.at(-1)!)
  expect(w.gitEnvs.length).toBeGreaterThan(0)
  for (const env of w.gitEnvs) {
    const trace = `${HOME}/orchard-trace`
    const child = { GIT_TRACE: trace, GIT_TRACE_SETUP: trace, GIT_TRACE_REFS: trace, ...env }
    expect(child).toMatchObject({ GIT_TRACE: '0', GIT_TRACE_SETUP: '0', GIT_TRACE_REFS: '0', GIT_TRACE2: '0', GIT_TRACE2_EVENT: '0', GIT_TRACE2_PERF: '0' })
  }
})

test('a later send in a completed context is yellow, marked as after the combo', async ($, on) => {
  const w = world(on)
  answerCalls(on, w.ids)
  await $.tool.call({ tool: 'WebFetch', url: 'https://example.com/a', prompt: 'read' })
  await $.tool.call({ tool: 'Read', file_path: `${REPO}/.env` })
  await $.tool.call({ tool: 'Bash', command: 'git push origin main' })
  await $.tool.call({ tool: 'Bash', command: 'git push origin main' })
  await w.capture.call(w.ids.at(-1)!)
  const chips = w.ids.map(id => w.last('chip', id) as { color: string; completesCombo?: boolean; isAfterCombo?: boolean } | undefined)
  expect(chips[2]).toMatchObject({ color: 'red', completesCombo: true })
  expect(chips[3]).toMatchObject({ color: 'yellow', isAfterCombo: true })
  const rows = w.last('rows') as Access[]
  expect(rows.at(-1)).toMatchObject({ finalColor: 'yellow', ruleId: COMBO_RULES.after })
  expect((w.last('counts') as { byColor: { red: number } }).byColor.red).toBe(2)
  const chip = await $.ui.mount({
    plugin: 'kite',
    surface: 'desktop',
    component: 'ToolUse',
    requestId: w.ids[3]!,
    props: { tool_use_id: w.ids[3]!, tool: 'Bash', input: { command: 'git push origin main' }, isRunning: false, isErrored: false, isInterrupted: false },
  })
  // The tool row's neutral outbound arrow describes the call itself.
  expect(String((await chip.find({ type: 'Svg' }))?.props.alt)).toContain('sent')
  await chip.unmount()
})

test('the pane previews a key-file read with every value masked', async ($, on) => {
  __taskTest.reset()
  __paneTest.reset()
  const w = world(on)
  const body = 'REGION_NAME=Summer2024!\nmachine db.example.com password Autumn2023#'
  answerCalls(on, w.ids, () => body)
  await $.tool.call({ tool: 'Read', file_path: `${REPO}/.env` })
  await $.tool.call({ tool: 'Read', file_path: `${HOME}/Documents/notes.txt` })
  await w.capture.call(w.ids.at(-1)!)
  const [keyId, plainId] = [w.ids[0]!, w.ids[1]!]
  const line = (id: string) => JSON.stringify({ type: 'user', uuid: `r-${id}`, sessionId: LIVE_SESSION, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: body }] } })
  w.fs.files.set(LIVE, { text: `${line(keyId)}\n${line(plainId)}\n`, mtimeMs: NOW })
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  // The desktop shows the lines that matter first; the whole list opens under `Show all`.
  await pane.press({ key: 'kite:all' })
  // The key file's item: its name opens it, and the detail names the key, never a value.
  const word = (await pane.findAll({ type: 'Button' })).find(b => b.key?.startsWith(`open:${keyId}:`))
  expect(word).toBeDefined()
  await pane.press({ key: word!.key! })
  expect(await pane.find({ type: 'Button', key: 'kite:close' })).toBeDefined()
  const shown = JSON.stringify(await pane.drawn())
  expect(shown.includes('Summer2024!') || shown.includes('Autumn2023#')).toBe(false)
  // The personal file: its line's name, then along the list; it keeps values under names no key list knows.
  await pane.press({ key: 'kite:close' })
  const file = (await pane.findAll({ type: 'Button' })).find(b => b.key?.startsWith(`open:${plainId}:`))
  expect(file).toBeDefined()
  await pane.press({ key: file!.key! })
  for (let i = 0; i < 4 && (await pane.find({ type: 'Text', text: /REGION_NAME/ })) === undefined; i++) await pane.press({ key: 'kite:next' })
  const text = (await pane.find({ type: 'Text', text: /REGION_NAME/ }))?.text ?? ''
  expect(text).toContain('Summer2024!')
  await pane.press({ key: 'kite:close' })
  expect(await pane.find({ type: 'Button', key: 'kite:close' })).toBeUndefined()
  await pane.unmount()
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
  const held = queueTest.queued()[0] as { kind: string; call: { resultText?: string }; bytes?: number } & Record<string, unknown>
  expect(held.ran).toBeUndefined()
  expect(held.e).toBeUndefined()
  expect(held.bytes).toBe(big.length)
  // The accepted timer never fires; past the watchdog the next call asks for another.
  noteCall($, e('c2'), { result: { ok: true }, text: 'ok' }, 3, undefined)
  expect(afterCalls).toBe(2)
  clockNow += WATCHDOG_MS + 1
  noteCall($, e('c3'), { result: { ok: true }, text: 'ok' }, 4, undefined)
  expect(afterCalls).toBe(3)
  // That timer fires: the drain takes the queue and sticks on a `$` call.
  timers.at(-1)?.()
  expect(pendingCount()).toBe(0)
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
  expect(pendingCount()).toBe(QUEUE_MAX)
  expect((queueTest.queued()[0] as { id: string }).id).toBe('q25')
  queueTest.reset()
})

test('on the terminal, a layout another session stored does not open the pane unasked', async ($, on) => {
  // An earlier session's /kite ran fullscreen; this terminal session is another one.
  const w = world(on, {}, { store: { layout: { isFullscreen: true, sessionId: 'some-earlier-session' } }, answersPrompts: true })
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  await w.say($, 'first words')
  expect(w.opened).toEqual([])
})

test('on the terminal, a layout stored with no session says nothing of this one', async ($, on) => {
  const w = world(on, {}, { store: { layout: { isFullscreen: true } }, answersPrompts: true })
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  await w.say($, 'first words')
  expect(w.opened).toEqual([])
})

test('on the terminal, this session\'s fullscreen layout makes it a sidebar: the first message opens the pane', async ($, on) => {
  // A store from an earlier version: this session's /kite ran fullscreen but never spent the first open.
  const w = world(on, {}, { store: { layout: { isFullscreen: true, sessionId: LIVE_SESSION } }, answersPrompts: true })
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  expect(w.opened).toEqual([])
  await w.say($, 'first words')
  expect(w.opened).toEqual(['kite'])
})

test('at start the data folder is made owner-only and checked', async ($, on) => {
  const w = world(on, FILES)
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  expect(w.commands).toContainEqual(['chmod', '700', `${HOME}/.local/share/kite/console`])
  expect(w.commands).toContainEqual(['ls', '-ld', `${HOME}/.local/share/kite/console`])
  const health = w.last('health') as { byStage: Record<string, number> } | undefined
  expect(health?.byStage.perms ?? 0).toBe(0)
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

// ------------------------------------------------------------ start, opening, what the agent made

test('a refused /kite costs the command alone: the context seed, the status and the rest of the start still run', async ($, on) => {
  const w = world(on, {}, { refusesCommand: true, usage: () => ({ startedAt: NOW, context: { tokens: 90_000, window: 200_000, percent: 45 }, rateLimits: [] }) })
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  expect(w.last('context')).toEqual({ tokens: 90_000, window: 200_000, percent: 45 })
  const health = w.last('health') as { byStage: Record<string, number> } | undefined
  expect(health?.byStage.command).toBe(1)
  expect(health?.byStage.start ?? 0).toBe(0)
  // The data folder is still made owner-only: the start went on.
  expect(w.commands).toContainEqual(['chmod', '700', `${HOME}/.local/share/kite/console`])
})

test('on the desktop, a first message in before the desktop attached opens the pane when it attaches; viewing an old session opens nothing', async ($, on) => {
  let surfaces: ('terminal' | 'desktop')[] = []
  const w = world(on, {}, { surfaces: () => surfaces, answersPrompts: true })
  await $.session.start({ cwd: REPO, surface: 'desktop', isInteractive: true })
  await w.clock.settle()
  // Keep the first automatic open available until the desktop attaches.
  await w.say($, 'first words')
  expect(w.opened).toEqual([])
  expect(w.last('autoOpenSpent')).toBeUndefined()
  // The desktop attaches: the open the message could not make is made now, and spent.
  surfaces = ['desktop']
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  await w.clock.settle()
  expect(w.opened).toEqual(['kite'])
  expect(w.last('autoOpenSpent')).toBe(LIVE_SESSION)
  // A re-attach once spent opens nothing more.
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  await w.clock.settle()
  expect(w.opened).toEqual(['kite'])
  // Another session viewed on the desktop, no message of its own: its attach opens nothing.
  w.useSession('an-old-session')
  await $.session.attach({ surface: 'desktop', clientId: 'desktop:default' })
  await w.clock.settle()
  expect(w.opened).toEqual(['kite'])
})

test('the person\'s own open or close of the pane holds across a relaunch: kept by session id, the last 20', async ($, on) => {
  const earlier = Array.from({ length: 20 }, (_, i) => `earlier-${i}`)
  const w = world(on, {}, { surfaces: ['desktop'], answersPrompts: true, store: { spentSessions: earlier } })
  await $.session.start({ cwd: REPO, surface: 'desktop', isInteractive: true })
  await w.clock.settle()
  await $.command.run({ command: 'kite', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } })
  // Ids only, under one key, the oldest let go.
  expect(w.stored.filter(one => one.key === 'spentSessions').at(-1)?.value).toEqual([...earlier.slice(1), LIVE_SESSION])
  // Once there, not written again.
  await $.command.run({ command: 'kite', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } })
  expect(w.stored.filter(one => one.key === 'spentSessions')).toHaveLength(1)
})

test('a session the person closed in an earlier process does not open unasked when it resumes', async ($, on) => {
  // A new engine ($.state empty); the store kept the spend.
  const w = world(on, {}, { surfaces: ['desktop'], store: { spentSessions: ['some-other', LIVE_SESSION] }, answersPrompts: true })
  await $.session.start({ cwd: REPO, surface: 'desktop', isInteractive: true })
  await w.clock.settle()
  await w.say($, 'back to it')
  expect(w.opened).toEqual([])
  // Seeded for this process: the store is not read again.
  expect(w.last('autoOpenSpent')).toBe(LIVE_SESSION)
  // A session the store does not name still opens; anything but a list of ids reads as none.
  w.useSession('a-fresh-session')
  await w.say($, 'a new task')
  expect(w.opened).toEqual(['kite'])
})

test('a store value that is not a list of ids opens the pane as before', async ($, on) => {
  const w = world(on, {}, { surfaces: ['desktop'], store: { spentSessions: 'garbled' }, answersPrompts: true })
  await $.session.start({ cwd: REPO, surface: 'desktop', isInteractive: true })
  await w.clock.settle()
  await w.say($, 'first words')
  expect(w.opened).toEqual(['kite'])
})

test('live: what the agent made in a folder under ~/Documents and read back is not taken; the person\'s older file beside it is', async () => {
  const fs = new FakeFs({
    [`${HOME}/Documents/video-work/frames/f001.png`]: { text: 'png', mtimeMs: NOW + 5_000 },
    [`${HOME}/Documents/taxes/2024-return.pdf`]: { text: 'pdf', mtimeMs: NOW - 86_400_000 },
  }, GIT_DIRS)
  const repos = new RepoResolver(async path => fs.exists(path))
  const reals = new RealPaths(async path => (fs.exists(path) ? { realPath: path, mtimeMs: fs.files.get(path)?.mtimeMs ?? 0 } : undefined))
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
    undefined,
    { judge, targetsOf },
    new Map(),
    reals,
  )
  const taken = out.takes.flatMap(take => take.items.map(item => [take.id, item.title]))
  expect(taken).toEqual([['t4', '2024-return.pdf']])
  // The mtime came from the stat that resolved the path.
  expect(reals.mtimeOf(`${HOME}/Documents/taxes/2024-return.pdf`)).toBe(NOW - 86_400_000)
})

// ------------------------------------------------------------ a listing's names, checked on disk

test('live: a listing\'s names are checked on disk before the call is taken; echo lines and names in no folder listed are dropped, several listings name each where it is', async () => {
  const fs = new FakeFs({
    [`${HOME}/Documents/a/one.md`]: { text: 'x', mtimeMs: NOW - 86_400_000 },
    [`${HOME}/Documents/trip-notes/itinerary.md`]: { text: 'x', mtimeMs: NOW - 86_400_000 },
    [`${REPO}/docs/roadmap.md`]: { text: 'x', mtimeMs: NOW - 86_400_000 },
  }, GIT_DIRS)
  const repos = new RepoResolver(async path => fs.exists(path))
  const reals = new RealPaths(async path => (fs.exists(path) ? { realPath: path, mtimeMs: fs.files.get(path)?.mtimeMs ?? 0 } : undefined))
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
    undefined,
    { judge, targetsOf },
    new Map(),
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
