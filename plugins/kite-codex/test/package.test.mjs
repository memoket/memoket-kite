import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const pluginRoot = new URL('../', import.meta.url)
const json = async path => JSON.parse(await readFile(new URL(path, pluginRoot), 'utf8'))

test('the installed package resolves its own async hooks and stdio server', async () => {
  const manifest = await json('.codex-plugin/plugin.json')
  const { hooks } = await json(manifest.hooks)
  assert.deepEqual(Object.keys(hooks).sort(), ['PostToolUse', 'PreToolUse', 'SessionStart', 'Stop', 'UserPromptSubmit'])
  for (const groups of Object.values(hooks)) {
    const command = groups[0].hooks[0]
    assert.equal(command.type, 'command')
    assert.equal(command.async, true)
    assert.equal(command.command, 'node "${PLUGIN_ROOT}/dist/hook.mjs"')
  }
  const { kite } = (await json(manifest.mcpServers)).mcpServers
  assert.equal(kite.command, 'node')
  assert.equal(kite.cwd, '.')
  assert.deepEqual(kite.args, ['dist/server.mjs'])
})

test('the pane server is given every environment variable it reads: Codex starts it with a short default list', async () => {
  const { artifacts } = await import('../build.mjs')
  const manifest = await json('.codex-plugin/plugin.json')
  const { kite } = (await json(manifest.mcpServers)).mcpServers
  const server = (await artifacts()).get('server.mjs')
  // The bundler can rename a local `env` to `env2`.
  const read = new Set([...server.matchAll(/\benv\d*\??\.([A-Z][A-Z0-9_]*)\b/g)].map(match => match[1]))
  assert.ok(read.has('KITE_HOME'))
  // Codex gives these to hooks only. The server falls back to the plugin's own folder and Codex's data folder.
  for (const hookOnly of ['PLUGIN_DATA', 'PLUGIN_ROOT']) read.delete(hookOnly)
  // `kite handoff to-claude`, started from the pane, finds Codex through it.
  read.add('KITE_CODEX')
  assert.deepEqual([...kite.env_vars].sort(), [...read].sort())
})

test('the lockfile names the version it locks', async () => {
  const [pkg, lock] = await Promise.all([json('package.json'), json('package-lock.json')])
  assert.deepEqual([lock.name, lock.version, lock.packages[''].name, lock.packages[''].version], [pkg.name, pkg.version, pkg.name, pkg.version])
})
