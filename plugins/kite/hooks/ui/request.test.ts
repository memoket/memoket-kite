import { fixtureUuid } from '../fixtures/ids'
import { expect, test } from 'claude-code/testing'
import type { MemoryItem } from '../model'
import { MASK } from '../secrets'
import { rawRequestOf, whyOf } from './request'

const note: MemoryItem = { id: 't:0', source: 'memory', kind: 'note', title: 'Iris', depth: 'full', level: 'private', toolUseId: 't' }

test('why preserves the recorded Bash and Agent descriptions, including an ordinary imperative verb', () => {
  for (const tool of ['Bash', 'Task', 'Agent']) {
    expect(whyOf({ ...note, tool }, { description: 'Find the watering day for the volunteer rota' })).toBe('Find the watering day for the volunteer rota')
  }
  const item = { ...note, tool: 'Bash' }
  expect(whyOf(item, { command: 'cat /private/notes.md', description: 'cat /private/notes.md' })).toBe('Opened a memory note')
  expect(whyOf(item, { command: 'rg -g "*.txt" -e "garden rota" ~/Documents' })).toBe('Searched files for "garden rota"')
  expect(whyOf(item, { command: 'rg --files', description: 'mcp__uuid__operation' })).toBe('Opened a memory note')
  expect(whyOf({ ...note, tool: 'Grep' }, { pattern: 'iris' })).toBe('Searched files for "iris"')
})

test('why gives a search query and a readable connector name, including an opaque server', () => {
  const meeting: MemoryItem = { ...note, source: 'meetings', kind: 'recording', connector: 'memoket', tool: 'mcp__memoket__search_conversations' }
  expect(whyOf(meeting, { query: 'renewal' })).toBe('Searched Memoket for "renewal"')
  expect(whyOf({ ...meeting, connector: fixtureUuid(1) }, { query: '/private/data' })).toBe('Searched Meetings')
  expect(whyOf({ ...note, tool: 'Glob', depth: 'name' })).toBe('Listed a folder')
  expect(whyOf({ ...note, tool: 'WebFetch' })).toBe('Fetched a web page')
})

test('the optional raw block includes its tool within the 300 character limit and masks before clipping', () => {
  const item = { ...note, tool: 'mcp__claude_ai_Gmail__get_thread' }
  const result = rawRequestOf(item, { options: { clientSecret: 'sample', nested: { password: 'x' } }, query: 'a'.repeat(500) })
  expect(result?.startsWith('Gmail.get_thread\noptions ')).toBe(true)
  expect(result?.length).toBe(300)
  expect(result?.endsWith('…')).toBe(true)
  expect(result).toContain(MASK)
  expect(result?.includes('sample') || result?.includes('"x"')).toBe(false)
  const headers = rawRequestOf(item, { headers: [{ name: 'Authorization', value: 'sample' }], accessCode: 1234 })
  expect(headers?.includes('sample') || headers?.includes('1234')).toBe(false)
  expect(rawRequestOf(item, { date: '2026-11-26T14:30:00Z' })?.includes('2026-11-26')).toBe(false)
})
