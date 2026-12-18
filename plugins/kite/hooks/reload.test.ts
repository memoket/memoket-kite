import { expect, mock, test } from 'claude-code/testing'

import { __taskTest, __test as queueTest, ensureTaskLoaded, noteMessage, runTaskLoad } from './capture'
import { fakeDollar, LIVE, SESSION } from './fixtures/task-host'
import { NOW, REPO } from './fixtures/transcripts'

function meetingCall(id: string, title: string): string {
  const use = { type: 'tool_use', id, name: 'mcp__memoket-prod__list_conversations', input: {} }
  const result = { type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: JSON.stringify({ items: [{ id, title }] }) }] }
  return [
    { type: 'assistant', message: { content: [use] } },
    { type: 'user', message: { content: [result] } },
  ].map(record => JSON.stringify(record)).join('\n') + '\n'
}

const meeting = meetingCall('example-call', 'Fictional workshop')

test('the host can provide the transcript path after the first load', async () => {
  __taskTest.reset()
  const fake = fakeDollar({ [LIVE]: { text: meeting, mtimeMs: NOW } })
  const host: Parameters<typeof runTaskLoad>[0] = fake.$
  await runTaskLoad({
    ...host,
    session: { ...host.session, info: async () => ({ ...await host.session.info(), transcriptPath: '' }) },
  })
  expect(__taskTest.view()?.status).toBe('empty')
  await runTaskLoad(host)
  expect(__taskTest.view()?.sources[0]?.items[0]?.title).toBe('Fictional workshop')
})

test('a startup check before the transcript exists recovers its meeting on the next live prompt', async () => {
  __taskTest.reset()
  queueTest.reset()
  const fake = fakeDollar({})
  await runTaskLoad(fake.$)
  expect(__taskTest.view()?.status).toBe('empty')

  fake.held.set(LIVE, { text: meeting, mtimeMs: NOW })
  noteMessage(fake.$, 'Review the workshop')
  await fake.waitForTask(task => task.items > 0)
  expect(__taskTest.view()?.sources[0]?.items.map(item => item.title)).toEqual(['Fictional workshop'])
})

test('a zero-byte transcript remains eligible for a load until the first populated read', async () => {
  __taskTest.reset()
  const fake = fakeDollar({ [LIVE]: { text: '', mtimeMs: NOW } })
  await runTaskLoad(fake.$)
  expect(__taskTest.view()?.status).toBe('empty')

  fake.held.set(LIVE, { text: meeting, mtimeMs: NOW })
  await runTaskLoad(fake.$)
  expect(__taskTest.view()?.sources[0]?.items.map(item => item.title)).toEqual(['Fictional workshop'])

  fake.held.set(LIVE, { text: meeting + meetingCall('later-call', 'Fictional interview'), mtimeMs: NOW })
  await runTaskLoad(fake.$)
  expect(__taskTest.view()?.counts.items).toBe(1)
})

test('opening an old session reads it back with no tool call: a client attaching asks for the load', async (_, on) => {
  __taskTest.reset()
  queueTest.reset()
  const clock = mock.clock(on, { now: NOW })
  const fake = fakeDollar({})
  await runTaskLoad(fake.$)
  expect(__taskTest.view()?.status).toBe('empty')

  fake.held.set(LIVE, { text: meeting, mtimeMs: NOW })
  ensureTaskLoaded(fake.$)
  await fake.waitForTask(task => task.items > 0)
  expect(__taskTest.view()?.sources[0]?.items.map(item => item.title)).toEqual(['Fictional workshop'])
  // Done: asking again reads nothing more.
  ensureTaskLoaded(fake.$)
  await clock.settle()
  expect(__taskTest.view()?.counts.items).toBe(1)
})

test('a reload keeps send hosts and note titles out of host state', async () => {
  __taskTest.reset()
  const at = (s: number): string => new Date(NOW + s * 1000).toISOString()
  const base = { sessionId: SESSION, cwd: REPO }
  const pair = (s: number, id: string, name: string, input: object, content: string): object[] => [
    { ...base, type: 'assistant', timestamp: at(s), message: { content: [{ type: 'tool_use', id, name, input }] } },
    { ...base, type: 'user', timestamp: at(s + 1), message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } },
  ]
  const lines = [
    ...pair(1, 'list', 'mcp__memoket-prod__list_conversations', {}, JSON.stringify({ items: [{ id: 'list', title: 'Fictional workshop' }] })),
    ...pair(3, 'post', 'Bash', { command: 'curl -X POST https://Hooks.Example.NET:8443/in -d "Fictional workshop"' }, 'ok'),
    ...pair(5, 'search', 'WebSearch', { query: 'Fictional workshop' }, 'ok'),
    ...pair(7, 'push', 'Bash', { command: 'git push origin main' }, 'ok'),
  ]
  const fake = fakeDollar({ [LIVE]: { text: lines.map(line => JSON.stringify(line)).join('\n') + '\n', mtimeMs: NOW } })
  await runTaskLoad(fake.$)
  expect(__taskTest.view()?.sources[0]?.items[0]?.title).toBe('Fictional workshop')
  const state = JSON.stringify([...fake.state.values()]).toLowerCase()
  for (const marker of ['hooks.example.net', 'fictional workshop']) expect(state).not.toContain(marker)
  __taskTest.reset()
})
