import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { importSource } from './source.mjs'

const { hookCall, assessCall } = await importSource('../src/adapter.ts')
const { readProvider, providerName } = await importSource('../src/provider.ts')
const home = '/home/reader'
const ctx = { cwd: '/work', home, salt: 'fixture-salt', repoOf: () => undefined }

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
    assert.equal(take.connector, 'paper_mail')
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

test('provider comes from the thread selection and configuration', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kite-provider-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'config.toml'), "forced_login_method = 'chatgpt'\n")
  assert.equal(await readProvider(dir), 'OpenAI')
  await writeFile(join(dir, 'config.toml'), "model_provider = 'demo'\nopenai_base_url = 'https://gateway.example/edge/v1'\n[model_providers.demo]\nbase_url = 'https://user:pass@model.example:8080/private/path?q=x'\n")
  assert.equal(await readProvider(dir), 'model.example')
  assert.equal(await readProvider(dir, 'openai'), 'gateway.example')
  assert.equal(providerName({}, 'ollama'), 'On this machine')
  assert.equal(providerName({}, 'lmstudio', 'https://lab.example/v1'), 'lab.example')
  assert.equal(providerName({ openai_base_url: 'http://[::1]:9000' }), 'On this machine')
  assert.equal(providerName({ profile: 'demo', profiles: { demo: { model_provider: 'lmstudio' } } }), 'On this machine')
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
