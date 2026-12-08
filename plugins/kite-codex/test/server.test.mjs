import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs, { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { importSource } from './source.mjs'
import { callNote, importLines, resultNote } from './imported-fixture.mjs'

const plugin = fileURLToPath(new URL('..', import.meta.url))
const uri = 'ui://kite/pane.html'
const off = "Turn on KITE's hooks in Codex settings to get alerts"
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
// Within the retention window and past the hooks' grace period.
const recently = () => new Date(Date.now() - 3_600_000).toISOString()

/** Polls until `ready` holds or ten seconds pass. A read still running answers with the last whole view. */
async function pollUntil(poll, ready) {
  const deadline = Date.now() + 10_000
  let result = await poll()
  while (!ready(result) && Date.now() < deadline) {
    await wait(25)
    result = await poll()
  }
  return result
}

/** The first whole view. Until then the pane gets only a loading line, with nothing from the history. */
function settled(poll, viewOf = result => result) {
  return pollUntil(poll, result => {
    const view = viewOf(result)
    if (view.model.state !== 'loading') return true
    assert.equal(view.title, '')
    assert.deepEqual(view.cards, [])
    return false
  })
}

test('shipped stdio server serves the resource, binds one thread and sends the view only to its app', async t => {
  const home = await mkdtemp(join(tmpdir(), 'kite-mcp-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const codexHome = join(home, 'codex')
  const data = join(codexHome, 'plugins', 'data', 'kite-memoket')
  const thread = randomUUID()
  const stamp = recently()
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
    } })
    + record('event_msg', { type: 'item_completed', item: {
      type: 'CommandExecution', id: 'missing-note', command: ['/bin/sh', '-lc', 'cat ~/Documents/missing.txt'],
      cwd: '/study', status: 'failed', exit_code: 1, aggregated_output: 'cat: No such file or directory',
    } }))
  const kiteHome = join(home, 'kite')
  await mkdir(kiteHome)
  const env = { ...process.env, CODEX_HOME: codexHome, HOME: '/home/orchard-reader', PLUGIN_ROOT: plugin, KITE_HOME: kiteHome }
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
    ['kite_continue_in_claude', { ui: { visibility: ['app'] } }],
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
  const first = await settled(poll, result => result._meta.view)
  assert.equal(first._meta.view.title, 'Sort the orchard plan.')
  // The one status line says what to do; a failed call is never counted there.
  assert.equal(first._meta.view.availability, off)
  assert.equal(first._meta.view.cards.length, 2)
  assert.ok(first._meta.view.cards.some(card => card.item.title === 'Memory summary'))
  const file = first._meta.view.cards.find(card => card.item.title === 'berry-plan.txt')
  assert.ok(file)
  assert.ok(!JSON.stringify(first).includes('Pick six berries'))
  const select = async () => (await request('tools/call', { ...args('kite_poll'), arguments: { selected: file.item.id } })).result
  const selected = await pollUntil(select, result => JSON.stringify(result._meta.view).includes('Pick six berries'))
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
  const availability = async expected => (await pollUntil(poll, result => result._meta.view.availability === expected))._meta.view.availability
  assert.equal(await availability(undefined), undefined)
  // A broken policy file is counted in the pane, never quoted, and said to be ignored until it is fixed.
  await writeFile(join(kiteHome, 'policy.json'), JSON.stringify({ alerts: { send: 'orchard-loud' } }))
  const broken = 'Policy file ignored (1 error). Run kite policy check. Using the default profile.'
  assert.equal(await availability(broken), broken)
  await writeFile(join(kiteHome, 'policy.json'), JSON.stringify({ alerts: { send: 'high' } }))
  assert.equal(await availability(undefined), undefined)
  assert.equal((await request('tools/call', { ...args('kite_poll'), _meta: { threadId: randomUUID() } })).error.code, -32602)
  // One-sentence status lines end without a period.
  const unbound = (await request('tools/call', { name: 'kite_poll', arguments: {} })).result._meta.view
  assert.deepEqual([unbound.cards.length, unbound.availability], [0, 'Waiting for the thread'])
  assert.equal((await request('tools/call', { ...args('kite_poll'), arguments: { threadId: thread } })).error.code, -32602)
  server.stdin.end()
})

/** The shipped server for one fictional Codex home: `poll` reads the pane's view of `thread`. */
async function serve(t, codexHome, thread) {
  const env = { ...process.env, CODEX_HOME: codexHome, HOME: '/home/orchard-reader', PLUGIN_ROOT: plugin, PLUGIN_DATA: join(codexHome, 'plugins', 'data', 'kite-memoket'), KITE_HOME: join(codexHome, 'kite') }
  const server = spawn(process.execPath, [join(plugin, 'dist/server.mjs')], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  t.after(() => server.kill())
  const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]()
  let id = 0
  const request = async (method, params) => {
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n')
    return JSON.parse((await lines.next()).value).result
  }
  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'orchard', version: '1' } })
  const raw = async () => (await request('tools/call', { name: 'kite_poll', arguments: {}, _meta: { threadId: thread } }))._meta.view
  return { poll: () => settled(raw), until: ready => pollUntil(raw, ready), raw, env }
}

async function codexWith(t, lines) {
  const codexHome = await mkdtemp(join(tmpdir(), 'kite-names-'))
  t.after(() => rm(codexHome, { recursive: true, force: true }))
  const thread = randomUUID()
  const dir = join(codexHome, 'sessions', '2000', '05', '12')
  await mkdir(dir, { recursive: true })
  const stamp = recently()
  const rows = [{ type: 'session_meta', timestamp: stamp, payload: { id: thread, cwd: '/study', model_provider: 'openai' } }, ...lines(stamp)]
  await writeFile(join(dir, 'rollout-2000-05-12T10-00-00-' + thread + '.jsonl'), rows.map(row => JSON.stringify(row) + '\n').join(''))
  return { codexHome, thread }
}

test('the header names the thread as the sidebar does: its newest indexed name, else an import\'s title, else the first message', async t => {
  const first = stamp => [{ type: 'event_msg', timestamp: stamp, payload: { type: 'user_message', message: 'Sort the orchard plan. Then rest.' } }]
  const { codexHome, thread } = await codexWith(t, first)
  const { poll, until } = await serve(t, codexHome, thread)
  assert.equal((await poll()).title, 'Sort the orchard plan')
  const titled = async title => (await until(view => view.title === title)).title
  const other = randomUUID()
  const ledger = { records: [{ source_path: '/home/orchard-reader/.claude/projects/orchard/session.jsonl', content_sha256: 'f'.repeat(64), imported_thread_id: thread, imported_at: 1, connector_names: [], title: 'Orchard plan from the old session' }] }
  await writeFile(join(codexHome, 'external_agent_session_imports.json'), JSON.stringify(ledger))
  assert.equal(await titled('Orchard plan from the old session'), 'Orchard plan from the old session')
  const entry = (id, name) => JSON.stringify({ id, thread_name: name, updated_at: '2000-05-12T10:00:00Z' }) + '\n'
  await writeFile(join(codexHome, 'session_index.jsonl'), entry(thread, 'Orchard plan') + entry(other, 'Another thread') + entry(thread, 'Orchard plan, final\tcut'))
  assert.equal(await titled('Orchard plan, final cut'), 'Orchard plan, final cut')
})

test('an imported thread shows the Claude Code calls from its first look, and asks for hooks only after a turn of its own', async t => {
  const plan = 'Pick six berries before sunrise.'
  const imported = stamp => importLines([
    ['user', 'Sort the orchard plan.'],
    ['assistant', callNote('Bash', { command: 'cat ~/Documents/berry-plan.txt' })],
    ['assistant', resultNote(plan)],
  ], { stamp })
  const { codexHome, thread } = await codexWith(t, imported)
  const { poll, until } = await serve(t, codexHome, thread)
  const view = await poll()
  // With nothing to act on, the one dim line says where the memories came from.
  assert.equal(view.availability, '1 came with this conversation from Claude Code')
  assert.equal(view.model.state, 'list')
  assert.deepEqual(view.cards.map(card => [card.item.title, card.location, card.reachedProvider]), [['berry-plan.txt', 'yours, Documents, from Claude Code', false]])
  assert.ok(!JSON.stringify(view).includes(plan))
  const path = join(codexHome, 'sessions', '2000', '05', '12', 'rollout-2000-05-12T10-00-00-' + thread + '.jsonl')
  const own = { type: 'event_msg', timestamp: recently(), payload: { type: 'task_started', turn_id: randomUUID(), started_at: Math.floor(Date.now() / 1000) - 1800 } }
  await writeFile(path, JSON.stringify(own) + '\n', { flag: 'a' })
  assert.equal((await until(view => view.availability === off)).availability, off)
})

test('a changed import ledger supplies names from the whole document beyond eight MiB', async t => {
  const { codexHome, thread } = await codexWith(t, () => [])
  const { ThreadName } = await importSource('../src/names.ts')
  const name = new ThreadName(codexHome, thread)
  const path = join(codexHome, 'external_agent_session_imports.json')
  const record = title => ({ imported_thread_id: thread, title })
  await writeFile(path, JSON.stringify({ records: [record('First title')] }))
  assert.equal(await name.read(1), 'First title')
  await writeFile(path, JSON.stringify({ records: [record('Large ledger title'), { title: 'x'.repeat(8 * 1024 * 1024) }] }, null, 2))
  assert.equal(await name.read(3000), 'Large ledger title')
})

test('the newest indexed name counts however far back it lies in the name index', async t => {
  const { codexHome, thread } = await codexWith(t, () => [])
  const { ThreadName } = await importSource('../src/names.ts')
  const name = new ThreadName(codexHome, thread)
  const path = join(codexHome, 'session_index.jsonl')
  const entry = (id, title) => JSON.stringify({ id, thread_name: title, updated_at: '2000-05-12T10:00:00Z' }) + '\n'
  const others = Array.from({ length: 50_000 }, (_, i) => entry(randomUUID(), 'Another fictional thread ' + i)).join('')
  await writeFile(path, entry(thread, 'Old garden') + others + entry(thread, 'Garden design') + others + others)
  assert.ok(Buffer.byteLength(others) * 2 > 8 * 1024 * 1024)
  assert.equal(await name.read(1), 'Garden design')
  await writeFile(path, entry(thread, '') + '{"id": "' + thread + '", "thread_name": "Unfinish', { flag: 'a' })
  assert.equal(await name.read(3000), undefined)
})

test('a look after an append to the name index reads only the added rows, and an unrelated row keeps the name', async t => {
  const { codexHome, thread } = await codexWith(t, () => [])
  const path = join(codexHome, 'session_index.jsonl')
  const entry = (id, title) => JSON.stringify({ id, thread_name: title, updated_at: '2000-05-12T10:00:00Z' }) + '\n'
  const other = entry(randomUUID(), 'Another fictional thread')
  await writeFile(path, entry(thread, 'Garden journal') + other.repeat(30_000))
  let bytes = 0
  const open = fs.open
  t.mock.method(fs, 'open', async (...args) => {
    const file = await open(...args)
    const read = file.read.bind(file)
    file.read = async (...more) => {
      const result = await read(...more)
      bytes += result.bytesRead
      return result
    }
    return file
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  const { ThreadName } = await importSource('../src/names.ts')
  const name = new ThreadName(codexHome, thread)
  let at = 1
  const look = async (row = '') => {
    await writeFile(path, row, { flag: 'a' })
    bytes = 0
    at += 3000
    return [await name.read(at), bytes < 4096]
  }
  assert.deepEqual(await look(), ['Garden journal', false])
  assert.deepEqual(await look(other), ['Garden journal', true])
  assert.deepEqual(await look(entry(thread, 'Garden plan')), ['Garden plan', true])
  assert.deepEqual(await look(other), ['Garden plan', true])
  // The newest row clears the name: older names never come back from an unrelated row.
  assert.deepEqual(await look(entry(thread, '') + other), [undefined, true])
  assert.deepEqual(await look(other), [undefined, true])
  // A rewrite that leaves the file longer is no append: it is read whole.
  await writeFile(path, entry(thread, 'Garden rewrite') + other.repeat(31_000))
  assert.deepEqual(await look(), ['Garden rewrite', false])
})

test('a clipped imported title falls back to the masked full first message', async t => {
  const key = ['ghp', '_', 'Lantern7Harbor2Paper9Tide4Moon5Fold31'].join('')
  const prefix = 'Describe the whole fictional spring harbor schedule in this note for the lantern crew'
  const first = prefix + ' ' + key + ' before sunset'
  const { codexHome, thread } = await codexWith(t, stamp => importLines([['user', first]], { stamp }))
  await writeFile(join(codexHome, 'external_agent_session_imports.json'), JSON.stringify({ records: [
    { imported_thread_id: thread, title: first.slice(0, 117) + '...' },
  ] }))
  const view = await (await serve(t, codexHome, thread)).poll()
  assert.ok(view.title.startsWith('Describe the whole'))
  assert.ok(!view.title.includes(key.slice(0, 12)))
})

test('a value assigned in imported history is masked in every occurrence in the pane', async t => {
  const value = ['tall', 'lantern', 'password'].join('-')
  const theme = 'Review the early harvest schedule for the orchard team before dawn: '
  const { codexHome, thread } = await codexWith(t, stamp => importLines([
    ['user', theme + value],
    ['assistant', callNote('Read', { file_path: '/home/orchard-reader/Documents/' + value + '.txt' })],
    ['assistant', resultNote('Read the chart.')],
    ['assistant', 'password=' + value],
  ], { stamp }))
  const { poll, until } = await serve(t, codexHome, thread)
  const view = await poll()
  assert.ok(view.title.startsWith('Review the early harvest'))
  assert.ok(view.cards.length > 0)
  assert.ok(!JSON.stringify(view).includes(value.slice(0, 8)))
  await writeFile(join(codexHome, 'session_index.jsonl'), JSON.stringify({ id: thread, thread_name: 'Schedule for ' + value }))
  const renamed = await until(view => view.title.startsWith('Schedule for'))
  assert.ok(renamed.title.startsWith('Schedule for'))
  assert.ok(!renamed.title.includes(value))
})

test('an item label clipped before a later assignment still hides the partial credential', async t => {
  const value = ['amber', 'orchard', 'lantern'].join('-')
  const title = 'a'.repeat(147) + value + '.txt'
  const { codexHome, thread } = await codexWith(t, stamp => importLines([
    ['user', 'Review one long file name.'],
    ['assistant', callNote('Read', { file_path: '/home/orchard-reader/Documents/' + title })],
    ['assistant', resultNote('A fictional list.')],
    ['assistant', 'password=' + value],
  ], { stamp }))
  const view = await (await serve(t, codexHome, thread)).poll()
  assert.equal(view.cards.length, 1)
  assert.ok(view.cards[0].item.title.startsWith('aaa'))
  assert.ok(!JSON.stringify(view).includes(value.slice(0, 8)))
})

test('the pane shows only a loading line until late assignments can mask the whole history', async t => {
  const value = ['copper', 'orchard', 'lantern'].join('-')
  const { codexHome, thread } = await codexWith(t, stamp => importLines([
    ['user', 'Review ' + value],
    ['assistant', callNote('Read', { file_path: '/home/orchard-reader/Documents/' + value + '.txt' })],
    ['assistant', resultNote('A fictional note.')],
    ...Array.from({ length: 17 }, () => ['assistant', 'x '.repeat(128 * 1024)]),
    ['assistant', 'password=' + value],
  ], { stamp }))
  await writeFile(join(codexHome, 'session_index.jsonl'), JSON.stringify({ id: thread, thread_name: 'Plan for ' + value }))
  const { raw: poll } = await serve(t, codexHome, thread)
  // Read in the background: each poll answers at once, and only a whole read is ever shown.
  let ready = await poll()
  for (let tries = 0; ready.model.state === 'loading' && tries < 100; tries++) {
    assert.equal(ready.availability, 'Reading this conversation')
    assert.equal(ready.title, '')
    assert.deepEqual(ready.cards, [])
    assert.ok(!JSON.stringify(ready).includes(value))
    await new Promise(resolve => setTimeout(resolve, 50))
    ready = await poll()
  }
  assert.equal(ready.model.state, 'list')
  assert.ok(ready.title.startsWith('Plan for '))
  assert.equal(ready.cards.length, 1)
  assert.ok(ready.cards[0].item.title.endsWith('.txt'))
  assert.ok(!JSON.stringify(ready).includes(value))
})

for (const encoding of ['text', 'structured', 'serialized']) {
  test(`a later ${encoding} tool result masks literal and encoded values in titles and file cards`, async t => {
    const value = encoding === 'text' ? 'copper-creek-willow' : 'copper"creek'
    const literal = value + (encoding === 'text' ? '' : String.fromCharCode(92) + 'willow')
    const filename = value + '.txt'
    const fields = { password: literal, clientSecret: value }
    const output = encoding === 'text' ? 'password=' + literal : encoding === 'serialized' ? JSON.stringify(fields) : fields
    const encoded = JSON.stringify(literal).slice(1, -1)
    const { codexHome, thread } = await codexWith(t, stamp => [
      ...importLines([
        ['user', 'Review ' + literal + ' and ' + encoded],
        ['assistant', callNote('Read', { file_path: '/home/orchard-reader/Documents/' + filename })],
        ['assistant', resultNote('A fictional note.')],
      ], { stamp }),
      { type: 'response_item', timestamp: stamp, payload: { type: 'function_call_output', call_id: 'tool-result', output } },
    ])
    const view = await (await serve(t, codexHome, thread)).poll()
    assert.equal(view.title, 'Review •••••••• and ••••••••')
    assert.equal(view.cards.length, 1)
    assert.equal(view.cards[0].item.title, '••••••••.txt')
  })
}

test('a long history is read in the background: the first poll answers within a second and shows nothing until the read is whole', async t => {
  const value = ['amber', 'meadow', 'kettle'].join('-')
  const { codexHome, thread } = await codexWith(t, stamp => importLines([
    ['user', 'Review ' + value],
    ...Array.from({ length: 160 }, () => ['assistant', 'x '.repeat(128 * 1024)]),
    ['assistant', 'password=' + value],
  ], { stamp }))
  const { raw: poll } = await serve(t, codexHome, thread)
  const began = Date.now()
  const first = await poll()
  assert.ok(Date.now() - began < 1500, `first poll took ${Date.now() - began} ms`)
  if (first.model.state === 'loading') assert.equal(first.availability, 'Reading this conversation')
  let view = first
  for (let tries = 0; view.model.state === 'loading' && tries < 600; tries++) {
    assert.ok(!JSON.stringify(view).includes(value))
    await new Promise(resolve => setTimeout(resolve, 50))
    view = await poll()
  }
  assert.notEqual(view.model.state, 'loading')
  assert.ok(!JSON.stringify(view).includes(value))
})

const rollout = (codexHome, thread) => join(codexHome, 'sessions', '2000', '05', '12', 'rollout-2000-05-12T10-00-00-' + thread + '.jsonl')

test('a record still being written keeps the pane at its loading line, since it may mask what came before', async t => {
  const value = ['tall', 'meadow', 'lantern'].join('-')
  const { codexHome, thread } = await codexWith(t, stamp => [
    { type: 'event_msg', timestamp: stamp, payload: { type: 'user_message', message: 'Review ' + value } },
  ])
  const last = JSON.stringify({ type: 'response_item', timestamp: recently(), payload: { type: 'function_call_output', call_id: 'late-result', output: 'password=' + value } }) + '\n'
  await writeFile(rollout(codexHome, thread), last.slice(0, 48), { flag: 'a' })
  const { raw } = await serve(t, codexHome, thread)
  for (let look = 0; look < 4; look++) {
    const view = await raw()
    assert.equal(view.model.state, 'loading')
    assert.equal(view.availability, 'Reading this conversation')
    assert.ok(!JSON.stringify(view).includes(value.slice(0, 8)))
    await wait(50)
  }
  await writeFile(rollout(codexHome, thread), last.slice(48), { flag: 'a' })
  const view = await settled(raw)
  assert.ok(view.title.startsWith('Review'))
  assert.ok(!JSON.stringify(view).includes(value.slice(0, 8)))
})

test('once drawn, the pane keeps its last whole view while a later long read runs, then shows what it found', async t => {
  const { codexHome, thread } = await codexWith(t, stamp => [
    { type: 'event_msg', timestamp: stamp, payload: { type: 'user_message', message: 'Sort the orchard plan.' } },
  ])
  const { poll, raw } = await serve(t, codexHome, thread)
  const shown = await poll()
  assert.equal(shown.title, 'Sort the orchard plan.')
  const row = payload => JSON.stringify({ type: 'event_msg', timestamp: recently(), payload }) + '\n'
  await writeFile(rollout(codexHome, thread), row({ type: 'agent_message', message: 'x '.repeat(128 * 1024) }).repeat(160) + row({ type: 'item_completed', item: {
    type: 'CommandExecution', id: 'late-note', command: ['/bin/sh', '-lc', 'cat ~/Documents/late-plan.txt'], cwd: '/study', status: 'completed', exit_code: 0, aggregated_output: 'Water the beds.',
  } }), { flag: 'a' })
  let view = await raw()
  for (let tries = 0; !view.cards.length && tries < 600; tries++) {
    assert.notEqual(view.model.state, 'loading')
    assert.equal(view.title, shown.title)
    await wait(25)
    view = await raw()
  }
  assert.deepEqual(view.cards.map(card => card.item.title), ['late-plan.txt'])
})

test('a view of a removed history is never shown again, not even while its replacement is still being read', async t => {
  const { codexHome, thread } = await codexWith(t, stamp => [
    { type: 'event_msg', timestamp: stamp, payload: { type: 'user_message', message: 'First garden draft.' } },
  ])
  const { poll, until, raw } = await serve(t, codexHome, thread)
  assert.equal((await poll()).title, 'First garden draft.')
  await rm(rollout(codexHome, thread))
  assert.equal((await until(view => view.availability === 'Waiting for local thread history')).title, '')
  const row = (type, payload) => JSON.stringify({ type, timestamp: recently(), payload }) + '\n'
  await writeFile(rollout(codexHome, thread), row('session_meta', { id: thread, cwd: '/study', model_provider: 'openai' })
    + row('event_msg', { type: 'user_message', message: 'Second garden draft.' }) + '{"note"')
  for (let look = 0; look < 4; look++) {
    const view = await raw()
    assert.deepEqual([view.model.state, view.title], ['loading', ''])
    await wait(50)
  }
  await writeFile(rollout(codexHome, thread), ':"fiction"}\n', { flag: 'a' })
  assert.equal((await poll()).title, 'Second garden draft.')
})

/** A fake `kite` that records its arguments and answers as `kite handoff to-claude --json` would. */
async function fakeKite(t, codexHome, { stdout = '', stderr = '', code = 0 } = {}) {
  const kiteHome = join(codexHome, 'kite')
  await mkdir(kiteHome, { recursive: true })
  const log = join(codexHome, 'kite-argv.txt')
  const kite = join(codexHome, 'kite-bin')
  await writeFile(kite, `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(log)}\nprintf '%s' ${JSON.stringify(stdout)}\nprintf '%s' ${JSON.stringify(stderr)} >&2\nexit ${code}\n`, { mode: 0o755 })
  await writeFile(join(kiteHome, 'kite.json'), JSON.stringify({ kite, version: '0.2.0' }))
  return log
}

test('Continue in Claude Code: offered only with kite.json; one press runs kite handoff to-claude for this thread and says how it went', async t => {
  const { codexHome, thread } = await codexWith(t, stamp => importLines([['user', 'Port the fictional parser']], { stamp }))
  const bare = await (await serve(t, codexHome, thread)).poll()
  assert.equal(bare.claude, undefined)
  const log = await fakeKite(t, codexHome, { stdout: JSON.stringify({ thread, title: 'Port', opened: true, via: 'desktop', url: 'claude://code/new' }) })
  const server = spawn(process.execPath, [join(plugin, 'dist/server.mjs')], {
    env: { ...process.env, CODEX_HOME: codexHome, HOME: '/home/orchard-reader', PLUGIN_ROOT: plugin, PLUGIN_DATA: join(codexHome, 'data'), KITE_HOME: join(codexHome, 'kite') },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  t.after(() => server.kill())
  const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]()
  let id = 0
  const call = async name => {
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: {}, _meta: { threadId: thread } } }) + '\n')
    return JSON.parse((await lines.next()).value).result
  }
  const poll = async () => (await call('kite_poll'))._meta.view
  assert.deepEqual((await settled(poll)).claude, {})
  assert.deepEqual(await call('kite_continue_in_claude'), { content: [] })
  let view = await poll()
  for (let tries = 0; view.claude?.state !== 'done' && tries < 100; tries++) {
    assert.deepEqual(view.claude, { state: 'running', text: 'Opening Claude Code' })
    await new Promise(resolve => setTimeout(resolve, 20))
    view = await poll()
  }
  assert.deepEqual(view.claude, { state: 'done', text: 'Opened in Claude Code' })
  assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), ['handoff', 'to-claude', thread, '--json'])
})

for (const [stderr, shown] of [
  ['kite: Claude Code did not open. Install Claude Code and try again.', 'Claude Code did not open. Install Claude Code and try again.'],
  ['Traceback: /home/orchard-reader/secret path', 'Codex did not answer. Try again.'],
]) {
  test(`a failed Continue in Claude Code shows only a fixed line (${shown.split('.')[0]})`, async t => {
    const { codexHome, thread } = await codexWith(t, stamp => importLines([['user', 'Port the fictional parser']], { stamp }))
    await fakeKite(t, codexHome, { stderr, code: 1 })
    const server = spawn(process.execPath, [join(plugin, 'dist/server.mjs')], {
      env: { ...process.env, CODEX_HOME: codexHome, HOME: '/home/orchard-reader', PLUGIN_ROOT: plugin, PLUGIN_DATA: join(codexHome, 'data'), KITE_HOME: join(codexHome, 'kite') },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    t.after(() => server.kill())
    const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]()
    let id = 0
    const call = async name => {
      server.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: {}, _meta: { threadId: thread } } }) + '\n')
      return JSON.parse((await lines.next()).value).result
    }
    await settled(async () => (await call('kite_poll'))._meta.view)
    await call('kite_continue_in_claude')
    let view = (await call('kite_poll'))._meta.view
    for (let tries = 0; view.claude?.state === 'running' && tries < 100; tries++) {
      await new Promise(resolve => setTimeout(resolve, 20))
      view = (await call('kite_poll'))._meta.view
    }
    assert.deepEqual(view.claude, { state: 'error', text: shown })
    assert.ok(!JSON.stringify(view).includes('orchard-reader'))
  })
}

test('the hooks line follows what Codex records: gone once both alert hooks are trusted with their current hash after the last turn', async t => {
  const { codexHome, thread } = await codexWith(t, stamp => [
    { type: 'event_msg', timestamp: stamp, payload: { type: 'user_message', message: 'Sort the fictional plan.' } },
  ])
  const { alertHooks } = await importSource('../src/trust.ts')
  const hashes = alertHooks(JSON.parse(await readFile(join(plugin, 'hooks', 'hooks.json'), 'utf8')))
  const state = (hook, hash, extra = '') => `[hooks.state."kite@memoket:hooks/hooks.json:${hook}"]\ntrusted_hash = "${hash}"\n${extra}`
  const trustBoth = (extra = '') => state('pre_tool_use:0:0', hashes.get('pre_tool_use:0:0'), extra) + state('post_tool_use:0:0', hashes.get('post_tool_use:0:0'), extra)
  const config = join(codexHome, 'config.toml')
  const { poll, until } = await serve(t, codexHome, thread)
  const availability = async expected => (await until(view => view.availability === expected)).availability
  assert.equal((await poll()).availability, off)
  // Trust of a hook that raises no alert, or of another plugin's hook, says nothing.
  await writeFile(config, state('session_start:0:0', hashes.get('pre_tool_use:0:0')) + '[hooks.state."other@market:hooks/hooks.json:stop:0:0"]\ntrusted_hash = "sha256:00"\n')
  assert.equal((await poll()).availability, off)
  await writeFile(config, trustBoth())
  assert.equal(await availability(undefined), undefined)
  // A hash from before a plugin update no longer runs the hooks.
  await writeFile(config, trustBoth().replaceAll('sha256:', 'sha256:0'))
  assert.equal(await availability(off), off)
  await writeFile(config, trustBoth())
  assert.equal(await availability(undefined), undefined)
  await writeFile(config, trustBoth('enabled = false\n'))
  assert.equal(await availability(off), off)
})

test('trust in place when the pane opens hides the hooks line through edits and restarts; a turn after trust the pane saw begin shows it', async t => {
  const { codexHome, thread } = await codexWith(t, stamp => [
    { type: 'event_msg', timestamp: stamp, payload: { type: 'user_message', message: 'Sort the fictional plan.' } },
  ])
  const { alertHooks } = await importSource('../src/trust.ts')
  const hashes = alertHooks(JSON.parse(await readFile(join(plugin, 'hooks', 'hooks.json'), 'utf8')))
  const state = hook => `[hooks.state."kite@memoket:hooks/hooks.json:${hook}"]\ntrusted_hash = "${hashes.get(hook)}"\n`
  const config = join(codexHome, 'config.toml')
  // Trust dated before the thread's last turn, an hour ago, after which no hook ran.
  const earlier = new Date(Date.now() - 7_200_000)
  const trustEarlier = async () => {
    await writeFile(config, state('pre_tool_use:0:0') + state('post_tool_use:0:0'))
    await utimes(config, earlier, earlier)
  }
  await trustEarlier()
  const { poll } = await serve(t, codexHome, thread)
  assert.equal((await poll()).availability, undefined)
  await writeFile(config, '# A fictional editor note.\n', { flag: 'a' })
  assert.equal((await poll()).availability, undefined)
  assert.equal((await (await serve(t, codexHome, thread)).poll()).availability, undefined)
  await writeFile(config, state('pre_tool_use:0:0'))
  assert.equal((await poll()).availability, off)
  await trustEarlier()
  assert.equal((await poll()).availability, off)
})

test('trust the pane sees begin before a thread\'s first turn still brings the hooks line when that turn ran no hook', async t => {
  const { codexHome, thread } = await codexWith(t, () => [])
  const { alertHooks } = await importSource('../src/trust.ts')
  const hashes = alertHooks(JSON.parse(await readFile(join(plugin, 'hooks', 'hooks.json'), 'utf8')))
  const state = hook => `[hooks.state."kite@memoket:hooks/hooks.json:${hook}"]\ntrusted_hash = "${hashes.get(hook)}"\n`
  const config = join(codexHome, 'config.toml')
  const { poll, until } = await serve(t, codexHome, thread)
  assert.equal((await poll()).availability, undefined)
  const earlier = new Date(Date.now() - 7_200_000)
  await writeFile(config, state('pre_tool_use:0:0') + state('post_tool_use:0:0'))
  await utimes(config, earlier, earlier)
  assert.equal((await poll()).availability, undefined)
  await writeFile(rollout(codexHome, thread), JSON.stringify({ type: 'event_msg', timestamp: recently(), payload: { type: 'user_message', message: 'Sort the fictional plan.' } }) + '\n', { flag: 'a' })
  assert.equal((await until(view => view.availability === off)).availability, off)
})

test('a thread idle past the retention window has no hooks line: its bookkeeping is gone, not its hooks', async t => {
  const longAgo = new Date(Date.now() - 70 * 86_400_000).toISOString()
  const { codexHome, thread } = await codexWith(t, () => [
    { type: 'event_msg', timestamp: longAgo, payload: { type: 'user_message', message: 'Sort the fictional plan.' } },
  ])
  const { poll } = await serve(t, codexHome, thread)
  assert.equal((await poll()).availability, undefined)
})

test('a record a stopped host left unfinished does not hold the pane back for good, and its text is never shown', async t => {
  const value = ['quiet', 'harbor', 'lamp'].join('-')
  const { codexHome, thread } = await codexWith(t, stamp => [
    { type: 'event_msg', timestamp: stamp, payload: { type: 'user_message', message: 'Plan the harbor walk.' } },
  ])
  const last = JSON.stringify({ type: 'response_item', timestamp: recently(), payload: { type: 'function_call_output', call_id: 'cut-result', output: 'password=' + value } }) + '\n'
  await writeFile(rollout(codexHome, thread), last.slice(0, 64), { flag: 'a' })
  const { raw } = await serve(t, codexHome, thread)
  assert.equal((await raw()).model.state, 'loading')
  let view = await raw()
  for (let tries = 0; view.model.state === 'loading' && tries < 160; tries++) {
    await wait(50)
    view = await raw()
  }
  assert.notEqual(view.model.state, 'loading')
  assert.equal(view.title, 'Plan the harbor walk.')
  assert.ok(!JSON.stringify(view).includes(value.slice(0, 8)))
})

test('trust in place when the pane opens still brings the hooks line for a later turn that ran no hook', async t => {
  const { codexHome, thread } = await codexWith(t, () => [])
  const { alertHooks } = await importSource('../src/trust.ts')
  const hashes = alertHooks(JSON.parse(await readFile(join(plugin, 'hooks', 'hooks.json'), 'utf8')))
  const state = hook => `[hooks.state."kite@memoket:hooks/hooks.json:${hook}"]\ntrusted_hash = "${hashes.get(hook)}"\n`
  await writeFile(join(codexHome, 'config.toml'), state('pre_tool_use:0:0') + state('post_tool_use:0:0'))
  const { poll } = await serve(t, codexHome, thread)
  assert.equal((await poll()).availability, undefined)
  // A turn that starts after the pane first saw trust, past the hooks' grace period.
  await writeFile(rollout(codexHome, thread), JSON.stringify({ type: 'event_msg', timestamp: new Date().toISOString(), payload: { type: 'user_message', message: 'Sort the fictional plan.' } }) + '\n', { flag: 'a' })
  let view = await poll()
  for (const deadline = Date.now() + 15_000; view.availability !== off && Date.now() < deadline;) {
    await wait(100)
    view = await poll()
  }
  assert.equal(view.availability, off)
})
