// Flat pictograms for the KITE pane. Pure functions, no imports, no I/O.
// Every function returns an SVG fragment (a <g>) placed at (x, y) inside a box
// of w x h CSS px; `naturalHeight` gives the h a kind wants at a given width.
// One drawing language for every kind: rounded corners scaled to the box, one
// stroke weight per level, inner rules with round caps. Red is the only fill:
// high = red fill, private = heavier ink outline, ordinary = light grey outline.
// Depth is the number of inner rules; a name seen only in a listing is the
// bare outline. A store nothing was taken from is its kind's whole mark in the
// faintest colour, at hairline weight.

export type Theme = 'light' | 'dark'
/** `slot` is a connected source nothing was taken from: its kind's whole mark in the faintest colour. */
export type Level = 'ordinary' | 'private' | 'high' | 'slot'
/** How much of the item came back. `name`: seen in a listing only. */
export type Depth = 'name' | 'subject' | 'excerpt' | 'full'
export type Kind =
  | 'event'
  | 'mail'
  | 'recording'
  | 'doc'
  | 'image'
  | 'note'
  | 'key'
  | 'chat'
  | 'contact'
  | 'screen'
  | 'folder'

export type Palette = {
  /** Pane ground. Objects are filled with it so stacked layers occlude. */
  ground: string
  /** Text, private outlines. */
  ink: string
  /** The one signal colour. */
  red: string
  /** Marks drawn on a red fill. */
  onRed: string
  /** Ordinary outlines and their inner marks: at least 3:1 on the ground, well short of the ink. */
  grey: string
  /** Printed text on ordinary objects, hover facts. */
  greyText: string
  /** Shelf hairline. */
  shelf: string
  /** Untouched-source slots: at least 2:1 on the ground, fainter than grey. */
  slot: string
}

export const palette: Record<Theme, Palette> = {
  light: {
    ground: '#FFFFFF',
    ink: '#111111',
    red: '#E4002B',
    onRed: '#FFFFFF',
    grey: '#8A8A8A',
    greyText: '#8E8E8E',
    shelf: '#E6E6E6',
    slot: '#ABABAB',
  },
  dark: {
    ground: '#191919',
    ink: '#F3F1EC',
    // One red in both modes, the same as the host's red words beside it.
    red: '#E4002B',
    onRed: '#FFFFFF',
    grey: '#6B6964',
    greyText: '#96938C',
    shelf: '#3B3A37',
    slot: '#575652',
  },
}

const FONT = "'Inter Tight',Inter,-apple-system,'Helvetica Neue',Helvetica,Arial,sans-serif"

export type PictogramOptions = {
  level: Level
  depth: Depth
  theme: Theme
  /** Top-left of the box. Default 0, 0. */
  x?: number
  y?: number
  /** Box width in CSS px. */
  w: number
  /** Box height. Default `naturalHeight(kind, w, depth, layers)`. */
  h?: number
  /** Printed text the object carries. Event: `top` weekday, `main` time. */
  text?: { top?: string; main?: string }
  /** 1 = a single item. 2 to 5 = an aggregate drawn as that many sheets. */
  layers?: number
  /** Varies the waveform of a recording. */
  seed?: number
  /** Image only: a face (identity documents, portraits) or a scene. */
  subject?: 'person' | 'scene'
}

type Ink = {
  fill: string
  stroke: string
  /** Outline weight; 0 for a filled shape. */
  sw: number
  /** Inner marks. */
  mark: string
  /** Printed text. */
  text: string
  /** Weight of inner rules and line marks. */
  rule: number
  hasMarks: boolean
  /** Corner radius of the outline. */
  r: number
}

const n = (v: number): string => String(Math.round(v * 100) / 100)

/** Corners that stay round at 12 px and do not balloon at 60. */
function radiusOf(w: number): number {
  return Math.max(1.5, Math.min(4, w * 0.12))
}

function inkOf(level: Level, depth: Depth, theme: Theme, w: number): Ink {
  const p = palette[theme]
  const small = w < 28
  const r = radiusOf(w)
  const rule = small ? 1.25 : 1.5
  if (level === 'slot') {
    return { fill: 'none', stroke: p.slot, sw: 1, mark: p.slot, text: p.slot, rule: 1, hasMarks: true, r }
  }
  const isName = depth === 'name'
  if (level === 'high') {
    // A name only is the red outline: the item was seen, its words were not taken.
    if (isName) return { fill: 'none', stroke: p.red, sw: small ? 1.5 : 2, mark: p.red, text: p.red, rule, hasMarks: false, r }
    return { fill: p.red, stroke: p.red, sw: 0, mark: p.onRed, text: p.onRed, rule, hasMarks: true, r }
  }
  if (level === 'private') {
    return { fill: p.ground, stroke: p.ink, sw: small ? 1.5 : 2, mark: p.ink, text: p.ink, rule, hasMarks: !isName, r }
  }
  return { fill: p.ground, stroke: p.grey, sw: small ? 1.25 : 1.5, mark: p.grey, text: p.greyText, rule, hasMarks: !isName, r }
}

/** The outline of a filled shape is its fill: no stroke at all. */
function strokeAttrs(k: Ink): string {
  return k.sw > 0 ? ` stroke="${k.stroke}" stroke-width="${n(k.sw)}" stroke-linejoin="round"` : ''
}

/** A rounded rectangle whose stroke stays inside w x h. */
function box(x: number, y: number, w: number, h: number, k: Ink, r = k.r): string {
  const i = k.sw / 2
  const rr = Math.max(0, Math.min(r, (w - k.sw) / 2, (h - k.sw) / 2))
  return `<rect x="${n(x + i)}" y="${n(y + i)}" width="${n(w - k.sw)}" height="${n(h - k.sw)}" rx="${n(rr)}" fill="${k.fill}"${strokeAttrs(k)}/>`
}

/** A straight mark with round ends. */
function line(x1: number, y1: number, x2: number, y2: number, color: string, weight: number): string {
  return `<line x1="${n(x1)}" y1="${n(y1)}" x2="${n(x2)}" y2="${n(y2)}" stroke="${color}" stroke-width="${n(weight)}" stroke-linecap="round"/>`
}

/** A small solid block (waveform bars, stands). */
function bar(x: number, y: number, w: number, h: number, fill: string): string {
  return `<rect x="${n(x)}" y="${n(y)}" width="${n(Math.max(0, w))}" height="${n(h)}" rx="${n(Math.min(w, h) / 2)}" fill="${fill}"/>`
}

/** Horizontal rules, one per entry of `widths` (fractions of `w`). The caps sit inside x..x+w. */
function rules(x: number, y: number, w: number, gap: number, widths: number[], k: Ink): string {
  const c = k.rule / 2
  let s = ''
  for (let i = 0; i < widths.length; i++) {
    const len = Math.max(0, w * (widths[i] ?? 1) - k.rule)
    s += line(x + c, y + i * gap, x + c + len, y + i * gap, k.mark, k.rule)
  }
  return s
}

function linesFor(depth: Depth, full: number[]): number[] {
  if (depth === 'name') return []
  if (depth === 'subject') return full.slice(0, 1)
  if (depth === 'excerpt') return full.slice(0, Math.max(2, Math.ceil(full.length / 2)))
  return full
}

function group(x: number, y: number, inner: string): string {
  return `<g transform="translate(${n(x)} ${n(y)})">${inner}</g>`
}

/** Height a kind wants for a box of width `w`. */
export function naturalHeight(kind: Kind, w: number, depth: Depth = 'subject', layers = 1): number {
  const extra = layers > 1 ? (Math.min(layers, 5) - 1) * 3 : 0
  const fw = w - extra
  let h: number
  switch (kind) {
    case 'event':
      h = fw * 0.86 + (fw < 28 ? 2 : 5)
      break
    case 'mail': {
      const eh = fw * 0.66
      h = eh + (depth === 'full' ? eh * 0.5 : depth === 'excerpt' ? eh * 0.24 : 0)
      break
    }
    case 'recording':
      h = fw < 28 ? fw : Math.min(38, fw * 0.6) + 9
      break
    case 'doc':
    case 'note':
      h = fw * 1.26
      break
    case 'image':
      h = fw * 0.7
      break
    case 'key':
      h = fw * 0.36
      break
    case 'chat':
      h = fw * 0.82
      break
    case 'contact':
      h = fw * 0.7
      break
    case 'screen':
      h = fw * 0.8
      break
    case 'folder':
      h = fw * 0.72
      break
  }
  return Math.round(h) + extra
}

type Resolved = { x: number; y: number; w: number; h: number; k: Ink; o: PictogramOptions }

function resolve(kind: Kind, o: PictogramOptions): Resolved {
  const h = o.h ?? naturalHeight(kind, o.w, o.depth, 1)
  return { x: o.x ?? 0, y: o.y ?? 0, w: o.w, h, k: inkOf(o.level, o.depth, o.theme, o.w), o }
}

/** Calendar leaf. Carries the weekday (`text.top`) and the time (`text.main`). */
export function event(o: PictogramOptions): string {
  const { x, y, w, h, k } = resolve('event', o)
  const small = w < 28
  const tab = small ? 2 : 5
  const bh = h - tab
  const head = Math.round(bh * 0.28)
  const ringWeight = small ? 1.25 : 2
  let s = box(0, tab, w, bh, k)
  for (const tx of [w * 0.28, w * 0.72]) s += line(tx, ringWeight / 2, tx, tab + (small ? 2 : 4), k.sw > 0 ? k.stroke : k.fill, ringWeight)
  if (k.hasMarks || (k.sw > 0 && o.level !== 'slot')) {
    const inset = k.sw > 0 ? k.sw : 0
    s += line(inset, tab + head, w - inset, tab + head, k.sw > 0 ? k.stroke : k.mark, k.sw > 0 ? k.sw : k.rule)
  }
  if (k.hasMarks) {
    if (!small) {
      if (o.text?.top && w >= 60) {
        s += `<text x="${n(w / 2)}" y="${n(tab + head / 2 + 3.4)}" text-anchor="middle" font-family="${FONT}" font-size="${n(Math.max(7.5, w * 0.11))}" font-weight="700" letter-spacing=".14em" fill="${k.text}">${esc(o.text.top)}</text>`
      }
      const body = bh - head
      const hasRules = w >= 60 && (o.depth === 'excerpt' || o.depth === 'full')
      if (o.text?.main) {
        const fs = w * 0.28
        const cy = tab + head + body * (hasRules ? 0.42 : 0.5)
        s += `<text x="${n(w / 2)}" y="${n(cy + fs * 0.36)}" text-anchor="middle" font-family="${FONT}" font-size="${n(fs)}" font-weight="700" letter-spacing="-.01em" style="font-variant-numeric:tabular-nums" fill="${k.text}">${esc(o.text.main)}</text>`
      }
      if (hasRules) {
        const pad = Math.round(w * 0.13)
        s += rules(pad, tab + bh - (o.depth === 'full' ? 13 : 8), w - pad * 2, 5, o.depth === 'full' ? [1, 0.6] : [0.6], k)
      }
    } else if (o.depth !== 'name') {
      const cy = tab + head + (bh - head) / 2
      s += `<circle cx="${n(w / 2)}" cy="${n(cy)}" r="${n(1.6)}" fill="${k.mark}"/>`
    }
  }
  return group(x, y, s)
}

/** Envelope. Subject only: closed. Excerpt: a sheet shows. Full: the sheet is out. */
export function mail(o: PictogramOptions): string {
  const { x, y, w, h, k } = resolve('mail', o)
  const pop = o.depth === 'full' || o.depth === 'excerpt' ? h - h / (o.depth === 'full' ? 1.5 : 1.24) : 0
  const eh = h - pop
  let s = ''
  if (pop > 0 && k.hasMarks) {
    // The letter stands out of the envelope, almost as wide as it, its rules showing above the flap.
    const sx = w * 0.1
    const sheet: Ink = { ...k, fill: palette[o.theme].ground, stroke: k.sw > 0 ? k.stroke : k.fill, sw: k.sw > 0 ? Math.min(k.sw, 1.5) : Math.min(1.5, k.rule) }
    s += box(sx, 0, w - sx * 2, pop + eh * 0.5, sheet, 1)
    const pad = w < 28 ? 2.5 : 5
    const count = Math.max(1, Math.floor((pop - pad) / (w < 28 ? 2.5 : 5)))
    s += rules(sx + pad, pad + 0.5, w - sx * 2 - pad * 2, w < 28 ? 2.5 : 5, [0.7, 1, 0.8, 1].slice(0, count), { ...k, mark: sheet.stroke, rule: w < 28 ? 1 : k.rule })
  }
  s += box(0, pop, w, eh, k)
  const i = k.sw > 0 ? k.sw : 0
  const flap = k.sw > 0 ? k.stroke : k.mark
  const weight = k.sw > 0 ? k.sw : k.rule
  s += `<polyline points="${n(i + k.r * 0.4)},${n(pop + i + k.r * 0.3)} ${n(w / 2)},${n(pop + eh * 0.56)} ${n(w - i - k.r * 0.4)},${n(pop + i + k.r * 0.3)}" fill="none" stroke="${flap}" stroke-width="${n(weight)}" stroke-linejoin="round" stroke-linecap="round"/>`
  return group(x, y, s)
}

/** Meeting recording: a strip of sound. Its width is the layout's (duration). */
export function recording(o: PictogramOptions): string {
  const { x, y, w, h, k } = resolve('recording', o)
  const small = w < 28
  const ticks = small ? 0 : 9
  const bh = h - ticks
  let s = box(0, 0, w, bh, k)
  if (k.hasMarks && o.depth !== 'name') {
    const pad = small ? 3 : 8
    const step = small ? 3 : 4
    const count = Math.floor((w - pad * 2) / step)
    const heard = o.depth === 'full' ? count : o.depth === 'excerpt' ? Math.round(count * 0.42) : 0
    let r = ((o.seed ?? 1) * 2654435761) >>> 0
    const next = (): number => {
      r = (Math.imul(r, 1664525) + 1013904223) >>> 0
      return r / 4294967296
    }
    const amps = [0.12, 0.2, 0.32, 0.46, 0.6, 0.78, 0.9, 0.4, 0.26, 0.68]
    const bw = small ? 1.5 : 2
    for (let i = 0; i < heard; i++) {
      const a = next() < 0.14 ? bw : Math.max(bw, (amps[Math.floor(next() * amps.length)] ?? 0.3) * (bh - 10))
      s += bar(pad + i * step, bh / 2 - a / 2, bw, a, k.mark)
    }
    if (heard < count) s += line(pad + heard * step + k.rule / 2, bh / 2, pad + count * step - bw, bh / 2, k.mark, k.rule)
    if (ticks > 0 && heard > 0) {
      let cx = 0
      let lane = 0
      const end = pad + heard * step
      while (cx < end - 6) {
        const seg = Math.min([10, 16, 22, 30][Math.floor(next() * 4)] ?? 16, end - cx)
        s += line(cx + 0.75, bh + 4.75 + lane * 3.5, cx + seg - 3.75, bh + 4.75 + lane * 3.5, k.sw > 0 ? k.stroke : k.fill, 1.5)
        cx += seg
        lane = 1 - lane
      }
    }
  }
  return group(x, y, s)
}

/** A page with a folded top-right corner: rounded at the other three, the fold a soft curve. */
function pageOutline(w: number, h: number, fold: number, k: Ink): string {
  const i = k.sw / 2
  const r = Math.min(k.r, fold * 0.6)
  const path =
    `M${n(i + r)},${n(i)} H${n(w - fold)} L${n(w - i)},${n(fold)} V${n(h - i - r)} Q${n(w - i)},${n(h - i)} ${n(w - i - r)},${n(h - i)} ` +
    `H${n(i + r)} Q${n(i)},${n(h - i)} ${n(i)},${n(h - i - r)} V${n(i + r)} Q${n(i)},${n(i)} ${n(i + r)},${n(i)} Z`
  const edge = k.sw > 0 ? k.stroke : k.mark
  const weight = k.sw > 0 ? k.sw : k.rule
  return (
    `<path d="${path}" fill="${k.fill}"${strokeAttrs(k)}/>` +
    `<path d="M${n(w - fold)},${n(i)} V${n(fold - r * 0.6)} Q${n(w - fold)},${n(fold)} ${n(w - fold + r * 0.6)},${n(fold)} H${n(w - i)}" fill="none" stroke="${edge}" stroke-width="${n(weight)}" stroke-linejoin="round" stroke-linecap="round"/>`
  )
}

/** A file read as text: page with a folded corner. Rules grow with depth. */
export function doc(o: PictogramOptions): string {
  const { x, y, w, h, k } = resolve('doc', o)
  const small = w < 28
  const fold = Math.round(w * 0.32)
  let s = pageOutline(w, h, fold, k)
  if (k.hasMarks) {
    const pad = small ? 3 : Math.round(w * 0.2)
    const full = small ? [0.6, 1, 1] : [0.55, 1, 1, 0.8, 1, 0.45]
    const gap = small ? 3 : Math.max(5, (h - fold - pad * 2 - 4) / 5)
    s += rules(pad, fold + (small ? 2.5 : pad * 0.8), w - pad * 2, gap, linesFor(o.depth, full), k)
  }
  return group(x, y, s)
}

/** A picture or scan. `subject: 'person'` for identity documents and portraits. */
export function image(o: PictogramOptions): string {
  const { x, y, w, h, k } = resolve('image', o)
  let s = box(0, 0, w, h, k)
  if (k.hasMarks || k.sw === 0) {
    const sw = k.sw > 0 ? Math.min(k.sw, 1.5) : k.rule
    const stroke = k.sw > 0 ? k.stroke : k.mark
    const attrs = `fill="none" stroke="${stroke}" stroke-width="${n(sw)}" stroke-linejoin="round" stroke-linecap="round"`
    if ((o.subject ?? 'scene') === 'person') {
      s += `<circle cx="${n(w / 2)}" cy="${n(h * 0.38)}" r="${n(h * 0.16)}" ${attrs}/>`
      s += `<path d="M${n(w / 2 - h * 0.32)},${n(h - k.sw - sw / 2)} a${n(h * 0.32)},${n(h * 0.26)} 0 0 1 ${n(h * 0.64)},0" ${attrs}/>`
    } else {
      s += `<circle cx="${n(w * 0.7)}" cy="${n(h * 0.33)}" r="${n(Math.max(1, h * 0.1))}" ${attrs}/>`
      s += `<polyline points="${n(w * 0.12)},${n(h * 0.8)} ${n(w * 0.38)},${n(h * 0.46)} ${n(w * 0.58)},${n(h * 0.72)} ${n(w * 0.7)},${n(h * 0.6)} ${n(w * 0.88)},${n(h * 0.8)}" ${attrs}/>`
    }
  }
  return group(x, y, s)
}

/** Something the agent remembers about the person: a notebook with a spine. */
export function note(o: PictogramOptions): string {
  const { x, y, w, h, k } = resolve('note', o)
  const small = w < 28
  let s = box(0, 0, w, h, k)
  const spine = Math.max(small ? 3 : 4, Math.round(w * 0.27))
  const inset = k.sw > 0 ? k.sw : 0
  s += line(spine, inset + (k.sw > 0 ? k.sw / 2 : 0), spine, h - inset - (k.sw > 0 ? k.sw / 2 : 0), k.sw > 0 ? k.stroke : k.mark, k.sw > 0 ? Math.min(k.sw, small ? 1.25 : 1.5) : k.rule)
  if (k.hasMarks) {
    const left = spine + (small ? 2 : 6)
    const right = small ? 2.5 : 7
    const top = small ? h * 0.3 : h * 0.24
    const gap = small ? 3 : Math.max(5, h * 0.145)
    s += rules(left, top, w - left - right, gap, linesFor(o.depth, small ? [1, 0.7, 1] : [1, 0.7, 1, 0.5]), k)
  }
  return group(x, y, s)
}

/** A credential: a ring and a bit. The value is never drawn or printed. */
export function key(o: PictogramOptions): string {
  const { x, y, w, h, k } = resolve('key', o)
  const solid = k.sw === 0
  return group(x, y, keyMark(w, h, solid ? k.fill : k.stroke, solid ? Math.max(1.5, h * 0.2) : k.sw, solid ? k.mark : undefined, palette[o.theme].ground))
}

/** The key's ring and bit; `hole` set fills the ring and punches its hole in that colour. */
function keyMark(w: number, h: number, color: string, weight: number, hole: string | undefined, ground: string): string {
  const r = h / 2 - weight / 2
  const cy = h / 2
  const right = w - weight / 2
  const tooth = Math.max(1.5, h * 0.32)
  const a = Math.max(2.5, w * 0.1)
  let s = `<circle cx="${n(h / 2)}" cy="${n(cy)}" r="${n(r)}" fill="${hole ? color : ground}" stroke="${color}" stroke-width="${n(weight)}"/>`
  s += `<path d="M${n(h - weight / 2)},${n(cy)} H${n(right)} M${n(right)},${n(cy)} V${n(cy + tooth)} M${n(right - a)},${n(cy)} V${n(cy + tooth * 0.75)}" fill="none" stroke="${color}" stroke-width="${n(weight)}" stroke-linecap="round" stroke-linejoin="round"/>`
  if (hole) s += `<circle cx="${n(h / 2)}" cy="${n(cy)}" r="${n(Math.max(1, r * 0.35))}" fill="${hole}"/>`
  return s
}

/** A chat message or thread: a rounded speech balloon. */
export function chat(o: PictogramOptions): string {
  const { x, y, w, h, k } = resolve('chat', o)
  const small = w < 28
  const i = k.sw / 2
  const bh = h * 0.78
  const r = Math.min(k.r * 1.2, bh / 3)
  const tx = w * 0.22
  const tw = Math.max(2.5, w * 0.14)
  const path =
    `M${n(i + r)},${n(i)} H${n(w - i - r)} Q${n(w - i)},${n(i)} ${n(w - i)},${n(i + r)} V${n(bh - r)} Q${n(w - i)},${n(bh)} ${n(w - i - r)},${n(bh)} ` +
    `H${n(tx + tw)} L${n(tx)},${n(h - i)} V${n(bh)} H${n(i + r)} Q${n(i)},${n(bh)} ${n(i)},${n(bh - r)} V${n(i + r)} Q${n(i)},${n(i)} ${n(i + r)},${n(i)} Z`
  let s = `<path d="${path}" fill="${k.fill}"${strokeAttrs(k)}/>`
  if (k.hasMarks) {
    const pad = small ? 3.5 : Math.round(w * 0.18)
    s += rules(pad, small ? bh / 2 - 1.5 : bh * 0.32, w - pad * 2, small ? 3 : Math.max(5, bh * 0.2), linesFor(o.depth, small ? [1, 0.6] : [1, 0.7, 0.85]), k)
  }
  return group(x, y, s)
}

/** A person's card. */
export function contact(o: PictogramOptions): string {
  const { x, y, w, h, k } = resolve('contact', o)
  const small = w < 28
  let s = box(0, 0, w, h, k)
  const sw = k.sw > 0 ? Math.min(k.sw, 1.5) : k.rule
  const stroke = k.sw > 0 ? k.stroke : k.mark
  const attrs = `fill="none" stroke="${stroke}" stroke-width="${n(sw)}" stroke-linecap="round"`
  const cx = small ? w / 2 : w * 0.3
  const r = h * 0.15
  const sh = h * 0.26
  s += `<circle cx="${n(cx)}" cy="${n(h * 0.4)}" r="${n(r)}" ${attrs}/>`
  s += `<path d="M${n(cx - sh)},${n(h * 0.8)} a${n(sh)},${n(h * 0.22)} 0 0 1 ${n(sh * 2)},0" ${attrs}/>`
  if (!small && k.hasMarks) s += rules(w * 0.56, h * 0.38, w * 0.3, Math.max(5, h * 0.17), linesFor(o.depth, [1, 0.7, 0.85]), k)
  return group(x, y, s)
}

/** A screenshot or screen capture. */
export function screen(o: PictogramOptions): string {
  const { x, y, w, h, k } = resolve('screen', o)
  const small = w < 28
  const foot = small ? 3 : Math.round(h * 0.16)
  const sh = h - foot
  let s = box(0, 0, w, sh, k)
  const leg = k.sw > 0 ? k.stroke : k.fill
  const weight = small ? 1.25 : 1.5
  s += line(w / 2, sh, w / 2, h - weight / 2, leg, weight)
  s += line(w * 0.32, h - weight / 2, w * 0.68, h - weight / 2, leg, weight)
  if (k.hasMarks && o.depth !== 'name') {
    const pad = small ? 3 : Math.round(w * 0.14)
    s += rules(pad, pad + 0.5, w - pad * 2, 0, [1], k)
    if (o.depth !== 'subject' && !small) {
      const yy = pad + 6
      const bw = (w - pad * 2) * 0.4
      s += box(pad, yy, bw, sh - yy - pad, { ...k, fill: 'none', stroke: k.mark, sw: k.rule }, Math.max(1, k.r * 0.6))
      if (o.depth === 'full') s += rules(pad + bw + 5, yy + 1, w - pad * 2 - bw - 5, 5, [1, 0.7, 1], k)
    }
  }
  return group(x, y, s)
}

/** A folder. As an aggregate (`layers` above 1 through `pictogram`) sheets step out behind it. */
export function folder(o: PictogramOptions): string {
  const { x, y, w, h, k } = resolve('folder', o)
  const small = w < 28
  const i = k.sw / 2
  const r = Math.min(k.r, h * 0.2)
  const tabH = small ? 3 : Math.round(h * 0.17)
  const tabW = w * 0.38
  const path =
    `M${n(i)},${n(h - i - r)} V${n(i + r)} Q${n(i)},${n(i)} ${n(i + r)},${n(i)} H${n(tabW)} L${n(tabW + tabH)},${n(tabH)} ` +
    `H${n(w - i - r)} Q${n(w - i)},${n(tabH)} ${n(w - i)},${n(tabH + r)} V${n(h - i - r)} Q${n(w - i)},${n(h - i)} ${n(w - i - r)},${n(h - i)} H${n(i + r)} Q${n(i)},${n(h - i)} ${n(i)},${n(h - i - r)} Z`
  let s = `<path d="${path}" fill="${k.fill}"${strokeAttrs(k)}/>`
  if (k.hasMarks && o.depth !== 'name') {
    const pad = k.sw > 0 ? k.sw : 0
    s += line(pad + k.rule / 2, tabH + (small ? 3 : 7), w - pad - k.rule / 2, tabH + (small ? 3 : 7), k.sw > 0 ? k.stroke : k.mark, k.sw > 0 ? Math.min(k.sw, 1.5) : k.rule)
  }
  return group(x, y, s)
}

const draw: Record<Kind, (o: PictogramOptions) => string> = { event, mail, recording, doc, image, note, key, chat, contact, screen, folder }

/**
 * Any kind. With `layers` above 1 the item is an aggregate: the front object
 * shrinks by 3 px per extra sheet and plain solid outlines step up and to the
 * right behind it (only the front sheet carries the depth), so thickness
 * stands for the count and no number is printed.
 */
export function pictogram(kind: Kind, o: PictogramOptions): string {
  const layers = Math.max(1, Math.min(o.layers ?? 1, 5))
  if (layers === 1) return draw[kind](o)
  const extra = (layers - 1) * 3
  const x = o.x ?? 0
  const y = o.y ?? 0
  const h = o.h ?? naturalHeight(kind, o.w, o.depth, layers)
  const fw = o.w - extra
  const fh = h - extra
  const k = inkOf(o.level, o.depth, o.theme, o.w)
  // Back sheets are outlines in the level's colour, so a red stack still reads as red.
  const back: Ink = { ...k, fill: palette[o.theme].ground, stroke: k.sw > 0 ? k.stroke : k.fill, sw: Math.min(k.sw > 0 ? k.sw : 1.5, 1.5) }
  let s = ''
  for (let j = layers - 1; j >= 1; j--) {
    // Keys stack as keys, not as sheets behind one.
    s += kind === 'key'
      ? group(x + j * 3, y + extra - j * 3, keyMark(fw, fh, back.stroke, back.sw, undefined, back.fill))
      : box(x + j * 3, y + extra - j * 3, fw, fh, back)
  }
  return s + draw[kind]({ ...o, x, y: y + extra, w: fw, h: fh, layers: 1 })
}

/** Chip height under a tool row in the transcript. */
export const CHIP = 16

/** The 16 px mark of one item, as a fragment at (x, y). Width is `chipWidth(kind)`. */
export function chip(kind: Kind, level: Level, depth: Depth, theme: Theme, x = 0, y = 0): string {
  const w = chipWidth(kind)
  const h = Math.min(CHIP, naturalHeight(kind, w, depth === 'full' && kind === 'mail' ? 'subject' : depth, 1))
  const d: Depth = kind === 'mail' && depth !== 'name' ? 'subject' : depth
  return draw[kind]({ level, depth: d, theme, x, y: y + (CHIP - h), w, h })
}

export function chipWidth(kind: Kind): number {
  switch (kind) {
    case 'key':
      return 28
    case 'recording':
      return 24
    case 'mail':
    case 'image':
    case 'contact':
    case 'folder':
      return 20
    case 'doc':
    case 'note':
      return 12
    case 'event':
      return 15
    case 'chat':
    case 'screen':
      return 18
  }
}

/** The chip of a call that touched nothing personal: one grey ring. */
export function chipNothing(theme: Theme, x = 0, y = 0): string {
  return `<circle cx="${n(x + 4)}" cy="${n(y + CHIP / 2)}" r="2.5" fill="none" stroke="${palette[theme].grey}" stroke-width="1"/>`
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}
