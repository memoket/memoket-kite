import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { event, importSource } from './source.mjs'

const { writes } = await importSource('../../kite/hooks/fixtures/writes.ts')
const entry = fileURLToPath(new URL('../dist/hook.mjs', import.meta.url))
const answer = json => ({ structuredContent: { result: JSON.stringify(json) } })

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'kite-notice-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const base = join(dir, 'state')
  const env = { ...process.env, KITE_HOME: join(dir, 'kite'), PLUGIN_DATA: base }
  async function run(payload) {
    const result = await new Promise((done, fail) => {
      const child = execFile(process.execPath, [entry], { env, cwd: dir, timeout: 15000 }, (error, text, stderr) => {
        if (error) fail(error)
        else done({ text, stderr })
      })
      child.stdin.end(Buffer.isBuffer(payload) ? payload : JSON.stringify(payload))
    })
    assert.equal(result.stderr, '')
    if (!result.text) return ''
    const message = JSON.parse(result.text)
    assert.deepEqual(Object.keys(message), ['systemMessage'])
    assert.doesNotMatch(message.systemMessage, /[\r\n]/)
    return message.systemMessage
  }
  return { env, base, run }
}

test('only memory events can create a notice marker, and it contains no text', async t => {
  const { run, base } = await fixture(t)
  const payload = event('first', 'mcp__kite_memory__overview', {}, { notes: [{ id: 'n1', text: 'Sprint goals' }] })
  assert.equal(await run({ ...payload, tool_name: 'Bash' }), '')
  assert.equal(await run({ ...payload, hook_event_name: 'PreToolUse' }), '')
  assert.equal(await run(Buffer.from('{bad')), '')
  const bytes = Buffer.from(JSON.stringify(payload))
  bytes[bytes.indexOf('Sprint')] = 0xff
  assert.equal(await run(bytes), '')
  assert.equal(await run({ ...payload, tool_response: 'Z'.repeat(16 * 1024 * 1024) }), '')
  await assert.rejects(readdir(base), { code: 'ENOENT' })
  const expected = 'KITE: 1 note read (Sprint goals). 0 held.'
  assert.equal(await run(payload), expected)
  const files = await readdir(base)
  assert.equal(files.length, 1)
  assert.match(files[0], /^notice-[a-f0-9]{64}$/)
  assert.equal((await stat(join(base, files[0]))).size, 0)
  assert.equal(await run({ ...payload, session_id: 'another-thread' }), expected)
})

test('the duplicate cache trims old empty markers and keeps the new call', async t => {
  const { run, base } = await fixture(t)
  await mkdir(base)
  const path = n => join(base, 'notice-' + n.toString(16).padStart(64, '0'))
  for (let i = 0; i < 512; i++) await writeFile(path(i), '')
  await writeFile(path(512), 'other')
  const payload = event('first', 'mcp__kite_memory__overview', {}, { notes: [] })
  assert.equal(await run(payload), 'KITE: 0 notes read. 0 held.')
  assert.equal(await run(payload), '')
  assert.ok((await readdir(base)).length <= 512)
  assert.equal((await stat(path(512))).size, 5)
})

test('remember reports each outcome and only the keychain name once per call', async t => {
  const { run } = await fixture(t)
  const input = { notes: [{ text: 'InputCanary' }] }
  const payload = event('batch', 'functions.mcp__kite_memory__remember', input, answer(writes.remember))
  const expected = 'KITE: 2 new, 1 already stored, 1 merged, 1 superseded, 1 secret refused, 1 read-only, 1 blocked (forgotten text). Keychain (codex-password-baba).'
  assert.equal(await run(payload), expected)
  assert.equal(await run(payload), '')
  assert.equal(await run({ ...payload, tool_use_id: 'next' }), expected)
})

test('long keychain names keep the write notice within 256 characters', async t => {
  const { run } = await fixture(t)
  const placeholders = ['a100', 'b200', 'c300'].map(id => 'writer'.repeat(10) + '-password-' + id)
  const stored = [{ index: 0, id: 'n1', placeholders }]
  const refused = [{ index: 1, code: 'secret' }]
  const notice = await run(event('long', 'mcp__kite_memory__remember', {}, answer({ stored, refused })))
  assert.ok(notice.length <= 256)
  assert.match(notice, /^KITE: 1 new, 1 secret refused\./)
  assert.ok(notice.includes(placeholders[0]))
})

test('remember_conversation uses only counts from the visible result', async t => {
  const { run } = await fixture(t)
  const visible = writes.remember_conversation
  const { messages } = visible
  const hidden = { ...visible, facts: 99 }
  const result = {
    structuredContent: hidden,
    content: [
      { type: 'text', text: JSON.stringify(hidden), _meta: { 'codex/encryptedContent': true } },
      { type: 'text', text: JSON.stringify(visible) },
    ],
  }
  assert.equal(await run(event('session', 'mcp__kite_memory__remember_conversation', { messages }, result)),
    'KITE: 2 facts extracted, 1 value replaced by a placeholder, 3 sentences kept locally.')
})

test('forget separates removals from withdrawn sources without quoting identifiers', async t => {
  const { run } = await fixture(t)
  assert.equal(await run(event('forget', 'mcp__kite_memory__forget', {}, writes.forget)), "KITE: 1 note removed, 1 of the agent's sources withdrawn.")
})

test('unavailable and failed writes never display drafts, read results or diagnostics', async t => {
  const { run } = await fixture(t)
  const notes = [{ id: 'draft', text: 'Draft schedule' }]
  for (const name of ['remember', 'remember_conversation', 'forget']) {
    const tool = 'mcp__kite_memory__' + name
    assert.equal(await run(event(name, tool, { notes }, answer({ notes }))), 'KITE: Write result unavailable.')
    const error = { isError: true, content: [{ type: 'text', text: 'ErrorCanary' }] }
    assert.equal(await run(event(name + '-failed', tool, { notes }, error)), 'KITE: Call failed.')
  }
})

test('each KITE call has one notice, including repeated reads, empty results and holds', async t => {
  const { run } = await fixture(t)
  const whole = { id: 'whole-note', kind: 'fact', text: 'Sprint goals', by: 'codex', action: 'share' }
  const held = { id: 'held-note', kind: 'fact', classes: ['health'], by: 'claude-code', action: 'summary', held: 'ask' }
  const call = (id, tool, input, result) => event(id, 'mcp__kite_memory__' + tool, input, answer(result))
  const recall = call('first', 'recall', { query: 'sprint' }, { notes: [whole] })
  const message = 'KITE: 1 note read (Sprint goals). 0 held.'
  assert.deepEqual((await Promise.all([run(recall), run(recall)])).sort(), ['', message])
  assert.equal(await run({ ...recall, tool_use_id: 'second' }), message)
  assert.equal(await run(call('history', 'history', { note_id: held.id }, { notes: [held] })), 'KITE: 0 notes read. 1 held (1 Health).')
  assert.equal(await run(call('query', 'query', { plan: {} }, { notes: [] })), 'KITE: 0 notes read. 0 held.')
  assert.equal(await run(call('grant', 'request_access', { ids: [held.id], reason: 'Plan a visit' }, {
    granted: true, notes: [{ ...whole, id: held.id, text: 'Dentist on Friday' }],
  })), 'KITE: 1 note read (Health: Dentist on Friday). 0 held.')
})

test('a failed KITE call reports failure once without quoting diagnostics', async t => {
  const { run } = await fixture(t)
  const failed = event('failed', 'mcp__kite_memory__recall', { query: 'sprint' }, {
    isError: true, content: [{ type: 'text', text: 'Private error' }],
  })
  assert.equal(await run(failed), 'KITE: Call failed. No notes returned.')
  assert.equal(await run(failed), '')
})

test('an overview counts each held class once per note, including the distinct review notes', async t => {
  const { run } = await fixture(t)
  const held = { id: 'h1', classes: ['health'], held: 'ask', action: 'summary', title: 'Hidden title', source: 'Hidden source', text: 'Hidden body' }
  const result = {
    notes: [{ id: 'n1', text: 'Sprint goals' }, { id: 'n2', text: 'Standup time' }, held],
    review: { notes: [held, { id: 'n3', text: 'Launch moved up' }, { ...held, id: 'h2', classes: ['money', 'health', 'health'] }] },
    held_matches: 10,
  }
  const overview = event('overview', 'mcp__kite_memory__overview', {}, answer(result))
  assert.equal(await run(overview), 'KITE: 3 notes read (Sprint goals, Standup time, Launch moved up). 2 held (2 Health, 1 Money).')
})

test('held counts distinguish custom names from built-in classes', async t => {
  const { run } = await fixture(t)
  const held = { action: 'summary', classes: ['colleague_private', 'personal', 'colleague_private', 'mail_full'] }
  const notes = [{ ...held, id: 'h1' }, { ...held, id: 'h2', classes: ['mail_full'] }]
  assert.equal(await run(event('mixed', 'mcp__kite_memory__recall', {}, answer({ notes }))),
    'KITE: 0 notes read. 2 held (1 colleague_private, 1 Personal, 2 mail_full).')
})

test('memory notices prioritize custom classes with missing or unwritable hook storage', async t => {
  const { run, env, base } = await fixture(t)
  const classes = { mail_full: { tier: 'task', alert: true, words: ['investmentdraft'] } }
  await mkdir(env.KITE_HOME)
  await writeFile(join(env.KITE_HOME, 'policy.json'), JSON.stringify({ classes }))
  const notes = ['One', 'Two', 'Three', 'Investmentdraft'].map((text, i) => ({ id: 'n' + i, text }))
  const overview = event('priority', 'mcp__kite_memory__overview', {}, answer({ notes }))
  const expected = 'KITE: 4 notes read (mail_full: Investmentdraft, One, Two, +1 more). 0 held.'
  assert.equal(await run(overview), expected)
  delete env.PLUGIN_DATA
  const missing = await run(overview)
  env.PLUGIN_DATA = join(base, 'blocked')
  await writeFile(env.PLUGIN_DATA, '')
  assert.deepEqual([missing, await run(overview)], [expected, expected])
})

test('a long notice keeps both totals and summarizes omitted classes after whole counts', async t => {
  const { run } = await fixture(t)
  const classes = Array.from({ length: 100 }, (_, i) => 'project_client_terms_class_' + i)
  const notes = Array.from({ length: 5 }, (_, i) => ({ id: 'n' + i, text: 'Launch '.repeat(18) }))
  notes.push({ id: 'held', action: 'summary', classes })
  const message = await run(event('many', 'mcp__kite_memory__overview', {}, answer({ notes })))
  assert.ok(message.length <= 256)
  assert.match(message, /^KITE: 5 notes read .*\. 1 held \(1 project_client_terms_class_0, /)
  const omitted = Number(/\+(\d+) more classes\)\.$/.exec(message)?.[1])
  assert.ok(omitted > 0 && omitted < classes.length)
  const shown = classes.slice(0, classes.length - omitted).map(name => '1 ' + name)
  assert.ok(message.endsWith('(' + shown.join(', ') + ', +' + omitted + ' more classes).'))
})

test('the one-line notice stays short and separate from the contents of an encrypted block', async t => {
  const { run } = await fixture(t)
  const notes = Array.from({ length: 45 }, (_, n) => ({ id: 'n' + n, text: 'Launch '.repeat(18) }))
  notes.push({ id: 'held', action: 'summary', classes: ['client_terms'] })
  const result = {
    structuredContent: { notes: [{ id: 'suppressed', text: 'Suppressed text' }] },
    content: [
      { type: 'text', text: 'Encrypted bytes', _meta: { 'codex/encryptedContent': true } },
      { type: 'text', text: JSON.stringify({ notes }) },
    ],
  }
  const notice = await run(event('query', 'mcp__kite_memory__query', { plan: {} }, result))
  assert.match(notice, /^KITE: 45 notes read \(Launch .+\)\. 1 held \(1 client_terms\)\.$/)
  assert.ok(notice.length < 160)
  assert.doesNotMatch(notice, /Suppressed|Encrypted/)
})

test('long titles do not hide the per-class counts', async t => {
  const { run } = await fixture(t)
  const notes = Array.from({ length: 4 }, (_, n) => ({ id: 'n' + n, text: 'Sprint review '.repeat(10) }))
  const classes = ['health', 'money', 'family', 'identity', 'salary', 'legal', 'client_terms', 'contract_terms', 'project_costs', 'investments']
  notes.push({ id: 'held', action: 'summary', classes })
  const notice = await run(event('long', 'mcp__kite_memory__overview', {}, answer({ notes })))
  assert.ok(notice.endsWith('1 held (1 Health, 1 Money, 1 Family, 1 Identity, 1 Salary, 1 Legal, 1 client_terms, 1 contract_terms, 1 project_costs, 1 investments).'))
})
