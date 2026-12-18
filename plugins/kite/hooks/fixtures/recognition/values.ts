import { BIP39_ENGLISH, EXAMPLE_IBANS, GIVEN_NAMES, TEST_CARDS } from '../value-data'

export function trimEnd(value: string, marks: string): string {
  let end = value.length
  while (end > 0 && marks.includes(value[end - 1]!)) end--
  return value.slice(0, end)
}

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

let names: ReadonlySet<string> | undefined
export const givenNames = (): ReadonlySet<string> => (names ??= new Set(GIVEN_NAMES))

let examples: ReadonlySet<string> | undefined
const exampleIbans = (): ReadonlySet<string> => (examples ??= new Set(EXAMPLE_IBANS))

export const SQL_INSERT = /\(([^()\n]{1,400})\)[ \t]*values[ \t]*\(([^()\n]{1,400})\)/gi
export const TEST_CONTEXT = /(?<![A-Za-z0-9])(?:tests?|testing|sandbox|staging|fixtures?|mocks?|dummy|samples?|examples?|demo|e2e|qa|unit|validators?|validate|validation|asserts?|stripe|braintree|adyen)(?![A-Za-z0-9])|测试|測試|テスト|沙箱|校验|校驗|示例|样例|樣例/i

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

export function cardNumbers(view: string): string[] {
  const out: string[] = []
  let worded: boolean | undefined
  for (const hit of view.matchAll(CARD_NUMBER)) {
    const digits = hit[0].replace(/[ /-]/g, '')
    // A fifth group can be a security code.
    const numbers = hit[0].length - digits.length === 4 ? [digits, digits.slice(0, 16)] : [digits]
    for (const number of numbers) {
      if (!issuer(number) || !luhn(number)) continue
      if (testCardNumbers().has(number) || (number.length === 18 && residentId(number))) break
      if (!ALWAYS_CARD.has(number.length) && !(worded ??= CARD_WORD.test(view))) continue
      out.push(number)
      break
    }
  }
  return out
}

export function publishedCardSpans(view: string): [number, number][] {
  const out: [number, number][] = []
  for (const hit of view.matchAll(CARD_NUMBER)) {
    if (testCardNumbers().has(hit[0].replace(/[ /-]/g, ''))) out.push([hit.index, hit.index + hit[0].length])
  }
  return out
}

const RESIDENT_ID = /(?<![0-9A-Za-z_])[1-9][0-9]{5} ?(?:18|19|20)[0-9]{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01]) ?[0-9]{3}[0-9Xx](?![0-9A-Za-z_])/g
const REGIONS = new Set('11 12 13 14 15 21 22 23 31 32 33 34 35 36 37 41 42 43 44 45 46 50 51 52 53 54 61 62 63 64 65 71 81 82 83 91'.split(' '))
const ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2]
const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

function residentId(text: string): boolean {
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

export const residentIds = (view: string): boolean => [...view.matchAll(RESIDENT_ID)].some(hit => residentId(hit[0]))

const IBAN_START = /(?<![A-Za-z0-9])[A-Za-z]{2}[0-9]{2}/g
const IBAN_LENGTHS = new Map(
  ('AD24 AE23 AL28 AT20 AZ28 BA20 BE16 BG22 BH22 BI27 BR29 BY28 CH21 CR22 CY28 CZ24 DE22 DJ27 DK18 DO28 EE20 EG29 ES24 FI18 FK18 FO18 FR27 GB22 GE22 GI23 GL18 GR27 GT28 HN28 ' +
    'HR21 HU28 IE22 IL23 IQ23 IS26 IT27 JO30 KW30 KZ20 LB28 LC32 LI21 LT20 LU20 LV21 LY25 MC27 MD24 ME22 MK19 MN20 MR27 MT31 MU30 NI28 NL18 NO15 OM23 PK24 PL28 PS29 PT25 QA29 ' +
    'RO24 RS22 RU33 SA24 SC31 SD18 SE24 SI19 SK24 SM27 SO23 ST25 SV28 TL23 TN24 TR26 UA29 VA22 VG24 XK20 YE30')
    .split(' ')
    .map(entry => [entry.slice(0, 2), Number(entry.slice(2))] as const),
)
const ALNUM = /^[0-9A-Za-z]$/

function ibanEnd(view: string, start: number): number {
  const length = IBAN_LENGTHS.get(view.slice(start, start + 2).toUpperCase())
  if (length === undefined) return -1
  const spaced = view[start + 4] === ' '
  let text = view.slice(start, start + 4).toUpperCase()
  let at = start + 4
  for (let count = 4; count < length; count++) {
    if (spaced && count % 4 === 0) {
      if (view[at] !== ' ') return -1
      at++
    }
    const char = view[at]
    if (char === undefined || !ALNUM.test(char)) return -1
    text += char.toUpperCase()
    at++
  }
  if (view[at] !== undefined && ALNUM.test(view[at]!)) return -1
  let remainder = 0
  for (const char of text.slice(4) + text.slice(0, 4)) {
    const value = char <= '9' ? char.charCodeAt(0) - 48 : char.charCodeAt(0) - 55
    remainder = (remainder * (value > 9 ? 100 : 10) + value) % 97
  }
  return remainder === 1 ? at : -1
}

function* ibanSpans(view: string): Generator<[number, number]> {
  for (const hit of view.matchAll(IBAN_START)) {
    const end = ibanEnd(view, hit.index)
    if (end >= 0) yield [hit.index, end]
  }
}

function isExampleIban(text: string): boolean {
  return exampleIbans().has(text.replace(/ /g, '').toUpperCase())
}

export function ibans(view: string, includeExamples = true): boolean {
  for (const [start, end] of ibanSpans(view)) {
    if (includeExamples || !isExampleIban(view.slice(start, end))) return true
  }
  return false
}

export function exampleIbanSpans(view: string): [number, number][] {
  return [...ibanSpans(view)].filter(([start, end]) => isExampleIban(view.slice(start, end)))
}

const ROUTING_NUMBER = /(?<![0-9A-Za-z_.,-])(?:0[0-9]|1[0-2]|2[1-9]|3[0-2]|6[1-9]|7[0-2]|80)[0-9]{7}(?![0-9A-Za-z_])(?![.,][0-9])/g

export function routingNumbers(view: string): number[] {
  const out: number[] = []
  for (const hit of view.matchAll(ROUTING_NUMBER)) {
    const d = [...hit[0]].map(char => char.charCodeAt(0) - 48)
    if ((3 * (d[0]! + d[3]! + d[6]!) + 7 * (d[1]! + d[4]! + d[7]!) + d[2]! + d[5]! + d[8]!) % 10 === 0) out.push(hit.index)
  }
  return out
}

const LETTER_RUN = /[A-Za-z]+/g
const RUN_GAP = /^(?:(?:[\t\n\v\f\r ,;|+\x22\x27()\[\]{}-]|[0-9]{1,2}[.):]?)*)$/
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

export function bip39Run(view: string, least = 12): boolean {
  const words = bip39Words()
  let row: string[] = []
  let wordCase = ''
  let last = 0
  for (const run of view.matchAll(LETTER_RUN)) {
    const word = run[0]
    const start = run.index
    if (row.length > 0 && (start - last > 16 || !RUN_GAP.test(view.slice(last, start)))) row = []
    last = start + word.length
    const lower = word.toLowerCase()
    const kind = words.has(lower) ? caseOf(word) : ''
    if (kind === '') {
      row = []
      continue
    }
    if (row.length > 0 && (kind === wordCase || (wordCase === 'first' && (kind === 'lower' || kind === 'title')))) {
      wordCase = kind
    } else {
      // A capitalized first word may introduce a lowercase phrase.
      row = []
      wordCase = kind === 'title' ? 'first' : kind
    }
    row.push(lower)
    if (row.length >= least && phraseWords(row.slice(-least), false)) return true
  }
  return false
}
