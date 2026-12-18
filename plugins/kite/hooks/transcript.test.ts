import { expect, test } from 'claude-code/testing'

import { readCards } from './cards'
import { __taskTest, itemOf, judgeBatch, RepoResolver, runTaskLoad } from './capture'
import { fakeDollar, LIVE, SESSION } from './fixtures/task-host'
import { HOME, NOW, REPO } from './fixtures/transcripts'

test('a spaced JSONL transcript rebuilds the same recordings', async () => {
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
    expect(JSON.stringify([...fake.state.values()])).not.toContain('Fictional rehearsal')
    expect([...fake.held.values()].filter(file => file.text.includes('Fictional rehearsal'))).toHaveLength(1)
  } finally {
    __taskTest.reset()
  }
})

test('a replayed disclosure leaves the earlier held row masked even after release', async () => {
  __taskTest.reset()
  const note = { id: 'n1', kind: 'fact', by: 'codex' }
  const pair = (id: string, name: string, fields: object) => [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input: {} }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: JSON.stringify({ notes: [{ ...note, ...fields }] }) }] } },
  ]
  const text = [
    ...pair('read', 'mcp__kite_memory__recall', { held: 'ask', action: 'summary', classes: ['health'], requestable: true }),
    ...pair('release', 'mcp__kite_memory__request_access', { action: 'share', text: 'Fictional appointment' }),
  ].map(row => JSON.stringify(row)).join('\n')
  const fake = fakeDollar({ [LIVE]: { text, mtimeMs: NOW } })
  await runTaskLoad(fake.$)
  expect(await readCards(fake.$, 'read')).toEqual([expect.objectContaining({ writer: 'Codex', held: 'Health' })])
  expect(JSON.stringify(await readCards(fake.$, 'read'))).not.toContain('Fictional appointment')
  expect(await readCards(fake.$, 'release')).toEqual([expect.objectContaining({ name: 'Fictional appointment' })])
  const state = JSON.stringify([...fake.state.values()])
  for (const label of ['Health', 'Codex', 'Fictional appointment']) expect(state).not.toContain(label)
  __taskTest.reset()
})
