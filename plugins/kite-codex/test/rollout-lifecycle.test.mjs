import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { importSource } from './source.mjs'

const { ThreadTail } = await importSource('../src/rollout.ts')
const home = '/home/reader'
const cwd = '/studio'
const row = (type, payload) => JSON.stringify({ type, payload })
const header = id => row('session_meta', { id, cwd, model_provider: 'openai' })
const user = message => row('event_msg', { type: 'user_message', message })
const rows = (...lines) => lines.join('\n') + '\n'
const command = (id, name) => row('event_msg', { type: 'item_completed', item: {
  type: 'CommandExecution', id, command: ['cat', '~/Documents/' + name], cwd, status: 'completed', exit_code: 0, aggregated_output: 'Fictional sketch.',
} })

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'kite-calendar-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const id = randomUUID()
  const tail = new ThreadTail(id, root, home)
  const file = (thread = id, day = '12') => join(root, 'sessions', '2000', '05', day, 'rollout-2000-05-' + day + 'T09-00-00-' + thread + '.jsonl')
  const write = async (path, content) => {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, content)
  }
  return { id, tail, root, file, write }
}

test('a late rollout appears after the lookup interval, deletion clears it, and reappearance starts fresh', async t => {
  const { id, root, tail, file, write } = await fixture(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  await tail.refresh()
  assert.equal(tail.audit.hasMeta, false)
  const unavailable = (await server(t, root, id)()).result._meta.view
  assert.equal(unavailable.model.state, 'loading')
  assert.equal(unavailable.availability, 'Waiting for local thread history')
  await write(file(), rows(header(id), user('Map the orchard.')))
  now += 2000
  await tail.refresh()
  assert.equal(tail.audit.title, 'Map the orchard.')
  await rm(file())
  await tail.refresh()
  assert.equal(tail.audit.hasMeta, false)
  assert.equal(tail.audit.title, '')
  await write(file(), rows(header(id), user('Sort the pears.')))
  await tail.refresh()
  assert.equal(tail.audit.title, 'Sort the pears.')
})

test('a newer dated rollout takes precedence while the old dated file remains', async t => {
  const { id, tail, file, write } = await fixture(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  await write(file(), rows(header(id), user('Original orchard.')))
  await tail.refresh()
  await write(file(id, '13'), rows(header(id), user('Revised orchard.')))
  now += 6000
  await tail.refresh()
  assert.equal(tail.audit.title, 'Revised orchard.')
})

test('an in-place rewrite that grows past the old offset revalidates the thread header', async t => {
  const { id, tail, file, write } = await fixture(t)
  await write(file(), rows(header(id), user('Original orchard.')))
  await tail.refresh()
  assert.equal(tail.audit.title, 'Original orchard.')
  await write(file(), rows(header(randomUUID()), user('Foreign orchard with longer notes.'), command('private', 'unrelated-note.md')))
  await assert.rejects(tail.refresh(), /Thread mismatch/)
  assert.equal(tail.audit.hasMeta, false)
  assert.equal(tail.audit.title, '')
})

test('unknown wire shapes can sit between supported records without creating an unfinished call', async t => {
  const { id, tail, file, write } = await fixture(t)
  await write(file(), rows(header(id),
    row('other_envelope', { type: 'user_message', message: 'Never label the pane from here.' }),
    row('event_msg', { type: 'item_completed', item: { type: 'FutureItem', id: 'future' } }),
    row('response_item', { type: 'function_call', call_id: 'unknown-shape', name: { startsWith: 'invalid' } }),
    row('response_item', { type: 'function_call', call_id: 'unnamed' }),
    row('event_msg', { type: 'task_complete' }), user('Known title.')))
  await tail.refresh()
  assert.equal(tail.audit.title, 'Known title.')
  assert.equal(tail.skipped, 0)
})

test('oversized output and invalid UTF-8 each skip one row and preserve the next record', async t => {
  const { id, tail, file, write } = await fixture(t)
  await write(file(), rows(header(id)))
  const invalid = Buffer.from(user('Invalid?title.') + '\n')
  invalid[invalid.indexOf('?')] = 0xff
  await appendFile(file(), invalid)
  await appendFile(file(), rows(row('event_msg', { type: 'item_completed', item: {
    type: 'CommandExecution', id: 'oversized', command: ['cat', '~/Documents/oversized.md'], cwd, status: 'completed', aggregated_output: 'x'.repeat(16 * 1024 * 1024),
  } }), user('Recovered title.'), command('after', 'late-note.md')))
  await tail.refresh()
  assert.equal(tail.catchingUp, true)
  while (tail.catchingUp) await tail.refresh()
  assert.equal(tail.audit.title, 'Recovered title.')
  assert.equal(tail.skipped, 2)
  assert.deepEqual(tail.audit.ledger.view(tail.audit.provider).sources.flatMap(g => g.items.map(i => i.title)), ['late-note.md'])
})

test('a record that keeps growing never counts as stalled; only an end that stays put does, from its last byte', async t => {
  const { id, tail, file, write } = await fixture(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const last = user('Map the orchard path.') + '\n'
  await write(file(), rows(header(id), user('Plan the tulip beds.')) + last.slice(0, 12))
  await tail.refresh()
  assert.equal(tail.stalledMs, 0)
  for (let at = 12; at < 16; at++) {
    now += 1800
    await appendFile(file(), last.slice(at, at + 1))
    await tail.refresh()
    assert.equal(tail.stalledMs, 0)
  }
  now += 5000
  await tail.refresh()
  assert.equal(tail.stalledMs, 5000)
  // The record ends and the next one begins: its clock starts with it.
  await appendFile(file(), last.slice(16) + last.slice(0, 12))
  await tail.refresh()
  assert.equal(tail.audit.title, 'Plan the tulip beds.')
  assert.deepEqual([tail.catchingUp, tail.stalledMs], [true, 0])
  now += 4000
  await tail.refresh()
  assert.equal(tail.stalledMs, 4000)
})

test('a record over the size limit that stops growing stalls like any other unfinished record', async t => {
  const { id, tail, file, write } = await fixture(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const large = row('event_msg', { type: 'agent_message', message: 'x'.repeat(16 * 1024 * 1024) })
  await write(file(), rows(header(id), user('Plan the tulip beds.')) + large.slice(0, -3))
  while (await tail.refresh());
  assert.deepEqual([tail.catchingUp, tail.stalledMs], [true, 0])
  now += 5000
  await tail.refresh()
  assert.equal(tail.stalledMs, 5000)
  // Bytes of a record too large to keep are still progress.
  await appendFile(file(), 'xxx')
  await tail.refresh()
  assert.equal(tail.stalledMs, 0)
  await appendFile(file(), large.slice(-3) + '\n')
  await tail.refresh()
  assert.deepEqual([tail.catchingUp, tail.stalledMs, tail.skipped, tail.audit.title], [false, 0, 1, 'Plan the tulip beds.'])
})

function server(t, root, thread) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../dist/server.mjs', import.meta.url))], {
    env: { ...process.env, HOME: home, KITE_HOME: join(root, 'kite'), CODEX_HOME: root, PLUGIN_DATA: join(root, 'data') }, stdio: ['pipe', 'pipe', 'inherit'],
  })
  t.after(() => child.kill())
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  let id = 0
  return async (metadata = { threadId: thread }) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name: 'kite_poll', arguments: {}, _meta: metadata } }) + '\n')
    const next = await lines.next()
    assert.equal(next.done, false)
    return JSON.parse(next.value)
  }
}

test('each of two running servers serves only its own thread', async t => {
  const { id, root, file, write } = await fixture(t)
  const other = randomUUID()
  const first = server(t, root, id)
  const second = server(t, root, other)
  const initial = await Promise.all([first({}), second({})])
  for (const reply of initial) assert.equal(reply.result._meta.view.model.state, 'loading')
  await Promise.all([
    write(file(id), rows(header(id), user('Orchard task.'), command('shared-id', 'orchard.md'))),
    write(file(other), rows(header(other), user('Harbor task.'), command('shared-id', 'harbor.md'))),
  ])
  // A busy machine can still be reading on the first poll; wait for both whole views.
  let views = []
  for (let tries = 0; tries < 200; tries++) {
    views = (await Promise.all([first(), second()])).map(reply => reply.result._meta.view)
    if (views.every(view => view.cards.length)) break
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.deepEqual(views.map(view => view.cards.map(card => card.item.title)), [['orchard.md'], ['harbor.md']])
  assert.equal((await first({ threadId: other })).error.code, -32602)
  const unbound = (await first({})).result._meta.view
  assert.equal(unbound.model.state, 'loading')
  assert.equal(unbound.cards.length, 0)
})

test('a paginated user message supplies the pane title', async t => {
  const { id, tail, file, write } = await fixture(t)
  const item = { type: 'UserMessage', id: 'prompt', content: [
    { type: 'mention', name: 'Orchard', path: 'app://orchard' },
    { type: 'text', text: 'Find the pear sketch.', text_elements: [] },
  ] }
  await write(file(), rows(header(id), row('event_msg', { type: 'item_completed', item }), user('Later legacy prompt.')))
  await tail.refresh()
  assert.equal(tail.audit.title, 'Find the pear sketch.')
})

test('ordinal deduplication never bypasses a foreign header', async t => {
  const { id, tail, file, write } = await fixture(t)
  const ordinal = (line, n) => JSON.stringify({ ...JSON.parse(line), ordinal: n })
  await write(file(), rows(ordinal(header(id), 0), ordinal(user('Original orchard.'), 1),
    ordinal(header(randomUUID()), 0), ordinal(command('foreign', 'unrelated-note.md'), 2)))
  await assert.rejects(tail.refresh(), /Thread mismatch/)
  assert.equal(tail.audit.hasMeta, false)
  assert.equal(tail.audit.title, '')
})

test('a direct shell completion and trimmed function output mark only the key returned to the provider', async t => {
  const { id, tail, file, write } = await fixture(t)
  const callId = 'two-keys'
  const command = 'cat .env'
  const key = char => ['sk', 'live', char.repeat(28)].join('_')
  const first = 'ORCHARD_SECRET_KEY=' + key('A')
  const second = 'HARBOR_SECRET_KEY=' + key('B')
  await write(file(), rows(header(id),
    row('response_item', { type: 'function_call', name: 'exec_command', call_id: callId, arguments: JSON.stringify({ cmd: command }) }),
    row('event_msg', { type: 'item_completed', item: { type: 'CommandExecution', id: callId, command: ['/bin/sh', '-c', command],
      cwd, status: 'completed', exit_code: 0, aggregated_output: first + '\n' + second } }),
    row('response_item', { type: 'function_call_output', call_id: callId, output: first })))
  await tail.refresh()
  const items = tail.audit.ledger.view(tail.audit.provider).sources.flatMap(group => group.items)
  const { memoryKey } = await importSource('../../kite/hooks/view.ts')
  assert.deepEqual(items.map(item => item.title).sort(), ['HARBOR_SECRET_KEY', 'ORCHARD_SECRET_KEY'])
  assert.deepEqual(items.filter(item => tail.audit.providerItems.has(memoryKey(item))).map(item => item.title), ['ORCHARD_SECRET_KEY'])
})

test('a direct shell sandbox refusal without a completion records only a failed attempt', async t => {
  const { id, tail, file, write } = await fixture(t)
  const refusal = 'sandbox-exec: sandbox_apply: Operation not permitted'
  await write(file(), rows(header(id),
    row('response_item', { type: 'function_call', name: 'exec_command', call_id: 'refused', arguments: JSON.stringify({ cmd: 'cat .env' }) }),
    row('response_item', { type: 'function_call_output', call_id: 'refused', output: refusal })))
  await tail.refresh()
  assert.equal(tail.audit.failures, 1)
  assert.equal(tail.audit.ledger.view(tail.audit.provider).sources.flatMap(group => group.items).length, 0)
})
