// The task pane and the chip, as a surface mounts them: the start frame, the
// task as a list (one group per source, a line per item, its tag), an item
// opened from its name and walked with ↑ ↓ across the groups, the context
// line at the bottom, on the terminal and the desktop; and the drawings' own
// rules (draw.ts, tree.ts). Every title, person and place here is a
// synthetic marker, and none may reach $.state or a file.

import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'
import type { TestBody } from 'claude-code/testing'

import { __taskTest } from '../capture'
import { type StateWrite, watchCapture } from '../fixtures/capture'
import { fixturePath } from '../fixtures/paths'
import { HOME, NOW, PROJECT, REPO } from '../fixtures/transcripts'
import type { FakeFile } from '../fixtures/transcripts'
import type { MemoryItem } from '../model'
import { contextFillOf } from '../store'
import { chipMarksOf, taskView } from '../view'
import {
  DETAIL_PIC_W,
  LINE_CHIP_DRAWN_W,
  LINE_CHIP_W,
  LINE_H,
  LINE_MARK_MAX,
  MIN_W,
  SOURCE_NAMES,
  SOURCE_ORDER,
  GLYPH_W,
  aggregate,
  chipMarks,
  clipUnits,
  contextBarSvg,
  contextWords,
  detailPictogram,
  geometryOf,
  glyphSvg,
  hairlineSvg,
  lineChipSvg,
  paneModel,
  STRETCH_W,
  tokenWords,
  unitsOf,
  walkOrder,
} from './draw'
import { palette } from './pictograms'
import { MASK, maskSecrets } from '../secrets'
import { FLASH_MS, __paneTest, askedOf } from './pane'
import { HOLD } from '../live'
import { SHELF_ALT, shelfSvg, stageOf } from './live-draw'
import { CELL_PX, GLYPH_ALT, MAX_COLS, NOTHING_YET, RED, RULE_ALT, STACK_BELOW_COLS, cells, chipTree, contextBar, deskBody, detailTree, fieldLabel, isMarkdownItem, paneTree, readableMarkdown, routeLeft, sizedSvg, svgSizeOf, terminalTree, whereUnits } from './tree'
import type { Table } from './tree'

const SESSION = 'pane-session-0001'
const LIVE = `${HOME}/.claude/projects/${PROJECT}/${SESSION}.jsonl`

const M = {
  title: 'TITLEMARK-a1',
  event: 'EVENTMARK-b2',
  person: 'PERSONMARK-c3',
  place: 'PLACEMARK-d4',
  mail: 'MAILMARK-e5',
} as const
const MARKERS = Object.values(M)

const PANE_PROPS = { title: 'KITE', isFocused: false, bodyColumns: 50, placement: 'dock', scroll: { offset: 0, bodyRows: 42 }, view: {} } as const

const CAL = 'mcp__claude_ai_Google_Calendar__list_events'
const GMAIL = 'mcp__claude_ai_Gmail__search_threads'

const calendarResult = JSON.stringify({
  items: [
    { id: 'e1', summary: `Dr. ${M.event} follow-up`, start: { dateTime: '2026-11-26T14:30:00-05:00' }, location: M.place, description: 'Bring the lab results.', attendees: [{ email: 'x@example.com', displayName: M.person }] },
    { id: 'e2', summary: 'Pipeline review', start: { dateTime: '2026-11-26T16:00:00-05:00' } },
    { id: 'e3', summary: 'Design crit', start: { dateTime: '2026-11-26T10:00:00-05:00' } },
  ],
})
const mailResult = JSON.stringify({ threads: [{ id: 't1', messages: [{ id: 'm1', threadId: 't1', subject: M.mail, from: `${M.person} <p@example.com>` }] }] })

type WorldOptions = {
  /** A call's result text by its tool and input; absent, the defaults below. */
  answers?: (tool: string, input: Record<string, unknown>) => string | undefined
  identityKind?: string
  /** The memory files the engine's context breakdown lists. */
  memoryFiles?: string[]
  /** Holds a call open until it settles (a call still running). */
  gate?: (tool: string) => Promise<void> | undefined
  /** The surfaces the session draws on; absent, the desktop. */
  surfaces?: string[]
  /** Leaves `$.session.cwd` or `$.session.id` unanswered while it says so (a host that never replies). */
  hang?: (what: 'cwd' | 'id') => boolean
}

/** A session answered from memory: files by path, state and file writes recorded. */
function world(on: On, files: Record<string, FakeFile> = {}, context: { tokens?: number; window: number; percent?: number } = { window: 1_000_000 }, options: WorldOptions = {}) {
  const clock = mock.clock(on, { now: NOW })
  mock.env(on, { HOME })
  const held = new Map(Object.entries(files))
  const writes: { path: string; text: string }[] = []
  const sets: StateWrite[] = []
  const storeWrites: { key: string; value: unknown }[] = []
  const ids: string[] = []
  const bytes = (path: string): Uint8Array => {
    const file = held.get(path)
    if (file === undefined) throw new Error(`ENOENT: ${path}`)
    return new TextEncoder().encode(file.text)
  }
  const isDir = (path: string): boolean => [...held.keys()].some(key => key.startsWith(`${path.replace(/\/+$/, '')}/`))
  const wrap = <T,>(fn: () => T): { value: T } | { deny: string } => {
    try {
      return { value: fn() }
    } catch (err) {
      return { deny: String((err as Error).message) }
    }
  }
  const capture = watchCapture(on, clock, e => sets.push(e), breakdown => {
    const memoryFiles = (options.memoryFiles ?? []).map(path => ({ path, type: 'AutoMem', tokens: 100 }))
    return { startedAt: NOW, context: breakdown === undefined ? context : { ...context, breakdown: { memoryFiles } }, rateLimits: [] }
  })
  on('store.get', (_, e) => ({ value: storeWrites.findLast(write => write.key === e.key)?.value }))
  on('store.set', (_, e) => {
    storeWrites.push({ key: e.key, value: e.value })
    return { value: undefined }
  })
  on('fs.read', (_, e) =>
    wrap(() => {
      const all = bytes(fixturePath(e.path))
      const start = e.offset ?? 0
      const part = all.subarray(start, e.length === undefined ? all.length : start + e.length)
      if (e.as === 'bytes') {
        let binary = ''
        for (const b of part) binary += String.fromCharCode(b)
        return { base64: btoa(binary) }
      }
      return new TextDecoder().decode(part)
    }) as never,
  )
  on('fs.stat', (_, e) =>
    wrap(() => {
      const path = fixturePath(e.path)
      if (held.has(path)) return { kind: 'file', size: bytes(path).length, mtimeMs: NOW, isLink: false, ...(e.resolve ? { realPath: path } : {}) }
      if (isDir(path)) return { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, ...(e.resolve ? { realPath: path } : {}) }
      throw new Error(`ENOENT: ${path}`)
    }) as never,
  )
  on('fs.list', (_, e) =>
    wrap(() => {
      const prefix = `${fixturePath(e.path).replace(/\/+$/, '')}/`
      const out = new Map<string, { name: string; kind: 'file' | 'dir'; size: number; mtimeMs: number; isLink: boolean }>()
      for (const path of held.keys()) {
        if (!path.startsWith(prefix)) continue
        const rest = path.slice(prefix.length)
        const cut = rest.indexOf('/')
        out.set(cut < 0 ? rest : rest.slice(0, cut), { name: cut < 0 ? rest : rest.slice(0, cut), kind: cut < 0 ? 'file' : 'dir', size: 0, mtimeMs: NOW, isLink: false })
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
  on('process.run', () => ({ value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  let identityReads = 0
  on('session.identity', () => {
    identityReads++
    return { value: { kind: options.identityKind ?? 'api-key', isVerified: false } }
  })
  const never = <T,>(): Promise<T> => new Promise<T>(() => undefined)
  on('session.cwd', () => (options.hang?.('cwd') ? never<{ value: string }>() : { value: REPO }))
  on('session.id', () => (options.hang?.('id') ? never<{ value: string }>() : { value: SESSION }))
  on('session.info', () => ({ value: { transcriptPath: LIVE, platform: 'linux', isHosted: false } }))
  on('session.surfaces', () => ({ value: options.surfaces ?? ['desktop'] }) as never)
  on('session.measure', (_, e) => ({ changed: e.changed }))
  on('command.register', () => ({ value: { command: 'kite' } }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('tool.list', () => ({ value: [{ name: CAL, description: '', mcp: true }, { name: GMAIL, description: '', mcp: true }, { name: 'mcp__contacts__search', description: '', mcp: true }] }) as never)
  on('tool.call', async (_, e) => {
    ids.push(e.tool_use_id)
    const tool = String(e.tool)
    await options.gate?.(tool)
    const answer = options.answers?.(tool, e as unknown as Record<string, unknown>)
    if (answer !== undefined) return { result: { ok: true }, text: answer, isReadOnly: true }
    if (tool === CAL) return { result: { ok: true }, text: calendarResult, isReadOnly: true }
    if (tool === GMAIL) return { result: { ok: true }, text: mailResult, isReadOnly: true }
    return { result: { ok: true }, text: 'export {}' }
  })
  on('prompt.submit', (_, e) => ({ text: e.text }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  return { clock, capture, held, writes, sets, storeWrites, ids, identityReads: () => identityReads }
}

/** The session's transcript as Claude Code writes it: each call's use and result. */
function transcriptOf(calls: { id: string; tool: string; input: Record<string, unknown>; text: string }[]): string {
  const lines: string[] = []
  calls.forEach((call, i) => {
    lines.push(JSON.stringify({ type: 'assistant', uuid: `a${i}`, sessionId: SESSION, timestamp: '2026-11-25T12:00:00.000Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: call.id, name: call.tool, input: call.input }] } }))
    lines.push(JSON.stringify({ type: 'user', uuid: `r${i}`, sessionId: SESSION, timestamp: '2026-11-25T12:00:01.000Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: call.text }] } }))
  })
  return `${lines.join('\n')}\n`
}

function strings(v: unknown, at: string, out: { at: string; text: string }[] = []): typeof out {
  if (typeof v === 'string') out.push({ at, text: v })
  else if (Array.isArray(v)) v.forEach((x, i) => strings(x, `${at}[${i}]`, out))
  else if (v !== null && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      // A key is written too: a name used as a key is kept as surely as one used as a value.
      out.push({ at: `${at} key`, text: k })
      strings(x, `${at}.${k}`, out)
    }
  }
  return out
}

/** No marker in a key or a value written to $.state or $.store, or in a file. */
function expectNothingTitled(w: ReturnType<typeof world>): void {
  const found: string[] = []
  for (const one of w.sets) for (const { at, text } of strings({ [one.key]: one.value, ...(one.id !== undefined ? { [one.id]: null } : {}) }, 'state')) for (const m of MARKERS) if (text.includes(m)) found.push(`${m} at ${at}`)
  for (const one of w.storeWrites) for (const { at, text } of strings({ [one.key]: one.value }, 'store')) for (const m of MARKERS) if (text.includes(m)) found.push(`${m} at ${at}`)
  for (const one of w.writes) for (const m of MARKERS) if (one.text.includes(m)) found.push(`${m} in ${one.path}`)
  expect(found).toEqual([])
}

// ------------------------------------------------------------ mounted

type Found = { type: string; key?: string; text?: string; props: Record<string, unknown> }

/** The context line's Svg, when the pane draws one. */
async function contextLine(pane: { findAll: (q: { type: string }) => Promise<Found[]> }): Promise<Found | undefined> {
  return (await pane.findAll({ type: 'Svg' })).find(svg => String(svg.props.alt).startsWith('Context '))
}

test('the task pane: the start frame, the list, an item opened and walked across groups, the context line, on the terminal and the desktop; nothing titled is kept', async ($, on) => {
  __taskTest.reset()
  __paneTest.reset()
  const w = world(on)
  await $.session.start({ cwd: REPO, surface: 'desktop', isInteractive: true })
  await w.clock.advance(10)
  await w.clock.settle()

  // Start: nothing taken yet, said once; each reachable store a faint slot and its name, nothing to open, no count.
  for (const surface of ['terminal', 'desktop'] as const) {
    const pane = await $.ui.mount({ plugin: 'kite', surface, component: 'Pane', requestId: 'kite', props: PANE_PROPS })
    if (surface === 'desktop') {
      // The glyph drawn; the words host Text, bold, in the host's own face.
      const svgs = await pane.findAll({ type: 'Svg' })
      expect(svgs[0]?.props.alt).toBe(GLYPH_ALT)
      expect((await pane.find({ type: 'Text', text: 'Memory Console' }))?.props).toMatchObject({ weight: 'bold' })
    } else {
      expect((await pane.find({ type: 'Text', text: /Memory Console/ }))?.text).toContain('Memory Console')
      expect(await pane.find({ type: 'Svg' })).toBeUndefined()
    }
    expect((await pane.find({ type: 'Text', text: NOTHING_YET }))?.props.dimColor).toBe(true)
    for (const name of ['Memory files', 'Keys', 'Files', 'Contacts']) expect((await pane.find({ type: 'Text', text: name }))?.props.dimColor).toBe(true)
    // Nothing to open: the header's `Continue in Codex` is the one Button.
    expect((await pane.findAll({ type: 'Button' })).map(b => b.key)).toEqual(['kite:codex'])
    // No fill yet: no context line.
    expect(await pane.find({ type: 'Text', text: 'Context' })).toBeUndefined()
    if (surface === 'desktop') expect(await contextLine(pane)).toBeUndefined()
    await pane.unmount()
  }

  await $.prompt.submit({ text: `${M.title} prep me for tomorrow`, wait: false, origin: { kind: 'composer' } })
  const inputs = [
    { tool: CAL, input: { timeMin: '2026-11-26' } },
    { tool: GMAIL, input: { query: 'renewal' } },
    { tool: 'Read', input: { file_path: `${REPO}/src/index.ts` } },
  ]
  for (const one of inputs) await $.tool.call({ tool: one.tool, ...one.input } as never)
  await w.clock.advance(2000)
  await w.capture.call(w.ids.at(-1)!)
  const texts = [calendarResult, mailResult, 'export {}']
  w.held.set(LIVE, { text: transcriptOf(inputs.map((one, i) => ({ id: w.ids[i]!, tool: one.tool, input: one.input, text: texts[i]! }))), mtimeMs: NOW })
  const calId = w.ids[0]!
  const mailId = w.ids[1]!

  // Desktop: the header, a heading per source (its name and count), a line per item, its name a Button.
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  const svgs = await pane.findAll({ type: 'Svg' })
  // The task's title is host Text under the wordmark: two lines at most, wrapped and cut by the host.
  expect((await pane.find({ type: 'Text', text: new RegExp(M.title) }))?.props.maxLines).toBe(2)
  expect(svgs.some(svg => String(svg.props.alt).includes(M.title) || String(svg.props.source).includes(M.title))).toBe(false)
  for (const svg of svgs) expect(String(svg.props.source).length).toBeLessThanOrEqual(131072)
  // Only images: nothing on the pane is an interactive Svg.
  expect(svgs.filter(svg => svg.props.isInteractive === true)).toHaveLength(0)
  expect(svgs.some(svg => String(svg.props.source).includes('prefers-color-scheme:dark'))).toBe(true)
  // At rest: the numbers, the route map, the high line, `Show all`; the groups only once it is pressed.
  expect((await pane.findAll({ type: 'Button' })).map(b => b.key)).toEqual(['kite:codex', `open-risk:${calId}:0`, 'kite:all'])
  expect((await pane.find({ type: 'Button', key: 'kite:all' }))?.props).toMatchObject({ label: 'Show all 4 ›', plain: true, dimColor: true })
  expect(await pane.find({ type: 'Text', text: /^Google Calendar$/ })).toBeUndefined()
  await pane.press({ key: 'kite:all' })
  expect((await pane.find({ type: 'Button', key: 'kite:all' }))?.props.label).toBe('Hide')
  expect((await pane.findAll({ type: 'Text', text: /^Calendar$/ })).some(t => t.props.weight === 'semibold')).toBe(true)
  const count = await pane.find({ type: 'Text', text: /^3$/ })
  expect(count?.props).toMatchObject({ dimColor: true, tabular: true })
  expect((await pane.findAll({ type: 'Text', text: /^Google Calendar$/ }))).toHaveLength(1)
  expect((await pane.find({ type: 'Text', text: /^Google Calendar$/ }))?.props).toMatchObject({ dimColor: true, size: 'footnote' })
  expect((await pane.findAll({ type: 'Text', text: /^Mail$/ })).some(t => t.props.weight === 'semibold')).toBe(true)
  // The lines open their items; the calendar's high one first, in red, its tag at the right.
  const opens = (await pane.findAll({ type: 'Button' })).map(b => b.key).filter(key => key?.startsWith('open:'))
  expect(opens).toHaveLength(4)
  expect(opens.every(key => key?.startsWith('open:'))).toBe(true)
  expect(opens[0]).toBe(`open:${calId}:0`)
  expect(opens[3]).toBe(`open:${mailId}:0`)
  const first = await pane.find({ type: 'Button', key: `open:${calId}:0` })
  // The desktop draws a Button as its label alone: the name is the label, and nothing it needs rides on a child.
  expect(first?.props.label).toContain(M.event)
  expect(await pane.find({ type: 'Text', text: new RegExp(M.event) })).toBeUndefined()
  // Underlined while its line is hovered: the Button's own hover, which the desktop draws (a child Text's it would drop).
  const drawnLines = JSON.stringify(await pane.drawn())
  // The four lines of the list, and the high one among the lines that matter.
  expect(drawnLines.split('"hover":{"underline":true}').length - 1).toBe(5)
  expect(drawnLines).not.toContain('"type":"Text","props":{"color":"#E4002B","wrap"')
  expect((await pane.find({ type: 'Text', text: 'Health' }))?.props).toMatchObject({ color: RED, weight: 'semibold', size: 'footnote' })
  // The root column reaches one row short of the body (both in the host's own line), so the context line sits at its bottom.
  expect(((await pane.drawn()) as unknown as Found).props.minHeight).toBe(PANE_PROPS.scroll.bodyRows - 1)

  // Opened from its name: the record's fields as the tool returned them, read from the transcript.
  await pane.press({ key: `open:${calId}:0` })
  expect(await pane.find({ type: 'Button', key: 'kite:close' })).toBeDefined()
  // The item's title is a heading beside its pictogram, not a headline.
  const named = await pane.findAll({ type: 'Text', text: new RegExp(M.event) })
  expect(named.some(t => t.props.size === 'heading' && t.props.weight === 'semibold')).toBe(true)
  // ↑ ↓ × are their own labels: no child the desktop would drop.
  expect((await pane.find({ type: 'Button', key: 'kite:close' }))?.props.label).toBe('×')
  expect(named.some(t => t.props.size === 'title' || t.props.weight === 'bold')).toBe(false)
  expect((await pane.find({ type: 'Text', text: new RegExp(M.place) }))?.text).toBe(M.place)
  expect(await pane.find({ type: 'Text', text: /timeMin/ })).toBeUndefined()
  expect((await pane.find({ type: 'Text', text: 'Title and time' }))?.props.dimColor).toBe(true)
  expect((await pane.find({ type: 'Button', key: 'kite:details' }))?.props).toMatchObject({ label: 'details', plain: true, dimColor: true })
  await pane.press({ key: 'kite:details' })
  expect((await pane.find({ type: 'Text', text: /timeMin/ }))?.props).toMatchObject({ mono: true, size: 'footnote' })
  await pane.press({ key: 'kite:details' })
  expect(await pane.find({ type: 'Text', text: /timeMin/ })).toBeUndefined()
  const companion = (await pane.findAll({ type: 'Button' })).find(b => b.props.label === 'Pipeline review')!
  expect(companion.props).toMatchObject({ dimColor: true, plain: true })
  await pane.press({ key: String(companion.key) })
  expect((await pane.find({ type: 'Text', text: 'Pipeline review' }))?.props.size).toBe('heading')
  await pane.press({ key: 'kite:close' })
  await pane.press({ key: `open:${calId}:0` })
  // ↑ ↓ walk the whole list: the first item has nothing before it; three steps on, the mail item, the last.
  expect((await pane.find({ type: 'Button', key: 'kite:prev' }))?.props.dimColor).toBe(true)
  await pane.press({ key: 'kite:prev' })
  expect((await pane.find({ type: 'Text', text: new RegExp(M.place) }))?.text).toBe(M.place)
  await pane.press({ key: 'kite:next' })
  expect(await pane.find({ type: 'Text', text: new RegExp(M.place) })).toBeUndefined()
  expect((await pane.find({ type: 'Text', text: /Design crit|Pipeline review/ }))?.text).toBeDefined()
  await pane.press({ key: 'kite:next' })
  await pane.press({ key: 'kite:next' })
  expect((await pane.find({ type: 'Text', text: new RegExp(M.mail) }))?.text).toContain(M.mail)
  expect((await pane.find({ type: 'Button', key: 'kite:next' }))?.props.dimColor).toBe(true)
  await pane.press({ key: 'kite:prev' })
  expect((await pane.find({ type: 'Text', text: /Design crit|Pipeline review/ }))?.text).toBeDefined()
  // A quiet way back.
  await pane.press({ key: 'kite:close' })
  expect(await pane.find({ type: 'Button', key: 'kite:close' })).toBeUndefined()
  expect(await pane.find({ type: 'Button', key: `open:${calId}:0` })).toBeDefined()
  await pane.unmount()

  // The context line: written by session.measure as three numbers, drawn as the pane's last line.
  // What $.state holds for it: the value under its shape tag.
  const contextWrites = (): unknown[] => w.sets.filter(one => one.key === 'context').map(one => (one.value as { value: unknown }).value)
  expect(contextWrites()).toEqual([])
  await $.session.measure({ context: { tokens: 333_000, window: 1_000_000, percent: 33 }, rateLimits: [], changed: ['context'] })
  expect(contextWrites()).toEqual([{ tokens: 333_000, window: 1_000_000, percent: 33 }])
  // The same fill again: no write, so no redraw.
  await $.session.measure({ context: { tokens: 333_000, window: 1_000_000, percent: 33 }, rateLimits: [], changed: ['context'] })
  expect(contextWrites()).toHaveLength(1)
  const filled = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  const line = await contextLine(filled)
  expect(line?.props.alt).toBe('Context 33% used, 333K of 1M tokens')
  const drawn = (await filled.drawn()) as unknown as { children: Found[] }
  // The last child of the column holds it; a flexible spacer stands before it. Its words are host Text.
  const kids = drawn.children
  expect(kids[kids.length - 2]?.props.flexGrow).toBe(1)
  expect(JSON.stringify(kids[kids.length - 1])).toContain('Context 33% used')
  expect((await filled.find({ type: 'Text', text: 'Context' }))?.props.dimColor).toBe(true)
  expect((await filled.find({ type: 'Text', text: '33%' }))?.props.tabular).toBe(true)
  expect((await filled.find({ type: 'Text', text: '333K of 1M tokens' }))?.props.dimColor).toBe(true)
  // Never red: red is a high-risk memory and nothing else.
  expect(String(line?.props.source)).not.toContain('var(--kr)')
  await filled.unmount()
  const termFilled = await $.ui.mount({ plugin: 'kite', surface: 'terminal', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  expect((await termFilled.find({ type: 'Text', text: 'Context' }))?.props.dimColor).toBe(true)
  expect((await termFilled.find({ type: 'Text', text: '33%' }))?.text).toBe('33%')
  expect((await termFilled.find({ type: 'Text', text: '333K of 1M tokens' }))?.props.dimColor).toBe(true)
  await termFilled.unmount()
  // No percent from the engine: worked out. No tokens (just compacted): null, and the line goes.
  await $.session.measure({ context: { tokens: 8_500, window: 200_000 }, rateLimits: [], changed: ['context'] })
  expect(contextWrites().at(-1)).toEqual({ tokens: 8_500, window: 200_000, percent: 4 })
  await $.session.measure({ context: { window: 200_000 }, rateLimits: [], changed: ['context'] })
  expect(contextWrites().at(-1)).toBeNull()
  const emptied = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  expect(await contextLine(emptied)).toBeUndefined()
  await emptied.unmount()
  // Every context value is three numbers or null: no other field, no text.
  for (const value of contextWrites()) {
    if (value === null) continue
    expect(Object.keys(value as object).sort()).toEqual(['percent', 'tokens', 'window'])
    for (const v of Object.values(value as object)) expect(typeof v).toBe('number')
  }

  // Terminal: the same list in text, no Svg; the same Buttons.
  const term = await $.ui.mount({ plugin: 'kite', surface: 'terminal', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  expect(await term.find({ type: 'Svg' })).toBeUndefined()
  expect((await term.find({ type: 'Text', text: new RegExp(M.title) }))?.text).toContain(M.title)
  expect((await term.find({ type: 'Text', text: /^Calendar$/ }))?.props.weight).toBe('bold')
  expect((await term.find({ type: 'Text', text: 'Health' }))?.props.color).toBe(RED)
  expect((await term.findAll({ type: 'Button' })).map(b => b.key)).toEqual(['kite:codex', ...opens])
  await term.press({ key: `open:${calId}:0` })
  expect((await term.find({ type: 'Text', text: new RegExp(M.place) }))?.text).toBe(M.place)
  await term.press({ key: 'kite:close' })
  // Docked, the column reaches two rows short of the body; seated inline the frame fits the tree, so no least height.
  expect(((await term.drawn()) as unknown as Found).props.minHeight).toBe(PANE_PROPS.scroll.bodyRows - 2)
  await term.unmount()
  const inline = await $.ui.mount({ plugin: 'kite', surface: 'terminal', component: 'Pane', requestId: 'kite', props: { ...PANE_PROPS, placement: 'inline' } })
  expect((await inline.find({ type: 'Text', text: /^Calendar$/ }))?.props.weight).toBe('bold')
  expect(((await inline.drawn()) as unknown as Found).props.minHeight).toBeUndefined()
  await inline.unmount()

  // The widget: a glance, no Buttons.
  const widget = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: { ...PANE_PROPS, placement: 'widget' } })
  expect((await widget.findAll({ type: 'Button' })).length).toBe(0)
  expect((await widget.find({ type: 'Text' }))?.text).toBe('Health')
  await widget.unmount()

  // The chip under each tool row: marks, the red word; nothing under a call that took nothing personal.
  const chip = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'ToolUse', requestId: calId, props: { tool_use_id: calId, tool: CAL, input: {}, isRunning: false, isErrored: false, isInterrupted: false } })
  expect((await chip.find({ type: 'Svg' }))?.props.alt).toBe('3 memories')
  expect((await chip.find({ type: 'Text' }))?.text).toBe('Health')
  await chip.unmount()
  const readId = w.ids[2]!
  const ring = await $.ui.mount({ plugin: 'kite', surface: 'terminal', component: 'ToolUse', requestId: readId, props: { tool_use_id: readId, tool: 'Read', input: {}, isRunning: false, isErrored: false, isInterrupted: false } })
  expect(await ring.find({ type: 'Text', text: /○/ })).toBeUndefined()
  await ring.unmount()

  // Titles, people, places: in the drawn tree and module memory only, never in $.state or a file.
  expectNothingTitled(w)
  const selected = w.sets.filter(one => one.key === 'selected').map(one => JSON.stringify(one.value))
  expect(selected.length).toBeGreaterThan(0)
  for (const one of selected) for (const m of MARKERS) expect(one.includes(m)).toBe(false)
  __taskTest.reset()
  __paneTest.reset()
})

for (const [kind, provider] of [['bedrock', 'Amazon Bedrock'], ['vertex', 'Google Vertex AI'], ['foundry', 'Microsoft Foundry'], ['future-auth', 'Anthropic']] as const) {
  test(`the pane caches the provider for identity kind ${kind} at start`, async ($, on) => {
    __taskTest.reset()
    __paneTest.reset()
    const w = world(on, {}, { window: 200_000 }, { identityKind: kind })
    await $.session.start({ cwd: REPO, surface: 'desktop', isInteractive: true })
    await $.tool.call({ tool: CAL })
    await w.clock.advance(100)
    await w.capture.call(w.ids.at(-1)!)
    for (const surface of ['desktop', 'terminal'] as const) {
      const pane = await $.ui.mount({ plugin: 'kite', surface, component: 'Pane', requestId: 'kite', props: PANE_PROPS })
      expect(await pane.find({ type: 'Text', text: new RegExp(provider) })).toBeDefined()
      await pane.unmount()
    }
    expect(w.identityReads()).toBe(1)
    expectNothingTitled(w)
  })
}

test('the context fill is seeded at start from the session\'s usage, so a pane opened mid-session shows it at once', async ($, on) => {
  __taskTest.reset()
  __paneTest.reset()
  const w = world(on, {}, { tokens: 84_200, window: 200_000, percent: 42 })
  await $.session.start({ cwd: REPO, surface: 'desktop', isInteractive: true })
  await w.clock.advance(10)
  await w.clock.settle()
  expect(w.sets.filter(one => one.key === 'context').map(one => one.value)).toEqual([{ shape: 'context-1', value: { tokens: 84_200, window: 200_000, percent: 42 } }])
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  expect((await contextLine(pane))?.props.alt).toBe('Context 42% used, 84K of 200K tokens')
  // On the start frame too: the context line under the reachable stores.
  expect((await pane.find({ type: 'Text', text: NOTHING_YET }))?.text).toBe(NOTHING_YET)
  await pane.unmount()
  __taskTest.reset()
  __paneTest.reset()
})

test('the context fill: three numbers once tokens and the window are known, the percent worked out when absent', () => {
  expect(contextFillOf({ tokens: 333_000, window: 1_000_000, percent: 33 })).toEqual({ tokens: 333_000, window: 1_000_000, percent: 33 })
  expect(contextFillOf({ tokens: 8_500, window: 200_000 })).toEqual({ tokens: 8_500, window: 200_000, percent: 4 })
  expect(contextFillOf({ window: 200_000 })).toBeNull()
  expect(contextFillOf({ tokens: 10, window: 0 })).toBeNull()
  expect(contextFillOf({ tokens: Number.NaN, window: 100 })).toBeNull()
  expect(contextFillOf(undefined)).toBeNull()
  // Only the three numbers, whatever else the engine's figure carries.
  const extra = { tokens: 1, window: 10, percent: 10, breakdown: { secret: 'x' } } as unknown as Parameters<typeof contextFillOf>[0]
  expect(Object.keys(contextFillOf(extra) ?? {}).sort()).toEqual(['percent', 'tokens', 'window'])
})

// ------------------------------------------------------------ the drawings

let n = 0
function item(source: MemoryItem['source'], kind: MemoryItem['kind'], level: MemoryItem['level'], depth: MemoryItem['depth'], extra: Partial<MemoryItem> = {}): MemoryItem {
  n++
  return { id: `t${n}:0`, toolUseId: `t${n}`, source, kind, level, depth, title: `item ${n}`, ref: `r${n}`, ...(level === 'high' ? { reason: 'health' as const } : {}), ...extra }
}

/** The plain host elements, as a surface gets them: each call its type and props. */
const RAW: Table = {
  Box: props => ({ type: 'Box', props }) as never,
  Text: props => ({ type: 'Text', props }) as never,
  Button: props => ({ type: 'Button', props }) as never,
  Svg: props => ({ type: 'Svg', props }) as never,
}
type Node = { type: string; props: Record<string, unknown> }

function nodesOf(children: unknown, out: Node[] = []): Node[] {
  if (Array.isArray(children)) for (const child of children) nodesOf(child, out)
  else if (children !== null && typeof children === 'object' && 'type' in children) {
    const node = children as Node
    out.push(node)
    nodesOf(node.props.children, out)
  }
  return out
}

/** A task over five sources, a high item in most groups, for the trees. */
function treeView() {
  const items = [
    item('calendar', 'event', 'high', 'full', { when: Date.parse('2026-11-26T19:30:00Z') }),
    item('calendar', 'event', 'ordinary', 'full', { when: Date.parse('2026-11-26T15:00:00Z') }),
    ...Array.from({ length: 2 }, () => item('mail', 'mail', 'high', 'subject', { reason: 'salary' })),
    ...Array.from({ length: 2 }, () => item('mail', 'mail', 'private', 'full', { reason: 'legal' })),
    ...Array.from({ length: 5 }, () => item('mail', 'mail', 'ordinary', 'subject')),
    item('meetings', 'recording', 'high', 'excerpt', { minutes: 60 }),
    item('keys', 'key', 'high', 'full', { reason: 'key' }),
    item('files', 'doc', 'ordinary', 'name'),
  ]
  return taskView({ sessionId: 's', title: 'Prep me for tomorrow’s renewal call with Northwind', items, connected: [{ source: 'chat', connectors: ['slack'] }] })
}

const OPEN = { open: () => () => undefined }
const DETAIL_ON = { ...OPEN, prev: () => undefined, next: () => undefined, close: () => undefined, toggleDetails: () => undefined }
const NOW_T = Date.parse('2026-11-25T20:00:00Z')
const FILL = { tokens: 333_000, window: 1_000_000, percent: 33 }

test('list: one group per source in source order, its name and item count; Memory files and Keys stand apart', () => {
  const items = [
    item('files', 'doc', 'ordinary', 'name'),
    item('calendar', 'event', 'ordinary', 'full', { when: Date.parse('2026-11-26T15:00:00Z') }),
    item('calendar', 'event', 'high', 'full', { when: Date.parse('2026-11-26T19:30:00Z') }),
    item('calendar', 'event', 'private', 'full', { when: Date.parse('2026-11-26T22:30:00Z'), reason: 'family' }),
    item('keys', 'key', 'high', 'full', { reason: 'key' }),
    item('memory', 'note', 'private', 'full', { reason: 'about_you' }),
    ...Array.from({ length: 20 }, () => item('mail', 'mail', 'ordinary', 'subject')),
    item('mail', 'mail', 'high', 'subject', { reason: 'salary' }),
  ]
  const view = taskView({ sessionId: 's', title: 'A task', items, connected: [{ source: 'contacts', connectors: ['contacts'] }] })
  const model = paneModel(view)
  expect(model.state).toBe('list')
  // Fixed order, every source its own group: no two merged into one.
  expect(model.groups.map(g => g.source)).toEqual(['calendar', 'mail', 'memory', 'keys', 'files'])
  expect(model.groups.map(g => g.name)).toEqual(['Calendar', 'Mail', 'Memory files', 'Keys', 'Files'])
  // The count is every item the group stands for, a stack's members included.
  expect(model.groups.map(g => g.count)).toEqual([3, 21, 1, 1, 1])
  // Inside a group: high first, then private, then ordinary; a stack after its singles.
  expect(model.groups[0]!.lines.map(l => l.level)).toEqual(['high', 'private', 'ordinary'])
  // Past the cap the free slots name the next items; the rest fold into one line.
  expect(model.groups[1]!.lines.map(l => [l.level, l.isStack, l.count])).toEqual([
    ['high', false, 1],
    ...Array.from({ length: 6 }, () => ['ordinary', false, 1]),
    ['ordinary', true, 14],
  ])
  expect(model.groups[1]!.lines[0]!.name).toBe(items[items.length - 1]!.title)
  expect(model.groups[1]!.lines.at(-1)!.name).toBe('14 more threads')
  // Names in the host's own words, every source.
  expect(SOURCE_ORDER.map(source => SOURCE_NAMES[source])).toEqual(['Calendar', 'Mail', 'Meetings', 'Chat', 'Documents', 'Memory files', 'Shared memory', 'Keys', 'Files', 'Photos', 'Screen', 'Contacts', 'Browser data', 'Other'])
  // ↑ ↓ walk every group top to bottom, a stack's members in place.
  const order = walkOrder(model)
  expect(order).toHaveLength(items.length + 1)
  expect(order.slice(0, 3)).toEqual(model.groups[0]!.lines.map(l => l.id))
  expect(order.indexOf(model.groups[1]!.lines.at(-1)!.members[13]!)).toBe(3 + 1 + 6 + 1 + 13)
  expect(order.at(-1)).toBe(items[0]!.id)
})

test('destination tags take precedence over high reasons, including on a folded row', () => {
  const places = [{ name: 'Web', at: 1 }, { name: 'Slack', at: 3 }]
  const rows = [
    item('keys', 'key', 'high', 'full', { reason: 'key', destinations: places }),
    item('calendar', 'event', 'high', 'full', { reason: 'health' }),
    item('memory', 'note', 'private', 'full'),
    item('files', 'doc', 'ordinary', 'name'),
    ...Array.from({ length: 12 }, (_, i) => item('meetings', 'recording', 'private', 'subject', {
      at: i, ...(i === 9 ? { destinations: places.slice(0, 1) } : i === 11 ? { destinations: places.slice(1) } : {}),
    })),
  ]
  const model = paneModel(taskView({ sessionId: 's', items: rows }))
  const lines = model.groups.flatMap(group => group.lines)
  expect(lines.find(line => line.id === rows[0]!.id)?.tag).toMatchObject({ word: 'Slack', more: 1 })
  expect(lines.find(line => line.id === rows[1]!.id)?.tag?.word).toBe('Health')
  for (const row of rows.slice(2, 4)) expect(lines.find(line => line.id === row.id)?.tag).toBeUndefined()
  const stack = lines.find(line => line.isStack)!
  expect(stack.name).toMatch(/^\d+ more meetings$/)
  expect(stack.tag).toMatchObject({ word: 'Slack', more: 1 })
  for (const tree of [paneTree(RAW, { model, title: 'Task', width: 400, mode: 'light', context: null, isExpanded: true }, OPEN), terminalTree(RAW, model, 'Task', OPEN)]) {
    const row = linesOf(nodesOf(tree)).find(node => node.props.key === `line:${stack.id}`)
    const texts = nodesOf(row).filter(node => node.type === 'Text')
    expect(texts.find(t => t.props.children === 'Slack')?.props).toMatchObject({ color: RED })
    expect(texts.find(t => String(t.props.children).trim() === '+1')?.props.dimColor).toBe(true)
  }
})

test('a note the shared memory held back is an ordinary row of Shared memory tagged Held in grey: never counted high-risk, never a line that matters', () => {
  const held = item('shared', 'note', 'ordinary', 'subject', { title: 'Health fact', titleFrom: 'none' })
  const whole = item('shared', 'note', 'high', 'full', { title: 'Dr Chen moved the knee follow-up to Friday.' })
  const model = paneModel(taskView({ sessionId: 's', items: [held, whole] }))
  const group = model.groups.find(g => g.source === 'shared')!
  expect(group.name).toBe('Shared memory')
  expect(group.lines.find(l => l.id === held.id)).toMatchObject({ level: 'ordinary', name: 'Health fact', tag: { word: 'Held', isHeld: true } })
  expect(group.lines.find(l => l.id === whole.id)?.tag).toEqual({ word: 'Health' })
  expect(model.stats?.high).toBe(1)
  expect(model.risk?.map(l => l.id)).toEqual([whole.id])
  for (const tree of [paneTree(RAW, { model, title: '', width: 480, mode: 'light', context: null, isExpanded: true }, OPEN), terminalTree(RAW, model, '', OPEN, { width: 480 })]) {
    const drawn = linesOf(nodesOf(tree))
    const tagOf = (one: MemoryItem, word: string) => nodesOf(drawn.find(row => row.props.key === `line:${one.id}`)).find(node => node.type === 'Text' && node.props.children === word)?.props
    expect(tagOf(held, 'Held')).toMatchObject({ dimColor: true })
    expect(tagOf(held, 'Held')?.color).toBeUndefined()
    expect(tagOf(whole, 'Health')).toMatchObject({ color: RED })
  }
})

test('both list surfaces share origins in the heading and reserve the right edge for exceptions or red words', () => {
  const meeting = item('meetings', 'recording', 'private', 'subject', { origin: { label: 'Memoket' } })
  const sent = item('meetings', 'recording', 'private', 'subject', {
    origin: { label: 'Memoket' }, destinations: [{ name: 'Slack', at: 1 }],
  })
  const file = item('files', 'doc', 'ordinary', 'full', { origin: { label: 'yours', folder: 'Documents/garden' } })
  const sentFile = item('files', 'doc', 'ordinary', 'full', {
    origin: { label: 'yours', folder: 'Downloads' }, destinations: [{ name: 'Slack', at: 2 }],
  })
  const instructions = item('files', 'doc', 'private', 'full', { title: 'CLAUDE.md', origin: { label: 'your instructions' } })
  const loaded = item('memory', 'note', 'private', 'full', { origin: { label: 'by Claude' }, connector: 'Context' })
  const note = item('memory', 'note', 'private', 'full', { origin: { label: 'by Claude' } })
  const key = item('keys', 'key', 'high', 'full', { reason: 'key', origin: { label: 'env file' } })
  const alsoKey = item('keys', 'key', 'high', 'full', { reason: 'key', origin: { label: 'config' } })
  const model = paneModel(taskView({ sessionId: 's', items: [meeting, sent, file, sentFile, instructions, loaded, note, key, alsoKey] }))
  expect(model.groups.map(g => [g.name, g.origin])).toEqual([
    ['Meetings', 'Memoket'], ['Memory files', 'by Claude'], ['Keys', undefined], ['Files', 'yours'],
  ])
  for (const tree of [paneTree(RAW, { model, title: '', width: 480, mode: 'light', context: null, isExpanded: true }, OPEN), terminalTree(RAW, model, '', OPEN, { width: 480 })]) {
    const nodes = nodesOf(tree)
    const drawn = linesOf(nodes)
    const footnotes = (one: MemoryItem) => nodesOf(drawn.find(row => row.props.key === `line:${one.id}`))
      .filter(node => node.type === 'Text' && node.props.size === 'footnote')
    for (const shared of ['Memoket', 'by Claude', 'yours']) {
      const labels = nodes.filter(node => node.type === 'Text' && node.props.children === shared)
      expect(labels).toHaveLength(1)
      expect(labels[0]?.props).toMatchObject({ size: 'footnote', dimColor: true })
    }
    for (const one of [meeting, note]) expect(footnotes(one)).toHaveLength(0)
    for (const [one, label] of [[file, 'Documents/garden'], [instructions, 'your instructions'], [loaded, 'loaded at start']] as const) {
      const labels = footnotes(one)
      expect(labels).toHaveLength(1)
      expect(labels[0]?.props).toMatchObject({ children: label, dimColor: true })
    }
    for (const [one, word] of [[sent, 'Slack'], [sentFile, 'Slack'], [key, 'Key'], [alsoKey, 'Key']] as const) {
      expect(footnotes(one).map(n => [n.props.children, n.props.color])).toEqual([[word, RED]])
    }
  }
})

test('a folded line shows only the origin shared by its actual members', () => {
  const mail = (label: string, at: number) => item('mail', 'mail', 'ordinary', 'subject', { origin: { label }, at })
  const first = Array.from({ length: 7 }, (_, i) => mail('Gmail', i))
  for (const [last, common] of [['Outlook', 'Outlook'], ['Gmail', undefined]] as const) {
    const model = paneModel(taskView({ sessionId: 's', items: [...first, mail('Outlook', 7), mail(last, 8)] }))
    const group = model.groups[0]!
    expect(group.origin).toBeUndefined()
    const stack = group.lines.find(line => line.isStack)!
    expect(stack.count).toBe(2)
    expect(stack.origin).toBe(common)
  }
  const member = mail('Outlook', 8)
  const preFolded = { ...mail('Gmail', 7), isStack: true, count: 2, members: [mail('Gmail', 7), member] }
  const mixed = paneModel(taskView({ sessionId: 's', items: [first[0]!, preFolded] })).groups[0]!
  expect(mixed.origin).toBeUndefined()
  expect(mixed.lines.find(line => line.isStack)?.origin).toBeUndefined()
})

test('a long personal folder keeps its ending in one right-aligned footnote on narrow lists', () => {
  const folder = 'Documents/quarterly-planning-and-renewals'
  const file = item('files', 'doc', 'ordinary', 'full', { origin: { label: 'yours', folder } })
  const model = paneModel(taskView({ sessionId: 's', items: [file] }))
  for (const tree of [paneTree(RAW, { model, title: '', width: 256, mode: 'light', context: null, isExpanded: true }, OPEN), terminalTree(RAW, model, '', OPEN, { width: 256 })]) {
    const row = linesOf(nodesOf(tree))[0]!
    const foot = (row.props.children as Node[]).at(-1)!
    const text = nodesOf(foot).find(node => node.type === 'Text')!
    expect(foot.props.flexShrink).toBe(0)
    expect(text.props).toMatchObject({ size: 'footnote', dimColor: true })
    expect(String(text.props.children)).toMatch(/^….*renewals$/)
  }
})

test('list: the start shows the reachable stores; loading says it is reading the session; neither has a Button', () => {
  const start = taskView({ sessionId: 's', title: 'T', items: [], connected: [{ source: 'contacts', connectors: ['contacts'] }, { source: 'calendar', connectors: ['cal'] }] })
  const model = paneModel(start)
  expect(model.state).toBe('start')
  expect(model.reach).toEqual(['calendar', 'memory', 'keys', 'files', 'contacts'])
  const nodes = nodesOf(paneTree(RAW, { model, title: 'T', width: 400, mode: 'light', context: null }, OPEN))
  expect(nodes.filter(node => node.type === 'Button')).toHaveLength(0)
  // The header's two Texts first (the wordmark and the title), then the start's own words, all dim.
  const texts = nodes.filter(node => node.type === 'Text').slice(2)
  expect(texts.map(t => t.props.children)).toEqual([NOTHING_YET, 'Calendar', 'Memory files', 'Keys', 'Files', 'Contacts'])
  for (const t of texts) expect(t.props.dimColor).toBe(true)
  // Each store's chip is the faint dashed slot.
  const chips = nodes.filter(node => node.type === 'Svg').slice(1)
  expect(chips).toHaveLength(5)
  for (const chip of chips) expect(String(chip.props.source)).toContain(palette.light.slot)

  const loading = paneModel({ ...start, status: 'loading' })
  expect(loading.state).toBe('loading')
  expect(loading.delivery).toBeUndefined()
  expect(model.delivery).toBeUndefined()
  const loadNodes = nodesOf(paneTree(RAW, { model: loading, title: 'T', width: 400, mode: 'light', context: FILL }, OPEN))
  // Loading has just one status line after the header, even with context usage available.
  expect(loadNodes.filter(node => node.type === 'Text').map(t => t.props.children)).toEqual(['Memory Console', 'T', 'Reading this session'])
  expect(loadNodes.filter(node => node.type === 'Svg').map(svg => String(svg.props.alt))).toEqual([GLYPH_ALT])
  const term = nodesOf(terminalTree(RAW, loading, 'T', OPEN, { context: FILL }))
  for (const tree of [loadNodes, term]) expect(tree.find(node => node.props.children === 'Reading this session')?.props.dimColor).toBe(true)
  expect(term.some(node => node.props.children === NOTHING_YET)).toBe(false)
  expect(term.some(node => node.props.children === 'Sent to')).toBe(false)
  const termStart = nodesOf(terminalTree(RAW, model, 'T', OPEN))
  expect(termStart.filter(node => node.type === 'Text' && node.props.children === NOTHING_YET)).toHaveLength(1)
  expect(termStart.filter(node => node.type === 'Button')).toHaveLength(0)
})

test('the destination line counts distinct items per place and shows every place', () => {
  const place = (name: string, at: number) => ({ name, at })
  const one = item('calendar', 'event', 'ordinary', 'full')
  const two = item('mail', 'mail', 'ordinary', 'subject')
  const destinations = [place('Slack', 10), place('Web', 4), place('GitHub', 5), place('Gmail', 6)]
  for (const [items, expected] of [
    [[one], ['Sent to', 'Anthropic', '1 item', ', nowhere else']],
    [[{ ...one, destinations: destinations.slice(0, 1) }, two], ['Sent to', 'Anthropic', '2 items', 'Slack', '1 item']],
    [[{ ...one, destinations }, { ...one, id: 'repeat:0', toolUseId: 'repeat', destinations: [place('Slack', 20)] }, { ...two, destinations: [place('Gmail', 15)] }],
      ['Sent to', 'Anthropic', '2 items', 'Slack', '1 item', 'Gmail', '2 items', 'GitHub', '1 item', 'Web', '1 item']],
  ] as [MemoryItem[], string[]][]) {
    const model = paneModel(taskView({ sessionId: 's', items }))
    // The desktop says the same on the route map: the provider and every place, each with its count; no `Sent to` line.
    const desk = nodesOf(paneTree(RAW, { model, title: 'Task', width: 400, mode: 'light', context: null }, OPEN))
    expect(desk.some(node => node.props.children === 'Sent to')).toBe(false)
    const placed = (model.route?.rows ?? []).flatMap(row => (row.place ? [`${row.place.name} ${row.place.count}`] : []))
    expect(placed.sort()).toEqual([`${model.delivery!.provider} ${model.delivery!.count}`, ...model.delivery!.places.map(place => `${place.name} ${place.count}`)].sort())
    for (const tree of [terminalTree(RAW, model, 'Task', OPEN)]) {
      const nodes = nodesOf(tree)
      const line = nodes.find(node => node.type === 'Text' && nodesOf(node).some(t => t.props.children === 'Sent to'))!
      const textOf = (part: unknown): string => {
        if (typeof part === 'string') return part
        if (Array.isArray(part)) return part.map(textOf).join('')
        return part && typeof part === 'object' && 'props' in part ? textOf((part as Node).props.children) : ''
      }
      expect(line.props.size).toBe('footnote')
      expect(textOf(line).replace(/\s+/g, ' ').trim()).toBe(expected.join(' ').replace(/\s+,/g, ','))
      expect(nodes.indexOf(line)).toBeGreaterThan(nodes.findIndex(node => node.props.children === 'Task'))
      expect(nodes.indexOf(line)).toBeLessThan(nodes.findIndex(node => node.props.children === 'Calendar'))
      expect(nodes.some(node => node.props.children === 'Sent out')).toBe(false)
      const spans = nodesOf(line).filter(t => typeof t.props.children === 'string')
      for (const span of spans) {
        const word = String(span.props.children).trim()
        if (['Slack', 'Gmail', 'GitHub', 'Web'].includes(word)) expect(span.props).toMatchObject({ color: RED, weight: 'semibold' })
        else if (word !== 'Anthropic') expect(span.props.dimColor).toBe(true)
      }
      expect(nodes.filter(t => t.type === 'Svg').some(t => String(t.props.source).includes('Anthropic'))).toBe(false)
    }
  }
})

test('the detail shows the provider and each further destination with its local time or day', () => {
  const at = (day: number, h: number, m = 0) => new Date(2026, 10, day, h, m).getTime()
  const one = item('calendar', 'event', 'ordinary', 'full', { destinations: [{ name: 'Web', at: at(23, 8) }, { name: 'Slack', at: at(25, 14, 32) }] })
  const row = taskView({ sessionId: 's', items: [one] }).sources[0]!.items[0]!
  const detail = { provider: 'Amazon Bedrock' as const, now: at(25, 16), item: row, fields: [], why: 'Opened a file', siblings: [], matched: [], isReading: false, hasPrev: false, hasNext: false }
  const on = DETAIL_ON
  for (const elements of [RAW, { ...RAW, Svg: undefined }]) {
    const texts = nodesOf(detailTree(elements, detail, 400, 'light', on)).filter(t => t.type === 'Text').map(t => t.props.children).join(' ')
    expect(texts).toMatch(/went to.*Amazon Bedrock.*Slack 14:32.*Web Mon Nov 23, 08:00/s)
  }
})

test('the context line: token words, the percent in ink, the tokens dim, `of` the window dropped when narrow; never red', () => {
  expect([0, 999, 1000, 8_500, 9_999, 10_000, 333_000, 999_499, 999_500, 1_000_000, 1_200_000, 1_250_000, 2_000_000].map(tokenWords)).toEqual([
    '0', '999', '1K', '8.5K', '10K', '10K', '333K', '999K', '1M', '1M', '1.2M', '1.3M', '2M',
  ])
  expect(contextWords(FILL)).toEqual({ percent: '33%', tokens: '333K of 1M tokens', alt: 'Context 33% used, 333K of 1M tokens' })
  expect(contextWords(FILL, true).tokens).toBe('333K tokens')
  // The bar alone is drawn: 4096 x 3, out of proportion, so the surface stretches it across the room the words leave.
  for (const mode of ['light', 'dark', 'auto'] as const) {
    const bar = contextBarSvg(FILL, mode)
    expect(svgSizeOf(bar.svg)).toEqual({ width: STRETCH_W, height: 3 })
    expect(bar.svg).toContain('preserveAspectRatio="none"')
    expect(bar.alt).toBe('Context 33% used, 333K of 1M tokens')
    // No words in it: they are host Text, which a stretched drawing would distort.
    expect(bar.svg).not.toContain('<text')
    // Red means a high-risk memory and nothing else (under auto the palette block names it, nothing draws with it).
    if (mode === 'auto') expect(bar.svg).not.toContain('var(--kr)')
    else expect(bar.svg).not.toContain(RED)
  }
  // The used share in ink over the shelf, at the share of the width; empty draws the shelf alone.
  const light = contextBarSvg(FILL, 'light').svg
  expect(light).toContain(`width="${STRETCH_W}" height="3" fill="${palette.light.shelf}"`)
  expect(light).toContain(`width="${Math.round(STRETCH_W * 0.33)}" height="3" fill="${palette.light.ink}"`)
  expect(contextBarSvg({ ...FILL, percent: 0 }, 'light').svg).not.toContain(`fill="${palette.light.ink}"`)
  expect(contextBarSvg({ ...FILL, percent: 140 }, 'light').svg).toContain(`width="${STRETCH_W}" height="3" fill="${palette.light.ink}"`)
  // The line on the pane: a rule, then `Context` dim, the bar stretching, the percent in ink, the tokens dim.
  for (const width of [MIN_W, 280, 330, 400, 480, 560]) {
    const g = geometryOf(width)
    const tree = paneTree(RAW, { model: paneModel(taskView({ sessionId: 's', items: [] })), title: '', width, mode: 'light', context: FILL }, OPEN) as unknown as Node
    const line = (tree.props.children as Node[]).at(-1)!
    const [rule, row] = line.props.children as Node[]
    expect(nodesOf(rule).find(node => node.type === 'Svg')?.props).toMatchObject({ alt: RULE_ALT, width: STRETCH_W, height: 1 })
    const [word, barBox, percent, tokens] = row!.props.children as Node[]
    expect(row!.props.alignItems).toBe('center')
    expect(nodesOf(word)[1]?.props).toMatchObject({ dimColor: true, children: 'Context' })
    expect(barBox?.props).toMatchObject({ flexGrow: 1, flexShrink: 1, minWidth: 0 })
    expect(nodesOf(barBox).find(node => node.type === 'Svg')?.props).toMatchObject({ width: STRETCH_W, height: 3 })
    expect(nodesOf(percent)[1]?.props).toMatchObject({ tabular: true, children: '33%' })
    expect(nodesOf(percent)[1]?.props.dimColor).toBeUndefined()
    expect(percent?.props.flexShrink).toBe(0)
    expect(tokens?.props.flexShrink).toBe(0)
    // Below 300 px of content: the percent and the tokens, not the window.
    expect(nodesOf(tokens)[1]?.props).toMatchObject({ dimColor: true, children: g.CW < 300 ? '333K tokens' : '333K of 1M tokens' })
  }
  expect(contextBar(33)).toEqual({ used: '━━━', rest: '───────' })
  expect(contextBar(140)).toEqual({ used: '━━━━━━━━━━', rest: '' })
})

/** The lines of a drawn pane: the keyed line Boxes. */
function linesOf(nodes: Node[]): Node[] {
  return nodes.filter(node => node.type === 'Box' && String(node.props.key ?? '').startsWith('line:'))
}

test('the pane as a list: one inset for the column, lines that stretch, the chip 26 px and the name 32 px after it, the name a Button cut at the end, the tag at the right; the context line last', () => {
  const view = treeView()
  const model = paneModel(view)
  for (const width of [MIN_W, 280, 330, 400, 480, 560]) {
    const g = geometryOf(width)
    const tree = paneTree({ ...RAW, Svg: sizedSvg(RAW.Svg!, g.CW) }, { model, title: view.title, width, mode: 'auto', context: FILL, bodyRows: 42, isExpanded: true }, OPEN) as unknown as Node
    // The column reaches one row short of the body (both counted in the host's own line), and pads its content by the host's own step.
    expect(tree.props.minHeight).toBe(41)
    expect(tree.props.paddingX).toBe(g.isNarrow ? 'lg' : 'xl')
    expect({ lg: 16, xl: 24 }[String(tree.props.paddingX) as 'lg' | 'xl']).toBe(g.M)
    const nodes = nodesOf(tree)
    // Nothing inside sets a width in cells or a margin to the left: one inset for every line, rule and heading.
    // The route map's source side is a share of the content, never cells; `Show all` reaches back over its Button's own pad.
    for (const node of nodes.filter(one => one.type === 'Box')) {
      expect(node.props.marginLeft === undefined || node.props.marginLeft === 'xs' || (node.props.key === 'all' && node.props.marginLeft === -0.7)).toBe(true)
      if (node.props.width !== undefined) expect([1, routeLeft(g.CW)]).toContain(node.props.width)
    }
    // Down, step names only: a number is half a line in a pane.
    for (const node of nodes.filter(one => one.type === 'Box')) for (const key of ['marginTop', 'marginBottom', 'paddingTop', 'paddingBottom', 'gap']) expect(typeof node.props[key]).not.toBe('number')
    // Every drawing at its own size: the header no wider than the content, the rules and the bar stretched.
    for (const svg of nodes.filter(node => node.type === 'Svg')) {
      const own = svgSizeOf(String(svg.props.source))
      expect(svg.props.width).toBe(own.width)
      if (own.width === STRETCH_W) expect(String(svg.props.source)).toContain('preserveAspectRatio="none"')
      else expect(own.width).toBeLessThanOrEqual(g.CW)
    }
    // The header's glyph drawn from x 0: the column's padding is the inset, the wordmark on the chips' edge.
    expect(String(nodes.find(node => node.type === 'Svg')?.props.source)).toContain('d="M0,0 H6 V6 H12 V12 H0 Z"')
    const lines = linesOf(nodes)
    expect(lines.map(line => String(line.props.key).slice(5))).toEqual(model.groups.flatMap(group => group.lines.map(line => line.id)))
    for (const line of lines) {
      const [chip, nameBox] = line.props.children as Node[]
      expect(line.props.alignItems).toBe('center')
      expect(line.props.width).toBeUndefined()
      // The chip: its own 26 x 24 drawing in a box that never shrinks, no width in cells; the Button's 6 px pad puts every name at 32.
      expect(chip?.props).toEqual({ flexShrink: 0, children: expect.anything() })
      const chipSvg = nodesOf(chip).find(node => node.type === 'Svg')!
      expect(svgSizeOf(String(chipSvg.props.source))).toEqual({ width: LINE_CHIP_DRAWN_W, height: LINE_H })
      expect(LINE_CHIP_DRAWN_W + 6).toBe(LINE_CHIP_W)
      // The name grows and shrinks, and may shrink below its words: a long one is cut by the label's ellipsis, never pushing the tag out.
      expect(nameBox?.props).toMatchObject({ flexGrow: 1, flexShrink: 1, minWidth: 0 })
      const button = nodesOf(nameBox).find(node => node.type === 'Button')!
      expect(button.props.key).toBe(`open:${String(line.props.key).slice(5)}`)
      expect(button.props.plain).toBe(true)
      expect(button.props.hover).toEqual({ underline: true })
      // The label carries the name: the desktop never draws a Button's children.
      expect(typeof button.props.label).toBe('string')
      expect(button.props.children).toBeUndefined()
    }
  }
  // Tones by level, on the Button itself: ordinary dim; private and high in the default ink (a label takes no colour), high's red on its chip and tag.
  const nodes = nodesOf(paneTree({ ...RAW, Svg: sizedSvg(RAW.Svg!, 352) }, { model, title: view.title, width: 400, mode: 'light', context: FILL, isExpanded: true }, OPEN))
  const lines = linesOf(nodes)
  const lineFor = (pick: (l: (typeof model.groups)[number]['lines'][number]) => boolean): Node => {
    const id = model.groups.flatMap(group => group.lines).find(pick)!.id
    return lines.find(line => line.props.key === `line:${id}`)!
  }
  const buttonOf = (line: Node): Node => nodesOf(line).find(node => node.type === 'Button')!
  const tagOfLine = (line: Node): Node | undefined => nodesOf(line).find(node => node.type === 'Text')
  const high = lineFor(l => l.level === 'high' && !l.isStack)
  expect(buttonOf(high).props.dimColor).toBeUndefined()
  expect(buttonOf(high).props.color).toBeUndefined()
  expect(String(nodesOf(high).find(node => node.type === 'Svg')?.props.source)).toContain(`fill="${RED}"`)
  expect(tagOfLine(high)?.props).toMatchObject({ color: RED, weight: 'semibold', size: 'footnote' })
  const priv = lineFor(l => l.level === 'private')
  expect(buttonOf(priv).props.dimColor).toBeUndefined()
  expect(tagOfLine(priv)).toBeUndefined()
  const nameOnly = lineFor(l => l.depth === 'name')
  expect(buttonOf(nameOnly).props.dimColor).toBe(true)
  expect(tagOfLine(nameOnly)).toBeUndefined()
  // A hairline under the route map, and between groups. The context line brings its own.
  const rulesOf = (list: Node[]): Node[] => list.filter(node => node.type === 'Svg' && node.props.alt === RULE_ALT)
  expect(rulesOf(nodes)).toHaveLength(1 + model.groups.length - 1 + 1)
  expect(rulesOf(nodesOf(paneTree(RAW, { model, title: view.title, width: 400, mode: 'light', context: null, isExpanded: true }, OPEN)))).toHaveLength(1 + model.groups.length - 1)
  // Every rule is the stretched hairline, 8 px under its group's last line; the next group 16 px under it; the first 16 px under `Show all`; the map's 16 px under it.
  for (const rule of rulesOf(nodes)) expect(rule.props).toMatchObject({ width: STRETCH_W, height: 1, source: hairlineSvg('light') })
  const groups = nodes.filter(node => node.type === 'Box' && String(node.props.key ?? '').startsWith('group:'))
  expect(groups.map(group => group.props.marginTop)).toEqual(groups.map(() => 'md'))
  expect(nodes.filter(node => node.type === 'Box' && (node.props.children as Node | undefined)?.props?.alt === RULE_ALT).map(box => box.props.marginTop)).toEqual(['md', ...model.groups.slice(1).map(() => 'xs'), undefined])
  // A long item name gives a two-word destination enough room.
  const longName = paneModel(taskView({ sessionId: 's', items: [item('files', 'doc', 'ordinary', 'name', { title: 'quarterly_board_minutes_final_signed_version_with_appendices.pdf', destinations: [{ name: 'Google Drive', at: NOW_T }] })] }))
  const longLine = linesOf(nodesOf(paneTree(RAW, { model: longName, title: '', width: MIN_W, mode: 'light', context: null, isExpanded: true }, OPEN)))[0]!
  const tagBox = (longLine.props.children as Node[]).find(child => child.type === 'Box' && nodesOf(child).some(node => node.type === 'Text' && String(node.props.children).startsWith('Goog')))
  expect(tagBox?.props.flexShrink).toBe(0)
  // The headings bold with their count dim and tabular.
  const headings = nodes.filter(node => node.type === 'Text' && node.props.weight === 'semibold' && typeof node.props.children === 'string' && model.groups.some(group => group.name === node.props.children))
  expect(headings.map(h => h.props.children)).toEqual(model.groups.map(group => group.name))
  for (const group of model.groups) expect(nodes.some(node => node.type === 'Text' && node.props.children === String(group.count) && node.props.tabular === true && node.props.dimColor === true)).toBe(true)
  // The context line last, after a flexible spacer; absent with no fill.
  const tree = paneTree({ ...RAW, Svg: sizedSvg(RAW.Svg!, 352) }, { model, title: view.title, width: 400, mode: 'light', context: FILL, isExpanded: true }, OPEN) as unknown as Node
  const kids = tree.props.children as Node[]
  expect(kids.at(-2)?.props.flexGrow).toBe(1)
  expect(String((nodesOf(kids.at(-1)).filter(node => node.type === 'Svg')).at(-1)?.props.alt)).toBe('Context 33% used, 333K of 1M tokens')
  const none = nodesOf(paneTree(RAW, { model, title: view.title, width: 400, mode: 'light', context: null }, OPEN))
  expect(none.some(node => node.type === 'Svg' && String(node.props.alt).startsWith('Context'))).toBe(false)
  // No body rows: no least height. One row: none either.
  expect((paneTree(RAW, { model, title: '', width: 400, mode: 'light', context: null }, OPEN) as unknown as Node).props.minHeight).toBeUndefined()
  expect((paneTree(RAW, { model, title: '', width: 400, mode: 'light', context: null, bodyRows: 1 }, OPEN) as unknown as Node).props.minHeight).toBe(0)
  // Below MIN_W the MIN_W drawings scale down whole.
  expect(geometryOf(200).W).toBe(MIN_W)
})

test('the desktop body: drawings made for the narrowest cell, so never wider than the body; a wide body holds the column to MAX_COLS cells', () => {
  // A cell is never narrower than 8 px (8.4 in the host's face, 8.8 in the system one): bodyColumns x 8 always fits.
  expect(CELL_PX).toBe(8)
  expect(deskBody(44)).toEqual({ width: 352, isCapped: false, maxWidth: 320 })
  expect(deskBody(65)).toEqual({ width: 520, isCapped: false, maxWidth: 472 })
  expect(deskBody(160)).toEqual({ width: MAX_COLS * CELL_PX, isCapped: true, maxWidth: MAX_COLS * CELL_PX - 48 })
  for (const columns of [10, 32, 44, 64, 65, 70, 71, 200]) {
    const body = deskBody(columns)
    // At the host's narrowest real cell (8.39 px), the content is never narrower than the drawings made for it.
    expect(body.maxWidth).toBeLessThanOrEqual(Math.max(1, Math.min(columns, MAX_COLS) * 8.39 - geometryOf(body.width).M * 2))
  }
  const view = treeView()
  const capped = paneTree(RAW, { model: paneModel(view), title: '', width: deskBody(160).width, isCapped: true, mode: 'light', context: null }, OPEN) as unknown as Node
  expect(capped.props.width).toBe(MAX_COLS)
  expect((paneTree(RAW, { model: paneModel(view), title: '', width: 352, mode: 'light', context: null }, OPEN) as unknown as Node).props.width).toBeUndefined()
})

test('same names in one group are told apart by where they are; a note by its project, a file by its folder', () => {
  const view = taskView({
    sessionId: 's',
    items: [
      item('files', 'doc', 'ordinary', 'name', { title: 'README.md', ref: '/Users/x/Documents/alpha/README.md' }),
      item('files', 'doc', 'ordinary', 'name', { title: 'README.md', ref: '/Users/x/Documents/beta/README.md' }),
      item('files', 'doc', 'ordinary', 'name', { title: 'index.html', ref: '/Users/x/Documents/a/site/index.html' }),
      item('files', 'doc', 'ordinary', 'name', { title: 'index.html', ref: '/Users/x/Documents/b/site/index.html' }),
      item('files', 'doc', 'ordinary', 'name', { title: 'lonely.pdf', ref: '/Users/x/Documents/c/lonely.pdf' }),
      item('memory', 'note', 'private', 'full', { title: 'MEMORY', ref: '/Users/x/.claude/projects/-Users-x-Documents-acme-site/memory/MEMORY.md' }),
      item('memory', 'note', 'private', 'full', { title: 'MEMORY', ref: '/Users/x/.claude/projects/-Users-x-code-tools/memory/MEMORY.md' }),
    ],
  })
  const model = paneModel(view)
  const where = model.groups.flatMap(group => group.lines).map(line => [line.name, line.where])
  expect(where).toContainEqual(['README.md', 'alpha'])
  expect(where).toContainEqual(['README.md', 'beta'])
  // One level up while two still read the same.
  expect(where).toContainEqual(['index.html', 'a/site'])
  expect(where).toContainEqual(['index.html', 'b/site'])
  // A name no other line has says nothing more.
  expect(where).toContainEqual(['lonely.pdf', undefined])
  expect(where).toContainEqual(['Memory index', 'Documents-acme-site'])
  expect(where).toContainEqual(['Memory index', 'code-tools'])
  // Drawn dim after the name, on the line only.
  const nodes = nodesOf(paneTree(RAW, { model, title: '', width: 400, mode: 'light', context: null, isExpanded: true }, OPEN))
  expect(nodes.find(node => node.type === 'Text' && node.props.children === 'alpha')?.props).toMatchObject({ dimColor: true, size: 'footnote', wrap: 'truncate-end' })
})

test('a line told apart by its same-name label does not also print its folder; a line without one keeps it', () => {
  const yours = (folder: string) => ({ origin: { label: 'yours', folder } })
  const view = taskView({
    sessionId: 's',
    items: [
      // Same name, and the same two-level folder: only the label (2025, 2026) tells them apart.
      item('files', 'doc', 'ordinary', 'name', { title: 'itinerary.pdf', ref: '/Users/x/Documents/trips/2025/itinerary.pdf', ...yours('Documents/trips') }),
      item('files', 'doc', 'ordinary', 'name', { title: 'itinerary.pdf', ref: '/Users/x/Documents/trips/2026/itinerary.pdf', ...yours('Documents/trips') }),
      item('files', 'doc', 'ordinary', 'name', { title: 'lonely.pdf', ref: '/Users/x/Documents/c/lonely.pdf', ...yours('Documents/c') }),
    ],
  } as never)
  const nodes = nodesOf(paneTree(RAW, { model: paneModel(view), title: '', width: 400, mode: 'light', context: null, isExpanded: true }, OPEN))
  const texts = nodes.filter(node => node.type === 'Text').map(node => String(node.props.children))
  expect(texts).toContain('2025')
  expect(texts).toContain('2026')
  expect(texts.some(text => text.includes('Documents/trips'))).toBe(false)
  expect(texts.some(text => text.includes('Documents/c'))).toBe(true)
})

test('every Svg the desktop gets has a non-empty alt and its own size: the desktop drops one whose alt is blank', () => {
  // The desktop's element schema asks alt of at least one character after a trim, and a positive width and height.
  const check = (tree: unknown, where: string): number => {
    const svgs = nodesOf(tree).filter(node => node.type === 'Svg')
    for (const svg of svgs) {
      expect([where, String(svg.props.alt).trim().length > 0]).toEqual([where, true])
      expect(Number(svg.props.width)).toBeGreaterThan(0)
      expect(Number(svg.props.height)).toBeGreaterThan(0)
    }
    return svgs.length
  }
  const view = treeView()
  const sentView = taskView({ ...view, items: view.sources.flatMap(source => source.items.map(one => ({ ...one, destinations: [{ name: 'Slack', at: NOW_T }] }))) })
  const start = taskView({ sessionId: 's', title: '', items: [], connected: [{ source: 'mail', connectors: ['gmail'] }], status: 'ready' })
  const loading = taskView({ sessionId: 's', title: '', items: [], status: 'loading' })
  const E = { ...RAW, Svg: sizedSvg(RAW.Svg!, 480) }
  let drawn = 0
  for (const [name, v] of [['task', view], ['sent', sentView], ['start', start], ['loading', loading]] as const) {
    for (const context of [FILL, null]) {
      drawn += check(paneTree(E, { model: paneModel(v), title: v.title, width: 480, mode: 'auto', context, bodyRows: 40 }, OPEN), `${name} pane`)
    }
  }
  const items = view.sources.flatMap(source => source.items)
  const one = items[0]!
  drawn += check(detailTree(E, { item: one, fields: [], why: 'Opened a file', siblings: items.slice(1, 3), matched: [], isReading: false, hasPrev: true, hasNext: true }, 480, 'auto', DETAIL_ON), 'detail')
  drawn += check(chipTree(E, [{ kind: 'mail', level: 'high', depth: 'subject' }], true, 'Salary', 'auto'), 'chip')
  drawn += check(chipTree(E, [], false, undefined, 'auto'), 'empty chip')
  // The chips, the rules, the header, the context line and the detail's drawings were all looked at.
  expect(drawn).toBeGreaterThan(40)
})

test('a line chip is the 16 px mark: red for high, ink for private, grey for ordinary, a bare outline seen by name, two layers for a stack', () => {
  const high = lineChipSvg({ kind: 'event', level: 'high', depth: 'full', layers: 1 }, 'light')
  expect(high).toContain(`fill="${RED}"`)
  const priv = lineChipSvg({ kind: 'mail', level: 'private', depth: 'subject', layers: 1 }, 'light')
  expect(priv).toContain(`stroke="${palette.light.ink}"`)
  expect(priv).not.toContain(RED)
  const ord = lineChipSvg({ kind: 'doc', level: 'ordinary', depth: 'subject', layers: 1 }, 'light')
  expect(ord).toContain(`stroke="${palette.light.grey}"`)
  // Seen by name only: the bare outline, no rules inside it.
  expect(lineChipSvg({ kind: 'doc', level: 'ordinary', depth: 'name', layers: 1 }, 'light')).not.toContain('<line')
  expect(ord).toContain('<line')
  // A stack: a sheet stepped out behind the front mark.
  const stack = lineChipSvg({ kind: 'mail', level: 'ordinary', depth: 'subject', layers: 2 }, 'light')
  expect((stack.match(/<rect /g) ?? []).length).toBeGreaterThan((lineChipSvg({ kind: 'mail', level: 'ordinary', depth: 'subject', layers: 1 }, 'light').match(/<rect /g) ?? []).length)
  // One red in both modes; auto sets the palettes by the app's own mode.
  expect(palette.dark.red).toBe(RED)
  expect(palette.light.red).toBe(RED)
  const auto = lineChipSvg({ kind: 'event', level: 'high', depth: 'full', layers: 1 }, 'auto')
  expect(auto).toContain('fill="var(--kr)"')
  expect(auto).toContain('@media (prefers-color-scheme:dark)')
  // A note is drawn as a page, the doc's mark: the 12 px notebook's rings read as a bracket.
  for (const level of ['private', 'ordinary', 'high'] as const) {
    for (const layers of [1, 2]) expect(lineChipSvg({ kind: 'note', level, depth: 'full', layers }, 'light')).toBe(lineChipSvg({ kind: 'doc', level, depth: 'full', layers }, 'light'))
  }
  // The widest marks, a key and a stacked key, are drawn at 24 px whole: 8 px of air before every name.
  for (const layers of [1, 2]) {
    const key = lineChipSvg({ kind: 'key', level: 'high', depth: 'full', layers }, 'light')
    expect(svgSizeOf(key)).toEqual({ width: LINE_CHIP_DRAWN_W, height: LINE_H })
    const scale = Number(/scale\(([0-9.]+)\)/.exec(key)?.[1])
    expect(scale).toBeLessThan(1)
    expect(Math.round((layers === 1 ? 28 : 31) * scale)).toBeLessThanOrEqual(LINE_MARK_MAX)
  }
  // Marks 24 px or narrower keep their size.
  expect(lineChipSvg({ kind: 'mail', level: 'high', depth: 'subject', layers: 1 }, 'light')).not.toContain('scale(')
})

test('the terminal: the same list in text, a glyph per line by level, the names as Buttons, the tag pushed right, the context row', () => {
  const view = treeView()
  const model = paneModel(view)
  const tree = terminalTree({ Box: RAW.Box, Text: RAW.Text, Button: RAW.Button }, model, view.title, OPEN, { context: FILL, bodyRows: 30, width: 400 }) as unknown as Node
  expect(tree.props.minHeight).toBe(28)
  const nodes = nodesOf(tree)
  expect(nodes.some(node => node.type === 'Svg')).toBe(false)
  const texts = nodes.filter(node => node.type === 'Text')
  expect(texts[0]?.props).toMatchObject({ weight: 'bold', children: '▙ Memory Console' })
  // Headings bold, counts dim.
  for (const group of model.groups) {
    const at = texts.findIndex(t => t.props.children === group.name)
    expect(texts[at]?.props.weight).toBe('bold')
    expect(texts[at + 1]?.props.dimColor).toBe(true)
    expect(String(texts[at + 1]?.props.children)).toBe(String(group.count))
  }
  // A line: its glyph (red high, bold private, dim ordinary; an outline seen by name), its Button, a spacer, its tag.
  const lines = linesOf(nodes)
  const all = model.groups.flatMap(group => group.lines)
  expect(lines).toHaveLength(all.length)
  lines.forEach((line, i) => {
    const want = all[i]!
    const [glyph, nameBox, spacer, tag] = line.props.children as Node[]
    expect(glyph?.props.children).toBe(want.depth === 'name' ? '□' : '■')
    if (want.level === 'high') expect(glyph?.props.color).toBe(RED)
    if (want.level === 'private') expect(glyph?.props.weight).toBe('bold')
    if (want.level === 'ordinary') expect(glyph?.props.dimColor).toBe(true)
    const button = nodesOf(nameBox).find(node => node.type === 'Button')!
    expect(button.props.key).toBe(`open:${want.id}`)
    expect(spacer?.props.flexGrow).toBe(1)
    // The tag in a Box that never shrinks, so a two-word tag stays on one row.
    if (want.tag === undefined) expect(tag).toBeUndefined()
    else {
      expect(tag?.props.flexShrink).toBe(0)
      expect((tag?.props.children as Node | undefined)?.props.children).toBe(want.tag.word)
    }
  })
  // The context row: the word dim, a 10-cell bar, the percent, the tokens dim.
  const row = nodes.find(node => node.type === 'Box' && (node.props.children as Node[] | undefined)?.[0]?.props?.children === 'Context')!
  const [word, bar, percent, tokens] = row.props.children as Node[]
  expect(word?.props.dimColor).toBe(true)
  const [used, rest] = bar?.props.children as [string, Node]
  expect(used).toBe('━━━')
  expect(rest.props).toMatchObject({ dimColor: true, children: '───────' })
  expect(percent?.props.children).toBe('33%')
  expect(tokens?.props).toMatchObject({ dimColor: true, children: '333K of 1M tokens' })
  // Narrow: the window goes, the percent and the tokens stay.
  const narrow = nodesOf(terminalTree(RAW, model, '', OPEN, { context: FILL, width: 280 }))
  expect(narrow.some(node => node.props.children === '333K tokens')).toBe(true)
  expect(narrow.some(node => node.props.children === '333K of 1M tokens')).toBe(false)
  // No fill: no row.
  expect(nodesOf(terminalTree(RAW, model, '', OPEN)).some(node => node.props.children === 'Context')).toBe(false)
})

test('drawings: aggregation keeps highs and deep private items, folds the rest; chips hold at most 6 marks', () => {
  const many = [
    ...Array.from({ length: 6 }, () => item('mail', 'mail', 'high', 'subject', { reason: 'salary' })),
    ...Array.from({ length: 5 }, () => item('mail', 'mail', 'private', 'full', { reason: 'legal' })),
    ...Array.from({ length: 30 }, () => item('mail', 'mail', 'ordinary', 'subject')),
  ]
  const view = taskView({ sessionId: 's', items: many })
  const out = aggregate(view.sources[0]!.items, 'mail', 8)
  expect(out.reduce((a, one) => a + one.span, 0)).toBeLessThanOrEqual(8)
  expect(out.filter(one => one.level === 'high' && !one.isStack).length).toBeLessThanOrEqual(4)
  expect(out.find(one => one.level === 'high' && one.isStack)?.word).toBe('Salary')
  expect(out.reduce((a, one) => a + one.count, 0)).toBe(41)
  // Files seen by name: free slots name the first ones, the rest fold into one dashed folder.
  const names = Array.from({ length: 14 }, () => item('files', 'doc', 'ordinary', 'name'))
  const files = aggregate(taskView({ sessionId: 's', items: names }).sources[0]!.items, 'files', 8)
  expect(files.map(one => [one.kind, one.depth, one.count])).toEqual([...Array.from({ length: 7 }, () => ['doc', 'name', 1]), ['folder', 'name', 7]])
  // One item past the cap never hides a group behind one nameless line: nine ordinary mails show seven names and `2 more`.
  const nine = aggregate(taskView({ sessionId: 's', items: Array.from({ length: 9 }, () => item('mail', 'mail', 'ordinary', 'subject')) }).sources[0]!.items, 'mail', 8)
  expect(nine.map(one => [one.isStack, one.count])).toEqual([...Array.from({ length: 7 }, () => [false, 1]), [true, 2]])
  // Eight fit as they are.
  expect(aggregate(taskView({ sessionId: 's', items: Array.from({ length: 8 }, () => item('mail', 'mail', 'ordinary', 'subject')) }).sources[0]!.items, 'mail', 8).every(one => !one.isStack)).toBe(true)
  // Highs, private ones read in full and ordinary ones past the cap: the cap holds, every item counted once.
  const crowd = aggregate(taskView({ sessionId: 's', items: [...Array.from({ length: 6 }, () => item('mail', 'mail', 'high', 'subject', { reason: 'salary' })), ...Array.from({ length: 5 }, () => item('mail', 'mail', 'private', 'full', { reason: 'legal' })), ...Array.from({ length: 30 }, () => item('mail', 'mail', 'ordinary', 'subject'))] }).sources[0]!.items, 'mail', 8)
  expect(crowd.reduce((a, one) => a + one.span, 0)).toBeLessThanOrEqual(8)
  expect(crowd.reduce((a, one) => a + one.count, 0)).toBe(41)

  const marks = (level: 'high' | 'private' | 'ordinary', count: number) => Array.from({ length: count }, () => ({ kind: 'mail' as const, level, depth: 'subject' as const }))
  expect(chipMarks([...marks('high', 1), ...marks('private', 3), ...marks('ordinary', 5)]).map(m => [m.level, m.layers])).toEqual([
    ['high', 1],
    ['private', 1],
    ['private', 1],
    ['private', 1],
    ['ordinary', 2],
  ])
  expect(chipMarks([...marks('high', 9), ...marks('ordinary', 9)]).length).toBeLessThanOrEqual(6)
})

test('drawings: field labels read short', () => {
  expect(fieldLabel('messages[0].subject')).toBe('subject')
  expect(fieldLabel('start.dateTime')).toBe('start')
  expect(fieldLabel('location')).toBe('location')
})

const LONG_EN = 'Prep me for tomorrow’s renewal call with Northwind and pull the last QBR notes, the open invoices and anything Sam said about pricing'
const LONG_ZH = '整理本周所有客户续约会议的纪要并对比上季度报价差异与发票状态然后起草回复邮件给法务同事'.slice(0, 40)

test('the header is host Text in the host\'s face: the glyph drawn, `Memory Console` bold, the title at most two lines the host wraps; red while a high-risk item arrives', () => {
  const view = treeView()
  const model = paneModel(view)
  for (const width of [256, 352, 512, 560]) {
    for (const title of [LONG_EN, LONG_ZH, 'Invoices']) {
      const tree = paneTree(RAW, { model, title, width, mode: 'auto', context: null }, OPEN) as unknown as Node
      const header = (tree.props.children as Node[])[0]!
      const [row, titleText] = header.props.children as Node[]
      expect(header.props.flexDirection).toBe('column')
      expect(row?.props).toMatchObject({ flexDirection: 'row', alignItems: 'center' })
      const [glyphBox, wordBox] = row?.props.children as Node[]
      // The glyph alone is an Svg: its own size, a non-empty alt, on the chips' left edge.
      const glyph = (glyphBox?.props.children as Node)
      expect(glyph.type).toBe('Svg')
      expect(glyph.props).toMatchObject({ alt: GLYPH_ALT, width: GLYPH_W, height: GLYPH_W })
      expect(glyphBox?.props.flexShrink).toBe(0)
      expect(String(glyph.props.source)).not.toContain('<text')
      // The words: host Text, bold at body size (no size given), one line.
      expect((wordBox?.props.children as Node).props).toMatchObject({ weight: 'bold', children: 'Memory Console' })
      expect((wordBox?.props.children as Node).props.size).toBeUndefined()
      // The title whole, for the host to wrap: no width guessed, two lines at most, the host's ellipsis past them.
      expect(titleText?.type).toBe('Text')
      expect(titleText?.props).toMatchObject({ maxLines: 2, children: title })
      expect(titleText?.props.size).toBeUndefined()
      expect(titleText?.props.wrap).toBeUndefined()
    }
    // No title: the wordmark alone.
    expect(((paneTree(RAW, { model, title: '', width, mode: 'auto', context: null }, OPEN) as unknown as Node).props.children as Node[])[0]?.props.children).toEqual([expect.anything(), null])
    // The title's length never changes the list: the same lines under any title.
    const under = (title: string): string => JSON.stringify(((paneTree(RAW, { model, title, width, mode: 'dark', context: null }, OPEN) as unknown as Node).props.children as Node[]).slice(1))
    for (const title of [LONG_EN, LONG_ZH, 'A two line title that is long enough to wrap onto a second line here']) expect(under(title)).toBe(under('Invoices'))
  }
  // Red while a high-risk item arrives: the glyph's fill and the words' colour, the one red.
  const red = nodesOf(paneTree(RAW, { model, title: 'x', width: 352, mode: 'light', context: null, flashRed: true }, OPEN))
  expect(red.find(node => node.type === 'Text' && node.props.children === 'Memory Console')?.props.color).toBe(RED)
  expect(String(red.find(node => node.type === 'Svg')?.props.source)).toContain(`fill="${RED}"`)
  const ink = nodesOf(paneTree(RAW, { model, title: 'x', width: 352, mode: 'light', context: null }, OPEN))
  expect(ink.find(node => node.type === 'Text' && node.props.children === 'Memory Console')?.props.color).toBeUndefined()
  expect(String(ink.find(node => node.type === 'Svg')?.props.source)).not.toContain(RED)
  expect(glyphSvg('auto', true)).toContain('fill="var(--kr)"')
  expect(glyphSvg('auto')).toContain('fill="var(--ki)"')
})

test('drawings: a drawing wider than the body scales whole', () => {
  const got: { width?: number; height?: number }[] = []
  const Svg = sizedSvg(props => {
    got.push({ width: props.width, height: props.height })
    return { type: 'Svg', props } as never
  }, 280)
  Svg({ source: '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="90" viewBox="0 0 320 90"></svg>', alt: '' })
  Svg({ source: '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="40" viewBox="0 0 200 40"></svg>', alt: '' })
  expect(got).toEqual([
    { width: 280, height: 78.75 },
    { width: 200, height: 40 },
  ])
})

test('drawings: the opened item: its title on the value column for every kind; the wordmark level with ‹ › ×; a quiet title on the terminal', () => {
  const view = treeView()
  const items = view.sources.flatMap(source => source.items)
  const g = geometryOf(400)
  const on = DETAIL_ON
  for (const one of items) {
    const pic = detailPictogram(one, 'light')
    expect(pic.width).toBeLessThanOrEqual(DETAIL_PIC_W)
    const tree = detailTree(RAW, { item: one, fields: [{ name: 'location', value: 'here' }, { name: 'description', value: 'a long value '.repeat(20) }], why: 'Opened a file', siblings: [], matched: [], isReading: false, hasPrev: false, hasNext: false }, 400, 'light', on) as unknown as Node
    // One inset for the whole view, as on the list.
    expect(tree.props.paddingX).toBe('xl')
    const rows = tree.props.children as Node[]
    // The header row as the list's: the glyph, `Memory Console` as host Text, ↑ ↓ × at the right, all centred on one line.
    expect(rows[0]?.props.alignItems).toBe('center')
    expect(nodesOf(rows[0]).find(node => node.type === 'Svg')?.props.alt).toBe(GLYPH_ALT)
    expect(nodesOf(rows[0]).find(node => node.type === 'Text')?.props).toMatchObject({ weight: 'bold', children: 'Memory Console' })
    const head = rows[1]!
    // Air under the header for the tall pictogram.
    expect(head.props.marginTop).toBe('lg')
    const [picBox, titleBox] = head.props.children as Node[]
    const fields = nodesOf(rows).filter(node => node.type === 'Box' && node.props.flexDirection === 'row' && node.props.marginTop === 'sm')
    expect(fields.length).toBeGreaterThanOrEqual(2)
    // The pictogram fills the labels' column, so the title starts where the values do; neither column shrinks, so a long value never moves it.
    expect(picBox?.type).toBe('Box')
    expect(picBox?.props.flexShrink).toBe(0)
    expect(titleBox?.props.minWidth).toBe(0)
    for (const field of fields) {
      const [label, value] = field.props.children as Node[]
      expect(field.props.width).toBeUndefined()
      // Each label on its value's first line, never centred on a value of several lines.
      expect(field.props.alignItems).toBe('flex-start')
      expect(label?.props).toMatchObject({ width: picBox?.props.width, flexShrink: 0 })
      expect(value?.props).toMatchObject({ flexGrow: 1, flexShrink: 1, minWidth: 0 })
    }
    expect(nodesOf(picBox).some(node => node.type === 'Svg')).toBe(true)
    // The rules are the stretched hairline, 12 px of air over them.
    const rules = nodesOf(tree).filter(node => node.type === 'Svg' && node.props.alt === RULE_ALT)
    expect(rules).toHaveLength(2)
    for (const rule of rules) expect(rule.props).toMatchObject({ width: STRETCH_W, height: 1 })
    // ↑ ↓ × as their own labels.
    const navs = nodesOf(rows[0]).filter(node => node.type === 'Button')
    expect(navs.map(b => [b.props.label, b.props.children])).toEqual([
      ['↑', undefined],
      ['↓', undefined],
      ['×', undefined],
    ])
  }
  // The terminal keeps its cells: fixed margins and label column that never shrink, the value beside them.
  const termDetail = detailTree({ Box: RAW.Box, Text: RAW.Text, Button: RAW.Button }, { item: items.find(item => item.kind === 'event')!, fields: [{ name: 'location', value: 'here' }], why: 'Opened a file', siblings: [], matched: [], isReading: false, hasPrev: false, hasNext: false }, 400, 'light', on) as unknown as Node
  expect(termDetail.props.paddingX).toBeUndefined()
  const termField = nodesOf(termDetail).find(node => node.type === 'Box' && node.props.key === 'f0')!
  const [left, label, value, right] = termField.props.children as Node[]
  expect(termField.props.width).toBe(cells(g.W))
  expect([left?.props.flexShrink, label?.props.flexShrink, right?.props.flexShrink]).toEqual([0, 0, 0])
  expect(value?.props.minWidth).toBe(0)
  // The terminal: the wordmark bold, the title regular on two rows at most.
  const term = nodesOf(terminalTree({ Box: RAW.Box, Text: RAW.Text, Button: RAW.Button }, paneModel(view), view.title, OPEN))
  const texts = term.filter(node => node.type === 'Text')
  expect(texts[0]?.props.weight).toBe('bold')
  const title = texts.find(node => node.props.children === view.title)!
  expect(title.props.weight).toBeUndefined()
  expect(title.props.maxLines).toBe(2)
})

/** A key-shaped value with no vendor prefix, made at run time. */
function token(seed: number, n: number): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'
  let a = seed >>> 0
  let out = ''
  while (out.length < n) {
    a = (Math.imul(a, 1103515245) + 12345) >>> 0
    out += alphabet[(a >>> 16) % alphabet.length]
  }
  return out
}

test('what was asked is masked whole before it is cut; a quoted header is masked', () => {
  const key = token(7, 40)
  // A key late in a long JSON argument: cut at 80 it would lose its closing quote.
  const asked = askedOf({ body: { model: 'model-x', temperature: 0.2, prompt: 'p'.repeat(40), api_key: key } }) ?? ''
  expect(asked.includes(key.slice(0, 6))).toBe(false)
  expect(asked.startsWith('body ')).toBe(true)
  // curl's header: `name: value` inside quotes.
  const curl = askedOf({ command: `curl -s -H "x-api-key: ${key}" -H 'X-Auth-Token: ${key}' https://api.example.com/v1/items` }) ?? ''
  expect(curl.includes(key.slice(0, 6))).toBe(false)
  expect(maskSecrets(`curl -H "x-api-key: ${key}" https://api.example.com`)).toBe(`curl -H "x-api-key: ${MASK}" https://api.example.com`)
  expect(maskSecrets('curl -H "Accept: application/json" https://api.example.com')).toBe('curl -H "Accept: application/json" https://api.example.com')
  // An argument named for a key is masked whatever its value.
  expect(askedOf({ password: key.slice(0, 12), query: 'inbox' })).toBe(`password ${MASK}, query inbox`)
})

// ------------------------------------------------------------ what the desktop and a live session showed

const MEM_DIR = `${HOME}/.claude/projects/${PROJECT}/memory`

test('the context line moves during a turn: each drain reads the fill as it stands, not only at the turn\'s end', async ($, on) => {
  __taskTest.reset()
  __paneTest.reset()
  const context = { tokens: 10_000, window: 200_000, percent: 5 }
  const w = world(on, {}, context)
  await $.session.start({ cwd: REPO, surface: 'desktop', isInteractive: true })
  await w.clock.advance(10)
  await w.clock.settle()
  const writes = (): unknown[] => w.sets.filter(one => one.key === 'context').map(one => (one.value as { value: unknown }).value)
  expect(writes()).toEqual([{ tokens: 10_000, window: 200_000, percent: 5 }])
  // The context meter should advance before the final session measurement arrives.
  context.tokens = 180_000
  context.percent = 90
  for (let i = 0; i < 5; i++) await $.tool.call({ tool: 'Read', file_path: `${REPO}/src/f${i}.ts` } as never)
  await w.clock.advance(10)
  await w.capture.call(w.ids.at(-1)!)
  expect(writes().at(-1)).toEqual({ tokens: 180_000, window: 200_000, percent: 90 })
  // An equal fill writes nothing: a burst of calls is one redraw, not five.
  expect(writes()).toHaveLength(2)
  __taskTest.reset()
  __paneTest.reset()
})

test('the notes the engine put into the context itself are taken: MEMORY.md at full depth, once, never by its path in $.state', async ($, on) => {
  __taskTest.reset()
  __paneTest.reset()
  const MEM = `${MEM_DIR}/MEMORY.md`
  // The engine lists the agent's note and the person's project instructions.
  const w = world(on, { [MEM]: { text: '- [Alpha](note-alpha.md) one line', mtimeMs: NOW }, [`${REPO}/CLAUDE.md`]: { text: '# rules', mtimeMs: NOW } }, { window: 1_000_000 }, { memoryFiles: [MEM, `${REPO}/CLAUDE.md`] })
  await $.session.start({ cwd: REPO, surface: 'desktop', isInteractive: true })
  await w.clock.advance(10)
  await w.capture.task(task => task.items === 2)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  // Nothing high or sent: the desktop shows the numbers and the route map, the whole list under `Show all`.
  expect((await pane.findAll({ type: 'Button' })).map(b => b.props.label)).toEqual(['Continue in Codex', 'Show all 2 ›'])
  await pane.press({ key: 'kite:all' })
  const buttons = (await pane.findAll({ type: 'Button' })).filter(b => b.key?.startsWith('open:'))
  expect(buttons.map(b => b.props.label)).toEqual(['Memory index', 'CLAUDE.md'])
  expect((await pane.findAll({ type: 'Text', text: 'Memory files' })).some(t => t.props.weight === 'semibold')).toBe(true)
  expect((await pane.find({ type: 'Text', text: 'by Claude' }))?.props).toMatchObject({ dimColor: true, size: 'footnote' })
  expect((await pane.find({ type: 'Text', text: 'loaded at start' }))?.props.dimColor).toBe(true)
  // Opened: its own text, read from the file on press, and how it came.
  await pane.press({ key: String(buttons[0]!.key) })
  await w.clock.settle()
  expect(String((await pane.find({ type: 'Markdown' }))?.props.text ?? (await pane.find({ type: 'Text', text: /Alpha/ }))?.text)).toContain('one line')
  expect((await pane.find({ type: 'Text', text: 'as on disk now' }))?.text).toBe('as on disk now')
  expect((await pane.find({ type: 'Text', text: 'by Claude, loaded at start' }))?.props.dimColor).toBe(true)
  // The id the person opened holds a hash of the path, never the path.
  for (const one of w.sets.filter(s => s.key === 'selected')) expect(JSON.stringify(one.value).includes('/memory/')).toBe(false)
  // A later turn's measure takes nothing twice.
  await $.session.measure({ context: { tokens: 1_000, window: 1_000_000, percent: 0 }, rateLimits: [], changed: ['context'] })
  await w.clock.settle()
  await pane.press({ key: 'kite:close' })
  expect((await pane.findAll({ type: 'Button' })).map(b => b.props.label)).toEqual(['Continue in Codex', 'Hide', 'Memory index', 'CLAUDE.md'])
  await pane.press({ key: String(buttons[1]!.key) })
  expect((await pane.find({ type: 'Text', text: 'your instructions, loaded at start' }))?.props.dimColor).toBe(true)
  expect(await pane.find({ type: 'Text', text: 'Loaded your instructions' })).toBeDefined()
  const persisted = JSON.stringify([w.sets, w.storeWrites, w.writes])
  for (const word of ['by Claude', 'loaded at start', 'your instructions', 'CLAUDE.md', 'Alpha', MEM_DIR, '"origin"', '"loadedAtStart"']) {
    expect(persisted).not.toContain(word)
  }
  await pane.unmount()
  __taskTest.reset()
  __paneTest.reset()
})

test('an opened item stays open when the agent reads it more deeply, and shows the deeper read', async ($, on) => {
  __taskTest.reset()
  __paneTest.reset()
  const alpha = `${MEM_DIR}/alpha.md`
  const beta = `${MEM_DIR}/beta.md`
  const w = world(on, {}, { window: 1_000_000 }, {
    answers: (tool, input) => (tool === 'Glob' ? `${alpha}\n${beta}` : tool === 'Read' && input.file_path === alpha ? 'ALPHA-BODY first line' : undefined),
  })
  await $.session.start({ cwd: REPO, surface: 'desktop', isInteractive: true })
  await w.clock.advance(10)
  await w.clock.settle()
  await $.tool.call({ tool: 'Glob', pattern: '*.md', path: MEM_DIR } as never)
  await w.clock.advance(10)
  await w.capture.call(w.ids.at(-1)!)
  const globId = w.ids[0]!
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  await pane.press({ key: 'kite:all' })
  await pane.press({ key: `open:${globId}:0` })
  await w.clock.settle()
  expect(await pane.find({ type: 'Button', key: 'kite:close' })).toBeDefined()
  // Reading the full note should preserve the selection made from its listing.
  await $.tool.call({ tool: 'Read', file_path: alpha } as never)
  const readId = w.ids[1]!
  w.held.set(LIVE, { text: transcriptOf([{ id: globId, tool: 'Glob', input: { pattern: '*.md', path: MEM_DIR }, text: `${alpha}\n${beta}` }, { id: readId, tool: 'Read', input: { file_path: alpha }, text: 'ALPHA-BODY first line' }]), mtimeMs: NOW })
  await w.clock.advance(10)
  await w.capture.call(readId)
  expect(await pane.find({ type: 'Button', key: 'kite:close' })).toBeDefined()
  // A memory note is drawn as markdown on the desktop.
  expect(String((await pane.find({ type: 'Markdown' }))?.props.text ?? (await pane.find({ type: 'Text', text: /ALPHA-BODY/ }))?.text)).toContain('first line')
  expect((await pane.find({ type: 'Text', text: 'Whole file' }))?.text).toBe('Whole file')
  // The list keeps the line where it was, under its first id.
  await pane.press({ key: 'kite:close' })
  expect(await pane.find({ type: 'Button', key: `open:${globId}:0` })).toBeDefined()
  await pane.unmount()
  __taskTest.reset()
  __paneTest.reset()
})

test('after a reload, the earlier tool rows carry their chips again: read back with the task, marks only', async ($, on) => {
  __taskTest.reset()
  __paneTest.reset()
  const calId = 'toolu_cal_loaded'
  const readId = 'toolu_read_loaded'
  const transcript = transcriptOf([
    { id: calId, tool: CAL, input: { timeMin: '2026-11-26' }, text: calendarResult },
    { id: readId, tool: 'Read', input: { file_path: `${REPO}/src/index.ts` }, text: 'export {}' },
  ])
  const w = world(on, { [LIVE]: { text: transcript, mtimeMs: NOW } })
  await $.session.start({ cwd: REPO, surface: 'desktop', isInteractive: true })
  await w.clock.advance(10)
  await w.capture.task(task => task.isLoaded && task.items > 0)
  // The Calendar row read back carries its marks and its reason word.
  const chip = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'ToolUse', requestId: calId, props: { tool_use_id: calId, tool: CAL, input: {}, isRunning: false, isErrored: false, isInterrupted: false } })
  expect((await chip.find({ type: 'Svg' }))?.props.alt).toBe('3 memories')
  expect((await chip.find({ type: 'Text' }))?.text).toBe('Health')
  await chip.unmount()
  // A call that took nothing personal keeps its row bare, and no chip is written for it.
  const bare = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'ToolUse', requestId: readId, props: { tool_use_id: readId, tool: 'Read', input: {}, isRunning: false, isErrored: false, isInterrupted: false } })
  expect(await bare.find({ type: 'Svg' })).toBeUndefined()
  await bare.unmount()
  const chips = w.sets.filter(one => one.key === 'chip')
  expect(chips.map(one => one.id)).toEqual([calId])
  expectNothingTitled(w)
  __taskTest.reset()
  __paneTest.reset()
})

test('a chip\'s alt says how many memories the call took, a listing\'s folded names each one', () => {
  const E = { ...RAW, Svg: sizedSvg(RAW.Svg!) }
  const altOf = (tree: unknown): string => String(nodesOf(tree).find(node => node.type === 'Svg')?.props.alt)
  const marks = Array.from({ length: 24 }, () => ({ kind: 'doc' as const, level: 'ordinary' as const, depth: 'name' as const }))
  // The chip can draw only 24 marks, so its count must come from the full result.
  expect(altOf(chipTree(E, marks, false, undefined, 'auto', 200))).toBe('200 memories')
  // A 60-file listing groups the 48 names beyond the first twelve.
  const listed: MemoryItem[] = [...Array.from({ length: 12 }, () => item('files', 'doc', 'ordinary', 'name')), item('files', 'doc', 'ordinary', 'name', { isStack: true, count: 48 })]
  const ci = chipMarksOf(listed)
  expect(ci.items).toBe(60)
  expect(altOf(chipTree(E, ci.marks, false, undefined, 'auto', ci.items))).toBe('60 memories')
  // A chip an older version kept, with no count: its marks' own counts.
  expect(altOf(chipTree(E, ci.marks, false, undefined, 'auto'))).toBe('60 memories')
  expect(altOf(chipTree(E, [{ kind: 'mail', level: 'high', depth: 'subject' }], true, 'Salary', 'auto', 1))).toBe('1 memory, sent')
})

test('a folded line opens every named member as a plain dim button on both surfaces', async () => {
  const view = taskView({ sessionId: 's', items: Array.from({ length: 15 }, () => item('files', 'doc', 'ordinary', 'name')) })
  const model = paneModel(view)
  const line = model.groups[0]!.lines.at(-1)!
  const members = line.members.map(id => view.sources[0]!.items.find(item => item.id === id)!)
  const clicked: string[] = []
  const handlers = { ...DETAIL_ON, open: (id: string) => () => { clicked.push(id) } }
  const modelDetail = { title: line.name, item: members[0]!, members, fields: [], why: 'Listed a folder', siblings: [], matched: [], isReading: false, hasPrev: true, hasNext: true }
  for (const elements of [RAW, { ...RAW, Svg: undefined }]) {
    const nodes = nodesOf(detailTree(elements, modelDetail, 400, 'light', handlers))
    expect(nodes.some(node => node.props.children === '8 more files')).toBe(true)
    const buttons = nodes.filter(b => b.type === 'Button' && String(b.props.key).startsWith('open:'))
    expect(buttons.map(b => b.props.label)).toEqual(members.map(item => item.title))
    expect(buttons.every(b => b.props.plain === true && b.props.dimColor === true)).toBe(true)
    for (const b of buttons) await (b.props.onPress as () => void)()
    expect(clicked.splice(0)).toEqual(line.members)
  }
})

// ------------------------------------------------------------ desktop layout

test('mounted on the desktop, the wordmark turns red as a high-risk item arrives, and back to ink once FLASH_MS has passed', async ($, on) => {
  __taskTest.reset()
  __paneTest.reset()
  const w = world(on)
  await $.session.start({ cwd: REPO, surface: 'desktop', isInteractive: true })
  await w.clock.advance(10)
  await w.clock.settle()
  await $.prompt.submit({ text: `${M.title} prep me`, wait: false, origin: { kind: 'composer' } })
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  const word = async (): Promise<Found | undefined> => pane.find({ type: 'Text', text: 'Memory Console' })
  const glyph = async (): Promise<string> => String((await pane.findAll({ type: 'Svg' })).find(svg => svg.props.alt === GLYPH_ALT)?.props.source)
  expect((await word())?.props.color).toBeUndefined()
  // The calendar call brings a health appointment.
  await $.tool.call({ tool: CAL, timeMin: '2026-11-26' } as never)
  await w.clock.advance(500)
  await w.capture.call(w.ids.at(-1)!)
  expect(await pane.find({ type: 'Text', text: 'Health' })).toBeDefined()
  expect((await word())?.props.color).toBe(RED)
  expect(await glyph()).toContain('var(--kr)')
  await w.clock.advance(FLASH_MS)
  await w.clock.settle()
  expect((await word())?.props.color).toBeUndefined()
  expect(await glyph()).not.toContain('var(--kr)')
  await pane.unmount()
  expectNothingTitled(w)
  __taskTest.reset()
  __paneTest.reset()
})

test('a folder label after a shared name never vanishes: its box does not shrink, the name\'s does; cut to its own share with its own ellipsis', () => {
  const longName = 'quarterly-planning-and-renewal-forecast-notes'
  const view = taskView({
    sessionId: 's',
    items: [
      item('memory', 'note', 'private', 'full', { title: longName, ref: '/Users/x/.claude/projects/-Users-x-Documents-acme-renewal-workstream/memory/q.md' }),
      item('memory', 'note', 'private', 'full', { title: longName, ref: '/Users/x/.claude/projects/-Users-x-Documents-garden-planning-workstream-two/memory/q.md' }),
      item('files', 'doc', 'ordinary', 'full', { title: 'itinerary.pdf', ref: '/Users/x/Documents/trips/2025/itinerary.pdf' }),
      item('files', 'doc', 'ordinary', 'full', { title: 'itinerary.pdf', ref: '/Users/x/Documents/trips/2026/itinerary.pdf' }),
      item('files', 'doc', 'ordinary', 'full', { title: 'plan.md', ref: '/Users/x/Documents/quarterly-reports-archive-north/site/plan.md' }),
      item('files', 'doc', 'ordinary', 'full', { title: 'plan.md', ref: '/Users/x/Documents/annual-reports-archive-south/site/plan.md' }),
    ],
  })
  const model = paneModel(view)
  const lines = model.groups.flatMap(group => group.lines).filter(line => line.where !== undefined)
  expect(lines).toHaveLength(6)
  // A note's project reads from its end; a folder from its start.
  expect(lines.filter(line => line.isWhereTail === true)).toHaveLength(2)
  for (const width of [256, 352, 512]) {
    const g = geometryOf(width)
    const drawn = linesOf(nodesOf(paneTree(RAW, { model, title: '', width, mode: 'light', context: null }, OPEN)))
    const labels: string[] = []
    for (const line of drawn) {
      const [, rest] = line.props.children as Node[]
      const [nameBox, whereBox] = rest?.props.children as Node[]
      // The name's own box shrinks below its words; the Button inside caps at it and cuts its label.
      expect(nameBox?.props).toMatchObject({ flexShrink: 1, minWidth: 0 })
      expect((nameBox?.props.children as Node).type).toBe('Button')
      // The folder's box never shrinks, so it is never squeezed to nothing.
      expect(whereBox?.props.flexShrink).toBe(0)
      const label = String((whereBox?.props.children as Node).props.children)
      expect(label.length).toBeGreaterThan(0)
      expect(unitsOf(label)).toBeLessThanOrEqual(whereUnits(g))
      labels.push(label)
    }
    // Every pair still reads apart after the cut.
    expect(new Set(labels).size).toBe(labels.length)
  }
  // Its share: two fifths of the content, between 6 and 24 units.
  expect(whereUnits(geometryOf(256))).toBe(12)
  expect(whereUnits(geometryOf(352))).toBe(18)
  expect(whereUnits(geometryOf(600))).toBe(24)
  // The cut keeps the end that tells it apart, behind its own ellipsis.
  expect(clipUnits('Documents-garden-planning-workstream-two', 12, undefined, true)).toBe('…kstream-two')
  expect(clipUnits('quarterly-reports-archive-north/site', 12)).toBe('quarterly-r…')
})

test('an opened item keeps the list\'s column: held to MAX_COLS cells with the same inset on a wide body, so no edge moves', async ($, on) => {
  const view = treeView()
  const model = paneModel(view)
  const one = view.sources.flatMap(source => source.items)[0]!
  const on3 = DETAIL_ON
  const detail = { item: one, fields: [{ name: 'location', value: 'here' }], why: 'Opened a file', siblings: [], matched: [], isReading: false, hasPrev: false, hasNext: true }
  for (const columns of [65, 70, 71, 112, 175]) {
    const body = deskBody(columns)
    const list = paneTree(RAW, { model, title: '', width: body.width, isCapped: body.isCapped, mode: 'auto', context: null }, OPEN) as unknown as Node
    const opened = detailTree(RAW, detail, body.width, 'auto', on3, body.isCapped) as unknown as Node
    expect([opened.props.width, opened.props.paddingX]).toEqual([list.props.width, list.props.paddingX])
    expect(opened.props.width).toBe(columns > MAX_COLS ? MAX_COLS : undefined)
  }
  // Mounted on a wide desktop body: the list and the opened item both hold the column.
  __taskTest.reset()
  __paneTest.reset()
  const w = world(on)
  await $.session.start({ cwd: REPO, surface: 'desktop', isInteractive: true })
  await w.clock.advance(10)
  await w.clock.settle()
  await $.tool.call({ tool: CAL, timeMin: '2026-11-26' } as never)
  await w.clock.advance(500)
  await w.capture.call(w.ids.at(-1)!)
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: { ...PANE_PROPS, bodyColumns: 160 } })
  expect(((await pane.drawn()) as unknown as Found).props.width).toBe(MAX_COLS)
  const first = (await pane.findAll({ type: 'Button' })).find(b => String(b.key).startsWith('open'))!
  await pane.press({ key: String(first.key) })
  expect(await pane.find({ type: 'Button', key: 'kite:close' })).toBeDefined()
  expect(((await pane.drawn()) as unknown as Found).props).toMatchObject({ width: MAX_COLS, paddingX: 'xl' })
  await pane.unmount()
  __taskTest.reset()
  __paneTest.reset()
})

test('detail fields: the label on its value\'s first line; a narrow body puts it above the value; a label said once for rows that repeat it', () => {
  const one = treeView().sources.find(source => source.source === 'calendar')!.items[0]!
  const on = DETAIL_ON
  const fields = [
    { name: 'start.dateTime', value: '2026-11-26T14:30:00-05:00' },
    { name: 'description', value: 'Follow-up on blood test results. Bring the current medication list.' },
    { name: 'attendees[0].email', value: 'patel@harborclinic.example' },
    { name: 'attendees[0].displayName', value: 'Dr. Patel' },
  ]
  const fieldBoxes = (tree: unknown): Node[] => nodesOf(tree).filter(node => node.type === 'Box' && /^f\d$/.test(String(node.props.key)))
  const labelOf = (box: Node): string | undefined => nodesOf(box).find(node => node.type === 'Text' && node.props.dimColor === true)?.props.children as string | undefined
  // Wide enough: side by side, each label in a box one body line tall, on the value's first line.
  expect(STACK_BELOW_COLS).toBe(40)
  for (const columns of [STACK_BELOW_COLS, 44, 64]) {
    const boxes = fieldBoxes(detailTree(RAW, { item: one, fields, why: 'Opened a file', siblings: [], matched: [], isReading: false, hasPrev: false, hasNext: false }, columns * CELL_PX, 'light', on))
    expect(boxes.map(box => box.props.alignItems)).toEqual(['flex-start', 'flex-start', 'flex-start', 'flex-start'])
    for (const box of boxes) expect((box.props.children as Node[])[0]?.props).toMatchObject({ height: 1, alignItems: 'center', flexShrink: 0 })
    expect(boxes.map(labelOf)).toEqual(['start', 'description', 'attendees', ''])
    // The repeat sits closer, as one field.
    expect(boxes.map(box => box.props.marginTop)).toEqual(['sm', 'sm', 'sm', 'xs'])
  }
  // Narrow: the label above, the value with the whole width.
  for (const columns of [28, 32, STACK_BELOW_COLS - 1]) {
    const boxes = fieldBoxes(detailTree(RAW, { item: one, fields, why: 'Opened a file', siblings: [], matched: [], isReading: false, hasPrev: false, hasNext: false }, columns * CELL_PX, 'light', on))
    for (const box of boxes) expect(box.props.flexDirection).toBe('column')
    expect(boxes.map(box => (box.props.children as (Node | null)[])[0]?.props.children)).toEqual(['start', 'description', 'attendees', undefined])
    expect(boxes.map(box => (box.props.children as (Node | null)[])[1]?.props.minWidth)).toEqual([0, 0, 0, 0])
  }
  // The terminal keeps its cells, side by side.
  const term = fieldBoxes(detailTree({ Box: RAW.Box, Text: RAW.Text, Button: RAW.Button }, { item: one, fields, why: 'Opened a file', siblings: [], matched: [], isReading: false, hasPrev: false, hasNext: false }, 32 * CELL_PX, 'light', on))
  expect(term.every(box => box.props.flexDirection === 'row')).toBe(true)
})

/** WCAG contrast of two #RRGGBB colours. */
function contrast(a: string, b: string): number {
  const lum = (hex: string): number => {
    const [r, g, bl] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * bl!
  }
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x)
  return (hi! + 0.05) / (lo! + 0.05)
}

test('ordinary chips at least 3:1 on the ground and well short of the ink; a slot chip its kind\'s own mark, at least 2:1 and fainter', () => {
  for (const theme of ['light', 'dark'] as const) {
    const p = palette[theme]
    expect(contrast(p.grey, p.ground)).toBeGreaterThanOrEqual(3)
    expect(contrast(p.slot, p.ground)).toBeGreaterThanOrEqual(2)
    expect(contrast(p.slot, p.ground)).toBeLessThan(contrast(p.grey, p.ground))
    // The ink of a private chip stands well above the grey of an ordinary one.
    expect(contrast(p.ink, p.ground)).toBeGreaterThan(contrast(p.grey, p.ground) * 3)
  }
  expect(palette.light.ground).toBe('#FFFFFF')
  expect(palette.dark.ground).toBe('#191919')
  // Every start slot draws its kind's inner marks, so no two stores share a look, and none is drawn as nothing.
  const reach = SOURCE_ORDER
  const slotOf = (source: (typeof reach)[number]): string => lineChipSvg({ kind: ({ calendar: 'event', mail: 'mail', meetings: 'recording', chat: 'chat', docs: 'doc', memory: 'note', shared: 'note', keys: 'key', files: 'folder', photos: 'image', screen: 'screen', contacts: 'contact', browser: 'screen', other: 'doc' } as const)[source], level: 'slot', depth: 'subject', layers: 1 }, 'light')
  const shapes = ['calendar', 'mail', 'meetings', 'chat', 'memory', 'keys', 'files', 'contacts', 'photos', 'screen'] as const
  const drawn = shapes.map(slotOf)
  expect(new Set(drawn).size).toBe(drawn.length)
  for (const svg of drawn) {
    expect(svg).toContain(`stroke="${palette.light.slot}"`)
    expect(svg).not.toContain('stroke-dasharray')
    expect(svg).not.toContain(palette.light.grey)
  }
  // The marks themselves: the calendar's rings and head, the mail's flap, the key's hole, the contact's head.
  expect((slotOf('calendar').match(/<(rect|line) /g) ?? []).length).toBeGreaterThanOrEqual(4)
  expect(slotOf('mail')).toContain('<polyline')
  expect(slotOf('keys')).toContain('<circle')
  expect(slotOf('contacts')).toContain('<circle')
  // Inner marks are drawn whole, at the slot's hairline weight.
  expect(slotOf('contacts')).toMatch(/<circle[^>]*stroke-width="1"[^>]*\/>/)
})

test('an outbound call without a match is one dim count, never a name with 0, even before the first memory', () => {
  const matched = item('files', 'doc', 'ordinary', 'full', { destinations: [{ name: 'Slack', at: 1 }] })
  const outbound = [{ name: 'Gmail', at: 2 }]
  for (const items of [[], [matched]]) {
    const model = paneModel(taskView({ sessionId: 's', items, outbound }))
    // The desktop has no `Sent to` line: once anything is taken the route map names the places that received something, and folds the rest into one dim line.
    const desk = nodesOf(paneTree(RAW, { model, title: '', width: 400, mode: 'light', context: null }, OPEN))
    expect(desk.some(node => node.props.children === 'Sent to')).toBe(false)
    if (items.length > 0) {
      expect(model.route?.rows.map(row => row.place).filter(Boolean)).toEqual([{ name: 'Anthropic', count: 1, tone: 'ink' }, { name: 'Slack', count: 1, tone: 'red' }])
      expect(model.route?.idle).toEqual(['Gmail'])
      expect(desk.some(node => node.type === 'Text' && node.props.children === 'Gmail')).toBe(false)
      expect(desk.find(node => node.props.key === 'kite:places')?.props).toMatchObject({ plain: true, dimColor: true, label: '+1 place, nothing carried' })
    }
    for (const tree of [terminalTree(RAW, model, '', OPEN)]) {
      const nodes = nodesOf(tree)
      const line = nodes.find(node => node.type === 'Text' && nodesOf(node).some(t => t.props.children === 'Sent to'))!
      const parts = line.props.children as (Node | string)[]
      const idle = parts.find(part => typeof part !== 'string' && part.props.children === '+1 place, nothing carried') as Node
      expect(idle.props).toMatchObject({ dimColor: true })
      expect(idle.props.color).toBeUndefined()
      expect(nodes.some(t => t.props.children === 'Gmail')).toBe(false)
      expect(nodes.some(t => t.props.children === ', nowhere else')).toBe(false)
    }
  }
})

test('detail hero, content, companions and request use the same words on both surfaces', () => {
  const view = taskView({ sessionId: 's', items: Array.from({ length: 6 }, () => item('memory', 'note', 'high', 'full')) })
  const items = view.sources[0]!.items
  const note = items[0]!
  // The hero draws a page just like the list.
  expect(detailPictogram(note, 'light')).toEqual(detailPictogram({ ...note, kind: 'doc' }, 'light'))
  const fields = [{ name: 'field', value: 'seen' }]
  const detail = { item: note, fields, location: 'Garden packet labels', caption: 'as on disk now', moreFields: 2, word: 'Health',
    why: 'Checked labels', rawRequest: 'Bash\ncommand cat labels.md', siblings: items.slice(1), matched: ['blood test', 'medication'],
    isReading: false, hasPrev: false, hasNext: true }
  for (const elements of [RAW, { ...RAW, Svg: undefined }]) {
    const nodes = nodesOf(detailTree(elements, detail, 400, 'light', DETAIL_ON))
    const span = (word: string) => nodes.find(node => node.type === 'Text' && node.props.children === word)
    expect(span(detail.location)?.props.dimColor).toBe(true)
    expect(span(detail.caption)?.props.dimColor).toBe(true)
    expect(span('Health')?.props.color).toBe(RED)
    expect(span('blood test, medication')?.props.dimColor).toBe(true)
    expect(span('2 more fields')?.props.dimColor).toBe(true)
    expect(nodes.filter(node => String(node.props.key).startsWith('open:')).map(b => b.props.label)).toEqual(items.slice(1, 4).map(i => i.title))
    expect(span('+2')?.props.dimColor).toBe(true)
    expect(['why', 'with', 'went to'].map(word => span(word)?.props.dimColor)).toEqual([true, true, true])
    for (const hidden of ['matched', 'depth', 'came with', 'request', 'asked for', detail.rawRequest]) expect(span(hidden)).toBeUndefined()
    const shown = nodesOf(detailTree(elements, { ...detail, showDetails: true }, 400, 'light', DETAIL_ON))
    expect(shown.find(node => node.props.children === detail.rawRequest)?.props).toMatchObject({ mono: true, size: 'footnote' })
  }
})

test('a thread repeats each sender beside their message and shows the partial count in dim text', () => {
  const one = taskView({ sessionId: 's', items: [item('mail', 'mail', 'private', 'excerpt')] }).sources[0]!.items[0]!
  const detail = { item: one, fields: [{ name: 'Tess R.', value: 'Use the stage door' }, { name: 'Tess R.', value: 'Meet at nine' }],
    messageCount: '2 of 5 messages', caption: 'First lines', why: 'Opened mail', siblings: [], matched: [], isReading: false, hasPrev: false, hasNext: false }
  for (const elements of [RAW, { ...RAW, Svg: undefined }]) {
    const nodes = nodesOf(detailTree(elements, detail, 400, 'light', DETAIL_ON))
    const text = nodes.filter(n => n.type === 'Text').map(n => n.props.children)
    const at = text.indexOf('Tess R.')
    expect(text.slice(at, at + 4)).toEqual(['Tess R.', 'Use the stage door', 'Tess R.', 'Meet at nine'])
    expect(nodes.find(n => n.props.children === '2 of 5 messages')?.props.dimColor).toBe(true)
  }
})

test('opening a fifteen-file listing shows the eight folded names and opens its last extraction member', async ($, on) => {
  __taskTest.reset()
  __paneTest.reset()
  const dir = HOME + '/Documents'
  const names = Array.from({ length: 15 }, (_, i) => 'map-' + String(i + 1).padStart(2, '0') + '.txt')
  const files = Object.fromEntries(names.map(name => [dir + '/' + name, { text: 'not shown', mtimeMs: NOW }]))
  const listing = names.join('\n')
  const w = world(on, files, { window: 1_000_000 }, { answers: tool => tool === 'Bash' ? listing : undefined })
  await $.session.start({ cwd: REPO, surface: 'desktop', isInteractive: true })
  const input = { command: 'ls ' + dir }
  await $.tool.call({ tool: 'Bash', ...input } as never)
  await w.clock.advance(500)
  await w.capture.call(w.ids.at(-1)!)
  w.held.set(LIVE, { text: transcriptOf([{ id: w.ids[0]!, tool: 'Bash', input, text: listing }]), mtimeMs: NOW })
  for (const surface of ['desktop', 'terminal'] as const) {
    const pane = await $.ui.mount({ plugin: 'kite', surface, component: 'Pane', requestId: 'kite', props: PANE_PROPS })
    if (surface === 'desktop') await pane.press({ key: 'kite:all' })
    const stack = (await pane.findAll({ type: 'Button' })).find(b => String(b.key).startsWith('open:stack:'))!
    await pane.press({ key: String(stack.key) })
    expect((await pane.find({ type: 'Text', text: '8 more files' }))?.props.size).toBe('heading')
    const buttons = (await pane.findAll({ type: 'Button' })).filter(b => String(b.key).startsWith('open:'))
    expect(buttons.filter(b => names.slice(7).includes(String(b.props.label))).map(b => b.props.label)).toEqual(names.slice(7))
    await pane.press({ key: String(buttons.find(b => b.props.label === 'map-15.txt')!.key) })
    expect((await pane.find({ type: 'Text', text: 'map-15.txt' }))?.props.size).toBe('heading')
    expect((await pane.find({ type: 'Text', text: 'Only its name' }))?.props.dimColor).toBe(true)
    expect(await pane.find({ type: 'Text', text: 'not shown' })).toBeUndefined()
    await pane.press({ key: 'kite:close' })
    await pane.unmount()
  }
  __paneTest.reset()
  __taskTest.reset()
})

test('a note or a .md file is drawn as markdown: its top heading goes, the others step down two levels, blank runs close up', () => {
  expect(readableMarkdown('# Memory Index\n\n- [A](a.md) one\n\n\n\n## Part\ntext')).toBe('- [A](a.md) one\n\n#### Part\ntext')
  expect(readableMarkdown('Intro\n# Later heading')).toBe('Intro\n### Later heading')
  expect(isMarkdownItem({ kind: 'note', ref: '/x/MEMORY.md' })).toBe(true)
  expect(isMarkdownItem({ kind: 'doc', ref: '/x/plan.md' })).toBe(true)
  expect(isMarkdownItem({ kind: 'doc', ref: '/x/plan.txt' })).toBe(false)
  const seen: unknown[] = []
  const E = { ...RAW, Markdown: (props: { text: string }) => { seen.push(props.text); return { type: 'Markdown', props } as never } }
  const one = { id: 'n', toolUseId: 't', toolUseIds: ['t'], title: 'Memory index', kind: 'note', source: 'memory', depth: 'full', level: 'private', ref: '/x/MEMORY.md' } as never
  detailTree(E as never, { item: one, fields: [], text: '# Memory Index\n- [A](a.md) one', caption: 'Whole file', why: 'Loaded a memory note', siblings: [], matched: [], isReading: false, hasPrev: false, hasNext: false }, 480, 'auto', DETAIL_ON)
  expect(seen).toEqual(['- [A](a.md) one'])
})

// ------------------------------------------------------------ the live line

test('the live line: a main turn makes it under the header; a call reaches in the pane, its result lands, and its item joins the list as the mark hands off; nothing named is kept', async ($, on) => {
  __taskTest.reset()
  __paneTest.reset()
  let release: () => void = () => undefined
  const running = new Promise<void>(resolve => { release = resolve })
  const w = world(on, {}, { window: 1_000_000 }, { gate: tool => (tool === GMAIL ? running : undefined) })
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  await $.session.start({ cwd: REPO, surface: 'desktop', isInteractive: true })
  await w.clock.advance(10)
  await w.clock.settle()
  await $.prompt.submit({ text: `${M.title} prep me`, wait: false, origin: { kind: 'composer' } })
  const pane = await $.ui.mount({ plugin: 'kite', surface: 'desktop', component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  const alts = async (): Promise<string[]> => (await pane.findAll({ type: 'Svg' })).map(svg => String(svg.props.alt))
  // The live shelf: the only hairline with keyframes of its own.
  const shelf = async (): Promise<string> => String((await pane.findAll({ type: 'Svg' })).find(svg => svg.props.alt === SHELF_ALT && String(svg.props.source).includes('@keyframes tr'))?.props.source ?? '')
  // The column's parts in order, by key: the drawn tree carries each node's children beside its props.
  const rootKeys = async (): Promise<unknown[]> => ((await pane.drawn()) as unknown as { children: (Found | null)[] }).children.map(kid => kid?.key ?? kid?.props?.key)
  // An old session opened for reading has no live line: none before a main turn.
  expect(await alts()).not.toContain('Idle')
  await $.turn.start({ text: 'prep me', turnId: 'turn-1' })
  await w.clock.advance(10)
  await w.clock.settle()
  // A subagent's turn makes nothing more; the main turn's line sits under the header, the segment travelling.
  await $.turn.start({ text: '', turnId: 'turn-2', agentId: 'agent-1' })
  expect(await alts()).toContain('Idle')
  expect(await shelf()).toContain('infinite')
  expect(await pane.find({ type: 'Text', text: NOTHING_YET })).toBeDefined()
  // Directly under the header: nothing above it ever changes height, so it never moves down as the first item lands.
  expect((await rootKeys())[1]).toBe('live')

  // The mail search starts: its store rises, with its query.
  // Its query carries a marker: drawn in the pane, never kept anywhere (expectNothingTitled at the end).
  const call = $.tool.call({ tool: GMAIL, query: `renewal ${M.place} from:me` } as never)
  await w.clock.advance(200)
  await w.clock.settle()
  expect(await alts()).toContain('Reaching')
  expect(await pane.find({ type: 'Text', text: `renewal ${M.place}` })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: /from:me/ })).toBeUndefined()

  // Its result lands: named as the list line it becomes, its item held out of the list for now.
  release()
  await call
  await w.capture.call(w.ids.at(-1)!)
  await w.clock.advance(200)
  await w.clock.settle()
  const mailId = w.ids[0]!
  expect((await alts()).some(alt => alt === 'Private' || alt === 'Taken')).toBe(true)
  expect(await pane.find({ type: 'Text', text: M.mail })).toBeDefined()
  expect(await pane.find({ type: 'Button', key: `open:${mailId}:0` })).toBeUndefined()
  // The list still says nothing was taken: no `Sent to` line yet either.
  expect(await pane.find({ type: 'Text', text: NOTHING_YET })).toBeDefined()
  expect(await pane.find({ type: 'Text', text: 'Sent to' })).toBeUndefined()

  // The hand-off: the mark sinks, the item joins the list (its numbers, and the whole list under `Show all`), the name leaves after it.
  await w.clock.advance(HOLD.private + 200)
  await w.clock.settle()
  expect(await pane.find({ type: 'Button', key: 'kite:all' })).toBeDefined()
  await pane.press({ key: 'kite:all' })
  expect(await pane.find({ type: 'Button', key: `open:${mailId}:0` })).toBeDefined()
  expect(await alts()).toContain('Idle')
  // Still directly under the header, the numbers under it.
  const keys = await rootKeys()
  expect(keys.indexOf('live')).toBe(1)
  expect(keys.indexOf('stats')).toBe(2)
  await w.clock.advance(500)
  await w.clock.settle()
  expect(await pane.find({ type: 'Text', text: M.mail })).toBeUndefined()

  // The turn ends: the segment comes to rest; the line stays, so the list never jumps.
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 'turn-1', reason: 'answer' })
  await w.clock.advance(200)
  await w.clock.settle()
  expect(await alts()).toContain('Idle')
  // Only the stopped segment's fading ghost is left on the shelf.
  const rest = await shelf()
  expect(rest).toContain('animation:fo 260ms linear both')
  expect(rest.split('animation:tr ').length - 1).toBe(1)
  await pane.unmount()
  expectNothingTitled(w)
  __taskTest.reset()
  __paneTest.reset()
})

/** A session the pane is mounted on, its first prompt in and a main turn started. */
async function startLive($: Parameters<TestBody>[0], on: On, w: ReturnType<typeof world>, surface: 'desktop' | 'terminal' = 'desktop') {
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  await $.session.start({ cwd: REPO, surface, isInteractive: true })
  await w.clock.advance(10)
  await w.clock.settle()
  await $.prompt.submit({ text: `${M.title} prep me`, wait: false, origin: { kind: 'composer' } })
  const pane = await $.ui.mount({ plugin: 'kite', surface, component: 'Pane', requestId: 'kite', props: PANE_PROPS })
  await $.turn.start({ text: 'prep me', turnId: 'turn-1' })
  await w.clock.advance(10)
  await w.clock.settle()
  const alts = async (): Promise<string[]> => (await pane.findAll({ type: 'Svg' })).map(svg => String(svg.props.alt))
  return { pane, alts }
}

/** A terminal's list, a desktop beside it or not: the call's item is listed as soon as it is back. */
async function terminalLists($: Parameters<TestBody>[0], on: On, surfaces: string[]): Promise<void> {
  __taskTest.reset()
  __paneTest.reset()
  let release: () => void = () => undefined
  const running = new Promise<void>(resolve => { release = resolve })
  const w = world(on, {}, { window: 1_000_000 }, { surfaces, gate: tool => (tool === GMAIL ? running : undefined) })
  const { pane } = await startLive($, on, w, 'terminal')
  const call = $.tool.call({ tool: GMAIL, query: 'renewal' } as never)
  await w.clock.advance(200)
  await w.clock.settle()
  release()
  await call
  await w.capture.call(w.ids.at(-1)!)
  await w.clock.advance(200)
  await w.clock.settle()
  expect(await pane.find({ type: 'Button', key: `open:${w.ids[0]!}:0` })).toBeDefined()
  await pane.unmount()
  __taskTest.reset()
  __paneTest.reset()
}

test('the live line holds nothing back on a terminal: a terminal-only session lists a call\'s item as soon as it is back', async ($, on) => {
  await terminalLists($, on, ['terminal'])
})

test('the live line holds items back only on the desktop list: a terminal beside a desktop lists a call\'s item as soon as it is back', async ($, on) => {
  await terminalLists($, on, ['terminal', 'desktop'])
})

test('a send through the real hooks: composed with its place, the route map names the place only once the message arrives, red where it carried a memory; nothing it said is kept', async ($, on) => {
  __taskTest.reset()
  __paneTest.reset()
  const SLACK = 'mcp__slack__slack_send_message'
  let release: () => void = () => undefined
  const running = new Promise<void>(resolve => { release = resolve })
  const w = world(on, {}, { window: 1_000_000 }, { gate: tool => (tool === SLACK ? running : undefined) })
  const { pane, alts } = await startLive($, on, w)
  // A memory first: the mail search lands and joins the list.
  await $.tool.call({ tool: GMAIL, query: 'renewal' } as never)
  await w.capture.call(w.ids.at(-1)!)
  await w.clock.advance(HOLD.private + 1000)
  await w.clock.settle()
  await pane.press({ key: 'kite:all' })
  expect(await pane.find({ type: 'Button', key: `open:${w.ids[0]!}:0` })).toBeDefined()
  /** The route map, as the pane draws it. */
  const route = async (): Promise<unknown> => {
    // The drawn tree carries each node's children beside its props.
    const kids = ((await pane.drawn()) as unknown as { children: (Found | null)[] }).children
    return kids.find(kid => (kid?.key ?? kid?.props?.key) === 'route')
  }
  /** The place `Slack` on the route map, as a Text node. */
  const placeIn = async (): Promise<Found | undefined> => {
    const found: Found[] = []
    const walk = (node: unknown): void => {
      if (node === null || typeof node !== 'object') return
      const one = node as Found & { children?: unknown[] }
      if (one.type === 'Text' && one.children?.[0] === 'Slack') found.push(one)
      for (const kid of one.children ?? []) walk(kid)
    }
    walk(await route())
    return found[0]
  }
  expect(await route()).toBeDefined()
  expect(await placeIn()).toBeUndefined()

  // The post carries the mail's subject to a channel: composed, its place and channel named on the line.
  const post = $.tool.call({ tool: SLACK, channel: '#renewal', text: `About ${M.mail}, see you then` } as never)
  await w.clock.advance(200)
  await w.clock.settle()
  expect(await alts()).toContain('Sending')
  expect(await pane.find({ type: 'Text', text: /^Slack\s+#renewal$/ })).toBeDefined()
  expect(await placeIn()).toBeUndefined()

  // Sent: in flight along its lane, the place still off the route map.
  release()
  await post
  await w.capture.call(w.ids.at(-1)!)
  await w.clock.advance(200)
  await w.clock.settle()
  expect(await alts()).toContain('Sent')
  // Its lane drawn red behind it: it carried a memory.
  const flight = (await pane.findAll({ type: 'Svg' })).find(svg => svg.props.alt === 'Sent')
  expect(String(flight?.props.source)).toContain('fill="var(--kr)"')
  expect(await placeIn()).toBeUndefined()

  // Arrived: the place joins the route map, red, as it carried a memory there.
  await w.clock.advance(800)
  await w.clock.settle()
  const place = await placeIn()
  expect(place).toBeDefined()
  expect(place?.props.color).toBe(RED)
  await pane.unmount()
  expectNothingTitled(w)
  __taskTest.reset()
  __paneTest.reset()
})

test('observe only: a call whose reach can never be worked out still runs and returns; a turn whose session id never comes still starts and ends', async ($, on) => {
  __taskTest.reset()
  __paneTest.reset()
  let hanging: 'cwd' | 'id' | undefined
  const w = world(on, {}, { window: 1_000_000 }, { hang: what => what === hanging })
  await startLive($, on, w)
  hanging = 'cwd'
  let isBack = false
  const call = $.tool.call({ tool: GMAIL, query: 'renewal' } as never).then(out => {
    isBack = true
    return out
  })
  await w.clock.advance(50)
  await w.clock.settle()
  expect(isBack).toBe(true)
  expect(((await call) as { text?: string }).text).toBe(mailResult)
  hanging = 'id'
  let isStarted = false
  void $.turn.start({ text: 'again', turnId: 'turn-2' }).then(() => {
    isStarted = true
  })
  await w.clock.advance(50)
  await w.clock.settle()
  expect(isStarted).toBe(true)
  hanging = undefined
  __taskTest.reset()
  __paneTest.reset()
})

test('subagents: their calls are the task\'s and are drawn; only the main loop\'s end rests the shelf; an interrupted main turn stops the reach at once', async ($, on) => {
  __taskTest.reset()
  __paneTest.reset()
  const never = new Promise<void>(() => undefined)
  const w = world(on, {}, { window: 1_000_000 }, { gate: tool => (tool === GMAIL ? never : undefined) })
  const { pane, alts } = await startLive($, on, w)
  const shelf = async (): Promise<string> => String((await pane.findAll({ type: 'Svg' })).find(svg => svg.props.alt === SHELF_ALT && String(svg.props.source).includes('@keyframes tr'))?.props.source ?? '')
  // A subagent's turn ends while the main turn runs: the segment still travels.
  await $.turn.start({ text: '', turnId: 'turn-a', agentId: 'agent-1' })
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 'turn-a', reason: 'answer', agentId: 'agent-1' } as never)
  await w.clock.advance(200)
  await w.clock.settle()
  // Untouched: the main turn's first thinking, no segment stopping and fading.
  expect(await shelf()).toBe(shelfSvg(stageOf(geometryOf(deskBody(PANE_PROPS.bodyColumns).width).CW), true))
  // A subagent's call reaches, drawn on the one line.
  void $.tool.call({ tool: GMAIL, query: 'renewal', agentId: 'agent-1' } as never)
  await w.clock.advance(200)
  await w.clock.settle()
  expect(await alts()).toContain('Reaching')
  // The person interrupts: the call will never come back, and the line no longer says it is reaching.
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: true, turnId: 'turn-1', reason: 'aborted' })
  await w.clock.advance(300)
  await w.clock.settle()
  expect(await alts()).not.toContain('Reaching')
  expect(await alts()).toContain('Idle')
  await pane.unmount()
  __taskTest.reset()
  __paneTest.reset()
})

test('the first thinking segment is drawn for the pane\'s own width', async ($, on) => {
  __taskTest.reset()
  __paneTest.reset()
  const w = world(on, {}, { window: 1_000_000 })
  const { pane } = await startLive($, on, w)
  const shelf = String((await pane.findAll({ type: 'Svg' })).find(svg => svg.props.alt === SHELF_ALT && String(svg.props.source).includes('@keyframes tr'))?.props.source ?? '')
  expect(shelf).toBe(shelfSvg(stageOf(geometryOf(deskBody(PANE_PROPS.bodyColumns).width).CW), true))
  await pane.unmount()
  __taskTest.reset()
  __paneTest.reset()
})
