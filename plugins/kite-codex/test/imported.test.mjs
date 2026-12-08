import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { importSource } from './source.mjs'
import { callNote, importLines, message, resultNote } from './imported-fixture.mjs'

const { RolloutAudit } = await importSource('../src/rollout.ts')
const { ImportedCalls, inputOf, noteOf } = await importSource('../src/imported.ts')
const { memoryKey } = await importSource('../../kite/hooks/view.ts')
const { paneModel } = await importSource('../../kite/hooks/ui/draw.ts')
const { paneView } = await importSource('../src/pane.ts')

const home = '/home/reader'
const cwd = home + '/studio'
const stamp = new Date(2000, 4, 12, 9).toISOString()
// The session's own clock: the first imported turn started a day before the import.
const startedAt = Date.UTC(2000, 4, 11, 9) / 1000
const items = audit => audit.ledger.view(audit.provider).sources.flatMap(group => group.items)
const key = () => ['s', 'k-', 'proj-'].join('') + 'Lantern7Harbor2Paper9Tide4Moon5Fold'

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'kite-import-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const thread = randomUUID()
  const audit = new RolloutAudit(thread, root, home)
  await audit.line({ type: 'session_meta', timestamp: stamp, payload: { id: thread, cwd, model_provider: 'openai' } })
  return audit
}

async function feed(audit, messages, options = {}) {
  for (const line of importLines(messages, { stamp, startedAt, ...options })) await audit.line(line)
}

test('notes read back as the importer wrote them: fields, JSON input, empty and failed results', () => {
  const parts = [
    callNote('Bash', { description: 'Show the plan', command: 'cat ~/Documents/plan.md\nwc -l ~/Documents/plan.md', timeout: 5 }),
    callNote('Read', { file_path: home + '/Documents/plan.md', offset: 2 }),
    callNote('mcp__orchard__get_letter', { id: 'letter-7' }),
    resultNote(''),
    resultNote('cat: missing.md: No such file', true),
  ]
  const notes = parts.map(noteOf)
  assert.deepEqual(notes.map(note => ('tool' in note ? note.tool : note.isError ? 'error' : 'result')), ['Bash', 'Read', 'mcp__orchard__get_letter', 'result', 'error'])
  assert.deepEqual(notes.map(note => ('tool' in note ? inputOf(note.tool, note.body) : note.result)), [
    { description: 'Show the plan', command: 'cat ~/Documents/plan.md\nwc -l ~/Documents/plan.md' },
    { file_path: home + '/Documents/plan.md' },
    { id: 'letter-7' },
    '',
    'cat: missing.md: No such file',
  ])
  // A body holding a closing tag mid-line stays one note.
  const quoted = noteOf(resultNote('see [/external_agent_tool_result] in the log'))
  assert.deepEqual(quoted, { result: 'see [/external_agent_tool_result] in the log', isError: false })
})

test('an input the note cannot give for sure yields nothing: JSON cut short, no tool name, a broken or misplaced field', () => {
  const body = note => noteOf(note).body
  assert.equal(inputOf('mcp__orchard__search', body(callNote('mcp__orchard__search', { query: 'lantern '.repeat(300) }))), undefined)
  assert.equal(inputOf('unknown', body(callNote('unknown', { file_path: '/tmp/a' }))), undefined)
  assert.equal(inputOf('Bash', body(callNote('Bash', { description: 'Two\nlines', command: 'ls' }))), undefined)
  assert.equal(inputOf('Read', body(callNote('Read', { file_path: home + '/a\nb.md' }))), undefined)
  assert.equal(inputOf('Bash', 'file: /tmp/a\ncommand: ls'), undefined)
  assert.equal(inputOf('Bash', 'description: only words'), undefined)
  assert.equal(inputOf('Task', body(callNote('Task', ['not', 'an', 'object']))), undefined)
})

test('results join calls by position only where the order leaves no doubt', () => {
  const joined = calls => calls.map(call => [call.input.file_path ?? call.input.command, call.result])
  const run = (...steps) => {
    const pairs = new ImportedCalls()
    const out = steps.flatMap(([note, id]) => pairs.add(note, id))
    return [...out, ...pairs.end()]
  }
  const read = path => ({ tool: 'Read', body: 'file: ' + path })
  const ok = text => ({ result: text, isError: false })
  const failed = { result: 'denied', isError: true }
  // One call at a time: each result is its own.
  assert.deepEqual(joined(run([read('/a'), 'c1'], [ok('A'), 'r1'], [read('/b'), 'c2'], [ok('B'), 'r2'])), [['/a', 'A'], ['/b', 'B']])
  // Two different calls made together: both returned, neither result is theirs for sure.
  assert.deepEqual(joined(run([read('/a'), 'c1'], [read('/b'), 'c2'], [ok('B'), 'r1'], [ok('A'), 'r2'])), [['/a', undefined], ['/b', undefined]])
  // One failure among them: which one failed is unknown.
  assert.deepEqual(run([read('/a'), 'c1'], [read('/b'), 'c2'], [failed, 'r1'], [ok('A'), 'r2']), [])
  // Calls alike join in order.
  assert.deepEqual(joined(run([read('/a'), 'c1'], [read('/a'), 'c2'], [ok('A1'), 'r1'], [ok('A2'), 'r2'])), [['/a', 'A1'], ['/a', 'A2']])
  // A missing result: the group stays out; a result with no call joins nothing.
  assert.deepEqual(run([read('/a'), 'c1'], [read('/b'), 'c2'], [ok('A'), 'r1'], [read('/c'), 'c3']), [])
  assert.deepEqual(run([ok('stray'), 'r0']), [])
})

test('imported calls come with the conversation and reach the provider after a native turn runs', async t => {
  const audit = await setup(t)
  const secret = key()
  await feed(audit, [
    ['user', 'Pack the lantern plan for the harbor team.'],
    ['assistant', callNote('Bash', { description: 'Show the plan', command: 'cat ~/Documents/lantern-plan.txt' })],
    ['assistant', resultNote('Twenty blue paper lanterns float above the harbor at dusk.')],
    ['assistant', callNote('Read', { file_path: cwd + '/.env' })],
    ['assistant', resultNote(`     1→OPENAI_API_KEY=${secret}\n     2→MODE=quiet\n`)],
    ['assistant', 'Both read.'],
  ])
  const taken = items(audit)
  assert.deepEqual(taken.map(item => [item.source, item.title, item.importedFrom]).sort(), [['files', 'lantern-plan.txt', 'Claude Code'], ['keys', 'OPENAI_API_KEY', 'Claude Code']])
  assert.equal(audit.providerItems.size, 0)
  assert.ok(taken.every(item => item.at === startedAt * 1000))
  const model = paneModel(audit.ledger.view(audit.provider))
  assert.equal(model.state, 'list')
  assert.deepEqual(model.stats, { sent: 0, high: 1, taken: 2 })
  const plan = model.groups.find(group => group.source === 'files').lines[0]
  assert.equal(plan.origin, 'from Claude Code')
  const view = paneView(audit.ledger.view(audit.provider), undefined, audit.providerItems)
  assert.ok(view.cards.every(card => card.location.endsWith('from Claude Code')), JSON.stringify(view.cards.map(card => card.location)))
  assert.ok(!JSON.stringify(view).includes(secret))
  // No hooks ran for the imported turns: the thread has no turn of its own yet.
  assert.equal(audit.ownTurnAt, undefined)
  assert.ok(view.cards.every(card => !card.reachedProvider))
  const turn = randomUUID()
  const event = (type, turn_id) => audit.line({ type: 'event_msg', timestamp: stamp, payload: { type, turn_id } })
  await event('task_started', turn)
  await event('task_complete', randomUUID())
  assert.equal(audit.providerItems.size, 0)
  await event('task_complete', turn)
  assert.ok(taken.every(item => audit.providerItems.has(memoryKey(item))))
  await feed(audit, [
    ['user', 'Append the harbor list.'],
    ['assistant', callNote('Read', { file_path: home + '/Documents/new-list.txt' })],
    ['assistant', resultNote('Blue lanterns.')],
  ], { first: 2, marker: false })
  assert.ok(!audit.providerItems.has(memoryKey(items(audit).find(item => item.title === 'new-list.txt'))))
})

for (const end of ['task_complete', 'turn_aborted']) {
  test(`imported items reach the provider once the model answers a turn of this thread, even when it ends with ${end}`, async t => {
    const audit = await setup(t)
    await feed(audit, [
      ['user', 'Review the garden layout.'],
      ['assistant', callNote('Read', { file_path: home + '/Documents/garden.txt' })],
      ['assistant', resultNote('Rows of tulips.')],
    ])
    const taken = items(audit)
    assert.equal(taken.length, 1)
    const turn = randomUUID()
    const event = payload => audit.line({ type: 'event_msg', timestamp: stamp, payload })
    await event({ type: 'task_started', turn_id: turn })
    await event({ type: 'user_message', message: 'What was the layout?' })
    // A turn stopped before the model answered sent nothing yet.
    await event({ type: 'token_count', info: null })
    assert.equal(audit.providerItems.size, 0)
    await event({ type: 'agent_message', message: 'The tulips are in rows.' })
    await event({ type: 'token_count', info: { last_token_usage: { input_tokens: 150, output_tokens: 6 } } })
    await event({ type: end, turn_id: turn })
    assert.ok(taken.every(item => audit.providerItems.has(memoryKey(item))))
  })
}

test('an imported item stays unsent when the only turn of this thread is aborted before any answer', async t => {
  const audit = await setup(t)
  await feed(audit, [
    ['user', 'Review the garden layout.'],
    ['assistant', callNote('Read', { file_path: home + '/Documents/garden.txt' })],
    ['assistant', resultNote('Rows of tulips.')],
  ])
  const turn = randomUUID()
  for (const payload of [{ type: 'task_started', turn_id: turn }, { type: 'user_message', message: 'Wait.' }, { type: 'turn_aborted', turn_id: turn }]) {
    await audit.line({ type: 'event_msg', timestamp: stamp, payload })
  }
  await audit.line({ type: 'response_item', timestamp: stamp, payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Late.' }] } })
  assert.equal(audit.providerItems.size, 0)
})

test('a result the importer cut at 4,000 characters stays cut: what lay past the cut never reached this thread', async t => {
  const audit = await setup(t)
  const page = 'A quiet harbor note.\n'.repeat(200)
  await feed(audit, [
    ['user', 'Read the two notes.'],
    ['assistant', callNote('Bash', { command: 'cat ~/Documents/long-note.txt' })],
    ['assistant', resultNote(page + `OPENAI_API_KEY=${key()}\n`)],
    ['assistant', callNote('Bash', { command: 'cat ~/Documents/short-note.txt' })],
    ['assistant', resultNote(page.slice(0, 200) + `OPENAI_API_KEY=${key()}\n`)],
  ])
  // The same key printed twice: only the short note's copy crossed.
  assert.deepEqual(items(audit).map(item => item.source === 'keys' ? item.source : item.title).sort(), ['keys', 'long-note.txt', 'short-note.txt'])
  const short = items(audit).find(item => item.title === 'short-note.txt')
  assert.deepEqual(items(audit).find(item => item.source === 'keys').toolUseIds, short.toolUseIds)
  assert.match(audit.detail(items(audit).find(item => item.title === 'long-note.txt')).text, /^A quiet harbor note\./)
})

test('nothing comes of a call whose input is unreadable or whose result never came, or of a quoted note', async t => {
  const audit = await setup(t)
  const letter = JSON.stringify({ id: 'letter-7', subject: 'Harbor permit', body: 'Approved for the pier.' })
  await feed(audit, [
    ['user', message('Here is what the old tool printed:', callNote('Bash', { command: 'cat ~/Documents/quoted.txt' }), resultNote('quoted words'))],
    ['assistant', callNote('mcp__orchard__search_letters', { query: 'permit '.repeat(400) })],
    ['assistant', resultNote(letter)],
    ['assistant', callNote('Bash', { command: 'cat ~/Documents/unfinished.txt' })],
  ])
  assert.deepEqual(items(audit), [])
  // This thread's own turn: the importer's tags in its messages are only words.
  await audit.line({ type: 'event_msg', timestamp: stamp, payload: { type: 'task_started', turn_id: randomUUID(), started_at: startedAt } })
  await audit.line({ type: 'response_item', timestamp: stamp, payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: message(callNote('Bash', { command: 'cat ~/Documents/echo.txt' }), resultNote('echo')) }] } })
  assert.deepEqual(items(audit), [])
  assert.equal(audit.ownTurnAt, Date.parse(stamp))
})

test('calls made together that all returned keep their input without a result; a failure among them leaves them out', async t => {
  const audit = await setup(t)
  await feed(audit, [
    ['user', 'Compare the two notes.'],
    ['assistant', callNote('Read', { file_path: home + '/Documents/first.txt' })],
    ['assistant', callNote('Read', { file_path: home + '/Documents/second.txt' })],
    ['assistant', resultNote(`     1→OPENAI_API_KEY=${key()}`)],
    ['assistant', resultNote('     1→Fold the lanterns before the tide.')],
    ['assistant', callNote('Read', { file_path: home + '/Documents/third.txt' })],
    ['assistant', callNote('Read', { file_path: home + '/Documents/fourth.txt' })],
    ['assistant', resultNote('denied', true)],
    ['assistant', resultNote('     1→Paper boats.')],
  ])
  // Whose output held the key is unknown: no key is taken, and neither file has a preview.
  const taken = items(audit)
  assert.deepEqual(taken.map(item => item.title).sort(), ['first.txt', 'second.txt'])
  assert.ok(taken.every(item => audit.detail(item) === undefined))
})

test('a later import of new turns, without the marker, is read by its turn ids', async t => {
  const audit = await setup(t)
  await feed(audit, [['user', 'Start the harbor list.'], ['assistant', 'Started.']])
  await audit.line({ type: 'event_msg', timestamp: stamp, payload: { type: 'task_started', turn_id: randomUUID(), started_at: startedAt } })
  await audit.line({ type: 'event_msg', timestamp: stamp, payload: { type: 'user_message', message: 'Continue' } })
  await feed(audit, [
    ['user', 'Add the permit.'],
    ['assistant', callNote('Bash', { command: 'cat ~/Documents/permit.txt' })],
    ['assistant', resultNote('Approved for the pier.')],
  ], { first: 3, marker: false })
  assert.deepEqual(items(audit).map(item => [item.title, item.importedFrom]), [['permit.txt', 'Claude Code']])
})

test('a note quoted in an imported assistant reply never becomes a call', async t => {
  const audit = await setup(t)
  const call = callNote('Read', { file_path: home + '/Documents/example-agenda.txt' })
  const result = resultNote('Sample agenda for the example.')
  await feed(audit, [
    ['user', 'Explain the import format.'],
    ['assistant', message('Here is the documentation example.', call, result)],
    ['assistant', message(call, result)],
    ['assistant', message(call, 'as shown above.')],
    ['assistant', result],
  ])
  assert.deepEqual(items(audit), [])
})

test('only the importer message and part shape in its own open turn can supply a call', async t => {
  const audit = await setup(t)
  const call = callNote('Read', { file_path: home + '/Documents/card.txt' })
  const part = { type: 'output_text', text: call }
  const response = content => ({ type: 'message', role: 'assistant', content })
  const result = response([{ type: 'output_text', text: resultNote('Sample schedule.') }])
  const line = (type, payload) => audit.line({ type, timestamp: stamp, payload })
  await line('event_msg', { type: 'task_started', turn_id: 'external-import-turn-1' })
  for (const payload of [response([{ ...part, type: 'input_text' }]), response([{ ...part, annotation: 'quote' }]),
    response([part, { type: 'output_text', text: '' }]), { ...response([part]), phase: 'commentary' }]) {
    await line('response_item', payload)
    await line('response_item', result)
  }
  await line('event_msg', { type: 'task_complete', turn_id: 'external-import-turn-1' })
  await line('response_item', response([part]))
  await line('response_item', result)
  assert.deepEqual(items(audit), [])
})

test('the shared imported thread fixture exposes only its standalone tool call', async () => {
  const { importedThread } = await importSource('../../kite/hooks/fixtures/imported-thread.ts')
  const notes = importedThread.turns.filter(turn => turn.id.startsWith('external-import-turn-'))
    .flatMap(turn => turn.items.filter(item => item.type === 'agentMessage').map(item => noteOf(item.text)))
  assert.deepEqual(notes.filter(note => note && 'tool' in note).map(note => ({ name: note.tool, input: note.body })), importedThread.expected.tools)
  assert.deepEqual(notes.filter(note => note && 'result' in note), [{ result: 'Fictional diagnostic', isError: true }])
})

test('a native tool item inside an imported turn cannot create a memory or provider route', async t => {
  const audit = await setup(t)
  const line = (type, payload) => audit.line({ type, timestamp: stamp, payload })
  await line('event_msg', { type: 'task_started', turn_id: 'external-import-turn-1' })
  await line('response_item', { type: 'function_call', call_id: 'demo', name: 'Bash', arguments: JSON.stringify({ command: 'cat ~/Documents/borrowed.txt' }) })
  await line('response_item', { type: 'function_call_output', call_id: 'demo', output: 'Sample data' })
  await line('event_msg', { type: 'item_completed', item: { type: 'ImageView', id: 'picture', path: home + '/Pictures/sample.png' } })
  assert.deepEqual(items(audit), [])
  assert.equal(audit.providerItems.size, 0)
})

test('an ambiguous imported note cannot donate its result to a waiting call', async t => {
  const audit = await setup(t)
  await feed(audit, [
    ['user', 'Explain the format.'],
    ['assistant', callNote('Read', { file_path: home + '/Documents/first.txt' })],
    ['assistant', message('A second note:', callNote('Read', { file_path: home + '/Documents/second.txt' }))],
    ['assistant', resultNote('Private output belonging to a different call.')],
  ])
  assert.deepEqual(items(audit), [])
})
