import type { EngineInterface } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { WINDOW_MS } from './backfill'
import { fakeDollar, SESSION } from './fixtures/task-host'
import { HOME, NOW } from './fixtures/transcripts'
import { pruneAfterScan } from './retention'
import { kiteDir } from './store'

const dir = kiteDir(HOME)
const since = NOW - WINDOW_MS
const USED = 'a'.repeat(40) + '.json'
const UNUSED = 'b'.repeat(40) + '.json'
const DAY = 24 * 60 * 60 * 1000

function retentionHost() {
  const files = {
    [`${dir}/sessions/expired.jsonl`]: { text: '', mtimeMs: since - 1 },
    [`${dir}/sessions/${SESSION}.jsonl`]: { text: '', mtimeMs: NOW },
    [`${dir}/sessions/recent.jsonl`]: { text: '', mtimeMs: since },
    [`${dir}/sessions/notes.txt`]: { text: '', mtimeMs: since - 1 },
    [`${dir}/sessions/.hidden.jsonl`]: { text: '', mtimeMs: since - 1 },
    [`${dir}/index/${USED}`]: { text: '', mtimeMs: since },
    [`${dir}/index/${UNUSED}`]: { text: '', mtimeMs: NOW },
    [`${dir}/index/field-notes.json`]: { text: '', mtimeMs: since - 1 },
    [`${dir}/index/${'C'.repeat(40)}.json`]: { text: '', mtimeMs: since - 1 },
    [`${dir}/index/notes.txt`]: { text: '', mtimeMs: since - 1 },
  }
  const { $, held } = fakeDollar(files)
  const host: EngineInterface = $
  const list = host.fs.list
  host.fs.list = async path => (await list(path)).map(entry => ({
    ...entry, mtimeMs: held.get(`${path}/${entry.name}`)?.mtimeMs ?? entry.mtimeMs,
  }))
  const store = new Map<string, unknown>()
  host.store = {
    get: async key => store.get(key),
    set: async (key, value) => { store.set(key, value) },
    delete: async key => { store.delete(key) },
    keys: async () => [...store.keys()],
  }
  const removed: string[] = []
  let failures = 0
  const remove = async (paths: string[]) => {
    if (failures > 0) {
      failures--
      throw new Error('rm failed')
    }
    for (const path of paths) {
      removed.push(path)
      held.delete(path)
    }
  }
  const run = (now = NOW) => pruneAfterScan(host, HOME, now, new Set([USED]), remove)
  return { run, removed, held, host, store, failNext: () => { failures++ } }
}

test('a completed scan removes every journal an earlier version wrote, whatever its age, and the index entries it did not use', async () => {
  const { run, removed } = retentionHost()
  expect(await run()).toBe(0)
  expect(removed.sort()).toEqual([
    `${dir}/index/${UNUSED}`,
    `${dir}/sessions/${SESSION}.jsonl`,
    `${dir}/sessions/expired.jsonl`,
    `${dir}/sessions/recent.jsonl`,
  ].sort())
})

test('files no Console writer names stay, whatever their age', async () => {
  const { run, held } = retentionHost()
  await run()
  for (const name of ['sessions/notes.txt', 'sessions/.hidden.jsonl', `index/${USED}`, 'index/field-notes.json', `index/${'C'.repeat(40)}.json`, 'index/notes.txt']) {
    expect(held.has(`${dir}/${name}`)).toBe(true)
  }
})

test('a repeated scan can prune again only after a full day', async () => {
  const { run, held } = retentionHost()
  await run()
  const stale = `${dir}/index/${'d'.repeat(40)}.json`
  held.set(stale, { text: '', mtimeMs: NOW })
  await run(NOW + DAY - 1)
  expect(held.has(stale)).toBe(true)
  await run(NOW + DAY)
  expect(held.has(stale)).toBe(false)
})

test('a run that fails leaves the day unspent, so the next scan the same day removes what it could not', async () => {
  const { run, held, store, failNext } = retentionHost()
  failNext()
  expect(await run()).toBe(1)
  expect(store.has('retentionAt')).toBe(false)
  expect(held.has(`${dir}/index/${UNUSED}`)).toBe(true)
  expect(await run(NOW + 1)).toBe(0)
  expect(held.has(`${dir}/index/${UNUSED}`)).toBe(false)
  expect(store.get('retentionAt')).toBe(NOW + 1)
})

test('linked files and directories that resolve outside the console are refused, and the day stays unspent', async () => {
  const { run, removed, host, store } = retentionHost()
  const stat = host.fs.stat
  host.fs.stat = async (path, options) => {
    const found = await stat(path, options)
    if (path.endsWith('/expired.jsonl')) return { ...found, isLink: true }
    if (path.endsWith('/index')) return { ...found, realPath: HOME + '/elsewhere/index' }
    return found
  }
  expect(await run()).toBe(1)
  expect(removed).not.toContain(`${dir}/sessions/expired.jsonl`)
  expect(removed.some(path => path.includes('/index/'))).toBe(false)
  expect(store.has('retentionAt')).toBe(false)
})

test('a Console folder reached through a linked parent is still cleaned, inside its real place only', async () => {
  const { run, removed, host } = retentionHost()
  const stat = host.fs.stat
  const real = '/vault/kite/console'
  host.fs.stat = async (path, options) => {
    const found = await stat(path, options)
    return path.startsWith(dir) ? { ...found, realPath: real + path.slice(dir.length) } : found
  }
  expect(await run()).toBe(0)
  expect(removed).toContain(`${dir}/index/${UNUSED}`)
})
