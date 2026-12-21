import type { ElementTable, EngineInterface, RenderChildren, RenderElement, RenderInput } from 'claude-code'

import { type Note, questionFor, readCards } from '../cards'
import { sharedMemoryOp } from '../items'
import { maskingNotice } from '../mask'

export const RED = '#E4002B'
type Table = Pick<ElementTable, 'Box' | 'Text'> & Partial<Pick<ElementTable<'desktop'>, 'Svg'>>

function cardElements($: EngineInterface, e: RenderInput<'ToolUse'> | RenderInput<'AbovePrompt'>): Table {
  const E = $.ui.resolve(e)
  return e.surface === 'terminal' ? { Box: E.Box, Text: E.Text } : E
}

function image(E: Table, alt: string, width: number, height: number, body: string, css: string): RenderElement {
  const source = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" fill="none"><style>@media(prefers-reduced-motion:no-preference){${css}}</style>${body}</svg>`
  return E.Box({ flexShrink: 0, children: E.Svg!({ source, alt, width, height }) })
}

function mark(E: Table, note: Note, delay: number, quiet: boolean): RenderElement {
  const held = note.held !== undefined
  const stroke = `stroke="currentColor" stroke-opacity="${quiet ? 0.45 : 0.75}" stroke-width="1.1"`
  let body: string
  if (note.recording) {
    body = held
      ? `<rect x="1" y="3" width="22" height="10" rx="5" fill="${RED}"/>`
      : `<rect x="1.5" y="3.5" width="21" height="9" rx="4.5" ${stroke}/>`
    const scale = held ? 1 : 0.8
    const ink = held ? 'stroke="#fff" stroke-width="1.1"' : stroke
    for (const [i, h] of [3, 6, 2.5, 5, 3.5].entries()) {
      const x = 12 + (i - 2) * 2.6 * scale
      body += `<path d="M${x} ${8 - h * scale / 2}v${h * scale}" ${ink} stroke-linecap="round"/>`
    }
  } else {
    body = held
      ? `<rect x="6" y="1" width="12" height="14" rx="2.5" fill="${RED}"/>`
      : `<rect x="6.5" y="1.5" width="11" height="13" rx="2" ${stroke}/><path d="M9.5 6h5M9.5 9h3.5" ${stroke} stroke-linecap="round"/>`
  }
  const motion = held
    ? `@keyframes land{0%{opacity:0;transform:translateY(-7px)}60%{opacity:1;transform:translateY(1.5px)}100%{transform:translateY(0)}}g{animation:land 320ms cubic-bezier(.3,.7,.3,1) ${delay}ms both}`
    : `@keyframes rise{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:translateY(0)}}g{animation:rise 240ms ease-out ${delay}ms both}`
  return image(E, note.recording ? 'Recording' : 'Note', 24, 16, `<g>${body}</g>`, motion)
}

function mask(E: Table, delay: number): RenderElement {
  return image(E, 'Held', 84, 8, '<rect y="1" width="84" height="6" rx="3" fill="currentColor" fill-opacity=".2"/>',
    `@keyframes close{from{clip-path:inset(0 100% 0 0)}to{clip-path:inset(0 0 0 0)}}rect{animation:close 280ms cubic-bezier(.3,.7,.3,1) ${delay + 200}ms both}`)
}

function line(E: Table, note: Note, index: number, mode: 'quiet' | 'read' | 'ask'): RenderElement {
  const quiet = mode === 'quiet'
  const delay = index * 70
  const kids = [mark(E, note, delay, quiet)]
  const name = mode === 'ask' ? note.writer : note.name
  if (note.held && mode === 'read') kids.push(mask(E, delay))
  else if (name) kids.push(E.Box({ flexShrink: 1, minWidth: 0, children: E.Text({ wrap: 'truncate-end', maxLines: 1, dimColor: quiet && !note.status, children: name }) }))
  if (note.status) kids.push(E.Box({ flexShrink: 0, children: E.Text({ size: 'caption', dimColor: true, maxLines: 1, children: note.status }) }))
  if (!quiet) kids.push(E.Box({ flexGrow: 1 }))
  if (note.writer && mode !== 'ask') {
    kids.push(E.Box({ flexShrink: 1, minWidth: 0, display: 'none', hover: { display: 'flex' }, children: E.Text({ size: 'caption', dimColor: true, wrap: 'truncate-end', maxLines: 1, children: note.writer }) }))
  }
  if (note.held) kids.push(E.Box({ flexShrink: 1, minWidth: 0, marginLeft: 'xs', children: E.Text({ color: RED, weight: 'medium', wrap: 'truncate-end', maxLines: 1, children: note.held }) }))
  return E.Box({ key: `kite:m${index}`, flexDirection: 'row', alignItems: 'center', gap: 'xs', minWidth: 0, children: kids })
}

function textLine(E: Table, notes: Note[], reason?: string): RenderElement {
  const parts: RenderChildren[] = []
  if (reason) parts.push(`Claude asks  ${reason}  `)
  for (const [i, note] of notes.entries()) {
    if (i) parts.push('  ')
    if (note.held !== undefined) {
      parts.push(E.Text({ color: RED, children: `■ ${note.held}` }))
      if (reason && note.writer) parts.push(` ${note.writer}`)
    } else {
      parts.push(`□ ${note.name}`)
      if (note.status) parts.push(E.Text({ dimColor: true, children: ` ${note.status}` }))
    }
  }
  return E.Text({ wrap: 'truncate-end', maxLines: 1, children: parts })
}

function cardTree(E: Table, notes: Note[], { reason, write }: { reason?: string; write?: boolean }): RenderElement {
  const passed = notes.filter(note => note.held === undefined)
  const held = notes.filter(note => note.held !== undefined)
  if (!E.Svg) return textLine(E, [...passed, ...held], reason)
  if (!held.length) return E.Box({
    flexDirection: write ? 'column' : 'row', flexWrap: 'wrap', columnGap: 'md', rowGap: 'xs', paddingBottom: 'xs',
    children: passed.map((note, i) => line(E, note, i, 'quiet')),
  })
  const children: RenderElement[] = []
  if (reason !== undefined) children.push(E.Box({ flexDirection: 'row', gap: 'xs', alignItems: 'center', children: [
    E.Text({ size: 'caption', dimColor: true, children: 'Claude asks' }),
    E.Box({ flexShrink: 1, minWidth: 0, children: E.Text({ size: 'caption', children: reason }) }),
  ] }))
  if (passed.length) children.push(E.Box({ flexDirection: 'column', gap: 'xs', children: passed.map((note, i) => line(E, note, i, 'read')) }))
  children.push(E.Box({ flexDirection: 'column', gap: 'xs', children: held.map((note, i) => line(E, note, i + passed.length, reason === undefined ? 'read' : 'ask')) }))
  return E.Box({ flexDirection: 'column', borderStyle: 'round', gap: 'sm', children })
}

export async function renderCard($: EngineInterface, e: RenderInput<'ToolUse'>, row: RenderElement): Promise<RenderElement> {
  try {
    const notice = maskingNotice(e.requestId)
    const op = sharedMemoryOp(e.props.tool)
    const write = op === 'store' || op === 'forget'
    const notes = op ? await readCards($, e.requestId, write) : undefined
    if (!notes?.length && !notice) return row
    const E = cardElements($, e)
    const children = [row]
    if (notes?.length) children.push(cardTree(E, notes, { write }))
    if (notice) children.push(E.Text({ dimColor: true, wrap: 'truncate-end', maxLines: 1, children: notice }))
    return E.Box({ flexDirection: 'column', children })
  } catch {}
  return row
}

export async function renderQuestion($: EngineInterface, e: RenderInput<'AbovePrompt'>, pass: () => Promise<RenderElement>): Promise<RenderElement> {
  try {
    const ask = questionFor(await $.session.id(), e.props.hasSurvey)
    if (ask) return cardTree(cardElements($, e), ask.notes, { reason: ask.reason })
  } catch {}
  return pass()
}
