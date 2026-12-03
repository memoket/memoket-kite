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
