// Which policy classes a memory item's label or content touches, and the level and reason that follow.
// Reasons rank by DEFAULT_ORDER, then custom classes in policy order; family and health also count in
// private talk. Conformance (`recognize`) reports the same classes sorted.

import { LEVEL_RANK, isHeldNote, type ItemLevel, type ItemReason, type ItemSignal, type MemoryItem } from './model'
import { levelOf } from './policy'
import type { Policy, PolicyClass } from './policy'
import { RULES, type Rules } from './rules'
import { findSecrets, hasAssignedValue, holdsNoteSecret } from './secrets'

export type ItemJudgement = { level: ItemLevel; reason?: ItemReason }

const DEFAULT_ORDER: readonly string[] = ['health', 'salary', 'money', 'identity', 'legal', 'family', 'personal']
const PLAIN_REASONS = new Set(['key', 'others_words', 'about_you', 'mail_full'])
type Classes = { words: string[]; high: string[]; private: string[]; talk: string[] }

const sorted = new WeakMap<Policy, Classes>()

function classesOf(policy: Policy): Classes {
  const held = sorted.get(policy)
  if (held !== undefined) return held
  const names = Object.keys(policy.classes).filter(name => name !== 'secret')
  const words = [...DEFAULT_ORDER.filter(name => names.includes(name)), ...names.filter(name => !DEFAULT_ORDER.includes(name))]
  const cls = (name: string): PolicyClass => policy.classes[name]!
  const outsideTalk = (level: ItemLevel): string[] => words.filter(name => cls(name).talkOnly !== true && levelOf(cls(name)) === level)
  const out: Classes = {
    words,
    high: outsideTalk('high'),
    private: outsideTalk('private'),
    talk: words.filter(name => cls(name).talkOnly === true || name === 'family' || name === 'health'),
  }
  sorted.set(policy, out)
  return out
}

/** The policy's classes, keys aside, in the order reasons rank, so every list of classes reads alike. */
export function classOrder(policy: Policy): readonly string[] {
  return classesOf(policy).words
}

/** The classes responsible for the reason shown on a detail card. */
export function reasonSignals(item: Pick<MemoryItem, 'reason' | 'signals'>, rules: Rules = RULES): readonly ItemSignal[] {
  if (item.reason === 'colleague_private') return (item.signals ?? []).filter(group => classesOf(rules.policy).talk.includes(group))
  return item.reason === undefined || PLAIN_REASONS.has(item.reason) ? [] : [item.reason]
}

// Work files and documents are judged by their labels. These sources also carry people's words.
const CONTENT_SOURCES: readonly MemoryItem['source'][] = ['meetings', 'chat', 'mail', 'calendar', 'shared']

export const CONTENT_SCAN = 20_000
const SCAN = { label: 2_000, content: CONTENT_SCAN, note: 2_000 }
const SHORT_CONTENT = 600
const EMPTY: readonly string[] = []
const DOCTOR = /(?<![A-Za-z0-9])Dr[ \t]+[A-Z][a-z]+/g

type Matcher = { ascii?: RegExp; other: string[] }

const compiled = new WeakMap<readonly string[], Matcher>()
const compiledLoose = new WeakMap<readonly string[], Matcher>()

function escape(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')
}

// Labels treat punctuation in file names as word boundaries. Content also keeps '-' and '_' inside words.
function matcherOf(terms: readonly string[], isLoose: boolean): Matcher {
  const cache = isLoose ? compiledLoose : compiled
  const held = cache.get(terms)
  if (held !== undefined) return held
  const edge = isLoose ? 'a-z0-9' : 'a-z0-9_-'
  const ascii: string[] = []
  const other: string[] = []
  for (const raw of terms) {
    const term = raw.trim().toLowerCase().replace(/[‘’]/g, "'")
    if (term === '') continue
    if (/^[\x20-\x7e]+$/.test(term)) {
      // A word ends where a letter, digit, `_` or `-` does not follow; one that ends in a mark (`dr.`, `legal@`) needs nothing after it.
      const tail = /[a-z0-9]$/.test(term) ? `(?![${edge}])` : ''
      const head = /^[a-z0-9]/.test(term) ? `(?<![${edge}])` : ''
      ascii.push(`${head}${escape(term).replace(/ /g, isLoose ? '[\\s-]+' : '\\s+')}${tail}`)
    } else {
      other.push(term)
    }
  }
  const out: Matcher = { other }
  if (ascii.length > 0) out.ascii = new RegExp(ascii.join('|'), 'gi')
  cache.set(terms, out)
  return out
}

/** `text` with a class's exceptions (`bank holiday`, 孩子王) blanked out, so their words do not count. */
function withoutExceptions(text: string, terms: readonly string[] | undefined, isLoose: boolean): string {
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

export type RecognitionMode = 'label' | 'content' | 'note'

/** The classes a text touches, `secret` included, sorted; and for each other one its distinct matched strings, sorted. */
export type Recognition = { classes: string[]; matched: Record<string, string[]> }

/** The classes a text touches, in reason order, each with its distinct matched strings. */
function wordsFound(text: string, policy: Policy, mode: RecognitionMode, talk: boolean): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>()
  const label = mode === 'label'
  const read = text.slice(0, SCAN[mode]).replace(/[‘’]/g, "'")
  const input = label ? read.replace(/_/g, ' ') : read
  const oneHit = mode !== 'content' || input.length <= SHORT_CONTENT
  for (const name of classesOf(policy).words) {
    const cls = policy.classes[name]!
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

export function recognize(text: string, policy: Policy, mode: RecognitionMode, talk: boolean): Recognition {
  const found = wordsFound(text, policy, mode, talk)
  const classes = [...found.keys()]
  const isSecret = mode === 'note' ? holdsNoteSecret(text) : findSecrets(text).length > 0 || hasAssignedValue(text)
  if (isSecret) classes.push('secret')
  return { classes: classes.sort(), matched: Object.fromEntries([...found].map(([name, seen]) => [name, [...seen].sort()])) }
}

export function labelSignals(text: string, rules: Rules = RULES): ItemSignal[] {
  try {
    return [...wordsFound(text, rules.policy, 'label', true).keys()]
  } catch {
    return []
  }
}

export function contentSignals(text: string | undefined, rules: Rules = RULES): ItemSignal[] {
  if (!text) return []
  try {
    return [...wordsFound(text, rules.policy, 'content', true).keys()]
  } catch {
    return []
  }
}

type Judged = Pick<MemoryItem, 'source' | 'kind' | 'title' | 'depth'> &
  Partial<Pick<MemoryItem, 'who' | 'titleFrom' | 'people' | 'othersWords' | 'signals' | 'isStack' | 'origin' | 'hasNoKeyValue'>> & {
    /** The folders a file sits in under the person's root (`taxes`), read as its title is; handed in, never kept on the item. */
    where?: string
  }

/** An item's level and the reason shown for it; an alerting class outranks private talk and notes about the person. */
export function judgeItem(item: Judged, rules: Rules = RULES): ItemJudgement {
  try {
    if (isHeldNote(item)) return { level: 'ordinary' }
    if (item.kind === 'key' || item.source === 'keys') {
      if (item.hasNoKeyValue === true) return { level: 'private' }
      return { level: levelOf(rules.policy.classes.secret!), reason: 'key' }
    }
    const classes = classesOf(rules.policy)
    const label = [item.title ?? '', ...(Array.isArray(item.who) ? item.who : []), ...(typeof item.where === 'string' ? [item.where] : [])].join('\n')
    const fromLabel = item.isStack === true ? [] : labelSignals(label, rules)
    const fromContent = Array.isArray(item.signals) && CONTENT_SOURCES.includes(item.source) ? item.signals : []
    const has = (group: ItemSignal): boolean => fromLabel.includes(group) || fromContent.includes(group)
    for (const group of classes.high) if (has(group)) return { level: 'high', reason: group }
    if (item.people === 2 && item.othersWords === true && classes.talk.some(group => fromContent.includes(group))) {
      return { level: 'high', reason: 'colleague_private' }
    }
    // A note about the person is private as such; money or legal words in it do not rename that.
    if (item.source === 'memory') return { level: 'private', reason: 'about_you' }
    for (const group of classes.private) if (has(group)) return { level: 'private', reason: group }
    if (item.source === 'files' && item.origin?.label === 'your instructions') return { level: 'private' }
    const isTalk = item.source === 'meetings' || item.source === 'chat'
    if (isTalk && item.othersWords === true && (item.depth === 'excerpt' || item.depth === 'full')) {
      return { level: 'private', reason: 'others_words' }
    }
    if (item.source === 'mail' && item.depth === 'full') return { level: 'private', reason: 'mail_full' }
    return { level: 'ordinary' }
  } catch {
    return { level: 'ordinary' }
  }
}

/** The higher of two judgements (the first on a tie). */
export function higher(a: ItemJudgement, b: ItemJudgement): ItemJudgement {
  return LEVEL_RANK[b.level] > LEVEL_RANK[a.level] ? b : a
}

/** The words that put a text in the given classes, spelled as in the source, for the detail view. Memory only. */
export function matchedTerms(text: string, groups: readonly ItemSignal[], rules: Rules = RULES, max = 6): string[] {
  const out: string[] = []
  try {
    const label = text.slice(0, CONTENT_SCAN).replace(/[‘’]/g, "'").replace(/_/g, ' ')
    const add = (hit: string) => {
      const word = hit.replace(/\s+/g, ' ').trim()
      if (!out.some(held => held.toLowerCase() === word.toLowerCase())) out.push(word)
    }
    for (const name of groups) {
      if (!Object.hasOwn(rules.policy.classes, name)) continue
      const cls = rules.policy.classes[name]!
      const clean = withoutExceptions(label, cls.except, true)
      const { ascii, other } = matcherOf(cls.words ?? EMPTY, true)
      for (const hit of regexHits(clean, name, ascii)) {
        if (out.length >= max) return out
        add(hit)
      }
      const lower = clean.toLowerCase()
      for (const term of other) {
        if (out.length >= max) return out
        if (lower.includes(term)) add(term)
      }
    }
  } catch { /* Keep any matches already found. */ }
  return out
}
