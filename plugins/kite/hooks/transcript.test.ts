import { expect, test } from 'claude-code/testing'

import { __taskTest, itemOf, judgeBatch, readItemDetail, RepoResolver, runTaskLoad } from './capture'
import type { DetailDollar } from './capture'
import { mergeRules, RULES } from './rules'
import { fakeDollar, LIVE, SESSION } from './fixtures/task-host'
import { HOME, NOW, REPO } from './fixtures/transcripts'
import { readPreview, readToolInput } from './transcript'

test('a spaced JSONL transcript rebuilds the same recordings and reads their details', async () => {
  const tool = 'mcp__fictional-recorder__search_recordings'
  const id = 'toolu_recordings'
  const input = { query: 'practice' }
  const records = Array.from({ length: 17 }, (_, i) => ({
    conversation_id: `practice-${i}`,
    title: `Fictional rehearsal ${i}`,
    summary: 'Practice notes',
  }))
  const text = JSON.stringify({ result: { error: null, items: records }, took_ms: 1, tool: 'search_recordings' })
  const lines = [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id, name: tool, input }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: text }] }, toolUseResult: text },
  ].map(record => JSON.stringify(record, null, 1).replace(/\n\s*/g, ' '))
  const fake = fakeDollar({ [LIVE]: { text: lines.join('\n'), mtimeMs: NOW } }, async () => [])
  const live = await judgeBatch(
    [itemOf({ tool, tool_use_id: id, ...input }, { result: text, text, isReadOnly: true }, 0)],
    { sessionId: SESSION, home: HOME, cwd: REPO, salt: 'fixture', transcriptPath: LIVE },
    new RepoResolver(async () => false),
    undefined,
  )
  expect(live.takes[0]?.items).toHaveLength(17)

  __taskTest.reset()
  try {
    await runTaskLoad(fake.$)
    const rebuilt = __taskTest.hold()?.calls.get(id)
    expect(rebuilt).toEqual(live.takes[0]?.items)
    const detail = await readItemDetail(fake.$, rebuilt![16]!)
    expect(detail.fields).toEqual([{ name: 'summary', value: 'Practice notes' }])
    expect(await readToolInput(fake.$, LIVE, id)).toEqual(input)
    expect(await readPreview(fake.$, LIVE, id)).toContain(records[0]!.title)
    expect(JSON.stringify([...fake.state.values()])).not.toContain('Fictional rehearsal')
    expect([...fake.held.values()].filter(file => file.text.includes('Fictional rehearsal'))).toHaveLength(1)
  } finally {
    __taskTest.reset()
  }
})

test('a mixed read opens just its own masked disk file, reads up to 40 lines, and never uses disk body for a name', async () => {
  const path = HOME + '/.claude/projects/demo/memory/after-show.md'
  const text = ['---', 'name: Show plan', 'description: Stored API_KEY=fictional-header-value', '---', 'Meet at the green door.', 'API_KEY=fictional-body-value', ...Array.from({ length: 45 }, (_, i) => 'Row ' + i)].join('\n')
  const fake = fakeDollar({ [path]: { text, mtimeMs: NOW } })
  const note = { id: 'cat:0', toolUseId: 'cat', tool: 'Bash', connector: 'Bash', source: 'memory', kind: 'note', depth: 'full', title: 'After show', level: 'private', ref: path, isMixed: true, origin: { label: 'by Claude' } } as const
  const detail = await readItemDetail(fake.$, note)
  expect(detail).toMatchObject({ fields: [], caption: 'as on disk now', location: 'by Claude, Stored API_KEY=••••••••' })
  expect(detail.text?.split('\n')).toHaveLength(36)
  expect(detail.text).toContain('Meet at the green door.')
  for (const absent of ['fictional-header-value', 'fictional-body-value', 'name: Show plan', 'Row 35']) expect(JSON.stringify(detail)).not.toContain(absent)
  const named = await readItemDetail(fake.$, { ...note, depth: 'name' })
  expect(named).toMatchObject({ caption: 'Name only', location: detail.location, text: 'Only its name' })
  fake.held.delete(path)
  expect((await readItemDetail(fake.$, note)).text).toBeUndefined()
  expect(fake.state.size).toBe(0)
  expect(fake.held.size).toBe(0)
})

test('the disk preview follows the configured key-file rules for resolved links', async () => {
  const alias = HOME + '/Documents/display-note.md'
  const target = HOME + '/Documents/preview-private/credential-list'
  const rules = mergeRules(RULES, { secretFiles: [{ id: 'secret.file.custom', glob: '~/Documents/preview-private/*' }] })
  const fake = fakeDollar({
    [alias]: { text: 'link', mtimeMs: NOW },
    [target]: { text: 'PRIVATE TEST SENTINEL', mtimeMs: NOW },
  })
  const host = fake.$ as DetailDollar
  const stat = host.fs.stat
  host.fs.stat = async (path, options) => path === alias
    ? { kind: 'file', size: 21, mtimeMs: NOW, isLink: true, realPath: target }
    : stat(path, options)
  const item = { id: 'cat:0', toolUseId: 'cat', tool: 'Bash', connector: 'Bash', source: 'files', kind: 'doc', depth: 'full', title: 'Display note', level: 'ordinary', ref: alias, isMixed: true } as const
  expect((await readItemDetail(host, item, rules, HOME)).text).toBeUndefined()
})
