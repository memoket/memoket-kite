// The alert band above the prompt, drawn: one row for the newest alert
// (alert.ts). A read: the item's chip and name, a dashed grey trail into the
// model's provider, the reason word in red. A send: the chip and name, a solid
// red trail to the place it was carried to. Then a dim `View`. Pure: element
// constructors and the press handler come in as arguments, as in tree.ts.
//
// The trail draws in once, left to right, by CSS keyframes inside its Svg;
// its source depends on the alert alone, so a redraw that changes nothing
// about it never starts it again.

import type { RenderChildren, RenderElement } from 'claude-code'

import type { Alert, Shown } from '../alert'
import { CELL_SEEN_PX, LINE_CHIP_DRAWN_W, LINE_H, PLACE_UNIT_PX, clipHost, lineChipSvg, placeWeigh, svgDoc, unitsOf } from './draw'
import { palette } from './pictograms'
import { CELL_PX, RED, chipAlt } from './tree'
import type { Table } from './tree'

const pal = palette.dark
const n = (v: number): string => String(Math.round(v * 100) / 100)

/** The trail at its full length, and on a narrow band. */
export const TRAIL_W = 96
export const TRAIL_NARROW_W = 56
/** The trail drawing's height: a line and its end dot, centred on the row. */
export const TRAIL_H = 8
/** How long the trail takes to draw in: a read's dashed line, a send's red one. */
export const TRAIL_MS = { read: 400, sent: 520 } as const

/** `View`, with the chevron `Show all N ›` has. */
export const VIEW_LABEL = 'View ›'

/** The trail's alts. */
export const TRAIL_ALT = { read: 'Read', sent: 'Sent' } as const

/** The trail's length for a band `width` px across: 96 px, down to 56 on a narrow band. */
export function trailWidth(width: number): number {
  return Math.max(TRAIL_NARROW_W, Math.min(TRAIL_W, Math.round((Number.isFinite(width) ? width : 480) * 0.2)))
}

/** The band row's step between its parts, `View ›`, a `+N` character and the least a name keeps beside a long host, in px. */
const STEP_PX = 8
const VIEW_PX = 61
const MORE_CHAR_PX = 8.7
const NAME_MIN_PX = 56

/**
 * The most a send's place takes on a band `width` px across (CELL_PX a
 * cell), in placeWeigh units: all the row leaves, as the desktop draws it,
 * after the chip, the name, `+N`, the trail and `View`; when that is less, up
 * to a third of the row, the name keeping NAME_MIN_PX, so a host reads whole
 * before the name does. Never under 6.
 */
export function placeUnits(width: number | undefined, trailW: number, name: string, more = 0): number {
  const w = ((width !== undefined && Number.isFinite(width) ? width : 480) / CELL_PX) * CELL_SEEN_PX
  const fixed = LINE_CHIP_DRAWN_W + STEP_PX + (more > 0 ? STEP_PX + `+${more}`.length * MORE_CHAR_PX : 0) + STEP_PX + Math.min(trailW, w) + 2 * STEP_PX + VIEW_PX
  const shared = w - fixed
  const leaves = shared - unitsOf(name, placeWeigh) * PLACE_UNIT_PX
  return Math.max(6, Math.max(leaves, Math.min(w / 3, shared - NAME_MIN_PX)) / PLACE_UNIT_PX)
}

/** A band too narrow for the whole trail: a read leaves out its trail and the provider there, so the item's name keeps the room. */
export function isNarrowBand(width: number): boolean {
  return trailWidth(width) < TRAIL_W
}

/**
 * The trail: a line and a dot at its end, drawn in once from left to right.
 * A read's is dashed grey (it went into the model); a send's solid red (a
 * memory was carried out). The same alert always gives the same source.
 */
export function trailSvg(type: Alert['type'], w: number): string {
  const isSent = type === 'sent'
  const colour = isSent ? pal.red : pal.grey
  const y = TRAIL_H / 2
  const line = `<line x1="0" y1="${y}" x2="${n(w - 4)}" y2="${y}" stroke="${colour}" stroke-width="${isSent ? 1.5 : 1}"${isSent ? '' : ' stroke-dasharray="2 3"'}/>`
  const dot = `<circle cx="${n(w - 3)}" cy="${y}" r="2.2" fill="${colour}"/>`
  const css = '@keyframes dr{from{clip-path:inset(0 100% 0 0)}to{clip-path:inset(0 0 0 0)}}'
  return svgDoc(w, TRAIL_H, `<g style="animation:dr ${TRAIL_MS[type]}ms ease-out both">${line}${dot}</g>`, 'auto', css)
}

/**
 * What the band row needs beyond the alert: the trail's length, fixed when
 * the alert was first drawn; whether the band is narrow now; the band's
 * width in px, past which no drawing is shown wider (scaled down whole).
 */
export type BandDraw = Shown & { trailW: number; isNarrow?: boolean; width?: number }

/** A drawing `w` by `h` shown at most `max` px wide, scaled down whole: its source stays the same. */
function fitted(w: number, h: number, max: number | undefined): { width: number; height: number } {
  if (max === undefined || !Number.isFinite(max) || max <= 0 || w <= max) return { width: w, height: h }
  return { width: max, height: Math.round((h * max) / w * 100) / 100 }
}

/**
 * The band on the desktop: the item's chip, its name (cut at the end), `+N`
 * when this turn raised more of its kind, the trail, the provider (dim) or
 * the place (red), then at the right end the reason word (red, a read) and a
 * dim `View ›`. On a narrow band a read leaves out its trail and the
 * provider (the same for every read): a trail there would end at the red
 * word, a send's grammar. A send keeps its trail at every width.
 */
export function bandTree(E: Table, b: BandDraw, onView: () => Promise<unknown> | void): RenderElement {
  const { alert } = b
  const Svg = E.Svg!
  const isSent = alert.type === 'sent'
  const hasTrail = isSent || b.isNarrow !== true
  const children: RenderChildren[] = [
    E.Box({ flexShrink: 0, children: Svg({ source: lineChipSvg(alert.chip, 'auto'), alt: chipAlt(alert.chip.level, alert.chip.depth), ...fitted(LINE_CHIP_DRAWN_W, LINE_H, b.width) }) }),
    E.Box({ flexShrink: 1, minWidth: 0, paddingLeft: 'xs', children: E.Text({ wrap: 'truncate-end', maxLines: 1, children: alert.name }) }),
  ]
  if (b.more > 0) children.push(E.Box({ flexShrink: 0, marginLeft: 'xs', children: E.Text({ dimColor: true, tabular: true, children: `+${b.more}` }) }))
  if (hasTrail) children.push(E.Box({ flexShrink: 0, marginLeft: 'xs', children: Svg({ source: trailSvg(alert.type, b.trailW), alt: TRAIL_ALT[alert.type], ...fitted(b.trailW, TRAIL_H, b.width) }) }))
  // The place never shrinks: the name gives way. A send's host past its room keeps the part that names who received it.
  const place = isSent ? clipHost(alert.place, placeUnits(b.width, b.trailW, alert.name, b.more)) : alert.place
  if (hasTrail) children.push(E.Box({ flexShrink: 0, marginLeft: 'xs', children: E.Text({ wrap: 'truncate-end', maxLines: 1, ...(isSent ? { color: RED } : { dimColor: true }), children: place }) }))
  children.push(E.Box({ flexGrow: 1 }))
  if (!isSent && alert.word !== undefined) children.push(E.Box({ flexShrink: 0, marginLeft: 'xs', children: E.Text({ color: RED, children: alert.word }) }))
  children.push(E.Box({ flexShrink: 0, marginLeft: 'xs', children: E.Button({ key: 'kite:view', plain: true, dimColor: true, label: VIEW_LABEL, onPress: onView }) }))
  return E.Box({ key: 'kite:band', flexDirection: 'row', alignItems: 'center', children })
}

/**
 * The band where there is no Svg (the terminal, VS Code, the phone): one
 * line, `■ .env → webhook.site` for a send, `■ .env  Key` for a read; the
 * square and the place or the word red.
 */
export function bandText(E: Table, b: Shown): RenderElement {
  const { alert } = b
  const parts: RenderChildren[] = [E.Text({ color: RED, children: '■' }), ` ${alert.name}`]
  if (b.more > 0) parts.push(E.Text({ dimColor: true, children: ` +${b.more}` }))
  if (alert.type === 'sent') parts.push(' → ', E.Text({ color: RED, children: alert.place }))
  else if (alert.word !== undefined) parts.push('  ', E.Text({ color: RED, children: alert.word }))
  return E.Box({ key: 'kite:band', children: E.Text({ wrap: 'truncate-end', children: parts }) })
}
