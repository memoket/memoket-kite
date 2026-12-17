// The task's memory items through the capture layer: live calls, the load
// from the session's own transcript, the view and the detail read. Every
// title, person and value here is a synthetic marker, and none may reach a
// file or $.state: only counts do.

import { expect, mock, test } from 'claude-code/testing'
import type { EngineInterface, On } from 'claude-code'

import { RepoResolver, __taskTest, holdBatch, itemOf, judgeBatch, readItemDetail, runTaskLoad, takeContextMemory } from './capture'
import type { DetailDollar, QueueItem } from './capture'
import { type StateWrite, watchCapture } from './fixtures/capture'
import { fixturePath } from './fixtures/paths'
import { fakeDollar, LIVE, SESSION, toBase64 } from './fixtures/task-host'
import { HOME, NOW, PROJECT, REPO } from './fixtures/transcripts'
import type { Access, MemoryItem } from './model'
import { readHealth, storedTarget, userRulesOf } from './store'
import { RULES } from './rules'
import { paneModel } from './ui/draw'
import { mergeItems, unfoldItems } from './view'
import type { FakeFile } from './fixtures/transcripts'
import { NAME_TAIL_BYTES, NAME_TAIL_FIRST_BYTES, aiTitleOf, parseLine, parseLineWithText, readSessionName, readSessionNames, sessionNameOf } from './transcript'

const AGENT = `${HOME}/.claude/projects/${PROJECT}/${SESSION}/subagents/agent-a77.jsonl`

const M = {
  title: 'TITLE-MARKER-1a',
  meeting: 'MEETING-MARKER-2b',
  person: 'PERSON-MARKER-3c',
  file: 'FILE-MARKER-4d',
  value: 'VMRK5',
  mail: 'MAIL-MARKER-6e',
  loadTitle: 'TITLE-MARKER-7f',
  loadMeeting: 'MEETING-MARKER-8g',
  agentFile: 'AGENTFILE-MARKER-9h',
} as const

type Write = { path: string; text: string }

/** A session answered from memory: files by path, state writes recorded. */
function world(on: On, files: Record<string, FakeFile> = {}) {
  const clock = mock.clock(on, { now: NOW })
  mock.store(on, {})
  mock.env(on, { HOME })
  const held = new Map(Object.entries(files))
  const writes: Write[] = []
  const sets: StateWrite[] = []
  const isDir = (path: string): boolean => [...held.keys()].some(key => key.startsWith(`${path.replace(/\/+$/, '')}/`))
  const bytes = (path: string): Uint8Array => {
    const file = held.get(path)
    if (file === undefined) throw new Error(`ENOENT: ${path}`)
    return new TextEncoder().encode(file.text)
  }
  const wrap = <T,>(fn: () => T): { value: T } | { deny: string } => {
    try {
      return { value: fn() }
    } catch (err) {
      return { deny: String((err as Error).message) }
    }
  }
  const capture = watchCapture(on, clock, e => sets.push(e))
  on('fs.read', (_, e) =>
    wrap(() => {
      const all = bytes(fixturePath(e.path))
      const start = e.offset ?? 0
      const part = all.subarray(start, e.length === undefined ? all.length : start + e.length)
      return e.as === 'bytes' ? { base64: toBase64(part) } : new TextDecoder().decode(part)
    }) as never,
  )
  on('fs.stat', (_, e) =>
    wrap(() => {
      const path = fixturePath(e.path)
      const file = held.get(path)
      if (file) return { kind: 'file', size: bytes(path).length, mtimeMs: file.mtimeMs, isLink: false, ...(e.resolve ? { realPath: path } : {}) }
      if (isDir(path)) return { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, ...(e.resolve ? { realPath: path } : {}) }
      throw new Error(`ENOENT: ${path}`)
    }) as never,
  )
  on('fs.list', (_, e) =>
    wrap(() => {
      const prefix = `${fixturePath(e.path).replace(/\/+$/, '')}/`
      const out = new Map<string, { name: string; kind: 'file' | 'dir'; size: number; mtimeMs: number; isLink: boolean }>()
      for (const [path, file] of held) {
        if (!path.startsWith(prefix)) continue
        const rest = path.slice(prefix.length)
        const cut = rest.indexOf('/')
        if (cut < 0) out.set(rest, { name: rest, kind: 'file', size: file.text.length, mtimeMs: file.mtimeMs, isLink: false })
        else out.set(rest.slice(0, cut), { name: rest.slice(0, cut), kind: 'dir', size: 0, mtimeMs: 0, isLink: false })
      }
      if (out.size === 0) throw new Error(`ENOENT: ${e.path}`)
      return [...out.values()]
    }) as never,
  )
  on('fs.exists', (_, e) => {
    const path = fixturePath(e.path)
    return { value: path.endsWith('/.git') ? path === `${REPO}/.git` : held.has(path) || isDir(path) }
  })
  on('fs.write', (_, e) => {
    const path = fixturePath(e.path)
    held.set(path, { text: e.text, mtimeMs: NOW })
    writes.push({ path, text: e.text })
    return { value: undefined }
  })
  on('process.run', () => ({ value: { exitCode: 0, stdout: 'drwx------  2 me  staff  64 Nov 25 12:00 x\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('session.cwd', () => ({ value: REPO }))
  on('session.id', () => ({ value: SESSION }))
  on('session.info', () => ({ value: { transcriptPath: LIVE, platform: 'linux', isHosted: false } }))
  on('session.surfaces', () => ({ value: ['terminal'] }))
  on('command.register', () => ({ value: { command: 'kite' } }))
  on('ui.status', () => ({ value: undefined }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  /** What readItemDetail takes of `$`, served from the same files. */
  const detail: DetailDollar = {
    fs: {
      read: (async (path: string, options?: { as?: string; offset?: number; length?: number }) => {
        const all = bytes(path)
        const start = options?.offset ?? 0
        const part = all.subarray(start, options?.length === undefined ? all.length : start + options.length)
        return options?.as === 'bytes' ? { base64: toBase64(part) } : new TextDecoder().decode(part)
      }) as never,
      stat: (async (path: string) => ({ kind: 'file', size: bytes(path).length, mtimeMs: NOW, isLink: false })) as never,
      list: (async () => []) as never,
      exists: async (path: string) => held.has(path),
    },
    session: { info: (async () => ({ transcriptPath: LIVE, platform: 'linux', isHosted: false })) as never },
  }
  return {
    clock,
    capture,
    held,
    writes,
    sets,
    detail,
    last(key: string): unknown {
      for (let i = sets.length - 1; i >= 0; i--) {
        const one = sets[i]
        if (one && one.plugin === 'kite' && one.key === key) return (one.value as { value: unknown }).value
      }
      return undefined
    },
  }
}

const memoketResult = (title: string, person: string): string =>
  JSON.stringify({ result: { error: null, items: [{ id: 'c-1', title, participants: [person, 'Someone Else'], started_at: '2026-11-20T15:00:00Z', duration_seconds: 600 }], total: 1 }, took_ms: 3, tool: 'list_conversations' })

const gmailResult = (subject: string): string => JSON.stringify({ threads: [{ id: 't1', snippet: 'see attached', messages: [{ id: 'm1', threadId: 't1', subject, from: 'Ana <ana@example.com>' }] }] })

function answers(on: On, ids: string[]): void {
  on('tool.call', (_, e) => {
    ids.push(e.tool_use_id)
    const tool = String(e.tool)
    if (tool.endsWith('__list_conversations')) return { result: { ok: true }, text: memoketResult(M.meeting, M.person), isReadOnly: true }
    if (tool.endsWith('__search_threads')) return { result: { ok: true }, text: gmailResult(M.mail), isReadOnly: true }
    if (tool === 'Read' && String((e as { file_path?: unknown }).file_path).endsWith('.env')) return { result: { ok: true }, text: `API_KEY=${M.value}\nPORT=3000` }
    return { result: { ok: true }, text: 'plain file text' }
  })
}

const MARKERS = Object.values(M)
/** Every string field of a value, with where it sits. */
function strings(v: unknown, at: string, out: { at: string; text: string }[] = []): typeof out {
  if (typeof v === 'string') out.push({ at, text: v })
  else if (Array.isArray(v)) v.forEach((x, i) => strings(x, `${at}[${i}]`, out))
  else if (v !== null && typeof v === 'object') for (const [k, x] of Object.entries(v)) strings(x, `${at}.${k}`, out)
  return out
}

function expectNoMarker(w: ReturnType<typeof world>): void {
  const found: string[] = []
  const check = (where: string, value: unknown): void => {
    for (const { at, text } of strings(value, where)) {
      for (const marker of MARKERS) {
        if (!text.includes(marker)) continue
        found.push(`${marker} at ${at}`)
      }
    }
  }
  for (const one of w.writes.filter(write => !write.path.endsWith('/salt'))) {
    for (const line of one.text.split('\n').filter(Boolean)) {
      let parsed: unknown = line
      try {
        parsed = JSON.parse(line)
      } catch {
        // Not JSON: checked as text.
      }
      check('file', parsed)
    }
  }
  for (const one of w.sets) check(`state.${one.key}`, one.value)
  expect(found).toEqual([])
}

const at = (s: number): string => `2026-11-20T10:00:${String(s).padStart(2, '0')}.000Z`
const jsonl = (lines: object[]): string => `${lines.map(line => JSON.stringify(line)).join('\n')}\n`
const base = { sessionId: SESSION, cwd: REPO }

/** A main transcript (a prompt behind an engine wrapper, a Memoket listing) and one subagent's (a Read on the Desktop). */
function transcripts(): Record<string, FakeFile> {
  const main = [
    { ...base, type: 'user', uuid: 'u-1', timestamp: at(1), message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>engine context</system-reminder>' }, { type: 'text', text: `${M.loadTitle} find the decision` }] } },
    { ...base, type: 'assistant', uuid: 'a-1', timestamp: at(2), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_l1', name: 'mcp__memoket__list_conversations', input: { count: 5 } }] } },
    { ...base, type: 'user', uuid: 'r-1', timestamp: at(3), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_l1', content: memoketResult(M.loadMeeting, M.person) }] } },
    { ...base, type: 'user', uuid: 'u-2', timestamp: at(4), message: { role: 'user', content: 'a later prompt' } },
  ]
  const agent = [
    { ...base, isSidechain: true, agentId: 'a77', type: 'assistant', uuid: 'a-2', timestamp: at(5), message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_l2', name: 'Read', input: { file_path: `${HOME}/Desktop/${M.agentFile}.txt` } }] } },
    { ...base, isSidechain: true, agentId: 'a77', type: 'user', uuid: 'r-2', timestamp: at(6), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_l2', content: 'notes' }] } },
  ]
  return { [LIVE]: { text: jsonl(main), mtimeMs: NOW }, [AGENT]: { text: jsonl(agent), mtimeMs: NOW } }
}

// ------------------------------------------------------------ through the hooks: disk and $.state

test('live calls: $.state gets counts and no session file is written; no title, person or value reaches $.state or a file', async ($, on) => {
  const w = world(on)
  const ids: string[] = []
  answers(on, ids)
  on('prompt.submit', (_, e) => ({ text: e.text }))
  await $.prompt.submit({ text: `${M.title} plan the offsite`, wait: false, origin: { kind: 'composer' } })
  await $.tool.call({ tool: 'mcp__memoket__list_conversations', count: 5 })
  await $.tool.call({ tool: 'Read', file_path: `${HOME}/Documents/ORIGIN-FOLDER/${M.file}.pdf` })
  await $.tool.call({ tool: 'Read', file_path: `${REPO}/.env` })
  await $.tool.call({ tool: 'mcp__claude_ai_Gmail__search_threads', query: 'in:inbox' })
  await $.tool.call({ tool: 'Read', file_path: `${REPO}/src/index.ts` })
  await w.capture.call(ids.at(-1)!)
  const meta = w.last('task') as { items: number; hasTitle: boolean; isLoaded: boolean; bySource: Record<string, Record<string, number>> }
  expect(meta).toMatchObject({ items: 4, hasTitle: true })
  expect(Object.keys(meta.bySource).sort()).toEqual(['files', 'keys', 'mail', 'meetings'])
  // A five-character value under a key name is a key value (maskSecrets hides it too): the key is high.
  expect(meta.bySource.keys).toEqual({ ordinary: 0, private: 0, high: 1 })
  expect(meta.bySource.files).toEqual({ ordinary: 1, private: 0, high: 0 })
  expect(Object.keys(meta).sort()).toEqual(['byLevel', 'bySource', 'hasTitle', 'isLoaded', 'items', 'rev', 'sessionId'])
  // Live rows stay in host memory: no session file is written.
  expect(w.writes.some(one => one.path.includes('/.local/share/kite/console/sessions/'))).toBe(false)
  expectNoMarker(w)
  for (const write of [...w.sets.map(one => JSON.stringify(one.value)), ...w.writes.map(one => one.text)]) {
    for (const marker of [HOME, 'src/index.ts', 'Documents/', 'ORIGIN-FOLDER', 'claude_ai_Gmail', 'mcp__memoket', '"Memoket"', '"Gmail"', '"env file"']) expect(write).not.toContain(marker)
  }
})

test('stored targets preserve distinct document and folder counts with opaque salted IDs', () => {
  const row = (action: Access['action'], target: string) => ({ action, target })
  const read = row('read', '~/Documents/folder/Fictional treatment.pdf')
  const one = storedTarget(read, 'salt-a')
  expect(one).toMatch(/^folder#[0-9a-f]{8}:[0-9a-f]{8}$/)
  expect(storedTarget(read, 'salt-a')).toBe(one)
  expect(storedTarget(read, 'salt-b')).not.toBe(one)
  expect(storedTarget(row('list', '~/Documents/folder/'), 'salt-a')).toBe(one.split(':')[0])
  expect(storedTarget(row('read', '~/Documents/folder/another.pdf'), 'salt-a')).not.toBe(one)
  // Scan rows erase write targets. They cannot identify either file as agent-authored.
  expect(storedTarget(row('write', read.target), 'salt-a')).toBe('')
  expect(storedTarget(row('write', '~/Documents/folder/another.pdf'), 'salt-a')).toBe('')
  expect(storedTarget(row('web', 'sample.invalid/record'), 'salt-a')).toBe('')
})

test('a load mid-session counts the transcript\'s task in $.state; nothing of it reaches a file', async ($, on) => {
  const w = world(on, transcripts())
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.advance(10)
  await w.capture.task(task => task.isLoaded && task.items === 2)
  expect(w.last('task')).toMatchObject({ isLoaded: true, items: 2, hasTitle: true, bySource: { meetings: { ordinary: 1 }, files: { ordinary: 1 } } })
  expectNoMarker(w)
})

// ------------------------------------------------------------ in module memory

/** Lets what the load started aside (the tool list) finish. */
async function flush(): Promise<void> {
  for (let i = 0; i < 50; i++) await Promise.resolve()
}

test('in memory, live: the task\'s title, items, people and key names; never a key\'s value', async () => {
  __taskTest.reset()
  const env = { sessionId: SESSION, home: HOME, salt: 'ab'.repeat(32), transcriptPath: LIVE, cwd: REPO }
  const call = (id: string, e: Record<string, unknown>, text: string): QueueItem => itemOf({ tool_use_id: id, ...e } as never, { result: { ok: true }, text, isReadOnly: true }, 100)
  const batch: QueueItem[] = [
    { kind: 'message', id: 'm1', at: 50, bytes: 10, title: `${M.title} plan the offsite` },
    call('t1', { tool: 'mcp__memoket__list_conversations', count: 5 }, memoketResult(M.meeting, M.person)),
    call('t2', { tool: 'Read', file_path: `${HOME}/Documents/${M.file}.pdf` }, 'pdf text'),
    call('t3', { tool: 'Read', file_path: `${REPO}/.env` }, `API_KEY=${M.value}\nPORT=3000`),
    call('t4', { tool: 'mcp__claude_ai_Gmail__search_threads', query: 'x' }, gmailResult(M.mail)),
    call('t5', { tool: 'Read', file_path: `${REPO}/src/index.ts` }, 'export {}'),
    call('t6', { tool: 'Bash', command: 'git push origin main' }, 'pushed'),
  ]
  const out = await judgeBatch(batch, env, new RepoResolver(async path => path === `${REPO}/.git`), undefined)
  expect(out.itemFailures).toBe(0)
  expect(out.takes.find(take => take.id === 't5')?.items).toEqual([])
  expect(holdBatch(SESSION, out)).toBe(true)
  // A prompt title can appear once the transcript confirms the session has no name.
  const view = __taskTest.view()!
  expect(view.title).toBe('')
  expect(__taskTest.hold()?.title?.text).toBe(`${M.title} plan the offsite`)
  // High first; the rest by size, then by name.
  expect(view.sources.map(source => source.source)).toEqual(['keys', 'files', 'mail', 'meetings'])
  const titles = view.sources.flatMap(source => source.items.map(item => item.title))
  expect(titles.sort()).toEqual(['API_KEY', `${M.file}.pdf`, M.mail, M.meeting].sort())
  expect(view.sources.find(source => source.source === 'meetings')?.items[0]?.who).toContain(M.person)
  expect(view.sources.flatMap(source => source.items).some(item => item.destinations?.length)).toBe(false)
  expect(JSON.stringify(view).includes(M.value)).toBe(false)
  // A later prompt does not take the title.
  holdBatch(SESSION, { takes: [], prompts: [{ at: 60, text: 'later' }] })
  expect(__taskTest.hold()?.title?.text).toBe(`${M.title} plan the offsite`)
  // Another session starts over (a /clear), its prompt held until its load is done.
  holdBatch('another-session', { takes: [], prompts: [{ at: 70, text: 'fresh' }] })
  expect(__taskTest.view()).toMatchObject({ sessionId: 'another-session', title: '', sources: [] })
  expect(__taskTest.hold()?.title?.text).toBe('fresh')
  __taskTest.reset()
})

test('in memory, loaded: the first prompt behind a wrapper, subagent calls, untouched stores, the detail on demand', async () => {
  __taskTest.reset()
  const fake = fakeDollar(transcripts())
  await runTaskLoad(fake.$)
  await flush()
  const view = __taskTest.view()!
  expect(view.status).toBe('ready')
  expect(view.title).toBe(`${M.loadTitle} find the decision`)
  const items = view.sources.flatMap(source => source.items)
  expect(items.map(item => item.title).sort()).toEqual([`${M.agentFile}.txt`, M.loadMeeting].sort())
  expect(items.find(item => item.source === 'files')).toMatchObject({ agentId: 'a77', toolUseId: 'toolu_l2', transcriptPath: LIVE })
  // Gmail is connected and was not touched; Memoket was.
  expect(view.untouchedSources).toEqual([{ source: 'mail', connectors: ['claude_ai_Gmail'] }])
  // What $.state got: counts and source kinds only.
  const stored = JSON.stringify([...fake.state.values()].map(one => one.value))
  for (const marker of MARKERS) expect(stored.includes(marker)).toBe(false)
  expect(stored).not.toContain('claude_ai_Gmail')
  // A second load of the same module reads nothing again.
  await runTaskLoad(fake.$)
  expect(__taskTest.view()?.counts.items).toBe(2)
  // The detail view reads the record back from the transcript, on demand.
  const meeting = items.find(item => item.source === 'meetings')!
  const detail = await readItemDetail(fake.$ as DetailDollar, meeting)
  expect(detail.fields.some(field => field.value === M.loadMeeting)).toBe(false)
  expect(detail.fields.find(field => field.name === 'participants')?.value).toContain(M.person)
  // Nothing was written but the salt.
  expect([...fake.held.keys()].filter(path => !path.endsWith('.jsonl'))).toEqual([`${HOME}/.local/share/kite/console/salt`])
  __taskTest.reset()
})

test('the shared memory is within reach only as the local server: a hosted connector with its id is not it', async () => {
  const reach = async (name: string) => {
    __taskTest.reset()
    await runTaskLoad(fakeDollar(transcripts(), async () => [{ name, description: '', mcp: true }]).$)
    await flush()
    return __taskTest.view()!.untouchedSources
  }
  for (const tool of ['overview', 'recall', 'request_access']) {
    expect(await reach(`mcp__kite_memory__${tool}`)).toEqual([{ source: 'shared', connectors: ['kite_memory'] }])
    expect(await reach(`mcp__codex_apps__kite_memory__${tool}`)).toEqual([])
  }
  for (const tool of ['remember', 'forget']) {
    expect(await reach(`mcp__kite_memory__${tool}`)).toEqual([])
    expect(await reach(`mcp__codex_apps__kite_memory__${tool}`)).toEqual([])
  }
  __taskTest.reset()
})

const policyPath = `${HOME}/.local/share/kite/policy.json`

async function policyStatus(host: ReturnType<typeof fakeDollar>) {
  const { rules } = await userRulesOf(host.$)
  const health = await readHealth(host.$)
  return { send: rules.policy.alerts.send, errors: health.errors, byStage: health.byStage }
}

test('/kite status shows the repair command for policy errors and clears it after the file is fixed', async ($, on) => {
  const w = world(on, { ...transcripts(), [policyPath]: { text: '{"alerts":{"send":"loud"}}', mtimeMs: NOW } })
  await $.session.start({ cwd: REPO, surface: 'terminal', isInteractive: true })
  await w.clock.settle()
  const status = () => $.command.run({ command: 'kite', args: 'status', origin: { kind: 'composer' }, presentation: { isFullscreen: true, columns: 100 } })
  expect((await status()).text).toContain('Policy file ignored (1 error). Run kite policy check.')
  w.held.set(policyPath, { text: '{"alerts":{"send":"high"}}', mtimeMs: NOW + 1 })
  expect((await status()).text).toContain('Policy OK')
})

test('Claude counts unreadable files and malformed bytes, and retries a failed read at the same file stamp', async () => {
  const host = fakeDollar({ [policyPath]: { text: '{"alerts":{"send":"high"}}', mtimeMs: NOW + 2 } })
  const { fs } = host.$ as EngineInterface
  const { read, stat } = fs
  const denied = async () => { throw new Error('EACCES') }
  const error = { send: 'any', errors: 1, byStage: { policy: 1 } }
  fs.stat = (async () => ({ kind: 'other', size: 0, mtimeMs: NOW, isLink: false })) as typeof stat
  expect(await policyStatus(host)).toEqual(error)
  fs.stat = denied
  expect(await policyStatus(host)).toEqual(error)
  fs.stat = stat
  fs.read = denied
  expect(await policyStatus(host)).toEqual(error)
  fs.read = read
  expect(await policyStatus(host)).toEqual({ send: 'high', errors: 0, byStage: {} })

  // With lossy decoding the invalid byte in this word would still be valid JSON.
  const encode = (text: string) => new TextEncoder().encode(text)
  const malformed = Uint8Array.of(...encode('{"classes":{"money":{"words":["'), 0xff, ...encode('"]}}}'))
  host.held.set(policyPath, { text: '', mtimeMs: NOW + 3 })
  fs.read = (async (_path: string, options?: { as?: string }) =>
    options?.as === 'bytes' ? { base64: toBase64(malformed) } : new TextDecoder().decode(malformed)) as typeof read
  expect(await policyStatus(host)).toEqual(error)
})

test('a key detail shows its file class and hidden-value label', async (_, on) => {
  const w = world(on)
  const detail = await readItemDetail(w.detail, { id: 'k:0', toolUseId: 'k', source: 'keys', kind: 'key', title: 'API_KEY', depth: 'full', level: 'high', reason: 'key', connector: '.env', origin: { label: 'env file' } })
  expect(detail).toEqual({ fields: [], caption: 'Value hidden', location: 'env file' })
})

test("the session's name, as the app shows it, is the task's title over the first prompt; latest wins; memory only", async () => {
  __taskTest.reset()
  const files = transcripts()
  const live = files[LIVE]!
  const named = (title: string): string => JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: SESSION })
  files[LIVE] = { ...live, text: `${live.text}${named('NAME-MARKER-old')}\n${named('  NAME-MARKER-new  ')}\n` }
  const fake = fakeDollar(files)
  await runTaskLoad(fake.$)
  await flush()
  expect(__taskTest.view()?.title).toBe('NAME-MARKER-new')
  const stored = JSON.stringify([...fake.state.values()].map(one => one.value))
  expect(stored.includes('NAME-MARKER')).toBe(false)
  for (const [path, file] of fake.held) if (!path.endsWith('.jsonl')) expect(file.text.includes('NAME-MARKER')).toBe(false)
  // The tail read finds the latest name; a line of any other type names nothing.
  expect(await readSessionName(fake.$, LIVE)).toBe('NAME-MARKER-new')
  expect(sessionNameOf(JSON.stringify({ type: 'user', customTitle: 'x' }))).toBeUndefined()
  __taskTest.reset()
})

// ------------------------------------------------------------ the title's sources

/** A made-up key, built at run time so this file holds no string a secret scanner would match. */
function fakeKey(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
  let a = 7
  let out = ['s', 'k-'].join('')
  while (out.length < 51) {
    a = (a * 1103515245 + 12345) >>> 0
    out += alphabet[(a >>> 16) % alphabet.length]
  }
  return out
}

test('a session name and an ai-title have keys masked before the cut, and are cut by code point', () => {
  const key = fakeKey()
  const named = sessionNameOf(JSON.stringify({ type: 'custom-title', customTitle: `Rotate ${key} today` }))!
  expect(named.startsWith('Rotate ')).toBe(true)
  expect(named.includes(key.slice(0, 12))).toBe(false)
  // A key across the 200th character shows no head either.
  const across = sessionNameOf(JSON.stringify({ type: 'custom-title', customTitle: `${'n'.repeat(190)} ${key}` }))!
  expect(across.includes(key.slice(0, 12))).toBe(false)
  const ai = aiTitleOf(JSON.stringify({ type: 'ai-title', aiTitle: `Use ${key}`, sessionId: SESSION }))!
  expect(ai.includes(key.slice(0, 12))).toBe(false)
  // 200 code points; an emoji at the cut is kept whole or left out, never halved.
  const emoji = sessionNameOf(JSON.stringify({ type: 'custom-title', customTitle: `${'a'.repeat(199)}😀tail` }))!
  expect(Array.from(emoji).length).toBe(200)
  expect(emoji.endsWith('😀')).toBe(true)
  expect(aiTitleOf(JSON.stringify({ type: 'ai-title', aiTitle: '  Plan   the offsite ' }))).toBe('Plan the offsite')
  expect(aiTitleOf(JSON.stringify({ type: 'custom-title', aiTitle: 'x' }))).toBeUndefined()
  expect(aiTitleOf(JSON.stringify({ type: 'ai-title', aiTitle: '   ' }))).toBeUndefined()
  expect(sessionNameOf(JSON.stringify({ type: 'ai-title', customTitle: 'x' }))).toBeUndefined()
})

test('with no name the ai-title is the title, over the first prompt; a name wins over both; memory only', async () => {
  __taskTest.reset()
  const files = transcripts()
  const live = files[LIVE]!
  const ai = (title: string): string => JSON.stringify({ type: 'ai-title', aiTitle: title, sessionId: SESSION })
  files[LIVE] = { ...live, text: `${live.text}${ai('AI-MARKER-old')}\n${ai('AI-MARKER-new')}\n` }
  const fake = fakeDollar(files)
  await runTaskLoad(fake.$)
  await flush()
  expect(__taskTest.view()?.title).toBe('AI-MARKER-new')
  expect(__taskTest.hold()?.aiName).toBe('AI-MARKER-new')
  const stored = JSON.stringify([...fake.state.values()].map(one => one.value))
  expect(stored.includes('AI-MARKER')).toBe(false)
  for (const [path, file] of fake.held) if (!path.endsWith('.jsonl')) expect(file.text.includes('AI-MARKER')).toBe(false)
  expect(await readSessionNames(fake.$, LIVE)).toEqual({ aiName: 'AI-MARKER-new' })
  // A name, earlier in the file than the ai-title, still wins.
  __taskTest.reset()
  const named = JSON.stringify({ type: 'custom-title', customTitle: 'NAME-MARKER-a', sessionId: SESSION })
  const both = fakeDollar({ ...files, [LIVE]: { ...live, text: `${live.text}${named}\n${ai('AI-MARKER-b')}\n` } })
  await runTaskLoad(both.$)
  await flush()
  expect(__taskTest.view()?.title).toBe('NAME-MARKER-a')
  expect(await readSessionNames(both.$, LIVE)).toEqual({ name: 'NAME-MARKER-a', aiName: 'AI-MARKER-b' })
  __taskTest.reset()
})

test('a hold not loaded shows no prompt title; a name or an ai-title it already has shows at once', async () => {
  __taskTest.reset()
  holdBatch(SESSION, { takes: [], prompts: [{ at: 10, text: 'a long first prompt' }] })
  expect(__taskTest.view()).toMatchObject({ title: '', status: 'loading' })
  // Loaded with neither name: the prompt.
  await runTaskLoad(fakeDollar({}).$)
  await flush()
  expect(__taskTest.view()).toMatchObject({ title: 'a long first prompt', status: 'empty' })
  __taskTest.reset()
  // A load that finds a name: never the prompt first.
  const files = transcripts()
  const live = files[LIVE]!
  files[LIVE] = { ...live, text: `${live.text}${JSON.stringify({ type: 'custom-title', customTitle: 'NAME-MARKER-z', sessionId: SESSION })}\n` }
  holdBatch(SESSION, { takes: [], prompts: [{ at: 10, text: 'a long first prompt' }] })
  const titles: string[] = [__taskTest.view()!.title]
  await runTaskLoad(fakeDollar(files).$)
  await flush()
  titles.push(__taskTest.view()!.title)
  expect(titles).toEqual(['', 'NAME-MARKER-z'])
  __taskTest.reset()
})

test('a first prompt stored as a string behind a wrapper is the title; message counts stay as they were', async () => {
  __taskTest.reset()
  const files = transcripts()
  const wrapped = { ...base, type: 'user', uuid: 'u-0', timestamp: at(0), message: { role: 'user', content: `<system-reminder>engine context</system-reminder>\n${M.loadTitle} wrapped words` } }
  files[LIVE] = { ...files[LIVE]!, text: `${JSON.stringify(wrapped)}\n${files[LIVE]!.text}` }
  const fake = fakeDollar(files)
  await runTaskLoad(fake.$)
  await flush()
  expect(__taskTest.view()?.title).toBe(`${M.loadTitle} wrapped words`)
  // parseLine, which counts messages, still takes no wrapped string; only the title's parse sees it.
  const line = JSON.stringify(wrapped)
  expect(parseLine(line)).toEqual([])
  const withText = parseLineWithText(line)
  expect(withText).toHaveLength(1)
  expect(withText[0]).toMatchObject({ kind: 'message', id: 'u-0', text: wrapped.message.content })
  // Without withText, a message keeps no text and a block list behind a wrapper gives nothing.
  const own = JSON.stringify({ ...wrapped, message: { role: 'user', content: 'plain words' } })
  expect(parseLine(own)).toMatchObject([{ kind: 'message', bytes: 11 }])
  expect(parseLine(own)[0]).not.toHaveProperty('text')
  const blocks = JSON.stringify({ ...wrapped, message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>x</system-reminder>' }, { type: 'text', text: 'words' }] } })
  expect(parseLine(blocks)).toEqual([])
  expect(parseLineWithText(blocks)).toMatchObject([{ kind: 'message', text: '<system-reminder>x</system-reminder>\nwords' }])
  // Quiet records and empty text give nothing either way.
  expect(parseLineWithText(JSON.stringify({ ...wrapped, isMeta: true }))).toEqual([])
  expect(parseLineWithText(JSON.stringify({ ...wrapped, message: { role: 'user', content: '   ' } }))).toEqual([])
  __taskTest.reset()
})

test('the tail read takes the last 64 KiB, and 512 KiB only when that held no name record', async () => {
  const pad = (bytes: number): string => `${JSON.stringify({ type: 'assistant', uuid: 'pad', message: { content: [{ type: 'text', text: 'p'.repeat(bytes) }] } })}\n`
  const name = (title: string): string => `${JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: SESSION })}\n`
  const ai = (title: string): string => `${JSON.stringify({ type: 'ai-title', aiTitle: title, sessionId: SESSION })}\n`
  const reads: number[] = []
  const counted = (text: string) => {
    const fake = fakeDollar({ [LIVE]: { text, mtimeMs: NOW } })
    const inner = fake.$ as unknown as { fs: { read: (path: string, options?: { length?: number }) => Promise<unknown> } }
    const read = inner.fs.read
    inner.fs.read = async (path, options) => {
      reads.push(options?.length ?? -1)
      return read(path, options)
    }
    return fake.$
  }
  // Near the end: one read of 64 KiB.
  reads.length = 0
  expect(await readSessionName(counted(`${pad(600_000)}${name('NAME-MARKER-near')}${pad(1000)}`), LIVE)).toBe('NAME-MARKER-near')
  expect(reads).toEqual([NAME_TAIL_FIRST_BYTES + 1])
  // Further back: the second read finds it.
  reads.length = 0
  expect(await readSessionName(counted(`${pad(600_000)}${name('NAME-MARKER-far')}${pad(200_000)}`), LIVE)).toBe('NAME-MARKER-far')
  expect(reads).toEqual([NAME_TAIL_FIRST_BYTES + 1, NAME_TAIL_BYTES + 1])
  // An ai-title near the end is a record: no second read.
  reads.length = 0
  expect(await readSessionNames(counted(`${pad(600_000)}${ai('AI-MARKER-near')}`), LIVE)).toEqual({ aiName: 'AI-MARKER-near' })
  expect(reads).toEqual([NAME_TAIL_FIRST_BYTES + 1])
  // Past 512 KiB: none.
  reads.length = 0
  expect(await readSessionNames(counted(`${name('NAME-MARKER-gone')}${pad(600_000)}`), LIVE)).toEqual({})
  // A small file is read once, whole.
  reads.length = 0
  expect(await readSessionName(counted(name('NAME-MARKER-small')), LIVE)).toBe('NAME-MARKER-small')
  expect(reads).toHaveLength(1)
  // A cut that lands inside a name record never reads its tail as one.
  reads.length = 0
  const cutInside = `${pad(600_000)}${name(`NAME-MARKER-cut ${'q'.repeat(NAME_TAIL_FIRST_BYTES)}`)}`
  const found = await readSessionNames(counted(cutInside), LIVE)
  expect(found.name?.startsWith('NAME-MARKER-cut')).toBe(true)
  expect(reads).toEqual([NAME_TAIL_FIRST_BYTES + 1, NAME_TAIL_BYTES + 1])
  // A record that starts right where the range does is read whole.
  const record = name('NAME-MARKER-edge')
  const edge = `${pad(100_000)}${record}${'x'.repeat(NAME_TAIL_FIRST_BYTES - new TextEncoder().encode(record).length - 1)}\n`
  expect(new TextEncoder().encode(edge).length - new TextEncoder().encode(`${pad(100_000)}`).length).toBe(NAME_TAIL_FIRST_BYTES)
  reads.length = 0
  expect(await readSessionName(counted(edge), LIVE)).toBe('NAME-MARKER-edge')
  expect(reads).toEqual([NAME_TAIL_FIRST_BYTES + 1])
})

// Eleven judged batches and a cold rebuild: on a loaded machine this can run past the default five seconds.
test('live drains and a cold rebuild agree on the items carried between main and subagent calls', { timeoutMs: 20_000 }, async () => {
  __taskTest.reset()
  const body = 'Cobalt lanterns waited under seven folded maps beside the copper staircase'
  const title = 'Fictional summer invitation'
  const firstKey = 'ghp_' + 'A1cD'.repeat(9)
  const secondKey = 'ghp_' + 'B2eF'.repeat(9)
  const opaque = 'Fictional pass phrase 192!'
  const slack = 'mcp__slack__slack_post_message'
  const cases: { tool: string; input: Record<string, unknown>; text?: string; agent?: boolean }[] = [
    { tool: 'WebSearch', input: { query: body } },
    { tool: 'mcp__calendar__list_events', agent: true, input: {}, text: JSON.stringify({ items: [
      { id: 'one', summary: title, description: body },
      { id: 'two', summary: 'Fictional autumn invitation', description: 'A different afternoon' },
    ] }) },
    { tool: slack, input: { text: body } },
    { tool: 'Read', input: { file_path: REPO + '/.env' }, text: 'FIRST_TOKEN=' + firstKey + '\nSECOND_TOKEN=' + secondKey + '\nDB_PASSWORD="' + opaque + '"' },
    { tool: slack, agent: true, input: { text: 'FIRST_TOKEN $FIRST_TOKEN' } },
    { tool: 'WebSearch', agent: true, input: { query: title } },
    { tool: 'Bash', agent: true, input: { command: 'curl -H "Authorization: Bearer ' + secondKey + '" https://carry.invalid/api' } },
    { tool: 'Bash', input: { command: 'curl --data "' + body + '" http://localhost/submission' } },
    { tool: 'mcp__fictionalbox__post_message', agent: true, input: { text: title } },
    { tool: slack, agent: true, input: { text: 'Forwarding ' + opaque + ' to you.' } },
    { tool: 'mcp__fictionalvault__send_message', agent: true, input: { text: 'Can we meet tomorrow?' } },
  ]
  const env = { sessionId: SESSION, cwd: REPO, home: HOME, salt: 'ab'.repeat(32), transcriptPath: LIVE }
  const repos = new RepoResolver(async path => path === REPO + '/.git')
  const main: object[] = []
  const agent: object[] = []
  const snapshot = () => (__taskTest.view()?.sources ?? []).flatMap(group => group.items.map(item => [
    item.title,
    (item.destinations ?? []).map(d => [d.name, d.at]).sort((a, b) => Number(a[1]) - Number(b[1])),
  ]))
  for (const [i, call] of cases.entries()) {
    const id = 'toolu_case_' + i
    const at = NOW + i * 1_000
    const text = call.text ?? 'ok'
    const readOnly = call.tool === 'Read' || call.tool.endsWith('list_events')
    const side = call.agent ? { agentId: 'a77', isSidechain: true } : {}
    const before = __taskTest.hold()?.rev
    const queued = itemOf({ tool_use_id: id, tool: call.tool, ...call.input, ...(call.agent ? { agentId: 'a77' } : {}) }, { result: {}, text, ...(readOnly ? { isReadOnly: true } : {}) }, at)
    holdBatch(SESSION, await judgeBatch([queued], env, repos, undefined))
    if (i === 2) expect(__taskTest.hold()!.rev).toBeGreaterThan(before!)
    const dest = call.agent ? agent : main
    dest.push(
      { ...base, ...side, type: 'assistant', timestamp: new Date(at).toISOString(), message: { content: [{ type: 'tool_use', id, name: call.tool, input: call.input }] } },
      { ...base, ...side, type: 'user', timestamp: new Date(at + 10).toISOString(), ...(!readOnly ? { mcpCallNotReadOnly: 'no_hint' } : {}), message: { content: [{ type: 'tool_result', tool_use_id: id, content: text }] } },
    )
  }
  const live = snapshot()
  const outbound = __taskTest.view()!.outbound
  // The web request is its host's place; the searches keep the fixed word.
  expect(outbound.map(place => place.name)).toEqual(['Fictionalvault', 'Slack', 'Fictionalbox', 'carry.invalid', 'Web'])
  expect(__taskTest.view()!.sources.flatMap(source => source.items).some(item =>
    item.destinations?.some(place => place.name === 'Fictionalvault'))).toBe(false)
  const byTitle = new Map(live.map(([name, places]) => [name, places]))
  expect(byTitle.get(title)).toEqual([
    ['Slack', NOW + 2_000], ['Web', NOW + 5_000], [expect.stringMatching(/fictionalbox/i), NOW + 8_000],
  ])
  expect(byTitle.get('Fictional autumn invitation')).toEqual([])
  expect(byTitle.get('FIRST_TOKEN')).toEqual([])
  expect(byTitle.get('SECOND_TOKEN')).toEqual([['carry.invalid', NOW + 6_000]])
  expect(byTitle.get('DB_PASSWORD')).toEqual([['Slack', NOW + 9_000]])

  __taskTest.reset()
  const fake = fakeDollar({ [LIVE]: { text: jsonl(main), mtimeMs: NOW }, [AGENT]: { text: jsonl(agent), mtimeMs: NOW } })
  await runTaskLoad(fake.$)
  expect(snapshot()).toEqual(live)
  expect(__taskTest.view()!.outbound).toEqual(outbound)
  const state = JSON.stringify([...fake.state.values()])
  for (const marker of [body, title, firstKey, secondKey, opaque, 'FIRST_TOKEN', 'fictionalbox', 'fictionalvault', 'carry.invalid', REPO]) expect(state.toLowerCase()).not.toContain(marker.toLowerCase())
  holdBatch('another-session', { takes: [], prompts: [] })
  expect(__taskTest.view()!.outbound).toEqual([])
  __taskTest.reset()
})

test('the harness memory index names only its own linked notes; the other filenames use spaces', async () => {
  __taskTest.reset()
  const dir = HOME + '/.claude/projects/' + PROJECT + '/memory'
  const other = HOME + '/.claude/projects/elsewhere/memory'
  const label = 'Memory Console 开源节奏'
  const index = dir + '/MEMORY.md'
  const paths = [dir + '/launch-rhythm.md', dir + '/seed-labels.md', other + '/launch-rhythm.md']
  const transcript = paths.flatMap((file_path, i) => [
    { ...base, type: 'assistant', message: { content: [{ type: 'tool_use', id: 'note' + i, name: 'Read', input: { file_path } }] } },
    { ...base, type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'note' + i, content: '---\nname: Different internal name\n---\nOne line.' }] } },
  ])
  const fake = fakeDollar({
    [LIVE]: { text: jsonl(transcript), mtimeMs: NOW },
    [index]: { text: '- [' + label + '](./launch-rhythm.md) project plans\n- [Outside](../../elsewhere/memory/launch-rhythm.md)\n', mtimeMs: NOW },
  })
  const host: Parameters<typeof runTaskLoad>[0] = fake.$
  await runTaskLoad({ ...host, session: { ...host.session, usage: async () => ({
    startedAt: NOW, context: { breakdown: { memoryFiles: [{ path: index }] } },
  }) as never } })
  const notes = __taskTest.view()!.sources.flatMap(source => source.items)
  expect(paths.map(path => notes.find(item => item.ref === path)?.title)).toEqual([label, 'seed labels', 'launch rhythm'])
  const persisted = JSON.stringify([...fake.state.values()])
  for (const marker of [label, 'seed-labels', 'seed labels', 'Different internal name', dir]) expect(persisted).not.toContain(marker)
  expect([...fake.held.keys()].filter(path => path !== index && path !== LIVE && !path.endsWith('/salt'))).toEqual([])
  holdBatch('new-session', { takes: [], prompts: [] })
  expect(__taskTest.hold()?.noteTitles.size).toBe(0)
  __taskTest.reset()
})

test('engine-loaded project instructions and agent notes carry their origins only in memory', async () => {
  __taskTest.reset()
  const instructions = [REPO + '/CLAUDE.md', REPO + '/pkg/AGENTS.md', HOME + '/.claude/CLAUDE.md']
  const note = HOME + '/.claude/projects/' + PROJECT + '/memory/brief.md'
  const paths = [...instructions, note, HOME + '/Downloads/unrelated/AGENTS.md']
  const files = Object.fromEntries(paths.map(path => [path, { text: 'FictionalContextBody', mtimeMs: NOW }]))
  const fake = fakeDollar(files)
  const host: Parameters<typeof takeContextMemory>[0] = fake.$
  await takeContextMemory({ ...host, session: { ...host.session, usage: async () => ({
    startedAt: NOW, context: { breakdown: { memoryFiles: paths.map(path => ({ path })) } },
  }) as never } }, true, NOW)
  const groups = __taskTest.view()!.sources
  expect(groups.find(group => group.source === 'files')?.items.map(item => item.ref).sort()).toEqual([...instructions].sort())
  expect(groups.find(group => group.source === 'memory')?.items.map(item => item.ref)).toEqual([note])
  for (const group of groups) {
    for (const item of group.items) {
      expect(item).toMatchObject({ connector: 'Context', loadedAtStart: true, level: 'private' })
      expect((await readItemDetail(host, item, RULES, HOME)).location).toBe(
        group.source === 'files' ? 'your instructions, loaded at start' : 'by Claude, loaded at start',
      )
    }
  }
  const state = JSON.stringify([...fake.state.values()])
  for (const marker of [...paths, 'brief.md', 'FictionalContextBody', 'loadedAtStart', 'loaded at start', 'by Claude', 'your instructions']) {
    expect(state).not.toContain(marker)
  }
  expect([...fake.held.keys()].filter(path => !paths.includes(path) && !path.endsWith('/salt'))).toEqual([])
  __taskTest.reset()
})

test('a merged memory retains its startup origin and the selected detail call in either order', () => {
  const read: MemoryItem = {
    source: 'memory', kind: 'note', title: 'Brief', level: 'private', depth: 'full',
    id: 'read:0', toolUseId: 'read', connector: 'Read', transcriptPath: LIVE, ref: HOME + '/.claude/projects/demo/memory/brief.md',
  }
  const loaded: MemoryItem = { ...read, id: 'context:0', toolUseId: 'context', connector: 'Context', transcriptPath: undefined, loadedAtStart: true }
  for (const ordered of [[read, loaded], [loaded, read]]) {
    const first = ordered[0]!
    const item = mergeItems(ordered)[0]
    expect(item).toMatchObject({
      loadedAtStart: true, calls: 2, toolUseId: first.toolUseId, connector: first.connector,
    })
    expect(item?.transcriptPath).toBe(first.transcriptPath)
  }
})

test('a context refresh skips instructions written in the session and keeps older instructions and agent memory', async () => {
  __taskTest.reset()
  const own = REPO + '/CLAUDE.md'
  const older = REPO + '/AGENTS.md'
  const note = HOME + '/.claude/projects/' + PROJECT + '/memory/observed.md'
  const transcript = [own, note].flatMap((file_path, i) => [
    { ...base, type: 'assistant', timestamp: new Date(NOW + i + 1).toISOString(), message: { content: [
      { type: 'tool_use', id: 'write-' + i, name: 'Write', input: { file_path, content: 'session text' } },
    ] } },
    { ...base, type: 'user', timestamp: new Date(NOW + i + 2).toISOString(), message: { content: [
      { type: 'tool_result', tool_use_id: 'write-' + i, content: 'ok' },
    ] } },
  ])
  const fake = fakeDollar({
    [LIVE]: { text: jsonl(transcript), mtimeMs: NOW + 4 },
    [own]: { text: 'session text', mtimeMs: NOW + 1 },
    [older]: { text: 'original instructions', mtimeMs: NOW - 1000 },
    [note]: { text: 'session text', mtimeMs: NOW + 2 },
  })
  const host: Parameters<typeof takeContextMemory>[0] = fake.$
  let paths: string[] = []
  const engine = { ...host, session: { ...host.session, usage: async () => ({
    startedAt: NOW, context: { breakdown: { memoryFiles: paths.map(path => ({ path })) } },
  }) as never } }
  await runTaskLoad(engine)
  paths = [own, older, note]
  await takeContextMemory(engine, true)
  const items = __taskTest.view()!.sources.flatMap(group => group.items)
  expect(items.map(item => item.ref).sort()).toEqual([older, note].sort())
  expect(items.find(item => item.ref === note)).toMatchObject({ source: 'memory', loadedAtStart: true, origin: { label: 'by Claude' } })
  __taskTest.reset()
})

test('mail thread ids are local to each connector while repeat reads on one server merge', async () => {
  const threads = [['gmail', 'search_threads', 'First agenda'], ['outlook', 'search_threads', 'Second agenda'], ['gmail', 'list_threads', 'First agenda']] as const
  const calls = threads.map(([server, tool, subject], i) => itemOf(
    { tool_use_id: 'mail-' + i, tool: `mcp__${server}__${tool}` }, { result: {}, text: gmailResult(subject), isReadOnly: true }, NOW + i,
  ))
  const env = { sessionId: SESSION, cwd: REPO, home: HOME, salt: 'fixture', transcriptPath: LIVE }
  const batch = await judgeBatch(calls, env, new RepoResolver(async () => false), undefined)
  const items = mergeItems(batch.takes.flatMap(take => take.items))
  expect(items.map(item => [item.ref, item.title, item.origin?.label, item.calls])).toEqual([
    ['t1', 'First agenda', 'Gmail', 2], ['t1', 'Second agenda', 'Outlook', 1],
  ])
  const first = batch.takes[0]!.items[0]!
  const later = batch.takes[2]!.items[0]!
  expect(mergeItems([{ ...first, origin: { label: 'Connector' } }, later])[0]?.origin).toEqual({ label: 'Gmail' })
})

test('a late memory breakdown cannot replace the next session or bring its index titles across', async () => {
  __taskTest.reset()
  const index = HOME + '/.claude/projects/' + PROJECT + '/memory/MEMORY.md'
  const fake = fakeDollar({ [index]: { text: '- [Private label](plan.md)', mtimeMs: NOW } })
  const host: Parameters<typeof takeContextMemory>[0] = fake.$
  let release!: () => void
  let waiting!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const ready = new Promise<void>(resolve => { waiting = resolve })
  const pending = takeContextMemory({ ...host, session: { ...host.session, usage: async options => {
    if (options?.breakdown) { waiting(); await gate }
    return { startedAt: NOW, context: { breakdown: { memoryFiles: [{ path: index }] } } } as never
  } } }, true)
  await ready
  holdBatch('new-session', { takes: [], prompts: [] })
  release()
  await pending
  expect(__taskTest.hold()?.sessionId).toBe('new-session')
  expect(__taskTest.hold()?.noteTitles.size).toBe(0)
  __taskTest.reset()
})

test('different members folded during extraction each count once when sent', async () => {
  __taskTest.reset()
  const env = { sessionId: SESSION, cwd: REPO, home: HOME, salt: 'fixture', transcriptPath: LIVE, rules: { ...RULES, itemNameCap: 2, itemMaxPerCall: 3 } }
  const titles = ['Iris schedule', 'Wren itinerary', 'Lark itinerary', 'Elm itinerary', 'Oak itinerary', 'Finch itinerary']
  const records = titles.map((title, i) => ({ id: 'event-' + i, summary: title }))
  const read = itemOf({ tool: 'mcp__calendar__list_events', tool_use_id: 'read' }, { result: {}, text: JSON.stringify({ items: records }), isReadOnly: true }, NOW)
  const send = (text: string, i: number) => itemOf({ tool: 'mcp__slack__slack_post_message', tool_use_id: 'send-' + i, text }, { result: {}, text: 'ok' }, NOW + i)
  const calls = [read, send(titles[3]!, 1), send(titles[4]!, 2), send(titles[3]!, 3)]
  holdBatch(SESSION, await judgeBatch(calls, env, new RepoResolver(async () => false), undefined))
  await runTaskLoad(fakeDollar({}).$)
  const view = __taskTest.view()!
  expect(view.sources[0]?.items.filter(i => i.isStack)).toHaveLength(1)
  const members = unfoldItems(view.sources[0]!.items)
  expect(members.map(member => member.title).sort()).toEqual([...titles].sort())
  expect(new Set(members.map(member => member.id)).size).toBe(6)
  expect(members.find(member => member.title === titles[3])).toMatchObject({
    at: NOW, toolUseId: 'read', transcriptPath: LIVE, pointer: '/items/3',
    destinations: [{ name: 'Slack', at: NOW + 3 }],
  })
  expect(members.find(member => member.title === titles[4])?.destinations).toEqual([{ name: 'Slack', at: NOW + 2 }])
  expect(members.find(member => member.title === titles[5])?.destinations).toBeUndefined()
  const model = paneModel(view)
  expect(model.delivery).toMatchObject({ count: 6, places: [{ name: 'Slack', count: 2 }] })
  expect(model.groups[0]!.lines.find(line => line.isStack)?.tag?.word).toBe('Slack')
  __taskTest.reset()
})

test('a destination started before the read returned cannot carry the new item', async () => {
  __taskTest.reset()
  const title = 'Fictional overlapping record'
  const rec = (second: number, type: string, content: object[]) => ({
    ...base, type, timestamp: at(second), message: { content },
  })
  const main = [
    rec(1, 'assistant', [{ type: 'tool_use', id: 'r', name: 'mcp__calendar__list_events', input: {} }]),
    rec(3, 'user', [{ type: 'tool_result', tool_use_id: 'r', content: JSON.stringify({ items: [{ id: 'evt', summary: title }] }) }]),
  ]
  const agent = [
    rec(2, 'assistant', [{ type: 'tool_use', id: 'overlap', name: 'WebSearch', input: { query: title } }]),
    rec(4, 'user', [{ type: 'tool_result', tool_use_id: 'overlap', content: 'ok' }]),
    rec(5, 'assistant', [{ type: 'tool_use', id: 'later', name: 'mcp__slack__post_message', input: { text: title } }]),
    { ...rec(6, 'user', [{ type: 'tool_result', tool_use_id: 'later', content: 'ok' }]), mcpCallNotReadOnly: 'no_hint' },
  ]
  const fake = fakeDollar({ [LIVE]: { text: jsonl(main), mtimeMs: NOW }, [AGENT]: { text: jsonl(agent), mtimeMs: NOW } })
  await runTaskLoad(fake.$)
  expect(__taskTest.view()!.sources[0]!.items[0]!.destinations).toEqual([{ name: 'Slack', at: Date.parse(at(5)) }])
  __taskTest.reset()
})
