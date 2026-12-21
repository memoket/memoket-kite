import type { EngineInterface } from 'claude-code'
import { expect, test } from 'claude-code/testing'
import { fakeDollar } from './fixtures/task-host'
import { NOW } from './fixtures/transcripts'
import { kiteCommandOf } from './handoff'
import { homeOf } from './handoff-check'

const windowsSession = async () => ({ platform: 'windows' as const, transcriptPath: '', isHosted: false })

test('Windows uses USERPROFILE and accepts only executable handoff commands', async () => {
  const home = "C:/Users/Émilie's 记忆 & ^ %PATH%"
  const kite = home + '/bin/kite.exe'
  const batch = home + '/bin/kite.cmd'
  const record = home + '/.local/share/kite/kite.json'
  const fake = fakeDollar({
    [record]: { text: JSON.stringify({ kite }), mtimeMs: NOW },
    [kite]: { text: '', mtimeMs: NOW },
    [batch]: { text: '', mtimeMs: NOW },
  })
  const host: EngineInterface = fake.$
  host.session.info = windowsSession
  host.env.get = async name => name === 'HOME' ? '/c/Users/alias' : name === 'USERPROFILE' ? home : name === 'SystemRoot' ? 'C:/Windows' : undefined
  expect(await homeOf(host)).toBe(home)
  expect(await kiteCommandOf(host)).toBe(kite)
  for (const path of ['C:/kite.exe', '\\\\host\\share\\kite.EXE', '//host/share/kite.exe']) {
    fake.held.set(record, { text: JSON.stringify({ kite: path }), mtimeMs: NOW })
    fake.held.set(path, { text: '', mtimeMs: NOW })
    expect(await kiteCommandOf(host)).toBe(path)
  }
  fake.held.set(record, { text: JSON.stringify({ kite: batch }), mtimeMs: NOW })
  expect(await kiteCommandOf(host)).toBeUndefined()
})
