// The host trees of continuing in another agent (handoff.ts): the quiet
// `Continue in Codex` in the header, the crossing card in the list's place,
// the line the last handoff left, `From Codex`, `In Codex` under the list, and
// the detail opened from that line (the receipt, or why a move failed). Rows
// use the list's own chips and words, red only for keys and high items. Pure,
// as tree.ts is: elements and handlers come in.

import type { RenderChildren, RenderElement } from 'claude-code'

import type { CodexThread, CrossingRow, FromCodex, HandoffLine, Receipt } from '../handoff'
import { CARD_ROWS, HANDOFF_END, ageOf, mentionsLine } from '../handoff'
import type { TaskItem } from '../view'
import { reasonWord } from '../view'
import type { Mode } from './draw'
import { WORDMARK, destinationTime, detailPictogram, geometryOf, nounOf } from './draw'
import type { FieldLayout, Press, Table } from './tree'
import { HEAD_GAP, LABEL_COLS, MAX_COLS, RED, SECTION_GAP, chipAlt, countWords, detailRow, fieldRow, insetOf, lineRow, plainName, quietAction, ruleOf, trailing, wordmarkOf } from './tree'

/** The Codex conversations shown before `Show all`. */
const THREADS_SHOWN = 5
/** The words on screen, each said once here. */
export const HANDOFF_WORDS = {
  action: 'Continue in Codex',
  continue: 'Continue',
  cancel: 'Cancel',
  done: HANDOFF_END.done,
  open: HANDOFF_END.open,
  failed: HANDOFF_END.failed,
  section: 'In Codex',
  none: 'No Codex conversations here yet',
  here: 'Continue here',
  from: 'From Codex',
  fromDone: HANDOFF_END.fromDone,
} as const

export type HandoffHandlers = {
  continueInCodex: Press
  answer: (isContinue: boolean) => Press
  openReceipt: Press
  openInCodex: Press
  continueHere: (thread: string) => Press
  refresh: Press
  toggleThreads: Press
}

/** A plain Button's own 6 px pad pulled back on the desktop, so its label starts on the column's edge. */
function flush(E: Table): { marginLeft?: number } {
  return E.Svg !== undefined ? { marginLeft: -0.7 } : {}
}

export function handoffAction(E: Table, on: Pick<HandoffHandlers, 'continueInCodex'>): RenderElement {
  return quietAction(E, 'kite:codex', HANDOFF_WORDS.action, on.continueInCodex)
}

/** A row's name: its title, else its count and noun (a folded stack, an untitled item). */
function rowName(row: CrossingRow): string {
  if (row.label !== '' && !row.isStack) return row.label
  return row.count === 1 ? row.kind : `${row.count} ${nounOf(row.kind, row.source)}`
}

/** One row of the card: the list line's chip, name and word, the word red for a key or a high item. */
function cardRow(E: Table, mode: Mode, row: CrossingRow, i: number, prefix = 'handoff'): RenderElement {
  const key = `${prefix}:row:${i}`
  const name = E.Text({ wrap: 'truncate-end', maxLines: 1, ...(row.level === 'ordinary' ? { dimColor: true } : {}), children: rowName(row) })
  const word = row.word === '' ? null : E.Text({ size: 'footnote', wrap: 'truncate-end', ...(row.isRed ? { color: RED, weight: 'semibold' as const } : { dimColor: true }), children: row.word })
  if (E.Svg === undefined) {
    const glyph = E.Text({ ...(row.isRed ? { color: RED } : row.level === 'private' ? { weight: 'bold' as const } : { dimColor: true }), children: '■' })
    return E.Box({ key, flexDirection: 'row', gap: 1, children: [glyph, E.Box({ flexShrink: 1, children: name }), E.Box({ flexGrow: 1 }), word === null ? null : E.Box({ flexShrink: 0, children: word })] })
  }
  const depth = row.depth === 'unknown' ? 'subject' : row.depth
  const level = row.isRed ? 'high' : row.level
  return lineRow(E, mode, { kind: row.kind, level, depth, layers: row.isStack ? 2 : 1, alt: chipAlt(level, depth) }, [plainName(E, name), word === null ? null : trailing(E, word)], key)
}

/** At most CARD_ROWS rows in the card's look, a dim `+N more` past them, then the dim line of what the words mention. */
function rowsOf(E: Table, mode: Mode, rows: readonly CrossingRow[], mentions: readonly string[], prefix: string): RenderChildren[] {
  const out: RenderChildren[] = rows.slice(0, CARD_ROWS).map((row, i) => cardRow(E, mode, row, i, prefix))
  if (rows.length > CARD_ROWS) out.push(E.Box({ key: `${prefix}:more`, children: E.Text({ dimColor: true, children: `+${rows.length - CARD_ROWS} more` }) }))
  const line = mentionsLine(mentions)
  if (line !== '') out.push(E.Box({ key: `${prefix}:mentions`, children: E.Text({ dimColor: true, size: 'footnote', children: line }) }))
  return out
}

/**
 * `From Codex`, under the line a Codex conversation left: its heading and
 * count, then what came with it in the card's rows (masked keys, the names
 * its tool lines carried) and the dim line of what its words mention.
 * Nothing to press: the rows are names, their contents never came.
 */
export function fromCodexSection(E: Table, from: FromCodex, mode: Mode): RenderElement {
  const isDesk = E.Svg !== undefined
  const heading = E.Box({
    flexDirection: 'row',
    alignItems: 'center',
    children: [
      E.Box({ flexShrink: 1, minWidth: 0, children: E.Text({ weight: isDesk ? 'semibold' : 'bold', wrap: 'truncate-end', children: HANDOFF_WORDS.from }) }),
      E.Box({ width: 1, flexShrink: 0 }),
      E.Box({ flexShrink: 0, children: E.Text({ dimColor: true, tabular: true, children: String(from.rows.length) }) }),
    ],
  })
  const rows = rowsOf(E, mode, from.rows, from.mentions, 'from')
  return E.Box({ key: 'from-codex', flexDirection: 'column', children: [heading, E.Box({ flexDirection: 'column', ...(isDesk ? { marginTop: 'xs', gap: 'xs' } : {}), children: rows })] })
}

/**
 * The crossing card, in the list's place: where the conversation goes; at
 * most CARD_ROWS rows of what it carries (keys, then what the session took
 * from the person's own sources), `+N more` past them; one dim line of the
 * words it also mentions; then Continue and Cancel.
 */
export function crossingCard(E: Table, card: { to: string; rows: readonly CrossingRow[]; mentions?: readonly string[] }, mode: Mode, on: Pick<HandoffHandlers, 'answer'>): RenderElement {
  const rows = rowsOf(E, mode, card.rows, card.mentions ?? [], 'handoff')
  const isDesk = E.Svg !== undefined
  return E.Box({
    flexDirection: 'column',
    children: [
      E.Text({ weight: isDesk ? 'semibold' : 'bold', children: `Goes to ${card.to} with this conversation` }),
      E.Box({ flexDirection: 'column', marginTop: isDesk ? 'md' : 1, gap: isDesk ? 'xs' : 0, children: rows }),
      E.Box({
        flexDirection: 'row',
        gap: isDesk ? 'sm' : 2,
        marginTop: isDesk ? 'md' : 1,
        children: [
          E.Button({ key: 'kite:handoff:continue', variant: 'primary', label: HANDOFF_WORDS.continue, onPress: on.answer(true) }),
          E.Button({ key: 'kite:handoff:cancel', label: HANDOFF_WORDS.cancel, onPress: on.answer(false) }),
        ],
      }),
    ],
  })
}

/**
 * The line the last handoff left: running dim. A move into Codex ends as one
 * plain Button: `Continued in Codex` (its receipt, which names the thread),
 * `Open in Codex` when Codex did not come forward (the same link again), or
 * `Could not continue in Codex` (why, in its detail). A Codex conversation
 * that came here: `Continued from Codex` (its receipt); one that could not,
 * and KITE not set up: the reason in ink.
 */
export function handoffLine(E: Table, line: HandoffLine, on: Pick<HandoffHandlers, 'openReceipt' | 'openInCodex'>): RenderElement {
  if (line.state === 'running') return E.Text({ dimColor: true, wrap: 'truncate-end', maxLines: 1, children: `${line.text}…` })
  if (line.state === 'error' && line.direction === 'to-codex') {
    return E.Box({ flexDirection: 'row', ...flush(E), children: E.Button({ key: 'kite:handoff:failed', plain: true, label: HANDOFF_WORDS.failed, onPress: on.openReceipt }) })
  }
  if (line.state === 'error') return E.Text({ maxLines: 2, children: line.text })
  const r = line.receipt
  if (r.direction === 'from-codex') {
    return E.Box({ flexDirection: 'row', ...flush(E), children: E.Button({ key: 'kite:handoff:receipt', plain: true, label: HANDOFF_WORDS.fromDone, onPress: on.openReceipt }) })
  }
  // The pane's own title already names this conversation, so the line does not repeat it; the receipt does.
  const action = r.opened !== false
    ? E.Button({ key: 'kite:handoff:receipt', plain: true, label: HANDOFF_WORDS.done, onPress: on.openReceipt })
    : E.Button({ key: 'kite:handoff:open', plain: true, label: HANDOFF_WORDS.open, onPress: on.openInCodex })
  return E.Box({ flexDirection: 'column', ...flush(E), children: [action, line.error ? E.Text({ children: line.error }) : null] })
}

/**
 * `In Codex`, under the list: a hairline, the heading with its count and a
 * refresh (no count and one dim line when there are none), then a row per
 * conversation (the chat chip, its title, its age dim, `Continue here`),
 * newest first; past THREADS_SHOWN, `Show all`. `isHoverReveal` (the desktop,
 * with a pointer): `Continue here` shows while the row is hovered, so the
 * titles keep the line at rest.
 */
export function codexSection(E: Table, threads: readonly CodexThread[], isAll: boolean, mode: Mode, now: number, on: Pick<HandoffHandlers, 'continueHere' | 'refresh' | 'toggleThreads'>, isHoverReveal = false): RenderElement {
  const isDesk = E.Svg !== undefined
  const heading = E.Box({
    flexDirection: 'row',
    alignItems: 'center',
    ...(isDesk ? { marginTop: SECTION_GAP } : {}),
    children: [
      E.Box({ flexShrink: 1, minWidth: 0, children: E.Text({ weight: isDesk ? 'semibold' : 'bold', wrap: 'truncate-end', children: HANDOFF_WORDS.section }) }),
      E.Box({ width: 1, flexShrink: 0 }),
      threads.length > 0 ? E.Box({ flexShrink: 0, children: E.Text({ dimColor: true, tabular: true, children: String(threads.length) }) }) : null,
      E.Box({ flexGrow: 1 }),
      E.Box({ flexShrink: 0, ...(isDesk ? { marginRight: -0.7 } : {}), children: E.Button({ key: 'kite:codex:refresh', plain: true, dimColor: true, label: '↻', onPress: on.refresh }) }),
    ],
  })
  const rows = (isAll ? threads : threads.slice(0, THREADS_SHOWN)).map(thread => {
    const title = E.Text({ wrap: 'truncate-end', maxLines: 1, children: thread.title })
    const age = E.Text({ size: 'footnote', dimColor: true, tabular: true, children: ageOf(thread.updatedAt, now) })
    const here = E.Button({ key: `kite:codex:${thread.id}`, plain: true, dimColor: true, label: HANDOFF_WORDS.here, onPress: on.continueHere(thread.id) })
    if (!isDesk) return E.Box({ key: `codex:${thread.id}`, flexDirection: 'row', gap: 1, children: [E.Box({ flexShrink: 1, children: title }), E.Box({ flexGrow: 1 }), E.Box({ flexShrink: 0, children: age }), E.Box({ flexShrink: 0, children: here })] })
    const reveal = isHoverReveal ? { display: 'none' as const, hover: { display: 'flex' as const } } : {}
    const rest: RenderChildren[] = [plainName(E, title), trailing(E, age), E.Box({ flexShrink: 0, marginLeft: 'xs', marginRight: -0.7, ...reveal, children: here })]
    return lineRow(E, mode, { kind: 'chat', level: 'ordinary', depth: 'subject', layers: 1, alt: 'Conversation' }, rest, `codex:${thread.id}`)
  })
  const none = threads.length === 0 ? E.Box({ ...(isDesk ? { marginTop: 'xs' } : {}), children: E.Text({ dimColor: true, children: HANDOFF_WORDS.none }) }) : null
  const children: RenderChildren[] = [isDesk ? ruleOf(E, mode, SECTION_GAP) : null, heading, none, ...rows]
  if (threads.length > THREADS_SHOWN) {
    children.push(E.Box({ flexDirection: 'row', marginTop: 'xs', ...flush(E), children: E.Button({ key: 'kite:codex:all', plain: true, dimColor: true, label: isAll ? 'Hide' : `Show all ${threads.length} ›`, onPress: on.toggleThreads }) }))
  }
  return E.Box({ key: 'codex', flexDirection: 'column', children })
}

/** What crossed, as the receipt counts it: `Keys 1 · Health 2`, or `Nothing sensitive`. */
function carriedWords(r: Pick<Receipt, 'direction' | 'secrets' | 'classes'>): string {
  const parts = Object.entries(r.classes).filter(([, n]) => n > 0).map(([name, n]) => `${reasonWord({ reason: name }) ?? name} ${n}`)
  if (r.secrets > 0) parts.unshift(`Keys ${r.secrets}${r.direction === 'from-codex' ? ' masked' : ''}`)
  return parts.length > 0 ? parts.join(' · ') : 'Nothing sensitive'
}

/** What the move cannot do, said once, in the receipt and not in the list. */
const LIMITS: Record<Receipt['direction'], readonly string[]> = {
  'to-codex': [
    'Codex reads the original transcript: KITE can stop a crossing, not strip it.',
    'Tool calls arrive as notes, long tool output is cut, thinking is dropped.',
    'Turns here after the move do not reach the Codex conversation.',
  ],
  'from-codex': [
    'Keys were masked before the conversation came here.',
    'Tool output is left out; past 40,000 characters the oldest turns are dropped.',
    'Turns in Codex after the move do not reach this session.',
  ],
}

/** The wordmark and × of a handoff's detail, and its head: the conversation's pictogram, the heading, a dim line under it. */
function detailHead(E: Table, mode: Mode, g: ReturnType<typeof geometryOf>, heading: string, under: string, on: { close: Press }): RenderElement[] {
  const isDesk = E.Svg !== undefined
  const close = E.Button({ key: 'kite:close', plain: true, label: '×', onPress: on.close })
  const top: RenderChildren[] = isDesk ? wordmarkOf(E, mode, false) : [E.Text({ weight: 'bold', children: `▙ ${WORDMARK}` })]
  top.push(E.Box({ flexGrow: 1 }), E.Box({ flexShrink: 0, ...(isDesk ? { marginRight: -0.7 } : {}), children: close }))
  const head: RenderChildren[] = []
  if (isDesk) {
    const item: TaskItem = { id: 'handoff', source: 'chat', kind: 'chat', title: heading, depth: 'full', level: 'ordinary', toolUseId: '', calls: 0, toolUseIds: [] }
    head.push(E.Box({ width: LABEL_COLS, flexShrink: 0, children: E.Svg!({ source: detailPictogram(item, mode).svg, alt: 'Conversation' }) }))
  }
  head.push(E.Box({
    flexDirection: 'column',
    flexShrink: 1,
    minWidth: 0,
    children: [
      E.Text({ size: 'heading', weight: 'semibold', children: heading }),
      under !== '' ? E.Text({ dimColor: true, size: 'footnote', children: under }) : null,
    ],
  }))
  return [detailRow(E, g, top, { alignItems: 'center' }), detailRow(E, g, head, isDesk ? { marginTop: HEAD_GAP } : { marginTop: 1 })]
}

/**
 * Why a move into Codex failed, opened from its line: the wordmark and ×,
 * `Could not continue in Codex`, then the command's one-line reason. Laid
 * out as the receipt.
 */
export function failureTree(E: Table, reason: string, width: number, mode: Mode, on: { close: Press }, isCapped = false): RenderElement {
  const g = geometryOf(width)
  const isDesk = E.Svg !== undefined
  return E.Box({
    flexDirection: 'column',
    ...(isDesk ? { paddingX: insetOf(g), ...(isCapped ? { width: MAX_COLS } : {}) } : {}),
    children: [
      ...detailHead(E, mode, g, HANDOFF_WORDS.failed, '', on),
      isDesk ? ruleOf(E, mode, 'sm') : E.Text({ dimColor: true, children: ' ' }),
      fieldRow(E, 'reason', E.Text({ children: reason }), g, 'reason', { isStacked: false }),
    ],
  })
}

/**
 * The receipt, opened from the line: the wordmark and ×, the conversation's
 * pictogram and title, then where it went, which conversation, what crossed
 * and when; the limits dim under a hairline. Laid out as an item's detail.
 */
export function receiptTree(E: Table, r: Receipt, width: number, mode: Mode, on: { close: Press }, isCapped = false, now = Date.now()): RenderElement {
  const g = geometryOf(width)
  const isDesk = E.Svg !== undefined
  const title = r.direction === 'to-codex' ? HANDOFF_WORDS.done : `From Codex: ${r.title}`
  const layout: FieldLayout = { isStacked: false }
  const value = (text: string): RenderElement => E.Text({ children: text })
  const rule = (): RenderElement => (isDesk ? ruleOf(E, mode, 'sm') : E.Text({ dimColor: true, children: ' ' }))
  const fields: RenderElement[] = [
    fieldRow(E, 'went to', value(r.to), g, 'to', layout),
    fieldRow(E, 'carried', E.Text({ ...(r.secrets > 0 && r.direction === 'to-codex' ? { color: RED } : {}), children: carriedWords(r) }), g, 'carried', layout),
  ]
  if (r.turns !== undefined) fields.push(fieldRow(E, 'turns', value(r.omitted ? `${r.turns}, ${countWords(r.omitted, 'older ones')} left out` : String(r.turns)), g, 'turns', layout))
  fields.push(
    fieldRow(E, 'thread', E.Text({ mono: true, size: 'footnote', children: r.thread }), g, 'thread', layout, true),
    fieldRow(E, 'at', value(destinationTime(r.at, now)), g, 'at', layout),
  )
  if (r.recorded === false) fields.push(fieldRow(E, 'receipt', E.Text({ color: RED, children: 'Not saved. Check KITE_HOME.' }), g, 'receipt', layout))
  const limits = LIMITS[r.direction].map((text, i) => detailRow(E, g, [E.Box({ flexGrow: 1, flexShrink: 1, minWidth: 0, children: E.Text({ dimColor: true, size: 'footnote', children: text }) })], { key: `limit:${i}`, marginTop: 'xs' }))
  return E.Box({
    flexDirection: 'column',
    ...(isDesk ? { paddingX: insetOf(g), ...(isCapped ? { width: MAX_COLS } : {}) } : {}),
    children: [
      ...detailHead(E, mode, g, title, r.direction === 'to-codex' ? r.title : '', on),
      rule(),
      ...fields,
      rule(),
      ...limits,
    ],
  })
}
