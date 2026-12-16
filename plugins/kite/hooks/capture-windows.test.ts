import type { EngineInterface } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { __taskTest, itemOf, judgeBatch, MadeHere, readItemDetail, RealPaths, RepoResolver, takeContextMemory } from './capture'
import { fixturePath } from './fixtures/paths'
import { fakeDollar } from './fixtures/task-host'
import { MAIN, NOW } from './fixtures/transcripts'
import { RULES } from './rules'
import { storedTarget } from './store'

test('Linux fixtures ignore Windows drive prefixes', () => {
  const native = MAIN.replace(/\//g, '\\')
  for (const path of [MAIN, native, 'D:' + native, 'c:' + MAIN]) expect(fixturePath(path)).toBe(MAIN)
  expect(fixturePath('D:/home/tester-other/file')).toBe('D:/home/tester-other/file')
})

test('Windows writes match across case changes within one drive', () => {
  const made = new MadeHere()
  const ctx = { home: 'C:\\Users\\Reader', cwd: 'D:\\Work' }
  made.note({ tool: 'Write', input: { file_path: 'CLAUDE.md' } }, ctx, RULES, NOW)
  expect(made.has('d:/work/Claude.md', NOW - 1)).toBe(true)
  expect(made.has('E:/work/Claude.md')).toBe(false)
  expect(made.has('D:/Work/AGENTS.md', NOW - 1)).toBe(false)
})

test('Windows links to key files trigger alerts and block previews', async () => {
  const home = 'C:\\Users\\Reader'
  const target = 'c:\\Users\\Reader\\.AWS\\credentials'
  for (const root of ['D:/', '//server/share/']) {
    const cwd = root + 'repo'
    const alias = cwd + '/creds'
    const markers: string[] = []
    const repos = new RepoResolver(async path => {
      markers.push(path)
      return false
    })
    const reals = new RealPaths(async path => path === alias ? target : path)
    const call = itemOf({ tool_use_id: 'id', tool: 'Read', file_path: alias.replace(/\//g, '\\') }, { result: {}, text: '[default]' }, NOW)
    const out = await judgeBatch([call], { sessionId: 'session', home, cwd, salt: 'salt', transcriptPath: '' }, repos, undefined, undefined, undefined, reals)
    expect(out.rows[0]).toMatchObject({ category: 'secret', finalColor: 'red', ruleId: 'secret.file.aws' })
    expect(markers).toContain(root + '.git')
    expect(markers).not.toContain('/.git')
    expect(markers).not.toContain('//server/.git')
    const key = storedTarget(out.rows[0]!, 'salt')
    expect(key).toMatch(/^folder#[0-9a-f]{8}:[0-9a-f]{8}$/)
    expect(storedTarget({ action: 'read', target: alias.toLowerCase() }, 'salt')).toBe(key)

    const host: EngineInterface = fakeDollar({ [target]: { text: 'private', mtimeMs: NOW } }).$
    host.fs.stat = async () => ({ kind: 'file', size: 7, mtimeMs: NOW, isLink: true, realPath: target })
    const item = { id: 'id:0', toolUseId: 'id', source: 'files', kind: 'doc', title: 'creds', depth: 'full', level: 'ordinary', ref: alias, connector: 'Context' } as const
    expect((await readItemDetail(host, item, RULES, home)).text).toBeUndefined()
  }
})

test('Windows context loads once and keeps note text off disk', async () => {
  const home = 'C:/Users/Reader'
  const cwd = home + '/work/demo'
  const note = home + '/.claude/projects/demo/memory/MEMORY.md'
  const files = [note, cwd + '/Claude.md', home + '/.claude/CLAUDE.md']
  const fake = fakeDollar(Object.fromEntries(files.map(path => [path, { text: 'Fictional context body', mtimeMs: NOW }])))
  const host: EngineInterface = fake.$
  host.env.get = async name => name === 'USERPROFILE' ? home.replace(/\//g, '\\') : undefined
  host.session.info = async () => ({ platform: 'win32', transcriptPath: '', isHosted: false })
  host.session.cwd = async () => cwd
  const memoryFiles = files.flatMap(path => [{ path }, { path: path.replace(/\//g, '\\') }])
  host.session.usage = async () => ({ startedAt: NOW, context: { breakdown: { memoryFiles } } }) as never
  __taskTest.reset()
  try {
    await takeContextMemory(host, true, NOW)
    const items = __taskTest.view()!.sources.flatMap(source => source.items)
    expect(items.map(item => item.ref).sort()).toEqual(files.sort())
    expect(items.filter(item => item.source === 'files')).toHaveLength(2)
    expect((await readItemDetail(host, items.find(item => item.ref === note)!, RULES, home)).text).toContain('Fictional context body')
    const state = JSON.stringify([...fake.state.values()])
    expect(state).not.toContain('Fictional context body')
    expect(state).not.toContain(home)
  } finally {
    __taskTest.reset()
  }
})
