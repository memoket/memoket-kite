import { expect, test } from 'claude-code/testing'

import { toolSecrets } from './fixtures/tool-secrets'
import { writeResult } from './writes'

const lines = (tool: string, result: object) => writeResult('mcp__kite_memory__' + tool, JSON.stringify(result))?.lines

test('a revision can merge or reuse a note and never follows a suggestion', () => {
  const stored = [
    { index: 0, id: 'a', existing: true, merged: true, superseded: 2 },
    { index: 1, id: 'b', existing: true, superseded: 1 },
    { index: 2, id: 'c', may_supersede: ['HintCanary'] },
  ]
  expect(lines('remember', { stored, refused: [], superseded: ['a1', 'a2', 'b1'] })).toEqual([
    { name: 'Merged and superseded 2 older notes' }, { name: 'Superseded an older note' }, { name: 'New note' },
  ])
})

test('stored titles show only a short first line and never use draft bodies or withheld titles', () => {
  const key = toolSecrets.mask.find(([, parts]) => parts[0] === 'ghp_')![1].join('')
  const stored = [
    { id: 'a', title: '  Ship\tFriday\r\nBodyCanary', text: 'DraftCanary', existing: true },
    { id: 'b', title: 'A'.repeat(90), merged: true },
    { id: 'c', title: 'New schedule', superseded: 2, merged: true },
    { id: 'd', title: 'HeldCanary', held: 'ask' },
    { id: 'e', title: 'SummaryCanary', action: 'summary' },
    { id: 'f', title: 'A'.repeat(72) + ' ' + key },
    { id: 'g', title: '4539 1488 0343 6467' },
    { id: 'i', title: '\x1b[31mAPI_KEY\x1b[0m=Rose942!' },
    { id: 'h', title: 'Milestones', may_supersede: ['HintCanary'] },
  ]
  expect(lines('remember', { stored, refused: [] })).toEqual([
    { name: 'Ship Friday', status: 'already stored' },
    { name: 'A'.repeat(79) + '…', status: 'merged' },
    { name: 'New schedule', status: 'superseded' },
    { name: 'New note' }, { name: 'New note' }, { name: 'New note' }, { name: 'New note' },
    { name: 'New note' }, { name: 'Milestones', status: 'new' },
  ])
})

test('older results show only reported counts and unambiguous revisions', () => {
  expect(lines('remember', { stored: [{ id: 'n1' }], refused: [], superseded: ['n0'] })).toEqual([
    { name: 'Superseded an older note' },
  ])
  expect(lines('remember_conversation', { screened: { values: 0, private_sentences: 0 } })).toEqual([
    { name: '0 values replaced by placeholders' }, { name: '0 sentences kept locally' },
  ])
})

test('only generated keychain names pass through write labels', () => {
  const key = toolSecrets.mask.find(([, parts]) => parts[0] === 'ghp_')![1].join('')
  for (const bad of ['PrivateCanary', key + '-token-ab12', '4539148803436467-password-ab12', 'codex-pin-0000\nHeldCanary']) {
    const placeholders = ['codex-token-baba', 'claude-code-private-key-ab12', bad]
    const stored = [{ id: 'StoredCanary', index: 0, placeholders }]
    const refused = [{ index: 1, code: 'CodeCanary', notice: 'NoticeCanary', placeholders }]
    expect(lines('remember', { stored, refused })).toEqual([
      { name: 'New note · Keychain (codex-token-baba, claude-code-private-key-ab12)' }, { held: 'Draft refused' },
    ])
  }
})

test('unavailable write targets contribute counts without identifiers or guidance', () => {
  const not_found = ['MissingCanary']
  expect(lines('remember', { stored: [], refused: [], not_found })).toEqual([{ held: '1 target not found' }])
  expect(lines('forget', { forgot: [], not_found, read_only: ['AttachedCanary'], guidance: 'GuidanceCanary' })).toEqual([
    { name: '0 notes removed' }, { name: "0 of the agent's sources withdrawn" }, { held: '1 read-only' }, { held: '1 not found' },
  ])
})

test('invalid write results and other servers cannot supply labels', () => {
  const stored = [{ index: 0, id: 'a' }]
  expect(writeResult('mcp__kite__remember', JSON.stringify({ stored, refused: [] }))).toBeUndefined()
  expect(writeResult('mcp__kite_memory__remember', '<persisted-output>' + JSON.stringify({ stored, refused: [] }))).toBeUndefined()
  expect(lines('remember', { stored, refused: ['Canary'] })).toBeUndefined()
  for (const values of ['PrivateCanary', -1, 0.5, null]) {
    expect(lines('remember_conversation', { screened: { values, private_sentences: 0 } })).toBeUndefined()
  }
  expect(lines('forget', { forgot: 'Canary' })).toBeUndefined()
})
