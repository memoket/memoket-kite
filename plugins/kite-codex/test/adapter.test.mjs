import assert from 'node:assert/strict'
import test from 'node:test'
import { event, importSource } from './source.mjs'

const { hookCall } = await importSource('../src/adapter.ts')
const { agent } = await importSource('../../kite/hooks/fixtures/agent.ts')
const { memoryItems } = await importSource('../../kite/hooks/items.ts')
const { memoryNotice } = await importSource('../src/notices.ts')

const read = event('call', 'mcp__kite_memory__overview', {}, { structuredContent: agent.overview })

test('only completed calls to the local KITE tools qualify', () => {
  for (const [name, op] of Object.entries(agent.tools)) {
    const tool = 'mcp__kite_memory__' + name
    for (const prefix of ['', 'functions.']) {
      const call = hookCall({ ...read, tool_name: prefix + tool })
      assert.equal(call.tool, tool)
      assert.equal(call.op, op)
      assert.equal(call.text, JSON.stringify(agent.overview))
    }
    assert.equal(hookCall({ ...read, tool_name: 'mcp__codex_apps__kite_memory__' + name }), undefined)
  }
  for (const tool_name of [...agent.aliases, 'Bash', 'Read', 'web_search']) {
    assert.equal(hookCall({ ...read, tool_name, get tool_response() { assert.fail(tool_name) } }), undefined)
  }
  assert.equal(hookCall({ ...read, hook_event_name: 'PreToolUse' }), undefined)
  for (const key of ['tool_name', 'tool_use_id', 'tool_input', 'tool_response', 'cwd', 'session_id']) {
    assert.equal(hookCall({ ...read, [key]: undefined }), undefined, key)
  }
})

test('a structured overview includes distinct review rows and masks held titles', () => {
  const { tool, text } = hookCall(read)
  const notes = memoryItems(tool, text)
  assert.deepEqual(notes.map(item => [item.writer, item.title]), [
    ['Codex', 'Sprint goals'], ['codex', 'Launch moved up'], ['Claude Code', ''],
  ])
  assert.equal(memoryNotice(notes), 'KITE: 2 notes read (Sprint goals, Launch moved up). 1 held (1 Health).')
})

test('wrapped MCP results and text resources yield the same notice', () => {
  const result = JSON.stringify(agent.overview)
  const content = [
    { type: 'resource', resource: { text: result } },
    { type: 'resource', resource: { blob: 'opaque' } },
  ]
  for (const tool_response of [result, { output: result }, { structuredContent: { result } }, content, { content }]) {
    const { tool, text } = hookCall({ ...read, tool_response })
    assert.equal(memoryNotice(memoryItems(tool, text)), 'KITE: 2 notes read (Sprint goals, Launch moved up). 1 held (1 Health).')
  }
})

test('attachments retain their writer names and need an explicit audio kind for a waveform', () => {
  const notes = [
    { id: 'm1', by: 'codex', text: 'Check the schedule.' },
    { id: 'codex.~0123456789abcdef', by: 'codex', text: 'Meeting in the orchard.' },
    { id: 'claude-code.~0123456789abcdef', by: 'claude-code', classes: ['health'], kind: 'fact' },
    { id: 'calls.~0123456789abcdef', by: 'calls', text: 'Budget meeting.', kind: 'audio' },
  ]
  const { tool, text } = hookCall(event('query', 'mcp__kite_memory__query', {}, { structuredContent: { result: JSON.stringify({ notes }) } }))
  const items = memoryItems(tool, text)
  assert.deepEqual(items.map(item => item.writer), ['Codex', 'codex', 'claude-code', 'calls'])
  assert.deepEqual(items.filter(item => item.recording).map(item => item.writer), ['calls'])
})
