// The KITE pane in a Swiss flat design, drawn: pure functions from the task view
// (view.ts) to the list the pane shows (one group per source, one line per
// item) and the Svg markup strings beside it (the header, each line's chip,
// the hairlines, the context line). No `$`, no I/O. Titles, people and times
// reach only the values returned here, which live in the drawn tree alone and
// are never stored.
//
// Colour: a hook cannot learn whether the app shows light or dark, so `auto`
// draws every Svg once with CSS variables and sets them in a
// `prefers-color-scheme` block inside the Svg itself.

import type { Destination, ItemLevel, ItemSource, MemoryItem } from '../model'
import type { ChipMark, ContextFill } from '../../types'
import type { TaskItem, TaskView } from '../view'
import { LEVEL_RANK, isHeldNote } from '../model'
import { byId, newestDestinations, reasonWord } from '../view'
import { localDateTime, provenanceWords, SOURCE_NAMES } from '../items'
import { CHIP, chip as chipOf, chipNothing, chipWidth, naturalHeight, palette, pictogram } from './pictograms'
import type { Depth, Kind, Level, Palette, Theme } from './pictograms'

export type Mode = Theme | 'auto'

// ------------------------------------------------------------ colour

const TOKENS: readonly (readonly [keyof Palette, string])[] = [
  ['ground', 'g'],
  ['ink', 'i'],
  ['red', 'r'],
  ['onRed', 'o'],
  ['grey', 'y'],
  ['greyText', 't'],
  ['shelf', 's'],
  ['slot', 'l'],
]

function varsOf(theme: Theme): string {
  return TOKENS.map(([name, token]) => `--k${token}:${palette[theme][name]}`).join(';')
}

/** The two palettes as CSS variables, switched by the app's own mode. */
const AUTO_STYLE = `svg{${varsOf('light')}}@media (prefers-color-scheme:dark){svg{${varsOf('dark')}}}`

/** The palette a mode draws with; `auto` draws dark and swaps the values for variables after. */
function themeOf(mode: Mode): Theme {
  return mode === 'auto' ? 'dark' : mode
}

/** Under `auto`, every dark palette value in an attribute becomes its variable (the dark values are all distinct). */
function paint(markup: string, mode: Mode): string {
  if (mode !== 'auto') return markup
  let out = markup
  for (const [name, token] of TOKENS) out = out.split(`"${palette.dark[name]}"`).join(`"var(--k${token})"`)
  return out
}

const n = (v: number): string => String(Math.round(v * 100) / 100)

/**
 * One Svg document: transparent, so the host's ground shows through.
 * `isStretched`: drawn to fill whatever box the surface gives it, out of
 * proportion (`preserveAspectRatio="none"`): a rule or a bar across the
 * content, whose width only the surface knows. `top`: where its window
 * starts down a taller drawing (a slice of the route map).
 */
export function svgDoc(w: number, h: number, inner: string, mode: Mode, css = '', isStretched = false, top = 0): string {
  const style = `${mode === 'auto' ? AUTO_STYLE : ''}${css}`
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${n(w)}" height="${n(h)}" viewBox="0 ${n(top)} ${n(w)} ${n(h)}"${isStretched ? ' preserveAspectRatio="none"' : ''}>${style === '' ? '' : `<style>${style}</style>`}${paint(inner, mode)}</svg>`
}

// ------------------------------------------------------------ grid

/** An object's width as a fraction of the reference width it is drawn at: 82 px in the detail pictogram. */
const WIDTH: Record<Kind, number> = { event: 1, mail: 1, recording: 1, doc: 0.56, note: 0.56, image: 1, key: 1, chat: 0.7, contact: 0.8, screen: 0.8, folder: 1 }

export type Geometry = {
  /**
   * The body's width the drawings are made for (MIN_W to MAX_W): at most
   * the body's own, since a cell is never narrower than CELL_PX.
   */
  W: number
  /** Side inset: the host's own padding step on the desktop (16 px narrow, 24 wide), cells on the terminal. */
  M: number
  /** Content width inside the inset: the widest a drawing at the head of a line is made. */
  CW: number
  isNarrow: boolean
}

/** Widest drawing: past it the lines keep this width. */
const MAX_W = 600
/**
 * Narrowest drawing. Down to it everything is drawn at the body's own
 * width, so the host lines and the drawings share one edge; a body
 * narrower still gets the MIN_W drawings scaled down whole (sizedSvg).
 */
export const MIN_W = 240

export function geometryOf(width: number): Geometry {
  const W = Math.round(Math.min(MAX_W, Math.max(MIN_W, Number.isFinite(width) ? width : 400)))
  const isNarrow = W < 360
  const M = isNarrow ? 16 : 24
  return { W, M, CW: W - M * 2, isNarrow }
}

// ------------------------------------------------------------ text measure

function isWide(ch: string): boolean {
  const c = ch.codePointAt(0) ?? 0
  return (
    (c >= 0x1100 && c <= 0x115f) ||
    (c >= 0x2e80 && c <= 0xa4cf) ||
    (c >= 0xac00 && c <= 0xd7a3) ||
    (c >= 0xf900 && c <= 0xfaff) ||
    (c >= 0xfe30 && c <= 0xfe4f) ||
    (c >= 0xff00 && c <= 0xff60) ||
    (c >= 0xffe0 && c <= 0xffe6) ||
    (c >= 0x1f300 && c <= 0x1faff) ||
    (c >= 0x20000 && c <= 0x3fffd)
  )
}

/** A character's width in units. */
export type Weigh = (ch: string) => number

/** Plain counting: every narrow character one unit, a wide one (CJK) about two. */
const narrowWeigh: Weigh = ch => (isWide(ch) ? 1.9 : 1)

/** Width in units, by `weigh` (narrowWeigh when absent). */
export function unitsOf(text: string, weigh: Weigh = narrowWeigh): number {
  let u = 0
  for (const ch of text) u += weigh(ch)
  return u
}

/**
 * `text` cut to `max` units, an ellipsis at the cut: at its end, or at its
 * start when `keepTail` (a label whose end tells it apart).
 */
export function clipUnits(text: string, max: number, weigh: Weigh = narrowWeigh, keepTail = false): string {
  if (unitsOf(text, weigh) <= max) return text
  const room = max - weigh('…')
  const chars = Array.from(keepTail ? text.replace(/^…/, '') : text)
  if (keepTail) chars.reverse()
  let u = 0
  let out = ''
  for (const ch of chars) {
    const w = weigh(ch)
    if (u + w > room) break
    out = keepTail ? ch + out : out + ch
    u += w
  }
  return keepTail ? `…${out.trimStart()}` : `${out.trimEnd()}…`
}

/**
 * About how wide the desktop draws a body cell, in px: 8.4 in its own face,
 * 8.8 in the system one. For a room measured so a place fills it; the
 * drawings' own bound stays CELL_PX.
 */
export const CELL_SEEN_PX = 8.6

/** A placeWeigh unit as the desktop draws it, in px. */
export const PLACE_UNIT_PX = 7.6

/**
 * A place word's width in the host's proportional face, in units of
 * PLACE_UNIT_PX: thin letters and dots less, m and w more, capitals a little
 * more. Made from the desktop's measured widths.
 */
export const placeWeigh: Weigh = ch => {
  if (isWide(ch)) return 1.9
  if (/[il.,:;'|!]/.test(ch)) return 0.5
  if (/[ftrj\-/ ]/.test(ch)) return 0.65
  if (/[mwMW]/.test(ch)) return 1.45
  if (ch === 'I') return 0.55
  if (/[A-Z]/.test(ch)) return 1.15
  return 1
}

/** A place word that is a host: it has a dot, or is an IP literal in brackets. A label (`Web`, `GitHub`) is not. */
export function isHostWord(word: string): boolean {
  return word.startsWith('[') || /^[^\s.]+(?:\.[^\s.]+)+$/.test(word)
}

/**
 * A host's registrable domain, the part that names who received it: its last
 * two labels, three under a short second-level label (`example.co.uk`).
 * Undefined for an IP literal or a label.
 */
function domainOf(host: string): string | undefined {
  if (!isHostWord(host) || host.startsWith('[') || /^\d+(?:\.\d+){3}$/.test(host)) return undefined
  const labels = host.split('.')
  return labels.slice(labels.length > 2 && labels.at(-2)!.length <= 3 ? -3 : -2).join('.')
}

/** `text` cut at its end to `max` units, the cut never left on a dot, dash or underscore. */
function cutEnd(text: string, max: number, weigh: Weigh): string {
  const cut = clipUnits(text, max, weigh)
  return cut.endsWith('…') && cut !== text ? `${cut.slice(0, -1).replace(/[.\-_\s]+$/, '')}…` : cut
}

/** Whether a place drawn in `max` units keeps the part that names who received it: whole, or its domain whole. */
export function keepsDomain(place: string, max: number, weigh: Weigh = placeWeigh): boolean {
  if (unitsOf(place, weigh) <= max) return true
  const domain = domainOf(place)
  return domain !== undefined && unitsOf(`…${domain}`, weigh) <= max
}

/**
 * A domain too long for `max` units, cut at its end: after its whole labels
 * that fit (`example-analytics…`) when they fill most of the room, else
 * inside a label (`a.exam…`, not `a…`).
 */
function cutDomain(domain: string, max: number, weigh: Weigh): string {
  const labels = domain.split('.')
  let kept = ''
  for (const label of labels.slice(0, -1)) {
    const more = kept === '' ? label : `${kept}.${label}`
    if (unitsOf(`${more}…`, weigh) > max) break
    kept = more
  }
  return kept !== '' && unitsOf(`${kept}…`, weigh) >= max * 0.6 ? `${kept}…` : cutEnd(domain, max, weigh)
}

/**
 * A place cut to `max` units. Whole when it fits. A host keeps its end, the
 * labels that name who received it (`…example-analytics.com`), with as many
 * labels before them as fit; when even its domain does not fit, the domain is
 * cut at its end. A label is cut at its end.
 */
export function clipHost(place: string, max: number, weigh: Weigh = placeWeigh): string {
  if (unitsOf(place, weigh) <= max) return place
  const domain = domainOf(place)
  if (domain === undefined) return cutEnd(place, max, weigh)
  if (unitsOf(`…${domain}`, weigh) > max) return cutDomain(domain, max, weigh)
  const labels = place.split('.')
  let kept = domain
  for (let i = labels.length - domain.split('.').length - 1; i >= 0; i--) {
    const more = `${labels[i]}.${kept}`
    if (unitsOf(`…${more}`, weigh) > max) break
    kept = more
  }
  return `…${kept}`
}

// ------------------------------------------------------------ items

/** One drawn item: an item, or an aggregate of items drawn as one stack. */
export type DrawItem = {
  /** The item it opens (a stack: its first member). */
  id: string
  /** Every item it stands for, in order. */
  members: string[]
  kind: Kind
  level: ItemLevel
  depth: Depth
  /** 1, or 2 to 5 sheets for an aggregate. */
  layers: number
  /** How many items it stands for. */
  count: number
  isStack: boolean
  /** The item's title; a stack's count and noun (`20 threads`). */
  title: string
  /** A stack's noun, such as `threads`. */
  noun?: string
  /** A high item's reason word. */
  word?: string
  isHeld?: boolean
  text?: { top?: string; main?: string }
  seed: number
  subject?: 'person' | 'scene'
  /** Slots it takes of the cap: a key two. */
  span: number
}

/** Fixed: positions stay put across the task. */
export const SOURCE_ORDER: readonly ItemSource[] = ['calendar', 'mail', 'meetings', 'chat', 'docs', 'memory', 'shared', 'keys', 'files', 'photos', 'screen', 'contacts', 'browser', 'other']

export { SOURCE_NAMES } from '../items'

export const SLOT_KIND: Record<ItemSource, Kind> = {
  calendar: 'event',
  mail: 'mail',
  meetings: 'recording',
  chat: 'chat',
  docs: 'doc',
  memory: 'note',
  shared: 'note',
  keys: 'key',
  files: 'folder',
  photos: 'image',
  screen: 'screen',
  contacts: 'contact',
  browser: 'screen',
  other: 'doc',
}

/** Stores every machine has, shown at the start beside the connected ones. */
const LOCAL_SOURCES: readonly ItemSource[] = ['memory', 'keys', 'files']

const DEPTH_RANK: Record<TaskItem['depth'], number> = { full: 4, excerpt: 3, subject: 2, unknown: 2, name: 1 }

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

const pad2 = (v: number): string => String(v).padStart(2, '0')

function hhmm(d: Date): string {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function isMidnight(d: Date): boolean {
  return d.getHours() === 0 && d.getMinutes() === 0
}

function isSameDay(a: number, b: number): boolean {
  const x = new Date(a)
  const y = new Date(b)
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate()
}

function seedOf(id: string): number {
  let h = 7
  for (let i = 0; i < id.length; i++) h = (Math.imul(h, 31) + id.charCodeAt(i)) >>> 0
  return (h % 97) + 1
}

const PERSON = /passport|photo ?id|driver'?s? ?licen[cs]e|licen[cs]e|portrait|selfie|headshot|\bface\b|\bid ?card|身份证|护照|驾照|证件|头像|自拍/i

/** Depth for drawing: an unparsed result is drawn as its subject line. */
function drawDepth(depth: TaskItem['depth']): Depth {
  return depth === 'unknown' ? 'subject' : depth
}

const NOUNS: Record<Kind, string> = {
  event: 'events',
  mail: 'threads',
  recording: 'meetings',
  doc: 'files',
  image: 'images',
  note: 'notes',
  key: 'keys',
  chat: 'chats',
  contact: 'contacts',
  screen: 'screens',
  folder: 'files',
}

/** What a stack of `kind` items is called in its line (`threads`, `private notes`). */
export function nounOf(kind: Kind, source: ItemSource, level?: ItemLevel): string {
  const noun = source === 'docs' && (kind === 'doc' || kind === 'folder') ? 'documents' : NOUNS[kind]
  return level === 'private' ? `private ${noun}` : noun
}

function layersFor(count: number): number {
  return count <= 1 ? 1 : count <= 5 ? 2 : count <= 20 ? 3 : count <= 80 ? 4 : 5
}

function single(item: TaskItem): DrawItem {
  const kind = item.kind
  const isStack = item.isStack === true
  const count = isStack ? Math.max(1, item.count ?? 1) : 1
  const noun = nounOf(kind, item.source)
  const out: DrawItem = {
    id: item.id,
    members: [item.id],
    kind,
    level: item.level,
    depth: drawDepth(item.depth),
    layers: isStack ? Math.max(2, layersFor(count)) : 1,
    count,
    isStack,
    title: isStack ? `${count} ${noun}` : item.title !== '' ? item.title : kind,
    seed: seedOf(item.id),
    span: kind === 'key' || (kind === 'recording' && (item.minutes ?? 0) > 45) ? 2 : 1,
  }
  if (isStack) out.noun = noun
  if (item.level === 'high') {
    const word = reasonWord(item)
    if (word !== undefined) out.word = word
  }
  if (isHeldNote(item)) out.isHeld = true
  if (kind === 'event' && item.when !== undefined) {
    const d = new Date(item.when)
    out.text = isMidnight(d) ? { top: (DAYS[d.getDay()] ?? '').toUpperCase(), main: String(d.getDate()) } : { top: (DAYS[d.getDay()] ?? '').toUpperCase(), main: hhmm(d) }
  }
  if (kind === 'image') out.subject = item.reason === 'identity' || PERSON.test(item.title) ? 'person' : 'scene'
  return out
}

function commonest<T>(values: readonly T[]): T | undefined {
  const tally = new Map<T, number>()
  let best: T | undefined
  let most = 0
  for (const v of values) {
    const c = (tally.get(v) ?? 0) + 1
    tally.set(v, c)
    if (c > most) {
      most = c
      best = v
    }
  }
  return best
}

/** Several items as one stack: its count and noun its name, the two-layer chip its mark. */
function stackOf(members: readonly TaskItem[], source: ItemSource, asFolder: boolean): DrawItem {
  const first = members[0]!
  const count = members.reduce((a, item) => a + (item.isStack === true ? Math.max(1, item.count ?? 1) : 1), 0)
  const level = members.reduce<ItemLevel>((a, item) => (LEVEL_RANK[item.level] > LEVEL_RANK[a] ? item.level : a), 'ordinary')
  const kind: Kind = asFolder ? 'folder' : (commonest(members.map(item => item.kind)) ?? first.kind)
  const depth = commonest(members.map(item => item.depth)) ?? first.depth
  const noun = nounOf(kind, source)
  const out: DrawItem = {
    id: first.id,
    members: members.map(item => item.id),
    kind,
    level,
    depth: drawDepth(depth),
    layers: Math.max(2, layersFor(count)),
    count,
    isStack: true,
    title: `${count} ${noun}`,
    noun,
    seed: seedOf(first.id),
    span: kind === 'key' ? 2 : 1,
  }
  if (level === 'high') {
    const word = commonest(members.map(item => reasonWord(item)).filter((w): w is string => w !== undefined))
    if (word !== undefined) out.word = word
  }
  return out
}

function byRowOrder(a: TaskItem, b: TaskItem): number {
  return (
    LEVEL_RANK[b.level] - LEVEL_RANK[a.level] ||
    Number(a.isStack === true) - Number(b.isStack === true) ||
    DEPTH_RANK[b.depth] - DEPTH_RANK[a.depth] ||
    (a.when ?? Infinity) - (b.when ?? Infinity) ||
    (a.at ?? 0) - (b.at ?? 0) ||
    byId(a.id, b.id)
  )
}

const slotsOf = (items: readonly { span: number }[]): number => items.reduce((a, item) => a + item.span, 0)

/** The most slots one source's lines take before the rest fold into stacks. */
const ROW_SLOTS = 8

/**
 * A source's items as drawn items, high first, at most `maxSlots` slots.
 * Past that: highs stay single up to 4, private items read in full or in
 * part up to 3 (both in 8 slots, more in a wider cap), and the rest fold
 * into one stack per class (private, ordinary, names; files seen by name
 * into one folder). Slots still free after that go to the next items in
 * row order, one by one, while the fold still fits: one item past the cap
 * never hides a whole group behind a nameless line. Pure.
 */
export function aggregate(items: readonly TaskItem[], source: ItemSource, maxSlots = ROW_SLOTS): DrawItem[] {
  const sorted = [...items].sort(byRowOrder)
  const singles = sorted.map(item => single(item))
  if (sorted.length <= maxSlots && slotsOf(singles) <= maxSlots) return singles
  const highs = sorted.filter(item => item.level === 'high')
  const highCap = Math.max(1, Math.floor((maxSlots * 4) / ROW_SLOTS))
  const keepHigh = highs.slice(0, highCap)
  const restHigh = highs.slice(highCap)
  const deep = sorted.filter(item => item.level === 'private' && item.isStack !== true && (item.depth === 'full' || item.depth === 'excerpt'))
  // Kept single beside the highs: private items read in full or in part first, then whatever the fill pass adds.
  const keepDeep = deep.slice(0, Math.floor((maxSlots * 3) / ROW_SLOTS))
  const build = (): DrawItem[] => {
    const held = new Set([...keepHigh, ...keepDeep])
    const rest = sorted.filter(item => !held.has(item) && item.level !== 'high')
    const named = rest.filter(item => item.depth === 'name')
    const priv = rest.filter(item => item.depth !== 'name' && item.level === 'private')
    const ord = rest.filter(item => item.depth !== 'name' && item.level === 'ordinary')
    const group = (members: TaskItem[], asFolder = false): DrawItem[] =>
      members.length === 0 ? [] : members.length === 1 && members[0]?.isStack !== true && !asFolder ? [single(members[0]!)] : [stackOf(members, source, asFolder)]
    return [
      ...keepHigh.map(item => single(item)),
      ...(restHigh.length > 0 ? [stackOf(restHigh, source, false)] : []),
      ...keepDeep.map(item => single(item)),
      ...group(priv),
      ...group(ord),
      ...group(named, source === 'files' && named.length > 1),
    ]
  }
  let out = build()
  while (slotsOf(out) > maxSlots) {
    if (keepDeep.length > 0) keepDeep.pop()
    else if (keepHigh.length > 1) restHigh.unshift(keepHigh.pop()!)
    else break
    out = build()
  }
  // The fill: free slots name the next items in row order, while the rest still folds into the cap.
  for (const item of sorted) {
    if (keepHigh.includes(item) || keepDeep.includes(item)) continue
    const isHigh = item.level === 'high'
    if (isHigh) {
      restHigh.splice(restHigh.indexOf(item), 1)
      keepHigh.push(item)
    } else keepDeep.push(item)
    const rebuilt = build()
    if (slotsOf(rebuilt) > maxSlots) {
      if (isHigh) {
        keepHigh.pop()
        restHigh.unshift(item)
      } else keepDeep.pop()
      break
    }
    out = rebuilt
  }
  return out
}

// ------------------------------------------------------------ the list

/** A destination, a high-risk reason, or a grey Held label. */
export type Tag = { word: string; more?: number; isHeld?: boolean }

/** One line of the list: its chip, its name, its tag. */
export type ListLine = {
  /** Opens either a single item or the list of members of a stack. */
  id: string
  /** Every item it stands for, in order: what ↑ ↓ walk. */
  members: string[]
  kind: Kind
  level: ItemLevel
  depth: Depth
  /** 1, or 2 for a stack: the chip's two-layer form. */
  layers: number
  count: number
  isStack: boolean
  name: string
  tag?: Tag
  /** Origin text that adds to the group heading, in the right column. */
  origin?: string
  isOriginFolder?: boolean
  /**
   * Where it is, said only when another line of its group has the same name:
   * a file's folder, a note's project. Drawn dim after the name; never stored.
   */
  where?: string
  /** The `where` reads from its end (a note's project key): cut at its start where it must be cut. */
  isWhereTail?: boolean
  /** Its tag is a place it was carried to (not the reason word). */
  isSent?: boolean
}

/** One source: its name and item count, its lines. */
export type ListGroup = { source: ItemSource; name: string; count: number; origin?: string; isOriginFolder?: boolean; lines: ListLine[] }

export type Delivery = { provider: string; count: number; places: { name: string; count: number }[] }

/** The three numbers over the route map: items carried to a place other than the provider, high items, every item. */
export type Stats = { sent: number; high: number; taken: number }

/** A list chip's look: what lineChipSvg draws. */
export type ChipLook = { kind: Kind; level: ItemLevel; depth: Depth; layers: number }

/** A source on the route map: its highest-level line's chip, its name and count, the places its items were carried to. */
export type RouteSource = { source: ItemSource; name: string; count: number; chip: ChipLook; isInk: boolean; places: string[] }

/**
 * A place on the route map: the provider in ink, a place a memory was carried
 * to in red; once the person opens them, a place the agent sent to with none
 * of their memories, dim.
 */
export type RoutePlace = { name: string; count: number; tone: 'ink' | 'red' | 'dim' }

/**
 * The route map: one row per source, top to bottom in the list's order (and
 * rows with an empty left side where the places outnumber the sources), each
 * with the place that sits at its height; and the curves between them.
 */
export type Route = {
  rows: { source?: RouteSource; place?: RoutePlace }[]
  /** From a source row to a place row: grey to the provider, red to a place one of its items was carried to. */
  lines: { from: number; to: number; isRed: boolean }[]
  /** The places the agent sent to with none of the person's memories, newest first: one dim line under the map until opened. */
  idle: string[]
}

export type PaneModel = {
  /** `loading`: the session's transcript is still being read back; `start`: nothing taken yet; `list`: the groups. */
  state: 'loading' | 'start' | 'list'
  groups: ListGroup[]
  /** At the start: the stores within reach, in source order. */
  reach: ItemSource[]
  /** Present as soon as an item was taken or an outbound call was observed. */
  delivery?: Delivery
  /** The list's three numbers (state `list`). */
  stats?: Stats
  /** The route map (state `list`). */
  route?: Route
  /** The lines that matter, sent first then high, in the list's order (state `list`). */
  risk?: ListLine[]
}

/** A stack's origin must hold for every actual member, including names folded by extraction. */
export function memberOrigin(items: readonly MemoryItem[]): { origin?: MemoryItem['origin']; loadedAtStart: boolean; importedFrom?: string } {
  const first = items[0]?.origin
  const origin = first && items.every(item => item.origin?.label === first.label && item.origin.folder === first.folder) ? first : undefined
  const loadedAtStart = items.length > 0 && items.every(item => item.loadedAtStart || item.connector === 'Context')
  const agent = items[0]?.importedFrom
  return { origin, loadedAtStart, ...(agent !== undefined && items.every(item => item.importedFrom === agent) ? { importedFrom: agent } : {}) }
}

function headingOrigin(source: ItemSource, items: readonly MemoryItem[]): Pick<ListGroup, 'origin' | 'isOriginFolder'> {
  const leaves = items.flatMap(item => item.members ?? [item])
  if (source === 'files' && leaves.every(item => item.origin?.label === 'yours' || item.origin?.label === 'your instructions')) return { origin: 'yours' }
  const { origin } = memberOrigin(leaves)
  if (origin?.label === 'yours' && origin.folder) return { origin: origin.folder, isOriginFolder: true }
  return origin ? { origin: origin.label } : {}
}

/** A drawn item as a line: a stack is `N more <noun>` under other lines of its group, `N <noun>` alone. */
function lineOf(item: DrawItem, isFirst: boolean, byId: ReadonlyMap<string, TaskItem>, heading: string | undefined): ListLine {
  const name = item.isStack && item.noun !== undefined ? `${item.count}${isFirst ? '' : ' more'} ${item.noun}` : item.title
  const owners = item.members.map(id => byId.get(id)!)
  const leaves = owners.flatMap(owner => owner.members ?? [owner])
  const members = leaves.map(member => member.id)
  const id = item.isStack ? `stack:${item.id}` : item.id
  const line: ListLine = { id, members, kind: item.kind, level: item.level, depth: item.depth, layers: item.isStack ? 2 : 1, count: item.count, isStack: item.isStack, name }
  const places = owners.flatMap(owner => owner.destinations ?? [])
  const tag = tagOf(item, places)
  if (tag !== undefined) {
    line.tag = tag
    if (places.length > 0) line.isSent = true
  } else {
    const { origin, loadedAtStart, importedFrom } = memberOrigin(leaves)
    // Taken in the agent this conversation continues: that is the line's one origin; its folder stays in the detail.
    if (importedFrom !== undefined) {
      line.origin = provenanceWords({ importedFrom }).join(', ')
      return line
    }
    if (item.isStack && !origin) return line
    const folder = origin?.label === 'yours' ? origin.folder : undefined
    const base = folder ?? origin?.label
    const words = [base !== heading ? base : undefined, ...provenanceWords({ loadedAtStart })]
    const label = words.filter(Boolean).join(', ')
    if (label) line.origin = label
    if (folder && folder !== heading) line.isOriginFolder = true
  }
  return line
}

/** The newest further destination takes precedence over any high reason or Held. */
export function tagOf(item: Pick<DrawItem, 'level' | 'word' | 'isHeld'>, places: readonly Destination[] = []): Tag | undefined {
  const sorted = newestDestinations(places)
  if (sorted[0]) return { word: sorted[0].name, ...(sorted.length > 1 ? { more: sorted.length - 1 } : {}) }
  if (item.isHeld) return { word: 'Held', isHeld: true }
  return item.level === 'high' && item.word !== undefined ? { word: item.word } : undefined
}

/** Each merged memory contributes once to any place that received it. */
function deliveryOf(view: TaskView, count: number): Delivery {
  const byName = new Map<string, { name: string; count: number; at: number }>()
  for (const place of newestDestinations(view.outbound)) byName.set(place.name, { ...place, count: 0 })
  for (const item of view.sources.flatMap(source => source.items)) {
    for (const place of newestDestinations(item.destinations ?? [])) {
      const tally = byName.get(place.name)
      const count = place.count ?? 1
      if (tally === undefined) byName.set(place.name, { ...place, count })
      else {
        tally.count += count
        tally.at = Math.max(tally.at, place.at)
      }
    }
  }
  const places = [...byName.values()].sort((a, b) => b.at - a.at)
  return { provider: view.provider, count, places: places.map(({ name, count }) => ({ name, count })) }
}

/** The send's local time, including the date when the day differs. */
export function destinationTime(at: number, now: number): string {
  return at > 0 ? (isSameDay(at, now) ? hhmm(new Date(at)) : localDateTime(at)) : ''
}

/**
 * The list the pane shows: one group per source in source order, each its
 * name, its item count and one line per drawn item (aggregate's cap, so a
 * long source folds into `N more` lines). Before anything is taken: the
 * reachable stores; while the transcript is read back: nothing.
 */
export function paneModel(view: TaskView): PaneModel {
  if (view.status === 'loading') return { state: 'loading', groups: [], reach: [] }
  if (view.counts.items === 0) {
    const reach = new Set<ItemSource>([...view.untouchedSources.map(c => c.source), ...LOCAL_SOURCES])
    return { state: 'start', groups: [], reach: SOURCE_ORDER.filter(source => reach.has(source)), ...(view.outbound.length ? { delivery: deliveryOf(view, 0) } : {}) }
  }
  const bySource = new Map(view.sources.map(s => [s.source, s.items] as const))
  const groups: ListGroup[] = []
  const sources: RouteSource[] = []
  for (const source of SOURCE_ORDER) {
    const items = bySource.get(source)
    if (items === undefined || items.length === 0) continue
    const drawn = aggregate(items, source)
    const byId = new Map(items.map(item => [item.id, item] as const))
    const heading = headingOrigin(source, items)
    const lines = drawn.map((one, i) => lineOf(one, i === 0, byId, heading.origin))
    if (source !== 'keys') toldApart(lines, new Map(items.map(item => [item.id, item.ref] as const)))
    const group: ListGroup = { source, name: SOURCE_NAMES[source], count: drawn.reduce((a, one) => a + one.count, 0), ...heading, lines }
    groups.push(group)
    sources.push(routeSourceOf(group, items))
  }
  const count = groups.reduce((total, group) => total + group.count, 0)
  const delivery = deliveryOf(view, count)
  const items = view.sources.flatMap(source => source.items)
  return {
    state: 'list',
    groups,
    reach: [],
    delivery,
    stats: { sent: items.reduce((a, item) => a + sentCount(item), 0), high: items.reduce((a, item) => a + highCount(item), 0), taken: count },
    route: routeOf(delivery.provider, count, sources, delivery.places),
    risk: riskLines(groups),
  }
}

// ------------------------------------------------------------ the route map

/** How many memories an item stands for that were carried to a place: a stack's members once each, whatever the places. */
function sentCount(item: TaskItem): number {
  const places = item.destinations ?? []
  if (places.length === 0) return 0
  if (item.isStack !== true) return 1
  const members = (item.members ?? []).filter(member => (member.destinations ?? []).length > 0).length
  return Math.max(1, members, ...places.map(place => place.count ?? 1))
}

/** How many high memories an item stands for: a high stack's every member. */
function highCount(item: TaskItem): number {
  if (item.level !== 'high') return 0
  return item.isStack === true ? Math.max(1, item.count ?? 1) : 1
}

/**
 * A group as the route map's left side shows it: its store's own mark (as
 * the start block draws it, so every row is known by its look: files a
 * folder, notes a note) at its highest-level line's level and depth, two
 * layers for more than one item.
 */
function routeSourceOf(group: ListGroup, items: readonly TaskItem[]): RouteSource {
  const top = group.lines.reduce((a, line) => (LEVEL_RANK[line.level] > LEVEL_RANK[a.level] ? line : a), group.lines[0]!)
  const places = new Set<string>()
  for (const item of items) for (const one of [item, ...(item.members ?? [])]) for (const place of one.destinations ?? []) places.add(place.name)
  return {
    source: group.source,
    name: group.name,
    count: group.count,
    chip: { kind: SLOT_KIND[group.source] ?? top.kind, level: top.level, depth: top.depth, layers: group.count > 1 ? 2 : 1 },
    isInk: group.lines.some(line => line.level !== 'ordinary'),
    places: [...places],
  }
}

/**
 * Where everything sits on the route map. The provider at the middle row;
 * a place a memory was carried to sits at the row of the first source that
 * carried there, so its red line runs flat (the nearest free row when that
 * one is taken, the row above first); where those places outnumber the
 * sources, rows with an empty left side are added. Places the agent sent to
 * with none of the person's memories get no row: they are `idle`, one dim
 * line under the map. Every source has a grey line to the provider and a red
 * one to each place one of its items was carried to. Pure.
 */
export function routeOf(provider: string, taken: number, sources: readonly RouteSource[], places: readonly { name: string; count: number }[]): Route {
  const others = places.filter(place => place.name !== provider)
  const reds = others.filter(place => place.count > 0)
  const idle = others.filter(place => !(place.count > 0)).map(place => place.name)
  const total = Math.max(sources.length, 1 + reds.length)
  const rows: Route['rows'] = Array.from({ length: total }, (_, i) => (sources[i] !== undefined ? { source: sources[i] } : {}))
  const middle = Math.floor((total - 1) / 2)
  rows[middle]!.place = { name: provider, count: taken, tone: 'ink' }
  const rowOf = new Map<string, number>()
  const isFree = (row: number): boolean => row >= 0 && row < total && rows[row]!.place === undefined
  for (const place of reds) {
    const from = Math.max(0, sources.findIndex(source => source.places.includes(place.name)))
    let at = from
    for (let d = 0; !isFree(at) && d < total; d++) at = isFree(from - d - 1) ? from - d - 1 : from + d + 1
    rows[at]!.place = { name: place.name, count: place.count, tone: 'red' }
    rowOf.set(place.name, at)
  }
  const lines: Route['lines'] = []
  sources.forEach((_, i) => lines.push({ from: i, to: middle, isRed: false }))
  sources.forEach((source, i) => {
    for (const name of source.places) {
      const to = rowOf.get(name)
      if (to !== undefined) lines.push({ from: i, to, isRed: true })
    }
  })
  return { rows, lines, idle }
}

/**
 * The route map with its idle places opened: each dim, newest first, in the
 * free rows under the provider, then in rows of their own below. No line
 * reaches them, and no row above moves, so the curves stay as they were. Pure.
 */
export function openRoute(route: Route): Route {
  if (route.idle.length === 0) return route
  const rows = route.rows.map(row => ({ ...row }))
  let at = Math.max(0, rows.findIndex(row => row.place?.tone === 'ink')) + 1
  for (const name of route.idle) {
    while (at < rows.length && rows[at]!.place !== undefined) at++
    if (at >= rows.length) rows.push({})
    rows[at]!.place = { name, count: 0, tone: 'dim' }
    at++
  }
  return { ...route, rows }
}

/** The lines that matter: every line carried to a place other than the provider, then every high one, each in the list's order. */
export function riskLines(groups: readonly ListGroup[]): ListLine[] {
  const all = groups.flatMap(group => group.lines)
  return [...all.filter(line => line.isSent === true), ...all.filter(line => line.isSent !== true && line.level === 'high')]
}

/** The route map's row pitch: the 24 px chip centred. */
export const ROUTE_PITCH = 32

/** The content width under which the route map's source side takes 48% and its drawing its narrowest, so names and places keep their room. */
export const ROUTE_TIGHT_CW = 300

/** The route drawing's width: 58 px at a 320 px content, in step with it, never under 40; 40 on a tight pane. */
export function routeWidth(cw: number): number {
  const c = Number.isFinite(cw) ? cw : 320
  return c < ROUTE_TIGHT_CW ? 40 : Math.max(40, Math.round((58 * c) / 320))
}

let routeHeld: { key: string; out: { width: number; slices: string[] } } | undefined

/**
 * The route drawing, cut into one slice per row: every slice is the whole
 * drawing seen through its row's band (its own viewBox), one width and the
 * row pitch tall, so slices stacked edge to edge read as one drawing and no
 * row's height depends on a font. A curve runs from the left edge at its
 * source row to the right edge at its place row (control points at 55% and
 * 45% of the width); grey 0.75 px to the provider, red 1.5 px to a place a
 * memory was carried to; a dot at the place end. Made once per change of
 * what it shows: a redraw hands the surface the same sources.
 */
export function routeSlices(route: Route, cw: number, mode: Mode): { width: number; slices: string[] } {
  const w = routeWidth(cw)
  const key = `${mode}|${w}|${route.rows.length}|${route.lines.map(l => `${l.from}-${l.to}-${l.isRed ? 1 : 0}`).join(',')}`
  if (routeHeld?.key === key) return routeHeld.out
  const pal = palette[themeOf(mode)]
  const y = (row: number): number => row * ROUTE_PITCH + ROUTE_PITCH / 2
  const curve = (from: number, to: number, colour: string, width: number): string =>
    `<path d="M0,${n(y(from))} C${n(w * 0.55)},${n(y(from))} ${n(w * 0.45)},${n(y(to))} ${n(w)},${n(y(to))}" fill="none" stroke="${colour}" stroke-width="${width}"/>`
  const grey = route.lines.filter(line => !line.isRed)
  const red = route.lines.filter(line => line.isRed)
  let s = grey.map(line => curve(line.from, line.to, pal.grey, 0.75)).join('') + red.map(line => curve(line.from, line.to, pal.red, 1.5)).join('')
  for (const to of new Set(grey.map(line => line.to))) s += `<circle cx="${n(w)}" cy="${n(y(to))}" r="1.6" fill="${pal.grey}"/>`
  for (const to of new Set(red.map(line => line.to))) s += `<circle cx="${n(w)}" cy="${n(y(to))}" r="2" fill="${pal.red}"/>`
  const out = { width: w, slices: route.rows.map((_, row) => svgDoc(w, ROUTE_PITCH, s, mode, '', false, row * ROUTE_PITCH)) }
  routeHeld = { key, out }
  return out
}

/**
 * Where a ref is, as a short label: for a note the agent keeps, its
 * project's folder key (`~/.claude/projects/<key>/memory/x.md`, the key the
 * working folder with every `/` written `-`, which cannot be read back
 * reliably) without its `-Users-<name>-` head, its tail kept; for a path,
 * its folder, `up` levels of it. Undefined for anything else.
 */
function whereOf(ref: string | undefined, up: number): { label: string; isTail: boolean } | undefined {
  if (ref === undefined || ref === '') return undefined
  const project = /\/\.claude\/projects\/([^/]+)\/memory\//.exec(ref)?.[1]
  if (project !== undefined) {
    const key = project.replace(/^-(?:Users|home)-[^-]+-/, '').replace(/^-+/, '')
    if (key === '') return undefined
    return { label: key.length > 24 ? `…${key.slice(-23)}` : key, isTail: true }
  }
  const path = ref.replace(/#.*$/, '')
  if (!path.startsWith('/') && !path.startsWith('~')) return undefined
  const dirs = path.replace(/\/+$/, '').split('/').slice(0, -1).filter(part => part !== '' && part !== '~')
  if (dirs.length === 0) return undefined
  // One level up while two read the same: the folder that tells them apart leads.
  return { label: dirs.slice(-Math.min(up, dirs.length)).join('/'), isTail: false }
}

/**
 * Lines of one group that share a name (README.md in two folders, MEMORY of
 * two projects) get `where`: the folder, one level further up while two of
 * them still read the same. Left alone when they cannot be told apart.
 */
function toldApart(lines: ListLine[], refOf: ReadonlyMap<string, string | undefined>): void {
  const byName = new Map<string, ListLine[]>()
  for (const line of lines) {
    if (line.isStack) continue
    byName.set(line.name, [...(byName.get(line.name) ?? []), line])
  }
  for (const same of byName.values()) {
    if (same.length < 2 || (same.every(line => line.origin) && new Set(same.map(line => line.origin)).size === same.length)) continue
    for (let up = 1; up <= 3; up++) {
      const labels = same.map(line => whereOf(refOf.get(line.id), up))
      if (labels.some(label => label === undefined)) break
      if (new Set(labels.map(label => label!.label)).size === labels.length) {
        same.forEach((line, i) => {
          line.where = labels[i]!.label
          if (labels[i]!.isTail) line.isWhereTail = true
        })
        break
      }
    }
  }
}

/** Every item id in drawn order: every group top to bottom, a stack's members in place. What ↑ ↓ walk. */
export function walkOrder(model: PaneModel): string[] {
  return model.groups.flatMap(group => group.lines.flatMap(line => line.isStack ? [line.id, ...line.members] : [line.id]))
}

// ------------------------------------------------------------ header

export const WORDMARK = 'Memory Console'

/** The wordmark glyph's size: a 12 px square, its top right quarter cut away. */
export const GLYPH_W = 12

/**
 * The wordmark's glyph alone (the words beside it are host Text, in the
 * host's own face). `isRed`: drawn red while a high-risk item arrives.
 */
export function glyphSvg(mode: Mode, isRed = false): string {
  const pal = palette[themeOf(mode)]
  return svgDoc(GLYPH_W, GLYPH_W, `<path d="M0,0 H6 V6 H12 V12 H0 Z" fill="${isRed ? pal.red : pal.ink}"/>`, mode)
}

// ------------------------------------------------------------ detail

/** The widest detail pictogram: it sits in the field labels' column, so the title starts where the values do. */
export const DETAIL_PIC_W = 88

/** The item's pictogram at L size, as the detail view shows it beside its title. */
export function detailPictogram(item: TaskItem, mode: Mode): { svg: string; width: number; height: number } {
  const theme = themeOf(mode)
  const d = single(item)
  const kind = d.kind === 'note' ? 'doc' : d.kind
  const cell = 82
  const w = Math.min(DETAIL_PIC_W, d.kind === 'key' || d.kind === 'recording' ? DETAIL_PIC_W : Math.round(cell * WIDTH[d.kind]) + (d.layers - 1) * 3)
  const h = naturalHeight(kind, w, d.depth, d.layers)
  const svg = svgDoc(w, h, pictogram(kind, { level: d.level, depth: d.depth, theme, w, h, text: d.text, layers: d.layers, seed: d.seed, subject: d.subject }), mode)
  return { svg, width: w, height: h }
}

/**
 * How wide a stretched drawing (a rule, the context bar) is made: the most
 * the desktop draws an Svg at. Its own `max-width: 100%` then caps it at the
 * content's width, whatever that is in px, and `preserveAspectRatio="none"`
 * fills it: no cell size is assumed.
 */
export const STRETCH_W = 4096

/** A 1 px hairline across the content: drawn 4096 px wide, out of proportion, so the surface fits it to the content exactly. */
export function hairlineSvg(mode: Mode): string {
  const pal = palette[themeOf(mode)]
  return svgDoc(STRETCH_W, 1, `<rect x="0" y="0" width="${STRETCH_W}" height="1" fill="${pal.shelf}"/>`, mode, '', true)
}

// ------------------------------------------------------------ chips

const CHIP_GAP = 5
/** Marks a chip draws before the rest fold into stacks. */
const CHIP_MARKS = 6

type Mark = { kind: Kind; level: ItemLevel; depth: Depth; layers: number }

function markOf(m: ChipMark): Mark {
  return { kind: m.kind, level: m.level, depth: drawDepth(m.depth), layers: m.count !== undefined && m.count > 1 ? 2 : 1 }
}

/** At most 6 marks: highs first (up to 3 alone), the rest one stack per class. */
export function chipMarks(marks: readonly ChipMark[]): Mark[] {
  if (marks.length <= CHIP_MARKS) return marks.map(markOf)
  const highs = marks.filter(m => m.level === 'high')
  const rest = marks.filter(m => m.level !== 'high')
  const stack = (group: readonly ChipMark[], level: ItemLevel, depth?: Depth): Mark[] =>
    group.length === 0 ? [] : [{ kind: commonest(group.map(m => m.kind)) ?? 'doc', level, depth: depth ?? drawDepth(commonest(group.map(m => m.depth)) ?? 'subject'), layers: group.length > 1 ? 2 : 1 }]
  type Class = { group: ChipMark[]; level: ItemLevel; depth?: Depth }
  const all: Class[] = [
    { group: rest.filter(m => m.level === 'private' && m.depth !== 'name'), level: 'private' },
    { group: rest.filter(m => m.level === 'ordinary' && m.depth !== 'name'), level: 'ordinary' },
    { group: rest.filter(m => m.depth === 'name'), level: rest.some(m => m.depth === 'name' && m.level === 'private') ? 'private' : 'ordinary', depth: 'name' },
  ]
  const classes = all.filter(c => c.group.length > 0)
  let keep = Math.min(3, highs.length)
  const build = (): Mark[] => {
    const out: Mark[] = [...highs.slice(0, keep).map(markOf), ...stack(highs.slice(keep), 'high')]
    // A class shows its marks one by one while the classes after it still have a slot each.
    classes.forEach((c, i) => {
      const room = CHIP_MARKS - out.length - (classes.length - i - 1)
      out.push(...(c.group.length <= room ? c.group.map(markOf) : stack(c.group, c.level, c.depth)))
    })
    return out
  }
  let out = build()
  while (out.length > CHIP_MARKS && keep > 1) {
    keep--
    out = build()
  }
  return out
}

/** One 16 px mark standing on `y + CHIP`, its left edge at x: a single item's chip, or a stack's two-layer form. Returns the fragment and its width. */
function markFragment(m: { kind: Kind; level: Level; depth: Depth; layers: number }, theme: Theme, x: number, y: number): { s: string; w: number } {
  if (m.layers > 1) {
    const w = chipWidth(m.kind) + 3
    const h = Math.min(CHIP, naturalHeight(m.kind, w, m.depth === 'full' && m.kind === 'mail' ? 'subject' : m.depth, 2))
    return { s: pictogram(m.kind, { level: m.level, depth: m.kind === 'mail' && m.depth !== 'name' ? 'subject' : m.depth, theme, x, y: y + CHIP - h, w, h, layers: 2 }), w }
  }
  return { s: chipOf(m.kind, m.level, m.depth, theme, x, y), w: chipWidth(m.kind) }
}

/**
 * The 16 px mark under a tool row: one pictogram per memory the call took,
 * high first, 5 px apart; a 12 px arrow when something left the machine; one
 * grey ring when it took nothing personal.
 */
export function chipSvg(marks: readonly ChipMark[], isSent: boolean, mode: Mode): { svg: string; width: number } {
  const theme = themeOf(mode)
  const pal = palette[theme]
  let x = 0
  let s = ''
  const drawn = chipMarks(marks)
  for (const m of drawn) {
    const one = markFragment(m, theme, x, 0)
    s += one.s
    x += one.w + CHIP_GAP
  }
  if (drawn.length === 0 && !isSent) {
    s += chipNothing(theme, 0, 0)
    x = 12
  }
  // A send that took nothing: the message it sent.
  if (drawn.length === 0 && isSent) {
    s += chipOf('chat', 'private', 'excerpt', theme, 0, 0)
    x = chipWidth('chat') + CHIP_GAP
  }
  if (isSent) {
    s += `<rect x="${n(x + 1)}" y="7" width="12" height="1.5" fill="${pal.ink}"/><polyline points="${n(x + 9)},3.5 ${n(x + 13.5)},7.75 ${n(x + 9)},12" fill="none" stroke="${pal.ink}" stroke-width="1.5"/>`
    x += 18
  }
  const width = Math.max(8, x - (isSent || drawn.length === 0 ? 0 : CHIP_GAP))
  return { svg: svgDoc(width, CHIP, s, mode), width }
}

/** From a list line's chip to its name: 32 px, so every name starts at one x. */
export const LINE_CHIP_W = 32
/**
 * The chip's own drawing: 26 px. The name's plain Button pads its label by
 * the host's `--cds-pad-xs` (6 px), and a line of plain Text gets the same
 * padding step, so 26 + 6 puts every name 32 px after the chip's left edge.
 */
export const LINE_CHIP_DRAWN_W = 26
/** A list line's height: the 16 px chip with 4 px above and below, the host's text centred on it. */
export const LINE_H = 24
/** The widest a line's mark is drawn, so 8 px of air stay before the name: a key (28 px) or a stack past it is drawn smaller whole. */
export const LINE_MARK_MAX = 24

/**
 * A list line's chip: the same 16 px mark as under a tool row (a stack in
 * its two-layer form, a source nothing was taken from as a faint slot), at
 * the head of a 26 x 24 drawing, centred on the line. A mark wider than 24
 * px is scaled down whole about its centre line. A note about the person is
 * drawn as a page: the 12 px notebook's rings read as a bracket.
 */
export function lineChipSvg(m: { kind: Kind; level: Level; depth: Depth; layers: number }, mode: Mode): string {
  const mark = markFragment({ ...m, kind: m.kind === 'note' ? 'doc' : m.kind }, themeOf(mode), 0, 0)
  const scale = mark.w > LINE_MARK_MAX ? LINE_MARK_MAX / mark.w : 1
  const y = (LINE_H - CHIP * scale) / 2
  const inner = scale === 1 ? `<g transform="translate(0 ${n(y)})">${mark.s}</g>` : `<g transform="translate(0 ${n(y)}) scale(${n(scale)})">${mark.s}</g>`
  return svgDoc(LINE_CHIP_DRAWN_W, LINE_H, inner, mode)
}

// ------------------------------------------------------------ context

/** Tokens in words: under 1000 as is; K below a million (one decimal under 10K); M past it, at most one decimal; never a `.0`. */
export function tokenWords(tokens: number): string {
  const t = Math.max(0, Math.round(tokens))
  const short = (v: number, decimals: number): string => {
    const f = 10 ** decimals
    return String(Math.round(v * f) / f)
  }
  if (t < 1000) return String(t)
  if (t < 10_000) {
    const k = short(t / 1000, 1)
    return Number(k) >= 10 ? '10K' : `${k}K`
  }
  const k = Math.round(t / 1000)
  if (k < 1000) return `${k}K`
  return `${short(t / 1_000_000, 1)}M`
}

/** The content width under which the context line keeps the percent and the tokens, and drops `of` the window. */
export const CONTEXT_NARROW_CW = 300

/** The context line's words: the percent, and the tokens (`333K of 1M`, or `333K` when narrow). */
export function contextWords(fill: ContextFill, isNarrow = false): { percent: string; tokens: string; alt: string } {
  const percent = `${Math.round(fill.percent)}%`
  const used = tokenWords(fill.tokens)
  const window = tokenWords(fill.window)
  return { percent, tokens: isNarrow ? `${used} tokens` : `${used} of ${window} tokens`, alt: `Context ${percent} used, ${used} of ${window} tokens` }
}

/**
 * The context line's bar, between its words (host Text): 3 px, the used
 * share in ink and the rest in the shelf colour, drawn 4096 px wide out of
 * proportion so the surface stretches it across whatever room the words
 * leave. Never red: red is a high-risk memory and nothing else.
 */
export function contextBarSvg(fill: ContextFill, mode: Mode): { svg: string; height: number; alt: string } {
  const pal = palette[themeOf(mode)]
  const share = Math.min(1, Math.max(0, fill.percent / 100))
  const used = share > 0 ? Math.max(1, Math.round(STRETCH_W * share)) : 0
  const s = `<rect x="0" y="0" width="${STRETCH_W}" height="3" fill="${pal.shelf}"/>` + (used > 0 ? `<rect x="0" y="0" width="${used}" height="3" fill="${pal.ink}"/>` : '')
  return { svg: svgDoc(STRETCH_W, 3, s, mode, '', true), height: 3, alt: contextWords(fill).alt }
}

// ------------------------------------------------------------ terminal

/** One glyph per mark for a surface with no Svg: the level as its colour, name-only as an outline. */
export type Glyph = { glyph: string; level: ItemLevel }

export function chipGlyphs(marks: readonly ChipMark[]): Glyph[] {
  return chipMarks(marks).map(m => ({ glyph: m.layers > 1 ? '▤' : m.depth === 'name' ? '□' : '■', level: m.level }))
}
