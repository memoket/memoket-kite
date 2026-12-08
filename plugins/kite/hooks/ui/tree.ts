// The host trees of the KITE pane and chip: what draw.ts drew, placed among
// the host's own Box, Text and Button. Pure: element constructors and press
// handlers come in as arguments, so the same code builds the tree in the
// mod and in a preview. Written as plain calls (`E.Box({...})`), which is
// what JSX compiles to.

import type { BoxProps, ButtonProps, ElementChildren, MarkdownProps, RenderChildren, RenderElement, SvgProps, TextProps } from 'claude-code'

import type { ChipMark, ContextFill } from '../../types'
import type { ItemLevel } from '../model'
import { NO_KEY_VALUE, detailLocation, provenanceWords } from '../items'
import { newestDestinations, type TaskItem } from '../view'
import type { Delivery, Geometry, Glyph, ListGroup, ListLine, Mode, PaneModel, Route, RoutePlace, RouteSource, Stats, Tag } from './draw'
import {
  CELL_SEEN_PX,
  CONTEXT_NARROW_CW,
  GLYPH_W,
  LINE_CHIP_DRAWN_W,
  LINE_H,
  PLACE_UNIT_PX,
  ROUTE_PITCH,
  ROUTE_TIGHT_CW,
  SLOT_KIND,
  SOURCE_NAMES,
  STRETCH_W,
  WORDMARK,
  chipGlyphs,
  chipSvg,
  clipHost,
  clipUnits,
  contextBarSvg,
  contextWords,
  detailPictogram,
  destinationTime,
  geometryOf,
  glyphSvg,
  hairlineSvg,
  isHostWord,
  keepsDomain,
  lineChipSvg,
  memberOrigin,
  nounOf,
  openRoute,
  routeSlices,
  routeWidth,
} from './draw'

export { ROUTE_TIGHT_CW }

/** The elements a tree is built from; `Svg` absent where the surface has none (the terminal). */
export type Table = {
  Box: (props: BoxProps & ElementChildren) => RenderElement
  Text: (props: TextProps & ElementChildren) => RenderElement
  Button: (props: ButtonProps & ElementChildren) => RenderElement
  Svg?: (props: SvgProps & ElementChildren) => RenderElement
  /** The host's own markdown block, drawn as a reply's text is: a note or a .md file reads as a document, not as source. */
  Markdown?: (props: MarkdownProps) => RenderElement
}

/**
 * The narrowest a character cell is, in CSS px. A Box number across is a
 * cell (`ch`) on the desktop, which measures 8.4 px in its own face and 8.8
 * in the system one, never less than this: `bodyColumns` times it is never
 * wider than the body, so a drawing made for it always fits. The pane's
 * rows never rely on it: they take the host's own padding steps and stretch.
 */
export const CELL_PX = 8
/**
 * The widest the pane's column runs, in cells (about 600 px in the host's
 * face): past it, on a wide or full screen pane, the lines would carry their
 * tags a screen away from their names.
 */
export const MAX_COLS = 70

/** The one signal colour, for host text (a raw colour: a hook cannot tell light from dark). */
export const RED = '#E4002B'

/**
 * The drawing's own size, from its `<svg width height>`. Handed to the
 * surface as props, so the desktop draws it 1:1: without them it scales an
 * image to its slot.
 */
export function svgSizeOf(source: string): { width?: number; height?: number } {
  const tag = /<svg\b[^>]*>/.exec(source)?.[0] ?? ''
  const width = Number(/\swidth="([0-9.]+)"/.exec(tag)?.[1])
  const height = Number(/\sheight="([0-9.]+)"/.exec(tag)?.[1])
  return {
    ...(Number.isFinite(width) && width > 0 ? { width } : {}),
    ...(Number.isFinite(height) && height > 0 ? { height } : {}),
  }
}

/**
 * The surface's Svg, every drawing pinned to its own size. One wider than
 * `maxWidth` (the body) is given that width and a height in proportion: the
 * desktop caps the width alone, and a pinned height would letterbox it.
 * Size props given with the drawing win: a stretched one (a rule) names its
 * own 4096 px, for the surface to fit to the content.
 */
export function sizedSvg(Svg: NonNullable<Table['Svg']>, maxWidth?: number): NonNullable<Table['Svg']> {
  return props => {
    const own = svgSizeOf(props.source)
    if (maxWidth === undefined || !(maxWidth > 0) || own.width === undefined || own.width <= maxWidth) return Svg({ ...own, ...props })
    const scale = maxWidth / own.width
    return Svg({ width: maxWidth, ...(own.height !== undefined ? { height: Math.round(own.height * scale * 100) / 100 } : {}), ...props })
  }
}

/** Cells for a px length, at the narrowest cell: the terminal's widths. */
export function cells(px: number): number {
  return Math.max(0, Math.round(px / CELL_PX))
}

/**
 * The pane's side inset as the host's own padding step, the same px as the
 * drawings' M: `lg` (16 px) on a narrow body, `xl` (24 px) on a wider one.
 */
export function insetOf(g: Geometry): 'lg' | 'xl' {
  return g.isNarrow ? 'lg' : 'xl'
}

/**
 * What the desktop's body gives the drawings: its width at the narrowest
 * cell (never wider than the body is), held to MAX_COLS cells; whether the
 * column is held there; the widest a drawing at the head of a line may be
 * (the content inside the inset). Pure: the pane and the preview build the same.
 */
export function deskBody(bodyColumns: number): { width: number; isCapped: boolean; maxWidth: number } {
  const columns = Math.max(1, Number.isFinite(bodyColumns) ? Math.floor(bodyColumns) : 1)
  const width = Math.min(columns, MAX_COLS) * CELL_PX
  return { width, isCapped: columns > MAX_COLS, maxWidth: Math.max(1, width - geometryOf(width).M * 2) }
}

export type Press = () => Promise<unknown> | void

// ------------------------------------------------------------ the pane, graphical

export type PaneHandlers = {
  /** Opens one item (a line's name). */
  open: (id: string) => Press
  /** Shows the whole list under the lines that matter, or hides it (the desktop). */
  toggleAll?: Press
  /** Opens the places that were sent nothing on the route map, or closes them (the desktop). */
  togglePlaces?: Press
}

/** The one sentence the pane says: before anything is taken. */
export const NOTHING_YET = 'Nothing taken yet'
const LOADING = 'Reading this session'

export type PaneInput = {
  model: PaneModel
  /** The task's title ('' until known). */
  title: string
  /** The body's width in CSS px, at its narrowest (`bodyColumns` times CELL_PX): the drawings are made for it. */
  width: number
  mode: Mode
  /** How full the context window is; null until the session's first response. */
  context: ContextFill | null
  /** The body's rows (`scroll.bodyRows`); absent where the frame fits the tree (inline). */
  bodyRows?: number
  /** The column is held to MAX_COLS cells: the body is wider. */
  isCapped?: boolean
  /** A high-risk item just arrived: the wordmark is red while this is on. */
  flashRed?: boolean
  /** The live line (live-draw.ts): directly under the header, so nothing above it ever changes height. */
  live?: RenderElement
  /** The whole list is shown under the lines that matter (`Show all`). */
  isExpanded?: boolean
  /** The places sent nothing are opened on the route map. */
  isPlacesOpen?: boolean
  /** Continuing in another agent (handoff-draw.ts), drawn among the list's parts. */
  handoff?: HandoffParts
}

/**
 * The header's quiet action: the quietest Button a surface draws, plain and
 * dim, its words held in a footnote Text so a desktop that draws a Button's
 * children sets them smaller than the title (one that draws the label alone
 * draws the same words, dim). The Text takes the Button's ink: dim at rest,
 * full under the pointer.
 */
export function quietAction(E: Table, key: string, label: string, onPress: Press): RenderElement {
  const words = E.Text({ size: 'footnote', wrap: 'truncate-end', children: label })
  return E.Button({ key, plain: true, dimColor: true, label, onPress, children: words })
}

/** What continuing in another agent adds to the list: each part built aside (handoff-draw.ts), placed here. */
export type HandoffParts = {
  /** The quiet `Continue in Codex`, at the wordmark's right. */
  action?: RenderElement
  /** The crossing card: in the list's place until it is answered. */
  card?: RenderElement
  /** One line under the header: how the last handoff went. */
  line?: RenderElement
  /** `From Codex`, under that line: what a Codex conversation appended here brought with it. */
  fromCodex?: RenderElement
  /** `In Codex`, under the list. */
  codex?: RenderElement
}

/**
 * The column's least height on the desktop: the body's rows less one, as
 * `lh`. The host counts `bodyRows` in the same unit (its cell is 1ch by
 * 1lh, measured in the scroll region, whose line the column inherits) and
 * caps the region at `bodyRows` of them, so this always fits and a short
 * list's context line sits one row above the region's bottom.
 */
function deskMinHeight(bodyRows: number | undefined): { minHeight?: number } {
  return bodyRows === undefined || !Number.isFinite(bodyRows) ? {} : { minHeight: Math.max(0, Math.floor(bodyRows) - 1) }
}

/**
 * The column's least height on the terminal: the body's rows less 2, so on
 * a short list the spacer pushes the context line to the bottom. The 2-row
 * margin covers the surface's own rounding of its rows.
 */
function minHeightOf(bodyRows: number | undefined): { minHeight?: number } {
  return bodyRows === undefined || !Number.isFinite(bodyRows) ? {} : { minHeight: Math.max(0, Math.floor(bodyRows) - 2) }
}

/** The host Text props of a name by its level, where the surface draws a Button's children (the terminal). */
function nameTone(level: ItemLevel): Pick<TextProps, 'color' | 'dimColor'> {
  return level === 'high' ? { color: RED } : level === 'ordinary' ? { dimColor: true } : {}
}

/** The tag a host too long for its share reads: the route map above names the host. */
export const SENT_WORD = 'Sent'

function tagText(E: Table, tag: Tag, wordLimit: number): RenderElement {
  // A host shows only while the part that names who received it fits; else the name keeps the room.
  const isCut = isHostWord(tag.word) && !keepsDomain(tag.word, wordLimit)
  const shown = isCut ? SENT_WORD : isHostWord(tag.word) ? clipHost(tag.word, wordLimit) : clipUnits(tag.word, wordLimit)
  const tone = tag.isHeld === true ? { dimColor: true } : { color: RED, weight: 'semibold' as const }
  const word = E.Text({ size: 'footnote', ...tone, wrap: 'truncate-end', children: shown })
  if (!tag.more || isCut) return word
  return E.Text({ size: 'footnote', wrap: 'truncate-end', children: [word, E.Text({ dimColor: true, children: ` +${tag.more}` })] })
}

/** The one dim line the places sent nothing fold into: `+3 places, nothing carried`. */
export function idleWords(count: number): string {
  return `+${count} ${count === 1 ? 'place' : 'places'}, nothing carried`
}

/** One wrapping host text line, so the provider, names and counts inherit the person's font. */
function destinationLine(E: Table, delivery: Delivery): RenderElement {
  const dim = (words: string) => E.Text({ dimColor: true, children: words })
  const parts: RenderChildren[] = [dim('Sent to'), ' ', delivery.provider, ' ', dim(countWords(delivery.count, 'items'))]
  if (delivery.places.length === 0) parts.push(dim(', nowhere else'))
  // Every place a memory went to; those sent nothing, as one count, as under the route map.
  for (const place of delivery.places) {
    if (place.count > 0) parts.push('   ', E.Text({ color: RED, weight: 'semibold', children: place.name }), ' ', dim(countWords(place.count, 'items')))
  }
  const idle = delivery.places.filter(place => !(place.count > 0)).length
  if (idle > 0) parts.push('   ', dim(idleWords(idle)))
  return E.Text({ size: 'footnote', children: parts })
}

/** Something at the right end of a line: never shrinks (a two-word tag would break onto a second row), 8 px after the name. */
export function trailing(E: Table, child: RenderChildren): RenderElement {
  return E.Box({ flexShrink: 0, marginLeft: 'xs', children: child })
}

/**
 * Every Svg's alt, never empty: the desktop drops an Svg whose alt is blank
 * (its element schema asks `alt` of at least one character after a trim), so
 * a chip or a rule given '' was never drawn.
 */
export const RULE_ALT = 'Divider'

/** A chip's alt: what its look says, in the tag's words. */
export function chipAlt(level: ItemLevel | 'slot', depth: string): string {
  if (level === 'slot') return 'Not taken'
  if (level === 'high') return 'High risk'
  if (level === 'private') return 'Private'
  return depth === 'name' ? 'Name only' : 'Taken'
}

/**
 * A hairline across the content, whatever its width: the 4096 px drawing,
 * which the desktop caps at the content (`max-width: 100%`) and stretches to
 * fill. Its size props are given, so sizedSvg keeps it 1 px tall.
 */
export function ruleOf(E: Table, mode: Mode, marginTop: BoxProps['marginTop']): RenderElement {
  return E.Box({ marginTop, children: E.Svg!({ source: hairlineSvg(mode), alt: RULE_ALT, width: STRETCH_W, height: 1 }) })
}

export function countWords(count: number, plural: string): string {
  return `${count} ${count === 1 ? plural.replace(/s$/, '') : plural}`
}

function originText(E: Table, label: string, g: Geometry, isFolder = false): RenderElement {
  const text = isFolder ? clipUnits(label, whereUnits(g), undefined, true) : label
  return E.Text({ dimColor: true, size: 'footnote', wrap: 'truncate-end', children: text })
}

function rightColumn(E: Table, line: ListLine, g: Geometry): RenderElement | undefined {
  if (line.tag) return tagText(E, line.tag, whereUnits(g))
  // A folder beside a same-name label would say the place twice, cut short: the label already tells the two apart.
  if (line.origin && !(line.isOriginFolder && line.where !== undefined)) return originText(E, line.origin, g, line.isOriginFolder)
  return undefined
}

/** A group's count stays next to its name; a shared origin sits at the rows' right edge. */
function headingRow(E: Table, group: ListGroup, g: Geometry): RenderElement {
  return E.Box({
    flexDirection: 'row',
    alignItems: 'center',
    children: [
      E.Box({ flexShrink: 1, minWidth: 0, children: E.Text({ weight: E.Svg ? 'semibold' : 'bold', wrap: 'truncate-end', children: group.name }) }),
      E.Box({ width: 1, flexShrink: 0 }),
      E.Box({ flexShrink: 0, children: E.Text({ dimColor: true, tabular: true, children: String(group.count) }) }),
      ...(group.origin ? [E.Box({ flexGrow: 1 }), trailing(E, originText(E, group.origin, g, group.isOriginFolder))] : []),
    ],
  })
}

/**
 * One line, stretched across the content: the chip (its own 26 x 24
 * drawing, no box width in cells), then the rest (a name that grows and
 * shrinks, cut at the end; a tag that never shrinks, at the content's edge).
 */
export function lineRow(E: Table, mode: Mode, chip: { kind: ListLine['kind']; level: ListLine['level'] | 'slot'; depth: ListLine['depth']; layers: number; alt: string }, rest: RenderChildren[], key?: string): RenderElement {
  const Svg = E.Svg!
  return E.Box({
    ...(key !== undefined ? { key } : {}),
    flexDirection: 'row',
    alignItems: 'center',
    children: [E.Box({ flexShrink: 0, children: Svg({ source: lineChipSvg(chip, mode), alt: chip.alt, width: LINE_CHIP_DRAWN_W, height: LINE_H }) }), ...rest],
  })
}

/**
 * Plain words where a name would be: padded by the plain Button's own step
 * (`xs`, 6 px), so they start where the names do.
 */
export function plainName(E: Table, text: RenderElement): RenderElement {
  return E.Box({ flexGrow: 1, flexShrink: 1, minWidth: 0, paddingLeft: 'xs', children: text })
}

/**
 * The most a line's folder label takes, in units (a narrow character one, at
 * about 7 px in the footnote size): two fifths of the content, between 6 and
 * 24, so the name beside it always keeps the larger part of the line.
 */
export function whereUnits(g: Geometry): number {
  return Math.min(24, Math.max(6, Math.floor((g.CW * 0.4) / 7)))
}

/**
 * An item's line: its name a plain Button that opens it, its tag at the
 * right. The desktop draws a Button as its label alone (its children are
 * never drawn), so the name is the label: dim for an ordinary item, the
 * underline on hover the Button's own, the cut at the end the label's own
 * ellipsis. A Button's label takes no colour there, so a high item's red
 * is carried by its chip and its tag, not its name.
 */
function itemLine(E: Table, mode: Mode, line: ListLine, on: PaneHandlers, g: Geometry, place: 'line' | 'risk' = 'line'): RenderElement {
  // A line drawn twice (among the lines that matter and in the whole list) has an address of its own in each place.
  const name = E.Button({
    key: place === 'line' ? `open:${line.id}` : `open-risk:${line.id}`,
    plain: true,
    label: line.name,
    ...(line.level === 'ordinary' ? { dimColor: true } : {}),
    hover: { underline: true },
    onPress: on.open(line.id),
  })
  // The Button cuts its label within its box. A folder can shrink too when it shares the row with a tag.
  const parts: RenderChildren[] = [E.Box({ flexShrink: 1, minWidth: 0, children: name })]
  if (line.where !== undefined) {
    const where = clipUnits(line.where, whereUnits(g), undefined, line.isWhereTail === true)
    parts.push(E.Box({ flexShrink: line.tag || (line.origin && !line.isOriginFolder) ? 1 : 0, minWidth: 0, children: E.Text({ size: 'footnote', dimColor: true, wrap: 'truncate-end', children: where }) }))
  }
  const rest: RenderChildren[] = [E.Box({ flexDirection: 'row', alignItems: 'center', gap: 'xs', flexGrow: 1, flexShrink: 1, minWidth: 0, children: parts })]
  const right = rightColumn(E, line, g)
  if (right) rest.push(trailing(E, right))
  return lineRow(E, mode, { ...line, alt: chipAlt(line.level, line.depth) }, rest, `${place}:${line.id}`)
}

/**
 * The context line, in host words: a hairline across the content, then
 * `Context` dim, a 3 px bar that stretches across whatever room is left,
 * the percent in ink and the tokens dim (`333K of 1M`, `333K` when narrow).
 * No cell size is assumed anywhere in it.
 */
function contextLine(E: Table, fill: ContextFill, g: Geometry, mode: Mode): RenderElement {
  const words = contextWords(fill, g.CW < CONTEXT_NARROW_CW)
  const bar = contextBarSvg(fill, mode)
  return E.Box({
    flexDirection: 'column',
    marginTop: 'md',
    children: [
      ruleOf(E, mode, undefined),
      E.Box({
        flexDirection: 'row',
        alignItems: 'center',
        marginTop: 'xs',
        children: [
          E.Box({ flexShrink: 0, children: E.Text({ size: 'footnote', dimColor: true, children: 'Context' }) }),
          E.Box({ flexGrow: 1, flexShrink: 1, minWidth: 0, marginX: 'sm', children: E.Svg!({ source: bar.svg, alt: bar.alt, width: STRETCH_W, height: bar.height }) }),
          E.Box({ flexShrink: 0, children: E.Text({ size: 'footnote', tabular: true, children: words.percent }) }),
          trailing(E, E.Text({ size: 'footnote', dimColor: true, tabular: true, children: words.tokens })),
        ],
      }),
    ],
  })
}

/** From an opened item's or receipt's header to its pictogram and title: the host's `lg` gap (28 px), the pictogram is tall. */
export const HEAD_GAP = 'lg'

/**
 * The one gap between the list's parts, the header's title block and the
 * numbers, the numbers and the route map, the map and its rule, the rule and
 * the lines, the list and `In Codex`: the host's `md` (16 px). Within a part,
 * `xs`.
 */
export const SECTION_GAP = 'md'

/** The wordmark's alt: the glyph stands for the mod. */
export const GLYPH_ALT = 'KITE'

/**
 * The wordmark: its glyph drawn (12 px, on the line's centre), then
 * `Memory Console` as host Text, bold at body size, so it is in the host's
 * own face. While a high-risk item arrives both are red: a Text takes a
 * colour (a Button's label would not).
 */
export function wordmarkOf(E: Table, mode: Mode, isRed: boolean): RenderElement[] {
  return [
    E.Box({ flexShrink: 0, marginRight: 'xs', children: E.Svg!({ source: glyphSvg(mode, isRed), alt: GLYPH_ALT, width: GLYPH_W, height: GLYPH_W }) }),
    E.Box({ flexShrink: 1, minWidth: 0, children: E.Text({ weight: 'bold', wrap: 'truncate-end', ...(isRed ? { color: RED } : {}), children: WORDMARK }) }),
  ]
}

/**
 * The header: the wordmark (and at its right a quiet action, its plain
 * Button's own pad reaching past the inset so it ends where the rules do;
 * on a narrow pane the action's label is cut, never the wordmark), and
 * under it the task's title as host Text at body size, two lines at most,
 * wrapped by the host and cut with its ellipsis past the second.
 */
function headerOf(E: Table, title: string, mode: Mode, isRed: boolean, action?: RenderElement): RenderElement {
  const top = action === undefined ? wordmarkOf(E, mode, isRed) : [
    E.Box({ flexShrink: 0, flexDirection: 'row', alignItems: 'center', children: wordmarkOf(E, mode, isRed) }),
    E.Box({ flexGrow: 1 }),
    E.Box({ flexShrink: 1, minWidth: 0, marginLeft: 'sm', marginRight: -0.7, children: action }),
  ]
  return E.Box({
    flexDirection: 'column',
    children: [
      E.Box({ flexDirection: 'row', alignItems: 'center', children: top }),
      title.trim() === '' ? null : E.Text({ maxLines: 2, children: title }),
    ],
  })
}

/** The most lines that matter drawn above `Show all`; past it a dim `+N more`. */
export const RISK_MAX = 6

/** The content width under which the provider's count is left out: it is always the `taken` number right above. */
export const ROUTE_BARE_CW = 260

/**
 * The route map's left column: a share of the content, so every row's source
 * side ends at one x whatever the face. 40%, but never much past 150 px (on a
 * wide pane the counts stay by their names), and 48% on a tight pane.
 */
export function routeLeft(cw: number): string {
  const c = Number.isFinite(cw) && cw > 0 ? cw : 320
  if (c < ROUTE_TIGHT_CW) return '48%'
  return `${Math.min(40, Math.round((150 * 100) / c))}%`
}

/** Every route slice's alt: the drawing is one picture cut in rows. */
export const ROUTE_ALT = 'Route'

/** The stats strip's words, the only ones it adds. */
export const STAT_WORDS = { sent: 'sent elsewhere', high: 'high-risk', taken: 'taken' } as const

/**
 * The content width under which the three numbers sit `md` apart, not `lg`:
 * their labels take about 170 px, so `lg` gaps fit down to here.
 */
const STATS_TIGHT_CW = 256

/**
 * The three numbers: carried elsewhere (red above 0), high-risk (ink above
 * 0), taken (dim). Each a number at the host's title size over its label,
 * `lg` apart; a label is cut rather than wrapped on a pane too narrow for all
 * three.
 */
function statsStrip(E: Table, stats: Stats, g: Geometry, marginTop: BoxProps['marginTop']): RenderElement {
  const cell = (count: number, label: string, tone: Pick<TextProps, 'color' | 'dimColor'>): RenderElement =>
    E.Box({
      flexDirection: 'column',
      flexShrink: 1,
      minWidth: 0,
      children: [
        E.Text({ size: 'title', weight: 'medium', tabular: true, ...tone, children: String(count) }),
        E.Text({ size: 'caption', dimColor: true, wrap: 'truncate-end', maxLines: 1, children: label }),
      ],
    })
  return E.Box({
    key: 'stats',
    flexDirection: 'row',
    gap: g.CW < STATS_TIGHT_CW ? 'md' : 'lg',
    marginTop,
    children: [
      cell(stats.sent, STAT_WORDS.sent, stats.sent > 0 ? { color: RED } : { dimColor: true }),
      cell(stats.high, STAT_WORDS.high, stats.high > 0 ? {} : { dimColor: true }),
      cell(stats.taken, STAT_WORDS.taken, { dimColor: true }),
    ],
  })
}

/** A source's side of a route row: its chip, its name (cut at the end), its count at the column's right edge. */
function routeSourceCell(E: Table, mode: Mode, one: RouteSource): RenderElement[] {
  return [
    E.Box({ flexShrink: 0, children: E.Svg!({ source: lineChipSvg(one.chip, mode), alt: chipAlt(one.chip.level, one.chip.depth), width: LINE_CHIP_DRAWN_W, height: LINE_H }) }),
    E.Box({ flexGrow: 1, flexShrink: 1, minWidth: 0, paddingLeft: 'xs', children: E.Text({ wrap: 'truncate-end', maxLines: 1, ...(one.isInk ? {} : { dimColor: true }), children: one.name }) }),
    E.Box({ flexShrink: 0, marginLeft: 'xs', children: E.Text({ dimColor: true, tabular: true, children: String(one.count) }) }),
  ]
}

/** The route map's steps between its columns (`xs`) and a tabular digit, in px. */
const ROUTE_STEP_PX = 8
const DIGIT_PX = 8.7

/**
 * The room a place has on a route row, in placeWeigh units: the content as
 * the desktop draws it, less the source side, the drawing and the steps
 * between, less its count.
 */
function routePlaceRoom(g: Geometry, count: string | undefined): number {
  const cw = (g.W / CELL_PX) * CELL_SEEN_PX - 2 * g.M
  const left = (cw * parseFloat(routeLeft(g.CW))) / 100
  const right = cw - left - routeWidth(g.CW) - 2 * ROUTE_STEP_PX
  return Math.max(4, (right - (count === undefined ? 0 : ROUTE_STEP_PX + count.length * DIGIT_PX)) / PLACE_UNIT_PX)
}

/**
 * A place on a route row: its name in its tone on one line (a host cut to
 * keep the part that names who received it), then its count dim at the
 * content's right edge, in a Box of its own that never shrinks, so the counts
 * stand in one column. Left out: the provider's on the narrowest panes (the
 * `taken` number), a red place's on a tight one (the numbers and tags say it),
 * and an opened place's that was sent nothing (no zeros on the map).
 */
function routePlaceCells(E: Table, place: RoutePlace, g: Geometry): RenderElement[] {
  const tone = place.tone === 'red' ? { color: RED } : place.tone === 'dim' ? { dimColor: true } : {}
  const isCounted = place.tone !== 'dim' && !(g.CW < ROUTE_BARE_CW && place.tone === 'ink') && !(g.CW < ROUTE_TIGHT_CW && place.tone === 'red')
  const count = isCounted ? String(place.count) : undefined
  const name = clipHost(place.name, routePlaceRoom(g, count))
  const cells = [E.Box({ flexGrow: 1, flexShrink: 1, minWidth: 0, children: E.Text({ wrap: 'truncate-end', maxLines: 1, ...tone, children: name }) })]
  if (count !== undefined) cells.push(E.Box({ flexShrink: 0, marginLeft: 'xs', children: E.Text({ dimColor: true, tabular: true, children: count }) }))
  return cells
}

/**
 * The route map, one Box row per row at a fixed pitch: the source side (a
 * fixed share of the content), the row's slice of the route drawing, the
 * place at its height. No gap between rows: the slices meet edge to edge and
 * the curves read as one drawing, whatever the host's face measures.
 */
function routeMap(E: Table, route: Route, g: Geometry, mode: Mode): RenderElement {
  const slices = routeSlices(route, g.CW, mode)
  const left = routeLeft(g.CW)
  return E.Box({
    key: 'route',
    flexDirection: 'column',
    marginTop: SECTION_GAP,
    children: route.rows.map((row, i) =>
      E.Box({
        key: `route:${i}`,
        flexDirection: 'row',
        alignItems: 'center',
        children: [
          E.Box({ width: left, flexShrink: 0, flexDirection: 'row', alignItems: 'center', children: row.source !== undefined ? routeSourceCell(E, mode, row.source) : null }),
          E.Box({ flexShrink: 0, marginLeft: 'xs', children: E.Svg!({ source: slices.slices[i]!, alt: ROUTE_ALT, width: slices.width, height: ROUTE_PITCH }) }),
          E.Box({ flexGrow: 1, flexShrink: 1, minWidth: 0, marginLeft: 'xs', flexDirection: 'row', alignItems: 'center', children: row.place !== undefined ? routePlaceCells(E, row.place, g) : null }),
        ],
      }),
    ),
  })
}

/**
 * Under the route map, when the agent sent to places with none of the
 * person's memories: one dim plain Button, `+N places, nothing carried`,
 * that opens them on the map, `Hide places` once open.
 */
function idleRow(E: Table, count: number, isOpen: boolean, on: PaneHandlers): RenderElement {
  return E.Box({
    key: 'places',
    flexDirection: 'row',
    marginTop: 'xs',
    marginLeft: -0.7,
    children: E.Button({ key: 'kite:places', plain: true, dimColor: true, label: isOpen ? 'Hide places' : idleWords(count), onPress: on.togglePlaces ?? (() => undefined) }),
  })
}

/** `Show all N ›`, or `Hide` once shown: a dim plain Button, its label on the chips' edge. */
function showAllRow(E: Table, taken: number, isExpanded: boolean, on: PaneHandlers): RenderElement {
  return E.Box({
    key: 'all',
    flexDirection: 'row',
    marginTop: 'xs',
    // The plain Button's own 6 px pad (0.7 of a cell) pulled back, as the detail does.
    marginLeft: -0.7,
    children: E.Button({ key: 'kite:all', plain: true, dimColor: true, label: isExpanded ? 'Hide' : `Show all ${taken} ›`, onPress: on.toggleAll ?? (() => undefined) }),
  })
}

/**
 * The list on the desktop, top to bottom: the header; the live line; once
 * anything is taken, the three numbers, the route map and the dim line of
 * places sent nothing, a hairline, the lines that matter (at most RISK_MAX)
 * and `Show all`, under which the whole list opens, source groups as before;
 * the context line at the bottom of the pane or after the last of it. One
 * section gap between the parts.
 *
 * One inset for everything: the column pads its content by the host's own
 * step and nothing inside sets a width in cells (the route map's source side
 * is a share of the content) or a left margin (but `Show all`'s, reaching back
 * over its Button's own pad), so the wordmark, the headings and the chips
 * share one left edge and every line, rule and bar ends at one right edge,
 * whatever the host's cell measures. Down, step names only (`xs` 8 px, `md`
 * 16, from the host's gap tokens): a number down is half a line in a pane and
 * a whole one only in a Client.
 */
export function paneTree(E: Table, p: PaneInput, on: PaneHandlers): RenderElement {
  if (E.Svg === undefined) throw new Error('paneTree needs Svg')
  const g = geometryOf(p.width)
  const model = p.model
  const handoff = p.handoff ?? {}
  const children: RenderChildren[] = [headerOf(E, p.title, p.mode, p.flashRed === true, handoff.action)]
  // Directly under the header: nothing above it ever changes height, so it never moves.
  const hasLive = p.live !== undefined && model.state !== 'loading'
  if (hasLive) children.push(p.live)
  // The card stands in the list's place until it is answered; the last handoff's line sits over the list.
  const isCard = handoff.card !== undefined
  if (isCard) children.push(E.Box({ key: 'handoff:card', flexDirection: 'column', marginTop: SECTION_GAP, children: handoff.card }))
  else if (handoff.line !== undefined) children.push(E.Box({ key: 'handoff:line', flexDirection: 'column', marginTop: SECTION_GAP, children: handoff.line }))
  const hasFrom = !isCard && handoff.fromCodex !== undefined
  if (hasFrom) {
    children.push(E.Box({ key: 'handoff:from', flexDirection: 'column', marginTop: SECTION_GAP, children: handoff.fromCodex }))
    // A hairline parts it from the session's own list, as `In Codex` brings its own.
    if (model.state === 'list') children.push(ruleOf(E, p.mode, SECTION_GAP))
  }
  if (!isCard && model.state === 'loading') children.push(E.Box({ marginTop: 'sm', children: E.Text({ dimColor: true, children: LOADING }) }))
  // What came from Codex stands in for the empty start: the conversation is not empty.
  if (!isCard && model.state === 'start' && !hasFrom) {
    children.push(
      E.Box({
        flexDirection: 'column',
        marginTop: SECTION_GAP,
        children: [
          E.Text({ dimColor: true, children: NOTHING_YET }),
          E.Box({
            flexDirection: 'column',
            marginTop: 'xs',
            // Each store's own mark, inner lines and all, faint and dashed: every source known by its look.
            children: model.reach.map(source =>
              lineRow(E, p.mode, { kind: SLOT_KIND[source], level: 'slot', depth: 'subject', layers: 1, alt: chipAlt('slot', 'subject') }, [plainName(E, E.Text({ dimColor: true, wrap: 'truncate-end', maxLines: 1, children: SOURCE_NAMES[source] }))]),
            ),
          }),
        ],
      }),
    )
  }
  const isExpanded = p.isExpanded === true && !isCard
  if (!isCard && model.state === 'list') {
    const taken = model.stats?.taken ?? model.groups.reduce((a, group) => a + group.count, 0)
    if (model.stats !== undefined) children.push(statsStrip(E, model.stats, g, SECTION_GAP))
    if (model.route !== undefined) {
      const isOpen = p.isPlacesOpen === true && model.route.idle.length > 0
      children.push(routeMap(E, isOpen ? openRoute(model.route) : model.route, g, p.mode))
      if (model.route.idle.length > 0) children.push(idleRow(E, model.route.idle.length, isOpen, on))
    }
    children.push(ruleOf(E, p.mode, SECTION_GAP))
    const risk = model.risk ?? []
    if (risk.length > 0) {
      const shown = risk.slice(0, RISK_MAX).map(line => itemLine(E, p.mode, line, on, g, 'risk'))
      if (risk.length > RISK_MAX) shown.push(E.Box({ key: 'risk:more', children: E.Text({ dimColor: true, children: `+${risk.length - RISK_MAX} more` }) }))
      // `md` under the rule and `xs` between lines: a 32 px pitch, the route map's own.
      children.push(E.Box({ key: 'risk', flexDirection: 'column', marginTop: SECTION_GAP, gap: 'xs', children: shown }))
    }
    children.push(showAllRow(E, taken, isExpanded, on))
  }
  if (isExpanded) {
    model.groups.forEach((group, i) => {
      // A hairline between parts: under every group but a last one with nothing after it (the context line brings its own).
      const hasRule = i < model.groups.length - 1
      children.push(
        E.Box({
          key: `group:${group.source}`,
          flexDirection: 'column',
          marginTop: SECTION_GAP,
          children: [
            headingRow(E, group, g),
            ...group.lines.map(line => itemLine(E, p.mode, line, on, g)),
            // 8 px of air under the group's last line.
            hasRule ? ruleOf(E, p.mode, 'xs') : null,
          ],
        }),
      )
    })
  }
  if (!isCard && handoff.codex !== undefined) children.push(handoff.codex)
  if (model.state !== 'loading' && p.context !== null) children.push(E.Box({ flexGrow: 1 }), contextLine(E, p.context, g, p.mode))
  return E.Box({
    flexDirection: 'column',
    paddingX: insetOf(g),
    ...(p.isCapped === true ? { width: MAX_COLS } : {}),
    ...deskMinHeight(p.bodyRows),
    children,
  })
}

// ------------------------------------------------------------ the detail

export type DetailModel = {
  item: TaskItem
  provider?: string
  now?: number
  /** The red word, when high. */
  word?: string
  /** The record's own fields as the tool returned them, keys masked. */
  fields: { name: string; value: string }[]
  /** A file's first lines, keys masked. */
  text?: string
  /** A location, caption and counts determined from the opened record. */
  location?: string
  caption?: string
  moreFields?: number
  messageCount?: string
  /** A folded line opens its own detail with all of its named members. */
  title?: string
  members?: TaskItem[]
  why: string
  rawRequest?: string
  showDetails?: boolean
  /** The other items the same call brought. */
  siblings: TaskItem[]
  /** For a high item: the words that made it so. */
  matched: string[]
  /** The fields are still being read. */
  isReading: boolean
  hasPrev: boolean
  hasNext: boolean
}

export type DetailHandlers = PaneHandlers & { prev: Press; next: Press; close: Press; toggleDetails: Press }

function heroLocation(d: DetailModel): string | undefined {
  if (!d.members) return d.location ?? detailLocation(d.item)
  const found = memberOrigin(d.members)
  const how = provenanceWords(found)
  return found.origin ? [found.origin.label, found.origin.folder, ...how].filter(Boolean).join(', ') : how.length > 0 ? how.join(', ') : undefined
}

const LABEL_PX = 78
/** The field labels' column, in cells: the pictogram (at most 88 px) sits in it, so the title starts where the values do. */
export const LABEL_COLS = cells(LABEL_PX) + 2
/**
 * Below this many body columns the labels' column would take more than a
 * third of a line: each label then sits above its value, which keeps the
 * whole width, so a date, an address or an id is not broken mid-word.
 */
export const STACK_BELOW_COLS = 40
/** Parts of a field path that only say how a value is written, not what it is. */
const GENERIC = new Set(['dateTime', 'date_time', 'email', 'displayName', 'display_name', 'value', 'name', 'text', 'id'])

/**
 * A field's label: its path as the tool returned it, read short. Indices go
 * (`messages[0].subject` is `subject`), and a generic last part names its
 * parent (`start.dateTime` is `start`). The value beside it is untouched.
 */
export function fieldLabel(path: string): string {
  const parts = path.replace(/\[\d+\]/g, '').split('.').filter(part => part !== '')
  if (parts.length === 0) return path
  const last = parts[parts.length - 1]!
  const name = parts.length > 1 && GENERIC.has(last) ? parts[parts.length - 2]! : last
  return name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase().replace(/^(started|ended|created|updated) at$/, '$1')
}

/**
 * A row of the detail: stretched across the column's inset on the desktop;
 * on the terminal held to the body's cells between two fixed margins.
 */
export function detailRow(E: Table, g: Geometry, children: RenderChildren[], extra: BoxProps = {}): RenderElement {
  if (E.Svg !== undefined) return E.Box({ flexDirection: 'row', ...extra, children })
  const margin = (): RenderElement => E.Box({ width: cells(g.M), flexShrink: 0 })
  return E.Box({ flexDirection: 'row', width: cells(g.W), ...extra, children: [margin(), ...children, margin()] })
}

/** How the detail lays its fields: labels above their values (a narrow body), and the label the row before showed. */
export type FieldLayout = { isStacked: boolean; last?: string }

/**
 * A field: its label in the fixed labels' column (never shrinks), its value
 * beside it (grows, shrinks, wraps inside it), the label on the value's first
 * line. Stacked, the label sits above the value. A label the row just before
 * showed (two `attendees`) is not said again, and the rows sit closer.
 */
export function fieldRow(E: Table, label: string, value: RenderChildren, g: Geometry, key: string, layout: FieldLayout = { isStacked: false }, isSmallValue = false): RenderElement {
  const isRepeat = label !== '' && label === layout.last
  layout.last = label
  const shown = isRepeat ? '' : label
  const text = (): RenderElement => E.Text({ dimColor: true, size: 'footnote', wrap: 'truncate-end', children: shown })
  const marginTop = isRepeat ? 'xs' : 'sm'
  if (layout.isStacked && E.Svg !== undefined) {
    return E.Box({ key, flexDirection: 'column', marginTop, children: [shown === '' ? null : text(), E.Box({ minWidth: 0, children: value })] })
  }
  // On the desktop the label's box is one body line tall and centres it: its smaller text sits on a body value's first line (a value as small as it needs no help).
  const labelBox = E.Svg !== undefined && !isSmallValue ? E.Box({ width: LABEL_COLS, flexShrink: 0, height: 1, alignItems: 'center', children: text() }) : E.Box({ width: LABEL_COLS, flexShrink: 0, children: text() })
  return detailRow(E, g, [labelBox, E.Box({ flexGrow: 1, flexShrink: 1, minWidth: 0, children: value })], { key, marginTop, alignItems: 'flex-start' })
}

/** A note or a markdown file: its text is drawn as a document. */
export function isMarkdownItem(item: Pick<TaskItem, 'kind' | 'ref'>): boolean {
  return item.kind === 'note' || /\.(?:md|markdown|mdx)$/i.test(item.ref ?? '')
}

/**
 * Markdown as the detail draws it under its own title: a leading top heading
 * goes (the title above already names the note), the other headings step down
 * two levels so a narrow pane is not shouted at, and runs of blank lines close up.
 */
export function readableMarkdown(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n')
  let i = 0
  while (i < lines.length && lines[i]!.trim() === '') i++
  if (i < lines.length && /^#\s+\S/.test(lines[i]!)) lines.splice(0, i + 1)
  return lines
    .map(line => line.replace(/^(#{1,6})(\s+)/, (_, marks: string, space: string) => '#'.repeat(Math.min(6, marks.length + 2)) + space))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * One item, opened: its pictogram and title, its fields as returned, then
 * how it was taken. On the desktop the column is held as the list's is
 * (`isCapped`: MAX_COLS cells, the same inset), so opening an item never
 * moves an edge.
 */
export function detailTree(E: Table, d: DetailModel, width: number, mode: Mode, on: DetailHandlers, isCapped = false): RenderElement {
  const g = geometryOf(width)
  const Svg = E.Svg
  const item = d.item
  const layout: FieldLayout = { isStacked: Svg !== undefined && Math.floor(width / CELL_PX) < STACK_BELOW_COLS }
  // The glyph is the label: the desktop draws a Button's label alone, at body size.
  const nav = (key: string, label: string, onPress: Press, isOn: boolean): RenderElement => E.Button({ key, plain: true, label, onPress, ...(isOn ? {} : { dimColor: true }) })
  const top: RenderChildren[] = Svg !== undefined ? wordmarkOf(E, mode, false) : [E.Text({ weight: 'bold', children: `▙ ${WORDMARK}` })]
  // Up and down: the list runs top to bottom, and an arrow reads at body size where a guillemet is a speck.
  // On the desktop the row reaches past the plain button's own 6 px padding (0.7 of a cell) so the × ends where the rules do.
  const navs = [nav('kite:prev', '↑', on.prev, d.hasPrev), nav('kite:next', '↓', on.next, d.hasNext), nav('kite:close', '×', on.close, true)]
  top.push(E.Box({ flexGrow: 1 }), E.Box({ flexDirection: 'row', gap: 'xs', alignItems: 'center', flexShrink: 0, ...(Svg !== undefined ? { marginRight: -0.7 } : {}), children: navs }))
  const children: RenderChildren[] = [detailRow(E, g, top, { alignItems: 'center' })]
  const title = d.title ?? (item.isStack === true ? `${item.count ?? 0} more ${nounOf(item.kind, item.source, item.level)}` : item.title || item.kind)
  const location = heroLocation(d)
  const head: RenderChildren[] = []
  if (Svg !== undefined) {
    // In the labels' column (at most 88 px wide), so the title starts where the values do, whatever the kind; stacked, just after it.
    const pic = detailPictogram(item, mode)
    head.push(E.Box({ ...(layout.isStacked ? { marginRight: 'md' } : { width: LABEL_COLS }), flexShrink: 0, children: Svg({ source: pic.svg, alt: `${item.kind}, ${item.level}` }) }))
  }
  head.push(
    E.Box({
      flexDirection: 'column',
      flexShrink: 1,
      minWidth: 0,
      children: [
        // Not a headline: the pictogram beside it carries the weight.
        E.Text({ size: 'heading', weight: 'semibold', children: title }),
        location ? E.Text({ dimColor: true, size: 'footnote', children: location }) : null,
        d.word ? E.Text({ size: 'caption', children: [
          E.Text({ color: RED, weight: 'bold', children: d.word }),
          ...(d.matched.length ? ['  ', E.Text({ dimColor: true, children: d.matched.join(', ') })] : []),
        ] }) : null,
      ],
    }),
  )
  // Air under the header for the tall pictogram; the terminal keeps a blank row.
  children.push(detailRow(E, g, head, Svg === undefined ? { marginTop: 1 } : { marginTop: HEAD_GAP }))
  const rule = (): RenderElement => (Svg !== undefined ? ruleOf(E, mode, 'sm') : E.Box({ marginTop: 1, children: E.Text({ dimColor: true, children: '─'.repeat(Math.max(8, cells(g.CW))) }) }))
  const dim = (text: string): RenderElement => E.Text({ dimColor: true, size: 'footnote', children: text })
  const button = (member: TaskItem): RenderElement => E.Button({
    key: `open:${member.id}`, label: member.title || member.kind, plain: true, dimColor: true, onPress: on.open(member.id),
  })
  const bodyRow = (child: RenderElement): RenderElement => detailRow(E, g, [E.Box({ flexGrow: 1, flexShrink: 1, minWidth: 0, children: child })], { marginTop: 'xs' })
  // A plain button's label sits 6 px in (its own padding, 0.7 of a cell): pulled back on the desktop so it starts where the text beside it does.
  const flush = Svg !== undefined ? { marginLeft: -0.7 } : {}
  const buttonRow = (child: RenderElement): RenderElement => detailRow(E, g, [E.Box({ flexGrow: 1, flexShrink: 1, minWidth: 0, ...flush, children: child })], { marginTop: 'xs' })
  children.push(rule())
  if (d.isReading) {
    children.push(bodyRow(dim('…')))
  } else {
    if (d.caption) children.push(bodyRow(dim(d.caption)))
    for (const member of d.members ?? []) children.push(buttonRow(button(member)))
    for (const [i, field] of d.fields.entries()) {
      // Every message carries its sender, including two in a row by the same person.
      const value = E.Text({ size: 'body', children: field.value })
      if (item.kind === 'mail' || item.kind === 'chat') {
        children.push(bodyRow(E.Box({ flexDirection: 'column', children: [dim(field.name), value] })))
      } else children.push(fieldRow(E, fieldLabel(field.name), value, g, `f${i}`, layout))
    }
    if (d.text) {
      const isDoc = E.Markdown !== undefined && d.caption !== 'Name only' && isMarkdownItem(item)
      children.push(bodyRow(d.caption === 'Name only' ? dim(d.text) : isDoc ? E.Markdown!({ text: readableMarkdown(d.text) }) : E.Text({ size: 'body', children: d.text })))
    }
    if (d.moreFields) children.push(bodyRow(dim(countWords(d.moreFields, 'more fields'))))
    if (d.messageCount) children.push(bodyRow(dim(d.messageCount)))
    if (!d.text && !d.fields.length && !d.members?.length && d.caption !== 'Value hidden' && d.caption !== NO_KEY_VALUE) children.push(bodyRow(dim('Not available')))
  }
  children.push(rule())
  layout.last = undefined
  if (d.why) children.push(fieldRow(E, 'why', E.Text({ children: d.why }), g, 'why', layout))
  if (d.siblings.length) {
    const names = d.siblings.slice(0, 3).map(button)
    if (d.siblings.length > 3) names.push(dim(`+${d.siblings.length - 3}`))
    children.push(fieldRow(E, 'with', E.Box({ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', ...flush, children: names }), g, 'with', layout))
  }
  // One place a line, the provider first: the card has the room for a whole host, which wraps rather than being cut.
  const went: RenderElement[] = [E.Text({ children: d.provider ?? 'Anthropic' })]
  for (const place of newestDestinations(item.destinations ?? [])) {
    went.push(E.Text({ color: RED, children: [place.name, destinationTime(place.at, d.now ?? Date.now())].filter(Boolean).join(' ') }))
  }
  children.push(fieldRow(E, 'went to', E.Box({ flexDirection: 'column', children: went }), g, 'destinations', layout))
  if (d.rawRequest) {
    children.push(detailRow(E, g, [E.Box({ ...flush, children: E.Button({ key: 'kite:details', plain: true, dimColor: true, label: 'details', onPress: on.toggleDetails }) })], { marginTop: 'sm' }))
    if (d.showDetails) children.push(bodyRow(E.Text({ mono: true, size: 'footnote', children: d.rawRequest })))
  }
  return E.Box({ flexDirection: 'column', ...(Svg !== undefined ? { paddingX: insetOf(g), ...(isCapped ? { width: MAX_COLS } : {}) } : {}), children })
}

// ------------------------------------------------------------ the terminal

/** An item's glyph where there is no Svg: filled, or an outline when seen by name only. Its level is its colour. */
function glyphOf(isName: boolean): string {
  return isName ? '□' : '■'
}

function glyphRun(E: Table, glyphs: readonly Glyph[]): RenderElement {
  return E.Text({
    children: glyphs.flatMap((one, i) => [
      i === 0 ? null : ' ',
      E.Text({
        ...(one.level === 'high' ? { color: RED } : one.level === 'private' ? { weight: 'bold' as const } : { dimColor: true }),
        children: one.glyph,
      }),
    ]),
  })
}

/** The context bar where there is no Svg: 10 cells, the used share heavy, the rest light and dim. */
export function contextBar(percent: number): { used: string; rest: string } {
  const used = Math.min(10, Math.max(0, Math.round(percent / 10)))
  return { used: '━'.repeat(used), rest: '─'.repeat(10 - used) }
}

/**
 * The pane where there is no Svg: the same list in text. The wordmark bold,
 * the title, the destination line; per group a heading (name bold, count dim)
 * and a row per item (its glyph, red high, bold private, dim ordinary, an
 * outline seen by name; its name the same Button as on the desktop; its tag at
 * the right); then the context row.
 */
export function terminalTree(E: Table, model: PaneModel, title: string, on: PaneHandlers, options: { context?: ContextFill | null; bodyRows?: number; width?: number; handoff?: HandoffParts } = {}): RenderElement {
  const blank = (): RenderElement => E.Text({ children: ' ' })
  const handoff = options.handoff ?? {}
  const wordmark = E.Text({ weight: 'bold', children: `▙ ${WORDMARK}` })
  const children: RenderChildren[] = [handoff.action === undefined ? wordmark : E.Box({ flexDirection: 'row', children: [wordmark, E.Box({ flexGrow: 1 }), E.Box({ flexShrink: 0, children: handoff.action })] })]
  // A quiet line under the bold wordmark, as on the desktop: regular, two rows at most.
  if (title !== '') children.push(E.Text({ maxLines: 2, children: title }))
  if (handoff.card !== undefined) {
    // The card in the list's place until it is answered.
    children.push(blank(), handoff.card)
    return E.Box({ flexDirection: 'column', ...minHeightOf(options.bodyRows), children })
  }
  if (handoff.line !== undefined) children.push(blank(), handoff.line)
  if (handoff.fromCodex !== undefined) children.push(blank(), handoff.fromCodex)
  if (model.delivery) children.push(blank(), destinationLine(E, model.delivery))
  children.push(model.state === 'loading' ? E.Text({ dimColor: true, children: LOADING }) : blank())
  const g = geometryOf(options.width ?? 400)
  if (model.state === 'start' && handoff.fromCodex === undefined) {
    children.push(E.Text({ dimColor: true, children: NOTHING_YET }))
    for (const source of model.reach) children.push(E.Box({ flexDirection: 'row', gap: 1, children: [E.Text({ dimColor: true, children: '┄' }), E.Text({ dimColor: true, children: SOURCE_NAMES[source] })] }))
    children.push(blank())
  }
  for (const group of model.groups) {
    children.push(headingRow(E, group, g))
    for (const line of group.lines) {
      const glyph = E.Text({
        ...(line.level === 'high' ? { color: RED } : line.level === 'private' ? { weight: 'bold' as const } : { dimColor: true }),
        children: glyphOf(line.depth === 'name'),
      })
      const name = E.Button({
        key: `open:${line.id}`,
        plain: true,
        onPress: on.open(line.id),
        children: E.Text({ ...nameTone(line.level), wrap: 'truncate-end', maxLines: 1, hover: { underline: true }, children: line.name }),
      })
      const row: RenderChildren[] = [glyph, E.Box({ flexShrink: 1, children: name }), E.Box({ flexGrow: 1 })]
      const right = rightColumn(E, line, g)
      if (right) row.push(E.Box({ flexShrink: 0, children: right }))
      children.push(E.Box({ key: `line:${line.id}`, flexDirection: 'row', gap: 1, children: row }))
    }
    children.push(blank())
  }
  if (handoff.codex !== undefined) children.push(handoff.codex, blank())
  const fill = options.context ?? null
  if (model.state !== 'loading' && fill !== null) {
    const words = contextWords(fill, options.width !== undefined && geometryOf(options.width).CW < CONTEXT_NARROW_CW)
    const bar = contextBar(fill.percent)
    children.push(
      E.Box({ flexGrow: 1 }),
      E.Box({
        flexDirection: 'row',
        gap: 1,
        children: [E.Text({ dimColor: true, children: 'Context' }), E.Text({ children: [bar.used, E.Text({ dimColor: true, children: bar.rest })] }), E.Text({ children: words.percent }), E.Text({ dimColor: true, children: words.tokens })],
      }),
    )
  }
  return E.Box({ flexDirection: 'column', ...minHeightOf(options.bodyRows), children })
}

// ------------------------------------------------------------ the chip

/**
 * The marks of one call under its tool row: an Svg image and the red word,
 * or glyphs where there is no Svg. `items`: how many memories the call took
 * (a listing's folded names each one), which the alt says; absent (a chip an
 * older version kept), the marks' own counts.
 */
export function chipTree(E: Table, marks: readonly ChipMark[], isSent: boolean, word: string | undefined, mode: Mode, items?: number): RenderElement {
  const parts: RenderChildren[] = []
  if (E.Svg !== undefined) {
    const strip = chipSvg(marks, isSent, mode)
    const count = marks.length === 0 ? 0 : (items ?? marks.reduce((a, m) => a + (m.count ?? 1), 0))
    parts.push(E.Svg({ source: strip.svg, alt: count === 0 ? (isSent ? 'sent' : 'nothing personal') : `${count} ${count === 1 ? 'memory' : 'memories'}${isSent ? ', sent' : ''}` }))
  } else {
    const glyphs = chipGlyphs(marks)
    if (glyphs.length === 0 && !isSent) parts.push(E.Text({ dimColor: true, children: '○' }))
    else parts.push(glyphRun(E, glyphs))
    if (isSent) parts.push(E.Text({ children: '→' }))
  }
  if (word !== undefined) parts.push(E.Text({ color: RED, weight: 'bold', size: 'caption', children: word }))
  return E.Box({ flexDirection: 'row', gap: 1, alignItems: 'center', children: parts })
}
