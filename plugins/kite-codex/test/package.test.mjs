import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const pluginRoot = new URL('../', import.meta.url)
const WINDOWS_HOOK = "node -e \"import(require('node:url').pathToFileURL(process.env.PLUGIN_ROOT+'/dist/hook.mjs').href)\""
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
    assert.equal(command.commandWindows, WINDOWS_HOOK)
    assert.doesNotMatch(command.commandWindows, /[%$`&|<>^]/)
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

test('hook trust uses the platform command', async () => {
  const { importSource } = await import('./source.mjs')
  const { declarationHash } = await importSource('../src/trust.ts')
  const manifest = await json('.codex-plugin/plugin.json')
  const { hooks } = await json(manifest.hooks)
  const group = hooks.PreToolUse[0]
  const handler = group.hooks[0]
  const windows = declarationHash('pre_tool_use', group, handler, true)
  assert.notEqual(windows, declarationHash('pre_tool_use', group, handler, false))
  assert.equal(windows, declarationHash('pre_tool_use', group, { ...handler, command: handler.commandWindows }, false))
})

test('the Windows hook reads PLUGIN_ROOT and stdin verbatim', async t => {
  const { execFileSync, execSync } = await import('node:child_process')
  const { copyFileSync, mkdtempSync, mkdirSync, readdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const base = mkdtempSync(join(tmpdir(), 'kite-hooks-'))
  t.after(() => rmSync(base, { force: true, recursive: true }))
  const root = join(base, "Émilie's 记忆 & ^ %PATH% #")
  mkdirSync(join(root, 'dist'), { recursive: true })
  writeFileSync(join(root, 'dist', 'hook.mjs'), "process.stdin.pipe(process.stdout)\n")
  const script = WINDOWS_HOOK.match(/^node -e "(.*)"$/)[1]
  const env = { ...process.env, PLUGIN_ROOT: root, HOME: base, USERPROFILE: base, CODEX_HOME: join(base, 'codex'), KITE_HOME: join(base, 'kite') }
  const runs = [options => execFileSync(process.execPath, ['-e', script], options)]
  if (process.platform === 'win32') {
    runs.push(
      options => execSync(WINDOWS_HOOK, { ...options, shell: 'cmd.exe' }),
      // The Codex runner supplies the outer quote pair around the raw /C command.
      options => execFileSync('cmd.exe', ['/C', '"' + WINDOWS_HOOK + '"'], { ...options, windowsVerbatimArguments: true }),
      options => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_HOOK], options),
    )
  }
  const input = JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'fixture' })
  for (const run of runs) assert.equal(run({ env, input, encoding: 'utf8' }).trim(), input)
  copyFileSync(new URL('dist/hook.mjs', pluginRoot), join(root, 'dist', 'hook.mjs'))
  for (const [i, run] of runs.entries()) {
    const data = join(base, 'data-' + i)
    assert.equal(run({ env: { ...env, PLUGIN_DATA: data }, input, encoding: 'utf8' }).trim(), '')
    assert.ok(readdirSync(data).some(file => /^thread-[a-f0-9]{64}$/.test(file)))
  }
})

test('the Windows pane requires an absolute executable path', async () => {
  const { importSource } = await import('./source.mjs')
  const { runnableKite } = await importSource('../src/claude.ts')
  assert.equal(runnableKite('C:\\Program Files\\Python\\Scripts\\kite.exe', true), true)
  assert.equal(runnableKite('\\\\host\\share\\kite.EXE', true), true)
  assert.equal(runnableKite('C:/kite.exe', true), true)
  assert.equal(runnableKite('//host/share/kite.exe', true), false)
  for (const refused of ['C:\\Users\\a\\kite.cmd', 'C:\\Users\\a\\kite.bat', '\\kite.exe', 'kite.exe', 'C:kite.exe']) {
    assert.equal(runnableKite(refused, true), false, refused)
  }
  assert.equal(runnableKite('/usr/local/bin/kite', false), true)
  assert.equal(runnableKite('bin/kite', false), false)
})
