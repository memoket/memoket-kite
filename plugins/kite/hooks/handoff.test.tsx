// Continuing in another agent: the crossing summary, the command's check that
// runs first on a press, the card that shows only when there is something to
// show, the `kite handoff` move run on the person's answer, `In Codex` under
// the list and a Codex conversation appended here. The command is a fake
// `$.process`: no Codex runs and nothing opens. Every title, label and thread
// is made up.

import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { TestBody } from 'claude-code/testing'

import { __taskTest } from './capture'
import { watchCapture } from './fixtures/capture'
import { importedThread } from './fixtures/imported-thread'
import { fixturePath } from './fixtures/paths'
import { HOME, NOW, PROJECT, REPO } from './fixtures/transcripts'
import type { FakeFile } from './fixtures/transcripts'
import { CHECKING, HANDOFF_END, LOOK_MS, MISSING_KITE, RUN_MS, STALE_MS, __handoffTest, ageOf, cardCrossing, crossingFrom, crossingOf, errorOf, handoffView, holdsSomething, jsonOf, toolCall, lookAgain, mentionsLine, mentionsOf, threadsOf } from './handoff'
import type { MemoryItem } from './model'
import { crossingCard } from './ui/handoff-draw'
import { __paneTest } from './ui/pane'
import { RED } from './ui/tree'
import { taskView } from './view'

const SESSION = '11111111-2222-4000-8000-000000000001'
const LIVE = `${HOME}/.claude/projects/${PROJECT}/${SESSION}.jsonl`
const KITE = `${HOME}/.venvs/kite/bin/kite`
const KITE_JSON = `${HOME}/.local/share/kite/kite.json`
const PANE_PROPS = { title: 'KITE', isFocused: false, bodyColumns: 50, placement: 'dock', scroll: { offset: 0, bodyRows: 42 }, view: {} } as const
const MENU = { plugin: 'kite', surface: 'desktop', component: 'ContextMenu', requestId: 'menu-1', props: { row: { component: 'AssistantMessage', requestId: 'msg-1' } } } as const

const M = { event: 'EVENTMARK-h1', thread: 'THREADMARK-h2', codex: 'CODEXMARK-h3', label: 'LABELMARK-h4', packet: 'PACKETMARK-h5' } as const
const MARKERS = Object.values(M)

const LOCAL = 'On this machine'
const CAL = 'mcp__claude_ai_Google_Calendar__list_events'
let calendarResult = JSON.stringify({
  items: [{ id: 'e1', summary: `Dr. ${M.event} follow-up`, start: { dateTime: '2026-11-26T14:30:00-05:00' }, description: 'Bring the lab results.' }],
})

type Answer = { exitCode?: number; stdout?: unknown; stderr?: string }
type Command = 'to-codex' | 'to-codex --prepare' | 'codex-threads' | 'from-codex' | 'from-codex --prepare' | 'open'
type Run = { argv: string[]; timeoutMs?: number; stdin?: string }
type Engine = Parameters<TestBody>[0]

/** What a check finds when a test does not say: nothing. */
const NOTHING: Partial<Record<Command, Answer>> = {
  'to-codex --prepare': { stdout: { to: 'OpenAI', secrets: 0, classes: {}, items: [] } },
  'from-codex --prepare': { stdout: { to: 'Anthropic', secrets: 0, classes: {}, items: [] } },
}

/** The commands that executed the selected direction's prepared object. */
const moves = (w: { runs: Run[] }, direction: string): Run[] => w.runs.filter(run => run.argv[2] === 'execute' && JSON.parse(run.stdin!).direction === direction)

/**
 * A session answered from memory; `kite handoff` answered per subcommand,
 * every run and append recorded. `hold`: a check waits for `release()`;
 * `holdMove`: the move into Codex waits for `releaseMove()`.
 */
function world(on: On, options: { hasKite?: boolean; answers?: Partial<Record<Command, Answer>>; hold?: boolean; holdMove?: boolean; holdThreads?: boolean; truncate?: boolean; changePrepared?: (p: Record<string, unknown>) => void } = {}) {
  const clock = mock.clock(on, { now: NOW })
  mock.env(on, { HOME })
  const held = new Map<string, FakeFile>()
  if (options.hasKite !== false) {
    held.set(KITE_JSON, { text: JSON.stringify({ kite: KITE, version: '0.2.0' }), mtimeMs: NOW })
    held.set(KITE, { text: '#!/bin/sh\n', mtimeMs: NOW })
  }
  const runs: Run[] = []
  let release = (): void => undefined
  const checkGate = new Promise<void>(resolve => { release = resolve })
  let releaseMove = (): void => undefined
  const moveGate = new Promise<void>(resolve => { releaseMove = resolve })
  let releaseThreads = (): void => undefined
  const threadsGate = new Promise<void>(resolve => { releaseThreads = resolve })
  let session = SESSION
  const appendSessions: string[] = []
  const appended: string[] = []
  const sets: unknown[] = []
  const stored: unknown[] = []
  const writes: string[] = []
  const isDir = (path: string): boolean => [...held.keys()].some(key => key.startsWith(`${path.replace(/\/+$/, '')}/`))
  const missing = (path: string) => ({ deny: `ENOENT: ${path}` })
  const capture = watchCapture(on, clock, e => sets.push(e.value), () => ({ startedAt: NOW, context: { window: 1_000_000 }, rateLimits: [] }))
  on('store.get', () => ({ value: undefined }))
  on('store.set', (_, e) => {
    stored.push(e.value)
    return { value: undefined }
  })
  on('fs.read', (_, e) => {
    const path = fixturePath(e.path)
    const file = held.get(path)
    return (file ? { value: e.as === 'bytes' ? { base64: btoa(file.text) } : file.text } : missing(path)) as never
  })
  on('fs.stat', (_, e) => {
    const path = fixturePath(e.path)
    const file = held.get(path)
    return (file ? { value: { kind: 'file', size: file.text.length, mtimeMs: NOW, isLink: false } } : isDir(path) ? { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false } } : missing(path)) as never
  })
  on('fs.list', (_, e) => missing(fixturePath(e.path)) as never)
  on('fs.exists', (_, e) => {
    const path = fixturePath(e.path)
    return { value: held.has(path) || isDir(path) }
  })
  on('fs.write', (_, e) => {
    writes.push(e.text)
    held.set(fixturePath(e.path), { text: e.text, mtimeMs: NOW })
    return { value: undefined }
  })
  on('process.run', async (_, e) => {
    const answers = { ...NOTHING, ...options.answers }
    const input = e.init?.stdin === undefined ? undefined : JSON.parse(e.init.stdin)
    const checking = e.argv.includes('--prepare')
    const direction = e.argv[2] === 'execute' ? input.direction : e.argv[2]
    const command = checking ? `${direction} --prepare` : direction
    let answer: Answer = e.argv[0] === KITE ? (answers[command as Command] ?? { exitCode: 1, stderr: 'Fictional diagnostic' }) : {}
    if (e.argv[0] === KITE) runs.push({ argv: [...e.argv], timeoutMs: e.init?.timeoutMs, stdin: e.init?.stdin })
    if (checking && !answer.exitCode) {
      const crossing = answer.stdout as Record<string, unknown>
      const out = answers[direction as Command]?.stdout as Record<string, unknown> | undefined
      const title = out?.title ?? M.thread
      const common = { direction, provider: crossing?.to, crossing, title }
      const prepared: Record<string, unknown> = direction === 'to-codex'
        ? { ...common, source: LIVE, destination: 'Codex', revision: { size: 14, mtime: '12345' }, session: SESSION, target: null, labels: input }
        : { ...common, source: e.argv[3], destination: e.argv[e.argv.indexOf('--destination') + 1], revision: { turns: Number(out?.turns ?? 0) + Number(out?.omitted ?? 0), lastItem: 'item-2' },
          packet: { ...out, title, tools: out?.tools ?? [] } }
      options.changePrepared?.(prepared)
      answer = { stdout: prepared }
    }
    if (options.hold === true && e.argv.includes('--prepare')) await checkGate
    if (options.holdMove === true && e.argv[2] === 'execute') await moveGate
    if (options.holdThreads === true && e.argv[2] === 'codex-threads') await threadsGate
    const stdout = typeof answer.stdout === 'string' ? answer.stdout : answer.stdout === undefined ? '' : JSON.stringify(answer.stdout)
    return { value: { exitCode: answer.exitCode ?? 0, stdout, stderr: answer.stderr ?? '', isStdoutTruncated: options.truncate === true, isStderrTruncated: false } }
  })
  on('session.append', (_, e, next) => {
    appendSessions.push(session)
    for (const block of e.message.content) if (block.type === 'text') appended.push(String(block.text))
    return next(e)
  })
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('session.identity', () => ({ value: { kind: 'api-key', isVerified: false } }) as never)
  on('session.cwd', () => ({ value: REPO }))
  on('session.id', () => ({ value: session }))
  on('session.info', () => ({ value: { transcriptPath: LIVE, platform: 'linux', isHosted: false } }) as never)
  on('session.surfaces', () => ({ value: ['desktop'] }) as never)
  on('command.register', () => ({ value: { command: 'kite' } }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('tool.list', () => ({ value: [{ name: CAL, description: '', mcp: true }] }) as never)
  on('tool.call', async () => ({ result: { ok: true }, text: calendarResult, isReadOnly: true }))
  on('prompt.submit', (_, e) => ({ text: e.text, ...(e.context ? { context: e.context } : {}) }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  return { clock, capture, held, runs, appended, appendSessions, switchSession: (id: string) => { session = id }, sets, stored, writes, release: () => release(), releaseMove: () => releaseMove(), releaseThreads: () => releaseThreads() }
}

async function start($: Engine, w: ReturnType<typeof world>): Promise<void> {
  __taskTest.reset()
  __paneTest.reset()
  __handoffTest.reset()
  await $.session.start({ cwd: REPO, surface: 'desktop', isInteractive: true })
  await w.clock.advance(10)
  await w.clock.settle()
}

/** The calendar call that takes a high health item. */
async function takeHealth($: Engine, w: ReturnType<typeof world>): Promise<void> {
  await $.tool.call({ tool: CAL, timeMin: '2026-11-26' } as never)
  await w.clock.advance(500)
  await w.capture.task(task => task.byLevel.high === 1)
}

/** No marker in a key or a value written to $.state or $.store, or in a file. */
function expectNothingTitled(w: ReturnType<typeof world>): void {
  const kept = JSON.stringify([w.sets, w.stored, w.writes])
  expect(MARKERS.filter(marker => kept.includes(marker))).toEqual([])
}

const toCodexAnswer: Answer = { stdout: { thread: 'thr-0001', title: M.thread, opened: true, crossing: { to: 'OpenAI', secrets: 0, classes: { health: 1 }, items: [] } } }
// As `kite handoff codex-threads --json` prints them: a bare list, updatedAt in epoch seconds.
const threadsAnswer: Answer = { stdout: [{ id: '11111111-2222-4000-8000-00000000000a', title: M.codex, updatedAt: Math.floor((Date.now() - 3 * 3_600_000) / 1000), turns: 6 }, { id: '11111111-2222-4000-8000-00000000000b', title: 'Port the parser', updatedAt: Math.floor((Date.now() - 2 * 86_400_000) / 1000), turns: 2 }] }

// ------------------------------------------------------------ pure

const item = (over: Partial<MemoryItem>): MemoryItem => ({ id: `t:${over.title ?? 'x'}`, source: 'files', kind: 'doc', title: 'x', depth: 'full', level: 'ordinary', toolUseId: 't', ...over })

test('the crossing names keys, then high and private items from the person\'s own sources, in the list\'s order within a level; an ordinary item, others\' words, another source and a held note cross unnamed', () => {
  const view = taskView({
    sessionId: 's',
    items: [
      item({ id: 'a:0', title: 'notes.md', level: 'private', reason: 'family' }),
      item({ id: 'b:0', title: 'readme.md' }),
      item({ id: 'c:0', source: 'keys', kind: 'key', title: 'STRIPE_TOKEN', level: 'high', reason: 'key' }),
      item({ id: 'd:0', source: 'meetings', kind: 'recording', title: 'Standup', othersWords: true }),
      item({ id: 'e:0', source: 'calendar', kind: 'event', title: 'Clinic', level: 'high', reason: 'health' }),
      item({ id: 'f:0', source: 'shared', kind: 'note', title: 'Health fact', depth: 'subject', level: 'private', reason: 'health' }),
      item({ id: 'g:0', source: 'keys', kind: 'key', title: '.claude.json', level: 'private', hasNoKeyValue: true }),
      item({ id: 'h:0', source: 'mail', kind: 'mail', title: 'Offer letter', level: 'private', reason: 'salary' }),
      item({ id: 'i:0', source: 'other', kind: 'doc', title: 'Vendor page', level: 'high', reason: 'money' }),
    ],
  })
  const crossing = crossingOf(view, 'OpenAI')
  expect(crossing.items.map(row => [row.label, row.word, row.isRed])).toEqual([
    ['STRIPE_TOKEN', 'Key', true],
    ['Clinic', 'Health', true],
    ['notes.md', 'Family', false],
    ['Offer letter', 'Salary', false],
  ])
  expect(crossing.secrets).toBe(1)
  expect(crossing.classes).toEqual({ health: 1, family: 1, salary: 1 })
  expect(holdsSomething(crossing)).toBe(true)
  expect(holdsSomething(crossingOf(taskView({ sessionId: 's', items: [item({ title: 'readme.md' })] }), 'OpenAI'))).toBe(false)
})

test('a Codex conversation\'s crossing: masked keys one row never red; its words are mentions, never rows, and alone hold nothing', () => {
  const crossing = crossingFrom({ to: 'Anthropic', secrets: 2, classes: { health: 1, family: 1 }, items: [{ class: 'family', label: 'sister visits' }, { class: 'health', label: M.label }] }, 2, 'Anthropic')
  expect(crossing.items.map(row => [row.label, row.word, row.isRed, row.kind])).toEqual([['2 keys', 'Masked', false, 'key']])
  expect(crossing.classes).toEqual({ health: 1, family: 1 })
  expect(mentionsOf(crossing)).toEqual(['health', 'family'])
  const words = crossingFrom({ classes: { salary: 3 } }, 0, 'Anthropic')
  expect([words.items, mentionsOf(words), holdsSomething(words)]).toEqual([[], ['salary'], false])
  expect(holdsSomething(crossingFrom({ to: 'Anthropic', secrets: 0, classes: {}, items: [] }, 0, 'Anthropic'))).toBe(false)
  expect(holdsSomething(crossingFrom(undefined, 1, 'Anthropic'))).toBe(true)
})

test('the line of mentions: class words in the order reasons rank, no counts, at most four, then `and N more`; a class a row names is not said again', () => {
  const crossing = crossingFrom({ classes: { money: 3, health: 1, salary: 2 } }, 0, 'OpenAI')
  expect(mentionsLine(mentionsOf(crossing))).toBe('Also mentions health, salary, money')
  const many = crossingFrom({ classes: { personal: 1, family: 1, legal: 1, money: 1, salary: 1, identity: 1, garden_club: 2 } }, 0, 'OpenAI')
  expect(mentionsLine(mentionsOf(many))).toBe('Also mentions salary, money, identity, legal and 3 more')
  expect(mentionsOf(many).at(-1)).toBe('garden_club')
  const taken = crossingOf(taskView({ sessionId: 's', items: [item({ id: 'e:0', source: 'calendar', kind: 'event', title: 'Clinic', level: 'high', reason: 'health' })] }), 'OpenAI')
  expect(mentionsOf(cardCrossing(crossing, taken))).toEqual(['salary', 'money'])
  // An item's own reason is never a mention: others' words, about you, a class no word in the conversation touched.
  const voices = crossingOf(taskView({ sessionId: 's', items: [item({ id: 'd:0', source: 'meetings', kind: 'recording', title: 'Standup', level: 'private', reason: 'others_words' }), item({ id: 'n:0', source: 'memory', kind: 'note', title: 'About me', level: 'private', reason: 'about_you' })] }), 'OpenAI')
  expect(mentionsOf(cardCrossing(crossingFrom({ classes: { money: 1 } }, 0, 'OpenAI'), voices))).toEqual(['money'])
  // A class only a row past the first five names, under `+N more`, is still said.
  const scans = Array.from({ length: 5 }, (_, i) => item({ id: `s${i}:0`, title: `scan-${i}.jpg`, level: 'high', reason: 'identity' }))
  const six = crossingOf(taskView({ sessionId: 's', items: [...scans, item({ id: 'l:0', title: 'contract.pdf', level: 'private', reason: 'legal' })] }), 'OpenAI')
  expect(mentionsOf(cardCrossing(crossingFrom({ classes: { legal: 1, identity: 2 } }, 0, 'OpenAI'), six))).toEqual(['legal'])
  expect(mentionsLine([])).toBe('')
})

test('A\'s check: Codex reads keys as written, so each is a red Key row under its masked label; a word the person typed is a mention', () => {
  const checked = { to: 'OpenAI', secrets: 2, classes: { health: 1 }, items: [{ class: 'secret', label: 'ghp_••••••••' }, { class: 'secret', label: 'DB_PASSWORD=••••••••' }, { class: 'health', label: 'dentist' }] }
  const crossing = crossingFrom(checked, 0, 'OpenAI', { isKeyMasked: false })
  expect(crossing.items.map(row => [row.label, row.word, row.isRed])).toEqual([
    ['ghp_••••••••', 'Key', true],
    ['DB_PASSWORD=••••••••', 'Key', true],
  ])
  expect(mentionsOf(crossing)).toEqual(['health'])
  expect(crossingFrom({ secrets: 3 }, 0, 'OpenAI', { isKeyMasked: false }).items.map(row => [row.label, row.word, row.isRed])).toEqual([['3 keys', 'Key', true]])
})

test('the card: keys first, then the items the session took; the check\'s words are mentions; counts the larger of the two', () => {
  const checked = crossingFrom({ to: 'Amazon Bedrock', secrets: 1, classes: { health: 2, family: 1 }, items: [{ class: 'secret', label: 'ghp_••••••••' }, { class: 'health', label: 'dentist' }, { class: 'family', label: 'sister' }] }, 0, 'Amazon Bedrock', { isKeyMasked: false })
  const taken = crossingOf(taskView({ sessionId: 's', items: [item({ id: 'e:0', source: 'calendar', kind: 'event', title: M.event, level: 'high', reason: 'health' }), item({ id: 'd:0', source: 'meetings', kind: 'recording', title: 'Standup', othersWords: true })] }), 'Amazon Bedrock')
  const card = cardCrossing(checked, taken)
  expect(card.items.map(row => [row.label, row.word])).toEqual([
    ['ghp_••••••••', 'Key'],
    [M.event, 'Health'],
  ])
  expect([card.to, card.secrets, card.classes]).toEqual(['Amazon Bedrock', 1, { health: 2, family: 1 }])
  expect(mentionsOf(card)).toEqual(['family'])
  // A key the session took is named by its variable; the check's masked label for the same key is not a second row; a further one is.
  const key = (title: string) => item({ id: `${title}:0`, source: 'keys', kind: 'key', title, level: 'high', reason: 'key' })
  const tookKey = crossingOf(taskView({ sessionId: 's', items: [key('GITHUB_TOKEN')] }), 'OpenAI')
  const one = crossingFrom({ to: 'OpenAI', secrets: 1, items: [{ class: 'secret', label: 'GITHUB_TOKEN=••••••••' }] }, 0, 'OpenAI', { isKeyMasked: false })
  expect(cardCrossing(one, tookKey).items.map(row => row.label)).toEqual(['GITHUB_TOKEN'])
  const two = crossingFrom({ to: 'OpenAI', secrets: 2, items: [{ class: 'secret', label: 'GITHUB_TOKEN=••••••••' }, { class: 'secret', label: 'sk-p••••••••' }] }, 0, 'OpenAI', { isKeyMasked: false })
  expect(cardCrossing(two, tookKey).items.map(row => row.label)).toEqual(['GITHUB_TOKEN', 'sk-p••••••••'])
  const empty = crossingFrom({ to: 'OpenAI', secrets: 0, classes: {}, items: [] }, 0, 'OpenAI', { isKeyMasked: false })
  expect(holdsSomething(cardCrossing(empty, crossingOf(taskView({ sessionId: 's', items: [] }), 'OpenAI')))).toBe(false)
})

test('the command\'s answers: threads as an object or a bare list, an id each, at most 20; complete JSON and fixed failure messages', () => {
  expect(threadsOf({ threads: [{ id: 'a', title: ' Fix it ', updatedAt: 1_700_000_000 }, { title: 'no id' }] })).toEqual([{ id: 'a', title: 'Fix it', updatedAt: 1_700_000_000_000 }])
  expect(threadsOf([{ id: 'b', updatedAt: '2026-11-25T11:00:00Z', turns: 3 }])).toEqual([{ id: 'b', title: 'Conversation from Codex', updatedAt: Date.parse('2026-11-25T11:00:00Z') }])
  expect(threadsOf({ threads: Array.from({ length: 30 }, (_, i) => ({ id: `t${i}` })) })).toHaveLength(20)
  expect(threadsOf('nonsense')).toEqual([])
  expect(['now', '5m', '3h', '2d', '3w', '4mo'].map((_, i) => ageOf(NOW - [10_000, 300_000, 3 * 3_600_000, 2 * 86_400_000, 21 * 86_400_000, 120 * 86_400_000][i]!, NOW))).toEqual(['now', '5m', '3h', '2d', '3w', '4mo'])
  expect(jsonOf('starting\n{"thread":"x"}\n')).toBeUndefined()
  // Indented JSON is also a complete answer.
  const answer = { thread: 'thr-1', title: 'Fix it', opened: true, crossing: { to: 'OpenAI', secrets: 0, classes: {}, items: [] } }
  expect(jsonOf(JSON.stringify(answer, null, 2))).toEqual(answer)
  // Newest first, whatever order the command gave; an undated thread last.
  expect(threadsOf([{ id: 'old', updatedAt: 1_700_000_000 }, { id: 'undated' }, { id: 'new', updatedAt: 1_800_000_000 }]).map(one => one.id)).toEqual(['new', 'old', 'undated'])
  expect(errorOf({ stdout: '', stderr: 'kite: Codex is not installed. Install the Codex app or CLI and try again.\n' })).toBe('Codex is not installed. Install the Codex app or CLI and try again.')
  const archived = 'The Codex conversation this one continued in was archived or deleted. Restore it in Codex, or start a new Claude Code session.'
  expect(errorOf({ stdout: '', stderr: `kite: ${archived}\n` })).toBe(archived)
  expect(errorOf({ stdout: '{"error":"Session not found by Codex"}', stderr: '' })).toBe('Codex did not answer. Try again.')
  expect(errorOf({ stdout: '', stderr: '' })).toBe('Codex did not answer. Try again.')
})

test('a warning the command printed before its error leaves that error shown', () => {
  const warning = 'kite: The handoff policy could not be loaded. Run kite policy check.'
  const archived = 'The Codex conversation this one continued in was archived or deleted. Restore it in Codex, or start a new Claude Code session.'
  expect(errorOf({ stdout: '', stderr: `${warning}\nkite: ${archived}\n` })).toBe(archived)
  expect(errorOf({ stdout: '', stderr: `${warning}\r\nkite: ${archived}\r\n\r\n` })).toBe(archived)
  // Only the last line counts: a fixed error followed by anything else is no fixed answer.
  expect(errorOf({ stdout: '', stderr: `kite: ${archived}\nprivate diagnostic orchard\n` })).toBe('Codex did not answer. Try again.')
  expect(errorOf({ stdout: '', stderr: `${warning}\n` })).toBe('Codex did not answer. Try again.')
})

// ------------------------------------------------------------ this session in Codex

test('nothing sensitive: one press of Continue in Codex runs the move with the checked object and no card; its line opens the receipt', async ($, on) => {
  const w = world(on, { answers: { 'to-codex': { stdout: { thread: 'thr-0001', title: M.thread, opened: true, crossing: { to: 'OpenAI', secrets: 0, classes: {}, items: [] } } } } })
  await start($, w)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  expect((await pane.find({ type: 'Button', key: 'kite:codex' }))?.props).toMatchObject({ label: 'Continue in Codex', plain: true, dimColor: true })
  await pane.press({ key: 'kite:codex' })
  await w.clock.settle()
  expect(await pane.find({ type: 'Button', key: 'kite:handoff:continue' })).toBeUndefined()
  // The check first, then the move.
  expect(w.runs.filter(run => run.argv[2] !== 'codex-threads').map(run => run.argv)).toEqual([
    [KITE, 'handoff', 'to-codex', '--transcript', LIVE, '--prepare', '--json'],
    [KITE, 'handoff', 'execute', '--json'],
  ])
  expect(JSON.parse(moves(w, 'to-codex')[0]!.stdin!)).toMatchObject({ source: LIVE, destination: 'Codex', revision: { size: 14, mtime: '12345' } })
  expect((await pane.find({ type: 'Button', key: 'kite:handoff:receipt' }))?.props.label).toBe('Continued in Codex')
  // The line does not repeat the conversation's title; its receipt names the thread.
  expect(await pane.find({ type: 'Text', text: M.thread })).toBeUndefined()
  // The receipt and the limits live in the detail, not the list.
  expect(await pane.find({ type: 'Text', text: /original transcript/ })).toBeUndefined()
  // Codex came forward: nothing to open again.
  expect(await pane.find({ type: 'Button', key: 'kite:handoff:open' })).toBeUndefined()
  await pane.press({ key: 'kite:handoff:receipt' })
  expect((await pane.find({ type: 'Text', text: 'thr-0001' }))?.props.mono).toBe(true)
  expect((await pane.find({ type: 'Text', text: 'Nothing sensitive' }))).toBeDefined()
  expect((await pane.find({ type: 'Text', text: /original transcript/ }))?.props.dimColor).toBe(true)
  await pane.press({ key: 'kite:close' })
  expect(await pane.find({ type: 'Button', key: 'kite:handoff:receipt' })).toBeDefined()
  await pane.unmount()
  expectNothingTitled(w)
})

test('a move whose receipt could not be written still reads as done, and its detail says the receipt was not saved', async ($, on) => {
  const w = world(on, { answers: { 'to-codex': { stdout: { thread: 'thr-0009', title: M.thread, opened: true, recorded: false, crossing: { to: 'OpenAI', secrets: 0, classes: {}, items: [] } } } } })
  await start($, w)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  await pane.press({ key: 'kite:codex' })
  await w.clock.settle()
  expect((await pane.find({ type: 'Button', key: 'kite:handoff:receipt' }))?.props.label).toBe('Continued in Codex')
  await pane.press({ key: 'kite:handoff:receipt' })
  expect(await pane.find({ type: 'Text', text: 'Not saved. Check KITE_HOME.' })).toBeDefined()
  await pane.unmount()
})

test('a high item taken: the card shows only on a press, names what goes to OpenAI, and runs nothing until Continue; Cancel sends nothing', async ($, on) => {
  const w = world(on, { answers: { 'to-codex': toCodexAnswer } })
  await start($, w)
  await takeHealth($, w)
  await $.prompt.submit({ text: 'and now the next step', wait: false, origin: { kind: 'composer' } })
  await w.capture.task(task => task.hasTitle)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  // A reply, a read and a message on their own never show the card.
  expect(await pane.find({ type: 'Text', text: /^Goes to/ })).toBeUndefined()
  await pane.press({ key: 'kite:codex' })
  expect((await pane.find({ type: 'Text', text: 'Goes to OpenAI with this conversation' }))?.props.weight).toBe('semibold')
  expect((await pane.find({ type: 'Text', text: 'Health' }))?.props).toMatchObject({ color: RED, weight: 'semibold' })
  expect((await pane.find({ type: 'Text', text: new RegExp(M.event) }))).toBeDefined()
  // In the list's place: no header action, no list, until it is answered.
  expect((await pane.findAll({ type: 'Button' })).map(b => b.key)).toEqual(['kite:handoff:continue', 'kite:handoff:cancel'])
  expect((await pane.find({ type: 'Button', key: 'kite:handoff:continue' }))?.props).toMatchObject({ label: 'Continue', variant: 'primary' })
  expect(moves(w, 'to-codex')).toHaveLength(0)
  await pane.press({ key: 'kite:handoff:cancel' })
  expect(await pane.find({ type: 'Text', text: /^Goes to/ })).toBeUndefined()
  expect(moves(w, 'to-codex')).toHaveLength(0)
  await pane.press({ key: 'kite:codex' })
  await pane.press({ key: 'kite:handoff:continue' })
  expect(w.runs.filter(run => run.argv[2] === 'to-codex').map(run => run.argv.includes('--prepare'))).toEqual([true, true])
  expect(moves(w, 'to-codex')).toHaveLength(1)
  expect((await pane.find({ type: 'Button', key: 'kite:handoff:receipt' }))?.props.label).toBe('Continued in Codex')
  await pane.press({ key: 'kite:handoff:receipt' })
  expect((await pane.find({ type: 'Text', text: 'Health 1' }))).toBeDefined()
  await pane.unmount()
  expectNothingTitled(w)
})

test('what the person typed: a key the check finds shows the card with no item taken, a health word is its dim line; Checking… while it runs; the provider the check names titles the card and the receipt', async ($, on) => {
  const typed = { to: 'Amazon Bedrock', secrets: 1, classes: { health: 1 }, items: [{ class: 'secret', label: 'ghp_••••••••' }, { class: 'health', label: M.label }] }
  const moved: Answer = { stdout: { thread: 'thr-0002', title: M.thread, opened: true, crossing: typed } }
  const w = world(on, { hold: true, answers: { 'to-codex --prepare': { stdout: typed }, 'to-codex': moved } })
  await start($, w)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  const pressed = pane.press({ key: 'kite:codex' })
  await w.clock.settle()
  expect((await pane.find({ type: 'Text', text: `${CHECKING}…` }))?.props.dimColor).toBe(true)
  expect(await pane.find({ type: 'Text', text: /^Goes to/ })).toBeUndefined()
  w.release()
  await pressed
  await w.clock.settle()
  expect(await pane.find({ type: 'Text', text: `${CHECKING}…` })).toBeUndefined()
  expect(await pane.find({ type: 'Text', text: 'Goes to Amazon Bedrock with this conversation' })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: 'ghp_••••••••' })).toBeDefined()
  expect((await pane.find({ type: 'Text', text: 'Key' }))?.props).toMatchObject({ color: RED })
  // The word is a mention, never a row: no term, no count.
  expect(await pane.find({ type: 'Text', text: M.label })).toBeUndefined()
  expect((await pane.find({ type: 'Text', text: 'Also mentions health' }))?.props).toMatchObject({ dimColor: true, size: 'footnote' })
  expect(moves(w, 'to-codex')).toHaveLength(0)
  await pane.press({ key: 'kite:handoff:continue' })
  expect(moves(w, 'to-codex')).toHaveLength(1)
  await pane.press({ key: 'kite:handoff:receipt' })
  expect(await pane.find({ type: 'Text', text: 'Amazon Bedrock' })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: 'Keys 1 · Health 1' })).toBeDefined()
  await pane.unmount()
  expectNothingTitled(w)
})

test('a local provider shows the same sensitive crossing card before the move', async ($, on) => {
  const local = { to: LOCAL, secrets: 1, classes: { health: 1 }, items: [{ class: 'secret', label: 'ghp_••••••••' }, { class: 'health', label: M.label }] }
  const w = world(on, { answers: { 'to-codex --prepare': { stdout: local }, 'to-codex': { stdout: { thread: 'thr-0003', title: M.thread, opened: true, crossing: local } } } })
  await start($, w)
  await takeHealth($, w)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  await pane.press({ key: 'kite:codex' })
  await w.clock.settle()
  expect(await pane.find({ type: 'Text', text: /^Goes to/ })).toBeDefined()
  expect(moves(w, 'to-codex')).toHaveLength(0)
  await pane.press({ key: 'kite:handoff:continue' })
  expect(moves(w, 'to-codex')).toHaveLength(1)
  expect((await pane.find({ type: 'Button', key: 'kite:handoff:receipt' }))?.props.label).toBe('Continued in Codex')
  await pane.press({ key: 'kite:handoff:receipt' })
  expect(await pane.find({ type: 'Text', text: LOCAL })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: 'Keys 1 · Health 1' })).toBeDefined()
  await pane.unmount()
  expectNothingTitled(w)
})

test('a check that fails runs no move, in both directions: into Codex it ends as Could not continue in Codex, its reason in the detail', async ($, on) => {
  const w = world(on, { answers: { 'to-codex --prepare': { exitCode: 1, stderr: 'kite: failed for private transcript path' }, 'codex-threads': threadsAnswer, 'from-codex --prepare': { exitCode: 1, stderr: 'kite: Codex timed out. Try again.' } } })
  await start($, w)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  await pane.press({ key: 'kite:codex' })
  await w.clock.settle()
  expect((await pane.find({ type: 'Button', key: 'kite:handoff:failed' }))?.props).toMatchObject({ label: HANDOFF_END.failed, plain: true })
  expect(await pane.find({ type: 'Text', text: 'Codex did not answer. Try again.' })).toBeUndefined()
  await pane.press({ key: 'kite:handoff:failed' })
  expect((await pane.find({ type: 'Text', text: HANDOFF_END.failed }))?.props.weight).toBe('semibold')
  expect(await pane.find({ type: 'Text', text: 'Codex did not answer. Try again.' })).toBeDefined()
  await pane.press({ key: 'kite:close' })
  await pane.press({ key: 'kite:codex:11111111-2222-4000-8000-00000000000a' })
  expect(await pane.find({ type: 'Text', text: 'Codex timed out. Try again.' })).toBeDefined()
  expect([moves(w, 'to-codex'), moves(w, 'from-codex'), w.appended]).toEqual([[], [], []])
  await pane.unmount()
})

test('Codex did not come forward: the line offers Open in Codex, which runs kite handoff open on the same thread; opened, the offer goes', async ($, on) => {
  const answers: Partial<Record<Command, Answer>> = {
    'to-codex': { stdout: { thread: 'thr-0001', title: M.thread, opened: false, crossing: { to: 'OpenAI', secrets: 0, classes: {}, items: [] } } },
    open: { exitCode: 1, stderr: 'kite: Codex did not open. Open the conversation in Codex.\n' },
  }
  const w = world(on, { answers })
  await start($, w)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  await pane.press({ key: 'kite:codex' })
  await w.clock.settle()
  // The line is the offer; not yet `Continued in Codex`.
  expect((await pane.find({ type: 'Button', key: 'kite:handoff:open' }))?.props).toMatchObject({ label: 'Open in Codex', plain: true })
  expect(await pane.find({ type: 'Button', key: 'kite:handoff:receipt' })).toBeUndefined()
  // The line does not repeat the conversation's title; its receipt names the thread.
  expect(await pane.find({ type: 'Text', text: M.thread })).toBeUndefined()
  await pane.press({ key: 'kite:handoff:open' })
  expect(w.runs.at(-1)).toEqual({ argv: [KITE, 'handoff', 'open', 'thr-0001', '--json'], timeoutMs: RUN_MS })
  // Not opened again: the offer stays for another try, the line keeps its receipt and shows the command's reason.
  expect(await pane.find({ type: 'Button', key: 'kite:handoff:open' })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: 'Codex did not open. Open the conversation in Codex.' })).toBeDefined()
  answers.open = { stdout: { thread: 'thr-0001', opened: true } }
  await pane.press({ key: 'kite:handoff:open' })
  expect(await pane.find({ type: 'Button', key: 'kite:handoff:open' })).toBeUndefined()
  expect((await pane.find({ type: 'Button', key: 'kite:handoff:receipt' }))?.props.label).toBe('Continued in Codex')
  const term = await $.ui.mount({ plugin: 'kite', surface: 'terminal', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  expect(await term.find({ type: 'Button', key: 'kite:handoff:open' })).toBeUndefined()
  await term.unmount()
  await pane.unmount()
  expectNothingTitled(w)
})

test('the card holds at most five rows and a dim +N more; the terminal draws it in text with the same two buttons', () => {
  const rows = crossingOf(taskView({ sessionId: 's', items: Array.from({ length: 7 }, (_, i) => item({ id: `k${i}:0`, title: `file-${i}`, level: 'private', reason: 'money' })) }), 'OpenAI').items
  const el = (type: string) => (props: Record<string, unknown>) => ({ type, props }) as never
  const tree = JSON.stringify(crossingCard({ Box: el('Box'), Text: el('Text'), Button: el('Button') }, { to: 'OpenAI', rows }, 'auto', { answer: () => () => undefined }))
  expect(tree.match(/file-\d/g)).toEqual(['file-0', 'file-1', 'file-2', 'file-3', 'file-4'])
  expect(tree).toContain('+2 more')
  expect(tree).toContain('■')
  expect(tree.match(/kite:handoff:(continue|cancel)/g)).toEqual(['kite:handoff:continue', 'kite:handoff:cancel'])
})

test('a failed move ends as Could not continue in Codex; the detail holds the command\'s one line, and /kite codex says how it ended', async ($, on) => {
  const failing = world(on, { answers: { 'to-codex': { exitCode: 1, stderr: 'kite: Codex is not installed. Install the Codex app or CLI and try again.\n' } } })
  await start($, failing)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  const said = await $.command.run({ command: 'kite', args: 'codex', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } })
  expect(said).toMatchObject({ text: 'Codex is not installed. Install the Codex app or CLI and try again.' })
  await failing.clock.settle()
  expect((await pane.find({ type: 'Button', key: 'kite:handoff:failed' }))?.props.label).toBe(HANDOFF_END.failed)
  await pane.press({ key: 'kite:handoff:failed' })
  expect(await pane.find({ type: 'Text', text: 'Codex is not installed. Install the Codex app or CLI and try again.' })).toBeDefined()
  await pane.unmount()
})

test('without kite.json: /kite codex prints the setup line, the pane shows it, the menu has no row and no command runs', async ($, on) => {
  const w = world(on, { hasKite: false })
  await start($, w)
  const said = await $.command.run({ command: 'kite', args: 'codex', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } })
  expect(said).toMatchObject({ text: MISSING_KITE })
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  await w.clock.settle()
  expect(await pane.find({ type: 'Text', text: MISSING_KITE })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: 'In Codex' })).toBeUndefined()
  const menu = await $.ui.mount(MENU)
  expect(await menu.findAll({ type: 'Button' })).toHaveLength(0)
  expect(w.runs).toEqual([])
  await menu.unmount()
  await pane.unmount()
})

test('the menu on a transcript row: one Continue in Codex row; picking it opens the pane on the card; /kite codex does the same', async ($, on) => {
  const w = world(on, { answers: { 'to-codex': toCodexAnswer } })
  await start($, w)
  await takeHealth($, w)
  const menu = await $.ui.mount(MENU)
  expect((await menu.findAll({ type: 'Button' })).map(b => b.props.label)).toEqual(['Continue in Codex'])
  await menu.press({ key: 'kite:codex' })
  await menu.unmount()
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  expect(await pane.find({ type: 'Text', text: 'Goes to OpenAI with this conversation' })).toBeDefined()
  expect(w.runs.filter(run => run.argv[2] === 'to-codex').map(run => run.argv.includes('--prepare'))).toEqual([true])
  await pane.press({ key: 'kite:handoff:cancel' })
  const said = await $.command.run({ command: 'kite', args: 'codex', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } })
  expect(String((said as { text?: string }).text)).toContain('Goes to OpenAI with this conversation')
  expect(await pane.find({ type: 'Button', key: 'kite:handoff:continue' })).toBeDefined()
  // The menu row and /kite codex each ran the check, and neither the move.
  expect(w.runs.filter(run => run.argv[2] === 'to-codex').map(run => run.argv.includes('--prepare'))).toEqual([true, true])
  await pane.unmount()
})

const CHANGED_ANSWER: Answer = { exitCode: 1, stderr: 'kite: This conversation changed; press again\n' }
const SLASH_CODEX = { command: 'kite', args: 'codex', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } } as const

/** A move into Codex that answers `changed` the first time it runs, then moves. */
function changedOnce(w: () => ReturnType<typeof world>): Partial<Record<Command, Answer>> {
  return { get 'to-codex'() { return moves(w(), 'to-codex').length === 0 ? CHANGED_ANSWER : toCodexAnswer } }
}

test('/kite codex, then Continue: the transcript changed by the command\'s own output is checked once more, and the move runs when the card would be the same', async ($, on) => {
  const w: ReturnType<typeof world> = world(on, { answers: changedOnce(() => w) })
  await start($, w)
  await takeHealth($, w)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  const said = await $.command.run(SLASH_CODEX)
  expect(String((said as { text?: string }).text)).toContain('Goes to OpenAI with this conversation')
  await pane.press({ key: 'kite:handoff:continue' })
  await w.clock.settle()
  expect(w.runs.filter(run => run.argv[2] === 'to-codex').map(run => run.argv.includes('--prepare'))).toEqual([true, true])
  expect(moves(w, 'to-codex')).toHaveLength(2)
  expect(JSON.parse(moves(w, 'to-codex')[1]!.stdin!)).toMatchObject({ source: LIVE, destination: 'Codex', crossing: { to: 'OpenAI' } })
  expect((await pane.find({ type: 'Button', key: 'kite:handoff:receipt' }))?.props.label).toBe('Continued in Codex')
  await pane.unmount()
  expectNothingTitled(w)
})

test('/kite codex, then Continue: a second check that would change the card shows the new card and moves nothing until it is answered', async ($, on) => {
  let prepares = 0
  const w: ReturnType<typeof world> = world(on, {
    answers: changedOnce(() => w),
    changePrepared: prepared => {
      if (++prepares === 2) prepared.crossing = { to: 'OpenAI', secrets: 1, classes: {}, items: [{ class: 'secret', label: 'ghp_••••••••' }] }
    },
  })
  await start($, w)
  await takeHealth($, w)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  await $.command.run(SLASH_CODEX)
  expect(await pane.find({ type: 'Text', text: 'ghp_••••••••' })).toBeUndefined()
  await pane.press({ key: 'kite:handoff:continue' })
  await w.clock.settle()
  expect([prepares, moves(w, 'to-codex').length]).toEqual([2, 1])
  expect(await pane.find({ type: 'Text', text: 'ghp_••••••••' })).toBeDefined()
  expect(await pane.find({ type: 'Button', key: 'kite:handoff:continue' })).toBeDefined()
  await pane.press({ key: 'kite:handoff:continue' })
  await w.clock.settle()
  expect([prepares, moves(w, 'to-codex').length]).toEqual([2, 2])
  expect(JSON.parse(moves(w, 'to-codex')[1]!.stdin!)).toMatchObject({ crossing: { secrets: 1 } })
  expect((await pane.find({ type: 'Button', key: 'kite:handoff:receipt' }))?.props.label).toBe('Continued in Codex')
  await pane.unmount()
})

test('a card shown by a press is not checked again: a changed conversation ends as Could not continue in Codex', async ($, on) => {
  const w = world(on, { answers: { 'to-codex': CHANGED_ANSWER } })
  await start($, w)
  await takeHealth($, w)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  await pane.press({ key: 'kite:codex' })
  await pane.press({ key: 'kite:handoff:continue' })
  await w.clock.settle()
  expect(w.runs.filter(run => run.argv[2] === 'to-codex').map(run => run.argv.includes('--prepare'))).toEqual([true])
  expect(moves(w, 'to-codex')).toHaveLength(1)
  expect((await pane.find({ type: 'Button', key: 'kite:handoff:failed' }))?.props.label).toBe(HANDOFF_END.failed)
  await pane.unmount()
})

test('every move into Codex ends in one line: Checking…, the card, Continuing in Codex… for as long as the import takes, then Continued in Codex, which opens the receipt', async ($, on) => {
  const w = world(on, { hold: true, holdMove: true, answers: { 'to-codex': toCodexAnswer } })
  await start($, w)
  await takeHealth($, w)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  const lineOf = async (): Promise<string> => {
    const drawn = JSON.stringify(await pane.drawn())
    return [`${CHECKING}…`, 'Goes to OpenAI', 'Continuing in Codex…', HANDOFF_END.done, HANDOFF_END.open, HANDOFF_END.failed].filter(words => drawn.includes(words)).join(' | ')
  }
  const checked = pane.press({ key: 'kite:codex' })
  await w.clock.settle()
  expect(await lineOf()).toBe(`${CHECKING}…`)
  w.release()
  await checked
  expect(await lineOf()).toBe('Goes to OpenAI')
  const moved = pane.press({ key: 'kite:handoff:continue' })
  await w.clock.settle()
  expect(await lineOf()).toBe('Continuing in Codex…')
  // A real import takes long: the pane keeps looking, and the line stays until the command answers.
  for (let i = 0; i < 6; i++) await w.clock.advance(10_000)
  await w.clock.settle()
  expect(await lineOf()).toBe('Continuing in Codex…')
  w.releaseMove()
  await moved
  await w.clock.advance(LOOK_MS)
  await w.clock.settle()
  expect(await lineOf()).toBe(HANDOFF_END.done)
  // The line does not repeat the conversation's title; its receipt names the thread.
  expect(await pane.find({ type: 'Text', text: M.thread })).toBeUndefined()
  await pane.press({ key: 'kite:handoff:receipt' })
  expect((await pane.find({ type: 'Text', text: 'thr-0001' }))?.props.mono).toBe(true)
  await pane.unmount()
  expectNothingTitled(w)
})

test('a move whose command never answers ends as Could not continue in Codex once RUN_MS and a grace have passed; the next press runs again', async ($, on) => {
  const w = world(on, { holdMove: true, answers: { 'to-codex': toCodexAnswer } })
  await start($, w)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  void pane.press({ key: 'kite:codex' })
  await w.clock.settle()
  expect(await pane.find({ type: 'Text', text: 'Continuing in Codex…' })).toBeDefined()
  await w.clock.advance(RUN_MS + STALE_MS + 2 * LOOK_MS)
  await w.clock.settle()
  expect((await pane.find({ type: 'Button', key: 'kite:handoff:failed' }))?.props.label).toBe(HANDOFF_END.failed)
  await pane.press({ key: 'kite:handoff:failed' })
  expect(await pane.find({ type: 'Text', text: 'Codex timed out. Try again.' })).toBeDefined()
  await pane.press({ key: 'kite:close' })
  // Not held by the run that never ended: a new press checks again.
  const before = w.runs.filter(run => run.argv.includes('--prepare')).length
  void pane.press({ key: 'kite:codex' })
  await w.clock.settle()
  expect(w.runs.filter(run => run.argv.includes('--prepare')).length).toBe(before + 1)
  w.releaseMove()
  await w.clock.settle()
  await pane.unmount()
})

test('while a run is on, each drawing asks for one more in LOOK_MS with its own $, so a redraw the run asked for and lost is made up; past RUN_MS and the grace the run ends', () => {
  __handoffTest.reset()
  const timers: { ms: number; fn: () => void; isCancelled: boolean }[] = []
  let redraws = 0
  const $ = {
    clock: { after: (ms: number, fn: () => void) => { const timer = { ms, fn, isCancelled: false }; timers.push(timer); return { cancel: () => { timer.isCancelled = true } } } },
    ui: { invalidate: () => { redraws++ } },
  } as unknown as Parameters<typeof lookAgain>[0]
  // Nothing running: nothing asked.
  lookAgain($, SESSION, NOW)
  expect(timers).toHaveLength(0)
  __handoffTest.running(SESSION, NOW)
  lookAgain($, SESSION, NOW + 1_000)
  lookAgain($, SESSION, NOW + 2_000)
  // One timer at a time: a later drawing's replaces the earlier one.
  expect(timers.map(timer => [timer.ms, timer.isCancelled])).toEqual([[LOOK_MS, true], [LOOK_MS, false]])
  timers[1]!.fn()
  expect(redraws).toBe(1)
  // Another session's drawing asks nothing of this run.
  lookAgain($, 'another-session', NOW + 3_000)
  expect(timers).toHaveLength(2)
  // Past RUN_MS and the grace: the run ends as not finished, and asks no more.
  lookAgain($, SESSION, NOW + RUN_MS + STALE_MS + 1)
  expect(timers).toHaveLength(2)
  expect(handoffView(SESSION).line).toEqual({ state: 'error', text: 'Codex timed out. Try again.', direction: 'to-codex' })
  __handoffTest.reset()
})

test('words alone never raise the card: a check that finds only mentions goes straight through, the command still counts them for its receipt', async ($, on) => {
  const words = { to: 'OpenAI', secrets: 0, classes: { health: 1, money: 2 }, items: [{ class: 'health', label: 'dentist' }, { class: 'money', label: 'invoice' }] }
  const w = world(on, { answers: { 'to-codex --prepare': { stdout: words }, 'to-codex': { stdout: { thread: 'thr-0004', title: M.thread, opened: true, crossing: words } } } })
  await start($, w)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  await pane.press({ key: 'kite:codex' })
  await w.clock.settle()
  expect(await pane.find({ type: 'Text', text: /^Goes to/ })).toBeUndefined()
  expect(moves(w, 'to-codex')).toHaveLength(1)
  await pane.press({ key: 'kite:handoff:receipt' })
  expect(await pane.find({ type: 'Text', text: 'Health 1 · Money 2' })).toBeDefined()
  await pane.unmount()
  expectNothingTitled(w)
})

// ------------------------------------------------------------ a Codex conversation here

test('In Codex loads as the pane opens: title and age, newest first; Continue here shows the card for Anthropic, then appends one row', async ($, on) => {
  const crossing = { to: 'Anthropic', secrets: 1, classes: { health: 1 }, items: [{ class: 'secret', label: 'sk-a••••••••' }, { class: 'health', label: M.label }] }
  const fromCodex: Answer = { stdout: { thread: '11111111-2222-4000-8000-00000000000a', title: M.codex, text: `User: ${M.packet}\n\nCodex: done`, turns: 6, omitted: 1, masked: 1, crossing } }
  const w = world(on, { answers: { 'codex-threads': threadsAnswer, 'from-codex --prepare': { stdout: crossing }, 'from-codex': fromCodex } })
  await start($, w)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  await w.clock.advance(10)
  await w.clock.settle()
  expect(w.runs.map(run => run.argv.slice(1))).toEqual([['handoff', 'codex-threads', '--json']])
  expect((await pane.find({ type: 'Text', text: 'In Codex' }))?.props.weight).toBe('semibold')
  expect(await pane.find({ type: 'Text', text: M.codex })).toBeDefined()
  expect((await pane.find({ type: 'Text', text: '3h' }))?.props.dimColor).toBe(true)
  expect((await pane.find({ type: 'Text', text: '2d' }))?.props.dimColor).toBe(true)
  expect((await pane.find({ type: 'Button', key: 'kite:codex:11111111-2222-4000-8000-00000000000a' }))?.props.label).toBe('Continue here')
  // Drawn again, it is not read again; the refresh reads it anew.
  await $.session.measure({ context: { tokens: 1_000, window: 1_000_000, percent: 0 }, rateLimits: [], changed: ['context'] })
  await w.clock.advance(10)
  await w.clock.settle()
  expect(w.runs).toHaveLength(1)
  await pane.press({ key: 'kite:codex:refresh' })
  expect(w.runs).toHaveLength(2)

  await pane.press({ key: 'kite:codex:11111111-2222-4000-8000-00000000000a' })
  // The packet is prepared once. Only execution records its export.
  expect(w.runs.at(-1)?.argv.slice(1)).toEqual(['handoff', 'from-codex', '11111111-2222-4000-8000-00000000000a', '--destination', SESSION, '--provider', 'Anthropic', '--prepare', '--json'])
  expect(moves(w, 'from-codex')).toHaveLength(0)
  expect(await pane.find({ type: 'Text', text: 'Goes to Anthropic with this conversation' })).toBeDefined()
  expect((await pane.find({ type: 'Text', text: 'Masked' }))?.props.dimColor).toBe(true)
  expect((await pane.find({ type: 'Text', text: 'Also mentions health' }))?.props.dimColor).toBe(true)
  expect(w.appended).toEqual([])
  await pane.press({ key: 'kite:handoff:continue' })
  expect(moves(w, 'from-codex').map(run => run.argv.slice(1))).toEqual([['handoff', 'execute', '--json']])
  // The plugin supplies the heading and omission count when it appends the packet.
  expect(w.appended).toEqual([`Continuing a Codex conversation: ${M.codex}\n\n1 earlier turn left out.\n\nUser: ${M.packet}\n\nCodex: done`])
  expect((await pane.find({ type: 'Button', key: 'kite:handoff:receipt' }))?.props.label).toBe('Continued from Codex')
  await pane.press({ key: 'kite:handoff:receipt' })
  expect(await pane.find({ type: 'Text', text: 'Keys 1 masked · Health 1' })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: '6, 1 older one left out' })).toBeDefined()
  await pane.unmount()
  expectNothingTitled(w)
})

test('a passport filename alone requires confirmation before export or append', async ($, on) => {
  const thread = '11111111-2222-4000-8000-00000000000a'
  const packet = { thread, title: 'Review', text: '', tools: [{ name: 'shell', input: 'cat ~/Documents/passport_scan.txt' }], turns: 1, omitted: 0, masked: 0 }
  const w = world(on, { answers: { 'codex-threads': threadsAnswer, 'from-codex': { stdout: packet } } })
  await start($, w)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  await w.clock.advance(10)
  await w.clock.settle()
  await pane.press({ key: 'kite:codex:' + thread })
  expect(w.appended).toEqual([])
  expect(moves(w, 'from-codex')).toHaveLength(0)
  expect(await pane.find({ type: 'Text', text: 'passport_scan.txt' })).toBeDefined()
  expect((await pane.find({ type: 'Text', text: 'Identity' }))?.props.color).toBe(RED)
  await pane.press({ key: 'kite:handoff:cancel' })
  expect(w.appended).toEqual([])
  expect(moves(w, 'from-codex')).toHaveLength(0)
  await pane.press({ key: 'kite:codex:' + thread })
  await pane.press({ key: 'kite:handoff:continue' })
  expect(w.appended).toHaveLength(1)
  expect(w.appended[0]).toContain('passport_scan.txt')
  expect(moves(w, 'from-codex')).toHaveLength(1)
  expect(JSON.parse(moves(w, 'from-codex')[0]!.stdin!).crossing).toMatchObject({
    secrets: 0, classes: { identity: 1 }, items: [{ class: 'identity', label: 'passport_scan.txt' }],
  })
  await pane.unmount()
})

test('edits, JSON file arguments and complete names in clipped commands are checked as names', async ($, on) => {
  const thread = '11111111-2222-4000-8000-00000000000a'
  const tools = [
    { name: 'edit', input: 'src/passport_edit.txt' },
    { name: 'Read', input: 'input: {"file_path":"/projects/passport_read.pdf"}' },
    { name: 'shell', input: 'cat "passport scan.png" && printf ' + 'x'.repeat(85) + '…' },
    { name: 'shell', input: 'cat /projects/passport_shell.pdf' },
    { name: 'lookup', input: '{"file":"passport_lookup.jpg"}' },
    { name: 'web search', input: 'passport renewal' },
    { name: 'edit', input: 'src/passport-local-setup.md' },
  ]
  const packet = { thread, title: 'Review', text: 'User: Explain passport renewal.', tools, turns: 1, omitted: 0, masked: 0 }
  const w = world(on, { answers: { 'codex-threads': threadsAnswer, 'from-codex': { stdout: packet } } })
  await start($, w)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  await w.clock.advance(10)
  await w.clock.settle()
  await pane.press({ key: 'kite:codex:' + thread })
  expect(w.appended).toEqual([])
  for (const label of ['passport_edit.txt', 'passport_read.pdf', 'passport scan.png', 'passport_shell.pdf', 'passport_lookup.jpg']) {
    expect(await pane.find({ type: 'Text', text: label })).toBeDefined()
  }
  expect((await pane.findAll({ type: 'Text', text: 'Identity' })).map(row => row.props.color)).toEqual([RED, RED, RED, RED, RED])
  expect(moves(w, 'from-codex')).toHaveLength(0)
  await pane.press({ key: 'kite:handoff:continue' })
  expect(w.appended).toHaveLength(1)
  expect(JSON.parse(moves(w, 'from-codex')[0]!.stdin!).crossing.classes).toEqual({ identity: 5 })
  await pane.unmount()
})

test('a Codex conversation with nothing sensitive is appended on one press; Continue here shows on hover on the desktop, always on the terminal', async ($, on) => {
  const plain: Answer = { stdout: { thread: '11111111-2222-4000-8000-00000000000b', title: 'Port the parser', text: 'User: port it', turns: 2, omitted: 0, masked: 0, crossing: { to: 'Anthropic', secrets: 0, classes: {}, items: [] } } }
  const w = world(on, { answers: { 'codex-threads': threadsAnswer, 'from-codex': plain } })
  await start($, w)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  await w.clock.advance(10)
  await w.clock.settle()
  // At rest the titles keep the line; the row's hover reveals its button.
  const drawn = JSON.stringify(await pane.drawn())
  expect([drawn.match(/"display":"none"/g)?.length, drawn.match(/"hover":\{"display":"flex"\}/g)?.length]).toEqual([2, 2])
  const term = await $.ui.mount({ plugin: 'kite', surface: 'terminal', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  expect((await term.find({ type: 'Button', key: 'kite:codex:11111111-2222-4000-8000-00000000000b' }))?.props.label).toBe('Continue here')
  expect(JSON.stringify(await term.drawn())).not.toContain('"display":"none"')
  await term.unmount()
  await pane.press({ key: 'kite:codex:11111111-2222-4000-8000-00000000000b' })
  expect(await pane.find({ type: 'Text', text: /^Goes to/ })).toBeUndefined()
  expect(w.runs.filter(run => run.argv[2] === 'from-codex').map(run => run.argv.slice(3))).toEqual([['11111111-2222-4000-8000-00000000000b', '--destination', SESSION, '--provider', 'Anthropic', '--prepare', '--json']])
  expect(w.appended).toEqual(['Continuing a Codex conversation: Port the parser\n\nUser: port it'])
  expect((await pane.find({ type: 'Button', key: 'kite:handoff:receipt' }))?.props.label).toBe('Continued from Codex')
  await pane.unmount()
})

test('In Codex is absent where the command fails (Codex missing) and where kite.json is missing', async ($, on) => {
  const w = world(on, { answers: { 'codex-threads': { exitCode: 1, stderr: 'kite: error: Codex is not installed' } } })
  await start($, w)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  await w.clock.advance(10)
  await w.clock.settle()
  expect(w.runs).toHaveLength(1)
  expect(await pane.find({ type: 'Text', text: 'In Codex' })).toBeUndefined()
  expect(await pane.find({ type: 'Button', key: 'kite:codex:refresh' })).toBeUndefined()
  await pane.unmount()
})

test('a typed tool with complete input identifies a command, read or image', () => {
  expect(toolCall({ name: 'shell', input: 'cat ~/Documents/plan.md' })).toEqual({ tool: 'Bash', input: { command: 'cat ~/Documents/plan.md' } })
  expect(toolCall({ name: 'view image', input: 'pier.png' })).toEqual({ tool: 'Read', input: { file_path: 'pier.png' } })
  expect(toolCall({ name: 'Bash', input: 'command: cat .env' })).toEqual({ tool: 'Bash', input: { command: 'cat .env' } })
  expect(toolCall({ name: 'Read', input: 'file: agenda.txt' })).toEqual({ tool: 'Read', input: { file_path: 'agenda.txt' } })
  expect(toolCall({ name: 'Bash', input: 'description: Show the plan' })).toBeUndefined()
  expect(toolCall({ name: 'edit', input: 'src/a.ts' })).toBeUndefined()
  expect(toolCall({ name: 'shell', input: 'cat ' + 'a'.repeat(116) })).toBeUndefined()
})

test('a Codex conversation appended here shows what came with it as From Codex: masked keys as masked, the names its typed calls carry, its words in one dim line; nothing of it is kept', async ($, on) => {
  const crossing = { to: 'Anthropic', secrets: 1, classes: { health: 1 }, items: [{ class: 'secret', label: 'sk-a••••••••' }, { class: 'health', label: M.label }] }
  const text = `User: check the papers for ${M.packet}\n\nCodex: the key is sk-a•••••••• and the lab results are back`
  const tools = [
    { name: 'shell', input: 'cat ~/Documents/passport_scan.txt' },
    { name: 'shell', input: 'cat .env' },
    { name: 'Read', input: `file: ${HOME}/Documents/${M.event}.txt` },
    { name: 'shell', input: 'git status' },
  ]
  const fromCodex: Answer = { stdout: { thread: '11111111-2222-4000-8000-00000000000a', title: M.codex, text, tools, turns: 2, omitted: 0, masked: 1, crossing } }
  const w = world(on, { answers: { 'codex-threads': threadsAnswer, 'from-codex --prepare': { stdout: crossing }, 'from-codex': fromCodex } })
  await start($, w)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  await w.clock.advance(10)
  await w.clock.settle()
  expect(await pane.find({ type: 'Text', text: 'Nothing taken yet' })).toBeDefined()
  await pane.press({ key: 'kite:codex:11111111-2222-4000-8000-00000000000a' })
  // The card stands alone until it is answered.
  expect(await pane.find({ type: 'Text', text: 'From Codex' })).toBeUndefined()
  await pane.press({ key: 'kite:handoff:continue' })
  expect((await pane.find({ type: 'Text', text: 'From Codex' }))?.props.weight).toBe('semibold')
  // Keys first, the masked one as it left the command; then the names, high before the rest. Git status names nothing, a mail search brings no mail.
  const drawn = JSON.stringify(await pane.drawn())
  const order = ['sk-a••••••••', '"Masked"', '".env"', '"Name only"', 'passport_scan.txt', '"Identity"', `${M.event}.txt`].map(text => drawn.indexOf(text))
  expect(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1]!))).toBe(true)
  expect((await pane.find({ type: 'Text', text: '4' }))?.props.dimColor).toBe(true)
  expect((await pane.find({ type: 'Text', text: 'Masked' }))?.props.dimColor).toBe(true)
  expect((await pane.find({ type: 'Text', text: 'Name only' }))?.props.dimColor).toBe(true)
  expect((await pane.find({ type: 'Text', text: 'Identity' }))?.props.color).toBe(RED)
  expect((await pane.find({ type: 'Text', text: 'Also mentions health' }))?.props.dimColor).toBe(true)
  // The conversation is not empty: what came with it stands where the empty start was.
  expect(await pane.find({ type: 'Text', text: 'Nothing taken yet' })).toBeUndefined()
  const term = await $.ui.mount({ plugin: 'kite', surface: 'terminal', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  expect(await term.find({ type: 'Text', text: 'From Codex' })).toBeDefined()
  expect(await term.find({ type: 'Text', text: 'passport_scan.txt' })).toBeDefined()
  await term.unmount()
  await pane.unmount()
  expectNothingTitled(w)
})

test('a Codex conversation that brought no key, no named file and no word leaves no From Codex group', async ($, on) => {
  const plain: Answer = { stdout: { thread: '11111111-2222-4000-8000-00000000000b', title: 'Port the parser', text: 'User: port it\n\n[tool] shell: git status', turns: 1, omitted: 0, masked: 0, crossing: { to: 'Anthropic', secrets: 0, classes: {}, items: [] } } }
  const w = world(on, { answers: { 'codex-threads': threadsAnswer, 'from-codex': plain } })
  await start($, w)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  await w.clock.advance(10)
  await w.clock.settle()
  await pane.press({ key: 'kite:codex:11111111-2222-4000-8000-00000000000b' })
  expect(w.appended).toHaveLength(1)
  expect(await pane.find({ type: 'Text', text: 'From Codex' })).toBeUndefined()
  expect(await pane.find({ type: 'Text', text: 'Nothing taken yet' })).toBeDefined()
  await pane.unmount()
})

test('two simultaneous reverse presses append once', async ($, on) => {
  const plain: Answer = { stdout: { thread: '11111111-2222-4000-8000-00000000000a', title: 'Review', text: 'User: Test', turns: 1, omitted: 0, masked: 0, crossing: { to: 'Anthropic', classes: {}, items: [] } } }
  const w = world(on, { answers: { 'codex-threads': threadsAnswer, 'from-codex': plain } })
  await start($, w)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  await w.clock.advance(10)
  await w.clock.settle()
  await Promise.all([pane.press({ key: 'kite:codex:11111111-2222-4000-8000-00000000000a' }), pane.press({ key: 'kite:codex:11111111-2222-4000-8000-00000000000a' })])
  await pane.unmount()
  expect(w.appended.length).toBe(1)
})

test('imported tools come from the checked packet while quoted examples stay words', async ($, on) => {
  const crossing = NOTHING['from-codex --prepare']!.stdout
  const packet = { thread: '11111111-2222-4000-8000-00000000000a', title: 'Fictional agenda', turns: 3, omitted: 0, masked: 0, ...importedThread.expected }
  const w = world(on, { answers: { 'codex-threads': threadsAnswer, 'from-codex': { stdout: { ...packet, crossing } } } })
  await start($, w)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  await w.clock.advance(10)
  await w.clock.settle()
  await pane.press({ key: 'kite:codex:11111111-2222-4000-8000-00000000000a' })
  expect(w.appended).toHaveLength(1)
  expect(w.appended[0]).toContain(importedThread.expected.text)
  expect(w.appended[0]).toContain('[tool] Read: file: agenda.txt')
  expect(await pane.find({ type: 'Text', text: 'quoted-only.txt' })).toBeUndefined()
  expect(JSON.parse(moves(w, 'from-codex')[0]!.stdin!).packet.tools).toEqual(importedThread.expected.tools)
  await pane.unmount()
})

test('an incomplete check never starts an import', async ($, on) => {
  const w = world(on, { answers: { 'to-codex --prepare': { stdout: {} }, 'to-codex': toCodexAnswer } })
  await start($, w)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  await pane.press({ key: 'kite:codex' })
  expect(moves(w, 'to-codex')).toHaveLength(0)
  await pane.unmount()
})

test('a malformed provider, revision, count or item never authorizes execution', async ($, on) => {
  const breaking = [
    (p: Record<string, unknown>) => { p.provider = 'Changed provider' },
    (p: Record<string, unknown>) => { p.revision = { size: -1, mtime: '12345' } },
    (p: Record<string, unknown>) => { p.crossing = { to: 'OpenAI', secrets: 1, classes: {}, items: [] } },
    (p: Record<string, unknown>) => { p.crossing = { to: 'OpenAI', secrets: 0, classes: { health: 1.5 }, items: [] } },
    (p: Record<string, unknown>) => { p.crossing = { to: 'OpenAI', secrets: 0, classes: {}, items: [{ label: 'orphan' }] } },
  ]
  const w = world(on, { changePrepared: prepared => breaking.shift()?.(prepared) })
  await start($, w)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  for (let i = breaking.length; i > 0; i--) {
    await pane.press({ key: 'kite:codex' })
    expect(moves(w, 'to-codex')).toHaveLength(0)
    await pane.press({ key: 'kite:handoff:failed' })
    expect(await pane.find({ type: 'Text', text: 'The handoff check was incomplete. Press again.' })).toBeDefined()
    await pane.press({ key: 'kite:close' })
  }
  await pane.unmount()
})

test('a truncated prepare answer never authorizes execution even when the remaining JSON parses', async ($, on) => {
  const w = world(on, { truncate: true })
  await start($, w)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  await pane.press({ key: 'kite:codex' })
  expect(moves(w, 'to-codex')).toHaveLength(0)
  await pane.press({ key: 'kite:handoff:failed' })
  expect(await pane.find({ type: 'Text', text: 'The handoff check was incomplete. Press again.' })).toBeDefined()
  await pane.unmount()
})

test('a calendar credential is masked in the card label', async ($, on) => {
  const original = calendarResult
  const marker = 'orchard-blossom'
  try {
    calendarResult = original.replace(M.event, 'DB_PASSWORD=' + marker)
    const w = world(on)
    await start($, w)
    await takeHealth($, w)
    const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
    await pane.press({ key: 'kite:codex' })
    expect(await pane.find({ type: 'Text', text: 'Goes to OpenAI with this conversation' })).toBeDefined()
    expect(JSON.stringify(await pane.drawn()).includes(marker)).toBe(false)
    await pane.unmount()
  } finally { calendarResult = original }
})

test('a plugin-origin command starts no check and shows no card', async ($, on) => {
  const summary = { to: 'OpenAI', secrets: 1, classes: {}, items: [{ class: 'secret', label: 'masked' }] }
  const w = world(on, { answers: { 'to-codex --prepare': { stdout: summary } } })
  await start($, w)
  const said = await $.command.run({ command: 'kite', args: 'codex', origin: { kind: 'plugin', name: 'fixture' }, presentation: { isFullscreen: true, columns: 120 } })
  expect(said.text ?? '').toBe('')
  expect(w.runs.filter(run => run.argv[2] === 'to-codex')).toHaveLength(0)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  expect(await pane.find({ type: 'Button', key: 'kite:handoff:continue' })).toBeUndefined()
  await pane.unmount()
})

for (const surface of ['desktop', 'terminal'] as const) test(`a pending card takes priority over an open detail on the ${surface}`, async ($, on) => {
  const w = world(on)
  await start($, w)
  await takeHealth($, w)
  const pane = await $.ui.mount({ plugin: 'kite', surface, component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  const opener = (await pane.findAll({ type: 'Button' })).map(b => b.key).find(k => k?.startsWith('open'))
  expect(opener).toBeDefined()
  await pane.press({ key: opener! })
  const said = await $.command.run({ command: 'kite', args: 'codex', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 120 } })
  expect(said.text).toContain('Goes to OpenAI')
  expect(await pane.find({ type: 'Button', key: 'kite:handoff:continue' })).toBeDefined()
  expect(await pane.find({ type: 'Button', key: 'kite:close' })).toBeUndefined()
  await pane.unmount()
})

test('a change of Claude session during a pending check prevents the append', async ($, on) => {
  const plain: Answer = { stdout: { thread: '11111111-2222-4000-8000-00000000000a', title: 'Review', text: 'User: Test', turns: 1, omitted: 0, masked: 0, crossing: { to: 'Anthropic', classes: {}, items: [] } } }
  const w = world(on, { hold: true, answers: { 'codex-threads': threadsAnswer, 'from-codex': plain } })
  await start($, w)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  await w.clock.advance(10)
  await w.clock.settle()
  const pending = pane.press({ key: 'kite:codex:11111111-2222-4000-8000-00000000000a' })
  await w.clock.settle()
  expect(w.runs.filter(run => run.argv.includes('--prepare'))).toHaveLength(1)
  await pane.unmount()
  w.switchSession('second-session')
  await $.session.start({ cwd: REPO, surface: 'desktop', isInteractive: true })
  await w.clock.settle()
  w.release()
  await pending
  expect(w.appendSessions).toEqual([])
})

test('a host diagnostic stays out of every handoff error line', () => {
  const diagnostic = 'private diagnostic orchard'
  expect(errorOf({ stdout: JSON.stringify({ error: diagnostic }), stderr: diagnostic })).not.toContain(diagnostic)
  expect(errorOf({ stdout: '', stderr: diagnostic })).not.toContain(diagnostic)
})

test('a later prompt assignment masks the earlier event title in the pane', async ($, on) => {
  const original = calendarResult
  const value = 'orchard-blossom'
  try {
    calendarResult = original.replace(M.event, value)
    const w = world(on)
    await start($, w)
    await takeHealth($, w)
    await $.prompt.submit({ text: 'DB_PASSWORD=' + value, wait: false, origin: { kind: 'composer' } })
    await w.clock.advance(500)
    await w.capture.task(task => task.hasTitle)
    const pane = await $.ui.mount({ plugin: 'kite', surface: 'terminal', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
    expect(JSON.stringify(await pane.drawn())).toContain('follow-up')
    expect(JSON.stringify(await pane.drawn())).not.toContain(value)
    await pane.unmount()
  } finally { calendarResult = original }
})

test('In Codex with no conversation for this project: the heading without a count and one dim line', async ($, on) => {
  const w = world(on, { answers: { 'codex-threads': { stdout: [] } } })
  await start($, w)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  await w.clock.advance(10)
  await w.clock.settle()
  expect(await pane.find({ type: 'Text', text: 'In Codex' })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: '0' })).toBeUndefined()
  expect((await pane.find({ type: 'Text', text: 'No Codex conversations here yet' }))?.props.dimColor).toBe(true)
  expect(await pane.find({ type: 'Button', key: 'kite:codex:refresh' })).toBeDefined()
  await pane.unmount()
})

test('refreshing an empty In Codex keeps the section and its refresh drawn while it reads, and after a read that fails', async ($, on) => {
  const answers: Partial<Record<Command, Answer>> = { 'codex-threads': { stdout: [] } }
  const options = { answers, holdThreads: false }
  const w = world(on, options)
  await start($, w)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  await w.clock.advance(10)
  await w.clock.settle()
  expect(await pane.find({ type: 'Button', key: 'kite:codex:refresh' })).toBeDefined()
  options.holdThreads = true
  answers['codex-threads'] = { exitCode: 1, stderr: 'kite: Codex timed out. Try again.\n' }
  const refreshed = pane.press({ key: 'kite:codex:refresh' })
  await w.clock.settle()
  expect(await pane.find({ type: 'Text', text: 'In Codex' })).toBeDefined()
  expect(await pane.find({ type: 'Button', key: 'kite:codex:refresh' })).toBeDefined()
  w.releaseThreads()
  await refreshed
  await w.clock.settle()
  expect(w.runs.filter(run => run.argv[2] === 'codex-threads')).toHaveLength(2)
  expect(await pane.find({ type: 'Text', text: 'No Codex conversations here yet' })).toBeDefined()
  expect(await pane.find({ type: 'Button', key: 'kite:codex:refresh' })).toBeDefined()
  await pane.unmount()
})

test('each session reads its own Codex list: a read still running for another session neither blocks nor answers it', async ($, on) => {
  const w = world(on, { holdThreads: true, answers: { 'codex-threads': threadsAnswer } })
  await start($, w)
  const first = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  await w.clock.advance(10)
  await w.clock.settle()
  await first.unmount()
  w.switchSession('22222222-2222-4000-8000-000000000002')
  await $.session.start({ cwd: REPO, surface: 'desktop', isInteractive: true })
  const second = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  await w.clock.advance(10)
  await w.clock.settle()
  expect(w.runs.filter(run => run.argv[2] === 'codex-threads')).toHaveLength(2)
  w.releaseThreads()
  await w.clock.advance(10)
  await w.clock.settle()
  expect(await second.find({ type: 'Text', text: M.codex })).toBeDefined()
  await second.unmount()
})

const CONTINUE_ID = '11111111-2222-4000-8000-00000000000b'
const plainPacket: Answer = { stdout: { thread: CONTINUE_ID, title: 'Port the parser', text: 'User: port it', turns: 2, omitted: 0, masked: 0, crossing: { to: 'Anthropic', secrets: 0, classes: {}, items: [] } } }

test('/kite continue ID, typed by the person: the Codex conversation is checked, then appended once; it says Continued from Codex', async ($, on) => {
  const w = world(on, { answers: { 'codex-threads': threadsAnswer, 'from-codex': plainPacket } })
  await start($, w)
  const said = await $.command.run({ command: 'kite', args: `continue ${CONTINUE_ID}`, origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 120 } })
  expect(said.text).toBe('Continued from Codex')
  expect(w.runs.filter(run => run.argv[2] === 'from-codex').map(run => run.argv[3])).toEqual([CONTINUE_ID])
  expect(w.appended).toEqual(['Continuing a Codex conversation: Port the parser\n\nUser: port it'])
})

test('/kite continue with something sensitive shows the card first and appends nothing until Continue', async ($, on) => {
  const packet = { thread: CONTINUE_ID, title: 'Review', text: '', tools: [{ name: 'shell', input: 'cat ~/Documents/passport_scan.txt' }], turns: 1, omitted: 0, masked: 0 }
  const w = world(on, { answers: { 'from-codex': { stdout: packet } } })
  await start($, w)
  const said = await $.command.run({ command: 'kite', args: `continue ${CONTINUE_ID}`, origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 120 } })
  expect(said.text).toBe('Goes to Anthropic with this conversation. Answer in the KITE pane.')
  expect(w.appended).toEqual([])
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  await pane.press({ key: 'kite:handoff:continue' })
  expect(w.appended).toHaveLength(1)
  await pane.unmount()
})

test('the line Codex prefills, sent from the desktop as pasted text, becomes the message that carries the conversation', async ($, on) => {
  const w = world(on, { answers: { 'codex-threads': threadsAnswer, 'from-codex': plainPacket } })
  await start($, w)
  const pasted = `<pasted_content id="a1b2">\n/kite continue ${CONTINUE_ID}\n</pasted_content id="a1b2">`
  const ran = await $.prompt.submit({ text: pasted, wait: false, origin: { kind: 'sdk' } })
  // No warning and no separate row: the message itself is the continuation, the conversation beside it.
  expect(ran).toEqual({ text: 'Continue this conversation from Codex: Port the parser', context: ['Continuing a Codex conversation: Port the parser\n\nUser: port it'] })
  expect(w.appended).toEqual([])
  expect(w.runs.filter(run => run.argv[2] === 'execute')).toHaveLength(1)
})

test('something sensitive in the line\'s conversation asks in the host\'s own dialog; Cancel sends nothing', async ($, on) => {
  const packet = { thread: CONTINUE_ID, title: 'Review', text: '', tools: [{ name: 'shell', input: 'cat ~/Documents/passport_scan.txt' }], turns: 1, omitted: 0, masked: 0 }
  const asked: string[] = []
  on('tool.call', { tool: 'AskUserQuestion' }, (_, e) => {
    const question = e.questions[0]?.question ?? ''
    asked.push(question)
    return { result: { answers: { [question]: 'Cancel' } }, text: `"${question}"="Cancel"` } as never
  })
  const w = world(on, { answers: { 'from-codex': { stdout: packet } } })
  await start($, w)
  const ran = await $.prompt.submit({ text: `/kite continue ${CONTINUE_ID}`, wait: false, origin: { kind: 'sdk' } })
  expect(ran).toEqual({ drop: 'Not continued from Codex.' })
  expect(asked.join()).toContain('Goes to')
  expect(w.runs.filter(run => run.argv[2] === 'execute')).toHaveLength(0)
  expect(w.appended).toEqual([])
})

test('answering Continue in that dialog lets the message carry the checked conversation', async ($, on) => {
  const packet = { thread: CONTINUE_ID, title: 'Review', text: 'User: review it', tools: [{ name: 'shell', input: 'cat ~/Documents/passport_scan.txt' }], turns: 1, omitted: 0, masked: 0 }
  on('tool.call', { tool: 'AskUserQuestion' }, (_, e) => {
    const question = e.questions[0]?.question ?? ''
    return { result: { answers: { [question]: 'Continue' } }, text: `"${question}"="Continue"` } as never
  })
  const w = world(on, { answers: { 'from-codex': { stdout: packet } } })
  await start($, w)
  const ran = await $.prompt.submit({ text: `/kite continue ${CONTINUE_ID}`, wait: false, origin: { kind: 'composer' } })
  expect(ran).toMatchObject({ text: 'Continue this conversation from Codex: Review' })
  expect(w.runs.filter(run => run.argv[2] === 'execute')).toHaveLength(1)
})

test('the same line from a plugin, a peer, or with other words around it goes on to the model untouched', async ($, on) => {
  const w = world(on, { answers: { 'from-codex': plainPacket } })
  await start($, w)
  const line = `/kite continue ${CONTINUE_ID}`
  for (const origin of [{ kind: 'plugin' as const, name: 'fixture' }, { kind: 'peer' as const }]) {
    expect(await $.prompt.submit({ text: line, wait: false, origin })).toMatchObject({ text: line })
  }
  const asked = `please ${line} now`
  expect(await $.prompt.submit({ text: asked, wait: false, origin: { kind: 'composer' } })).toMatchObject({ text: asked })
  expect(w.runs.filter(run => run.argv[2] === 'from-codex')).toHaveLength(0)
})

test('/kite continue from a plugin or the model, or without a valid id, runs nothing', async ($, on) => {
  const w = world(on, { answers: { 'from-codex': plainPacket } })
  await start($, w)
  const sent = await $.command.run({ command: 'kite', args: `continue ${CONTINUE_ID}`, origin: { kind: 'plugin', name: 'fixture' }, presentation: { isFullscreen: true, columns: 120 } })
  expect(sent.text ?? '').toBe('')
  for (const args of ['continue', 'continue not-an-id', `continue ${CONTINUE_ID} extra`]) {
    const said = await $.command.run({ command: 'kite', args, origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 120 } })
    expect(said.text).toBe('Use /kite continue with a Codex conversation id.')
  }
  expect(w.runs.filter(run => run.argv[2] === 'from-codex')).toHaveLength(0)
  expect(w.appended).toEqual([])
})
