import { expect, test } from 'claude-code/testing'

import { agent } from './fixtures/agent'
import { cardNotes } from './cards'
import { memoryItems, sharedMemoryOp } from './items'

const SHARED = 'mcp__kite_memory__'
const wholeNote = {
  id: 'n1', kind: 'decision', text: 'Ship the lantern release on Friday.\nReview the docs first.', topics: ['release'],
  source: 'file:docs/plan.md', project: 'harbor', scope: 'project', by: 'codex', at: '2025-02-07T08:12:00Z',
  action: 'share', rule: 'kite.read.default',
}
const heldNote = {
  id: 'n2', kind: 'fact', classes: ['health'], project: 'orchard', by: 'claude-code', at: '2025-02-06T09:00:00Z',
  action: 'summary', rule: 'kite.read.sensitive', held: 'ask', requestable: true,
}
const viaSdk = (answer: object) => ({ result: JSON.stringify(answer) })

const itemsOf = (name: string, result: object) => memoryItems(SHARED + name, JSON.stringify(result))

test('only the local server supplies KITE notes', () => {
  for (const [name, operation] of Object.entries(agent.tools)) {
    expect(sharedMemoryOp(SHARED + name)).toBe(operation)
    expect(sharedMemoryOp('mcp__codex_apps__kite_memory__' + name)).toBeUndefined()
  }
  for (const tool of agent.aliases) expect(memoryItems(tool, JSON.stringify(agent.overview))).toEqual([])
  expect(itemsOf('overview', agent.overview).map(item => [item.writer, item.title])).toEqual([
    ['Codex', 'Sprint goals'], ['codex', 'Launch moved up'], ['Claude Code', ''],
  ])
})

for (const name of ['recall', 'overview']) {
  test(`${name} shows whole notes and held summaries with the disclosed writer and classes`, () => {
    const response = {
      notes: [wholeNote, heldNote],
      held: { count: 1, classes: ['health'], how: 'If needed, call request_access with only the ids marked requestable and a reason.' },
    }
    const answer = name === 'overview' ? viaSdk(response) : response
    const items = itemsOf(name, answer)
    expect(items).toHaveLength(2)
    expect(items[0]).toMatchObject({
      source: 'shared', kind: 'note', title: 'Ship the lantern release on Friday.', depth: 'full', level: 'ordinary',
      ref: 'n1', writer: 'Codex',
    })
    expect(items[1]).toMatchObject({ title: '', depth: 'subject', level: 'ordinary', ref: 'n2', writer: 'Claude Code', classes: ['health'], requestable: true })
  })
}

test('request_access shows only the notes released by the person', () => {
  expect(itemsOf('request_access', { granted: false })).toEqual([])
  const note = { ...wholeNote, id: 'n2', text: 'Dr Chen moved the follow-up to Friday.', rule: 'kite.read.once' }
  const answer = viaSdk({ granted: true, notes: [note] })
  const item = itemsOf('request_access', answer)[0]
  expect(item).toMatchObject({ source: 'shared', depth: 'full', ref: 'n2', level: 'high', reason: 'health' })
})

test('an overview\'s notes due for review are listed and judged like its newest notes, each note once', () => {
  const due = { ...wholeNote, id: 'n0', text: 'Dr Chen moved the follow-up to Friday.', at: '2024-11-02T08:00:00Z' }
  const response = { notes: [wholeNote], review: { count: 3, notes: [due, wholeNote, heldNote] } }
  for (const answer of [response, viaSdk(response)]) {
    const items = itemsOf('overview', answer)
    expect(items.map(item => [item.ref, item.depth, item.level, item.reason])).toEqual([
      ['n1', 'full', 'ordinary', undefined],
      ['n0', 'full', 'high', 'health'],
      ['n2', 'subject', 'ordinary', undefined],
    ])
  }
})

test('a whole note keeps its writer and is judged by its text, source and topics', () => {
  const notes = [
    { ...wholeNote, text: 'Dr Chen moved the follow-up to Friday.' },
    { ...wholeNote, id: 'n2', source: 'clinic' },
    { ...wholeNote, id: 'n3', topics: ['clinic'] },
    { ...wholeNote, id: 'n4', by: 'kite' },
  ]
  const items = itemsOf('recall', { notes })
  expect(items.map(item => [item.level, item.reason])).toEqual([['high', 'health'], ['high', 'health'], ['high', 'health'], ['ordinary', undefined]])
  expect(items[3]!.writer).toBe('kite')
})

test('held cards keep custom class names that overlap handoff labels', () => {
  const classes = ['colleague_private', 'personal', 'mail_full', 'key', 'others_words', 'about_you']
  const [note] = cardNotes([{ source: 'shared', title: '', kind: 'note', depth: 'subject', level: 'ordinary', classes }])
  expect(note?.held).toBe('colleague_private, Personal, mail_full, key, others_words, about_you')
})
