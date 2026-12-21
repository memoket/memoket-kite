import { BIP39_ENGLISH, TEST_CARDS } from './secret-data'
import { looksRandom } from './secrets'

type Span = { start: number; end: number }

// Normalization must preserve offsets for redaction.
const VALUE_CHARS = /[\uff01-\uff5e\u2010-\u2015\u2212\ufe58\ufe63]/g

export function valueView(text: string): string {
  return text.replace(VALUE_CHARS, mark => {
    const code = mark.charCodeAt(0)
    return code >= 0xff01 && code <= 0xff5e ? String.fromCharCode(code - 0xfee0) : '-'
  })
}

let bip39: ReadonlySet<string> | undefined
export const bip39Words = (): ReadonlySet<string> => (bip39 ??= new Set(BIP39_ENGLISH))

let testCards: ReadonlySet<string> | undefined
export const testCardNumbers = (): ReadonlySet<string> => (testCards ??= new Set(Object.values(TEST_CARDS).flat()))

// Allow an expiry date or security code after the last group.
export const CARD_NUMBER = /(?<![0-9A-Za-z_.])[0-9]{13,19}(?![0-9A-Za-z_])(?!\.[0-9])|(?<![0-9A-Za-z_.])(?<![0-9]{4}[ /-])(?<![0-9]{4}  )(?:[0-9]{4}(?:(?:[ /-]| {2})[0-9]{4}){3}(?:[ /-]| {2})[0-9]{3}|[0-9]{4}(?:(?:[ /-]| {2})[0-9]{4}){2}(?:[ /-]| {2})[0-9]{1,7}|[0-9]{4}(?:[ /-]| {2})[0-9]{6}(?:[ /-]| {2})[0-9]{4,5})(?![0-9A-Za-z_])(?!\.[0-9])(?!(?:[ /-]| {2})[0-9]{4}(?![0-9]))/g
// Product codes can pass Luhn at ambiguous card lengths.
const CARD_WORD = /(?<![A-Za-z0-9])(?:(?:bank|credit|debit|prepaid)?cards?|cc|visa|master[ \t-]?card|amex|american[ \t]express|discover|jcb|diners|maestro|union[ \t-]?pay|cvv2?|cvc2?|pan|exp(?:iry|ires|iration)?)(?![A-Za-z0-9])|卡|カード/i
const ALWAYS_CARD = new Set([15, 16, 19])

export function luhn(digits: string): boolean {
  let total = 0
  for (let i = digits.length - 1, at = 0; i >= 0; i--, at++) {
    let value = digits.charCodeAt(i) - 48
    if (at % 2 === 1) value = value > 4 ? value * 2 - 9 : value * 2
    total += value
  }
  return total % 10 === 0
}

function issuer(digits: string): boolean {
  const size = digits.length
  const two = Number(digits.slice(0, 2))
  const three = Number(digits.slice(0, 3))
  const four = Number(digits.slice(0, 4))
  if (digits[0] === '4') return size === 13 || size === 16 || size === 19
  if ((two >= 51 && two <= 55) || (four >= 2221 && four <= 2720)) return size === 16
  if (two === 34 || two === 37) return size === 15
  if (digits.startsWith('6011') || (three >= 644 && three <= 649) || two === 62 || two === 65) return size >= 16 && size <= 19
  if (four >= 3528 && four <= 3589) return size >= 16 && size <= 19
  if (two === 36) return size === 14
  if ((three >= 300 && three <= 305) || four === 3095 || two === 38 || two === 39) return size >= 14 && size <= 19
  if ([50, 56, 57, 58, 63, 67].includes(two)) return size >= 13 && size <= 19
  return false
}

export function* cardMatches(view: string): Generator<Span & { number: string }> {
  let worded: boolean | undefined
  for (const hit of view.matchAll(CARD_NUMBER)) {
    const digits = hit[0].replace(/[ /-]/g, '')
    // A fifth group can be a security code.
    const numbers = hit[0].length - digits.length === 4 ? [digits, digits.slice(0, 16)] : [digits]
    for (const number of numbers) {
      if (!issuer(number) || !luhn(number)) continue
      if (testCardNumbers().has(number) || (number.length === 18 && residentId(number))) break
      if (!ALWAYS_CARD.has(number.length) && !(worded ??= CARD_WORD.test(view))) continue
      yield { start: hit.index, end: hit.index + hit[0].length, number }
      break
    }
  }
}

const REGIONS = new Set('11 12 13 14 15 21 22 23 31 32 33 34 35 36 37 41 42 43 44 45 46 50 51 52 53 54 61 62 63 64 65 71 81 82 83 91'.split(' '))
const ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2]
const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

export function residentId(text: string): boolean {
  const digits = text.replace(/ /g, '')
  if (digits.length !== 18 || !REGIONS.has(digits.slice(0, 2))) return false
  const year = Number(digits.slice(6, 10))
  const month = Number(digits.slice(10, 12))
  const day = Number(digits.slice(12, 14))
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  if (month < 1 || month > 12 || day < 1 || day > MONTH_DAYS[month - 1]!) return false
  if (month === 2 && day === 29 && !leap) return false
  let total = 0
  for (let i = 0; i < 17; i++) total += (digits.charCodeAt(i) - 48) * ID_WEIGHTS[i]!
  return '10X98765432'[total % 11] === digits[17]!.toUpperCase()
}

const LETTER_RUN = /[A-Za-z]+/g
const RUN_GAP = /^(?:(?:[\t\n\v\f\r ,;|+\x22\x27()\[\]{}-]|[0-9][.:]?)*)$/
const LOWER = /^[a-z]+$/
const UPPER = /^[A-Z]+$/
const CAPITALIZED = /^[A-Z][a-z]+$/
const PROSE_WORDS = new Set('about above across again all almost alone already also always among another any around away because before behind below between can come during either else enough few file find first give good great have into just keep know like little long make more much must need never next now off often old once one only other over own people place put rather right same say since soon still such sure that then there they thing this time two under until upon use very want way what when where will you'.split(' '))

// Repeated test vectors and ordinary prose can consist entirely of BIP39 words.
export function phraseWords(words: readonly string[], labeled: boolean): boolean {
  if (new Set(words).size < 8) return false
  return labeled || words.filter(word => PROSE_WORDS.has(word)).length <= 4
}

function caseOf(word: string): string {
  if (LOWER.test(word)) return 'lower'
  if (UPPER.test(word)) return 'upper'
  return CAPITALIZED.test(word) ? 'title' : ''
}

export function* bip39Spans(view: string, least = 12): Generator<Span> {
  const words = bip39Words()
  const row: string[] = []
  let wordCase = ''
  let start = 0
  let end = 0
  let accepted = false
  for (const run of view.matchAll(LETTER_RUN)) {
    const word = run[0]
    const lower = word.length <= 8 ? word.toLowerCase() : ''
    const kind = words.has(lower) ? caseOf(word) : ''
    const sameCase = kind === wordCase || (wordCase === 'first' && (kind === 'lower' || kind === 'title'))
    if (kind && row.length > 0 && sameCase && run.index - end <= 16 && RUN_GAP.test(view.slice(end, run.index))) {
      wordCase = kind
    } else {
      if (accepted) yield { start, end }
      accepted = false
      row.length = 0
      if (!kind) continue
      start = run.index
      wordCase = kind === 'title' ? 'first' : kind
    }
    end = run.index + word.length
    if (!accepted) {
      if (row.length === least) row.shift()
      row.push(lower)
      accepted = row.length === least && phraseWords(row, false)
    }
  }
  if (accepted) yield { start, end }
}

export const LABEL_KEY = /(?<![A-Za-z0-9])(?:private[ \t_-]?key|priv(?:[ \t_-]?key)?|wallet[ \t_-]key|secret[ \t_-]key|(?:signer|signing|metamask|eth|ethereum|solana|account)[ \t_-]?key|key[ \t_-]?pair)(?![A-Za-z0-9])|私钥|私鑰|秘密鍵/gi
const KEY_HEX = /(?:0x)?[0-9A-Fa-f]{64}(?![0-9A-Za-z_])/y
// Solana key files can contain a JSON array of 32 or 64 bytes.
const KEY_BYTES = /\[(?:[ \t\r\n]{0,4}[0-9]{1,3}[ \t\r\n]{0,4},){31}(?:(?:[ \t\r\n]{0,4}[0-9]{1,3}[ \t\r\n]{0,4},){32})?[ \t\r\n]{0,4}[0-9]{1,3}[ \t\r\n]{0,4}\]/y
// WIF and extended wallet keys use different Base58 prefixes and lengths.
export const WALLET_KEY = /(?<![A-Za-z0-9])(?:5[HJK][1-9A-HJ-NP-Za-km-z]{49}|[KL][1-9A-HJ-NP-Za-km-z]{51}|[xyzt]prv[1-9A-HJ-NP-Za-km-z]{106,107})(?![A-Za-z0-9])/g

export const LABEL_PHRASE = /(?<![A-Za-z0-9])(?:seed(?:[ \t-]?(?:phrase|words?))?|(?:secret[ \t-])?recovery[ \t-](?:phrase|words|seed)|backup[ \t-](?:phrase|seed|words)|mnemonic(?:[ \t-](?:phrase|words|seed))?|(?:wallet|ledger|trezor)[ \t-](?:seed|words|phrase))(?![A-Za-z0-9])|助记词|助記詞|种子词|種子詞|恢复短语|恢復短語/gi
const PHRASE_GAP = /(?:[\t\n\v\f\r ,;|+\x22\x27()\[\]{}-]|[0-9]{1,2}[.):]?){1,12}/y
const PHRASE_WORD = /[A-Za-z]{3,8}(?![A-Za-z0-9])|[\u4e00-\u9fff](?![\u4e00-\u9fff])/y
// A separator may straddle Markdown emphasis, table cells or JSON quotes.
const EXPLICIT = /[\x22\x27*_`]{0,3}(?:[ \t]{0,8}(?:->|=>|\u2192|[:=|>#]|就?是|为|為|は)|[ \t]{1,8}(?:is|was|are)(?:[ \t]{0,8}:)?(?=[ \t])|[ \t]{1,8}-(?=[ \t]))(?:[ \t]{0,8}[\x22\x27*_`#(]{1,3}){0,2}[ \t]{0,8}/iy
const IMPLICIT = /[ \t]{0,3}\(?/y
const FOR_WORDS = /[ \t]+(?:for|to|of|on|at|in)(?:[ \t]+[A-Za-z0-9\x27\u2019-]{1,24}){1,4}?(?=[ \t]*(?:[:=]|(?:is|was)[ \t]))/iy

export function matchAt(pattern: RegExp, text: string, at: number): RegExpExecArray | null {
  pattern.lastIndex = at
  return pattern.exec(text)
}

export function afterLabel(view: string, end: number): [at: number, explicit: boolean] {
  let explicit = matchAt(EXPLICIT, view, end)
  if (explicit !== null) return [end + explicit[0].length, true]
  const words = matchAt(FOR_WORDS, view, end)
  if (words !== null) {
    const from = end + words[0].length
    explicit = matchAt(EXPLICIT, view, from)
    if (explicit !== null) return [from + explicit[0].length, true]
  }
  return [end + (matchAt(IMPLICIT, view, end)?.[0].length ?? 0), false]
}

export function privateKeyAt(view: string, start: number): Span | undefined {
  const key = matchAt(KEY_HEX, view, start) ?? matchAt(KEY_BYTES, view, start)
  if (key) return { start, end: start + key[0].length }
}

export function seedPhraseAt(view: string, at: number): Span | undefined {
  const words = bip39Words()
  const found: string[] = []
  let misses = 0
  let start = at
  let end = at
  while (true) {
    const gap = matchAt(PHRASE_GAP, view, at)
    if (gap !== null) at += gap[0].length
    else if (found.length > 0) break
    const word = matchAt(PHRASE_WORD, view, at)
    if (word === null) break
    const text = word[0].toLowerCase()
    if (text.charCodeAt(0) < 0x4e00 && !words.has(text) && (++misses > 1 || found.length >= 12)) break
    if (!found.length) start = at
    found.push(text)
    at += word[0].length
    end = at
    if (found.length === 12 && !phraseWords(found, true)) return
  }
  if (found.length >= 12) return { start, end }
}

export function valueSpans(text: string): Span[] {
  if (text.length < 13) return []
  const view = valueView(text)
  const spans = [...bip39Spans(view)]
  if (/[0-9]/.test(view)) {
    for (const { start, end } of cardMatches(view)) spans.push({ start, end })
  }
  for (const hit of view.matchAll(WALLET_KEY)) {
    if (looksRandom(hit[0])) spans.push({ start: hit.index, end: hit.index + hit[0].length })
  }
  for (const label of view.matchAll(LABEL_KEY)) {
    const [at] = afterLabel(view, label.index + label[0].length)
    const span = privateKeyAt(view, at)
    if (span) spans.push(span)
  }
  let previousEnd = 0
  for (const label of view.replace(/_/g, ' ').matchAll(LABEL_PHRASE)) {
    if (label.index < previousEnd) continue
    const [at] = afterLabel(view, label.index + label[0].length)
    const span = seedPhraseAt(view, at)
    if (span) {
      spans.push(span)
      previousEnd = span.end
    }
  }
  return spans
}
