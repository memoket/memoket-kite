// Which policy classes a memory item's label or content touches, and the level and reason that follow.
// Reasons rank by DEFAULT_ORDER, then custom classes in policy order; family and health also count in
// private talk. Conformance (`recognize`) reports the same classes sorted.

import { FINANCIAL_PHRASES, KINSHIP, NOTE_TERMS, PERSON_RULES, PURCHASE_CUES } from './value-data'
import { LEVEL_RANK, isHeldNote, type ItemLevel, type ItemReason, type ItemSignal, type MemoryItem } from './model'
import { levelOf } from './policy'
import type { Policy, PolicyClass } from './policy'
import { DEFAULT_POLICY, type NoteCues } from './policy-data'
import { RULES, type Rules } from './rules'
import { findSecrets, hasAssignedValue, holdsNoteSecret } from './secrets'
import { CARD_NUMBER, SQL_INSERT, TEST_CONTEXT, exampleIbanSpans, givenNames, ibans, publishedCardSpans, residentIds, routingNumbers, trimEnd, valueView } from './values'

export type ItemJudgement = { level: ItemLevel; reason?: ItemReason }

const DEFAULT_ORDER: readonly string[] = ['health', 'salary', 'money', 'identity', 'legal', 'family', 'personal']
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

// Work files and documents are judged by their labels. These sources also carry people's words.
const CONTENT_SOURCES: readonly MemoryItem['source'][] = ['meetings', 'chat', 'mail', 'calendar', 'shared']

export const CONTENT_SCAN = 20_000
const SCAN = { label: 2_000, content: CONTENT_SCAN, note: 2_000 }
const SHORT_CONTENT = 600
const EMPTY: readonly string[] = []
const DOCTOR = /(?<![A-Za-z0-9])Dr[ \t]+[A-Z][a-z]+/g
const NOTE_DOCTOR = /(?<![A-Za-z0-9])Dr\.?[ \t]+[A-Z][a-z]+/g
// These labels also appear in ordinary software terms. Require a matching value.
const NOTE_LABELS: Readonly<Record<string, readonly (readonly [RegExp, ValueKind])[]>> = {
  money: [
    [/(?<![a-z0-9_-])(?:(?:bank|credit|debit|prepaid)[ \t_-]?cards?|iban|sort[ \t]+code|bsb|401\(?k\)?|403\(?b\)?|(?:roth[ \t]+)?ira)(?![a-z0-9_-])|银行卡|銀行卡|储蓄卡|儲蓄卡|借记卡|借記卡|卡号|卡號|(?<![创構构新重搭组組自修扩擴内內封其提递遞转轉外成社移初高选選命集当當空心手家打员員施加美分完开開务務进進发發运運流并並平可单單多每首本该該同换換整执執])(?:工|建|农|農|中|招|交)行卡|邮储卡|郵儲卡|银联|銀聯|支付宝(?:账号|账户|帐号|帐户)|支付寶(?:帳號|帳戶|賬號|賬戶)|微信(?:支付)?(?:账号|账户|帐号|帐户|帳號|帳戶|賬號|賬戶)|(?:证券|股票)账户|(?:證券|股票)帳戶|开户行|開戶行/gi, 'value'],
    [/(?<![a-z0-9_-])(?:visa|master[ \t-]?card|amex|american[ \t]+express|discover[ \t]+card|jcb|maestro|diners(?:[ \t]+club)?|union[ \t-]?pay|cards?)(?![a-z0-9_-])|カード/gi, 'card'],
    [/(?<![a-z0-9_-])(?:a\/c|acct(?:[ \t_-]*(?:no\.?|number|num|#))?|account[ \t_-]*(?:no\.?|number|num|#)|card[ \t_-]*(?:no\.?|num(?:ber)?|#)|cc[ \t_-]*(?:#|no\.?|num(?:ber)?)|checking|savings)(?:(?<=[#.])|(?![a-z0-9_-]))|收款(?:账户|账号|帐户|帐号|帳戶|帳號)|对公(?:账户|账号)|對公(?:帳戶|帳號)|(?:汇款|匯款|邮局|郵局)(?:账号|账户|帳號|帳戶)|口座番号|口座|普通預金|当座預金|支店|記号/gi, 'number'],
  ],
  identity: [
    [/(?<![a-z0-9_-])(?:national[ \t]+insurance(?:[ \t]+(?:number|no\.?))?|ni[ \t]+number|nhs[ \t]+(?:number|no\.?)|aadhaa?r(?:[ \t]+(?:number|no\.?|card))?|social[ \t]+insurance[ \t]+number|tax[ \t]+file[ \t]+number|hkid|nino|itin|dl[ \t_-]*(?:#|no\.?|number)|medicare[ \t]+(?:number|no\.?|card)|personalausweis(?:[ \t_-]*(?:nr\.?|nummer))?|(?:my|his|her|your|their)[ \t]+social)(?:(?<=[#.])|(?![a-z0-9_-]))|マイナンバー|個人番号|パスポート(?:番号)?|運転免許証(?:番号)?|在留カード(?:番号)?|保険証(?:番号)?/gi, 'value'],
    [/(?<![A-Za-z0-9_-])(?:SIN|NI|NHS|CPF|TFN|NRIC|BSN|PESEL|DNI|NIE|NIF|CURP|EIN)(?![A-Za-z0-9_-])/g, 'value'],
    [/(?<![a-z0-9_-])pan(?:[ \t]+(?:card|number|no\.?))?(?![a-z0-9_-])/gi, 'pan'],
    [/(?<![a-z0-9_-])my[ \t]+number(?![a-z0-9_-])/gi, 'mynumber'],
  ],
  salary: [
    [/(?<![a-z0-9_-])(?:bonus(?:es)?|total[ \t]+comp(?:ensation)?|comp|tc|ctc|take[ \t-]?home(?:[ \t]+pay)?|base[ \t]+(?:pay|salary)|annual[ \t]+(?:pay|income)|(?:got|get|gets|getting|gave|a|my|pay)[ \t]+raise|(?:hourly|daily|day|consulting|billing)[ \t]+rate|(?:i|she|he|they)(?:[ \t]+(?:now|still|only|currently|probably))?[ \t]+(?:earn|earns|earned|earning|make|makes|made|making)|offer(?=[ \t]*:))(?![a-z0-9_-])|年収|月給|給料|給与|ボーナス|手取り|時給|年俸|賞与/gi, 'amount'],
  ],
}

type Matcher = { ascii?: RegExp; other: string[] }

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
function folded(text: string, ascii: boolean): string {
  let out: string[] | undefined
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    const to = code < 0x80 ? (ascii && code >= 0x41 && code <= 0x5a ? code + 32 : code) : FOLD.get(code) ?? code
    if (to !== code) (out ??= text.split(''))[i] = String.fromCharCode(to)
  }
  return out === undefined ? text : out.join('')
}

const termKey = (raw: string): string => folded(raw.trim(), true).replace(/[‘’]/g, "'")

// Labels treat punctuation in file names as word boundaries. Content also keeps '-' and '_' inside words.
function matcherOf(terms: readonly string[], isLoose: boolean): Matcher {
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

const QUOTED_CODE = /```[\s\S]*?```|`[^`\n\r\u2028\u2029]*`/g
const ASCII_RUN = /[!-~]+/g
const CJK_PATH = /(?<![A-Za-z0-9_])(?:[a-zA-Z]:)?[\/\\](?:[A-Za-z0-9_.-]{1,64}[\/\\]){1,8}[\u3400-\u9fff][\u3400-\u9fffA-Za-z0-9_.\/\\-]*/g
const CJK_NICKNAME = /(?:[阿小老][\u3400-\u9fff]{1,2}|[A-Z][a-z]{1,29})的$/
const OWNED_WORD = /[ \t*_]{1,8}([A-Za-z]{3,30})(?![A-Za-z0-9_-])/y
const RELATION_LEAD = /(?<![A-Za-z0-9_'-])(?:[Mm]y|[Yy]our|[Oo]ur|[Hh]is|[Hh]er|[Tt]heir|[A-Z][a-z]{0,29}'s|[A-Z][a-z]{0,28}s')[ \t]{1,8}(?:(?:little|big|older|younger|eldest|oldest|youngest|first|second|late|only|small|whole|extended|deceased|beloved|new|ex|twin|adopted|foster)[ \t]{1,8}){0,2}$/
const INJURY = /(?<![a-z0-9_-])(?:broke|hurt|injured|sprained|twisted|fractured|dislocated)[ \t]+(?:my|your|our|his|her|their|the|a)[ \t]+(?:left[ \t]+|right[ \t]+)?(?:arm|leg|wrist|shoulder|ankle|foot|hand|back|neck|hip|knee|finger|toe|elbow|rib)(?![a-z0-9_-])/gi
const DEBT = /(?<![a-z0-9_-])owe[sd]?(?:[ \t]+[a-z]{1,24}){0,3}(?=[ \t]+[$£€¥0-9])|(?<![a-z0-9_-])(?:earned|won|received|saved|made)[ \t]+(?:(?:some|a lot of|so much|the|prize)[ \t]+)?money(?![a-z0-9_-])/gi
const PAY = /(?<![a-z0-9_-])pay(?:s|ing)?[ \t]+[a-z]{1,30}[ \t]+(?:[$£€¥]?[0-9]{1,7}[kK]?|[a-z]{3,12}[ \t]+(?:bucks|dollars))[ \t]+(?:a|an|per)[ \t]+(?:hour|day|week|month|year)(?![a-z0-9_-])/gi
const MEMBER = /^(?:(?:this|self|obj|data|user|record|row|request|response|payload|model|params)\.)/i
const EARNER = /(?<![A-Za-z0-9_'-])(?:(?:[Mm]y|[Hh]is|[Hh]er|[Tt]heir) )?([A-Z][a-z]{1,29}|[Ii]|he|she|they|you|we|boss|partner|wife|husband|brother|sister|mom|dad|manager|friend|colleague|coworker)(?:[ \t]{1,8}(?:now|still|only|currently|probably|reportedly|usually|just|is|was|are|am))?[ \t]{1,8}$/
const INCOME = /(?<![a-z0-9_-])(?:earn(?:s|ed|ing)?|mak(?:e|es|ing)|made|tak(?:es?|ing)[ \t]+home|took[ \t]+home|bring(?:s|ing)?[ \t]+(?:home|in)|brought[ \t]+(?:in|home)|(?:get|gets|getting|got|is|are|was|were)[ \t]+paid|gross(?:es|ed|ing)?|net(?:s|ted|ting)?)(?=([ \t]{1,8}(?:(?:roughly|about|around|almost|over|under|nearly|approximately|just|more than|less than)[ \t]{1,8}){0,2}(?:(?:[$£€¥]|(?:usd|eur|gbp|cad|aud|rmb|cny)[ \t]{1,3})[ \t]?[0-9]|(?:[0-9]{1,9}(?:[.,][0-9]{1,3}){0,3}|(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|a)(?:[ -](?:one|two|three|four|five|six|seven|eight|nine|hundred)){0,2})[ \t]{0,4}(?:k|grand|thousand|million|dollars?|bucks|pounds?|euros?|usd|gbp|eur|(?:a|an|per|each|every)[ \t]{1,4}(?:year|month|week|hour|day)|annually|monthly|yearly)(?![a-z0-9_-]))))/gi
const CJK_INCOME = /(?:月入|年入|日入|(?:(?:每|一)(?:年|个?月|個月|周|週|天|小时|小時)|税后|稅後|税前|稅前)(?:(?:税后|稅後|税前|稅前)(?:能?[拿挣掙赚賺]|到手)?|能?(?:挣到?|掙到?|赚到?|賺到?|拿到?|领到?|領到?|到手|实发|實發|入账|入帳)))(?=((?:大概|差不多|大约|大約|约|約|有|是)?[ \t]{0,4}[¥￥$]?[0-9零〇一二两兩三四五六七八九十百千万萬亿億.,]{1,16}(?:[kKwW元块塊万萬千百亿億]|美元|人民币|人民幣)))/g
const JOIN = /(?<![a-z0-9_-])(?:and|but|because|while|although|so|since|before|after)(?![a-z0-9_-])|所以|因为|因為|但是|不过|不過|虽然|雖然|同时|同時/gi
const PRODUCT_MODIFIERS = /^(?:(?:的|证|證|权|權|科|医生|醫生|传票|申請|申请|延期|预约|預約|查询|查詢|审核|審核|上传|上傳|扫描|掃描|識別|识别|进度|進度|预测|預測|违约|違約|文书|直播|数据|資料|重置|报告|報告|记录|記錄|审批|管理|结果|結果|换算|计算|生成|文案|欠款|预约挂号|术后护理){1,3})$/
const PERSONAL_EVENTS: Record<string, RegExp> = { health: INJURY, money: DEBT, salary: PAY }
const CODE_MARK = /[.\\/@(]/
const ASCII_RUN_ONLY = /^[!-~]+$/
const CODE_SHAPE = /:\/\/|\\|(?<![A-Za-z0-9_])\/[A-Za-z0-9_.~-]|(?<![0-9])\/[^/]*\/|\/[0-9]*[^0-9/][^/]*\/|\/[0-9]+\/(?![0-9])|[A-Za-z0-9_]\.[A-Za-z_][A-Za-z0-9_]/
const CALL = /[A-Za-z0-9_]\((?![0-9]|s\))/g
// A parenthetical description such as `MRI(brain)` can resemble a function call.
const DESCRIPTION = /\((?![^)]{0,40}[a-z][A-Z])[A-Za-z\u3400-\u9fff](?:[A-Za-z0-9\u3400-\u9fff '&/+.-]|, ){0,39}\)/y
const RUN_START = '<([{\'"*@'
const RUN_END = '.,;:!?)]}\'"*>'
const CODE_TAIL = '.,;:!?'
const DOCUMENT_FILE = /(?<=[A-Za-z0-9_)\]-])\.(?:pdf|docx?|odt|rtf|pages|txt|text|md|markdown|csv|tsv|xlsx?|ods|numbers|pptx?|odp|key|jpe?g|png|gif|hei[cf]|tiff?|bmp|webp|eml|msg|mbox|vcf|ics|zip|gz|tgz|tar|7z|rar|bz2|xz|dmg|mp3|m4a|wav|mp4|mov|epub|ofx|qfx)$/i
const SOURCE_FILE = /(?<=[A-Za-z0-9_-])\.(?:py|pyi|pyx|ipynb|js|jsx|mjs|cjs|ts|tsx|mts|cts|go|rs|java|kt|kts|scala|swift|c|h|cc|cpp|cxx|hpp|cs|fs|rb|php|pl|lua|jl|dart|ex|exs|erl|hs|clj|sql|sh|bash|zsh|ps1|bat|css|scss|sass|less|vue|svelte|proto|graphql|gql|tf|gradle|wasm|so|dll|dylib|class|jar|prisma|sol)$/i
const DATA_FILE = /(?<=[A-Za-z0-9_-])\.(?:json|jsonl|yaml|yml|toml|ini|cfg|conf|env|lock|xml|html?|map|snap|tmpl|j2|hbs|ejs)$/i
const PROJECT_FILE = /^(?:(?:readme|changelog|changes|history|license|licence|copying|notice|authors|contributing|security|code_of_conduct|todo)\.[A-Za-z]+)$/i
const PATH = /[/\\]/
const CODE_FOLDER = /(?:^|[/\\:])(?:src|lib|libs|test|tests|spec|specs|fixture|fixtures|testdata|mock|mocks|assets|static|public|dist|build|vendor|node_modules|packages|docs|templates|examples|scripts|migrations|seeds)(?=[/\\:]|$)/i
const PERSONAL_FOLDER = /(?:^|[/\\:])(?:personal|private|documents|desktop|downloads|pictures|photos|scans)(?=[/\\:]|$)/i
const HOME_FOLDER = /^(?:(?:~|\/Users\/[^/]+|\/home\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)[/\\][^/\\]+)/i
const CODE_HOST = /:\/\/(?:[A-Za-z0-9-]+\.)*(?:github\.com|gitlab\.com|bitbucket\.org|githubusercontent\.com)(?![A-Za-z0-9.-])/i
const WEB_HOST = /^(?:(?:[A-Za-z0-9-]{1,63}\.){1,8}[A-Za-z]{2,63}(?::[0-9]{1,5})?)$/i
const MAILBOX = /^(?:(?:mailto:)?[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z][A-Za-z0-9-]{1,62})$/i
const SENTENCE_END = /[\n\r\u2028\u2029;\uff1b\u3002\uff01\uff1f]|[.!?](?=[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]|$)/g
const CLAUSE_END = /[\n\r\u2028\u2029;\uff1b\u3002\uff01\uff1f\uff0c\u3001\u2013\u2014()\uff08\uff09]|[.!?,](?=[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]|$)|(?<=[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff])-(?=[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff])/g
const NAME_POSSESSIVE = /(?<![A-Za-z0-9_'])[A-Z][a-z]{1,29}'s(?![A-Za-z0-9])/g
const CJK_NAME_POSSESSIVE = /[王李张刘陈杨黄赵吴周徐孙马朱胡郭何高林罗郑梁谢宋唐许韩冯邓曹彭曾肖田董袁潘于蒋蔡余杜叶程苏魏吕丁任沈姚卢姜崔钟谭陆汪范金石廖贾夏韦付方白邹孟熊秦邱江尹薛闫段雷侯龙史陶黎贺顾毛郝龚邵万钱严覃武戴莫孔向汤張劉陳楊黃趙吳孫馬羅鄭謝許韓馮鄧蕭葉蘇魏呂盧鍾譚陸賈韋鄒閆龍陶賀顧龔萬錢嚴湯][\u4e00-\u9fff]{1,2}的/g
const CAPITALIZED_WORD = /(?<![A-Za-z0-9_'])[A-Z][a-z]{1,14}(?![A-Za-z0-9_])/g
const PERSON_TITLE = /(?<![A-Za-z0-9_])(?:CEO|CTO|CFO|COO|CIO|CPO|CMO|CISO|VP|SVP|EVP|GM|PM)(?![A-Za-z0-9_])|(?<![A-Za-z0-9_])(?:ceo|cto|cfo|coo|cio|cpo|cmo|vp|candidate|owner|customer|client|patient|employee|colleague|coworker|co-worker|teammate|manager|intern|contractor|applicant|founder|co-?founder|boss|director|recruiter)'s(?![A-Za-z0-9])/gi
const CJK_PERSON = /[王李张刘陈杨黄赵吴徐孙朱胡郭林罗郑梁谢宋唐韩冯邓曹彭曾肖田董袁潘蒋蔡杜叶苏魏吕丁沈姚卢姜崔谭陆汪廖贾夏韦邹孟熊秦邱尹薛闫雷侯陶黎贺郝龚邵覃戴莫孔汤張劉陳楊黃趙吳孫羅鄭謝韓馮鄧蕭葉蘇魏呂盧譚陸賈韋鄒閆陶賀龔湯](?:总|總|工|经理|經理|总监|總監|老师|老師|主管|主任|老板|老闆|律师|律師|医生|醫生|博士|教授|先生|女士|小姐|阿姨|姐|哥)/g
// A phrase such as `medical records importer` refers to software even beside a name.
const COMPOUND_GAP = /^(?:[ \t_/-]*(?:[A-Za-z0-9]{1,24}[ \t_/-]+){0,2})$/
const FUNCTION_WORDS = new Set('a about after an and are as at be because been before but by during for from had has have he her his in into is it its my of on or our out over she since so than that the their them then they this through to until was we were when while with your'.split(' '))
const CJK_NAME_BEFORE = /[王李张刘陈杨黄赵吴徐孙朱胡郭林罗郑梁谢宋唐韩冯邓曹彭曾肖田董袁潘蒋蔡杜叶苏魏吕丁沈姚卢姜崔谭陆汪廖贾夏韦邹孟熊秦邱尹薛闫雷侯陶黎贺郝龚邵覃戴莫孔汤張劉陳楊黃趙吳孫羅鄭謝韓馮鄧蕭葉蘇魏呂盧譚陸賈韋鄒閆陶賀龔湯][\u4e00-\u9fff]{1,2}$/
const STRONG_VALUE = /(?<![0-9A-Za-z])[0-9*\u2022\u25cf#xX._]{3}[-. ][0-9*\u2022\u25cf#xX._]{2}[-. ][0-9]{4}(?![0-9])|(?<![*\u2022\u25cf#xX0-9A-Za-z])[*\u2022\u25cf#xX]{4}(?:[ -]?[*\u2022\u25cf#xX]{4}){0,2}[ -]?[0-9]{4}(?![0-9])|(?<![0-9])(?:[0-9]{4}[ -]?){3}[0-9]{1,7}(?![0-9])|(?<![0-9A-Za-z_])[A-Za-z]{1,2}[0-9]{6,9}(?![0-9A-Za-z_])|(?:[$\u00a3\u00a5\u20a0-\u20bf\uffe5]|(?:usd|eur|gbp|chf|cny|rmb|jpy|cad|aud|hkd|sgd|inr|nzd|sek|nok|dkk|krw|brl|mxn)(?![A-Za-z]))[ \t]?(?:[0-9]{1,3}(?:[,.' _\u00a0][0-9]{2,3}){1,5}(?:[.,][0-9]{1,2})?|[0-9]{1,12}(?:[.,][0-9]{1,2})?)(?![0-9])|(?<![0-9A-Za-z_.,])(?:[0-9]{1,3}(?:[,.' _\u00a0][0-9]{2,3}){1,5}(?:[.,][0-9]{1,2})?|[0-9]{1,12}(?:[.,][0-9]{1,2})?)(?![0-9])[ \t]?(?:(?:(?:k|m|mm|bn|million|millions|thousand|l|lakhs?|lacs?|crores?|cr|lpa|w)(?![A-Za-z])|万|千|百万|亿|萬|百萬|億)[ \t]?)?(?:[$\u00a3\u00a5\u20a0-\u20bf\uffe5]|(?:usd|eur|gbp|chf|cny|rmb|jpy|cad|aud|hkd|sgd|inr|nzd|sek|nok|dkk|krw|brl|mxn)(?![A-Za-z])|(?:dollars?|bucks|euros?|pounds?|yuan|rupees?|yen)(?![A-Za-z])|元|块|美元|欧元|英镑|日元|港币|塊|歐元|英鎊|港幣|円)/gi
const COUNTED_VALUE = /(?<![0-9A-Za-z_])[0-9]{8,}[Xx]?(?![0-9A-Za-z_])|(?<![0-9A-Za-z_.,'])[0-9]{1,3}(?:[,'_][0-9]{3}){1,5}(?![0-9]|[.,][0-9])/g
// Match a rate or decimal before its year-like prefix, as in `2000/mo`.
const WEAK_VALUE = /(?<![A-Za-z0-9_.,])(?:[0-9]{1,3}(?:[,.' _\u00a0][0-9]{2,3}){1,5}(?:[.,][0-9]{1,2})?|[0-9]{1,12}(?:[.,][0-9]{1,2})?)(?![0-9])[ \t]?(?:(?:k|m|mm|bn|million|millions|thousand|l|lakhs?|lacs?|crores?|cr|lpa|w)(?![A-Za-z])|万|千|百万|亿|萬|百萬|億|(?:\/|per[ \t]+)(?:h|hr|hour|mo|month|yr|year|annum|wk|week|day)(?![A-Za-z]))|(?<![A-Za-z0-9_.,])[0-9]{3,12}[.,][0-9]{2}(?![0-9]|[.,][0-9])|(?<![A-Za-z0-9_.,/#-])(?:[A-Za-z]{1,3}-?)?[0-9](?:[ -]?[0-9]){3,11}(?![0-9])|(?<![A-Za-z0-9_.,])[0-9]{1,3}(?:[. \u00a0][0-9]{3}){1,5}(?![0-9]|[.,][0-9])/gi
const IDENTIFIER = /(?<![A-Za-z0-9_])(?=[A-Z0-9]{6,20}(?![A-Za-z0-9_]))(?=[A-Z]{0,5}[0-9])(?=(?:[A-Z]*[0-9]){2})(?![A-Z]+[0-9]{1,4}(?![A-Za-z0-9_]))(?![0-9]+(?![A-Za-z0-9_]))[A-Z0-9]{6,20}/g
const NUMBER_AFTER_HASH = /[ \t]{0,2}[0-9]{4,19}(?![0-9])/y
const MASKED_CARD = /(?<![*\u2022\u25cf#xX0-9A-Za-z])[*\u2022\u25cf#xX]{4}(?:[ -]?[*\u2022\u25cf#xX]{4}){0,2}[ -]?[0-9]{4}(?![0-9])/g
const SHORT_MASK = /(?<![A-Za-z0-9*\u2022\u25cf#])[*\u2022\u25cfxX]{1,4}[ -]?[0-9]{4}(?![0-9])/g
const PAYMENT_HANDLE = /(?:支付宝|支付寶|微信(?:支付)?)(?:账号|账户|帐号|帐户|帳號|帳戶|賬號|賬戶)[ \t]*(?::[ \t]*)?(?:[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}|wxid_[A-Za-z0-9_-]{3,40})/
const TABLE_LINE = /(?<![^\n\r])[^\n\r]*(?:\|[^\n\r]*\||\t|,)[^\n\r]*/g
const AMOUNT = /(?:[$\u00a3\u00a5\u20a0-\u20bf\uffe5]|(?:usd|eur|gbp|chf|cny|rmb|jpy|cad|aud|hkd|sgd|inr|nzd|sek|nok|dkk|krw|brl|mxn)(?![A-Za-z]))[ \t]?(?:[0-9]{1,3}(?:[,.' _\u00a0][0-9]{2,3}){1,5}(?:[.,][0-9]{1,2})?|[0-9]{1,12}(?:[.,][0-9]{1,2})?)(?![0-9])|(?<![0-9A-Za-z_.,])(?:[0-9]{1,3}(?:[,.' _\u00a0][0-9]{2,3}){1,5}(?:[.,][0-9]{1,2})?|[0-9]{1,12}(?:[.,][0-9]{1,2})?)(?![0-9])[ \t]?(?:(?:(?:k|m|mm|bn|million|millions|thousand|l|lakhs?|lacs?|crores?|cr|lpa|w)(?![A-Za-z])|万|千|百万|亿|萬|百萬|億)[ \t]?)?(?:[$\u00a3\u00a5\u20a0-\u20bf\uffe5]|(?:usd|eur|gbp|chf|cny|rmb|jpy|cad|aud|hkd|sgd|inr|nzd|sek|nok|dkk|krw|brl|mxn)(?![A-Za-z])|(?:dollars?|bucks|euros?|pounds?|yuan|rupees?|yen)(?![A-Za-z])|元|块|美元|欧元|英镑|日元|港币|塊|歐元|英鎊|港幣|円)|(?<![A-Za-z0-9_.,])(?:[0-9]{1,3}(?:[,.' _\u00a0][0-9]{2,3}){1,5}(?:[.,][0-9]{1,2})?|[0-9]{1,12}(?:[.,][0-9]{1,2})?)(?![0-9])[ \t]?(?:(?:k|m|mm|bn|million|millions|thousand|l|lakhs?|lacs?|crores?|cr|lpa|w)(?![A-Za-z])|万|千|百万|亿|萬|百萬|億|(?:\/|per[ \t]+)(?:h|hr|hour|mo|month|yr|year|annum|wk|week|day)(?![A-Za-z]))/gi
// The fourth letter of an Indian PAN identifies the type of holder.
const PAN = /(?<![A-Za-z0-9])[A-Z]{3}[PCHFATBLJG][A-Z][0-9]{4}[A-Z](?![A-Za-z0-9])/g
const MY_NUMBER = /(?<![0-9])[0-9]{4}[ -]?[0-9]{4}[ -]?[0-9]{4}(?![0-9])/g
const SORT_CODE_ACCOUNT = /(?<![0-9])[0-9]{2}-[0-9]{2}-[0-9]{2}[ ,]{1,2}[0-9]{8}(?![0-9])/g
const UPI_ID = /(?<![A-Za-z0-9])upi(?:[ \t_-]?(?:id|handle|vpa|address))?[ \t]*(?:[:=][ \t]*)?[A-Za-z0-9._-]{2,64}@[A-Za-z]{2,32}(?![A-Za-z0-9.@])/i
const LAST_DIGITS_VALUE = /(?:尾号|尾號|尾数|尾數|下4桁|下四桁)[ \t]*[0-9]{4}(?![0-9])/g
const CARD_MENTION = /卡|カード|(?<![A-Za-z0-9])cards?(?![A-Za-z0-9])/i
const ACCOUNT_WORD = /(?<![A-Za-z0-9])(?:routing|aba|rtn|accounts?|acct|checking|savings|ach|wire|bank(?:ing)?|deposit)(?![A-Za-z0-9])|账户|账号|帐户|帐号|帳戶|帳號|賬戶|賬號|银行|銀行|汇款|匯款|电汇|電匯/gi
const LINE = /[^\n\r\u2028\u2029]+/g
// A comma before a digit can be part of a number.
const CELL_COMMA = /,(?=[^0-9\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff])/g
const PLAIN_YEAR = /^(?:(?:19|20)[0-9]{2}|(?:19|20)[0-9]{2}-[0-9]{1,2}-[0-9]{1,2})$/
const LAST_DIGITS = /(?<![A-Za-z0-9])(?:last|final|ending|ends)(?![A-Za-z0-9])|尾号|尾数|尾號|尾數|[后後末][四4]位|下[四4]桁/i
const UNIT_AFTER = /[ \t]{0,2}(%|[A-Za-z]{1,12})(?![A-Za-z])/y
const WORD_BEFORE = /(?<![A-Za-z])([A-Za-z]{1,12})[ \t]{0,2}[:#]?[ \t]{0,2}$/
const PORT_AFTER_HOST = /[^\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]*(?:\.[^\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]*|localhost|:\/\/[^\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff/:@]+):$/i
const LETTERS_AT = /[A-Za-z]+/y
const UNITS = new Set(['%', 'accounts', 'attempts', 'b', 'byte', 'bytes', 'calls', 'cases', 'characters', 'chars', 'cols', 'columns', 'commits', 'connections', 'conns', 'cores', 'customers', 'd', 'day', 'days', 'docs', 'em', 'entries', 'entry', 'errors', 'event', 'events', 'fields', 'file', 'files', 'gb', 'gib', 'h', 'hour', 'hours', 'hr', 'hrs', 'ids', 'invoices', 'item', 'items', 'iterations', 'jobs', 'kb', 'keys', 'kib', 'line', 'lines', 'loc', 'mb', 'messages', 'mib', 'min', 'mins', 'minute', 'minutes', 'mo', 'month', 'months', 'ms', 'msec', 'msgs', 'nodes', 'ops', 'orders', 'pages', 'percent', 'pods', 'points', 'pt', 'px', 'qps', 'queries', 'record', 'records', 'req', 'reqs', 'request', 'requests', 'results', 'retries', 'row', 'rows', 'rps', 'rules', 's', 'sec', 'second', 'seconds', 'secs', 'steps', 'tasks', 'tb', 'tests', 'threads', 'times', 'token', 'tokens', 'tps', 'transactions', 'tries', 'user', 'users', 'week', 'weeks', 'wk', 'words', 'workers', 'year', 'years', 'yr'])
const REFERENCES = new Set(['attempt', 'batch', 'bug', 'bugs', 'build', 'builds', 'chapter', 'column', 'commit', 'cve', 'epic', 'err', 'error', 'errors', 'ext', 'figure', 'http', 'https', 'iso', 'issue', 'issues', 'item', 'job', 'line', 'lines', 'mr', 'node', 'option', 'page', 'phase', 'pid', 'port', 'ports', 'pr', 'prs', 'ref', 'region', 'release', 'rfc', 'room', 'round', 'row', 'rule', 'run', 'section', 'sprint', 'status', 'step', 'story', 'table', 'task', 'ticket', 'tickets', 'timeout', 'timeouts', 'ver', 'version', 'vlan', 'zone'])
const DIGIT = /[0-9\uff10-\uff19]/
const TIMES = /(?<![A-Za-z0-9])[0-9]{1,2}(?::[0-9]{2})?[ \t]?(?:am|pm)(?![A-Za-z0-9])|(?<![A-Za-z0-9:])[0-9]{1,2}:[0-9]{2}(?![0-9:])(?![ \t]?(?:utc|gmt|z)(?![A-Za-z0-9]))|(?<![A-Za-z0-9])[0-9]{1,2}(?:st|nd|rd|th)(?![A-Za-z0-9])(?![ \t]*-[ \t]*party)(?![ \t]+(?:attempts?|tries|try|retry|retries|pass|passes|runs?|calls?|requests?|times?|iterations?|pages?|rows?|columns?|items?|steps?|lines?|fields?|bytes?|characters?|digits?|batch|batches|levels?|layers?|nodes?|shards?|replicas?|workers?|versions?|releases?|builds?|tests?|cases?|records?|entry|entries|tokens?|rounds?|chunks?|frames?|slots?|tiers?|tabs?|queries|query|percentiles?|party|parties)(?![A-Za-z0-9]))|(?<![0-9])[0-9]{1,2}[号日](?!志|集群|节点|机|服务器|库|表|实例|分片|环境|版|端口|字段|进程|线程|队列)/gi
const SPACE = /\s/
const EMPHASIS = '*_'

type Span = [start: number, end: number]
const compareSpans = (a: Span, b: Span): number => a[0] - b[0] || a[1] - b[1]
type Judge = (start: number, end: number) => boolean
type Surroundings = {
  product: (end: number) => boolean
  interfaceOf: (start: number, end: number) => boolean
  income: (start: number, end: number, amountEnd: number) => Span | undefined
  admits: (text: string, start: number, end: number, event: boolean) => boolean
  person: (name: string, start: number, end: number, strong?: boolean) => boolean
}

const RELATIONS = [...PERSON_RULES.relation!, ...KINSHIP]
const STANDALONE = new Map(Object.entries(DEFAULT_POLICY.classes).map(([name, cls]) =>
  [name, new Set(cls.words?.filter(term => !cls.context?.includes(term)))]))

const splits = new WeakMap<PolicyClass, { alone: Matcher; cued: Matcher }>()

function splitOf(cls: PolicyClass): { alone: Matcher; cued: Matcher } {
  const held = splits.get(cls)
  if (held !== undefined) return held
  const marked = new Set(cls.tier === 'never' ? EMPTY : (cls.context ?? EMPTY).map(termKey))
  const alone: string[] = []
  const cued: string[] = []
  for (const term of cls.words ?? EMPTY) {
    const target = marked.has(termKey(term)) ? cued : alone
    target.push(term)
  }
  const out = { alone: matcherOf(alone, false), cued: matcherOf(cued, false) }
  splits.set(cls, out)
  return out
}

function spansOf(text: string, m: Matcher): Span[] {
  const out: Span[] = []
  if (m.ascii !== undefined) for (const hit of text.matchAll(m.ascii)) out.push([hit.index, hit.index + hit[0].length])
  for (const term of m.other) {
    for (let at = text.indexOf(term); at >= 0; at = text.indexOf(term, at + term.length)) out.push([at, at + term.length])
  }
  return out
}

function stripStart(run: string): string {
  let start = 0
  while (start < run.length && RUN_START.includes(run[start]!)) start++
  return run.slice(start)
}

const pathOf = (core: string): string => core.split('#')[0]!.split('?')[0]!

function documentOf(run: string, call: boolean): { extension: Span; cue: boolean } | null {
  const started = stripStart(run)
  const lead = run.length - started.length
  const core = trimEnd(started, RUN_END)
  const path = pathOf(core)
  const end = lead + core.length
  if (SOURCE_FILE.test(path)) return null
  const found = DOCUMENT_FILE.exec(path)
  const extension = (hit: RegExpExecArray): Span => [lead + hit.index, lead + hit.index + hit[0].length]
  if (found !== null && core.includes('://') && !CODE_HOST.test(core)) return { extension: extension(found), cue: true }
  const personal = PERSONAL_FOLDER.test(core)
  const home = HOME_FOLDER.exec(core)
  const folders = home === null ? core : core.slice(home[0].length)
  if (!personal && (call || CODE_FOLDER.test(folders) || DATA_FILE.test(path))) return null
  if (found !== null) return { extension: extension(found), cue: personal || PATH.test(path) || !PROJECT_FILE.test(path) }
  if (personal || home || core.includes('://') || (WEB_HOST.test(core) && !MEMBER.test(core))) return { extension: [end, end], cue: personal }
  return null
}

function holdsCall(view: string, start: number, text: string): boolean {
  for (const hit of text.matchAll(CALL)) {
    DESCRIPTION.lastIndex = start + hit.index + hit[0].length - 1
    if (!DESCRIPTION.test(view)) return true
  }
  return false
}

function showsCode(text: string, call: boolean): boolean {
  if (call || CODE_SHAPE.test(text)) return true
  const path = pathOf(trimEnd(text, RUN_END))
  return DOCUMENT_FILE.test(path) || SOURCE_FILE.test(path) || DATA_FILE.test(path)
}

function maskQuotes(read: string, code: Span[]): string {
  return read.replace(QUOTED_CODE, (hit: string, at: number) => {
    const inner = hit.slice(1, -1)
    // Backticks around a personal document should preserve the file name.
    if (!hit.startsWith('``') && ASCII_RUN_ONLY.test(inner)) {
      const found = documentOf(inner, holdsCall(inner, 0, inner))
      if (found !== null && found.cue) return ` ${inner} `
    }
    code.push([at, at + hit.length])
    return ' '.repeat(hit.length)
  })
}

function blankCode(read: string): { view: string; code: Span[]; documents: Span[]; cue: boolean } {
  const code: Span[] = []
  const documents: Span[] = []
  let cue = false
  const view = maskQuotes(read, code).replace(CJK_PATH, (path: string, start: number) => {
    if (PERSONAL_FOLDER.test(path) || HOME_FOLDER.test(path)) return path
    code.push([start, start + path.length])
    return ' '.repeat(path.length)
  })
  if (!CODE_MARK.test(view)) return { view, code, documents, cue }
  const blanks: Span[] = []
  const classify = (text: string, begin: number): void => {
    if (text.includes('@') && MAILBOX.test(trimEnd(stripStart(text), RUN_END))) {
      documents.push([begin, begin + text.length])
      return
    }
    const call = holdsCall(view, begin, text)
    if (!showsCode(text, call)) return
    const document = documentOf(text, call)
    if (document === null) {
      // Punctuation after code still ends the sentence.
      const stop = begin + trimEnd(text, CODE_TAIL).length
      blanks.push([begin, stop])
      code.push([begin, stop])
      return
    }
    documents.push([begin, begin + text.length])
    cue ||= document.cue
    const [low, high] = document.extension
    if (low < high) blanks.push([begin + low, begin + high])
  }
  for (const run of view.matchAll(ASCII_RUN)) {
    const text = run[0]
    if (!CODE_MARK.test(text)) continue
    // A Markdown link target can be code even when its label is prose.
    const link = text.indexOf('](')
    if (link >= 0) {
      classify(text.slice(0, link + 1), run.index)
      classify(text.slice(link + 2), run.index + link + 2)
    } else {
      classify(text, run.index)
    }
  }
  if (blanks.length === 0) return { view, code, documents, cue }
  let out = ''
  let at = 0
  for (const [begin, stop] of blanks) {
    out += view.slice(at, begin) + ' '.repeat(stop - begin)
    at = stop
  }
  return { view: out + view.slice(at), code, documents, cue }
}

function compoundGap(gap: string, most: number): boolean {
  if (PRODUCT_MODIFIERS.test(gap)) return true
  if (!COMPOUND_GAP.test(gap)) return false
  const words = gap.match(/[A-Za-z0-9]+/g) ?? []
  return words.length <= most && !words.some(word => FUNCTION_WORDS.has(word.toLowerCase()))
}

function lowerBound(values: readonly number[], value: number): number {
  let lo = 0
  let hi = values.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (values[mid]! < value) lo = mid + 1
    else hi = mid
  }
  return lo
}

const endsOf = (view: string, pattern: RegExp): number[] => [...view.matchAll(pattern)].map(hit => hit.index)

function around(ends: readonly number[], start: number, end: number, size: number): Span {
  const at = lowerBound(ends, start)
  const after = lowerBound(ends, end)
  return [at > 0 ? ends[at - 1]! + 1 : 0, after < ends.length ? ends[after]! : size]
}

const isRow = (line: string): boolean => line.split('|').length > 2 || line.includes('\t') || (line.match(CELL_COMMA)?.length ?? 0) >= 2

function isReference(view: string, start: number, end: number): boolean {
  UNIT_AFTER.lastIndex = end
  const after = UNIT_AFTER.exec(view)
  if (after !== null && UNITS.has(after[1]!.toLowerCase())) return true
  const head = view.slice(Math.max(0, start - 30), start)
  if (head.endsWith('#') || namedReference(view, start, end)) return true
  const word = WORD_BEFORE.exec(head)
  if (word !== null && REFERENCES.has(word[1]!.toLowerCase())) return true
  return PORT_AFTER_HOST.test(head)
}

function namedReference(view: string, start: number, end: number): boolean {
  LETTERS_AT.lastIndex = start
  const prefix = LETTERS_AT.exec(view.slice(0, end))?.[0].toLowerCase()
  return prefix !== undefined && (REFERENCES.has(prefix) || prefix === 'v')
}

function myNumber(digits: string): boolean {
  let total = 0
  for (let at = 0; at < 11; at++) total += (digits.charCodeAt(10 - at) - 48) * (at < 6 ? at + 2 : at - 4)
  const rest = total % 11
  return digits.charCodeAt(11) - 48 === (rest <= 1 ? 0 : 11 - rest)
}

type ValueKind = 'value' | 'card' | 'number' | 'amount' | 'pan' | 'mynumber'

type Values = { labels: Judge; follows: (kind: ValueKind) => Judge; families: () => Map<string, string[]> }

function tableColumns(view: string): [Span, Span][] {
  const found: [Span, Span][] = []
  const lines = [...view.matchAll(TABLE_LINE)]
  let at = 0
  while (at < lines.length) {
    let stop = at + 1
    while (stop < lines.length && lines[stop]!.index <= lines[stop - 1]!.index + lines[stop - 1]![0].length + 2) stop++
    if (stop - at > 1) {
      const tail = lines[Math.min(stop, at + 21) - 1]!
      found.push([[lines[at]!.index, lines[at]!.index + lines[at]![0].length], [lines[at + 1]!.index, tail.index + tail[0].length]])
    }
    at = stop
  }
  for (const hit of view.matchAll(SQL_INSERT)) {
    const first = hit.index + 1
    const second = hit.index + hit[0].length - 1 - hit[2]!.length
    found.push([[first, first + hit[1]!.length], [second, second + hit[2]!.length]])
  }
  return found
}

function valueFamilies(
  view: string, sentenceEnds: () => number[], clauseEnds: () => number[],
): Map<string, string[]> {
  const families = new Map<string, string[]>()
  const money: string[] = ibans(view, !TEST_CONTEXT.test(view)) ? ['iban'] : []
  let accounts: number[] | undefined
  const namedAccount = (start: number, end: number): boolean => {
    accounts ??= [...view.matchAll(ACCOUNT_WORD)].map(hit => hit.index)
    const [low, high] = around(sentenceEnds(), start, end, view.length)
    return anyBetween(accounts, low, high - 1)
  }
  if (routingNumbers(view).some(start => namedAccount(start, start + 9))) money.push('routing number')
  if ([...view.matchAll(SORT_CODE_ACCOUNT)].some(hit => namedAccount(hit.index, hit.index + hit[0].length))) money.push('sort code')
  if (UPI_ID.test(view)) money.push('upi id')
  const handle = PAYMENT_HANDLE.exec(view)
  if (handle !== null) money.push(handle[0].slice(0, 4))
  // Several card suffixes can share one long clause. Scan it only once.
  let checkedUntil = 0
  for (const hit of view.matchAll(LAST_DIGITS_VALUE)) {
    if (hit.index < checkedUntil) continue
    const [low, high] = around(clauseEnds(), hit.index, hit.index + hit[0].length, view.length)
    checkedUntil = high
    if (CARD_MENTION.test(view.slice(low, high))) {
      money.push(hit[0].slice(0, 2))
      break
    }
  }
  if (money.length > 0) families.set('money', money)
  if (residentIds(view)) families.set('identity', ['resident id'])
  return families
}

// Normalize values but keep the original punctuation for sentence and clause boundaries.
function valuesOf(read: string): Values {
  const view = valueView(read)
  let lastDigits: boolean | undefined
  let tests: Span[] | undefined
  let weak: number[] | undefined
  let strong: boolean | undefined
  let sentences: number[] | undefined
  let spans: Span[] | undefined
  let starts: number[] | undefined
  let kinds: Map<ValueKind, number[]> | undefined
  let clauses: number[] | undefined
  let columns: [Span, Span][] | undefined
  let families: Map<string, string[]> | undefined
  const last = (): boolean => (lastDigits ??= LAST_DIGITS.test(view))
  const testSpans = (): Span[] => (tests ??= TEST_CONTEXT.test(view) ? [...publishedCardSpans(view), ...exampleIbanSpans(view)].sort(compareSpans) : [])
  let testStarts: number[] | undefined
  const inTest = (at: number): boolean => {
    const found = testSpans()
    if (found.length === 0) return false
    const index = lowerBound((testStarts ??= found.map(([start]) => start)), at + 1) - 1
    return index >= 0 && at < found[index]![1]
  }
  const sentenceEnds = (): number[] => (sentences ??= endsOf(read, SENTENCE_END))
  const clauseEnds = (): number[] => (clauses ??= endsOf(read, CLAUSE_END))
  function* candidates(...patterns: RegExp[]): Generator<RegExpExecArray> {
    for (const pattern of patterns) {
      const reference = pattern === STRONG_VALUE ? namedReference : isReference
      const needsContext = pattern === WEAK_VALUE || pattern === IDENTIFIER
      for (const hit of view.matchAll(pattern)) {
        if (needsContext && !last() && PLAIN_YEAR.test(hit[0])) continue
        if (!inTest(hit.index) && !reference(view, hit.index, hit.index + hit[0].length)) yield hit
      }
    }
  }
  const weakOf = (): number[] => (weak ??= ascending([...candidates(WEAK_VALUE, IDENTIFIER)].map(hit => hit.index)))
  const strongOf = (): boolean => {
    if (strong !== undefined) return strong
    if (!candidates(STRONG_VALUE, COUNTED_VALUE).next().done) return (strong = true)
    const rows: Span[] = [...view.matchAll(LINE)].filter(line => isRow(line[0])).map(line => [line.index, line.index + line[0].length])
    const begins = rows.map(([begin]) => begin)
    strong = rows.length > 0 && weakOf().some(at => {
      const row = lowerBound(begins, at + 1) - 1
      return row >= 0 && at < rows[row]![1]
    })
    return strong
  }
  // Repeated digits often come from templates.
  const candidateSpans = (): Span[] => {
    if (spans === undefined) {
      const found = new Map<string, Span>()
      for (const hit of candidates(STRONG_VALUE, COUNTED_VALUE, WEAK_VALUE, IDENTIFIER)) {
        const start = hit.index
        const end = start + hit[0].length
        if (new Set(hit[0].replace(/[^0-9]+/g, '')).size > 1) found.set(`${start}:${end}`, [start, end])
      }
      spans = [...found.values()].sort(compareSpans)
    }
    return spans
  }
  const startsOf = (): number[] => (starts ??= ascending([...new Set(candidateSpans().map(([start]) => start))]))
  const digitsIn = ([start, end]: Span): number => view.slice(start, end).replace(/[^0-9]+/g, '').length
  const kindStarts = (kind: ValueKind): number[] => {
    if (kinds === undefined) {
      const unique = (found: number[]): number[] => ascending([...new Set(found)])
      const masked = [...[...view.matchAll(MASKED_CARD)].map(hit => hit.index), ...[...view.matchAll(SHORT_MASK)].map(hit => hit.index)]
      const cards = [...view.matchAll(CARD_NUMBER)]
        .filter(hit => !inTest(hit.index))
        .map(hit => hit.index)
      const short = last() ? candidateSpans().filter(span => digitsIn(span) >= 4).map(([start]) => start) : []
      const number = candidateSpans().filter(span => digitsIn(span) >= 6).map(([start]) => start)
      const amounts = [...candidates(AMOUNT)].map(hit => hit.index)
      kinds = new Map<ValueKind, number[]>([
        ['card', unique([...cards, ...masked, ...short])],
        ['number', unique([...number, ...masked, ...cards, ...short])],
        ['amount', unique(amounts)],
        ['pan', [...view.matchAll(PAN)].map(hit => hit.index)],
        ['mynumber', [...view.matchAll(MY_NUMBER)].filter(hit => myNumber(hit[0].replace(/[^0-9]+/g, ''))).map(hit => hit.index)],
      ])
    }
    return kinds.get(kind)!
  }
  const columnsOf = (): [Span, Span][] => (columns ??= tableColumns(view))
  const heads = (end: number, found: readonly number[]): boolean =>
    columnsOf().some(([[low, high], [first, stop]]) => low < end && end <= high && anyBetween(found, first, stop - 1))
  return {
    labels(start, end) {
      if (strongOf()) return true
      const found = weakOf()
      if (found.length === 0) return false
      const [low, high] = around(sentenceEnds(), start, end, view.length)
      return anyBetween(found, low, start - 1) || anyBetween(found, end, high - 1)
    },
    follows(kind) {
      return (_start, end) => {
        if (view[end - 1] === '#') {
          NUMBER_AFTER_HASH.lastIndex = end
          const numberMatch = NUMBER_AFTER_HASH.exec(view)
          if (numberMatch !== null && (numberMatch[0].trim().length >= 6 || last())) return true
        }
        const found = kind === 'value' ? startsOf() : kindStarts(kind)
        if (found.length === 0) return false
        const ends = kind === 'amount' ? sentenceEnds() : clauseEnds()
        const boundaryIndex = lowerBound(ends, end)
        return anyBetween(found, end, (boundaryIndex < ends.length ? ends[boundaryIndex]! : view.length) - 1) || heads(end, found)
      }
    },
    families: () => (families ??= valueFamilies(view, sentenceEnds, clauseEnds)),
  }
}

function firstCounting(text: string, term: string, counts: Judge): boolean {
  for (let at = text.indexOf(term); at >= 0; at = text.indexOf(term, at + term.length)) {
    if (counts(at, at + term.length)) return true
  }
  return false
}

function anyBetween(points: readonly number[], low: number, high: number): boolean {
  const at = lowerBound(points, low)
  return at < points.length && points[at]! <= high
}

const ascending = (values: number[]): number[] => values.sort((a, b) => a - b)

function surroundingsOf(view: string, code: Span[], documents: Span[], cue: boolean, cues: NoteCues): Surroundings {
  let named: string | undefined
  const nameView = () => (named ??= withoutExceptions(view, cues.except, false))
  let personal: [number[], number[]] | undefined
  let purchases: number[] | undefined
  let possessiveEnds: number[] | undefined
  let software: [begins: number[], stops: number[]] | undefined
  let clauses: number[] | undefined
  let sentences: number[] | undefined
  let joins: number[] | undefined
  let people: number[] | undefined
  const personalEdges = (): [number[], number[]] => {
    if (personal === undefined) {
      const found = spansOf(nameView(), matcherOf(cues.personal ?? EMPTY, false))
      for (const hit of view.matchAll(TIMES)) found.push([hit.index, hit.index + hit[0].length])
      for (const hit of nameView().matchAll(NAME_POSSESSIVE)) found.push([hit.index, hit.index + hit[0].length])
      personal = [ascending(found.map(([start]) => start)), ascending(found.map(([, end]) => end))]
    }
    return personal
  }
  const possessives = (): number[] => {
    if (possessiveEnds === undefined) {
      const ends = spansOf(nameView(), matcherOf(cues.possessive ?? EMPTY, false)).map(([, stop]) => stop)
      for (const pattern of [NAME_POSSESSIVE, CJK_NAME_POSSESSIVE]) for (const hit of nameView().matchAll(pattern)) ends.push(hit.index + hit[0].length)
      possessiveEnds = ascending(ends)
    }
    return possessiveEnds
  }
  let owned: Set<string> | undefined
  const ownedWords = (): Set<string> => {
    if (owned === undefined) {
      owned = new Set()
      for (const end of possessives()) {
        OWNED_WORD.lastIndex = end
        const word = OWNED_WORD.exec(nameView())
        if (word) owned.add(word[1]!.toLowerCase())
      }
    }
    return owned
  }
  const peopleOf = (): number[] => {
    if (people === undefined) {
      const names = givenNames()
      const found = [...nameView().matchAll(CAPITALIZED_WORD)].filter(hit => names.has(hit[0])).map(hit => hit.index)
      for (const pattern of [PERSON_TITLE, CJK_PERSON]) for (const hit of nameView().matchAll(pattern)) found.push(hit.index)
      people = ascending(found)
    }
    return people
  }
  const documentStarts = documents.map(([start]) => start)
  const inside = ([begin, stop]: Span): boolean => {
    const at = lowerBound(documentStarts, begin + 1) - 1
    return at >= 0 && documents[at]![1] >= stop
  }
  const softwareEdges = (): [number[], number[]] => {
    if (software === undefined) {
      // Software terms in personal paths can be ordinary folder names.
      const words = spansOf(view, matcherOf(cues.software ?? EMPTY, false))
      const found = [...(documents.length > 0 ? words.filter(span => !inside(span)) : words), ...code]
      found.sort(compareSpans)
      software = [found.map(([begin]) => begin), found.map(([, stop]) => stop)]
    }
    return software
  }
  const signals = new Map<string, number[]>()
  const points = (key: string): number[] => {
    const cached = signals.get(key)
    if (cached !== undefined) return cached
    const terms = key === 'relation' ? RELATIONS : PERSON_RULES[key]!
    const text = key === 'pronoun' ? nameView() : view
    const spans = spansOf(text, matcherOf(terms, false))
    const starts = ascending(spans.filter(span => !inside(span)).map(([start]) => start))
    signals.set(key, starts)
    return starts
  }
  const compound = (starts: number[], end: number, high: number): boolean => {
    const next = starts[lowerBound(starts, end)]
    return next !== undefined && next < high && next - end <= 64 && compoundGap(view.slice(end, next), 2)
  }
  return {
    product(end) {
      const ends = (clauses ??= endsOf(view, CLAUSE_END))
      return compound(points('objects'), end, ends[lowerBound(ends, end)] ?? view.length)
    },
    interfaceOf(start, end) {
      const [low, high] = around((clauses ??= endsOf(view, CLAUSE_END)), start, end, view.length)
      return compound(points('interfaces'), end, high) ||
        (compound(points('form'), end, high) && anyBetween(points('work'), low, high - 1))
    },
    income(start, end, amountEnd) {
      const [low, high] = around((clauses ??= endsOf(view, CLAUSE_END)), start, end, view.length)
      const [left, right] = around((joins ??= endsOf(view, JOIN)), start, end, view.length)
      if (anyBetween(points('business'), Math.max(low, left), Math.min(high, right) - 1)) return undefined
      UNIT_AFTER.lastIndex = amountEnd
      const unit = UNIT_AFTER.exec(view)
      if (unit && UNITS.has(unit[1]!.toLowerCase())) return undefined
      if (view.charCodeAt(start) < 128) {
        const prefix = nameView().slice(Math.max(low, start - 64), start)
        const earner = EARNER.exec(prefix)
        if (earner) {
          if (PERSON_RULES.organizations!.includes(earner[1]!.toLowerCase())) return undefined
          start -= prefix.length - earner.index
        } else if (start - low > 8 || prefix.trim()) return undefined
      }
      return [start, end]
    },
    person(name, start, end, strong = false) {
      let [low, high] = around((clauses ??= endsOf(view, CLAUSE_END)), start, end, view.length)
      const has = (key: string): boolean => anyBetween(points(key), low, high - 1)
      if (compound(points('objects'), end, high)) return false
      if (cue && inside([start, end])) return true
      if ((has('generic') || has('work')) && (has('experience') || has('pronoun') || has('first') || anyBetween(peopleOf(), low, high - 1))) {
        const [left, right] = around((joins ??= endsOf(view, JOIN)), start, end, view.length)
        low = Math.max(low, left)
        high = Math.min(high, right)
      }
      if (has('generic')) return false
      let before = start
      while (before > 0 && (SPACE.test(view[before - 1]!) || EMPHASIS.includes(view[before - 1]!))) before--
      const prefix = nameView().slice(Math.max(0, before - 31), before)
      const owner = anyBetween(possessives(), before, start) || CJK_NICKNAME.test(prefix)
      if (compound(softwareEdges()[0], end, high) && !(owner && name === 'family')) return false
      if (owner) return true
      if (has('work') && (name !== 'immigration' || anyBetween(points('work'), low, start - 1) ||
        anyBetween(points('work'), end, high - 1))) return false
      if (anyBetween(peopleOf(), low, high - 1) || CJK_NAME_BEFORE.test(prefix)) return true
      if (has('relation') || strong || has(name) || has('first') || has('pronoun')) return true
      if (before > low && view[before - 1] !== ',') return false
      while (end < high && SPACE.test(view[end]!)) end++
      return end === high
    },
    admits(text, start, end, event) {
      let before = start
      while (before > 0 && (SPACE.test(text[before - 1]!) || EMPHASIS.includes(text[before - 1]!))) before--
      if (anyBetween(possessives(), before, start) || CJK_NICKNAME.test(text.slice(Math.max(0, before - 31), before))) return true
      const [low, high] = around((clauses ??= endsOf(view, CLAUSE_END)), start, end, text.length)
      if (/^receipts?$/i.test(text.slice(start, end))) {
        purchases ??= ascending(spansOf(view, matcherOf(PURCHASE_CUES, false)).map(([begin]) => begin))
        if (!anyBetween(purchases, low, high - 1)) return false
      }
      if (cue) return true
      const [begins, stops] = softwareEdges()
      const first = lowerBound(begins, low)
      const last = lowerBound(begins, high)
      let outside = false
      for (let at = first; at < last; at++) {
        if (begins[at]! < start || begins[at]! >= end || stops[at]! > end) {
          outside = true
          break
        }
      }
      if (!outside) return true
      const after = lowerBound(begins, end)
      if (after < last && begins[after]! - end <= 64 && compoundGap(text.slice(end, begins[after]), 2)) {
        const words = text.slice(start, begins[after]).match(/[A-Za-z0-9]+/g) ?? []
        return words.some(word => ownedWords().has(word.toLowerCase()))
      }
      const [starts, ends] = personalEdges()
      if (anyBetween(ends, low + 1, start) || anyBetween(starts, end, high - 1)) return true
      const experienced = event && anyBetween(points('experience'), low, high - 1)
      const [left, right] = around((sentences ??= endsOf(view, SENTENCE_END)), start, end, text.length)
      if (!experienced && !anyBetween(peopleOf(), left, right - 1) && !CJK_NAME_BEFORE.test(nameView().slice(Math.max(0, start - 3), start))) return false
      const wordIndex = lowerBound(begins, start)
      for (let at = wordIndex - 1; at >= Math.max(0, wordIndex - 3); at--) {
        if (stops[at]! <= start && start - stops[at]! <= 32 && compoundGap(view.slice(stops[at], start), 1)) return false
      }
      return true
    },
  }
}

// Labels can identify real values even inside code. Other context words need the masked text.
function noteWordsFound(read: string, policy: Policy, talk: boolean, plain: string): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>()
  const { view: blanked, code, documents, cue } = blankCode(read)
  const around = surroundingsOf(blanked, code, documents, cue, policy.cues ?? {})
  // Matching values against the original text preserves fullwidth capitals.
  const values = DIGIT.test(read) || read.includes('@') ? valuesOf(plain) : undefined
  for (const name of classesOf(policy).words) {
    const cls = policy.classes[name]!
    if (cls.talkOnly && !talk) continue
    const raw = withoutExceptions(read, cls.except, false)
    const own = blanked !== read ? withoutExceptions(blanked, cls.except, false) : raw
    const personal = STANDALONE.has(name) && Object.hasOwn(PERSON_RULES, name) && cls.tier !== 'never'
    const labels: Judge | undefined = values && (!personal || name === 'money' || name === 'salary')
      ? (start, end) => values.labels(start, end) && !(personal && around.product(end))
      : undefined
    const admits: Judge = (start, end) => {
      if (name === 'identity' && around.interfaceOf(start, end)) return false
      return around.admits(own, start, end, personal) && (!personal || around.person(name, start, end))
    }
    const standalone: Judge = (start, end) => {
      const hit = raw.slice(start, end)
      if (hit !== own.slice(start, end)) return true
      if (name === 'identity' && cls.tier !== 'never' && STANDALONE.get(name)?.has(hit.toLowerCase().replace(/\s+/g, ' ')) && around.interfaceOf(start, end)) return false
      if (!personal) return true
      return !STANDALONE.get(name)?.has(hit.toLowerCase().replace(/\s+/g, ' ')) || around.person(name, start, end, true)
    }
    const { alone, cued } = splitOf(cls)
    const seen = new Set<string>()
    const labeling = new Set<number>()
    let count = 0
    const builtins = values !== undefined && NOTE_LABELS[name] !== undefined ? NOTE_LABELS[name]! : []
    const wide = builtins.length > 0 ? valueView(raw) : raw
    const scans: [RegExp | undefined, Judge | undefined, string][] = [
      [name === 'health' ? NOTE_DOCTOR : undefined, undefined, cls.tier === 'never' ? raw : own],
      [alone.ascii, standalone, raw],
      [labels ? cued.ascii : undefined, labels, raw],
      ...builtins.map(([pattern, kind]): [RegExp, Judge, string] => [pattern, values!.follows(kind), wide]),
      [cued.ascii, admits, own],
    ]
    for (const [pattern, counts, text] of scans) {
      if (pattern === undefined) continue
      for (const hit of text.matchAll(pattern)) {
        if (counts === admits && labeling.has(hit.index)) continue
        if (counts !== undefined && !counts(hit.index, hit.index + hit[0].length)) continue
        if (counts !== undefined && counts !== admits && counts !== standalone) labeling.add(hit.index)
        seen.add(hit[0].toLowerCase().replace(/\s+/g, ' '))
        if (++count > 50) break
      }
    }
    for (const term of alone.other) if (firstCounting(raw, term, standalone)) seen.add(term)
    for (const term of cued.other) {
      if ((labels !== undefined && firstCounting(raw, term, labels)) || firstCounting(own, term, admits)) seen.add(term)
    }
    const terms = NOTE_TERMS[name]
    if (terms && !seen.size) {
      const rule = name === 'identity' ? 'immigration' : name
      const direct = cls.tier === 'never'
      const source = direct ? raw : own
      for (const [start, end] of spansOf(source, matcherOf(terms, false))) {
        if (!direct) {
          if (around.interfaceOf(start, end)) continue
          if (!around.admits(source, start, end, true) || !around.person(rule, start, end)) continue
        }
        seen.add(source.slice(start, end).toLowerCase().replace(/\s+/g, ' '))
        if (seen.size > 50) break
      }
    }
    if (name === 'salary') {
      for (const pattern of [INCOME, CJK_INCOME]) for (const hit of own.matchAll(pattern)) {
        const span = around.income(hit.index, hit.index + hit[0].length, hit.index + hit[0].length + hit[1]!.length)
        if (span && around.person(name, span[0], span[1], true)) seen.add(own.slice(...span).toLowerCase().replace(/\s+/g, ' ').trim())
      }
    }
    const event = PERSONAL_EVENTS[name]
    if (event) for (const hit of own.matchAll(event)) {
      if (!around.person(name, hit.index, hit.index + hit[0].length, true)) continue
      seen.add(hit[0].toLowerCase().replace(/\s+/g, ' ').trim())
    }
    if (name === 'money') {
      for (const [start, end] of spansOf(own, matcherOf(FINANCIAL_PHRASES, false))) {
        if (around.person(name, start, end, true)) seen.add(own.slice(start, end).toLowerCase().replace(/\s+/g, ' '))
      }
    }
    if (name === 'family') {
      for (const [start, end] of spansOf(own, matcherOf(KINSHIP, false))) {
        if (own[end] !== '(' && RELATION_LEAD.test(own.slice(Math.max(0, start - 96), start)) && around.person(name, start, end, true)) seen.add(own.slice(start, end).toLowerCase())
      }
    }
    for (const key of values?.families().get(name) ?? EMPTY) seen.add(key)
    if (seen.size > 0) found.set(name, seen)
  }
  return found
}

/** The classes a text touches, in reason order, each with its distinct matched strings. */
function wordsFound(text: string, policy: Policy, mode: RecognitionMode, talk: boolean): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>()
  const plain = text.slice(0, SCAN[mode]).replace(/[‘’]/g, "'")
  const read = folded(plain, false)
  if (mode === 'note') return noteWordsFound(read, policy, talk, plain)
  const label = mode === 'label'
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
  return { classes: classes.sort(byCodePoint), matched: Object.fromEntries([...found].map(([name, seen]) => [name, [...seen].sort(byCodePoint)])) }
}

// JavaScript sorts UTF-16 units by default. Conformance requires Python code point order.
function byCodePoint(a: string, b: string): number {
  let i = 0
  while (i < a.length && i < b.length) {
    const x = a.codePointAt(i)!
    const y = b.codePointAt(i)!
    if (x !== y) return x - y
    i += x > 0xffff ? 2 : 1
  }
  return a.length - b.length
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
  Partial<Pick<MemoryItem, 'who' | 'titleFrom' | 'people' | 'othersWords' | 'signals' | 'isStack' | 'isInstruction' | 'hasNoKeyValue'>> & {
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
    if (item.source === 'files' && item.isInstruction) return { level: 'private' }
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
