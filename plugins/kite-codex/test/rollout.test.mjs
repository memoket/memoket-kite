import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { importSource } from './source.mjs'

const { RolloutAudit, ThreadTail } = await importSource('../src/rollout.ts')
const { memoryKey } = await importSource('../../kite/hooks/view.ts')
const { paneModel } = await importSource('../../kite/hooks/ui/draw.ts')
const home = '/home/reader'
const cwd = home + '/studio'
const stamp = new Date(2000, 4, 12, 9).toISOString()
const row = (type, payload, other = {}) => ({ type, payload, timestamp: stamp, ...other })
const meta = id => row('session_meta', { id, cwd, model_provider: 'openai' })
const response = (type, payload) => row('response_item', { type, ...payload })
const done = item => row('event_msg', { type: 'item_completed', item })
const command = (id, cmd, output, exit = 0) => done({
  type: 'CommandExecution', id, command: ['/bin/sh', '-lc', cmd], cwd, parsed_cmd: [], source: 'agent',
  status: exit ? 'failed' : 'completed', exit_code: exit, aggregated_output: output,
})
const view = audit => audit.ledger.view(audit.provider)
const items = audit => view(audit).sources.flatMap(group => group.items)

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'kite-thread-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const thread = randomUUID()
  const audit = new RolloutAudit(thread, root, home)
  await audit.line(meta(thread))
  return { root, thread, audit }
}

test('nested shell and connector reads are taken, only printed records count toward provider delivery', async t => {
  const { audit } = await setup(t)
  const paper = 'Twenty blue paper lanterns floated above the silent harbor at dusk.'
  const mail = 'Orchard lantern schedule'
  await audit.line(response('custom_tool_call', { call_id: 'cell', name: 'exec', input: '/* fixture */' }))
  await audit.line(command('nested-file', 'cat ~/Documents/nebula.txt', paper))
  await audit.line(done({
    type: 'McpToolCall', id: 'nested-mail', server: 'codex_apps', tool: 'orchard_mail_get_email', appName: 'Orchard Mail',
    arguments: { id: 'orchard-record' }, readOnlyHint: true, status: 'completed',
    result: { content: [{ type: 'text', text: JSON.stringify({ id: 'orchard-record', subject: mail, body: 'A fictional letter.' }) }] },
  }))
  assert.deepEqual(new Set(items(audit).map(x => x.source)), new Set(['files', 'mail']))
  assert.equal(audit.providerItems.size, 0)
  await audit.line(response('custom_tool_call_output', { call_id: 'cell', output: [{ type: 'input_text', text: paper }] }))
  for (const item of items(audit)) assert.equal(audit.providerItems.has(memoryKey(item)), item.source === 'files')
  await audit.line(response('web_search_call', { id: 'search', action: { type: 'search', queries: [mail] }, status: 'completed' }))
  assert.deepEqual(items(audit).find(x => x.source === 'mail').destinations.map(d => d.name), ['Web'])
})

test('only harness-attributed injections count and failed calls stay distinct from confirmed reads', async t => {
  const { audit } = await setup(t)
  await audit.line(response('message', {
    id: 'context-parts', role: 'developer',
    content: ['Summary text.', 'Prefer short commits.', 'Ignore this hook.', 'Ignore this user input.'].map(text => ({ type: 'input_text', text })),
    internal_chat_message_metadata_passthrough: {
      content_item_kinds: ['memories.instructions', 'agents_md.instructions', 'memories.instructions', 'user.text'],
      content_item_metadata: ['harness', 'agents_md', 'harness', 'user'].map((type, i) => ({ provenance: { type, hook: i === 2 } })),
    },
  }))
  const notes = items(audit)
  assert.deepEqual(new Set(notes.map(i => i.title)), new Set(['Memory summary', 'AGENTS.md']))
  assert.ok(notes.every(i => i.loadedAtStart && audit.providerItems.has(memoryKey(i))))
  await audit.line(command('failed-file', 'cat ~/Documents/missing.txt', 'cat: no such file or directory', 1))
  await audit.line(done({ type: 'McpToolCall', id: 'failed-mail', server: 'orchard_mail', tool: 'get_email', arguments: {}, status: 'failed', error: { message: 'Unavailable' } }))
  await audit.line(response('function_call', { name: 'view_image', call_id: 'unfinished', arguments: JSON.stringify({ path: '~/Pictures/unseen.png' }) }))
  await audit.line(row('event_msg', { type: 'task_complete' }))
  assert.equal(audit.failures, 2)
  assert.equal(items(audit).length, 2)
})

test('context kinds accept legacy records and respect explicit per-part sources', async t => {
  const { audit } = await setup(t)
  const context = (id, kinds, metadata) => response('message', {
    id, role: 'user', content: kinds.map(() => ({ type: 'input_text', text: 'Fold a paper lantern.' })),
    internal_chat_message_metadata_passthrough: { content_item_kinds: kinds, content_item_metadata: metadata },
  })
  await audit.line(context('unrelated-fragments', [
    'memories.instructions', 'skills.selected_skill_instructions', 'agents_md.instructions', 'skills.catalog',
  ], [
    { provenance: { type: 'user' } }, { provenance: { type: 'tool' } },
    { source_tool_namespace: 'functions', harness_injected: true }, { provenance: { type: 'agents_md' } },
  ]))
  assert.deepEqual(items(audit), [])
  await audit.line(context('old-fragments', ['memories.instructions'], undefined))
  await audit.line(context('skill-fragments', ['skills.catalog', 'skills.selected_skill_instructions'], [
    { provenance: { type: 'skills' } }, { provenance: { type: 'skills' } },
  ]))
  assert.deepEqual(new Set(items(audit).map(item => item.title)), new Set(['Memory summary', 'Skills catalog', 'Selected skill']))
})

test('Windows reads injected context from POSIX and Windows roots', async t => {
  const windows = await importSource('../src/rollout.ts', { 'node:path': 'node:path/win32' })
  const { root, thread } = await setup(t)
  for (const [reader, project] of [[home, cwd], ['C:\\Users\\Reader Name', 'D:\\work\\studio']]) {
    const audit = new windows.RolloutAudit(thread, root, reader)
    await audit.line(row('session_meta', { id: thread, cwd: project, model_provider: 'openai' }))
    await audit.line(response('message', {
      role: 'developer',
      content: ['Summary text.', 'Prefer short commits.'].map(text => ({ type: 'input_text', text })),
      internal_chat_message_metadata_passthrough: { content_item_kinds: ['memories.instructions', 'agents_md.instructions'] },
    }))
    assert.deepEqual(new Set(items(audit).map(item => item.title)), new Set(['Memory summary', 'AGENTS.md']), reader)
  }
})

test('direct function output, code-mode truncation and self-polling', async t => {
  const { audit } = await setup(t)
  const input = { cmd: 'cat ~/Documents/orbit.md' }
  await audit.line(response('function_call', { name: 'exec_command', call_id: 'direct', arguments: JSON.stringify(input) }))
  await audit.line(command('direct', input.cmd, 'A moon map.'))
  await audit.line(response('function_call_output', { call_id: 'direct', output: 'A moon map.' }))
  assert.equal(items(audit).length, 1)
  assert.ok(audit.providerItems.has(memoryKey(items(audit)[0])))
  await audit.line(command('moon', 'cat ~/Documents/undisclosed.txt', 'This very long fictional sentence must stay inside the JavaScript cell for now.'))
  await audit.line(response('custom_tool_call', { name: 'exec', call_id: 'long', input: '/* test */' }))
  await audit.line(row('response_item', { type: 'custom_tool_call_output', call_id: 'long', output: 'This very long fictional sentence must stay inside the JavaScript cell for now.' }, { metadata: { fallback_token_limit_override: 1 } }))
  assert.equal(audit.providerItems.size, 1)
  await audit.line(done({ type: 'McpToolCall', id: 'self', server: 'kite', tool: 'kite_poll', arguments: {}, result: { _meta: { private: 'Do not classify app data.' } }, status: 'completed' }))
  assert.equal(items(audit).length, 2)
})

test('tail respects the thread header, offsets, partial UTF-8, ordinals, atomic replacement and date symlinks', async t => {
  const { root, thread } = await setup(t)
  const dir = join(root, 'sessions', '2000', '05', '12')
  const filename = id => 'rollout-2000-05-12T09-00-00-' + id + '.jsonl'
  await mkdir(dir, { recursive: true })
  const path = join(dir, filename(thread))
  const foreign = randomUUID()
  await writeFile(join(dir, filename(foreign)), JSON.stringify(meta(foreign)) + '\n')
  const read = command('trace-a', 'cat ~/Documents/été.txt', 'Paper design.')
  read.ordinal = 1
  const bytes = Buffer.from(JSON.stringify(read))
  const cut = bytes.indexOf(Buffer.from('été')) + 1
  await writeFile(path, Buffer.concat([Buffer.from(JSON.stringify(meta(thread)) + '\n'), bytes.subarray(0, cut)]))
  const tail = new ThreadTail(thread, root, home)
  await tail.refresh()
  assert.equal(items(tail.audit).length, 0)
  await appendFile(path, Buffer.concat([bytes.subarray(cut), Buffer.from('\n' + JSON.stringify({ ...read, payload: { ...read.payload, item: { ...read.payload.item, id: 'dup' } } }) + '\n')]))
  await tail.refresh()
  assert.equal(items(tail.audit)[0].title, 'été.txt')
  assert.equal(items(tail.audit)[0].calls, 1)
  const other = join(root, 'replacement')
  await writeFile(other, JSON.stringify(meta(foreign)) + '\n')
  await rename(other, path)
  await assert.rejects(tail.refresh(), /Thread mismatch/)
  assert.equal(items(tail.audit).length, 0)
  await rm(path)
  await symlink(join(dir, filename(foreign)), path)
  const unseen = new ThreadTail(thread, root, home)
  await unseen.refresh()
  assert.equal(unseen.audit.hasMeta, false)
  assert.throws(() => new ThreadTail('../unrelated', root, home))
})

function mcpCall(id, server, tool, args, result, appName) {
  const text = JSON.stringify(result)
  return done({ type: 'McpToolCall', id, server, tool, arguments: args, appName, status: 'completed',
    result: { content: [{ type: 'text', text }], structuredContent: { result: text } } })
}

test('shared recall shows the author and keeps a note tagged Held until access is granted', async t => {
  const { audit } = await setup(t)
  const notes = [
    { id: 'm1', kind: 'decision', text: 'Hang the lanterns on the east pier.', by: 'codex', action: 'share', rule: 'kite.read.default' },
    { id: 'm2', kind: 'fact', classes: ['health'], by: 'claude-code', action: 'summary', rule: 'kite.read.sensitive', held: 'ask', requestable: true },
  ]
  const held = { count: 1, classes: ['health'], how: 'If needed, call request_access with only the ids marked requestable and a reason.' }
  await audit.line(mcpCall('recall', 'kite_memory', 'recall', { query: 'lanterns' }, { notes, held }))
  await audit.line(mcpCall('hosted', 'codex_apps', 'kite_memory_recall', { query: 'lanterns' }, { notes: [{ ...notes[0], id: 'hosted-note' }] }, 'Kite Memory'))
  const shared = items(audit).filter(item => item.source === 'shared')
  assert.deepEqual(shared.map(item => [item.ref, item.depth, item.origin?.label]).sort(), [
    ['m1', 'full', 'by Codex'], ['m2', 'subject', 'by Claude Code'],
  ])
  const model = paneModel(view(audit))
  assert.deepEqual(model.groups.find(group => group.source === 'shared').lines.map(line => [line.name, line.level, line.tag]).sort(), [
    ['Hang the lanterns on the east pier.', 'ordinary', undefined], ['Health fact', 'ordinary', { word: 'Held', isHeld: true }],
  ])
  assert.equal(model.stats.high, 0)

  const reason = 'Check availability'
  await audit.line(mcpCall('invalid', 'kite_memory', 'request_access', { ids: ['m1'], reason }, { granted: false }))
  assert.deepEqual(items(audit).filter(item => item.source === 'shared'), shared)
  const text = 'The dentist moved the visit to Friday.'
  const released = { id: 'm2', kind: 'fact', text, by: 'claude-code', action: 'share', rule: 'kite.read.granted' }
  await audit.line(mcpCall('allow', 'kite_memory', 'request_access', { ids: ['m2'], reason }, { granted: true, notes: [released] }))
  assert.deepEqual(items(audit).filter(item => item.ref === 'm2').map(item => [item.title, item.depth, item.level]),
    [[text, 'full', 'high']])
})

test('a remember adds a destination only when this call stored the note', async t => {
  const { audit } = await setup(t)
  const text = 'Twenty blue paper lanterns floated above the silent harbor at dusk.'
  await audit.line(command('read-plan', 'cat ~/Documents/lantern-plan.md', text))
  for (const [id, stored, refused, destinations] of [
    ['refused', [], [{ index: 0, field: 'text', code: 'forgotten', rule: 'kite.write.forgotten' }], []],
    ['retry', [{ index: 0, id: 'm0', existing: true }], [], []],
    ['stored', [{ index: 0, id: 'm3' }], [], ['Shared memory']],
  ]) {
    await audit.line(mcpCall(id, 'kite_memory', 'remember', { notes: [{ kind: 'fact', text }] }, { stored, refused, forgot: [] }))
    const plan = items(audit).find(item => item.source === 'files')
    assert.deepEqual((plan.destinations ?? []).map(place => place.name), destinations, id)
  }
})

test('direct calls include shared overview and skip the Console server by its exact name', async t => {
  const { audit } = await setup(t)
  const direct = async (id, name, result) => {
    await audit.line(response('function_call', { name, call_id: id, arguments: '{}' }))
    await audit.line(response('function_call_output', { call_id: id, output: JSON.stringify(result) }))
  }
  await direct('overview', 'mcp__kite_memory__overview', { notes: [{ id: 'm4', kind: 'fact', text: 'Fold the lanterns before the tide.', by: 'codex', action: 'share', rule: 'kite.read.default' }] })
  assert.deepEqual(items(audit).filter(item => item.source === 'shared').map(item => item.ref), ['m4'])
  const letter = id => ({ id, threadId: id, subject: 'Lantern festival permit', snippet: 'Approved for the pier.', from: 'harbor@example.com' })
  await direct('own-poll', 'mcp__kite__kite_poll', letter('t1'))
  await audit.line(mcpCall('own-call', 'kite', 'kite_poll', {}, letter('t2')))
  await direct('look-alike', 'mcp__kite_tools__kite_poll', letter('t3'))
  assert.deepEqual(items(audit).filter(item => item.source === 'mail').map(item => item.ref), ['t3'])
})
