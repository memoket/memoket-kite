import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { promisify } from 'node:util'
import { importSource } from './source.mjs'

const day = 86_400_000
const thread = id => 'thread-' + createHash('sha256').update(id).digest('hex')
const entry = fileURLToPath(new URL('../dist/hook.mjs', import.meta.url))

test('Windows cleanup retries busy files and skips read-only files and junctions', { skip: process.platform !== 'win32' }, async t => {
  const { removeWindows } = await importSource('../../kite/hooks/windows-cleanup.ts')
  const base = await mkdtemp(join(tmpdir(), 'kite-console-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const paths = Array.from({ length: 42 }, (_, i) => join(base, i + '.jsonl'))
  for (const path of paths) await writeFile(path, 'keep')
  fs.chmodSync(paths[1], 0o444)
  const outside = join(base, 'other')
  await mkdir(outside)
  await writeFile(join(outside, 'log.jsonl'), 'keep')
  await symlink(outside, join(base, 'link'), 'junction')
  paths.push(join(base, 'link', 'log.jsonl'))
  let calls = 0
  const host = {
    env: { get: async name => process.env[name] },
    process: { run: async ([exe, ...argv], { env, timeoutMs }) => {
      // The file stays locked until cleanup retries.
      if (!calls++) argv[argv.length - 1] = `
        $held = [IO.File]::OpenRead($env:HELD)
        function Start-Sleep($Milliseconds) { $held.Dispose() }
      ` + argv.at(-1)
      const result = spawnSync(exe, argv, { env: { ...process.env, ...env, HELD: paths[0] }, timeout: timeoutMs })
      assert.ifError(result.error)
      return { exitCode: result.status }
    } },
  }
  await assert.rejects(removeWindows(host, paths), /Console cleanup failed/)
  assert.equal(calls, 3)
  assert.deepEqual((await readdir(base)).sort(), ['1.jsonl', 'link', 'other'])
  assert.equal(await readFile(join(outside, 'log.jsonl'), 'utf8'), 'keep')
  fs.chmodSync(paths[1], 0o600)
})

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kite-retention-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const data = join(root, 'state')
  await mkdir(data)
  const age = async (path, days) => {
    const stamp = new Date(Date.now() - days * day)
    await utimes(path, stamp, stamp)
  }
  const folder = async (id, days) => {
    const dir = join(data, thread(id))
    await mkdir(dir)
    await writeFile(join(dir, 'salt'), '')
    await age(join(dir, 'salt'), days)
    await age(dir, days)
    return dir
  }
  await mkdir(join(root, 'plugin'))
  async function hook(pluginData = data, eventName = 'Stop', preload, session = 'current') {
    const task = promisify(execFile)(process.execPath, [...(preload ? ['--import', preload] : []), entry], {
      env: { ...process.env, HOME: root, CODEX_HOME: join(root, 'codex'), KITE_HOME: join(root, 'kite'),
        KITE_MEMORY: join(root, 'memory.md'), PLUGIN_DATA: pluginData, PLUGIN_ROOT: join(root, 'plugin') },
    })
    task.child.stdin.end(JSON.stringify({ hook_event_name: eventName, session_id: session }))
    const { stdout, stderr } = await task
    assert.deepEqual([stdout, stderr], ['', ''])
  }
  return { root, data, folder, age, hook }
}

test('a detached hook removes old thread folders and keeps the current thread and recently changed entries', async t => {
  const { data, folder, age, hook } = await fixture(t)
  const stale = await folder('stale', 61)
  const current = await folder('current', 75)
  const active = await folder('active', 75)
  await writeFile(join(active, 'observation'), '')
  await age(active, 75)
  const empty = join(data, thread('empty'))
  await mkdir(empty)
  await age(empty, 61)
  const unrelated = join(data, 'thread-example')
  await mkdir(unrelated)
  await age(unrelated, 80)

  await hook(data, 'UnrecognizedEvent')
  assert.ok((await lstat(stale)).isDirectory())
  await hook()
  for (const path of [stale, empty]) await assert.rejects(lstat(path), { code: 'ENOENT' })
  for (const path of [current, active, unrelated]) assert.ok((await lstat(path)).isDirectory())
})

test('a thread resumed without a tool call keeps its folder: ordinary events refresh an hourly activity marker', async t => {
  const { data, folder, age, hook } = await fixture(t)
  await folder('current', 1)
  const resumed = await folder('resumed', 59)
  const idle = await folder('idle', 59)
  for (const event of ['SessionStart', 'UserPromptSubmit', 'Stop']) await hook(data, event, undefined, 'resumed')
  const marker = join(resumed, 'active')
  assert.ok((await lstat(marker)).isFile())
  assert.equal((await readFile(marker, 'utf8')), '')
  await age(marker, 1 / 48)
  const recent = (await lstat(marker)).mtimeMs
  await hook(data, 'Stop', undefined, 'resumed')
  assert.equal((await lstat(marker)).mtimeMs, recent)
  const { pruneThreads } = await importSource('../src/retention.ts')
  pruneThreads(data, 'current', undefined, Date.now() + 2 * day)
  assert.ok((await lstat(join(resumed, 'salt'))).isFile())
  await assert.rejects(lstat(idle), { code: 'ENOENT' })
})

test('the daily pass removes start markers no post hook took within an hour, in the active thread too, and keeps a running call\'s', async t => {
  const { root, data, age } = await fixture(t)
  const { observe } = await importSource('../src/alerts.ts')
  const { pruneThreads } = await importSource('../src/retention.ts')
  const env = { pluginData: data, pluginRoot: join(root, 'plugin'), codexHome: join(root, 'codex'), home: root, policyFile: join(root, 'policy.json') }
  const call = (session, id) => ({ session_id: session, cwd: root, tool_name: 'Bash', tool_use_id: id, tool_input: { command: 'pwd' } })
  const starts = async session => (await readdir(join(data, thread(session)))).filter(name => name.startsWith('start-'))
  for (const session of ['current', 'other']) {
    // Detached hooks can arrive in either order: each pre hook here lands after its own post hook.
    for (const id of ['first', 'second']) {
      await observe({ ...call(session, id), hook_event_name: 'PostToolUse', tool_response: '/fictional/garden' }, env)
      await observe({ ...call(session, id), hook_event_name: 'PreToolUse' }, env)
    }
    assert.equal((await starts(session)).length, 2)
    for (const name of await starts(session)) await age(join(data, thread(session), name), 1 / 12)
  }
  await observe({ ...call('current', 'running'), hook_event_name: 'PreToolUse' }, env)
  pruneThreads(data, 'current')
  assert.equal((await starts('current')).length, 1)
  assert.deepEqual(await starts('other'), [])
  assert.ok((await lstat(join(data, thread('other'), 'salt'))).isFile())
})

test('concurrent hooks claim one scan and wait a full day before the next', async t => {
  const { root, data, folder, hook } = await fixture(t)
  await folder('current', 61)
  const { pruneThreads } = await importSource('../src/retention.ts')
  const log = join(root, 'scans')
  const preload = pathToFileURL(join(root, 'count-scans.mjs'))
  await writeFile(preload, `import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    const read = fs.readdirSync
    fs.readdirSync = function (path, ...args) {
      if (path === process.env.PLUGIN_DATA) fs.appendFileSync(${JSON.stringify(log)}, '1')
      return read(path, ...args)
    }
    syncBuiltinESMExports()`)
  const now = Date.now()
  await Promise.all([hook(data, 'Stop', preload.href), hook(data, 'Stop', preload.href), hook(data, 'Stop', preload.href)])
  assert.equal(await readFile(log, 'utf8'), '1')
  const stale = await folder('stale', 61)
  pruneThreads(data, 'current', undefined, now + day - 1000)
  assert.ok((await lstat(stale)).isDirectory())
  pruneThreads(data, 'current', undefined, Date.now() + day + 1000)
  await assert.rejects(lstat(stale), { code: 'ENOENT' })
  assert.equal((await readdir(data)).filter(name => name.startsWith('retention-')).length, 1)
})

test('an interrupted directory scan leaves every thread in place', async t => {
  const { data, folder } = await fixture(t)
  await folder('current', 1)
  const dirs = [await folder('first', 65), await folder('second', 70)]
  const { pruneThreads } = await importSource('../src/retention.ts')
  const collect = fs.readdirSync
  let scanned = 0
  t.mock.method(fs, 'readdirSync', (path, ...args) => {
    if (dirs.includes(path) && ++scanned === 2) throw new Error('scan interrupted')
    return collect(path, ...args)
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  pruneThreads(data, 'current')
  assert.equal(scanned, 2)
  for (const dir of dirs) assert.ok((await lstat(join(dir, 'salt'))).isFile())
})

test('cleanup refuses symlinked thread directories and entries and never follows them out of the data directory', async t => {
  const { root, data, folder, age, hook } = await fixture(t)
  const outside = join(root, 'outside')
  await mkdir(outside)
  const target = join(outside, 'salt')
  await writeFile(target, '')
  await age(target, 90)
  await age(outside, 90)
  const linkedDir = join(data, thread('link'))
  await symlink(outside, linkedDir, 'dir')
  const linkedFile = await folder('linked-file', 90)
  await symlink(target, join(linkedFile, 'linked-salt'))
  await age(linkedFile, 90)
  await folder('current', 90)
  const stale = await folder('stale', 90)
  await hook()
  await assert.rejects(lstat(stale), { code: 'ENOENT' })
  assert.ok((await lstat(linkedDir)).isSymbolicLink())
  assert.ok((await lstat(join(linkedFile, 'linked-salt'))).isSymbolicLink())
  assert.ok((await lstat(target)).isFile())
})

for (const via of ['ancestor', 'folder']) {
  test(`a data directory reached through a linked ${via} is cleaned like the folder the hooks write to`, async t => {
    const { root, data, folder, hook } = await fixture(t)
    const stale = await folder('stale', 90)
    const link = join(root, 'link')
    await symlink(via === 'ancestor' ? root : data, link, 'dir')
    await hook(via === 'ancestor' ? join(link, 'state') : link)
    assert.ok((await lstat(join(data, thread('current')))).isDirectory())
    await assert.rejects(lstat(stale), { code: 'ENOENT' })
  })
}

test('a thread directory replaced by a link after the scan cannot redirect a receipt unlink', async t => {
  const { root, data, folder, age } = await fixture(t)
  await folder('current', 1)
  const old = await folder('old', 65)
  const outside = join(root, 'outside')
  await mkdir(outside)
  await writeFile(join(outside, 'salt'), 'keep')
  await age(join(outside, 'salt'), 90)
  const { pruneThreads } = await importSource('../src/retention.ts')
  const list = fs.readdirSync
  let scans = 0
  t.mock.method(fs, 'readdirSync', (path, ...args) => {
    // The second look at the folder is the check just before removal.
    if (path === old && ++scans === 2) {
      fs.renameSync(old, join(data, 'moved'))
      fs.symlinkSync(outside, old, 'dir')
    }
    return list(path, ...args)
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  pruneThreads(data, 'current')
  assert.equal(scans, 2)
  assert.equal(await readFile(join(outside, 'salt'), 'utf8'), 'keep')
})

test('a data directory replaced by a link after it was resolved cannot receive the daily claim', async t => {
  const { root, data, folder } = await fixture(t)
  await folder('current', 1)
  const outside = join(root, 'outside')
  await mkdir(outside)
  const { pruneThreads } = await importSource('../src/retention.ts')
  const look = fs.lstatSync
  let attempted = false
  t.mock.method(fs, 'lstatSync', (path, ...args) => {
    // Looking for yesterday's claim comes just before writing today's.
    if (!attempted && /retention-\d+$/.test(path)) {
      attempted = true
      fs.renameSync(data, join(root, 'moved'))
      fs.symlinkSync(outside, data, 'dir')
    }
    return look(path, ...args)
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  pruneThreads(data, 'current')
  assert.equal(attempted, true)
  assert.deepEqual(await readdir(outside), [])
})
