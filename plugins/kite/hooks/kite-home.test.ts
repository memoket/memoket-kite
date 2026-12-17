import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'

import { fakeDollar } from './fixtures/task-host'
import { HOME, NOW } from './fixtures/transcripts'
import { kiteCommandOf } from './handoff'
import { readHealth, userRulesOf } from './store'

// KITE_HOME is read once per load, so this file holds a single setting.
test('KITE_HOME set to ~ is the home folder, as the CLI reads it: its policy and rules apply, and kite.json supplies a drive-rooted command', async () => {
  const kite = 'C:/Garden/bin/kite.exe'
  const fake = fakeDollar({
    [`${HOME}/policy.json`]: { text: '{"alerts":{"send":"high"}}', mtimeMs: NOW },
    [`${HOME}/kite.json`]: { text: JSON.stringify({ kite, version: '0.2.0' }), mtimeMs: NOW },
    [HOME + '/rules.json']: { text: JSON.stringify({ itemLexicons: { money: ['piggy bank'] } }), mtimeMs: NOW },
    [kite]: { text: '', mtimeMs: NOW },
  })
  const host = fake.$ as EngineInterface
  const { get } = host.env
  host.env.get = async name => name === 'KITE_HOME' ? '~' : get(name)
  const { rules } = await userRulesOf(fake.$)
  expect(rules.policy.alerts.send).toBe('high')
  expect(rules.policy.classes.money!.words).toContain('piggy bank')
  expect((await readHealth(fake.$)).errors).toBe(0)
  expect(await kiteCommandOf(fake.$)).toBe(kite)
})
