import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'

import { fakeDollar } from './fixtures/task-host'
import { HOME, NOW } from './fixtures/transcripts'
import { kiteCommandOf } from './handoff'
import { kiteHomeFrom } from './labels'
import { isAbsolutePath } from './paths'

test('KITE_HOME set to ~ is the home folder, as the CLI reads it: kite.json supplies a drive-rooted command', async () => {
  const kite = 'C:/Garden/bin/kite.exe'
  const fake = fakeDollar({
    [`${HOME}/kite.json`]: { text: JSON.stringify({ kite, version: '2.0.1' }), mtimeMs: NOW },
    [kite]: { text: '', mtimeMs: NOW },
  })
  const host = fake.$ as EngineInterface
  const { get } = host.env
  host.env.get = async name => name === 'KITE_HOME' ? '~' : get(name)
  expect(await kiteCommandOf(fake.$)).toBe(kite)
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
