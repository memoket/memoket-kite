import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, normalize } from 'node:path'
import test from 'node:test'
import { importSource } from './source.mjs'

const { legacyRulesPath, policyNote, policyPath, readPolicy } = await importSource('../src/policy.ts')
const legacyWords = { itemLexicons: { health: ['kelpwort'] } }

async function files(t) {
  const dir = await mkdtemp(join(tmpdir(), 'kite-policy-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return { dir, path: join(dir, 'policy.json'), legacy: join(dir, 'rules.json') }
}

test('an absolute KITE_HOME selects the policy file and legacy words stay under the user home', () => {
  const home = '/home/reader'
  for (const [value, path] of [
    ['/srv/kite', '/srv/kite/policy.json'], ['~/kite-data', '/home/reader/kite-data/policy.json'],
    [undefined, '/home/reader/.local/share/kite/policy.json'], ['', '/home/reader/.local/share/kite/policy.json'],
    ['relative/kite', undefined], ['~', '/home/reader/policy.json'], ['~reader/kite', undefined], ['~/', '/home/reader/policy.json'],
  ]) assert.equal(policyPath({ KITE_HOME: value }, home), path && normalize(path), value)
  assert.equal(legacyRulesPath(home), normalize('/home/reader/.local/share/kite/console/rules.json'))
})

for (const relative of [false, true]) {
  test(`the pane explains the fallback for ${relative ? 'a relative KITE_HOME' : 'a broken policy file'}`, async t => {
    const { dir, legacy } = await files(t)
    const home = join(dir, '.local', 'share', 'kite')
    await mkdir(home, { recursive: true })
    await writeFile(join(home, 'policy.json'), JSON.stringify({ alerts: { send: 'loud' }, places: { trusted: ['https://files.example'] } }))
    const path = policyPath({ KITE_HOME: relative ? 'kite' : home }, dir)
    const errors = relative ? ['$KITE_HOME'] : ['$.alerts.send', '$.places.trusted[0]']
    const message = relative ? 'Set KITE_HOME to an absolute path to load policy.json.' : 'Policy file ignored (2 errors). Run kite policy check.'
    for (const withLegacy of [false, true]) {
      if (withLegacy) await writeFile(legacy, JSON.stringify(legacyWords))
      const loaded = await readPolicy(path, legacy)
      assert.deepEqual(loaded.errors.sort(), errors)
      assert.equal(loaded.rules.policy.alerts.send, 'any')
      assert.equal(loaded.rules.policy.classes.health.words.includes('kelpwort'), withLegacy)
      const fallback = withLegacy ? 'Using the default profile and words from rules.json.' : 'Using the default profile.'
      assert.equal(policyNote(loaded), message + ' ' + fallback)
    }
  })
}

test('a change in either policy timestamp or size takes effect on the next read', async t => {
  const { path } = await files(t)
  const missing = await readPolicy(path)
  assert.equal(missing.policy.profile, 'kite-default')
  assert.equal(policyNote(missing), undefined)
  for (const [json, time, send, errors] of [
    ['{"alerts":{"send":"high"}}', 100, 'high', []],
    ['{"alerts":{"send":"any" }}', 101, 'any', []],
    ['{ not json', 101, 'any', ['$']],
  ]) {
    await writeFile(path, json)
    await utimes(path, time, time)
    const loaded = await readPolicy(path)
    assert.equal(loaded.rules.policy.alerts.send, send)
    assert.deepEqual(loaded.errors, errors)
  }
})

test('policy.json can remove a word from legacy rules and malformed legacy rules are ignored', async t => {
  const { path, legacy } = await files(t)
  const hasWord = async () => (await readPolicy(path, legacy)).rules.policy.classes.health.words.includes('kelpwort')
  assert.equal(await hasWord(), false)
  await writeFile(legacy, JSON.stringify(legacyWords))
  assert.equal(await hasWord(), true)
  await writeFile(path, JSON.stringify({ classes: { health: { words: ['!kelpwort'] } } }))
  assert.equal(await hasWord(), false)
  await rm(path)
  await writeFile(legacy, '{ not json')
  assert.equal(await hasWord(), false)
  assert.deepEqual((await readPolicy(path, legacy)).errors, [])
})

test('the word limit includes legacy words after all edits are applied', async t => {
  const { path, legacy } = await files(t)
  await writeFile(legacy, JSON.stringify(legacyWords))
  const original = (await readPolicy(path, legacy)).policy.classes.health.words
  const added = Array.from({ length: 1000 - original.length }, (_, i) => `word${i}`)
  const words = [...original, ...added, 'extra', '!extra']
  const override = { extends: 'kite-default@0.1', classes: { health: { words } }, alerts: { send: 'high' } }
  await writeFile(path, JSON.stringify(override))
  const valid = await readPolicy(path, legacy)
  assert.deepEqual(valid.errors, [])
  assert.equal(valid.policy.classes.health.words.length, 1000)
  assert.equal(valid.policy.alerts.send, 'high')
  words.pop()
  await writeFile(path, JSON.stringify(override))
  const invalid = await readPolicy(path, legacy)
  assert.deepEqual(invalid.errors, ['$.classes.health.words'])
  assert.deepEqual(invalid.policy.classes.health.words, original)
  assert.equal(invalid.policy.alerts.send, 'any')
})

for (const [name, word, valid] of [
  ['UTF-8', Buffer.from('café 账单'), true], ['Latin-1', Buffer.from([0xe9]), false],
  ['overlong UTF-8', Buffer.from([0xc0, 0xaf]), false], ['surrogate', Buffer.from([0xed, 0xa0, 0x80]), false],
]) {
  test(`policy words encoded as ${name} are ${valid ? 'applied' : 'rejected'}`, async t => {
    const { path } = await files(t)
    await writeFile(path, Buffer.concat([Buffer.from('{"classes":{"money":{"words":["'), word, Buffer.from('"]}}}')]))
    const { errors, policy } = await readPolicy(path)
    assert.deepEqual(errors, valid ? [] : ['$'])
    assert.equal(policy.classes.money.words.includes(word.toString()), valid)
  })
}

test('a policy path that is a directory counts as one error', async t => {
  const { path } = await files(t)
  await mkdir(path)
  assert.deepEqual((await readPolicy(path)).errors, ['$'])
})

test('a byte order mark, truncated UTF-8 or empty file is one policy error', async t => {
  const { path } = await files(t)
  for (const bytes of [Buffer.from('\uFEFF{}'), Buffer.from([0xe6, 0x97]), Buffer.alloc(0)]) {
    await writeFile(path, bytes)
    assert.deepEqual((await readPolicy(path)).errors, ['$'])
  }
})

test('an unreadable file or parent is an error and a later read retries it', { skip: process.platform === 'win32' && 'chmod cannot deny Windows reads' }, async t => {
  const { dir, path } = await files(t)
  for (const locked of [dir, path]) {
    await writeFile(path, JSON.stringify({ alerts: { send: locked === dir ? 'high' : 'private' } }))
    assert.deepEqual((await readPolicy(path)).errors, [])
    await chmod(locked, 0o000)
    try {
      const result = await readPolicy(path)
      assert.deepEqual(result.errors, ['$'])
      assert.equal(result.policy.alerts.send, 'any')
    } finally {
      await chmod(locked, locked === dir ? 0o700 : 0o600)
    }
    const result = await readPolicy(path)
    assert.deepEqual(result.errors, [])
    assert.equal(result.policy.alerts.send, locked === dir ? 'high' : 'private')
  }
})

test('a dangling policy link is an error and a link to a policy follows its target', { skip: process.platform === 'win32' }, async t => {
  const { dir, path } = await files(t)
  const target = join(dir, 'target.json')
  assert.deepEqual((await readPolicy(path)).errors, [])
  await symlink(target, path)
  const dangling = await readPolicy(path)
  assert.deepEqual(dangling.errors, ['$'])
  assert.equal(policyNote(dangling), 'Policy file ignored (1 error). Run kite policy check. Using the default profile.')
  await writeFile(target, '{"alerts":{"send":"high"}}')
  assert.equal((await readPolicy(path)).rules.policy.alerts.send, 'high')
  await rm(target)
  assert.deepEqual((await readPolicy(path)).errors, ['$'])
  await rm(path)
  assert.deepEqual((await readPolicy(path)).errors, [])
})
