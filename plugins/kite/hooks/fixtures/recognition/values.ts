import { CARD_NUMBER, bip39Spans, cardMatches, residentId, testCardNumbers } from '../../secret-values'
import { EXAMPLE_IBANS, GIVEN_NAMES } from '../value-data'

export { CARD_NUMBER, bip39Words, luhn, phraseWords, testCardNumbers, valueView } from '../../secret-values'

export function bip39Run(view: string, least = 12): boolean {
  return !bip39Spans(view, least).next().done
}

export function cardNumbers(view: string): string[] {
  return Array.from(cardMatches(view), hit => hit.number)
}

export function trimEnd(value: string, marks: string): string {
  let end = value.length
  while (end > 0 && marks.includes(value[end - 1]!)) end--
  return value.slice(0, end)
}

let names: ReadonlySet<string> | undefined
export const givenNames = (): ReadonlySet<string> => (names ??= new Set(GIVEN_NAMES))

let examples: ReadonlySet<string> | undefined
const exampleIbans = (): ReadonlySet<string> => (examples ??= new Set(EXAMPLE_IBANS))

export const SQL_INSERT = /\(([^()\n]{1,400})\)[ \t]*values[ \t]*\(([^()\n]{1,400})\)/gi
export const TEST_CONTEXT = /(?<![A-Za-z0-9])(?:tests?|testing|sandbox|staging|fixtures?|mocks?|dummy|samples?|examples?|demo|e2e|qa|unit|validators?|validate|validation|asserts?|stripe|braintree|adyen)(?![A-Za-z0-9])|测试|測試|テスト|沙箱|校验|校驗|示例|样例|樣例/i

export function publishedCardSpans(view: string): [number, number][] {
  const out: [number, number][] = []
  for (const hit of view.matchAll(CARD_NUMBER)) {
    if (testCardNumbers().has(hit[0].replace(/[ /-]/g, ''))) out.push([hit.index, hit.index + hit[0].length])
  }
  return out
}

const RESIDENT_ID = /(?<![0-9A-Za-z_])[1-9][0-9]{5} ?(?:18|19|20)[0-9]{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01]) ?[0-9]{3}[0-9Xx](?![0-9A-Za-z_])/g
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
