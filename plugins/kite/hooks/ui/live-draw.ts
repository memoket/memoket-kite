// The live line's drawings and its host tree: one list line that is still
// happening, directly under the pane's header. Its head is the list's
// own 26 x 24 chip drawing, its name 32 px in, its reason word at the right
// edge, and under it a hairline (the shelf) as wide as every other rule.
// Pure: live.ts decides what is drawn and when; this file only draws.
//
// Only drawings move (CSS keyframes inside each Svg); host words change at
// once. Every drawing carries the one before it as a ghost that continues
// from the phase it had reached and leaves (fades or sinks), so a change of
// source never pops. The shared keyframes are the same in every row drawing,
// so two drawings differ only by their inline delays.

import type { RenderChildren, RenderElement } from 'claude-code'

import type { ItemLevel } from '../model'
import { LINE_CHIP_DRAWN_W, LINE_H, LINE_MARK_MAX, STRETCH_W, svgDoc } from './draw'
import { chip, chipWidth, naturalHeight, palette, pictogram } from './pictograms'
import type { Depth, Kind } from './pictograms'
import { RED } from './tree'
import type { Table } from './tree'

const pal = palette.dark
const n = (v: number): string => String(Math.round(v * 100) / 100)

/** The list's line height. */
export const RH = LINE_H
/** The list's chip drawing: with the name's xs pad, names start at 32 px. */
export const RW = LINE_CHIP_DRAWN_W
/** The travelling segment's length. */
const SEG = 24

export type Exit = 'fade' | 'sink'
export type Enter = 'fade' | 'wipe' | 'fill' | 'rise'
export const EXIT: Record<Exit, number> = { fade: 180, sink: 240 }
export const ENTER: Record<Enter, number> = { fade: 150, wipe: 200, fill: 250, rise: 260 }
const ENTER_STYLE: Record<Enter, [string, string]> = { fade: ['fi', 'linear'], wipe: ['wl', 'ease-out'], fill: ['wu', 'cubic-bezier(.2,.7,.2,1)'], rise: ['ri', 'cubic-bezier(.15,.8,.25,1)'] }
/** A sent message's flight along its lane. */
export const FLIGHT = 520

function drawLoop(i: number): string {
  const a = i * 13
  return `@keyframes d${i}{0%,${a}%{transform:scaleX(0);opacity:1}${a + 17}%,78%{transform:scaleX(1);opacity:1}92%,100%{transform:scaleX(1);opacity:0}}`
}

const ROW_CSS =
  `@keyframes fi{from{opacity:0}to{opacity:1}}@keyframes fo{from{opacity:1}to{opacity:0}}` +
  `@keyframes ri{from{transform:translateY(${RH + 1}px)}to{transform:translateY(0)}}` +
  `@keyframes si{from{transform:translateY(0)}to{transform:translateY(${RH + 1}px)}}` +
  // A private landing is drawn across; a high one rises from the foot of the mark.
  `@keyframes wl{from{clip-path:inset(0 100% 0 0)}to{clip-path:inset(0 0 0 0)}}` +
  `@keyframes wu{from{clip-path:inset(100% 0 0 0)}to{clip-path:inset(0 0 0 0)}}` +
  drawLoop(0) + drawLoop(1) + drawLoop(2) +
  `@keyframes by{from{transform:scaleY(.22)}to{transform:scaleY(1)}}` +
  `@keyframes fl{0%,12%{transform:scaleY(1)}44%,62%{transform:scaleY(-.5)}94%,100%{transform:scaleY(1)}}` +
  `@keyframes nu{from{transform:translateX(0)}to{transform:translateX(2.5px)}}`
const TICK_CSS =
  `@keyframes fi{from{opacity:0}to{opacity:1}}@keyframes fo{from{opacity:1}to{opacity:0}}` +
  `@keyframes gx{from{transform:scaleX(0)}to{transform:scaleX(1)}}` +
  `@keyframes wk{0%{transform:scaleX(0);opacity:1}45%,70%{transform:scaleX(1);opacity:1}100%{transform:scaleX(1);opacity:0}}`

// ------------------------------------------------------------ the stage

/** What depends on the content's width: the send's stage and the shelf's pace. Made at a state change, kept until the next. */
export type Stage = {
  /** The send's stage: the message and its lane. */
  sw: number
  chatW: number
  fly: number
  sendCss: string
  /** STRETCH_W over the content width: the shelf is drawn that much wider than it shows. */
  k: number
  /** One pass of the segment, at about 70 px a second at any width. */
  travel: number
  shelfCss: string
  laneY: number
}

export function stageOf(cw: number): Stage {
  const width = Number.isFinite(cw) && cw > 0 ? cw : 320
  const sw = Math.round(width * 0.45)
  const chatW = chipWidth('chat')
  const fly = sw - 1 - chatW
  const k = STRETCH_W / width
  return {
    sw,
    chatW,
    fly,
    sendCss: `@keyframes go{0%{transform:translateX(0);animation-timing-function:ease-out}18%{transform:translateX(-3px);animation-timing-function:cubic-bezier(.3,.6,.15,1)}100%{transform:translateX(${n(fly)}px)}}@keyframes tl{0%,18%{transform:scaleX(0);animation-timing-function:cubic-bezier(.3,.6,.15,1)}100%{transform:scaleX(1)}}`,
    k,
    travel: Math.round(((width + SEG) / 70) * 1000),
    shelfCss: `@keyframes fi{from{opacity:0}to{opacity:1}}@keyframes fo{from{opacity:1}to{opacity:0}}@keyframes tr{from{transform:translateX(${n(-SEG * k)}px)}to{transform:translateX(${STRETCH_W}px)}}`,
    laneY: (RH - 16) / 2 + 1 + (15 * 0.76) / 2,
  }
}

// ------------------------------------------------------------ the row's drawings

/** A drawing that continues from `phase` ms into its own motion. */
export type Own = (phase: number) => string

/** A 16 px mark fragment placed as lineChipSvg places it: centred on the line, scaled whole when wider than 24 px. */
function stand(inner: string, w: number): string {
  const sc = w > LINE_MARK_MAX ? LINE_MARK_MAX / w : 1
  return `<g transform="translate(0 ${n((RH - 16 * sc) / 2)}) scale(${n(sc)})">${inner}</g>`
}

function rule(x: number, y: number, w: number, i: number, colour: string, phase: number): string {
  return `<rect x="${n(x)}" y="${n(y)}" width="${n(w)}" height="1" fill="${colour}" style="transform-box:fill-box;transform-origin:0 50%;animation:d${i} 1400ms linear ${-phase}ms infinite"/>`
}

/** A store being reached: its outline dashed (nothing known yet), its inner marks at work. */
export function reaching(kind: Kind): Own {
  const w = chipWidth(kind)
  const outline = chip(kind, 'ordinary', 'name', 'dark', 0, 0)
  return phase => {
    let s: string
    if (kind === 'mail') {
      s =
        `<rect x=".5" y="3.5" width="19" height="12" fill="${pal.ground}" stroke="${pal.grey}" stroke-width="1" stroke-dasharray="2 2"/>` +
        `<polyline points=".5,3.5 10,10.6 19.5,3.5" fill="none" stroke="${pal.grey}" stroke-width="1" style="transform-box:fill-box;transform-origin:50% 0;animation:fl 1200ms ease-in-out ${-phase}ms infinite"/>`
    } else if (kind === 'recording') {
      const hs = [5, 9, 6, 10, 7, 4]
      const ds = [460, 640, 540, 720, 500, 600]
      s = outline
      hs.forEach((h, i) => {
        s += `<rect x="${n(3.5 + i * 3)}" y="${n(8 - h / 2)}" width="1.5" height="${h}" fill="${pal.grey}" style="transform-box:fill-box;transform-origin:50% 50%;animation:by ${ds[i]}ms ease-in-out ${-phase - i * 170}ms infinite alternate"/>`
      })
    } else if (kind === 'key') {
      s = `<g style="animation:nu 620ms ease-in-out ${-phase}ms infinite alternate">${outline}</g>`
    } else if (kind === 'event') {
      s = outline + rule(1.5, 6, 12, 0, pal.grey, phase) + rule(3.5, 9, 8, 1, pal.grey, phase) + rule(3.5, 12, 5, 2, pal.grey, phase)
    } else if (kind === 'folder') {
      s = outline + rule(2.5, 8, 15, 0, pal.grey, phase) + rule(2.5, 11.5, 9, 1, pal.grey, phase)
    } else if (kind === 'chat') {
      s = outline + rule(3.5, 5, 11, 0, pal.grey, phase) + rule(3.5, 8, 6.5, 1, pal.grey, phase)
    } else {
      s = outline + rule(3, 7.5, 3.6, 0, pal.grey, phase) + rule(3, 10.5, 6, 1, pal.grey, phase) + rule(3, 13.5, 6, 2, pal.grey, phase)
    }
    return stand(s, w)
  }
}

/** What a landing is drawn as: a kind, its level and depth, one sheet or a stack. */
export type Mark = { kind: Kind; level: ItemLevel; depth: Depth; isStack: boolean }

const chipDepth = (m: Mark): Depth => (m.kind === 'mail' && m.depth !== 'name' ? 'subject' : m.depth)

/** What came back: the list's own chip (draw.ts markFragment), a two-sheet stack for several. */
export function landed(m: Mark): Own {
  if (!m.isStack) {
    const s = stand(chip(m.kind, m.level, m.depth, 'dark', 0, 0), chipWidth(m.kind))
    return () => s
  }
  const w = chipWidth(m.kind) + 3
  const h = Math.min(16, naturalHeight(m.kind, w, chipDepth(m), 2))
  const s = stand(pictogram(m.kind, { level: m.level, depth: chipDepth(m), theme: 'dark', x: 0, y: 16 - h, w, h, layers: 2 }), w)
  return () => s
}

function lane(g: Stage, style: string): string {
  return `<line x1="${n(g.chatW + 5)}" y1="${n(g.laneY)}" x2="${n(g.sw - 1)}" y2="${n(g.laneY)}" stroke="${pal.slot}" stroke-width="1" stroke-dasharray="2 3" style="${style}"/>`
}

/** A message being written: the balloon at work, its lane to the place faint ahead of it. */
export function composing(g: Stage): Own {
  const balloon = reaching('chat')
  return phase => lane(g, `animation:fi 300ms ease-out ${260 - phase}ms both`) + balloon(phase)
}

/** The message leaves: a step back, then along its lane to the place, a red trail behind it when it carried a memory. */
export function launching(g: Stage, isCarried: boolean): Own {
  const trail = isCarried ? pal.red : pal.greyText
  return phase =>
    lane(g, `animation:fo 260ms linear ${200 - phase}ms both`) +
    `<rect x="1" y="${n(g.laneY - 0.75)}" width="${n(g.fly + g.chatW / 2 - 1)}" height="1.5" fill="${trail}" style="transform-box:fill-box;transform-origin:0 50%;animation:tl ${FLIGHT}ms linear ${-phase}ms both"/>` +
    `<g style="animation:go ${FLIGHT}ms linear ${-phase}ms both"><g style="animation:fi 140ms linear ${-phase}ms both">${stand(chip('chat', 'private', 'excerpt', 'dark', 0, 0), g.chatW)}</g></g>`
}

export const nothing: Own = () => ''

// ------------------------------------------------------------ the row's state

/** One drawing's state: its own content, and the one before it, which leaves as a ghost. */
export type Row = {
  own: Own
  w: number
  /** When it was drawn. */
  at: number
  alt: string
  enter?: Enter
  exit?: Exit
  /** How long its entrance waits for what is still leaving. */
  delay: number
  prev?: Row
  /** From the drawing before it to this one. */
  gap: number
}

export function renderRow(st: Row, phase: number): string {
  let s = ''
  if (st.prev && st.exit && phase < EXIT[st.exit] + 20) {
    const name = st.exit === 'sink' ? 'si' : 'fo'
    const timing = st.exit === 'sink' ? 'cubic-bezier(.5,0,.85,.45)' : 'linear'
    s += `<g style="animation:${name} ${EXIT[st.exit]}ms ${timing} ${-phase}ms both">${renderRow(st.prev, st.gap + phase)}</g>`
  }
  const own = st.own(phase)
  if (own !== '') {
    if (st.enter) {
      const [name, timing] = ENTER_STYLE[st.enter]
      s += `<g style="animation:${name} ${ENTER[st.enter]}ms ${timing} ${st.delay - phase}ms both">${own}</g>`
    } else s += own
  }
  return s
}

/** The row's Svg document, drawn the moment it changes. */
export function rowSvg(row: Row, g: Stage): string {
  return svgDoc(row.w, RH, renderRow(row, 0), 'auto', ROW_CSS + (row.w === RW ? '' : g.sendCss))
}

/** The row before anything was drawn. */
export function idleRow(at: number): Row {
  return { own: nothing, w: RW, at, alt: 'Idle', delay: 0, gap: 0 }
}

// ------------------------------------------------------------ the shelf

const SHELF_LINE = `<rect x="0" y="0" width="${STRETCH_W}" height="1" fill="${pal.shelf}"/>`

function travelling(g: Stage, phase: number): string {
  return `<g style="animation:fi 400ms linear ${-phase}ms both"><rect x="0" y="0" width="${n(SEG * g.k)}" height="1" fill="${pal.greyText}" style="animation:tr ${g.travel}ms linear ${-phase}ms infinite"/></g>`
}

/**
 * The shelf: the plugin's own stretched hairline, drawn STRETCH_W wide and
 * fitted to the content by the surface. `travels`: one short segment goes
 * along it (thinking). `leaving`: the phase a segment that stops had
 * reached; it fades from there.
 */
export function shelfSvg(g: Stage, travels: boolean, leaving?: number): string {
  const ghost = leaving === undefined ? '' : `<g style="animation:fo 260ms linear both">${travelling(g, leaving)}</g>`
  return svgDoc(STRETCH_W, 1, SHELF_LINE + ghost + (travels ? travelling(g, 0) : ''), 'auto', g.shelfCss, true)
}

// ------------------------------------------------------------ a burst's slots

const TICK = 8
const TICK_STEP = 11
const LEVEL_FILL: Record<ItemLevel, string> = { high: pal.red, private: pal.ink, ordinary: pal.grey }

/** A folded burst's slots: one per item of the result, filled in the list's level colours as each call lands. */
export type Ticks = { slots: number; filled: ItemLevel[] }

export function ticksWidth(tk: Ticks): number {
  return tk.slots * TICK_STEP - (TICK_STEP - TICK)
}

function tickAt(i: number, fill: string, style?: string): string {
  return `<rect x="${i * TICK_STEP}" y="${RH / 2 - 1}" width="${TICK}" height="2" fill="${fill}"${style ? ` style="transform-box:fill-box;transform-origin:0 50%;${style}"` : ''}/>`
}

/** `fresh` slots fill now; slot `working` is at work (a call runs); `wasWorking` fades out under a fill. */
export function ticksSvg(tk: Ticks, how: { fresh?: number; working?: boolean; wasWorking?: boolean; wrap?: 'fi' | 'fo' }): string {
  let s = ''
  for (let i = 0; i < tk.slots; i++) s += tickAt(i, pal.shelf)
  tk.filled.forEach((level, i) => {
    const isFresh = how.fresh !== undefined && how.fresh > 0 && i >= tk.filled.length - how.fresh
    if (isFresh && how.wasWorking) s += `<g style="animation:fo 150ms linear both">${tickAt(i, pal.greyText)}</g>`
    s += tickAt(i, LEVEL_FILL[level], isFresh ? 'animation:gx 220ms cubic-bezier(.2,.7,.2,1) both' : '')
  })
  if (how.working && tk.filled.length < tk.slots) s += tickAt(tk.filled.length, pal.greyText, 'animation:wk 900ms ease-in-out infinite')
  if (how.wrap) s = `<g style="animation:${how.wrap} 200ms linear both">${s}</g>`
  return svgDoc(ticksWidth(tk), RH, s, 'auto', TICK_CSS)
}

// ------------------------------------------------------------ the host tree

/** What stands beside the drawing: a name (or a place it was sent to), a note after it, the reason word, a burst's slots. */
export type Words = {
  name?: string
  isDim?: boolean
  more?: string
  tag?: string
  ticks?: { src: string; w: number }
  place?: string
  isSent?: boolean
}

/** The line as the pane draws it: every source made at the last state change, unchanged until the next. */
export type LiveView = {
  rowSrc: string
  rowAlt: string
  rowW: number
  shelfSrc: string
  words: Words | null
  /** The thing has joined the list: its name stays, dim, until its mark is gone. */
  isLeaving: boolean
}

/** The live line's Svg alts. */
export const SHELF_ALT = 'Divider'
export const TICKS_ALT = 'Opened'

function rest(E: Table, words: Words | null, isLeaving: boolean): RenderElement[] {
  if (words === null) return [E.Box({ flexGrow: 1, flexShrink: 1, minWidth: 0, paddingLeft: 'xs', children: null })]
  const w = words
  if (w.place !== undefined) {
    const place = w.isSent ? E.Text({ color: RED, weight: 'semibold', children: w.place }) : w.place
    return [E.Box({ flexGrow: 1, flexShrink: 1, minWidth: 0, paddingLeft: 'xs', children: E.Text({ wrap: 'truncate-end', maxLines: 1, ...(w.isSent ? {} : { dimColor: true }), children: [place, '  ', E.Text({ size: 'footnote', dimColor: true, children: w.more ?? '' })] }) })]
  }
  const isDim = w.isDim === true || isLeaving
  const children: RenderChildren = w.more ? [w.name ?? '', '  ', E.Text({ size: 'footnote', children: w.more })] : (w.name ?? '')
  const name = E.Text({ wrap: 'truncate-end', maxLines: 1, ...(isDim ? { dimColor: true } : {}), children })
  const out: RenderElement[] = []
  if (w.ticks) {
    out.push(E.Box({ flexShrink: 1, minWidth: 0, paddingLeft: 'xs', children: name }))
    out.push(E.Box({ flexShrink: 0, marginLeft: 'xs', children: E.Svg!({ source: w.ticks.src, alt: TICKS_ALT, width: w.ticks.w, height: RH }) }))
    out.push(E.Box({ flexGrow: 1 }))
  } else out.push(E.Box({ flexGrow: 1, flexShrink: 1, minWidth: 0, paddingLeft: 'xs', children: name }))
  // The reason word where the list puts it: the trailing column, footnote, red, semibold.
  if (w.tag && !isLeaving) out.push(E.Box({ flexShrink: 0, marginLeft: 'xs', children: E.Text({ size: 'footnote', color: RED, weight: 'semibold', children: w.tag }) }))
  return out
}

/** The live line: the drawing and its words on one list line, the shelf under it. */
export function liveTree(E: Table, v: LiveView): RenderElement {
  const Svg = E.Svg!
  return E.Box({
    key: 'live',
    flexDirection: 'column',
    marginTop: 'sm',
    children: [
      E.Box({
        flexDirection: 'row',
        alignItems: 'center',
        children: [E.Box({ flexShrink: 0, children: Svg({ source: v.rowSrc, alt: v.rowAlt, width: v.rowW, height: RH }) }), ...rest(E, v.words, v.isLeaving)],
      }),
      E.Box({ children: Svg({ source: v.shelfSrc, alt: SHELF_ALT, width: STRETCH_W, height: 1 }) }),
    ],
  })
}
