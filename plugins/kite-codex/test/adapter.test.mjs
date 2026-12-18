import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { importSource } from './source.mjs'

const { hookCall, assessCall } = await importSource('../src/adapter.ts')
const { readPolicy } = await importSource('../src/policy.ts')
const { readProvider, providerName } = await importSource('../src/provider.ts')
const home = '/home/reader'
const ctx = { cwd: '/work', home, salt: 'fixture-salt', repoOf: () => undefined }

test('Windows paths respect drive, share and folder boundaries', async () => {
  const { resolvePath } = await importSource('../../kite/hooks/paths.ts')
  const { classifyPath } = await importSource('../../kite/hooks/classify.ts')
  const home = 'C:\\Users\\Stan'
  const cwd = home + '\\repo'
  const windows = { ...ctx, cwd, home, cwdRepo: cwd }
  for (const [path, expected] of [
    ['D:\\archive\\report.txt', 'D:/archive/report.txt'],
    ['D:/archive/report.txt', 'D:/archive/report.txt'],
    ['D:\\..\\..', 'D:/'],
    ['D:/', 'D:/'],
    ['\\\\host\\share\\..\\archive\\report.txt', '//host/share/archive/report.txt'],
    ['//host/share/report.txt', '//host/share/report.txt'],
    ['..\\repo-old\\report.txt', 'C:/Users/Stan/repo-old/report.txt'],
    ['file:///D:/archive/report.txt', 'D:/archive/report.txt'],
  ]) {
    const abs = resolvePath(path, cwd, home)
    assert.equal(abs, expected)
    assert.equal(classifyPath(abs, windows).category, 'outside')
  }
  for (const path of ['sub\\readme.md', 'c:/USERS/Stan/Repo/readme.md']) {
    assert.equal(classifyPath(resolvePath(path, cwd, home), windows).ruleId, 'path.project')
  }
  const share = { ...windows, cwdRepo: '\\\\host\\share\\repo' }
  assert.equal(classifyPath('//HOST/share/repo/note', share).ruleId, 'path.project')
  assert.equal(classifyPath('//host/share2/repo/note', share).category, 'outside')
  assert.equal(classifyPath(resolvePath('~\\.aws\\credentials', cwd, home), windows).category, 'secret')
  assert.equal(resolvePath('a\\b', '/work', '/home/reader'), '/work/a\\b')
  assert.equal(resolvePath('C:\\a', '/work', '/home/reader'), '/work/C:\\a')
  assert.equal(resolvePath('//study/library', '/work', '/home/reader'), '/study/library')
})

function hook(tool, input, response) {
  return { hook_event_name: 'PostToolUse', cwd: '/work', session_id: 'sample-session', transcript_path: null,
    model: 'sample-model', permission_mode: 'default', turn_id: 'sample-turn', tool_name: tool, tool_input: input,
    tool_response: response, tool_use_id: 'sample-call' }
}

test('tool families enter the same classifier through hook payloads', async () => {
  const bash = hookCall(hook('Bash', { command: 'cat ~/Documents/sample.txt' }, 'Truncated sample output'))
  assert.equal(bash.resultText, 'Truncated sample output')
  assert.equal((await assessCall(bash, ctx, 1)).items[0].source, 'files')

  const patch = ['*** Begin Patch', '*** Add File: src/a.txt', '+new', '*** Update File: .env', '@@', '-old', '+new', '*** End Patch'].join('\n')
  const write = hookCall(hook('apply_patch', { command: patch }, 'Success. Updated the following files:\nA src/a.txt\nM .env'))
  assert.equal(write.tool, 'Write')
  assert.deepEqual(write.input.file_paths, ['src/a.txt', '.env'])
  assert.deepEqual((await assessCall(write, ctx, 1)).items, [])

  const picture = hookCall(hook('view_image', { path: home + '/Pictures/shore.jpg' }, [{ type: 'input_image', detail: 'original', image_url: 'data:image/png;base64,TEST' }]))
  assert.equal(picture.tool, 'Read')
  assert.equal(picture.resultText, '[image]')
  assert.equal((await assessCall(picture, ctx, 1)).items[0].kind, 'image')

  for (const server of ['paper_mail', 'codex_apps__paper_mail']) {
    const record = { id: 'thread-one', subject: 'Clinic appointment', body: 'A sample note.' }
    const mcp = hookCall(hook('mcp__' + server + '__get_message', { id: 'thread-one' }, { content: [{ type: 'text', text: JSON.stringify(record) }], structuredContent: record }))
    const take = await assessCall(mcp, ctx, 1)
    assert.equal(take.items[0].connector, 'paper_mail')
    assert.equal(take.items[0].source, 'mail')
    assert.equal(take.items[0].title, 'Clinic appointment')
    const error = hookCall(hook('mcp__' + server + '__send_message', { body: 'sample' }, { isError: true, content: [{ type: 'text', text: 'failed' }] }))
    const rejected = await assessCall(error, ctx, 1)
    assert.deepEqual(rejected.items, [])
    assert.equal(rejected.payloads, undefined)
  }

  const inputOnly = hook('Bash', { command: 'cat .env' })
  delete inputOnly.tool_response
  inputOnly.hook_event_name = 'PreToolUse'
  assert.equal(hookCall(inputOnly).resultText, undefined)
  assert.equal(hookCall({ hook_event_name: 'Stop' }), undefined)
})

test('custom policy words mark a read and a send to the provider still shows its host', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kite-adapter-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'policy.json')
  await writeFile(path, JSON.stringify({ classes: { bluebird: { tier: 'ask', alert: true, words: ['bluebird'] } } }))
  const { rules } = await readPolicy(path)
  const read = hookCall(hook('Bash', { command: 'cat ~/Documents/bluebird-notes.txt' }, 'Plain notes.'))
  const [item] = (await assessCall(read, ctx, 1, rules)).items
  assert.deepEqual([item.level, item.reason], ['high', 'bluebird'])
  assert.equal((await assessCall(read, ctx, 1)).items[0].level, 'ordinary')
  const send = hookCall(hook('Bash', { command: "curl -d 'notes' https://api.openai.com/v1/files" }, 'ok'))
  assert.deepEqual((await assessCall(send, ctx, 2, rules)).payloads.map(payload => payload.host), ['api.openai.com'])
})

for (const server of ['kite_memory', 'codex_apps__kite_memory']) {
  test(`shared memory hook results are recognized only on the local server (${server})`, async () => {
    const local = server === 'kite_memory'
    const note = { kind: 'fact', text: 'The sample kiln runs at dawn.' }
    const assess = (tool, input, result) => assessCall(hookCall(hook(`mcp__${server}__${tool}`, input, {
      structuredContent: { result: JSON.stringify(result) },
    })), ctx, 1)
    for (const [tool, args] of [['recall', { query: 'kiln' }], ['query', { plan: { where: { words: 'kiln' } } }]]) {
      const read = await assess(tool, args, { notes: [{ id: 'm1', ...note, by: 'claude-code', action: 'share', rule: 'kite.read.default' }] })
      assert.deepEqual(read.items.filter(item => item.source === 'shared').map(item => [item.title, item.writer]),
        local ? [[note.text, 'Claude Code']] : [])
      if (local) assert.equal(read.items[0].connector, 'kite_memory')
    }
    const history = await assess('history', { note_id: 'm1' }, { notes: [
      { id: 'm1', ...note, action: 'share', superseded_by: 'm2' },
      { id: 'm2', kind: 'fact', action: 'summary', classes: ['health'], rule: 'kite.read.sensitive' },
    ] })
    assert.deepEqual(history.items.filter(item => item.source === 'shared').map(item => [item.ref, item.depth]),
      local ? [['m1', 'full'], ['m2', 'subject']] : [])
    const remember = await assess('remember', { notes: [note] }, { stored: [{ index: 0, id: 'm2' }], refused: [], forgot: [] })
    assert.equal(remember.payloads, undefined)
    if (local) assert.deepEqual(remember.items, [])
  })
}

test('only the local server supplies KITE notes, including held and review rows', async () => {
  const { agent } = await importSource('../../kite/hooks/fixtures/agent.ts')
  const { sharedMemoryOp } = await importSource('../../kite/hooks/classify.ts')
  const { memoryNotice } = await importSource('../src/notices.ts')
  for (const [name, operation] of Object.entries(agent.tools)) {
    assert.equal(sharedMemoryOp('mcp__kite_memory__' + name), operation)
    assert.equal(sharedMemoryOp('mcp__codex_apps__kite_memory__' + name), undefined)
  }
  for (const alias of agent.aliases) assert.equal(sharedMemoryOp(alias), undefined)
  const call = hookCall(hook('mcp__kite_memory__overview', {}, { structuredContent: agent.overview }))
  const { items } = await assessCall(call, ctx, 1)
  assert.deepEqual(items.map(item => [item.writer, item.title]), [
    ['Codex', 'Sprint goals'], ['codex', 'Launch moved up'], ['Claude Code', ''],
  ])
  assert.equal(memoryNotice(items), 'KITE: 2 notes read (Sprint goals, Launch moved up). 1 held (1 Health).')
})

test('conversation writes belong only to the local shared server', async () => {
  const { sharedMemoryOp, judge } = await importSource('../../kite/hooks/classify.ts')
  const tool = 'mcp__kite_memory__remember_conversation'
  assert.equal(sharedMemoryOp(tool), 'store')
  assert.equal(sharedMemoryOp('mcp__codex_apps__kite_memory__remember_conversation'), undefined)
  const result = await judge({ tool, input: { messages: [{ role: 'user', content: 'Ship today.' }] } }, ctx)
  assert.equal(result.action, 'write')
  assert.equal(result.flags.isOutbound, false)
})

test('attachments retain their names and need an explicit audio kind for a waveform', async () => {
  const notes = [
    { id: 'm1', by: 'codex', text: 'Check the schedule.' },
    { id: 'codex.~0123456789abcdef', by: 'codex', text: 'Meeting in the orchard.' },
    { id: 'claude-code.~0123456789abcdef', by: 'claude-code', classes: ['health'], kind: 'fact' },
    { id: 'calls.~0123456789abcdef', by: 'calls', text: 'Budget meeting.', kind: 'audio' },
  ]
  const call = hookCall(hook('mcp__kite_memory__query', { plan: {} }, {
    structuredContent: { result: JSON.stringify({ notes }) },
  }))
  const { items } = await assessCall(call, ctx, 1)
  assert.deepEqual(items.map(item => item.writer), ['Codex', 'codex', 'claude-code', 'calls'])
  assert.deepEqual(items.filter(item => item.recording).map(item => item.writer), ['calls'])
})

test('the hook reads the provider from local configuration', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kite-provider-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'config.toml'), "forced_login_method = 'chatgpt'\n")
  assert.equal(await readProvider(dir), 'OpenAI')
  await writeFile(join(dir, 'config.toml'), "model_provider = 'demo'\nopenai_base_url = 'https://gateway.example/edge/v1'\n[model_providers.demo]\nbase_url = 'https://user:pass@model.example:8080/private/path?q=x'\n")
  assert.equal(await readProvider(dir), 'model.example')
})

test('the provider is named as in the cases the Python handoff runs too', async () => {
  const { cases } = JSON.parse(await readFile(new URL('../../../tests/fixtures/provider-names.json', import.meta.url), 'utf8'))
  assert.ok(cases.length > 0)
  for (const { id, config, modelProvider, ossBase, expect } of cases) {
    const settings = modelProvider ? { ...config, model_provider: modelProvider } : config
    assert.equal(providerName(settings, ossBase), expect, id)
  }
})

test('a configured Git push resolves its host entirely from local metadata', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kite-remote-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  // A checkout or URL rewrite inherited from the contributor could replace the fixture's remote.
  const inherited = Object.entries(process.env).filter(([key]) => key.startsWith('GIT_'))
  for (const [key] of inherited) delete process.env[key]
  process.env.GIT_CONFIG_GLOBAL = join(dir, 'empty.gitconfig')
  process.env.GIT_CONFIG_NOSYSTEM = '1'
  t.after(() => {
    delete process.env.GIT_CONFIG_GLOBAL
    delete process.env.GIT_CONFIG_NOSYSTEM
    Object.assign(process.env, Object.fromEntries(inherited))
  })
  await mkdir(join(dir, '.git', 'objects'), { recursive: true })
  await mkdir(join(dir, '.git', 'refs'), { recursive: true })
  await writeFile(join(dir, '.git', 'HEAD'), 'ref: refs/heads/demo\n')
  await writeFile(join(dir, '.git', 'config'), '[core]\nrepositoryformatversion = 0\n[remote "origin"]\nurl = https://git.example/fixture\n')
  const git = hookCall(hook('Bash', { command: 'git push origin main' }, 'ok'))
  const take = await assessCall(git, { ...ctx, cwd: dir }, 1)
  assert.equal(take.payloads[0].host, 'git.example')
})
