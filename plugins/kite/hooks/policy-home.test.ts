import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'

import { fakeDollar } from './fixtures/task-host'
import { HOME, NOW, REPO } from './fixtures/transcripts'
import { readHealth, userRulesOf } from './store'

test('a relative KITE_HOME is one policy error: no policy.json is read, and the default profile with the older rules.json words stays in force', async () => {
  const fake = fakeDollar({
    [`${HOME}/.local/share/kite/policy.json`]: { text: '{"alerts":{"send":"high"}}', mtimeMs: NOW },
    [`${REPO}/kite-data/policy.json`]: { text: '{"alerts":{"send":"high"}}', mtimeMs: NOW },
    [`${HOME}/.local/share/kite/console/rules.json`]: { text: JSON.stringify({ itemLexicons: { money: ['piggy bank'] } }), mtimeMs: NOW },
  })
  const host = fake.$ as EngineInterface
  const { get } = host.env
  host.env.get = async name => name === 'KITE_HOME' ? 'kite-data' : get(name)
  const { read } = host.fs
  const paths: string[] = []
  host.fs.read = ((path, options) => {
    paths.push(path)
    return read(path, options)
  }) as typeof read

  const { rules } = await userRulesOf(fake.$)
  expect(rules.policy.alerts.send).toBe('any')
  expect(rules.policy.classes.money!.words).toContain('piggy bank')
  expect((await readHealth(fake.$)).byStage).toEqual({ policy: 1 })
  expect(paths).toEqual([`${HOME}/.local/share/kite/console/rules.json`])
})
