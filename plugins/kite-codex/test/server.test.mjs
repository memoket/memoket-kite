import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const plugin = fileURLToPath(new URL('..', import.meta.url))
const uri = 'ui://kite/pane.html'

test('shipped stdio server serves the resource, binds one thread and sends the view only to its app', async t => {
  const home = await mkdtemp(join(tmpdir(), 'kite-mcp-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const codexHome = join(home, 'codex')
  const data = join(codexHome, 'plugins', 'data', 'kite-memoket')
  const thread = randomUUID()
  const stamp = new Date(2000, 4, 12, 10).toISOString()
  const dir = join(codexHome, 'sessions', '2000', '05', '12')
  await mkdir(dir, { recursive: true })
  const path = join(dir, 'rollout-2000-05-12T10-00-00-' + thread + '.jsonl')
  const record = (type, payload) => JSON.stringify({ type, timestamp: stamp, payload }) + '\n'
  await writeFile(path, record('session_meta', { id: thread, cwd: '/study', model_provider: 'openai' })
    + record('event_msg', { type: 'user_message', message: 'Sort the orchard plan.' })
    + record('response_item', {
      type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'This fictional content never belongs in a tool response.' }],
      internal_chat_message_metadata_passthrough: { content_item_kinds: ['memories.instructions'], content_item_metadata: [{ provenance: { type: 'harness', hook: false } }] },
    })
    + record('event_msg', { type: 'item_completed', item: {
      type: 'CommandExecution', id: 'field-note', command: ['/bin/sh', '-lc', 'cat ~/Documents/berry-plan.txt'],
      cwd: '/study', status: 'completed', exit_code: 0, aggregated_output: 'Pick six berries before sunrise.',
    } }))
  const env = { ...process.env, CODEX_HOME: codexHome, HOME: '/home/orchard-reader', PLUGIN_ROOT: plugin }
  delete env.PLUGIN_DATA
  const server = spawn(process.execPath, [join(plugin, 'dist/server.mjs')], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  t.after(() => server.kill())
  const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]()
  let id = 0
  async function request(method, params = {}) {
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n')
    const reply = await lines.next()
    assert.equal(reply.done, false)
    const result = JSON.parse(reply.value)
    assert.equal(result.id, id)
    return result
  }
  const init = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'orchard', version: '1' } })
  assert.equal(init.result.protocolVersion, '2025-06-18')
  assert.deepEqual(init.result.capabilities, { tools: {}, resources: {} })
  const { tools } = (await request('tools/list')).result
  assert.deepEqual(tools.map(tool => [tool.name, tool._meta]), [
    ['kite_open', { 'openai/ui': { entrypoints: [{ type: 'thread' }] }, ui: { resourceUri: uri } }],
    ['kite_poll', { ui: { visibility: ['app'] } }],
  ])
  assert.equal((await request('resources/list')).result.resources[0].uri, uri)
  const contents = (await request('resources/read', { uri })).result.contents[0]
  assert.equal(contents.uri, uri)
  assert.equal(contents.mimeType, 'text/html;profile=mcp-app')
  assert.match(contents.text, /<!doctype html>/i)
  assert.match(contents.text, /kite_poll/)
  assert.equal((await request('resources/read', { uri: 'file:///unrelated' })).error.code, -32602)
  const args = name => ({ name, arguments: {}, _meta: { threadId: thread } })
  assert.deepEqual((await request('tools/call', args('kite_open'))).result, { content: [] })
  const poll = async () => (await request('tools/call', args('kite_poll'))).result
  const first = await poll()
  assert.equal(first._meta.view.title, 'Sort the orchard plan.')
  assert.match(first._meta.view.availability, /hooks have not been observed/)
  assert.equal(first._meta.view.cards.length, 2)
  assert.ok(first._meta.view.cards.some(card => card.item.title === 'Memory summary'))
  const file = first._meta.view.cards.find(card => card.item.title === 'berry-plan.txt')
  assert.ok(file)
  assert.ok(!JSON.stringify(first).includes('Pick six berries'))
  const selected = (await request('tools/call', { ...args('kite_poll'), arguments: { selected: file.item.id } })).result
  assert.deepEqual(selected.content, [])
  assert.ok(JSON.stringify(selected._meta.view).includes('Pick six berries'))
  assert.deepEqual(first.content, [])
  assert.equal(first.structuredContent, undefined)
  assert.ok(!JSON.stringify(first).includes('This fictional content'))
  const hook = spawnSync(process.execPath, [join(plugin, 'dist/hook.mjs')], {
    env: { ...env, PLUGIN_DATA: data }, encoding: 'utf8',
    input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: thread, cwd: '/study', source: 'startup' }),
  })
  assert.equal(hook.status, 0)
  assert.equal(hook.stdout, '')
  assert.equal((await poll())._meta.view.availability, undefined)
  assert.equal((await request('tools/call', { ...args('kite_poll'), _meta: { threadId: randomUUID() } })).error.code, -32602)
  assert.equal((await request('tools/call', { name: 'kite_poll', arguments: {} })).result._meta.view.cards.length, 0)
  assert.equal((await request('tools/call', { ...args('kite_poll'), arguments: { threadId: thread } })).error.code, -32602)
  server.stdin.end()
})
