import { expect, test } from 'claude-code/testing'

import { recognition } from './fixtures/conformance'
import type { MemoryItem } from './model'
import { loadPolicy } from './policy'
import { DEFAULT_POLICY } from './policy-data'
import { RULES } from './rules'
import type { Rules } from './rules'
import { contentSignals, judgeItem, labelSignals, matchedTerms, reasonSignals, recognize } from './sensitivity'
import type { RecognitionMode } from './sensitivity'
import { chipMarksOf, reasonWord } from './view'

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
    `The door pin is ${values[1]}.`, `The door Pin is ${values[1]}.`, `The password for the old staging box upstairs here is ${values[0]}`,
  ]) {
    expect([text, secret(text)]).toEqual([text, false])
  }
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

test("a note's field is read for words up to 2,000 units, and for secrets to its end", async () => {
  expect(recognize(`${' '.repeat(1997)}taxi`, DEFAULT_POLICY, 'note', false)).toEqual({ classes: ['money'], matched: { money: ['tax'] } })
  expect(recognize(`${' '.repeat(2000)}invoice`, DEFAULT_POLICY, 'note', false).classes).toEqual([])
  const key = await keyOf('github', 'sensitivity-test#4')
  expect(recognize(`${' '.repeat(2000)}${key}`, DEFAULT_POLICY, 'note', false).classes).toEqual(['secret'])
})
