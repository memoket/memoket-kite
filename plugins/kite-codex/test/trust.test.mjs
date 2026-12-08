import assert from 'node:assert/strict'
import { appendFile, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { importSource } from './source.mjs'

const { HooksTrust, alertHooks, declarationHash } = await importSource('../src/trust.ts')
const hooksFile = fileURLToPath(new URL('../hooks/hooks.json', import.meta.url))
const hashes = alertHooks(JSON.parse(await readFile(hooksFile, 'utf8')))
const state = (hook, hash) => `[hooks.state."kite@memoket:hooks/hooks.json:${hook}"]\ntrusted_hash = "${hash}"\n`
const both = state('pre_tool_use:0:0', hashes.get('pre_tool_use:0:0')) + state('post_tool_use:0:0', hashes.get('post_tool_use:0:0'))

async function codex(t) {
  const codexHome = await mkdtemp(join(tmpdir(), 'kite-trust-'))
  t.after(() => rm(codexHome, { recursive: true, force: true }))
  return { codexHome, config: join(codexHome, 'config.toml') }
}

test('the trust hash is the one Codex records for a command hook: placeholders as written, the command for this platform', () => {
  const handler = { type: 'command', command: 'node "${PLUGIN_ROOT}/dist/hook.mjs"', commandWindows: 'node "%PLUGIN_ROOT%/dist/hook.mjs"', async: true }
  // The hashes Codex 0.174 lists for these two hooks on macOS.
  assert.ok(declarationHash('pre_tool_use', {}, handler, false).startsWith('sha256:54eaa0c73655'))
  assert.ok(declarationHash('post_tool_use', {}, handler, false).startsWith('sha256:1126840b2c2f'))
  assert.equal(declarationHash('pre_tool_use', {}, { ...handler, timeout: 600 }, false), declarationHash('pre_tool_use', {}, handler, false))
  assert.notEqual(declarationHash('pre_tool_use', {}, handler, true), declarationHash('pre_tool_use', {}, handler, false))
  assert.deepEqual([...hashes.keys()], ['pre_tool_use:0:0', 'post_tool_use:0:0'])
})

test('trust found in place has no known start, before or after an unrelated edit and in a new reader', async t => {
  const { codexHome, config } = await codex(t)
  const past = new Date(2000, 0, 1)
  await writeFile(config, both)
  await utimes(config, past, past)
  const started = Date.now()
  const trust = new HooksTrust(codexHome, hooksFile)
  const first = await trust.read()
  assert.ok(first.trusted && first.changedAt >= started)
  await appendFile(config, '# An unrelated note.\n')
  assert.deepEqual(await trust.read(), first)
  const again = await new HooksTrust(codexHome, hooksFile).read()
  assert.ok(again.trusted && again.changedAt >= first.changedAt)
})

test('an edit elsewhere in config.toml leaves the time the reader saw the alert hooks become trusted as it was', async t => {
  const { codexHome, config } = await codex(t)
  const past = new Date(2000, 0, 1)
  const trust = new HooksTrust(codexHome, hooksFile)
  assert.equal((await trust.read()).trusted, false)
  await writeFile(config, both)
  await utimes(config, past, past)
  assert.deepEqual(await trust.read(), { trusted: true, changedAt: past.getTime() })
  await appendFile(config, '# An unrelated note.\nmodel = "fictional-model"\n')
  assert.deepEqual(await trust.read(), { trusted: true, changedAt: past.getTime() })
  await writeFile(config, both.replace('trusted_hash', 'enabled = false\ntrusted_hash'))
  const off = await trust.read()
  assert.equal(off.trusted, false)
  await writeFile(config, both)
  assert.ok((await trust.read()).changedAt > past.getTime())
})

test('trust counts per installation: one alert hook trusted in each of two installations is not trusted', async t => {
  const { codexHome, config } = await codex(t)
  const trust = new HooksTrust(codexHome, hooksFile)
  const entry = (plugin, hook) => `[hooks.state."${plugin}:hooks/hooks.json:${hook}"]\ntrusted_hash = "${hashes.get(hook)}"\n`
  const split = entry('kite@orchard', 'pre_tool_use:0:0') + entry('kite@memoket', 'post_tool_use:0:0')
  await writeFile(config, split)
  assert.equal((await trust.read()).trusted, false)
  await writeFile(config, split + entry('kite@memoket', 'pre_tool_use:0:0'))
  assert.equal((await trust.read()).trusted, true)
})

test('only both alert hooks trusted with their current hash count, never another hook of KITE or a stale hash', async t => {
  const { codexHome, config } = await codex(t)
  const trust = new HooksTrust(codexHome, hooksFile)
  const pre = hashes.get('pre_tool_use:0:0')
  for (const [i, text] of [
    state('session_start:0:0', pre) + state('stop:0:0', pre) + state('user_prompt_submit:0:0', pre),
    state('pre_tool_use:0:0', pre),
    both.replaceAll('sha256:', 'sha256:0'),
    both.replaceAll('kite@', 'other@'),
  ].entries()) {
    // Each version differs in size, so the next read sees a changed file.
    await writeFile(config, text + '#'.repeat(i + 1) + '\n')
    assert.equal((await trust.read()).trusted, false, text)
  }
  await writeFile(config, both.replaceAll('memoket', 'another-market'))
  assert.equal((await trust.read()).trusted, true)
})
