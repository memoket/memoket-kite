import { expect, test } from 'claude-code/testing'

import { cardNotes } from './cards'
import { isProviderHost, raisesSendAlert } from './carry'
import { policies } from './fixtures/conformance'
import { fakeDollar } from './fixtures/task-host'
import { HOME, NOW } from './fixtures/transcripts'
import { isAbsolutePath } from './paths'
import { isTrusted, kiteHomeFrom, levelOf, loadPolicy, loadPolicyBytes, sendAlerts, withLegacyLexicons } from './policy'
import type { Policy } from './policy'
import { DEFAULT_POLICY } from './policy-data'
import { mergeRules, RULES } from './rules'
import { readHealth, userRulesOf } from './store'

const merged = (json: unknown): Policy => {
  const { policy, errors } = loadPolicy(DEFAULT_POLICY, undefined, json)
  expect(errors).toEqual([])
  return policy
}

test('policy overrides report the error paths named in the public cases', () => {
  expect(policies.version).toBe('0.1')
  expect(policies.cases.length).toBeGreaterThan(0)
  for (const { id, policy, expect: result } of policies.cases) {
    const { errors } = loadPolicy(DEFAULT_POLICY, undefined, policy)
    const paths = (result.errors as { path: string }[]).map(error => error.path)
    expect([id, errors.length === 0, errors.sort()]).toEqual([id, result.valid, [...new Set(paths)].sort()])
  }
})

test('a file with any error is applied not at all, and a missing file is the default profile', () => {
  const broken = loadPolicy(DEFAULT_POLICY, undefined, { alerts: { send: 'high' }, places: { trusted: ['https://api.example.com'] } })
  expect(loadPolicy(DEFAULT_POLICY, undefined, { profile: 'studio-strict' }).errors).toEqual(['$.profile'])
  expect(broken.errors).toEqual(['$.places.trusted[0]'])
  expect(broken.policy).toBe(DEFAULT_POLICY)
  expect(loadPolicy(DEFAULT_POLICY, undefined, undefined)).toEqual({ policy: DEFAULT_POLICY, errors: [] })
})

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text)

test('a missing file uses the base policy and valid UTF-8 applies the override', () => {
  expect(loadPolicyBytes(DEFAULT_POLICY, undefined, undefined)).toEqual({ policy: DEFAULT_POLICY, errors: [] })
  const text = '{"classes":{"money":{"words":["café tab","账单"]}},"alerts":{"send":"private"}}'
  const { policy, errors } = loadPolicyBytes(DEFAULT_POLICY, undefined, bytes(text))
  expect(errors).toEqual([])
  expect(policy.alerts.send).toBe('private')
  expect(policy.classes.money!.words).toContain('café tab')
})

test('unreadable files, invalid JSON, invalid UTF-8 and a BOM retain legacy words and report one root error', () => {
  const legacy = { itemLexicons: { money: ['piggy bank'] } }
  const quoted = (...invalid: number[]) => Uint8Array.of(...bytes('{"$schema":"'), ...invalid, ...bytes('"}'))
  for (const bad of [null, bytes(''), bytes('{"alerts": '), quoted(0xff), quoted(0xed, 0xa0, 0x80), bytes('\ufeff{}')]) {
    const { policy, errors } = loadPolicyBytes(DEFAULT_POLICY, legacy, bad)
    expect(errors).toEqual(['$'])
    expect(policy.classes.money!.words).toContain('piggy bank')
  }
})

test("a list condition's wrong entry is an error at the entry; a class the file adds exists for its rules", () => {
  const rule = { id: 'quiet-lists', if: { class: ['health', 'wellness'], tier: ['ask', 'loud'] }, then: 'withhold' }
  expect(loadPolicy(DEFAULT_POLICY, undefined, { rules: { read: [rule] } }).errors).toEqual(['$.rules.read[0].if.class[1]', '$.rules.read[0].if.tier[1]'])
  const wellness = { classes: { wellness: { tier: 'ask', words: ['spa day'] } } }
  expect(loadPolicy(DEFAULT_POLICY, undefined, { ...wellness, rules: { read: [{ ...rule, if: { class: ['health', 'wellness'] } }] } }).errors).toEqual([])
  expect(loadPolicy(DEFAULT_POLICY, undefined, { rules: { read: [{ ...rule, if: { class: [] } }] } }).errors).toEqual(['$.rules.read[0].if.class'])
})

test('a rule id is used once across both lists: the later use, in file order, is the error', () => {
  const rules = { write: [{ id: 'mine', then: 'refuse' }], read: [{ id: 'mine', then: 'share' }] }
  expect(loadPolicy(DEFAULT_POLICY, undefined, { rules }).errors).toEqual(['$.rules.read[0].id'])
})

test('class overrides apply word, context and exception edits in order', () => {
  const policy = merged({
    classes: {
      money: { alert: true, words: ['escrow', '!rent', 'invoice'], context: ['!bank', 'escrow'] },
      family: { except: ['!kid-friendly', 'family-friendly'] },
      personal: { talkOnly: false },
      bluebird: { tier: 'never', words: ['bluebird'] },
    },
  })
  const money = policy.classes.money!
  expect(money.alert).toBe(true)
  expect(money.tier).toBe('ask')
  expect(money.words).toContain('escrow')
  expect(money.words).not.toContain('rent')
  expect(money.words!.filter(word => word === 'invoice')).toHaveLength(1)
  expect(money.context).not.toContain('bank')
  expect(money.context?.at(-1)).toBe('escrow')
  expect(policy.classes.family!.except).toEqual(['孩子王', 'marriage certificate', 'family-friendly'])
  expect(policy.classes.personal!.talkOnly).toBe(false)
  expect(policy.classes.bluebird).toEqual({ tier: 'never', alert: false, talkOnly: false, words: ['bluebird'], context: [], except: [] })
  expect(policy.cues).toBe(DEFAULT_POLICY.cues)
  expect(DEFAULT_POLICY.classes.money.words).toContain('rent')
})

test("the person's rules run before the profile's, trusted places are appended and the send level replaced", () => {
  const mine = { id: 'codex-no-health', if: { agent: 'codex', class: 'health' }, then: 'withhold' } as const
  const policy = merged({ rules: { read: [mine] }, places: { trusted: ['*.example.com'] }, alerts: { send: 'private' } })
  expect(policy.rules.read[0]).toEqual(mine)
  expect(policy.rules.read.slice(1)).toEqual(DEFAULT_POLICY.rules.read)
  expect(policy.rules.write).toEqual(DEFAULT_POLICY.rules.write)
  expect(policy.places.trusted).toEqual(['*.example.com'])
  expect(policy.alerts.send).toBe('private')
})

test('both override versions put user rules before the default read rules', () => {
  const mine = { id: 'hold-quotes', if: { speaker: 'other' }, then: 'summary' }
  for (const version of ['0.1', '0.2']) {
    const policy = merged({ extends: `kite-default@${version}`, rules: { read: [mine] } })
    expect(policy.version).toBe('0.2')
    expect(policy.rules.read).toEqual([
      mine,
      { id: 'kite.read.never', if: { tier: 'never' }, then: 'withhold' },
      { id: 'kite.read.own', if: { own: true, place: 'same-project' }, then: 'share' },
      { id: 'kite.read.sensitive', if: { tier: 'ask' }, then: 'ask' },
      { id: 'kite.read.default', then: 'share' },
    ])
  }
})

test("an older rules.json's word lists come between the default profile and policy.json", () => {
  const legacy = { itemLexicons: { health: ['acupuncture', 7], money: ['!bank'], secret: ['hunter'], unknown: ['x'] }, itemLexiconExceptions: { health: ['doctor who'] } }
  const base = withLegacyLexicons(DEFAULT_POLICY, legacy)
  expect(base.classes.health!.words).toContain('acupuncture')
  expect(base.classes.health!.words!.every(word => typeof word === 'string')).toBe(true)
  expect(base.classes.health!.except).toEqual(['kite doctor', 'doctor who'])
  expect(base.classes.money!.words).not.toContain('bank')
  expect(base.classes.secret).toEqual(DEFAULT_POLICY.classes.secret)
  expect(Object.keys(base.classes)).toEqual(Object.keys(DEFAULT_POLICY.classes))
  const { policy } = loadPolicy(DEFAULT_POLICY, legacy, { classes: { health: { words: ['!acupuncture'] }, money: { words: ['bank'] } } })
  expect(policy.classes.health!.words).not.toContain('acupuncture')
  expect(policy.classes.money!.words).toContain('bank')
  expect(withLegacyLexicons(DEFAULT_POLICY, { itemNameCap: 3 })).toBe(DEFAULT_POLICY)
})

test('mergeRules applies the word lists to the rules it returns, and never a policy a rules.json carries', () => {
  const rules = mergeRules(RULES, { itemLexicons: { family: ['grandma'] }, policy: { alerts: { send: 'high' } } })
  expect(rules.policy.classes.family!.words).toContain('grandma')
  expect(rules.policy.alerts).toEqual(DEFAULT_POLICY.alerts)
  expect(mergeRules(RULES, { itemNameCap: 3 }).policy).toBe(RULES.policy)
})

test('a class is high when it alerts, private at tier never or ask, ordinary otherwise', () => {
  expect(levelOf(DEFAULT_POLICY.classes.health)).toBe('high')
  expect(levelOf(DEFAULT_POLICY.classes.money)).toBe('private')
  expect(levelOf({ tier: 'never', alert: false })).toBe('private')
  expect(levelOf({ tier: 'task', alert: false })).toBe('ordinary')
  expect(levelOf({ tier: 'open', alert: true })).toBe('high')
})

test('a trusted host is an exact entry or under a wildcard entry, in any case, never the wildcard domain itself', () => {
  const policy = merged({ places: { trusted: ['api.example.com', '*.example.org'] } })
  for (const host of ['api.example.com', 'API.Example.com.', 'files.example.org', 'deep.files.example.org']) expect(isTrusted(host, policy)).toBe(true)
  for (const host of ['www.api.example.com', 'example.org', 'badexample.org']) expect(isTrusted(host, policy)).toBe(false)
  expect(isTrusted('api.example.com', DEFAULT_POLICY)).toBe(false)
})

test('the send level says which carried memories alert: any, private and high, or high alone', () => {
  const at = (send: string) => (['ordinary', 'private', 'high'] as const).filter(level => sendAlerts(level, merged({ alerts: { send } })))
  expect(at('any')).toEqual(['ordinary', 'private', 'high'])
  expect(at('private')).toEqual(['private', 'high'])
  expect(at('high')).toEqual(['high'])
})

test("the model provider's own API host is known for each provider either host names", () => {
  const own: [string, string][] = [
    ['Anthropic', 'api.anthropic.com'],
    ['OpenAI', 'api.openai.com'],
    ['OpenAI', 'chatgpt.com'],
    ['Amazon Bedrock', 'bedrock-runtime.us-east-1.amazonaws.com'],
    ['Amazon Bedrock', 'bedrock-mantle.eu-west-1.api.aws'],
    ['Google Vertex AI', 'us-east5-aiplatform.googleapis.com'],
    ['Google Vertex AI', 'aiplatform.googleapis.com'],
    ['Google Cloud', 'aiplatform.googleapis.com'],
    ['Microsoft Foundry', 'studio-one.services.ai.azure.com'],
    ['gateway.example', 'gateway.example'],
    ['On this machine', 'models.localhost'],
  ]
  for (const [provider, host] of own) expect([provider, host, isProviderHost(host, provider)]).toEqual([provider, host, true])
  for (const [provider, host] of own) expect([provider, host, isProviderHost(`${host}.example`, provider)]).toEqual([provider, host, false])
  expect(isProviderHost('api.anthropic.com', 'OpenAI')).toBe(false)
  expect(isProviderHost('storage.googleapis.com', 'Google Vertex AI')).toBe(false)
  expect(isProviderHost(undefined, 'Anthropic')).toBe(false)
})

test("a send to the provider's host or a trusted host keeps quiet, and so does one below the send level", () => {
  const policy = merged({ places: { trusted: ['*.example.org'] }, alerts: { send: 'private' } })
  const web = (host?: string) => ({ name: 'Web', host })
  expect(raisesSendAlert('high', web('paste.example.net'), 'Anthropic', policy)).toBe(true)
  expect(raisesSendAlert('private', web('paste.example.net'), 'Anthropic', policy)).toBe(true)
  expect(raisesSendAlert('ordinary', web('paste.example.net'), 'Anthropic', policy)).toBe(false)
  expect(raisesSendAlert('high', web('api.anthropic.com'), 'Anthropic', policy)).toBe(false)
  expect(raisesSendAlert('high', web('files.example.org'), 'Anthropic', policy)).toBe(false)
  expect(raisesSendAlert('high', web(), 'Anthropic', policy)).toBe(true)
  expect(raisesSendAlert('ordinary', web('paste.example.net'), 'Anthropic', DEFAULT_POLICY)).toBe(true)
})

test('policy.json is read at start and again when it changes; a broken one leaves the defaults and counts its errors', async () => {
  const path = `${HOME}/.local/share/kite/policy.json`
  const fake = fakeDollar({ [path]: { text: JSON.stringify({ alerts: { send: 'high' } }), mtimeMs: NOW } })
  expect((await userRulesOf(fake.$)).rules.policy.alerts.send).toBe('high')
  expect((await readHealth(fake.$)).errors).toBe(0)

  fake.held.set(path, { text: JSON.stringify({ alerts: { send: 'loud' }, classes: { health: { tier: 'secret' } } }), mtimeMs: NOW + 1000 })
  expect((await userRulesOf(fake.$)).rules.policy).toEqual(DEFAULT_POLICY)
  expect((await readHealth(fake.$)).byStage).toEqual({ policy: 2 })
  // The error count stays current across repeated checks.
  await userRulesOf(fake.$)
  expect((await readHealth(fake.$)).byStage).toEqual({ policy: 2 })

  fake.held.delete(path)
  expect((await userRulesOf(fake.$)).rules).toBe(RULES)
  // A count, never a word of the file.
  expect(JSON.stringify([...fake.state.values()])).not.toContain('loud')
})

test('revoking read access immediately disables a cached policy until the file is readable again', async () => {
  const path = `${HOME}/.local/share/kite/policy.json`
  const fake = fakeDollar({ [path]: { text: '{"alerts":{"send":"high"}}', mtimeMs: NOW } })
  const { fs } = fake.$ as { fs: { read: (path: string, options?: unknown) => Promise<unknown> } }
  const { read } = fs
  const current = async () => [(await userRulesOf(fake.$)).rules.policy.alerts.send, (await readHealth(fake.$)).errors]
  expect(await current()).toEqual(['high', 0])
  fs.read = async () => { throw new Error('EACCES') }
  expect(await current()).toEqual(['any', 1])
  fs.read = read
  expect(await current()).toEqual(['high', 0])
})

test('identical policy bytes reuse the parse and changed bytes take effect even at the same size and time', async () => {
  const path = `${HOME}/.local/share/kite/policy.json`
  const file = { text: '{"alerts":{"send":"high"}}', mtimeMs: NOW }
  const fake = fakeDollar({ [path]: file })
  const { rules } = await userRulesOf(fake.$)
  fake.held.set(path, { ...file, mtimeMs: NOW + 1 })
  expect((await userRulesOf(fake.$)).rules).toBe(rules)
  fake.held.set(path, { text: '{"alerts":{"send":"any" }}', mtimeMs: NOW + 1 })
  expect((await userRulesOf(fake.$)).rules.policy.alerts.send).toBe('any')
})

for (const strict of [true, false]) {
  test(`a dangling policy link counts as an error when stat ${strict ? 'rejects' : 'returns link metadata'}`, async () => {
    const path = `${HOME}/.local/share/kite/policy.json`
    const target = `${HOME}/policies/kite.json`
    const file = { text: '{"alerts":{"send":"high"}}', mtimeMs: NOW }
    const fake = fakeDollar({ [path]: { text: target, mtimeMs: NOW - 5000 }, [target]: file })
    const { fs } = fake.$ as { fs: Record<'stat' | 'read', (path: string, options?: unknown) => Promise<unknown>> }
    const { stat, read } = fs
    fs.read = (asked, options) => read(asked === path && fake.held.has(path) ? target : asked, options)
    fs.stat = (asked, options) => {
      if (asked === path && fake.held.has(path) && (strict || fake.held.has(target))) return stat(target, options)
      return stat(asked, options)
    }
    const check = async (send: string, errors: number) => {
      expect((await userRulesOf(fake.$)).rules.policy.alerts.send).toBe(send)
      expect((await readHealth(fake.$)).errors).toBe(errors)
    }
    await check('high', 0)
    fake.held.delete(target)
    await check('any', 1)
    fake.held.set(target, { ...file, mtimeMs: NOW + 1000 })
    await check('high', 0)
    fake.held.delete(path)
    await check('any', 0)
  })
}

test('held cards keep custom class names even when they match alert reasons', () => {
  const classes = ['colleague_private', 'personal', 'mail_full', 'key', 'others_words', 'about_you']
  const [note] = cardNotes([{ id: 'read:0', toolUseId: 'read', source: 'shared', title: '', kind: 'note', depth: 'subject', level: 'ordinary', classes }])
  expect(note?.held).toBe('colleague_private, Personal, mail_full, key, others_words, about_you')
})

test('KITE_HOME follows the CLI on the current host', () => {
  const home = '/home/fictional'
  expect(kiteHomeFrom(undefined, home)).toBe(`${home}/.local/share/kite`)
  expect(kiteHomeFrom('', home)).toBe(`${home}/.local/share/kite`)
  expect(kiteHomeFrom('~', home)).toBe(home)
  expect(kiteHomeFrom('~/kite-data/', home)).toBe(`${home}/kite-data`)
  expect(kiteHomeFrom('/srv/kite//', home)).toBe('/srv/kite')
  const windows = 'C:\\Users\\Reader'
  expect(kiteHomeFrom('~', windows)).toBe(windows)
  expect(kiteHomeFrom('~/kite-data/', windows)).toBe(windows + '/kite-data')
  expect(kiteHomeFrom('/srv/kite', windows)).toBeUndefined()
  for (const value of ['C:\\Garden\\kite', 'C:/', 'D:/config', '\\\\garden-share\\tools\\kite']) {
    expect(kiteHomeFrom(value, windows)).toBe(value)
    expect(kiteHomeFrom(value, home)).toBeUndefined()
  }
  for (const relative of ['kite-data', './kite', '~other/kite', 'C:kite', '\\kite', '~\\kite']) {
    expect(kiteHomeFrom(relative, home)).toBeUndefined()
    expect(kiteHomeFrom(relative, windows)).toBeUndefined()
  }
  expect(['/usr/bin/kite', 'C:/Garden/bin/kite.exe', 'D:\\bin\\kite.exe', '\\\\garden-share\\tools\\kite.exe'].every(isAbsolutePath)).toBe(true)
  expect(['kite', 'bin/kite', 'C:kite.exe', '\\\\garden-share', '~/bin/kite'].some(isAbsolutePath)).toBe(false)
})
