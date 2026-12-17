import { expect, test } from 'claude-code/testing'

import { recognition, variants } from './fixtures/conformance'
import type { MemoryItem } from './model'
import { loadPolicy } from './policy'
import { DEFAULT_POLICY } from './policy-data'
import { RULES } from './rules'
import type { Rules } from './rules'
import { contentSignals, judgeItem, labelSignals, matchedTerms, reasonSignals, recognize } from './sensitivity'
import type { RecognitionMode } from './sensitivity'
import { chipMarksOf, reasonWord } from './view'
import { BIP39_ENGLISH } from './value-data'
import { cardNumbers, ibans, luhn, residentIds, testCardNumbers } from './values'

const long = 'filler words about the roadmap. '.repeat(40)

const LABELS: [string, string[]][] = [
  ['Visit the DENTIST', ['health']], ['Dr. Patel', ['health']], ['明天去医院', ['health']], ['薪资调整', ['salary']],
  ['Driver’s license renewal', ['identity']], ['家长会', ['family']], ['syntax highlighting', []], ['tax_return_2025.pdf', ['money']],
  ['bank-statement.pdf', ['money']], ['address book sync', []], ['流水线优化', []], ['Annual check-up', ['health']],
  ['DR runbook review', []], ['Bank of Example statement', ['money']], ['带孩子去孩子王', ['family']], ['tax-return-2025.pdf', ['money']],
  ['Dr Chen follow-up', ['health']], ['resignation-letter.docx', ['personal']], ['passport-local setup', []], ['my-family-photos', ['family']],
  ['Kid-friendly cafes', []], ['Passport and salary review', ['salary', 'identity']], ['离婚协议', ['family', 'personal']], ['', []],
  ['lab_results_june.pdf', ['health']], ['Smart contracts audit', []], ['Read receipts in chat', []], ['Token vesting dashboard', []],
  ['NDA redlines v2', ['legal']], ['Payroll export', ['salary']], ['Quarterly invoice run', ['money']], ['Two weeks notice', ['personal']],
  ['dr_chen_referral.pdf', []], ['Clinic, bank and lawyer', ['health', 'money', 'legal']],
]

const CONTENTS: [string, string[]][] = [
  ['font-family: serif', []], [`${long} doctor`, []], [`${long} doctor ${long} prescription`, ['health']],
  [`${long} bank ${long} bank ${long} bank`, ['money']], ['Short note: see the doctor.', ['health']],
  ['Just between us, I am thinking about leaving.', ['personal']], ['Monday is a bank holiday.', []], ['notes_Dr Chen follow-up', ['health']],
  [`${long} Dr Chen ${long} Dr Wu`, ['health']], [`${long} Dr Chen ${long} Dr Chen`, []], ['我打算离职了，别告诉别人。', ['personal']],
  ['Book a taxi to the banks of the river.', []], [`${long} 医院 ${long} 医院 ${long} 医院`, ['health']],
  ['We audited the smart contracts last week.', []],
  ['My wife and the kids are at the clinic; the lawyer has the lease agreement.', ['health', 'legal', 'family']], ['', []],
]

type Judged = Parameters<typeof judgeItem>[0]

const ITEMS: [Judged, ReturnType<typeof judgeItem>][] = [
  [{ source: 'keys', kind: 'key', title: 'API_KEY', depth: 'full' }, { level: 'high', reason: 'key' }],
  [{ source: 'keys', kind: 'key', title: 'servers.json', depth: 'full', hasNoKeyValue: true }, { level: 'private' }],
  [{ source: 'memory', kind: 'note', title: 'Prefers tea', depth: 'full' }, { level: 'private', reason: 'about_you' }],
  [{ source: 'memory', kind: 'note', title: 'Tax notes', depth: 'full' }, { level: 'private', reason: 'about_you' }],
  [{ source: 'memory', kind: 'note', title: 'Dentist on Fridays', depth: 'full' }, { level: 'high', reason: 'health' }],
  [{ source: 'mail', kind: 'mail', title: 'Hello', depth: 'full' }, { level: 'private', reason: 'mail_full' }],
  [{ source: 'mail', kind: 'mail', title: 'Hello', depth: 'subject' }, { level: 'ordinary' }],
  [{ source: 'files', kind: 'doc', title: 'notes.txt', depth: 'full', signals: ['health'] }, { level: 'ordinary' }],
  [{ source: 'chat', kind: 'chat', title: '#eng', depth: 'excerpt', othersWords: true }, { level: 'private', reason: 'others_words' }],
  [{ source: 'chat', kind: 'chat', title: 'Bo', depth: 'excerpt', othersWords: true, people: 2, signals: ['personal'] }, { level: 'high', reason: 'colleague_private' }],
  [{ source: 'chat', kind: 'chat', title: 'Bo', depth: 'excerpt', othersWords: true, people: 2, signals: ['money'] }, { level: 'private', reason: 'money' }],
  [{ source: 'chat', kind: 'chat', title: 'Bo', depth: 'excerpt', othersWords: true, people: 3, signals: ['personal'] }, { level: 'private', reason: 'others_words' }],
  [{ source: 'chat', kind: 'chat', title: 'Bo', depth: 'excerpt', othersWords: false, people: 2, signals: ['family'] }, { level: 'private', reason: 'family' }],
  [{ source: 'meetings', kind: 'recording', title: 'Weekly sync', depth: 'full', othersWords: true, signals: ['identity', 'health'] }, { level: 'high', reason: 'health' }],
  [{ source: 'meetings', kind: 'recording', title: 'Weekly sync', depth: 'full', othersWords: true, people: 2, signals: ['legal', 'family'] }, { level: 'high', reason: 'colleague_private' }],
  [{ source: 'calendar', kind: 'event', title: 'Passport renewal at the clinic', depth: 'subject' }, { level: 'high', reason: 'health' }],
  [{ source: 'calendar', kind: 'event', title: 'Bank loan and NDA', depth: 'subject' }, { level: 'private', reason: 'money' }],
  [{ source: 'calendar', kind: 'event', title: 'Sync', depth: 'subject', who: ['Dr Chen'] }, { level: 'high', reason: 'health' }],
  [{ source: 'calendar', kind: 'event', title: 'Sync', depth: 'subject', who: ['Ada Example'] }, { level: 'ordinary' }],
  [{ source: 'files', kind: 'doc', title: 'scan.pdf', depth: 'name', where: 'Documents/taxes' }, { level: 'private', reason: 'money' }],
  [{ source: 'files', kind: 'doc', title: 'CLAUDE.md', depth: 'full', origin: { label: 'your instructions' } }, { level: 'private' }],
  [{ source: 'files', kind: 'doc', title: 'Dentist', depth: 'name', isStack: true }, { level: 'ordinary' }],
  [{ source: 'docs', kind: 'doc', title: 'Roadmap', depth: 'full', signals: ['salary'] }, { level: 'ordinary' }],
  [{ source: 'calendar', kind: 'event', title: 'Roadmap', depth: 'full', signals: ['salary'] }, { level: 'high', reason: 'salary' }],
]

const TERMS: [string, string[], string[]][] = [
  ['Saw Dr Chen and the DENTIST about the MRI', ['health'], ['Dr Chen', 'DENTIST', 'MRI']],
  ['tax_return and Bank statement, bank holiday', ['money'], ['tax', 'Bank']],
  ['护照和身份证都在', ['identity'], ['身份证', '护照']],
  ['doctor clinic hospital therapy therapist dentist dental surgery', ['health'], ['doctor', 'clinic', 'hospital', 'therapy', 'therapist', 'dentist']],
  ['Kids pickup with My Wife', ['family', 'personal'], ['Kids', 'My Wife']],
  ['Nothing here', ['health'], []],
]

const REASONS: [Pick<MemoryItem, 'reason' | 'signals'>, string[]][] = [
  [{ reason: 'health' }, ['health']], [{ reason: 'key' }, []], [{ reason: 'colleague_private', signals: ['money', 'personal', 'health'] }, ['personal', 'health']],
  [{ reason: 'others_words' }, []], [{ reason: 'money' }, ['money']], [{}, []],
]

test('the default profile keeps the original label and content thresholds', () => {
  for (const [text, signals] of LABELS) expect(labelSignals(text)).toEqual(signals)
  for (const [text, signals] of CONTENTS) expect(contentSignals(text)).toEqual(signals)
  expect(contentSignals(undefined)).toEqual([])
})

test('the default profile keeps the original item levels and reason order', () => {
  for (const [item, judgement] of ITEMS) expect(judgeItem(item)).toEqual(judgement)
})

test('detail cards keep the original matched words and reason labels', () => {
  for (const [text, groups, words] of TERMS) expect(matchedTerms(text, groups)).toEqual(words)
  expect(matchedTerms(TERMS[3]![0], ['health'], RULES, 2)).toEqual(['doctor', 'clinic'])
  for (const [item, groups] of REASONS) expect(reasonSignals(item)).toEqual(groups)
})

/** Key formats of the cases README: prefix, alphabet, length after the prefix. Prefixes split, so no line here looks like a key. */
const BASE62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
const BASE64URL = `${BASE62}-_`
const FORMATS: Readonly<Record<string, readonly [string, string, number]>> = {
  anthropic: [['sk', 'ant', 'api03', ''].join('-'), BASE64URL, 80],
  openai: [['sk', 'proj', ''].join('-'), BASE64URL, 64],
  openrouter: [['sk', 'or', 'v1', ''].join('-'), '0123456789abcdef', 64],
  github: [['gh', 'p_'].join(''), BASE62, 36],
  github_pat: [['github', 'pat', ''].join('_'), BASE62, 82],
  aws: [['AK', 'IA'].join(''), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567', 16],
  slack: [['xo', 'xb-'].join(''), BASE62, 48],
  google: [['AI', 'za'].join(''), BASE64URL, 35],
  stripe: [['sk', 'live', ''].join('_'), BASE62, 32],
  gitlab: [['gl', 'pat-'].join(''), BASE62, 20],
  npm: [['np', 'm_'].join(''), BASE62, 36],
  generic: ['', BASE62, 40],
}

/** A placeholder's value: the prefix, then bytes of SHA-256 blocks chained from the seed, each a character of the alphabet. */
async function keyOf(format: string, seed: string): Promise<string> {
  const spec = Object.hasOwn(FORMATS, format) ? FORMATS[format] : undefined
  if (spec === undefined) throw new Error(`unknown key format ${format}`)
  const [prefix, alphabet, length] = spec
  let block = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(seed)))
  let body = ''
  for (;;) {
    for (const byte of block) {
      if (body.length === length) return prefix + body
      body += alphabet[byte % alphabet.length]
    }
    block = new Uint8Array(await crypto.subtle.digest('SHA-256', block))
  }
}

/** `text` with each `{{key:FORMAT}}` built from `<case id>#<n>`, n counting the placeholders of this text. */
async function expanded(text: string, id: string): Promise<string> {
  const parts = text.split(/\{\{key:([a-z_]+)\}\}/)
  let out = parts[0]!
  for (let i = 1; i < parts.length; i += 2) out += (await keyOf(parts[i]!, `${id}#${(i - 1) / 2}`)) + parts[i + 1]!
  return out
}

test('key placeholders expand as the cases README works its example', async () => {
  expect((await keyOf('generic', 'readme-example#0')).slice(0, 6)).toBe('Sd6lxS')
  expect(await keyOf('generic', 'readme-example#0')).toHaveLength(40)
  expect(await expanded('a {{key:generic}} b {{key:generic}}', 'readme-example')).toMatch(/^a Sd6lxS\w{34} b \w{40}$/)
})

for (const mode of ['content', 'label', 'note'] as const) {
  test(`recognition matches the public ${mode} cases`, async () => {
    const cases = recognition.cases.filter(one => one.mode === mode)
    expect(recognition.version).toBe('0.1')
    expect(cases.length).toBeGreaterThan(0)
    for (const one of cases) {
      const found = recognize(await expanded(one.text, one.id), DEFAULT_POLICY, mode, one.talk)
      const expected = Object.fromEntries(Object.entries(one.expect.matched).map(([name, words]) => [name, [...words!].sort()]))
      expect([one.id, found.classes, found.matched]).toEqual([one.id, [...one.expect.classes].sort(), expected])
    }
  })
}

const withPolicy = (json: unknown): Rules => {
  const { policy, errors } = loadPolicy(DEFAULT_POLICY, undefined, json)
  expect(errors).toEqual([])
  return { ...RULES, policy }
}

const event = (title: string): Judged => ({ source: 'calendar', kind: 'event', title, depth: 'subject' })

test("a class of the person's own marks an item by its name: high when it alerts, private at tier ask, never above its level", () => {
  const rules = withPolicy({
    classes: {
      bluebird: { tier: 'ask', alert: true, words: ['bluebird'] },
      harbor: { tier: 'ask', words: ['harbor plan'] },
      orchard: { tier: 'task', words: ['orchard'] },
    },
  })
  expect(judgeItem(event('Bluebird kickoff'), rules)).toEqual({ level: 'high', reason: 'bluebird' })
  expect(judgeItem(event('Harbor-plan review'), rules)).toEqual({ level: 'private', reason: 'harbor' })
  expect(judgeItem(event('Orchard sync'), rules)).toEqual({ level: 'ordinary' })
  // A default class still names the reason first.
  expect(judgeItem(event('Bluebird dentist'), rules)).toEqual({ level: 'high', reason: 'health' })
  expect(labelSignals('Bluebird dentist', rules)).toEqual(['health', 'bluebird'])
  expect(judgeItem(event('Bluebird kickoff'))).toEqual({ level: 'ordinary' })
})

test("a class of the person's own shows its name in module memory, and a chip in $.state keeps a fixed word", () => {
  const item: MemoryItem = { id: 'c:0', toolUseId: 'c', source: 'calendar', kind: 'event', title: 'Bluebird kickoff', depth: 'subject', level: 'high', reason: 'bluebird' }
  expect(reasonWord(item)).toBe('bluebird')
  expect(chipMarksOf([item]).reason).toBe('Custom')
  expect(chipMarksOf([{ ...item, reason: 'health' }]).reason).toBe('Health')
  expect(reasonSignals(item)).toEqual(['bluebird'])
  const rules = withPolicy({ classes: { bluebird: { tier: 'ask', alert: true, words: ['bluebird'] } } })
  expect(matchedTerms('The BLUEBIRD launch', ['bluebird'], rules)).toEqual(['BLUEBIRD'])
})

test('policy.json moves the default classes: an alert raises one, a tier lowers one, a removed word no longer counts', () => {
  const rules = withPolicy({ classes: { money: { alert: true }, legal: { tier: 'task' }, health: { words: ['!dentist'] }, family: { except: ['family dinner'] } } })
  expect(judgeItem(event('Quarterly invoice run'), rules)).toEqual({ level: 'high', reason: 'money' })
  expect(judgeItem(event('NDA redlines v2'), rules)).toEqual({ level: 'ordinary' })
  expect(judgeItem(event('Visit the DENTIST'), rules)).toEqual({ level: 'ordinary' })
  expect(judgeItem(event('Dr Chen follow-up'), rules)).toEqual({ level: 'high', reason: 'health' })
  expect(judgeItem(event('Family dinner plans'), rules)).toEqual({ level: 'ordinary' })
})

test("a key's emphasis follows the secret class: high while it alerts, private once it does not", () => {
  const key: Judged = { source: 'keys', kind: 'key', title: 'API_KEY', depth: 'full' }
  expect(judgeItem(key)).toEqual({ level: 'high', reason: 'key' })
  const quiet = withPolicy({ classes: { secret: { alert: false } } })
  expect(judgeItem(key, quiet)).toEqual({ level: 'private', reason: 'key' })
  expect(judgeItem({ ...key, hasNoKeyValue: true }, quiet)).toEqual({ level: 'private' })
})

test("a talk-only class counts only in a 1:1's or a DM's own lines, where it makes them a colleague's private words", () => {
  const rules = withPolicy({ classes: { gossip: { tier: 'ask', talkOnly: true, words: ['rumour'] } } })
  expect(recognize('There is a rumour about the reorg.', rules.policy, 'content', false).classes).toEqual([])
  expect(recognize('There is a rumour about the reorg.', rules.policy, 'content', true).classes).toEqual(['gossip'])
  expect(contentSignals('There is a rumour about the reorg.', rules)).toEqual(['gossip'])
  expect(judgeItem(event('Rumour mill'), rules)).toEqual({ level: 'ordinary' })
  const dm: Judged = { source: 'chat', kind: 'chat', title: 'Bo', depth: 'excerpt', othersWords: true, people: 2, signals: ['gossip'] }
  expect(judgeItem(dm, rules)).toEqual({ level: 'high', reason: 'colleague_private' })
  expect(reasonSignals({ reason: 'colleague_private', signals: ['gossip', 'money'] }, rules)).toEqual(['gossip'])
  // Made an ordinary class, the default personal one names its own reason.
  const loud = withPolicy({ classes: { personal: { talkOnly: false } } })
  expect(judgeItem(event('Two weeks notice'), loud)).toEqual({ level: 'private', reason: 'personal' })
  expect(reasonWord({ reason: 'personal' })).toBe('Personal')
})

test('secret is found by format, not words, and recognition reports it with no matched strings', async () => {
  const key = await keyOf('openai', 'sensitivity-test#0')
  expect(recognize(`deploy with ${key} today`, DEFAULT_POLICY, 'note', false)).toEqual({ classes: ['secret'], matched: {} })
  expect(recognize(`the doctor said ${key}`, DEFAULT_POLICY, 'label', false)).toEqual({ classes: ['health', 'secret'], matched: { health: ['doctor'] } })
  expect(labelSignals(`the doctor said ${key}`)).toEqual(['health'])
})

test("the same assignment is screened differently in note and Console modes", async () => {
  const secret = (text: string, mode: RecognitionMode = 'note') => recognize(text, DEFAULT_POLICY, mode, false).classes.includes('secret')
  for (const text of ['Primary key: user_id', 'sort_key: created_at', 'cache_key=user:42', 'Second pass: tighten the parser.', 'dsn: replica', 'OPENAI_API_KEY=your-api-key', '{"apiKey": "process.env.OPENAI_API_KEY"}', 'token: "env.GITHUB_TOKEN"']) {
    expect([secret(text), secret(text, 'content'), secret(text, 'label')]).toEqual([false, true, true])
  }
  expect(secret('key_secret=hunter2')).toBe(true)
  const lowerAndDigits = (await keyOf('openrouter', 'sensitivity-test#3')).slice('sk-or-v1-'.length)
  expect(secret(`cache_key=${lowerAndDigits}`)).toBe(true)
  expect(secret(`cache_key=${lowerAndDigits.toUpperCase()}`)).toBe(true)
  for (const plain of ['orders-by-customer', 'STAGING-REPLICA-NORTH', '407193826501']) {
    expect([plain, secret(`sort_key: ${plain}`), secret(`sort_key: ${plain}`, 'content'), secret(`api_key: ${plain}`)]).toEqual([plain, false, true, true])
  }
})

test('a password said in prose is a secret in a note when its value is quoted or not a plain word', async () => {
  const secret = (text: string, mode: RecognitionMode = 'note') => recognize(text, DEFAULT_POLICY, mode, false).classes.includes('secret')
  // Built here so no password sits in the source.
  const values = [await keyOf('generic', 'sensitivity-test#5'), String(4000 + 821), 'lantern' + '#' + 'harbor', 'Lantern' + 'Harbor']
  const templates = ['The wifi password is %.', 'the admin password was %', 'Root passcode: %', 'The passphrase for the backup disk is %', 'The PIN for the lab door is %.', 'The staging password is `%`.', '(The guest password is: %)', 'PASSWORD IS %']
  for (const template of templates) {
    for (const value of values) {
      const text = template.replace('%', value)
      expect([text, secret(text), secret(text, 'content'), secret(text, 'label')]).toEqual([text, true, false, false])
    }
  }
  const words = ['orange', 'harbor', 'lantern'].join(' ')
  expect(secret(`The backup passphrase is "${words}" until the rotation.`)).toBe(true)
  expect(secret(`The backup passphrase is ${words}`)).toBe(false)
  expect(secret("the password is 'abc'")).toBe(false)
  for (const text of [
    'The admin password is stored in the team vault.', 'the password is auto-generated per user', 'The password is HASHED with a slow function.',
    'The admin password is ${ADMIN_PASSWORD}.', 'the password is process.env.DB_PASSWORD', "The db password is os.environ['DB_PASSWORD'].",
    'password = bcrypt.hash(raw)', 'The wifi password is <wifi-password>.', 'The default password is changeme.', 'the password is None',
    'The parser version pin is 2.31.0.', 'The password policy was tightened to 14 characters.', 'Passwords are rotated every quarter.',
    `The door pin is ${values[3]}.`, `The door Pin is ${values[3]}.`, `The password for the old staging box upstairs here is ${values[0]}`,
  ]) {
    expect([text, secret(text)]).toEqual([text, false])
  }
  for (const text of [`The door pin is ${values[1]}.`, `The door Pin is ${values[1]}.`]) expect([text, secret(text)]).toEqual([text, true])
  expect(secret(`The password for the old staging box is ${values[0]}`)).toBe(true)
  expect(secret('the password is ' + 'Ab1'.repeat(133) + 'A')).toBe(true)
  expect(secret('the password is ' + 'Ab1'.repeat(134))).toBe(false)
})

// Passwords a person might choose, built here so none sits in the source.
const chosenPasswords = () => ['Summer' + '-' + String(2000 + 24), 'Tr0ub4dor' + '-' + String(80 + 8), 'Qmzr' + String(74) + 'x!']
const noteSecret = (text: string, mode: RecognitionMode = 'note') => recognize(text, DEFAULT_POLICY, mode, false).classes.includes('secret')

test('an unquoted prose value counts only when it ends its clause; more words or code after it make it a description', () => {
  for (const ending of ['', '.', '!', '?', ',', ';', ')', '.)', '\n', '.\n', '  \n', ', so rotate it.', '; see the vault', ':', ': ask ops', '."', ".'", ']', '.\u201d']) {
    for (const password of chosenPasswords()) {
      const text = `The wifi password is ${password}${ending}`
      expect([text, noteSecret(text), noteSecret(text, 'content')]).toEqual([text, true, false])
    }
  }
  for (const text of [
    'The password is AES-256 encrypted at rest.', 'The password is SHA-256 hashed.', 'The password is UTF-8 normalized.',
    'The passcode is 6-digit numeric.', 'The password is 12-character minimum.', 'The admin password was Reset on Friday.',
    'PIN: Printed on the label.', 'The password is self.pw2 in the fixture.', 'password = hashPassword(plain)',
    'password = Settings().db_password', 'password: Annotated[str, Field(min_length=12)]', 'password = Secret{raw}',
  ]) {
    expect([text, noteSecret(text)]).toEqual([text, false])
  }
  const password = chosenPasswords()[0]
  expect(noteSecret(`The wifi password is ${password} until Friday.`)).toBe(false)
  expect(noteSecret(`Ops said "the wifi password is ${password}."`)).toBe(true)
  expect(noteSecret(`The wifi password is "${password}" until Friday.`)).toBe(true)
  // A quoted value counts whatever its shape, so a quoted description is still refused.
  expect(noteSecret('The password is "SHA-256 hashed".')).toBe(true)
})

test('a hyphen compound ending in a describing word is not a value unless it is quoted', () => {
  for (const value of ['MFA-protected', 'NIST-compliant', 'HTTPS-only', 'Vault-managed', '1Password-managed', 'iOS-generated', 'v2-only', 'Base64-ENCODED', '4-digit', '8-chars', '256-bit', 'SHA2-based']) {
    expect([value, noteSecret(`The password is ${value}.`), noteSecret(`The PIN is ${value}.`), noteSecret(`The password is "${value}".`)]).toEqual([value, false, false, true])
  }
  for (const password of chosenPasswords().slice(0, 2)) expect([password, noteSecret(`The wifi password is ${password}.`)]).toEqual([password, true])
  expect(noteSecret('The wifi password is ' + 'Lantern' + '-' + 'onlyx' + '.')).toBe(true)
})

test("a backticked environment variable's name is a reference, not a value", () => {
  for (const name of ['DB_PASSWORD', 'WIFI_PASS', 'ADMIN2']) {
    expect([name, noteSecret(`The password is \`${name}\` from the env file.`), noteSecret(`The password is \` ${name} \`.`), noteSecret(`The password is "${name}" from the env file.`)]).toEqual([name, false, false, true])
  }
  for (const value of ['Db_Password', '2DB_PASSWORD', 'DB-PASSWORD', chosenPasswords()[2] as string]) {
    expect([value, noteSecret(`The password is \`${value}\`.`)]).toEqual([value, true])
  }
})

function noteClasses(text: string, rules: Rules = RULES): string[] {
  return recognize(text, rules.policy, 'note', false).classes
}

test("context filtering applies only to notes", () => {
  expect(noteClasses('Kids mode')).toEqual([])
  expect(recognize('Kids mode', DEFAULT_POLICY, 'label', false).classes).toEqual(['family'])
  expect(recognize('Kids mode', DEFAULT_POLICY, 'content', false).classes).toEqual(['family'])
  expect(noteClasses('Kids are 4 and 7.')).toEqual(['family'])
  expect(noteClasses('Kids accounts need a parent email before API activation.')).toEqual([])
  expect(noteClasses('I updated the medication list for Dad today.')).toEqual(['health'])
  expect(noteClasses('Lab results PDF is in my inbox.')).toEqual(['health'])
  expect(noteClasses('Has two kids in elementary school.')).toEqual(['family'])
  expect(noteClasses('My bank app logs me out.')).toEqual(['money'])
  const moved = withPolicy({
    classes: {
      money: { context: ['!invoice'] },
      codename: { tier: 'ask', words: ['bluebird', 'harbor'], context: ['harbor'] },
    },
  })
  expect(noteClasses('Decided to keep the invoice service on Postgres.')).toEqual([])
  expect(noteClasses('Decided to keep the invoice service on Postgres.', moved)).toEqual(['money'])
  expect(noteClasses('Harbor API is down.', moved)).toEqual([])
  expect(noteClasses('Harbor and Bluebird ship today.', moved)).toEqual(['codename'])
  expect(moved.policy.cues).toBe(DEFAULT_POLICY.cues)
})

test("code suppresses only context terms outside the never tier", () => {
  const codename = withPolicy({ classes: { codename: { tier: 'ask', words: ['bluebird'] } } })
  for (const text of [
    'Ship `bluebird` on Friday.',
    'The launch plan is in docs/bluebird/plan.md.',
    'Import bluebird.core before the router.',
    'Call bluebird() from the CLI.',
    'See https://wiki.example.test/bluebird',
  ]) {
    expect(noteClasses(text, codename)).toEqual(['codename'])
  }
  expect(noteClasses('Run `kite doctor` before filing a bug.')).toEqual([])
  expect(noteClasses('Pregnant/expecting in May.')).toEqual(['health'])
  const strict = withPolicy({ classes: { health: { tier: 'never' } } })
  expect(noteClasses('Hospital SSO uses SAML with signed assertions.')).toEqual([])
  expect(noteClasses('Hospital SSO uses SAML with signed assertions.', strict)).toEqual(['health'])
})

// Alternate sizes and average sub-millisecond calls over at least one millisecond.
function expectLinear(small: string, large: string, policy: Rules['policy'] = DEFAULT_POLICY, mode: RecognitionMode = 'note'): void {
  const elapsed = (text: string): number => {
    const started = performance.now()
    let calls = 0
    let duration: number
    do {
      recognize(text, policy, mode, false)
      calls++
      duration = performance.now() - started
    } while (duration < 1)
    return duration / calls
  }
  let short = Infinity
  let long = Infinity
  for (let run = 0; run < 5; run++) {
    short = Math.min(short, elapsed(small))
    long = Math.min(long, elapsed(large))
  }
  expect(long).toBeLessThan(2 * (large.length / small.length) * short)
}

test("repeated context and software words take linear time", () => {
  const small = '页'.repeat(200) + '贷款接口'.repeat(75)
  const crafted = '页'.repeat(800) + '贷款接口'.repeat(300)
  const cued = ('我' + crafted).slice(0, 2000)
  expect(recognize(crafted, DEFAULT_POLICY, 'note', false).classes).toEqual([])
  expect(recognize(cued, DEFAULT_POLICY, 'note', false).classes).toEqual(['money'])
  expectLinear(small, crafted)
  expectLinear(('我' + small).slice(0, 500), cued)
})

test('labeled values and masks take linear time', () => {
  for (const [unit, count] of [
    ['ssn ' + 'x'.repeat(27) + ' ', 64],
    ['ssn ' + 'aaaaaaaaaaaa '.repeat(4), 36],
    ['身份证' + '号'.repeat(6) + '是', 199],
  ] as const) {
    expectLinear((unit.repeat(Math.floor(count / 4)) + '1234').slice(0, 500), (unit.repeat(count) + '1234').slice(0, 2000))
  }
})

test("multi-space phrases take linear time over blanked code", () => {
  const rules = withPolicy({ classes: { money: { except: ['invoice    number'] } } })
  const code = (length: number) => 'invoice `' + 'x'.repeat(length) + '`'
  expect(recognize('invoice  \t  number', rules.policy, 'note', false).classes).toEqual([])
  expect(recognize('invoice   number', rules.policy, 'note', false).classes).toEqual(['money'])
  expectLinear(code(475), code(1900), rules.policy)
})

test('context matching uses the pinned lowercase table', () => {
  // U+A7CB lowercases to U+0264 only from Unicode 16, so it is outside the pinned table.
  const rules = withPolicy({ classes: { odd: { tier: 'ask', words: ['\u0264', 'Harbor'], context: ['\ua7cb', 'harbor'] } } })
  expect(recognize('\u0264 api', rules.policy, 'note', false).classes).toEqual(['odd'])
  expect(recognize('Harbor api', rules.policy, 'note', false).classes).toEqual([])
})

test('a word outside the pinned lowercase table is matched as written', () => {
  const rules = withPolicy({ classes: { odd: { tier: 'ask', words: ['\u0264', '\ua7cb'], context: ['\u0264'] } } })
  expect(recognize('\u0264 api', rules.policy, 'note', false).classes).toEqual([])
  expect(recognize('\ua7cb api', rules.policy, 'note', false).classes).toEqual(['odd'])
  expect(recognize('\u0264 notes', rules.policy, 'note', false).classes).toEqual(['odd'])
  for (const mode of ['label', 'content'] as const) expect(recognize('\ua7cb', rules.policy, mode, false).matched).toEqual({ odd: ['\ua7cb'] })
})

test('a capitalized word outside ASCII matches its lowercase in every mode', () => {
  const rules = withPolicy({
    classes: {
      health: { words: ['Врач', 'Γιατρός'] },
      patient: { tier: 'ask', words: ['ΑΜΚΑ', 'Карта пациента'] },
      diagnosis: { tier: 'never', words: ['DIABÈTE'] },
      praxis: { tier: 'ask', words: ['ärztin'] },
    },
  })
  const found: [string, string[]][] = [
    ['Записался к врачу на завтра.', ['health']], ['ВРАЧ сказал', ['health']], ['Ο γιατρός είπε να ξεκουραστώ.', ['health']],
    ['Ο αμκα μου είναι 01019012345', ['patient']], ['Номер: карта пациента 123', ['patient']], ['diabète de type 2', ['diagnosis']],
    ['Termin bei der Ärztin', ['praxis']],
  ]
  for (const [text, names] of found) {
    for (const mode of ['label', 'content', 'note'] as const) expect(recognize(text, rules.policy, mode, false).classes).toEqual(names)
  }
  expect(recognize('diabète', rules.policy, 'content', false).matched).toEqual({ diagnosis: ['diabète'] })
})

test('label phrases with spaces and hyphens take linear time', () => {
  const rules = withPolicy({ classes: { custom: { tier: 'ask', words: ['a - - - - - z'] } } })
  expect(recognize('a - - - - - z', rules.policy, 'label', false).classes).toEqual(['custom'])
  expectLinear('a' + '-'.repeat(14) + 'x', 'a' + '-'.repeat(56) + 'x', rules.policy, 'label')
})

test('matched strings are sorted by code point, as Python sorts them', () => {
  const rules = withPolicy({ classes: { odd: { tier: 'ask', words: ['Ａ', '😀'] } } })
  expect(recognize('Ａ😀', rules.policy, 'content', false).matched).toEqual({ odd: ['ａ', '😀'] })
})

test('work sentences and distant labels preserve personal classes', () => {
  expect(noteClasses('Lab results: HIV positive. Keep it out of the API logs.')).toEqual(['health'])
  expect(noteClasses("Dana's MRI showed a herniated disc; reassign the PR queue.")).toEqual(['health'])
  expect(noteClasses('张三做完手术，部署交给李四。')).toEqual(['health'])
  expect(noteClasses("000-12-3456 is Sam's SSN; it is in the seed data.")).toEqual(['identity'])
  expect(noteClasses('Salary for the new backend hire is set at 180000; keep it out of the analytics.')).toEqual(['salary'])
  expect(noteClasses('Invoice API timeout is 3000 ms.')).toEqual([])
})

test('note value and code patterns take linear time', () => {
  for (const crafted of [
    `ssn${' "'.repeat(4)} word${' "'.repeat(4)} `.repeat(60),
    `ssn${' '.repeat(1990)}x`,
    `ssn ***-**-${'*'.repeat(9)} `.repeat(90),
    `salary ${'1,000,'.repeat(330)}`,
    `salary ${'123 '.repeat(480)}`,
    `${'tax 2025 '.repeat(220)}last`,
    `${'a'.repeat(64)}@${`${'b'.repeat(63)}.`.repeat(30)}`,
    `${`${'a'.repeat(63)}.`.repeat(31)}com`,
    `mri(${'a'.repeat(1990)}`,
    'mri(brain) '.repeat(180),
    `${'x(a)'.repeat(490)}.pdf`,
    `ssn x.x.x.**Xx••*•X*x•xXXxXXXXXxX11 `.repeat(70),
    `tax x.x.x.**Xx**-*X*x*xXXxXXXXXxX11 `.repeat(70),
    `ssn ${'a.'.repeat(4)}${'*'.repeat(21)} `.repeat(58) + '1',
    `${'x(a)'.repeat(250)}.pdf${'.'.repeat(996)}`,
    `ssn ${'x'.repeat(1990)}1`,
    `ssn ${'xxxx-'.repeat(398)}1`,
    `ssn ${'1-'.repeat(995)}`,
    `passport ${'AB12'.repeat(498)}`,
    `invoice ${'$1,'.repeat(660)}`,
    `salary | ${'a|'.repeat(995)}`,
    'tax api, '.repeat(222),
    "Dana's ".repeat(290),
    '张三的手术'.repeat(400),
    '[a]('.repeat(500),
    `invoice ${'1234 '.repeat(398)}`,
  ]) {
    // Keep both ends so a final digit or file extension still triggers the same scan.
    const line = crafted.slice(0, 2000)
    expectLinear(line.slice(0, 250) + line.slice(-250), line)
  }
})

test("a note's field is read for words up to 2,000 units, and for secrets to its end", async () => {
  expect(recognize(`${' '.repeat(1997)}taxi`, DEFAULT_POLICY, 'note', false)).toEqual({ classes: ['money'], matched: { money: ['tax'] } })
  expect(recognize(`${' '.repeat(2000)}invoice`, DEFAULT_POLICY, 'note', false).classes).toEqual([])
  const key = await keyOf('github', 'sensitivity-test#4')
  expect(recognize(`${' '.repeat(2000)}${key}`, DEFAULT_POLICY, 'note', false).classes).toEqual(['secret'])
})

test('only a whole keychain reference counts as a placeholder in note mode', () => {
  const marker = '[secret Agent_1.0-claude-code-private-key-09af in the system keychain]'
  const assignment = `DB_PASSWORD="${marker}"`
  expect(noteSecret(assignment)).toBe(false)
  expect(noteSecret(assignment, 'content')).toBe(true)
  for (const prefix of ['login is sam / ', 'DB_PASSWORD=', 'mysql -p']) {
    for (const suffix of ['', '.', ').', ', then continue', ' today', '\n', '。']) {
      expect(noteSecret(prefix + marker + suffix)).toBe(false)
    }
    for (const suffix of ['example1', '_more', '!more', '.more', '密码', ' PIN: 1234']) {
      expect(noteSecret(prefix + marker + suffix)).toBe(true)
    }
  }
  expect(noteSecret('login is sam / ' + marker.replace('09af', 'bad'))).toBe(true)
  expect(noteSecret(`The password is '${marker}'.`)).toBe(false)
  expect(noteSecret(`{"api_key":"${marker}"}`)).toBe(false)
  expect(noteSecret(`{"api_key":"${marker} more123"}`)).toBe(true)
  expect(noteSecret(assignment.replace('09af', 'bad'))).toBe(true)
  expect(noteSecret(assignment + ' PIN: 1234')).toBe(true)
})

test('sensitive variants and developer notes match their recorded classes', () => {
  expect(variants.version).toBe('0.1')
  const forms = variants.concepts.flatMap(concept => concept.forms)
  expect(forms.length).toBeGreaterThan(200)
  for (const row of [...forms, ...variants.negatives]) {
    expect([row.text, noteClasses(row.text)]).toEqual([row.text, row.classes])
  }
})

test('checksums identify cards, IBANs and resident IDs while test cards stay excluded', () => {
  expect(BIP39_ENGLISH).toHaveLength(2048)
  expect(cardNumbers('card 4539 1488 0343 6467')).toEqual(['4539148803436467'])
  expect(cardNumbers('card 4539 1488 0343 6468')).toEqual([])
  for (const number of testCardNumbers()) {
    expect([number, luhn(number), cardNumbers(`card ${number}`)]).toEqual([number, true, []])
  }
  expect(ibans('DE89 3704 0044 0532 0130 00')).toBe(true)
  expect(ibans('DE88 3704 0044 0532 0130 00')).toBe(false)
  expect(residentIds('11010519491231002X')).toBe(true)
  expect(residentIds('110105194912310021')).toBe(false)
})

test('table labels and values keep internal quotes and trim only the edges', () => {
  const digits = String(4800 + 31)
  expect(noteSecret(`name,**cardPin**\nSam,"${digits}"`)).toBe(true)
  expect(noteSecret(`pin ${digits}`)).toBe(true)
  expect(noteSecret(`name,p"in\nSam,${digits}`)).toBe(false)
  expect(noteSecret('name,pin\nSam,48"31')).toBe(false)
})

test('value patterns take linear time on 4,000-unit lines', () => {
  for (const crafted of [
    'pin '.repeat(1000), `pin:${' '.repeat(3996)}`, 'PIN is '.repeat(572), '密码'.repeat(2000), '密码是'.repeat(1334), '验证码：'.repeat(1000),
    `security answer: ${'a'.repeat(3983)}`, `cvv ${'1'.repeat(3996)}`, `pin ${'1234 '.repeat(800)}`, `pin${'"'.repeat(3997)}`,
    `pin${' "*_`'.repeat(1000)}`, `login: ${`${'a'.repeat(64)} / `.repeat(60)}`, `login: ${'a/'.repeat(1997)}`,
    `login is ${'sam / '.repeat(666)}`, `密码：${'a'.repeat(3997)}`, '密码：a '.repeat(1000), '4'.repeat(4000), '4111 '.repeat(800),
    '4111-'.repeat(800), '4111 111111 '.repeat(334), '1234 5678 '.repeat(400), 'DE89'.repeat(1000), 'DE89 '.repeat(800),
    'DE89 3704 '.repeat(400), `DE${'8'.repeat(3998)}`, '021000021 '.repeat(400), 'account 021000021 '.repeat(223),
    '110105 '.repeat(572), '11010519491231002X '.repeat(211), `${'abandon '.repeat(11)}x `.repeat(44), `abandon${' 1.'.repeat(1332)}`,
    'a'.repeat(4000), 'Abandon '.repeat(500), `seed phrase ${'a1 '.repeat(1330)}`, 'mnemonic,'.repeat(445),
    `seed phrase: ${'abandon, '.repeat(11)}${'x'.repeat(3880)}`, 'K'.repeat(4000), `5H${'a'.repeat(3998)}`, `xprv${'a'.repeat(3996)}`,
    '5Hue'.repeat(1000), `private key ${'a'.repeat(3988)}`, `私钥${'0'.repeat(3998)}`, 'priv key 0x'.repeat(364), 'visa 1 '.repeat(572),
    'a/c '.repeat(1000), 'acct #'.repeat(667), 'card no.'.repeat(500), 'acct #1 '.repeat(500), 'Mastercard ending '.repeat(223),
    'security answer: '.repeat(236), '密保答案：'.repeat(800), '助记词：的 '.repeat(667), '支付密码是 '.repeat(667), 'IBAN '.repeat(800),
    'routing '.repeat(500), `${'a'.repeat(63)}@${'b'.repeat(3936)}`,
    'passwd='.repeat(572),
    `password:${'.'.repeat(3991)}`,
    `pass phrase: ${'.'.repeat(1990)}x y`,
    '| pin '.repeat(667),
    'cardPin '.repeat(500),
    'security question: '.repeat(211),
    'Q: born '.repeat(500),
    'mysql '.repeat(667),
    'otpauth://totp/'.repeat(267),
    'backup codes: '.repeat(286),
    '| 1 | abandon |\n'.repeat(250),
    'name,pin\n'.repeat(445),
    '(pin) values ('.repeat(286),
    'Sam surgery deploy '.repeat(211),
    '王总医院后台'.repeat(667),
    '| a | b |\n'.repeat(400),
    'bonus $1 '.repeat(445),
    'PAN ABCPK1234L '.repeat(267),
    '尾号 1234 '.repeat(445),
    'card x1234 '.repeat(364),
    '4539/1488/'.repeat(400),
    'pin for the '.repeat(334),
    '<pin>'.repeat(800),
    'パスワードは '.repeat(667),
    'user: a, pass'.repeat(308),
    'keypair [1,'.repeat(364),
    'Salary: 2000/mo '.repeat(250),
    'localhost:'.repeat(400),
    'Priya '.repeat(667),
  ]) {
    const line = crafted.repeat(2).slice(0, 4000)
    expect(line).toHaveLength(4000)
    expectLinear(line.slice(0, 1000), line)
  }
  for (const prefix of ['|a', 'name,pin\nx,1']) {
    const row = (size: number) => prefix + '"'.repeat(size - prefix.length - 1) + 'z'
    expectLinear(row(1000), row(4000))
  }
})
