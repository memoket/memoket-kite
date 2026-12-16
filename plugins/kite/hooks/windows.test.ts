import type { EngineInterface } from 'claude-code'
import { expect, test } from 'claude-code/testing'
import { fakeDollar } from './fixtures/task-host'
import { NOW } from './fixtures/transcripts'
import { kiteCommandOf } from './handoff'
import { pruneAfterScan, removeWith } from './retention'
import { homeOf, kiteDir, securedOf } from './store'

const windowsSession = async () => ({ platform: 'win32' as const, transcriptPath: '', isHosted: false })

test('Windows uses USERPROFILE and passes cache paths as data', async () => {
  const home = "C:/Users/Émilie's 记忆 & ^ %PATH%"
  const kite = home + '/bin/kite.exe'
  const batch = home + '/bin/kite.cmd'
  const cache = kiteDir(home) + '/sessions/obsolete.jsonl'
  const record = home + '/.local/share/kite/kite.json'
  const fake = fakeDollar({
    [record]: { text: JSON.stringify({ kite }), mtimeMs: NOW },
    [kite]: { text: '', mtimeMs: NOW },
    [batch]: { text: '', mtimeMs: NOW },
    [cache]: { text: '', mtimeMs: NOW },
  })
  const host: EngineInterface = fake.$
  host.session.info = windowsSession
  host.env.get = async name => name === 'HOME' ? '/c/Users/alias' : name === 'USERPROFILE' ? home : name === 'SystemRoot' ? 'C:/Windows' : undefined
  const runs: string[][] = []
  host.process = {
    run: async (argv: string[], options: { env: Record<string, string> }) => {
      runs.push(argv)
      expect(options.env.KITE_PRUNE).toBe(cache)
      return { exitCode: 0 }
    },
  } as never
  expect(await homeOf(host)).toBe(home)
  expect(await kiteCommandOf(host)).toBe(kite)
  for (const path of ['C:/kite.exe', '\\\\host\\share\\kite.EXE', '//host/share/kite.exe']) {
    fake.held.set(record, { text: JSON.stringify({ kite: path }), mtimeMs: NOW })
    fake.held.set(path, { text: '', mtimeMs: NOW })
    expect(await kiteCommandOf(host)).toBe(path)
  }
  fake.held.set(record, { text: JSON.stringify({ kite: batch }), mtimeMs: NOW })
  expect(await kiteCommandOf(host)).toBeUndefined()
  expect(await securedOf(host)).toBe(true)
  expect(runs).toHaveLength(0)
  await removeWith(host)([cache])
  expect(runs.length).toBe(1)
  expect(runs[0]![0]).toBe('C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe')
  expect(runs[0]!.join(' ')).not.toContain(home)
})

test('Windows cleanup retries blocked journals after processing other batches', async () => {
  const home = 'C:\\Users\\Reader'
  const files = Array.from({ length: 42 }, (_, i) => kiteDir(home) + '/sessions/' + i + '.jsonl')
  const fake = fakeDollar(Object.fromEntries(files.map(file => [file, { text: '', mtimeMs: NOW }])))
  const host: EngineInterface = fake.$
  host.session.info = windowsSession
  host.env.get = async name => name === 'SystemRoot' ? 'C:\\Windows' : undefined
  const state = new Map<string, unknown>()
  host.store = {
    get: async key => state.get(key),
    set: async (key, value) => { state.set(key, value) },
    delete: async key => { state.delete(key) },
    keys: async () => [...state.keys()],
  }
  const batches: number[] = []
  host.process = {
    run: async (_argv: string[], options: { env: Record<string, string> }) => {
      const batch = options.env.KITE_PRUNE!.split('\n')
      batches.push(batch.length)
      if (batches.length === 1) return { exitCode: 1 }
      for (const path of batch) fake.held.delete(path)
      return { exitCode: 0 }
    },
  } as never
  const scan = () => pruneAfterScan(host, home, NOW, new Set(), removeWith(host))
  expect(await scan()).toBe(1)
  expect(batches).toEqual([20, 20, 2])
  expect(fake.held.size).toBe(20)
  expect(state.has('retentionAt')).toBe(false)
  expect(await scan()).toBe(0)
  expect(fake.held.size).toBe(0)
})
