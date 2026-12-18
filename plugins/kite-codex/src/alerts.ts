import { createHmac, randomBytes } from 'node:crypto'
import { link, lstat, mkdir, readFile, readdir, realpath, unlink, utimes, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { carriesPrints, carryTitle, fileOfRef, hasTitle, placeOf, raisesSendAlert } from '../../kite/hooks/carry'
import type { CarryPayload } from '../../kite/hooks/carry'
import { sharedMemoryOp } from '../../kite/hooks/classify'
import { isHeldNote, type Call, type Ctx, type ItemLevel, type ItemSource, type MemoryItem } from '../../kite/hooks/model'
import { oneLine, sharedNotes, SOURCE_NAMES } from '../../kite/hooks/items'
import { RULES, type Rules } from '../../kite/hooks/rules'
import { assignedSecrets, knownSlowFingerprint, slowFingerprint } from '../../kite/hooks/secrets'
import { classWord, memoryKey, reasonWord } from '../../kite/hooks/view'
import { assessCall, hookCall } from './adapter'
import { policyPath, readPolicy } from './policy'
import { readProvider } from './provider'
import type { Fields } from './record'
import { threadFolder } from './retention'

type Word = { prefix: string; length: number; print: string }
// A row written without `level` alerts as high.
type Row = { id: string; source: ItemSource; level?: ItemLevel; isKey: boolean; nameOnly: boolean; file?: string; title?: Word; hashes: string[]; prints: string[]; weak: Word[] }
type Env = { pluginData?: string; pluginRoot: string; codexHome: string; home: string; policyFile: string | undefined }

/** The events KITE's hooks subscribe to. */
export const HOOK_EVENTS = ['SessionStart', 'PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'Stop']
// Refreshing the activity marker at most hourly keeps ordinary events to a single lstat.
const ACTIVE_EVERY_MS = 3_600_000

const sessionDir = (base: string, session: string) => join(base, threadFolder(session))
const digest = (salt: string, kind: string, value: string) => createHmac('sha256', salt).update(kind + '\0' + value).digest('hex').slice(0, 32)
const existsError = (error: unknown) => (error as NodeJS.ErrnoException).code === 'EEXIST'

/** Hard linking a complete file lets simultaneous observers agree on one salt or alert. */
async function publish(path: string, text: string): Promise<boolean> {
  const temp = path + '.' + randomBytes(12).toString('hex') + '.tmp'
  await writeFile(temp, text, { flag: 'wx', mode: 0o600 })
  try {
    await link(temp, path)
    return true
  } catch (error) {
    if (!existsError(error)) throw error
    return false
  } finally {
    await unlink(temp)
  }
}

async function saltOf(dir: string): Promise<string> {
  const path = join(dir, 'salt')
  try { return await readFile(path, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const value = randomBytes(32).toString('hex')
  return await publish(path, value) ? value : readFile(path, 'utf8')
}

function word(salt: string, text: string, print = digest(salt, 'title', text)): Word {
  return { prefix: digest(salt, 'prefix', text.slice(0, 8)), length: text.length, print }
}

const NOTICE_LIMIT = 256

function memoryNotice(items: readonly MemoryItem[]): string {
  const notes = sharedNotes(items)
  const read = notes.filter(note => !isHeldNote(note))
  const held = notes.filter(isHeldNote)
  const classes = new Map<string, number>()
  for (const note of held) {
    for (const name of note.classes ?? []) classes.set(name, (classes.get(name) ?? 0) + 1)
  }
  read.sort((a, b) => Number(b.level === 'high') - Number(a.level === 'high'))
  const titles = read.slice(0, 3).map(item => {
    const reason = item.level === 'high' && reasonWord(item)
    return oneLine((reason ? reason + ': ' : '') + (item.title || item.kind), 28)
  })
  if (read.length > titles.length) titles.push('+' + (read.length - titles.length) + ' more')
  const list = (parts: string[]) => parts.length ? ' (' + parts.join(', ') + ')' : ''
  const totals = `KITE: ${read.length} note${read.length === 1 ? '' : 's'} read${list(titles)}. ${held.length} held`
  const labels: string[] = []
  let notice = totals + '.'
  for (const [name, count] of classes) {
    labels.push(count + ' ' + classWord(name))
    const full = totals + list(labels) + '.'
    if (full.length > NOTICE_LIMIT) break
    const left = classes.size - labels.length
    if (!left) return full
    const more = '+' + left + ' more class' + (left === 1 ? '' : 'es')
    const shortened = totals + list([...labels, more]) + '.'
    if (shortened.length <= NOTICE_LIMIT) notice = shortened
  }
  return notice
}

function evidenceRow(item: MemoryItem, owner: MemoryItem, salt: string, hashes?: Set<number>, prints?: readonly string[]): Row {
  const title = carryTitle(item)
  const file = fileOfRef(item)
  return {
    id: digest(salt, 'memory', memoryKey(owner)),
    source: owner.source,
    level: owner.level,
    isKey: item.source === 'keys' || item.kind === 'key',
    nameOnly: item.depth === 'name',
    ...(file ? { file: digest(salt, 'file', file) } : {}),
    ...(title ? { title: word(salt, title) } : {}),
    hashes: Array.from(hashes ?? [], h => digest(salt, 'shingle', String(h))),
    prints: [...(prints ?? [])],
    weak: [],
  }
}

/** The prefix locates candidates in a later payload. The full slow print verifies each one. */
async function indexWeak(rows: Row[], result: string | undefined, salt: string) {
  if (!result || !rows.some(row => row.isKey && row.prints.length)) return
  const values = new Set(assignedSecrets(result, RULES))
  if (!result.trim().includes('\n')) values.add(result.trim())
  for (const value of values) {
    if (value.length < 8) continue
    const print = await knownSlowFingerprint(value, salt)
    if (!print) continue
    for (const row of rows) if (row.prints.includes(print)) row.weak.push(word(salt, value, print))
  }
}

async function matches(rows: Row[], payload: CarryPayload, salt: string) {
  const hashes = new Set(Array.from(payload.hashes, h => digest(salt, 'shingle', String(h))))
  const files = new Set(Array.from(payload.files ?? [], f => digest(salt, 'file', f)))
  const keyPrints = new Set(payload.keyPrints)
  const prefixes = new Map<string, { value: Word; weak: boolean }[]>()
  for (const row of rows) {
    for (const entry of [...row.weak.map(value => ({ value, weak: true })), ...(row.title ? [{ value: row.title, weak: false }] : [])]) {
      const entries = prefixes.get(entry.value.prefix) ?? []
      if (!entries.some(other => other.value.print === entry.value.print)) entries.push(entry)
      prefixes.set(entry.value.prefix, entries)
    }
  }
  const titles = new Map<string, string>()
  if (prefixes.size) for (const part of payload.parts) {
    for (let i = 0; i <= part.length - 8; i++) {
      const candidates = prefixes.get(digest(salt, 'prefix', part.slice(i, i + 8)))
      if (!candidates) continue
      for (const { value, weak } of candidates) {
        if (i + value.length > part.length) continue
        const candidate = part.slice(i, i + value.length)
        if (weak) {
          if (await slowFingerprint(candidate, salt) === value.print) keyPrints.add(value.print)
        } else if (digest(salt, 'title', candidate) === value.print && hasTitle(part, candidate)) {
          titles.set(value.print, candidate)
        }
      }
    }
  }
  const carried = new Map<string, { name: string; level: ItemLevel }>()
  for (const row of rows) {
    const title = row.title && titles.get(row.title.print)
    if (!title && !(row.file && files.has(row.file)) && !carriesPrints(row.isKey, row.nameOnly, row.hashes, row.prints, { hashes, keyPrints })) continue
    carried.set(row.id, { name: title || (row.isKey ? 'Key' : SOURCE_NAMES[row.source]), level: row.level ?? 'high' })
  }
  return carried
}

async function waitForEarlierReads(dir: string, start: number) {
  const pending: string[] = []
  for (const name of await readdir(dir)) {
    const match = /^indexing-(\d+)-[0-9a-f]{24}$/.exec(name)
    if (!match) continue
    const at = Number(match[1])
    if (at <= start && at >= start - 30_000) pending.push(join(dir, name))
  }
  // An abandoned claim cannot keep the hook waiting indefinitely.
  const deadline = Date.now() + 3000
  while (pending.length && Date.now() < deadline) {
    for (let i = pending.length - 1; i >= 0; i--) {
      if (!await lstat(pending[i]).catch(() => undefined)) pending.splice(i, 1)
    }
    if (pending.length) await new Promise(resolve => setTimeout(resolve, 25))
  }
}

async function indexCall(dir: string, callId: string, call: Call, ctx: Ctx, at: number, rules: Rules) {
  // The receipt time orders observations even when the filesystem publishes this claim later.
  const pending = join(dir, 'indexing-' + at + '-' + randomBytes(12).toString('hex'))
  await writeFile(pending, '', { flag: 'wx', mode: 0o600 })
  try {
    const take = await assessCall(call, ctx, at, rules)
    const rows: Row[] = []
    for (const item of take.items) {
      for (const part of take.evidence?.get(item.id) ?? [{ member: item }]) rows.push(evidenceRow(part.member, item, ctx.salt, part.hashes, part.prints))
    }
    await indexWeak(rows, call.resultText, ctx.salt)
    if (rows.length) await publish(join(dir, 'take-' + callId), JSON.stringify({ at, rows }))
    return take
  } finally {
    await unlink(pending)
  }
}

async function previousRows(dir: string, start: number, own: string): Promise<Row[]> {
  const rows: Row[] = []
  for (const file of await readdir(dir)) {
    if (!/^take-[0-9a-f]{32}$/.test(file) || file === own) continue
    try {
      const take = JSON.parse(await readFile(join(dir, file), 'utf8'))
      if (take.at <= start && Array.isArray(take.rows)) rows.push(...take.rows)
    } catch {
      // An unreadable receipt does not invalidate evidence from other reads.
    }
  }
  return rows
}

async function marker(dir: string, name: string): Promise<boolean> {
  try { await writeFile(join(dir, name), '', { mode: 0o600, flag: 'wx' }); return true } catch (error) {
    if (!existsError(error)) throw error
    return false
  }
}

/** Retention keeps a thread by its newest file. A thread that resumes without calling a tool still writes this one. */
async function keepActive(dir: string, at: number) {
  const path = join(dir, 'active')
  const info = await lstat(path).catch(() => undefined)
  if (!info) await marker(dir, 'active')
  else if (info.isFile() && at - info.mtimeMs >= ACTIVE_EVERY_MS) await utimes(path, at / 1000, at / 1000)
}

async function dataDirectory(base: string, pluginRoot: string, session: string): Promise<string | undefined> {
  if (!isAbsolute(base)) return undefined
  // A misconfigured location inside the plugin would invalidate Codex's hook trust.
  const root = await realpath(pluginRoot).catch(() => resolve(pluginRoot))
  const existing = async (dir: string): Promise<string> => {
    try { return await realpath(dir) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const parent = resolve(dir, '..')
      if (parent === dir) throw error
      return resolve(await existing(parent), dir.slice(parent.length).replace(/^[/\\]/, ''))
    }
  }
  const target = await existing(resolve(base))
  if (target === root || target.startsWith(root + sep)) return undefined
  await mkdir(target, { recursive: true, mode: 0o700 })
  const dir = sessionDir(target, session)
  try { await mkdir(dir, { mode: 0o700 }) } catch (error) { if (!existsError(error)) throw error }
  return (await lstat(dir)).isDirectory() ? dir : undefined
}

export async function observe(event: Fields, env: Env): Promise<string | undefined> {
  if (typeof event.session_id !== 'string' || !event.session_id) return
  const label = event.hook_event_name
  if (!HOOK_EVENTS.includes(String(label))) return
  const at = Date.now()
  const dir = env.pluginData ? await dataDirectory(env.pluginData, env.pluginRoot, event.session_id).catch(() => undefined) : undefined
  if (label !== 'PreToolUse' && label !== 'PostToolUse') {
    if (dir) await keepActive(dir, at)
    return
  }
  const call = hookCall(event)
  if (!call?.id || typeof event.cwd !== 'string') return
  const ctx = { cwd: event.cwd, home: env.home, repoOf: () => undefined }
  const memory = label === 'PostToolUse' && sharedMemoryOp(call.tool)
  const failure = memory && call.isError ? 'KITE: Call failed. No notes returned.' : undefined
  if (!dir && !memory) return
  const rules = label === 'PostToolUse' && !call.isError ? (await readPolicy(env.policyFile)).rules : RULES
  const withoutStorage = async () => {
    if (!memory || failure) return failure
    const take = await assessCall(call, { ...ctx, salt: randomBytes(32).toString('hex') }, at, rules)
    return memoryNotice(take.items)
  }
  if (!dir) return withoutStorage()
  try {
    const salt = await saltOf(dir)
    const callId = digest(salt, 'call', call.id)
    const startFile = join(dir, 'start-' + callId)
    if (label === 'PreToolUse') {
      await publish(startFile, String(at))
      return
    }
    // A post hook can arrive before its detached pre hook has published the start time.
    const start = Number(await readFile(startFile, 'utf8').catch(() => at))
    // A repeated post hook stops at the judged marker before it needs the start time, so it is read once.
    await unlink(startFile).catch(() => {})
    if (call.isError) return failure && await marker(dir, 'judged-' + callId) ? failure : undefined
    return await observeResult(dir, callId, call, { ...ctx, salt }, at, start, env, rules)
  } catch {
    return withoutStorage()
  }
}

async function observeResult(dir: string, callId: string, call: Call, ctx: Ctx, at: number, start: number, env: Env, rules: Rules) {
  const { salt } = ctx
  const provider = await readProvider(env.codexHome)
  const take = await indexCall(dir, callId, call, ctx, at, rules)
  const memory = sharedMemoryOp(call.tool)
  if (!memory && !take.items.some(item => item.level === 'high') && !take.payloads?.length) return
  if (!await marker(dir, 'judged-' + callId)) return
  if (memory) return memoryNotice(take.items)
  const reads: string[] = []
  for (const item of take.items) {
    if (item.level !== 'high' || !await marker(dir, 'read-' + digest(salt, 'memory', memoryKey(item)))) continue
    const reason = reasonWord(item)
    reads.push(oneLine(item.title || item.kind) + ' read' + (reason ? ' (' + reason + ')' : ''))
  }
  const sends: string[] = []
  if (take.payloads?.length) {
    await waitForEarlierReads(dir, start)
    const earlier = await previousRows(dir, start, 'take-' + callId)
    for (const payload of take.payloads) {
      const place = placeOf(payload)
      for (const [id, { name, level }] of await matches(earlier, payload, salt)) {
        if (!raisesSendAlert(level, payload, provider, rules.policy)) continue
        if (await marker(dir, 'sent-' + digest(salt, 'sent', id + '\n' + place))) sends.push(oneLine(name) + ' sent to ' + oneLine(place))
      }
    }
  }
  const alerts = sends.length ? sends : reads
  if (alerts.length) return 'KITE: ' + alerts[alerts.length - 1] + (alerts.length > 1 ? ' +' + (alerts.length - 1) + ' more' : '')
}

export function runtimeEnv(): Env {
  const home = homedir()
  return {
    pluginData: process.env.PLUGIN_DATA, pluginRoot: process.env.PLUGIN_ROOT || fileURLToPath(new URL('../', import.meta.url)),
    codexHome: process.env.CODEX_HOME || join(home, '.codex'), home, policyFile: policyPath(process.env, home),
  }
}
