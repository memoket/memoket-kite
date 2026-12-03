import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { importSource } from './source.mjs'

const { RolloutAudit, ThreadTail } = await importSource('../src/rollout.ts')
const { memoryKey } = await importSource('../../kite/hooks/view.ts')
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
  assert.equal(audit.incomplete, 1)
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
