import { expect, mock, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'
import type { On } from 'claude-code'
import { agent } from '../fixtures/agent'
import { RED } from './card'

const SESSION = 'card-session-0001'
const PROMPT = { hasSurvey: false, isCollapsed: false, isWorking: true, maxRows: 10, bodyColumns: 90, scroll: { offset: 0, bodyRows: 9 }, view: {} } as const

function observation<T>() {
  let publish!: (value: T) => void
  const promise = new Promise<T>(resolve => { publish = resolve })
  return { publish, waitFor: () => promise }
}

type T = Parameters<TestBody>[0]

function world(on: On, answers: (tool: string, input: Record<string, unknown>) => string | Promise<string>) {
  const clock = mock.clock(on)
  const ids: string[] = []
  const writes: unknown[] = []
  const chips = new Map<string, unknown>()
  on('state.set', (_, e, next) => {
    writes.push(e)
    const { key, id, value } = e as unknown as { key: string; id: string; value: { value: unknown } }
    if (key === 'chip') chips.set(id, value.value)
    return next(e)
  })
  on('store.set', (_, e) => { writes.push(e); return { value: undefined } })
  on('fs.write', (_, e) => { writes.push(e); return { value: undefined } })
  on('session.id', () => ({ value: SESSION }))
  on('command.register', () => ({ value: { command: 'kite' } }))
  on('tool.call', async (_, e) => {
    ids.push(e.tool_use_id)
    const text = await answers(e.tool, e as unknown as Record<string, unknown>)
    return { result: { ok: true }, text, isReadOnly: true }
  })
  on('classic.Elicitation', () => ({}))
  on('classic.ElicitationResult', () => ({}))
  return { clock, ids, writes, chips }
}

function expectNothingTitled(w: ReturnType<typeof world>, words: string[]): void {
  for (const word of words) expect(JSON.stringify(w.writes)).not.toContain(word)
}

async function call($: T, w: ReturnType<typeof world>, input: Record<string, unknown>): Promise<string> {
  await $.tool.call(input as never)
  return w.ids.at(-1)!
}

async function question($: T, surface: 'desktop' | 'terminal' | 'vscode' | 'mobile' = 'desktop', props: { hasSurvey?: boolean; bodyColumns?: number } = {}) {
  return $.ui.mount({ plugin: 'kite', surface, component: 'AbovePrompt', requestId: 'question', props: { ...PROMPT, ...props } })
}

const RECALL = 'mcp__kite_memory__recall'
const ASK = 'mcp__kite_memory__request_access'
const NOTES = [
  { id: 'one', action: 'share', text: 'Sprint goals', by: 'claude-code' },
  { id: 'team.~1234567890abcdef', action: 'share', text: 'Launch moved up', by: 'Team sync' },
  { id: 'dinner.~1234567890abcdef', kind: 'recording', action: 'summary', by: 'Dinner with Mei', requestable: true, held: 'ask', classes: ['health'], title: 'HIDDEN TITLE', text: 'HIDDEN BODY' },
  { id: 'two', action: 'summary', by: 'codex', requestable: true, held: 'ask', classes: ['money'] },
  { id: 'three', action: 'summary', requestable: false, classes: ['legal'] },
]

function mountTool($: T, id: string, surface: 'desktop' | 'terminal') {
  return $.ui.mount({
    plugin: 'kite', surface, component: 'ToolUse', requestId: id,
    props: { tool_use_id: id, tool: RECALL, input: {}, isRunning: false, isErrored: false, isInterrupted: false },
  })
}

test('a read keeps the row and uses only disclosed fields for marks, masks, hover and terminal text', async ($, on) => {
  const answer = JSON.stringify({ notes: NOTES })
  const w = world(on, () => answer)
  expect((await $.tool.call({ tool: RECALL, query: 'launch' })).text).toBe(answer)
  const id = w.ids.at(-1)!
  expect(w.chips.get(id)).toEqual({ items: 5 })
  const ui = await mountTool($, id, 'desktop')
  const images = await ui.findAll({ type: 'Svg' })
  expect(images.map(image => image.props.alt)).toEqual(['Note', 'Note', 'Recording', 'Held', 'Note', 'Held', 'Note', 'Held'])
  expect(images[1]?.props.source).toContain('240ms ease-out 70ms')
  expect(images[2]?.props.source).toContain('320ms cubic-bezier(.3,.7,.3,1) 140ms')
  expect(images[3]?.props.source).toContain('280ms cubic-bezier(.3,.7,.3,1) 340ms')
  expect((await ui.find({ type: 'Text', text: /^Health$/ }))?.props.color).toBe(RED)
  expect(await ui.find({ type: 'Text', text: /HIDDEN/ })).toBeUndefined()
  const hover = (await ui.findAll({ type: 'Box' })).filter(b => b.props.display === 'none')
  expect(hover).toHaveLength(4)
  expect(await ui.find({ type: 'Text', text: 'Team sync' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Dinner with Mei' })).toBeDefined()
  await ui.unmount()
  const term = await mountTool($, id, 'terminal')
  expect(await term.find({ type: 'Svg' })).toBeUndefined()
  expect(await term.find({ type: 'Text', text: /^□ Sprint goals  □ Launch moved up  ■ Health  ■ Money  ■ Legal$/ })).toBeDefined()
  expect((await term.find({ type: 'Text', text: /^■ Money$/ }))?.props.color).toBe(RED)
  await term.unmount()
  expectNothingTitled(w, ['HIDDEN', 'Sprint goals', 'Team sync', 'Dinner with Mei', 'health'])
})

test('ordinary results stay dim and a call without notes adds nothing', async ($, on) => {
  const w = world(on, (_, input) => JSON.stringify({ notes: input.query === 'a' ? NOTES.slice(0, 1) : [] }))
  const id = await call($, w, { tool: RECALL, query: 'a' })
  const ui = await mountTool($, id, 'desktop')
  expect((await ui.find({ type: 'Text', text: 'Sprint goals' }))?.props.dimColor).toBe(true)
  expect((await ui.findAll({ type: 'Svg' })).map(svg => svg.props.alt)).toEqual(['Note'])
  await ui.unmount()
  await $.tool.call({ tool: RECALL, query: 'b' })
  await w.clock.settle()
  const empty = await mountTool($, w.ids.at(-1)!, 'desktop')
  expect(await empty.find({ type: 'Svg' })).toBeUndefined()
  expect(await empty.find({ type: 'Box', key: 'kite:m0' })).toBeUndefined()
  await empty.unmount()
})

function elicit($: T, reason: string, notes: Record<string, string[]>) {
  return $.classic.Elicitation({
    mcp_server_name: 'kite_memory', message: reason, session_id: SESSION,
    requested_schema: { properties: { answer: { 'x-kite-access': { reason, notes } } } },
  })
}

test('an access card matches a held KITE note from the review list', async ($, on) => {
  const answer = observation<string>()
  const waiting = observation<string>()
  const w = world(on, async (tool, input) => {
    if (tool === 'mcp__kite_memory__overview') return JSON.stringify(agent.overview)
    waiting.publish(String(input.reason))
    return answer.waitFor()
  })
  await call($, w, { tool: 'mcp__kite_memory__overview' })
  const { reason, notes } = agent.schema.properties.answer['x-kite-access']
  const current = $.tool.call({ tool: ASK, ids: Object.keys(notes), reason })
  await waiting.waitFor()
  const ui = await question($, 'desktop', { hasSurvey: true })
  try {
    await $.classic.Elicitation({ mcp_server_name: 'kite_memory', message: reason, session_id: SESSION, requested_schema: agent.schema })
    await w.clock.settle()
    expect((await ui.findAll({ type: 'Text' })).map(t => t.text)).toEqual(['Claude asks', reason, 'Claude Code', 'Health'])
  } finally {
    answer.publish(JSON.stringify({ granted: false }))
    await current
    await ui.unmount()
  }
})

test('only an identified question shows a card, until answered or dismissed', async ($, on) => {
  const waiting = observation<string>()
  const answer = observation<string>()
  const w = world(on, async (tool, input) => {
    if (tool === RECALL) return JSON.stringify({ notes: NOTES })
    waiting.publish(String(input.reason))
    return answer.waitFor()
  })
  await call($, w, { tool: RECALL, query: 'launch' })
  const old = $.tool.call({ tool: ASK, ids: ['two'], reason: 'Plan the budget' })
  await waiting.waitFor()
  const id = NOTES[2]!.id
  const current = $.tool.call({ tool: ASK, ids: [id], reason: 'Plan the week' })
  await waiting.waitFor()
  const ui = await question($, 'desktop', { hasSurvey: true })
  const words = async () => {
    await w.clock.settle()
    return (await ui.findAll({ type: 'Text' })).map(t => t.text)
  }
  try {
    expect(await words()).toEqual([])
    await elicit($, 'Plan the week', { [id]: ['health'] })
    expect(await words()).toEqual(['Claude asks', 'Plan the week', 'Dinner with Mei', 'Health'])
    await $.classic.ElicitationResult({ mcp_server_name: 'kite_memory', session_id: SESSION, action: 'cancel' })
    expect(await words()).toEqual([])
    await elicit($, 'Plan the budget', { two: ['money'] })
    expect(await words()).toEqual(['Claude asks', 'Plan the budget', 'Codex', 'Money'])
    await ui.unmount()
    const dismissed = await question($)
    expect(await dismissed.findAll({ type: 'Text' })).toEqual([])
    await dismissed.unmount()
    const unrelated = await question($, 'desktop', { hasSurvey: true })
    expect(await unrelated.findAll({ type: 'Text' })).toEqual([])
    await unrelated.unmount()
  } finally {
    answer.publish('{"granted":false}')
    await Promise.all([old, current])
  }
  expectNothingTitled(w, ['Dinner with Mei', 'HIDDEN', 'Plan the week'])
})

test('a mixed access request shows only the classes the server still asks about', async ($, on) => {
  const waiting = observation<boolean>()
  const answer = observation<string>()
  const notes = ['health', 'health', 'salary'].map((label, i) => ({
    id: 'n' + i, action: 'summary', by: 'cursor', requestable: true, held: 'ask', classes: [label],
  }))
  const w = world(on, async (tool, input) => {
    if (tool === RECALL) return JSON.stringify({ notes })
    if (input.reason === 'Check availability') return JSON.stringify({
      granted: true, notes: [{ id: 'n0', action: 'share', rule: 'kite.read.once', text: 'My dentist is Dana.', by: 'cursor' }],
    })
    waiting.publish(true)
    return answer.waitFor()
  })
  await call($, w, { tool: RECALL, query: 'cursor' })
  await call($, w, { tool: ASK, ids: ['n0'], reason: 'Check availability' })
  const pending = $.tool.call({ tool: ASK, ids: ['n1', 'n2'], reason: 'Plan a visit' })
  await waiting.waitFor()
  await elicit($, 'Plan a visit', { n2: ['salary'] })
  const ui = await question($, 'desktop', { hasSurvey: true })
  try {
    expect((await ui.findAll({ type: 'Text' })).map(t => t.text)).toEqual(['Claude asks', 'Plan a visit', 'cursor', 'Salary'])
  } finally {
    answer.publish('{"granted":false}')
    await pending
  }
  await w.clock.settle()
  expect(await ui.find({ type: 'Text', text: 'Claude asks' })).toBeUndefined()
  await ui.unmount()
})

test('a pending access call cannot identify a survey without matching question details', async ($, on) => {
  const waiting = observation<boolean>()
  const answer = observation<string>()
  const w = world(on, async tool => {
    if (tool === RECALL) return JSON.stringify({ notes: NOTES })
    waiting.publish(true)
    return answer.waitFor()
  })
  await call($, w, { tool: RECALL, query: 'budget' })
  const pending = $.tool.call({ tool: ASK, ids: ['two'], reason: 'Plan the week' })
  await waiting.waitFor()
  try {
    const quiet = await question($)
    expect(await quiet.findAll({ type: 'Text' })).toEqual([])
    await quiet.unmount()
    const ui = await question($, 'desktop', { hasSurvey: true })
    await $.classic.Elicitation({ mcp_server_name: 'kite_memory', session_id: SESSION, message: 'Plan the week' })
    await elicit($, 'Plan the week', { another: ['money'] })
    await elicit($, 'Different reason', { two: ['money'] })
    await w.clock.settle()
    expect(await ui.findAll({ type: 'Text' })).toEqual([])
    await ui.unmount()
  } finally {
    answer.publish('{"granted":false,"how":"declined earlier in this session"}')
    await pending
  }
})

test('a resumed tool row can recover its KITE notes without loading unrelated results', async ($, on) => {
  const w = world(on, () => '')
  on('session.messages', () => ({ value: [{ role: 'assistant', text: '', toolUses: [
    { tool: RECALL, input: {}, tool_use_id: 'saved', text: JSON.stringify({ notes: NOTES }) },
    { tool: 'mcp__kite__recall', input: {}, tool_use_id: 'other', text: JSON.stringify({ notes: NOTES }) },
  ] }] }) as never)
  const saved = await mountTool($, 'saved', 'terminal')
  expect(await saved.find({ type: 'Text', text: /Sprint goals/ })).toBeDefined()
  await saved.unmount()
  const other = await mountTool($, 'other', 'terminal')
  expect(await other.findAll({ type: 'Svg' })).toEqual([])
  expect(await other.find({ type: 'Text', text: /Sprint goals/ })).toBeUndefined()
  await other.unmount()
  expect(w.writes).toHaveLength(0)
})

test('calls outside KITE do not load history, touch files or write plugin state', async ($, on) => {
  const w = world(on, () => JSON.stringify(agent.overview))
  const reads: string[] = []
  on('session.messages', () => { reads.push('history'); return { value: [] } as never })
  on('fs.read', (_, e) => { reads.push(e.path); return { deny: 'unexpected read' } })
  on('process.run', (_, e) => { reads.push(e.argv[0]!); return { deny: 'unexpected process' } })
  for (const tool of ['Read', 'Bash', 'WebFetch', ...agent.aliases]) await call($, w, { tool })
  await w.clock.settle()
  expect([reads, w.writes]).toEqual([[], []])
})
