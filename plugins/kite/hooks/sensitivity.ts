import { DISPLAY_CLASSES } from './display-data'
import type { DisplayClasses } from './labels'
import type { ItemLevel } from './model'

const DEFAULT_ORDER: readonly string[] = ['health', 'salary', 'money', 'identity', 'legal', 'family', 'personal']

export function classOrder(classes: DisplayClasses = DISPLAY_CLASSES): readonly string[] {
  return [...DEFAULT_ORDER, ...Object.keys(classes).filter(name => name !== 'secret' && !DEFAULT_ORDER.includes(name))]
}

export const CONTENT_SCAN = 20_000
const SCAN = { label: 2_000, content: CONTENT_SCAN }
const SHORT_CONTENT = 600
export const EMPTY: readonly string[] = []
const DOCTOR = /(?<![A-Za-z0-9])Dr[ \t]+[A-Z][a-z]+/g

export type Matcher = { ascii?: RegExp; other: string[] }

const compiled = new WeakMap<readonly string[], Matcher>()
const compiledLoose = new WeakMap<readonly string[], Matcher>()

function escape(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')
}

// Pin lowercase mappings to keep UTF-16 offsets stable across Unicode versions.
// Each run stores hexadecimal start, count, delta and step.
const FOLD_RUNS = '00C0:23:32:1 00D8:7:32:1 0100:24:1:2 0132:3:1:2 0139:8:1:2 014A:23:1:2 0178:1:-121:1 0179:3:1:2 0181:1:210:1 0182:2:1:2 0186:1:206:1 0187:1:1:1 0189:2:205:1 018B:1:1:1 018E:1:79:1 018F:1:202:1 0190:1:203:1 0191:1:1:1 0193:1:205:1 0194:1:207:1 0196:1:211:1 0197:1:209:1 0198:1:1:1 019C:1:211:1 019D:1:213:1 019F:1:214:1 01A0:3:1:2 01A6:1:218:1 01A7:1:1:1 01A9:1:218:1 01AC:1:1:1 01AE:1:218:1 01AF:1:1:1 01B1:2:217:1 01B3:2:1:2 01B7:1:219:1 01B8:1:1:1 01BC:1:1:1 01C4:1:2:1 01C5:1:1:1 01C7:1:2:1 01C8:1:1:1 01CA:1:2:1 01CB:9:1:2 01DE:9:1:2 01F1:1:2:1 01F2:2:1:2 01F6:1:-97:1 01F7:1:-56:1 01F8:20:1:2 0220:1:-130:1 0222:9:1:2 023A:1:10795:1 023B:1:1:1 023D:1:-163:1 023E:1:10792:1 0241:1:1:1 0243:1:-195:1 0244:1:69:1 0245:1:71:1 0246:5:1:2 0370:2:1:2 0376:1:1:1 037F:1:116:1 0386:1:38:1 0388:3:37:1 038C:1:64:1 038E:2:63:1 0391:17:32:1 03A3:9:32:1 03CF:1:8:1 03D8:12:1:2 03F4:1:-60:1 03F7:1:1:1 03F9:1:-7:1 03FA:1:1:1 03FD:3:-130:1 0400:16:80:1 0410:32:32:1 0460:17:1:2 048A:27:1:2 04C0:1:15:1 04C1:7:1:2 04D0:48:1:2 0531:38:48:1 1E00:75:1:2 1E9E:1:-7615:1 1EA0:48:1:2 FF21:26:32:1'
const FOLD = new Map<number, number>()
for (const run of FOLD_RUNS.split(' ')) {
  const [start, count, delta, step] = run.split(':').map((part, i) => (i === 0 ? parseInt(part, 16) : Number(part))) as [number, number, number, number]
  for (let i = 0, code = start; i < count; i++, code += step) FOLD.set(code, code + delta)
}

// Titles and given names rely on ASCII capitals.
export function folded(text: string, ascii: boolean): string {
  let out: string[] | undefined
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    const to = code < 0x80 ? (ascii && code >= 0x41 && code <= 0x5a ? code + 32 : code) : FOLD.get(code) ?? code
    if (to !== code) (out ??= text.split(''))[i] = String.fromCharCode(to)
  }
  return out === undefined ? text : out.join('')
}

export const termKey = (raw: string): string => folded(raw.trim(), true).replace(/[‘’]/g, "'")

// Labels treat punctuation in file names as word boundaries. Content also keeps '-' and '_' inside words.
export function matcherOf(terms: readonly string[], isLoose: boolean): Matcher {
  const cache = isLoose ? compiledLoose : compiled
  const held = cache.get(terms)
  if (held !== undefined) return held
  const edge = isLoose ? 'a-z0-9' : 'a-z0-9_-'
  const head = `(?<![${edge}])`
  const ascii: [boolean, string][] = []
  const other: string[] = []
  for (const raw of terms) {
    const term = termKey(raw)
    if (term === '') continue
    if (/^[\x20-\x7e]+$/.test(term)) {
      // A word ends where a letter, digit, `_` or `-` does not follow; one that ends in a mark (`dr.`, `legal@`) needs nothing after it.
      const tail = /[a-z0-9]$/.test(term) ? `(?![${edge}])` : ''
      const needsEdge = /^[a-z0-9]/.test(term)
      // Combine repeated separators to avoid backtracking over adjacent runs.
      const spaces = isLoose ? /(?<![ -])-*[ ][ -]*/g : / +/g
      const space = isLoose ? '[\\s-]' : '\\s'
      const body = escape(term).replace(spaces, run => space + (run.length === 1 ? '+' : `{${run.length},}`))
      ascii.push([needsEdge, body + tail])
    } else {
      other.push(term)
    }
  }
  const out: Matcher = { other }
  if (ascii.length > 0) {
    // Check a shared word boundary once per position, even for long software word lists.
    const source = ascii.every(([needsEdge]) => needsEdge)
      ? head + '(?:' + ascii.map(([, body]) => body).join('|') + ')'
      : ascii.map(([needsEdge, body]) => needsEdge ? head + body : body).join('|')
    out.ascii = new RegExp(source, 'gi')
  }
  cache.set(terms, out)
  return out
}

/** `text` with a class's exceptions (`bank holiday`, 孩子王) blanked out, so their words do not count. */
export function withoutExceptions(text: string, terms: readonly string[] | undefined, isLoose: boolean): string {
  if (!terms?.length) return text
  const m = matcherOf(terms, isLoose)
  let out = text
  if (m.ascii !== undefined) {
    out = out.replace(m.ascii, hit => ' '.repeat(hit.length))
  }
  for (const term of m.other) out = out.split(term).join(' '.repeat(term.length))
  return out
}

// Try the case-sensitive doctor title before word matches. The recognition cap applies after
// each match, so a full first pattern still allows the first match of the next pattern.
function* regexHits(text: string, name: string, ascii?: RegExp, limit = Infinity): Generator<string> {
  let count = 0
  for (const pattern of [name === 'health' ? DOCTOR : undefined, ascii]) {
    if (!pattern) continue
    for (const [hit] of text.matchAll(pattern)) {
      yield hit
      if (++count > limit) break
    }
  }
}

/** The classes a text touches, in reason order, each with its distinct matched strings. */
export function wordsFound(text: string, classes: DisplayClasses, mode: 'label' | 'content', talk: boolean): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>()
  const plain = text.slice(0, SCAN[mode]).replace(/[‘’]/g, "'")
  const read = folded(plain, false)
  const label = mode === 'label'
  const input = label ? read.replace(/_/g, ' ') : read
  const oneHit = mode !== 'content' || input.length <= SHORT_CONTENT
  for (const name of classOrder(classes)) {
    const cls = classes[name]!
    if (cls.talkOnly && !talk) continue
    const clean = withoutExceptions(input, cls.except, label)
    const { ascii, other } = matcherOf(cls.words ?? EMPTY, label)
    const seen = new Set<string>()
    let count = 0
    for (const hit of regexHits(clean, name, ascii, 50)) {
      seen.add(hit.toLowerCase().replace(/\s+/g, ' '))
      count++
    }
    for (const term of other) {
      let at = clean.indexOf(term)
      if (at >= 0) seen.add(term)
      while (at >= 0 && count < 3) {
        count++
        at = clean.indexOf(term, at + term.length)
      }
    }
    if (oneHit ? count > 0 : seen.size >= 2 || count >= 3) found.set(name, seen)
  }
  return found
}

export function emphasis(title: string, text: string, classes: DisplayClasses = DISPLAY_CLASSES): { level: ItemLevel; reason?: string } {
  const labels = wordsFound(title, classes, 'label', false)
  const content = wordsFound(text, classes, 'content', false)
  let reason: string | undefined
  for (const name of classOrder(classes)) {
    if (!labels.has(name) && !content.has(name)) continue
    const cls = classes[name]!
    if (cls.alert) return { level: 'high', reason: name }
    if (cls.tier === 'never' || cls.tier === 'ask') reason ??= name
  }
  return reason ? { level: 'private', reason } : { level: 'ordinary' }
}
