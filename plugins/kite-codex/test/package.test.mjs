import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const pluginRoot = new URL('../', import.meta.url)
const WINDOWS_HOOK = "node -e \"import(require('node:url').pathToFileURL(process.env.PLUGIN_ROOT+'/dist/hook.mjs').href)\""
const json = async path => JSON.parse(await readFile(new URL(path, pluginRoot), 'utf8'))

test('the installed plugin waits for post-tool messages and runs other hooks in the background', async () => {
  const manifest = await json('.codex-plugin/plugin.json')
  const { hooks } = await json(manifest.hooks)
  assert.deepEqual(Object.keys(hooks).sort(), ['PostToolUse', 'PreToolUse', 'SessionStart', 'Stop', 'UserPromptSubmit'])
  for (const [event, groups] of Object.entries(hooks)) {
    const command = groups[0].hooks[0]
    assert.equal(command.type, 'command')
    assert.equal(command.async, event !== 'PostToolUse')
    assert.equal(command.command, 'node "${PLUGIN_ROOT}/dist/hook.mjs"')
    assert.equal(command.commandWindows, WINDOWS_HOOK)
    assert.doesNotMatch(command.commandWindows, /[%$`&|<>^]/)
  }
  assert.equal(manifest.mcpServers, undefined)
})

test('the lockfile names the version it locks', async () => {
  const [pkg, lock] = await Promise.all([json('package.json'), json('package-lock.json')])
  assert.deepEqual([lock.name, lock.version, lock.packages[''].name, lock.packages[''].version], [pkg.name, pkg.version, pkg.name, pkg.version])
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
