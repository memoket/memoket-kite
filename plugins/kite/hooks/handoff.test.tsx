import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { TestBody } from 'claude-code/testing'

import { errors } from './fixtures/handoff'
import { importedThread } from './fixtures/imported-thread'
import { fixturePath } from './fixtures/paths'
import { HOME, NOW, PROJECT, REPO } from './fixtures/transcripts'
import type { FakeFile } from './fixtures/transcripts'
import { MISSING_KITE, RUN_MS, crossingFrom, crossingOf, errorOf, holdsSomething, jsonOf, mergeCrossings, mentionsLine, mentionsOf, toolCall } from './handoff'
import type { MemoryItem } from './model'

const SESSION = '11111111-2222-4000-8000-000000000001'
const LIVE = `${HOME}/.claude/projects/${PROJECT}/${SESSION}.jsonl`
const KITE = `${HOME}/.venvs/kite/bin/kite`
const KITE_JSON = `${HOME}/.local/share/kite/kite.json`
const M = { event: 'EVENTMARK-h1', thread: 'THREADMARK-h2', label: 'LABELMARK-h4', packet: 'PACKETMARK-h5' } as const
const MARKERS = Object.values(M)

const LOCAL = 'On this machine'
const CAL = 'mcp__claude_ai_Google_Calendar__list_events'
let calendarResult = JSON.stringify({
  items: [{ id: 'e1', summary: `Dr. ${M.event} follow-up`, start: { dateTime: '2026-11-26T14:30:00-05:00' }, description: 'Bring the lab results.' }],
})

type Answer = { exitCode?: number; stdout?: unknown; stderr?: string }
type Command = 'to-codex' | 'to-codex --prepare' | 'from-codex' | 'from-codex --prepare'
type Run = { argv: string[]; timeoutMs?: number; stdin?: string }
type Engine = Parameters<TestBody>[0]

/** What a check finds when a test does not say: nothing. */
const NOTHING: Partial<Record<Command, Answer>> = {
  'to-codex --prepare': { stdout: { to: 'OpenAI', secrets: 0, classes: {}, items: [] } },
  'from-codex --prepare': { stdout: { to: 'Anthropic', secrets: 0, classes: {}, items: [] } },
}

/** The commands that executed the selected direction's prepared object. */
const moves = (w: { runs: Run[] }, direction: string): Run[] => w.runs.filter(run => run.argv[2] === 'execute' && JSON.parse(run.stdin!).direction === direction)

function world(on: On, options: { policy?: object; memoryResult?: string; preview?: string; hasKite?: boolean; hasTranscript?: boolean; holdClassification?: boolean; holdMemory?: boolean; answers?: Partial<Record<Command, Answer>>; hold?: boolean; truncate?: boolean; changePrepared?: (p: Record<string, unknown>) => void } = {}) {
  const clock = mock.clock(on, { now: NOW })
  mock.env(on, { HOME })
  const held = new Map<string, FakeFile>()
  if (options.hasTranscript !== false) held.set(LIVE, { text: '{"type":"user","message":{"content":"Check my appointments"}}\n', mtimeMs: NOW })
  if (options.policy) held.set(HOME + '/.local/share/kite/policy.json', { text: JSON.stringify(options.policy), mtimeMs: NOW })
  if (options.hasKite !== false) {
    held.set(KITE_JSON, { text: JSON.stringify({ kite: KITE, version: '2.0.2' }), mtimeMs: NOW })
    held.set(KITE, { text: '#!/bin/sh\n', mtimeMs: NOW })
  }
  const runs: Run[] = []
  let release = (): void => undefined
  const checkGate = new Promise<void>(resolve => { release = resolve })
  let session = SESSION
  const appendSessions: string[] = []
  const appended: string[] = []
  const sets: unknown[] = []
  const stored: unknown[] = []
  const writes: string[] = []
  const isDir = (path: string): boolean => [...held.keys()].some(key => key.startsWith(`${path.replace(/\/+$/, '')}/`))
  const missing = (path: string) => ({ deny: `ENOENT: ${path}` })
  on('state.set', (_, e, next) => { sets.push(e.value); return next(e) })
  on('store.get', () => ({ value: undefined }))
  on('store.set', (_, e) => {
    stored.push(e.value)
    return { value: undefined }
  })
  on('fs.read', async (_, e) => {
    const path = fixturePath(e.path)
    if (options.holdClassification && path === LIVE) await checkGate
    const file = held.get(path)
    if (!file) return missing(path) as never
    if (e.as !== 'bytes' && file.text.length > 4 * 1024 * 1024) return missing(path) as never
    if (e.as !== 'bytes') return { value: file.text } as never
    const bytes = new TextEncoder().encode(file.text)
    const offset = e.offset ?? 0
    const part = bytes.slice(offset, offset + Math.min(e.length ?? bytes.length, path === LIVE ? 113 : bytes.length))
    let binary = ''
    for (let i = 0; i < part.length; i += 8192) binary += String.fromCharCode(...part.subarray(i, i + 8192))
    return { value: { base64: btoa(binary) } } as never
  })
  on('fs.stat', (_, e) => {
    const path = fixturePath(e.path)
    const file = held.get(path)
    return (file ? { value: { kind: 'file', size: new TextEncoder().encode(file.text).length, mtimeMs: NOW, isLink: false } } : isDir(path) ? { value: { kind: 'dir', size: 0, mtimeMs: 0, isLink: false } } : missing(path)) as never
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
    const stdout = typeof answer.stdout === 'string' ? answer.stdout : answer.stdout === undefined ? '' : JSON.stringify(answer.stdout)
    return { value: { exitCode: answer.exitCode ?? 0, stdout, stderr: answer.stderr ?? '', isStdoutTruncated: options.truncate === true, isStderrTruncated: false } }
  })
  on('session.append', (_, e, next) => {
    appendSessions.push(session)
    for (const block of e.message.content) if (block.type === 'text') appended.push(String(block.text))
    return next(e)
  })
  on('session.identity', () => ({ value: { kind: 'api-key', isVerified: false } }) as never)
  on('session.cwd', () => ({ value: REPO }))
  on('session.id', () => ({ value: session }))
  on('session.info', () => ({ value: { transcriptPath: LIVE, platform: 'linux', isHosted: false } }) as never)
  on('command.register', () => ({ value: { command: 'kite' } }))
  const append = (type: string, block: object) => {
    const file = held.get(LIVE)
    if (file) file.text += JSON.stringify({ type, message: { content: [block] } }) + '\n'
  }
  const begin = (id: string, name: string, input: object = {}) => append('assistant', { type: 'tool_use', id, name, input })
  const finish = (id: string, content: string) => append('user', { type: 'tool_result', tool_use_id: id, content })
  const appendCalendar = (id: string) => {
    begin(id, CAL)
    finish(id, calendarResult)
  }
  on('tool.call', async (_, e) => {
    if (e.tool === CAL) appendCalendar(e.tool_use_id)
    if (options.memoryResult && e.tool === RECALL) {
      if (options.preview) {
        begin(e.tool_use_id, e.tool)
        finish(e.tool_use_id, options.preview)
      }
      return { result: { ok: true }, text: options.memoryResult, isReadOnly: true }
    }
    if (options.holdMemory && e.tool === 'mcp__kite_memory__recall') {
      await checkGate
      const text = JSON.stringify({ notes: [{ id: 'case-1', text: 'Dentist on Friday' }] })
      return { result: { ok: true }, text, isReadOnly: true }
    }
    return { result: { ok: true }, text: calendarResult, isReadOnly: true }
  })
  on('prompt.submit', (_, e) => ({ text: e.text, ...(e.context ? { context: e.context } : {}) }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  return { clock, runs, begin, finish, appendCalendar, appended, appendSessions, switchSession: (id: string) => { session = id }, sets, stored, writes, release: () => release() }
}

async function start($: Engine, w: ReturnType<typeof world>): Promise<void> {
  await $.session.start({ cwd: REPO, surface: 'desktop', isInteractive: true })
  await w.clock.advance(10)
  await w.clock.settle()
}

/** The calendar call that takes a high health item. */
async function takeHealth($: Engine, w: ReturnType<typeof world>): Promise<void> {
  await $.tool.call({ tool: CAL, timeMin: '2026-11-26' } as never)
  await w.clock.advance(500)
}

/** No marker in a key or a value written to $.state or $.store, or in a file. */
function expectNothingTitled(w: ReturnType<typeof world>): void {
  const kept = JSON.stringify([w.sets, w.stored, w.writes])
  expect(MARKERS.filter(marker => kept.includes(marker))).toEqual([])
}

const toCodexAnswer: Answer = { stdout: { thread: 'thr-0001', title: M.thread, opened: true, crossing: { to: 'OpenAI', secrets: 0, classes: { health: 1 }, items: [] } } }
const CONTINUE_ID = '11111111-2222-4000-8000-00000000000b'
const plainPacket: Answer = { stdout: { thread: CONTINUE_ID, title: 'Port the parser', text: 'User: port it', turns: 2, omitted: 0, masked: 0, crossing: { to: 'Anthropic', secrets: 0, classes: {}, items: [] } } }

const CHANGED_ANSWER: Answer = { exitCode: 1, stderr: 'kite: This conversation changed. Try again.\n' }
const SLASH_CODEX = { command: 'kite', args: 'codex', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 160 } } as const

/** A move into Codex that answers `changed` the first time it runs, then moves. */
function changedOnce(w: () => ReturnType<typeof world>): Partial<Record<Command, Answer>> {
  return { get 'to-codex'() { return moves(w(), 'to-codex').length === 0 ? CHANGED_ANSWER : toCodexAnswer } }
}

const CONTINUE = { ...SLASH_CODEX, args: `continue ${CONTINUE_ID}` }

function dialog(on: On, ...answers: string[]): string[] {
  const questions: string[] = []
  on('tool.call', { tool: 'AskUserQuestion' }, (_, e) => {
    const question = e.questions[0]?.question ?? ''
    questions.push(question)
    const answer = answers.shift() ?? 'Cancel'
    return { result: { answers: { [question]: answer } }, text: `"${question}"="${answer}"` } as never
  })
  return questions
}

const item = (over: Partial<MemoryItem>): MemoryItem => ({ source: 'files', kind: 'doc', title: 'x', depth: 'full', level: 'ordinary', ...over })

test('the crossing names keys, then high and private items from the person\'s own sources, in the list\'s order within a level; an ordinary item, others\' words, another source and a held note cross unnamed', () => {
  const view = [
    item({ ref: 'a:0', title: 'notes.md', level: 'private', reason: 'family' }),
    item({ ref: 'b:0', title: 'readme.md' }),
    item({ ref: 'c:0', source: 'keys', kind: 'key', title: 'STRIPE_TOKEN', level: 'high', reason: 'key' }),
    item({ ref: 'd:0', source: 'meetings', kind: 'recording', title: 'Standup', depth: 'full' }),
    item({ ref: 'e:0', source: 'calendar', kind: 'event', title: 'Clinic', level: 'high', reason: 'health' }),
    item({ ref: 'f:0', source: 'shared', kind: 'note', title: 'Health fact', depth: 'subject', level: 'private', reason: 'health' }),
    item({ ref: 'g:0', source: 'keys', kind: 'key', title: '.claude.json', level: 'private', hasNoKeyValue: true }),
    item({ ref: 'h:0', source: 'mail', kind: 'mail', title: 'Offer letter', level: 'private', reason: 'salary' }),
    item({ ref: 'i:0', source: 'other', kind: 'doc', title: 'Vendor page', level: 'high', reason: 'money' }),
  ]
  const crossing = crossingOf(view, 'OpenAI')
  expect(crossing.items.map(row => [row.label, row.word, row.level])).toEqual([
    ['STRIPE_TOKEN', 'Key', 'high'],
    ['Clinic', 'Health', 'high'],
    ['notes.md', 'Family', 'private'],
    ['Offer letter', 'Salary', 'private'],
  ])
  expect(crossing.secrets).toBe(1)
  expect(crossing.classes).toEqual({ health: 1, family: 1, salary: 1 })
  expect(holdsSomething(crossing)).toBe(true)
  expect(holdsSomething(crossingOf([item({ title: 'readme.md' })], 'OpenAI'))).toBe(false)
})

test('a Codex conversation\'s crossing: masked keys count as one row; its words are mentions, never rows, and alone hold nothing', () => {
  const crossing = crossingFrom({ to: 'Anthropic', secrets: 2, classes: { health: 1, family: 1 }, items: [{ class: 'family', label: 'sister visits' }, { class: 'health', label: M.label }] }, 'from-codex')
  expect(crossing.items.map(row => [row.label, row.word, row.level, row.kind])).toEqual([['2 keys', 'Masked', 'private', 'key']])
  expect(crossing.classes).toEqual({ health: 1, family: 1 })
  expect(mentionsOf(crossing)).toEqual(['health', 'family'])
  const words = crossingFrom({ to: 'Anthropic', secrets: 0, classes: { salary: 3 }, items: [] }, 'from-codex')
  expect([words.items, mentionsOf(words), holdsSomething(words)]).toEqual([[], ['salary'], false])
  expect(holdsSomething(crossingFrom({ to: 'Anthropic', secrets: 0, classes: {}, items: [] }, 'from-codex'))).toBe(false)
})

test('the line of mentions: class words in the order reasons rank, no counts, at most four, then `and N more`; a class a row names is not said again', () => {
  const crossing = crossingFrom({ to: 'OpenAI', secrets: 0, items: [], classes: { money: 3, health: 1, salary: 2 } }, 'to-codex')
  expect(mentionsLine(mentionsOf(crossing))).toBe('Also mentions health, salary, money')
  const many = crossingFrom({ to: 'OpenAI', secrets: 0, items: [], classes: { personal: 1, family: 1, legal: 1, money: 1, salary: 1, identity: 1, garden_club: 2 } }, 'to-codex')
  expect(mentionsLine(mentionsOf(many))).toBe('Also mentions salary, money, identity, legal and 3 more')
  expect(mentionsOf(many).at(-1)).toBe('garden_club')
  const taken = crossingOf([item({ ref: 'e:0', source: 'calendar', kind: 'event', title: 'Clinic', level: 'high', reason: 'health' })], 'OpenAI')
  expect(mentionsOf(mergeCrossings(crossing, taken))).toEqual(['salary', 'money'])
  // An item's own reason is never a mention: others' words, about you, a class no word in the conversation touched.
  const voices = crossingOf([item({ ref: 'd:0', source: 'meetings', kind: 'recording', title: 'Standup', level: 'private', reason: 'others_words' }), item({ ref: 'n:0', source: 'memory', kind: 'note', title: 'About me', level: 'private', reason: 'about_you' })], 'OpenAI')
  expect(mentionsOf(mergeCrossings(crossingFrom({ to: 'OpenAI', secrets: 0, items: [], classes: { money: 1 } }, 'to-codex'), voices))).toEqual(['money'])
  // A class only a row past the first five names, under `+N more`, is still said.
  const scans = Array.from({ length: 5 }, (_, i) => item({ ref: `s${i}:0`, title: `scan-${i}.jpg`, level: 'high', reason: 'identity' }))
  const six = crossingOf([...scans, item({ ref: 'l:0', title: 'contract.pdf', level: 'private', reason: 'legal' })], 'OpenAI')
  expect(mentionsOf(mergeCrossings(crossingFrom({ to: 'OpenAI', secrets: 0, items: [], classes: { legal: 1, identity: 2 } }, 'to-codex'), six))).toEqual(['legal'])
  expect(mentionsLine([])).toBe('')
})

test('Codex reads original keys and the confirmation uses their masked labels', () => {
  const checked = { to: 'OpenAI', secrets: 2, classes: { health: 1 }, items: [{ class: 'secret', label: 'ghp_••••••••' }, { class: 'secret', label: 'DB_PASSWORD=••••••••' }, { class: 'health', label: 'dentist' }] }
  const crossing = crossingFrom(checked, 'to-codex')
  expect(crossing.items.map(row => [row.label, row.word, row.level])).toEqual([
    ['ghp_••••••••', 'Key', 'high'],
    ['DB_PASSWORD=••••••••', 'Key', 'high'],
  ])
  expect(mentionsOf(crossing)).toEqual(['health'])
})

test('the confirmation lists keys before personal items and combines counts using the larger of the two', () => {
  const checked = crossingFrom({ to: 'Amazon Bedrock', secrets: 1, classes: { health: 2, family: 1 }, items: [{ class: 'secret', label: 'ghp_••••••••' }, { class: 'health', label: 'dentist' }, { class: 'family', label: 'sister' }] }, 'to-codex')
  const taken = crossingOf([item({ ref: 'e:0', source: 'calendar', kind: 'event', title: M.event, level: 'high', reason: 'health' }), item({ ref: 'd:0', source: 'meetings', kind: 'recording', title: 'Standup', depth: 'full' })], 'Amazon Bedrock')
  const merged = mergeCrossings(checked, taken)
  expect(merged.items.map(row => [row.label, row.word])).toEqual([
    ['ghp_••••••••', 'Key'],
    [M.event, 'Health'],
  ])
  expect([merged.to, merged.secrets, merged.classes]).toEqual(['Amazon Bedrock', 1, { health: 2, family: 1 }])
  expect(mentionsOf(merged)).toEqual(['family'])
  // A key the session took is named by its variable; the check's masked label for the same key is not a second row; a further one is.
  const key = (title: string) => item({ ref: `${title}:0`, source: 'keys', kind: 'key', title, level: 'high', reason: 'key' })
  const tookKey = crossingOf([key('GITHUB_TOKEN')], 'OpenAI')
  const one = crossingFrom({ to: 'OpenAI', secrets: 1, classes: {}, items: [{ class: 'secret', label: 'GITHUB_TOKEN=••••••••' }] }, 'to-codex')
  expect(mergeCrossings(one, tookKey).items.map(row => row.label)).toEqual(['GITHUB_TOKEN'])
  const two = crossingFrom({ to: 'OpenAI', secrets: 2, classes: {}, items: [{ class: 'secret', label: 'GITHUB_TOKEN=••••••••' }, { class: 'secret', label: 'sk-p••••••••' }] }, 'to-codex')
  expect(mergeCrossings(two, tookKey).items.map(row => row.label)).toEqual(['GITHUB_TOKEN', 'sk-p••••••••'])
  const empty = crossingFrom({ to: 'OpenAI', secrets: 0, classes: {}, items: [] }, 'to-codex')
  expect(holdsSomething(mergeCrossings(empty, crossingOf([], 'OpenAI')))).toBe(false)
})

test('only complete JSON and recognized failures are accepted', () => {
  expect(jsonOf('starting\n{"thread":"x"}\n')).toBeUndefined()
  // Indented JSON is also a complete answer.
  const answer = { thread: 'thr-1', title: 'Fix it', opened: true, crossing: { to: 'OpenAI', secrets: 0, classes: {}, items: [] } }
  expect(jsonOf(JSON.stringify(answer, null, 2))).toEqual(answer)
  for (const message of errors) {
    expect(errorOf({ stdout: '', stderr: `kite: ${message}\n` })).toBe(message)
  }
  expect(errorOf({ stdout: '', stderr: 'kite: unknown diagnostic' })).toBe('Codex did not answer. Try again.')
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

test('/kite codex executes one checked import and returns a short display-only result', async ($, on) => {
  const questions = dialog(on)
  const w = world(on, { answers: { 'to-codex': toCodexAnswer } })
  await start($, w)
  const said = await $.command.run(SLASH_CODEX)
  expect(said).toMatchObject({ text: 'Continued in Codex.', isTextDisplayOnly: true })
  expect(questions).toEqual([])
  expect(w.runs.map(run => run.argv)).toEqual([
    [KITE, 'handoff', 'to-codex', '--transcript', LIVE, '--prepare', '--json'],
    [KITE, 'handoff', 'execute', '--json'],
  ])
  expect(w.runs[1]?.timeoutMs).toBe(RUN_MS)
  expect(JSON.parse(moves(w, 'to-codex')[0]!.stdin!)).toMatchObject({ source: LIVE, destination: 'Codex', revision: { size: 14, mtime: '12345' } })
  expectNothingTitled(w)
})

test('/kite codex includes the retry command for an unopened thread and warns about a missing receipt', async ($, on) => {
  const w = world(on, { answers: { 'to-codex': { stdout: { thread: CONTINUE_ID, title: M.thread, opened: false, recorded: false } } } })
  await start($, w)
  expect((await $.command.run(SLASH_CODEX)).text).toBe(`Continued in Codex. Receipt not saved. Check KITE_HOME. To open it, run kite handoff open ${CONTINUE_ID}`)
})

test('/kite codex requires an explicit Continue for sensitive items even with a local provider', async ($, on) => {
  const questions = dialog(on, 'Cancel', 'Continue')
  const crossing = { to: LOCAL, secrets: 1, classes: { money: 1 }, items: [{ class: 'secret', label: 'ghp_••••••••' }, { class: 'money', label: M.label }] }
  const w = world(on, { answers: { 'to-codex --prepare': { stdout: crossing }, 'to-codex': toCodexAnswer } })
  await start($, w)
  await takeHealth($, w)
  expect((await $.command.run(SLASH_CODEX)).text).toBe('Not continued in Codex.')
  expect(questions).toHaveLength(1)
  expect(questions[0]).toContain(LOCAL)
  expect(questions[0]).toContain('original key values')
  expect(questions[0]).toContain('ghp_••••••••')
  expect(questions[0]).toContain('Health')
  expect(questions[0]).toContain(M.event)
  expect(questions[0]).toContain('Also mentions money')
  expect(questions[0]).not.toContain(M.label)
  expect(moves(w, 'to-codex')).toHaveLength(0)
  expect((await $.command.run(SLASH_CODEX)).text).toBe('Continued in Codex.')
  expect(questions).toHaveLength(2)
  expect(moves(w, 'to-codex')).toHaveLength(1)
  expectNothingTitled(w)
})

test('/kite codex asks for a finished calendar read both immediately and after classification', async ($, on) => {
  const questions = dialog(on, 'Cancel', 'Cancel')
  const crossing = { to: 'OpenAI', secrets: 0, classes: { health: 1 }, items: [{ class: 'health', label: 'dr.' }, { class: 'health', label: 'lab results' }] }
  const w = world(on, { answers: { 'to-codex --prepare': { stdout: crossing }, 'to-codex': toCodexAnswer } })
  await start($, w)
  await $.tool.call({ tool: CAL, timeMin: '2026-11-26' } as never)
  const immediately = (await $.command.run(SLASH_CODEX)).text
  await w.clock.advance(500)
  const later = (await $.command.run(SLASH_CODEX)).text
  expect([immediately, later]).toEqual(['Not continued in Codex.', 'Not continued in Codex.'])
  expect(moves(w, 'to-codex')).toHaveLength(0)
  expect(questions).toHaveLength(2)
  for (const question of questions) expect(question).toContain(M.event)
})

test('/kite codex waits for classification already in progress', async ($, on) => {
  const questions = dialog(on, 'Cancel')
  const w = world(on, { holdClassification: true, answers: { 'to-codex': toCodexAnswer } })
  await start($, w)
  await $.tool.call({ tool: CAL, timeMin: '2026-11-26' } as never)
  await w.clock.advance(1)
  const command = $.command.run(SLASH_CODEX)
  await w.clock.settle()
  const before = w.runs.length
  w.release()
  expect((await command).text).toBe('Not continued in Codex.')
  expect(before).toBe(0)
  expect(questions[0]).toContain(M.event)
  expect(moves(w, 'to-codex')).toHaveLength(0)
})

test('/kite codex stops when the classification deadline expires', async ($, on) => {
  const w = world(on, { holdClassification: true, answers: { 'to-codex': toCodexAnswer } })
  await start($, w)
  await $.tool.call({ tool: CAL, timeMin: '2026-11-26' } as never)
  await w.clock.advance(1)
  const command = $.command.run(SLASH_CODEX)
  await w.clock.settle()
  await w.clock.advance(20_001)
  w.release()
  expect((await command).text).toBe('The handoff check was incomplete. Try again.')
  expect(moves(w, 'to-codex')).toHaveLength(0)
})

test('/kite codex stops if a read finishes while the transcript is being checked', async ($, on) => {
  const w = world(on, { hold: true, answers: { 'to-codex': toCodexAnswer } })
  await start($, w)
  const command = $.command.run(SLASH_CODEX)
  await w.clock.settle()
  expect(w.runs.filter(run => run.argv.includes('--prepare'))).toHaveLength(1)
  await $.tool.call({ tool: CAL, timeMin: '2026-11-26' } as never)
  w.release()
  expect((await command).text).toBe('The handoff check was incomplete. Try again.')
  expect(moves(w, 'to-codex')).toHaveLength(0)
})

test('/kite codex checks a transcript result written since the session loaded', async ($, on) => {
  const questions = dialog(on, 'Cancel')
  const w = world(on, { answers: { 'to-codex': toCodexAnswer } })
  await start($, w)
  w.appendCalendar('late-result')
  expect((await $.command.run(SLASH_CODEX)).text).toBe('Not continued in Codex.')
  expect(questions[0]).toContain(M.event)
  expect(moves(w, 'to-codex')).toHaveLength(0)
})

test('/kite codex stops without a loaded transcript', async ($, on) => {
  const w = world(on, { hasTranscript: false, answers: { 'to-codex': toCodexAnswer } })
  await start($, w)
  expect((await $.command.run(SLASH_CODEX)).text).toBe('The handoff check was incomplete. Try again.')
  expect(moves(w, 'to-codex')).toHaveLength(0)
})

test('/kite codex waits for a live KITE result even before it reaches the transcript', async ($, on) => {
  const questions = dialog(on, 'Cancel')
  const w = world(on, { holdMemory: true })
  await start($, w)
  const read = $.tool.call({ tool: 'mcp__kite_memory__recall', query: 'Friday' })
  await w.clock.settle()
  const move = $.command.run(SLASH_CODEX)
  await w.clock.settle()
  expect(w.runs).toHaveLength(0)
  w.release()
  await read
  expect((await move).text).toBe('Not continued in Codex.')
  expect(questions[0]).toContain('Health · Dentist on Friday')
  expect(moves(w, 'to-codex')).toHaveLength(0)
})

test('/kite codex waits for an outstanding transcript result and checks the complete item', async ($, on) => {
  const questions = dialog(on, 'Cancel')
  const w = world(on)
  await start($, w)
  w.begin('read', 'mcp__memoket__get_transcripts')
  const move = $.command.run(SLASH_CODEX)
  await w.clock.settle()
  expect(w.runs).toHaveLength(0)
  w.finish('read', JSON.stringify({ title: 'Standup', lines: [{ speaker: 'Alex', text: 'New agenda' }] }))
  await w.clock.advance(150)
  expect((await move).text).toBe('Not continued in Codex.')
  expect(questions[0]).toContain('Their words · Standup')
  expect(moves(w, 'to-codex')).toHaveLength(0)
})

test('/kite codex stops when a pending result never arrives', async ($, on) => {
  const w = world(on)
  await start($, w)
  w.begin('missing', CAL)
  const move = $.command.run(SLASH_CODEX)
  await w.clock.settle()
  await w.clock.advance(20_001)
  expect((await move).text).toBe('The handoff check was incomplete. Try again.')
  expect(w.runs).toHaveLength(0)
})

test('a held note contributes no title to the handoff question', async ($, on) => {
  const questions = dialog(on, 'Cancel')
  const w = world(on)
  await start($, w)
  w.begin('notes', 'mcp__kite_memory__overview')
  w.finish('notes', JSON.stringify({ notes: [
    { id: 'n1', held: 'ask', classes: ['salary'], text: 'Salary hidden' },
    { id: 'n2', text: 'Dental clinic visit' },
  ] }))
  await $.command.run(SLASH_CODEX)
  expect(questions[0]).toContain('Dental clinic visit')
  expect(questions[0]).not.toContain('Salary hidden')
  expect(w.runs[0]?.stdin).not.toContain('Salary hidden')
})

test('word mentions alone are counted without a confirmation', async ($, on) => {
  const questions = dialog(on)
  const crossing = { to: 'OpenAI', secrets: 0, classes: { health: 1, money: 2 }, items: [{ class: 'health', label: 'dentist' }] }
  const w = world(on, { answers: { 'to-codex --prepare': { stdout: crossing }, 'to-codex': toCodexAnswer } })
  await start($, w)
  await $.command.run(SLASH_CODEX)
  expect(questions).toEqual([])
  expect(JSON.parse(moves(w, 'to-codex')[0]!.stdin!).crossing.classes).toEqual(crossing.classes)
})

test('/kite codex asks again when a fresh check changes the sensitive items', async ($, on) => {
  const questions = dialog(on, 'Continue', 'Cancel')
  let prepares = 0
  const w: ReturnType<typeof world> = world(on, {
    answers: changedOnce(() => w),
    changePrepared: prepared => {
      if (++prepares === 2) prepared.crossing = { to: 'OpenAI', secrets: 1, classes: {}, items: [{ class: 'secret', label: 'ghp_••••••••' }] }
    },
  })
  await start($, w)
  await takeHealth($, w)
  expect((await $.command.run(SLASH_CODEX)).text).toBe('Not continued in Codex.')
  expect([prepares, moves(w, 'to-codex').length]).toEqual([2, 1])
  expect(questions).toHaveLength(2)
  expect(questions[0]).not.toContain('ghp_••••••••')
  expect(questions[1]).toContain('ghp_••••••••')
})

test('/kite codex retries once after a revision change only with an equivalent check', async ($, on) => {
  const questions = dialog(on, 'Continue')
  const w: ReturnType<typeof world> = world(on, { answers: changedOnce(() => w) })
  await start($, w)
  await takeHealth($, w)
  expect((await $.command.run(SLASH_CODEX)).text).toBe('Continued in Codex.')
  expect(questions).toHaveLength(1)
  expect(w.runs.filter(run => run.argv.includes('--prepare'))).toHaveLength(2)
  expect(moves(w, 'to-codex')).toHaveLength(2)
})

test('without kite.json the setup instruction is shown without running any command', async ($, on) => {
  const w = world(on, { hasKite: false })
  await start($, w)
  expect((await $.command.run(SLASH_CODEX)).text).toBe(MISSING_KITE)
  expect(w.runs).toEqual([])
})

test('failed preparations return fixed diagnostics without exporting or importing', async ($, on) => {
  const w = world(on, { answers: { 'to-codex --prepare': { exitCode: 1, stderr: 'kite: failed for private transcript path' }, 'from-codex --prepare': { exitCode: 1, stderr: 'kite: Codex timed out. Try again.' } } })
  await start($, w)
  expect((await $.command.run(SLASH_CODEX)).text).toBe('Codex did not answer. Try again.')
  expect((await $.command.run(CONTINUE)).text).toBe('Codex timed out. Try again.')
  expect([moves(w, 'to-codex'), moves(w, 'from-codex'), w.appended]).toEqual([[], [], []])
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
  for (let i = breaking.length; i > 0; i--) {
    expect((await $.command.run(SLASH_CODEX)).text).toBe('The handoff check was incomplete. Try again.')
    expect(moves(w, 'to-codex')).toHaveLength(0)
  }
})

test('truncated checks cannot authorize imports even when the JSON parses', async ($, on) => {
  const w = world(on, { truncate: true })
  await start($, w)
  expect((await $.command.run(SLASH_CODEX)).text).toBe('The handoff check was incomplete. Try again.')
  expect(moves(w, 'to-codex')).toHaveLength(0)
})

test('a calendar credential is masked in the confirmation', async ($, on) => {
  const questions = dialog(on)
  const original = calendarResult
  const marker = 'orchard-blossom'
  try {
    calendarResult = original.replace(M.event, 'DB_PASSWORD=' + marker)
    const w = world(on)
    await start($, w)
    await takeHealth($, w)
    await $.command.run(SLASH_CODEX)
    expect(questions[0]).toContain('follow-up')
    expect(questions[0]).not.toContain(marker)
  } finally { calendarResult = original }
})

test('a plugin-origin command starts no check', async ($, on) => {
  const w = world(on)
  await start($, w)
  const said = await $.command.run({ ...SLASH_CODEX, origin: { kind: 'plugin', name: 'fixture' } })
  expect(said.text ?? '').toBe('')
  expect(w.runs).toEqual([])
})

test('a change of Claude session during a check prevents export or append', async ($, on) => {
  const w = world(on, { hold: true, answers: { 'from-codex': plainPacket } })
  await start($, w)
  const pending = $.command.run(CONTINUE)
  await w.clock.settle()
  expect(w.runs.filter(run => run.argv.includes('--prepare'))).toHaveLength(1)
  w.switchSession('second-session')
  w.release()
  expect((await pending).text).toBe('This conversation changed. Try again.')
  expect(w.appendSessions).toEqual([])
  expect(moves(w, 'from-codex')).toHaveLength(0)
})

test('simultaneous reverse commands append once', async ($, on) => {
  const w = world(on, { answers: { 'from-codex': plainPacket } })
  await start($, w)
  await Promise.all([$.command.run(CONTINUE), $.command.run(CONTINUE)])
  expect(w.appended).toHaveLength(1)
})

test('imported tools come from the checked packet while quoted examples stay words', async ($, on) => {
  const packet = { thread: CONTINUE_ID, title: 'Fictional agenda', turns: 3, omitted: 0, masked: 0, ...importedThread.expected }
  const w = world(on, { answers: { 'from-codex': { stdout: packet } } })
  await start($, w)
  await $.command.run(CONTINUE)
  expect(w.appended).toHaveLength(1)
  expect(w.appended[0]).toContain(importedThread.expected.text)
  expect(w.appended[0]).toContain('[tool] Read: file: agenda.txt')
  expect(JSON.parse(moves(w, 'from-codex')[0]!.stdin!).packet.tools).toEqual(importedThread.expected.tools)
})

test('reverse handoff confirms masked keys, leaves diagnostic titles out of the result and preserves omissions', async ($, on) => {
  const questions = dialog(on, 'Continue')
  const crossing = { to: 'Anthropic', secrets: 1, classes: { health: 1 }, items: [{ class: 'secret', label: 'sk-a••••••••' }, { class: 'health', label: M.label }] }
  const packet = { thread: CONTINUE_ID, title: M.thread, text: `User: ${M.packet}`, turns: 6, omitted: 1, masked: 1 }
  const w = world(on, { answers: { 'from-codex --prepare': { stdout: crossing }, 'from-codex': { stdout: packet } } })
  await start($, w)
  expect((await $.command.run(CONTINUE)).text).toBe('Continued from Codex.')
  expect(questions[0]).toContain('Masked · 1 key')
  expect(questions[0]).toContain('Also mentions health')
  expect(questions[0]).not.toContain(M.label)
  expect(w.appended).toEqual([`Continuing a Codex conversation: ${M.thread}\n\n1 earlier turn left out.\n\nUser: ${M.packet}`])
  expectNothingTitled(w)
})

test('edits, file arguments and paths in clipped commands require confirmation before export', async ($, on) => {
  const questions = dialog(on, 'Cancel', 'Continue')
  const tools = [
    { name: 'edit', input: 'src/passport_edit.txt' },
    { name: 'Read', input: 'input: {"file_path":"/projects/passport_read.pdf"}' },
    { name: 'shell', input: 'cat "passport scan.png" && printf ' + 'x'.repeat(85) + '…' },
    { name: 'shell', input: 'cat /projects/passport_shell.pdf' },
    { name: 'lookup', input: '{"file":"passport_lookup.jpg"}' },
    { name: 'web search', input: 'passport renewal' },
    { name: 'edit', input: 'src/passport-local-setup.md' },
  ]
  const packet = { thread: CONTINUE_ID, title: 'Review', text: 'User: Explain passport renewal.', tools, turns: 1, omitted: 0, masked: 0 }
  const w = world(on, { answers: { 'from-codex': { stdout: packet } } })
  await start($, w)
  expect((await $.command.run(CONTINUE)).text).toBe('Not continued from Codex.')
  expect(w.appended).toEqual([])
  for (const label of ['passport_edit.txt', 'passport_read.pdf', 'passport scan.png', 'passport_shell.pdf', 'passport_lookup.jpg']) {
    expect(questions[0]).toContain(label)
  }
  expect(moves(w, 'from-codex')).toHaveLength(0)
  expect((await $.command.run(CONTINUE)).text).toBe('Continued from Codex.')
  expect(w.appended).toHaveLength(1)
  expect(JSON.parse(moves(w, 'from-codex')[0]!.stdin!).crossing.classes).toEqual({ identity: 5 })
})

test('/kite continue ID, typed by the person: the Codex conversation is checked, then appended once; it says Continued from Codex', async ($, on) => {
  const w = world(on, { answers: { 'from-codex': plainPacket } })
  await start($, w)
  const said = await $.command.run({ command: 'kite', args: `continue ${CONTINUE_ID}`, origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 120 } })
  expect(said.text).toBe('Continued from Codex.')
  expect(w.runs.filter(run => run.argv[2] === 'from-codex').map(run => run.argv[3])).toEqual([CONTINUE_ID])
  expect(w.appended).toEqual(['Continuing a Codex conversation: Port the parser\n\nUser: port it'])
})

test('the line Codex prefills, sent from the desktop as pasted text, becomes the message that carries the conversation', async ($, on) => {
  const w = world(on, { answers: { 'from-codex': plainPacket } })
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
  const asked = dialog(on, 'Cancel')
  const w = world(on, { answers: { 'from-codex': { stdout: packet } } })
  await start($, w)
  const ran = await $.prompt.submit({ text: `/kite continue ${CONTINUE_ID}`, wait: false, origin: { kind: 'sdk' } })
  expect(ran).toEqual({ drop: 'Not continued from Codex.' })
  expect(asked.join()).toContain('goes to Anthropic')
  expect(w.runs.filter(run => run.argv[2] === 'execute')).toHaveLength(0)
  expect(w.appended).toEqual([])
})

test('answering Continue in that dialog lets the message carry the checked conversation', async ($, on) => {
  const packet = { thread: CONTINUE_ID, title: 'Review', text: 'User: review it', tools: [{ name: 'shell', input: 'cat ~/Documents/passport_scan.txt' }], turns: 1, omitted: 0, masked: 0 }
  dialog(on, 'Continue')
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

const RECALL = 'mcp__kite_memory__recall'
const GMAIL = 'mcp__claude_ai_Gmail__get_message'
const treatment = 'My dentist scheduled a follow-up.'
const encoded = btoa(treatment).replace(/=+$/, '')

for (const [label, tool, input, result, reason] of [
  ['mail body', GMAIL, {}, { subject: 'Agenda', bodyText: treatment }, 'Health'],
  ['nested mail part', GMAIL, {}, { subject: 'Agenda', payload: { parts: [{ parts: [{ mimeType: 'text/plain', body: { data: encoded } }] }] } }, 'Health'],
  ['key location', 'Bash', { command: 'cat ~/.aws/credentials' }, 'file', 'Name only'],
  ['personal directory', 'Read', { file_path: '/docs/passport/scan.png' }, 'file', 'Identity'],
  ['shell read', 'Bash', { command: 'cat "passport card.png"' }, 'file', 'Identity'],
  ['PowerShell read', 'PowerShell', { command: 'Get-Content C:\\docs\\payroll\\detail.csv' }, 'file', 'Salary'],
] as const) {
  test(`outbound handoff confirms a sensitive ${label} before execution`, async ($, on) => {
    const asked = dialog(on)
    const w = world(on, { answers: { 'to-codex': toCodexAnswer } })
    await start($, w)
    w.begin('read', tool, input)
    w.finish('read', JSON.stringify(result))
    expect((await $.command.run(SLASH_CODEX)).text).toBe('Not continued in Codex.')
    expect(asked[0]).toContain(reason)
    expect(moves(w, 'to-codex')).toHaveLength(0)
  })
}

test('handoff checks a live read under the active policy before the transcript catches up', async ($, on) => {
  const asked = dialog(on)
  const policy = { classes: { restricted: { tier: 'ask', words: ['Silverleaf'] } } }
  const text = JSON.stringify({ notes: [{ id: 'ref', text: 'Meeting\nReview Silverleaf on Friday.' }] })
  const w = world(on, { policy, memoryResult: text })
  await start($, w)
  await $.tool.call({ tool: RECALL, query: 'Friday' })
  expect((await $.command.run(SLASH_CODEX)).text).toBe('Not continued in Codex.')
  expect(asked[0]).toContain('restricted')
  expect(moves(w, 'to-codex')).toHaveLength(0)
})

test('a preview cannot replace a complete live read for handoff', async ($, on) => {
  const asked = dialog(on)
  const text = JSON.stringify({ notes: [{ id: 'ref', text: 'Agenda\n' + treatment }] })
  const w = world(on, { memoryResult: text, preview: '<persisted-output>Preview: ' + text.slice(0, -6) + '\n...</persisted-output>' })
  await start($, w)
  await $.tool.call({ tool: RECALL, query: 'Agenda' })
  expect((await $.command.run(SLASH_CODEX)).text).toBe('Not continued in Codex.')
  expect(asked[0]).toContain('Health')
  expect(moves(w, 'to-codex')).toHaveLength(0)
})

test('a policy larger than one host read still applies to a handoff', async ($, on) => {
  const asked = dialog(on)
  const policy = { $schema: 'a'.repeat(4 * 1024 * 1024), classes: { team: { tier: 'ask', words: ['Silverleaf'] } } }
  const w = world(on, { policy, answers: { 'to-codex': toCodexAnswer } })
  await start($, w)
  w.begin('read', RECALL)
  w.finish('read', JSON.stringify({ notes: [{ id: 'ref', text: 'Silverleaf meeting' }] }))
  expect((await $.command.run(SLASH_CODEX)).text).toBe('Not continued in Codex.')
  expect(asked[0]).toContain('team')
  expect(moves(w, 'to-codex')).toHaveLength(0)
})

for (const preview of ['{"notes":null}', '{"notes":[{"id":"ref"}]}', '{"preview":true}']) {
  test(`an incomplete result cannot clear a completed read: ${preview}`, async ($, on) => {
    const asked = dialog(on)
    const text = JSON.stringify({ notes: [{ id: 'ref', text: treatment }] })
    const w = world(on, { memoryResult: text, preview })
    await start($, w)
    await $.tool.call({ tool: RECALL, query: 'Meeting' })
    expect((await $.command.run(SLASH_CODEX)).text).toBe('Not continued in Codex.')
    expect(asked[0]).toContain('Health')
    expect(moves(w, 'to-codex')).toHaveLength(0)
  })
}

test('an incomplete read without a complete copy stops the handoff', async ($, on) => {
  const w = world(on, { answers: { 'to-codex': toCodexAnswer } })
  await start($, w)
  w.begin('read', RECALL)
  w.finish('read', '<persisted-output>Preview: {"notes": [{"id":"n1"}\n...</persisted-output>')
  expect((await $.command.run(SLASH_CODEX)).text).toBe('The handoff check was incomplete. Try again.')
  expect(w.runs).toHaveLength(0)
})

const downgrade = { classes: { health: { tier: 'open', alert: false } } }
for (const [label, invalid] of [
  ['unknown property', { invalid: true }],
  ['invalid condition', { rules: { read: [{ id: 'rule', if: { class: 'missing' }, then: 'share' }] } }],
  ['invalid alert', { alerts: { send: 'unknown' } }],
] as const) {
  test(`handoff rejects a policy downgrade with an ${label}`, async ($, on) => {
    const asked = dialog(on)
    const w = world(on, { policy: { ...downgrade, ...invalid }, answers: { 'to-codex': toCodexAnswer } })
    await start($, w)
    w.begin('read', RECALL)
    w.finish('read', JSON.stringify({ notes: [{ id: 'ref', text: treatment }] }))
    expect((await $.command.run(SLASH_CODEX)).text).toBe('Not continued in Codex.')
    expect(asked[0]).toContain('Health')
    expect(moves(w, 'to-codex')).toHaveLength(0)
  })
}

test('handoff respects a validated policy downgrade', async ($, on) => {
  const asked = dialog(on)
  const w = world(on, { policy: downgrade, answers: { 'to-codex': toCodexAnswer } })
  await start($, w)
  w.begin('read', RECALL)
  w.finish('read', JSON.stringify({ notes: [{ id: 'ref', text: treatment }] }))
  expect((await $.command.run(SLASH_CODEX)).text).toBe('Continued in Codex.')
  expect(asked).toEqual([])
})

function shellPacket(command: string): Answer {
  return { stdout: { thread: CONTINUE_ID, title: 'Review', text: '', tools: [{ name: 'shell', input: command }], turns: 1, omitted: 0, masked: 0 } }
}

test('example environment paths alone do not require confirmation', async ($, on) => {
  const asked = dialog(on)
  const files = '.env.example .env.local.sample .env.example.dev .env.template .env.dist'
  const w = world(on, { answers: { 'from-codex': shellPacket('cat ' + files) } })
  await start($, w)
  expect((await $.command.run(CONTINUE)).text).toBe('Continued from Codex.')
  expect(asked).toEqual([])
})

for (const path of ['passport', '~/docs/passport/image.png', '~/.aws/credentials', '~/payroll/report.csv', '.env.local']) {
  test(`reverse handoff checks the full path to ${path}`, async ($, on) => {
    const asked = dialog(on)
    const w = world(on, { answers: { 'from-codex': shellPacket('cat ' + path) } })
    await start($, w)
    expect((await $.command.run(CONTINUE)).text).toBe('Not continued from Codex.')
    expect(asked).toHaveLength(1)
    expect(moves(w, 'from-codex')).toHaveLength(0)
  })
}

test('masked values from example files still require confirmation', async ($, on) => {
  const asked = dialog(on)
  const crossing = { to: 'Anthropic', secrets: 1, classes: {}, items: [{ class: 'secret', label: 'Masked' }] }
  const w = world(on, { answers: { 'from-codex --prepare': { stdout: crossing }, 'from-codex': shellPacket('cat .env.example') },
    changePrepared: p => { (p.packet as { masked: number }).masked = 1 } })
  await start($, w)
  expect((await $.command.run(CONTINUE)).text).toBe('Not continued from Codex.')
  expect(asked[0]).toContain('Masked')
  expect(moves(w, 'from-codex')).toHaveLength(0)
})
