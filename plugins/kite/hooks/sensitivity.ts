// How private one memory item is: ordinary, private or high, and why.
// Pure: no I/O, no `$`. The words it looks for are data (rules.ts
// `itemLexicons`, English and Chinese), so a person's rules.json can add or
// drop them. A title, a person's name or address is matched on one hit; a
// content (a transcript, a file, a mail body) needs more (contentSignals),
// so one passing word in a long text does not raise it.

import type { ItemLevel, ItemReason, ItemSignal, MemoryItem } from './model'
import { RULES } from './rules'
import type { Rules } from './rules'

export type ItemJudgement = { level: ItemLevel; reason?: ItemReason }

export const LEVEL_RANK: Record<ItemLevel, number> = { ordinary: 0, private: 1, high: 2 }

/** Lexicon groups that make an item high, then private, in the order a reason is named. */
const HIGH_SIGNALS: readonly ItemSignal[] = ['health', 'salary', 'identity']
const PRIVATE_SIGNALS: readonly ItemSignal[] = ['money', 'legal', 'family']
/** What a 1:1's or a DM's own lines must touch to be a colleague's private words. */
const TALK_SIGNALS: readonly ItemSignal[] = ['personal', 'family', 'health']

export const SIGNALS: readonly ItemSignal[] = ['health', 'salary', 'money', 'identity', 'legal', 'family', 'personal']

/** The lexicon groups responsible for the reason shown on a detail card. */
export function reasonSignals(item: Pick<MemoryItem, 'reason' | 'signals'>): readonly ItemSignal[] {
  if (item.reason === 'colleague_private') return (item.signals ?? []).filter(group => TALK_SIGNALS.includes(group))
  return SIGNALS.filter(group => group === item.reason)
}

/**
 * Stores whose content counts, not only their titles: what people said or
 * wrote to the person (meetings, chat, mail, an event's description). A work
 * file, a drive document or the agent's own notes count by their title alone:
 * their text is work (product copy names doctors and lawyers as use cases,
 * code says "contract").
 */
export const CONTENT_SOURCES: readonly MemoryItem['source'][] = ['meetings', 'chat', 'mail', 'calendar']

/** The most of a content scanned. */
export const CONTENT_SCAN = 20_000
/** A content this short counts on one hit, as a title does. */
const SHORT_CONTENT = 600

type Matcher = { ascii?: RegExp; other: string[] }

const compiled = new WeakMap<readonly string[], Matcher>()
const compiledLoose = new WeakMap<readonly string[], Matcher>()

function escape(text: string): string {
  return text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')
}

/**
 * One regex for the ASCII words (whole words, any case), plain lookups for the
 * rest. A word ends where no letter or digit follows; in a content (`isLoose`
 * false) a `-` or `_` does not end one either (`font-family` is not family),
 * while in a title it does (`tax_return.pdf`, `bank-statement`), and a
 * phrase's space may be a `-` there too (`bank-statement.pdf`).
 */
function matcherOf(terms: readonly string[], isLoose = false): Matcher {
  const cache = isLoose ? compiledLoose : compiled
  const held = cache.get(terms)
  if (held !== undefined) return held
  const edge = isLoose ? 'a-z0-9' : 'a-z0-9_-'
  const ascii: string[] = []
  const other: string[] = []
  for (const raw of terms) {
    if (typeof raw !== 'string') continue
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

function lexiconOf(rules: Rules): Partial<Record<ItemSignal, string[]>> {
  const held = (rules as Partial<Rules>).itemLexicons
  return held !== undefined && typeof held === 'object' ? held : RULES.itemLexicons
}

function exceptionsOf(rules: Rules): Partial<Record<ItemSignal, string[]>> {
  const held = (rules as Partial<Rules>).itemLexiconExceptions
  return held !== undefined && held !== null && typeof held === 'object' ? held : RULES.itemLexiconExceptions
}

/**
 * Words a lexicon cannot list, by their case: a doctor named by a capitalised
 * name with no dot (`Dr Chen`; `Dr. Chen` is the lexicon's `dr.`); `DR plan`
 * (disaster recovery) is not one.
 */
const CASED: Partial<Record<ItemSignal, RegExp>> = {
  health: /(?<![A-Za-z0-9])Dr[ \t]+[A-Z][a-z]+/g,
}

/** `text` with a group's exceptions (`bank holiday`, 孩子王) blanked out, so their words do not count. */
function withoutExceptions(text: string, group: ItemSignal, rules: Rules, isLoose: boolean): string {
  const terms = exceptionsOf(rules)[group]
  if (!Array.isArray(terms) || terms.length === 0 || text === '') return text
  const m = matcherOf(terms, isLoose)
  let out = text
  if (m.ascii !== undefined) {
    m.ascii.lastIndex = 0
    out = out.replace(m.ascii, hit => ' '.repeat(hit.length))
  }
  for (const term of m.other) out = out.split(term).join(' '.repeat(term.length))
  return out
}

/** How often, and in how many different words, a group's terms appear in `text`. */
function hitsOf(text: string, terms: readonly string[] | undefined, isLoose = false, cased?: RegExp): { matches: number; distinct: number } {
  if (text === '') return { matches: 0, distinct: 0 }
  const hasTerms = Array.isArray(terms) && terms.length > 0
  if (!hasTerms && cased === undefined) return { matches: 0, distinct: 0 }
  const m = hasTerms ? matcherOf(terms, isLoose) : { other: [] as string[] }
  let matches = 0
  const seen = new Set<string>()
  if (cased !== undefined) {
    cased.lastIndex = 0
    let hit: RegExpExecArray | null
    while ((hit = cased.exec(text)) !== null && matches <= 50) {
      matches++
      seen.add(hit[0].toLowerCase().replace(/\s+/g, ' '))
    }
  }
  if (m.ascii !== undefined) {
    m.ascii.lastIndex = 0
    let hit: RegExpExecArray | null
    while ((hit = m.ascii.exec(text)) !== null) {
      matches++
      seen.add(hit[0].toLowerCase().replace(/\s+/g, ' '))
      if (hit[0].length === 0) m.ascii.lastIndex++
      if (matches > 50) break
    }
  }
  for (const term of m.other) {
    let at = text.indexOf(term)
    if (at >= 0) seen.add(term)
    while (at >= 0 && matches <= 50) {
      matches++
      at = text.indexOf(term, at + term.length)
    }
  }
  return { matches, distinct: seen.size }
}

function normalized(text: string): string {
  return text.replace(/[‘’]/g, "'")
}

/** Groups a title, a name or an address touches: one hit is enough. */
export function labelSignals(text: string, rules: Rules = RULES): ItemSignal[] {
  try {
    const lexicon = lexiconOf(rules)
    // A file name's `_` is a space (`tax_return_2025.pdf`).
    const t = normalized(text.slice(0, 2000)).replace(/_/g, ' ')
    return SIGNALS.filter(group => hitsOf(withoutExceptions(t, group, rules, true), lexicon[group], true, CASED[group]).matches > 0)
  } catch {
    return []
  }
}

/**
 * Groups a content touches, held to more than one passing word: a short one
 * (a snippet, a description) on one hit; a long one on two different words
 * of the group, or three hits. Only the first CONTENT_SCAN characters are read.
 */
export function contentSignals(text: string | undefined, rules: Rules = RULES): ItemSignal[] {
  if (typeof text !== 'string' || text.length === 0) return []
  try {
    const lexicon = lexiconOf(rules)
    const t = normalized(text.length > CONTENT_SCAN ? text.slice(0, CONTENT_SCAN) : text)
    const isShort = t.length <= SHORT_CONTENT
    return SIGNALS.filter(group => {
      const { matches, distinct } = hitsOf(withoutExceptions(t, group, rules, false), lexicon[group], false, CASED[group])
      return isShort ? matches > 0 : distinct >= 2 || matches >= 3
    })
  } catch {
    return []
  }
}

type Judged = Pick<MemoryItem, 'source' | 'kind' | 'title' | 'depth'> &
  Partial<Pick<MemoryItem, 'who' | 'titleFrom' | 'people' | 'othersWords' | 'signals' | 'isStack' | 'origin' | 'hasNoKeyValue'>> & {
    /** The folders a file sits in under the person's root (`taxes`), read as its title is; handed in, never kept on the item. */
    where?: string
  }

/**
 * The item's level and the reason for it. High: a key (a key file whose
 * output held no key value is private, with no reason); health, salary or
 * identity in its title, people or content; a colleague's private words (a
 * 1:1 or a DM whose own lines touch family, health or a personal matter:
 * resigning, a confidence, a divorce; never a bare `private` or `leaving`,
 * which work says all day). Private: money, legal or family; other people's own words from a
 * meeting or a chat; a note the agent keeps about the person; a mail read in
 * full. Ordinary: the rest. Never throws.
 */
export function judgeItem(item: Judged, rules: Rules = RULES): ItemJudgement {
  try {
    if (item.kind === 'key' || item.source === 'keys') return item.hasNoKeyValue === true ? { level: 'private' } : { level: 'high', reason: 'key' }
    const label = [item.title ?? '', ...(Array.isArray(item.who) ? item.who : []), ...(typeof item.where === 'string' ? [item.where] : [])].join('\n')
    const fromLabel = item.isStack === true ? [] : labelSignals(label, rules)
    const fromContent = Array.isArray(item.signals) && CONTENT_SOURCES.includes(item.source) ? item.signals : []
    const has = (group: ItemSignal): boolean => fromLabel.includes(group) || fromContent.includes(group)
    for (const group of HIGH_SIGNALS) if (has(group)) return { level: 'high', reason: group as ItemReason }
    const isTwo = item.people === 2
    if (isTwo && item.othersWords === true && TALK_SIGNALS.some(group => fromContent.includes(group))) {
      return { level: 'high', reason: 'colleague_private' }
    }
    // A note about the person is private as such; money or legal words in it do not rename that.
    if (item.source === 'memory') return { level: 'private', reason: 'about_you' }
    for (const group of PRIVATE_SIGNALS) if (has(group)) return { level: 'private', reason: group as ItemReason }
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

/**
 * The words of `groups` a text holds, as written there, distinct, at most
 * `max`: what the detail view lists beside a high item, on demand. Never
 * stored. Never throws.
 */
export function matchedTerms(text: string, groups: readonly ItemSignal[], rules: Rules = RULES, max = 6): string[] {
  const out: string[] = []
  try {
    const lexicon = lexiconOf(rules)
    const t = normalized(text.length > CONTENT_SCAN ? text.slice(0, CONTENT_SCAN) : text).replace(/_/g, ' ')
    const lower = t.toLowerCase()
    const add = (word: string): void => {
      const one = word.replace(/\s+/g, ' ').trim()
      if (one !== '' && out.length < max && !out.some(held => held.toLowerCase() === one.toLowerCase())) out.push(one)
    }
    for (const group of groups) {
      const own = withoutExceptions(t, group, rules, true)
      const cased = CASED[group]
      if (cased !== undefined) {
        cased.lastIndex = 0
        let hit: RegExpExecArray | null
        while ((hit = cased.exec(own)) !== null && out.length < max) add(hit[0])
      }
      const terms = lexicon[group]
      if (!Array.isArray(terms) || terms.length === 0) continue
      const m = matcherOf(terms, true)
      if (m.ascii !== undefined) {
        m.ascii.lastIndex = 0
        let hit: RegExpExecArray | null
        while ((hit = m.ascii.exec(own)) !== null && out.length < max) {
          add(hit[0])
          if (hit[0].length === 0) m.ascii.lastIndex++
        }
      }
      const ownLower = own === t ? lower : own.toLowerCase()
      for (const term of m.other) if (ownLower.includes(term)) add(term)
    }
  } catch {
    return out
  }
  return out
}
