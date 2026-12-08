import { expect, mock, test } from 'claude-code/testing'

import { RepoResolver, __taskTest, itemOf, judgeBatch, runTaskLoad } from './capture'
import { fakeDollar, LIVE, SESSION } from './fixtures/task-host'
import { HOME, NOW, REPO } from './fixtures/transcripts'

const SERVER = '7b11b331-test'
const ID = 'toolu_calendar_fixture'
const RESULT = { items: [{ id: 'event-one', title: 'Fictional design review' }] }
const text = JSON.stringify(RESULT)

function transcript(tool: string, id = ID, content = text, failed = false): string {
  const use = { type: 'tool_use', name: tool, id, input: {} }
  const result = { type: 'tool_result', tool_use_id: id, content, is_error: failed }
  return [
    { type: 'assistant', timestamp: new Date(NOW).toISOString(), message: { content: [use] } },
    { type: 'user', message: { content: [result] } },
  ].map(line => JSON.stringify(line)).join('\n') + '\n'
}

test('a generic tool on an opaque server rebuilds the live items when its advertised tools arrive late', async (_, on) => {
  __taskTest.reset()
  const tool = `mcp__${SERVER}__list_recent`
  const names = ['list_recent', 'list_events']
  const live = await judgeBatch(
    [itemOf({ tool, tool_use_id: ID }, { result: RESULT, text, isReadOnly: true }, NOW)],
    { sessionId: SESSION, cwd: REPO, home: HOME, salt: 'fixture', transcriptPath: LIVE, serverTools: () => names },
    new RepoResolver(async () => false), undefined,
  )
  const expected = live.takes[0]?.items
  expect(expected?.map(item => [item.source, item.title])).toEqual([['calendar', RESULT.items[0]!.title]])

  const clock = mock.clock(on, { now: NOW })
  const fake = fakeDollar({ [LIVE]: { text: transcript(tool), mtimeMs: NOW } }, async () => {
    await clock.sleep(25)
    return names.map(name => ({ name: `mcp__${SERVER}__${name}`, mcp: true, description: '' }))
  })
  const loading = runTaskLoad(fake.$)
  await clock.settle()
  await clock.advance(25)
  await loading
  expect(__taskTest.hold()?.calls.get(ID)).toEqual(expected)
  expect(__taskTest.view()?.counts.items).toBe(1)
  expect(JSON.stringify([...fake.state.values()])).not.toContain(RESULT.items[0]!.title)
})

test('code, failed and empty reads allow a known calendar tool to rebuild while the catalog is pending', async (_, on) => {
  __taskTest.reset()
  const generic = `mcp__${SERVER}__list_recent`
  const read = transcript('mcp__github__list_repositories', 'code', '{"repositories":[{"id":"repo-one","name":"fixture"}]}')
    + transcript(generic, 'failure', 'Fictional error', true)
    + transcript(generic, 'blank', ' ')
    + transcript(generic, 'empty-list', '{"items":[]}')
    + transcript(`mcp__${SERVER}__list_events`)
  const clock = mock.clock(on, { now: NOW })
  const fake = fakeDollar({ [LIVE]: { text: read, mtimeMs: NOW } }, () => new Promise<never>(() => {}))
  const loading = runTaskLoad(fake.$)
  await clock.settle()
  expect(__taskTest.view()?.sources.map(source => [source.source, source.items.length])).toEqual([['calendar', 1]])
  await loading
})
