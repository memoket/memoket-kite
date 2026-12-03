// Where KITE keeps what it learns: the session's values in $.state (held by
// the host for the session, in memory; the engine writes none of it to disk),
// and metadata-only JSON lines under ~/.local/share/kite/console/. Never
// content, command output, message text or a secret. Rows carry fixed
// tool words and opaque folder/file IDs for distinct counts.
//
// `$` is handed only to functions declared at a file's top (validate
// follows it there and nowhere else), so the module's caches are plain
// module variables and its work is top-level functions.

import { atom, memberOf, read, update } from 'claude-code'
import type { EngineInterface, SessionContextUsage } from 'claude-code'

import type { Access, Category, Color } from './model'
import type { Access as ContractAccess, Chip, ContextFill, Counts, Health, HistoryAgg, ScanState, Selection, TaskMeta, Tracker } from '../types'
import { RULES, mergeRules } from './rules'
import type { Rules } from './rules'
import { COMBO_RULES, emptyTracker } from './session'
import { readWhole } from './transcript'
import { addToCounts, emptyCounts, emptyTaskMeta, idleScan } from './view'
import type { ChipItems } from './view'

export const ROWS_KEPT = 1000
const FLUSH_MS = 1500

// The contract restates model.ts's Access (it may import nothing): this
// line stops the type-check where the two part.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false
export const ACCESS_IN_STEP: Same<Access, ContractAccess> = true

// Bump a tag when the shape of its value changes: what an older version
// stored is then read as the initial.
export const rowsAtom = atom({ plugin: 'kite', key: 'rows' } as const, [] as Access[], { shape: 'rows-2' })
export const countsAtom = atom({ plugin: 'kite', key: 'counts' } as const, emptyCounts(''), { shape: 'counts-1' })
export const trackerAtom = atom({ plugin: 'kite', key: 'tracker' } as const, emptyTracker(''), { shape: 'tracker-1' })
export const scanAtom = atom({ plugin: 'kite', key: 'scan' } as const, idleScan(), { shape: 'scan-1' })
export const historyAtom = atom({ plugin: 'kite', key: 'history' } as const, null as HistoryAgg | null, { shape: 'history-3' })
export const healthAtom = atom({ plugin: 'kite', key: 'health' } as const, { errors: 0, byStage: {} } as Health, { shape: 'health-1' })
export const chipFamily = atom({ plugin: 'kite', key: 'chip' } as const, null as Chip | null, { shape: 'chip-1' })
export const selectedAtom = atom({ plugin: 'kite', key: 'selected' } as const, null as Selection, { shape: 'selected-2' })
// Counts only: the task's items themselves stay in capture.ts's module memory.
export const taskAtom = atom({ plugin: 'kite', key: 'task' } as const, emptyTaskMeta(''), { shape: 'task-2' })
// Three numbers: how full the context window is.
export const contextAtom = atom({ plugin: 'kite', key: 'context' } as const, null as ContextFill | null, { shape: 'context-1' })
// A session id: the session whose one unasked open of the pane is spent.
export const autoOpenAtom = atom({ plugin: 'kite', key: 'autoOpenSpent' } as const, null as string | null, { shape: 'auto-open-1' })
// A session id: the session whose main turn started, so its live line is drawn again after a reload. No name.
export const liveAtom = atom({ plugin: 'kite', key: 'liveStarted' } as const, null as string | null, { shape: 'live-1' })
// A session id: the session whose desktop list has `Show all` open. No name.
export const showAllAtom = atom({ plugin: 'kite', key: 'showAll' } as const, null as string | null, { shape: 'show-all-1' })

type Dollar = EngineInterface

// ------------------------------------------------------------ reads, writes
//
// Validate holds every read and update to an atom made in a const of the
// same file, so the other files reach $.state through these.

export type ViewState = {
  rows: Access[]
  counts: Counts
  tracker: Tracker
  history: HistoryAgg | null
  scan: ScanState
  health: Health
  selected: Selection
}

/** Everything the pane draws from; read while drawing, it subscribes the pane. */
export async function readViewState($: Dollar): Promise<ViewState> {
  const [rows, counts, tracker, history, scan, health, selected] = await Promise.all([
    read($, rowsAtom),
    read($, countsAtom),
    read($, trackerAtom),
    read($, historyAtom),
    read($, scanAtom),
    read($, healthAtom),
    read($, selectedAtom),
  ])
  return { rows, counts, tracker, history, scan, health, selected }
}

/** One tool row's chip; read while drawing, it subscribes that row alone. */
export function readChip($: Dollar, requestId: string): Promise<Chip | null> {
  return read($, memberOf(chipFamily, { requestId }))
}

export function readSelected($: Dollar): Promise<Selection> {
  return read($, selectedAtom)
}

export function setSelected($: Dollar, selection: Selection): Promise<Selection> {
  return update($, selectedAtom, () => selection)
}

/** The task's counts; read while drawing, it subscribes the pane to every change of the held items. */
/** The failures caught so far, by stage. */
export function readHealth($: Dollar): Promise<Health> {
  return read($, healthAtom)
}

export function readTaskMeta($: Dollar): Promise<TaskMeta> {
  return read($, taskAtom)
}

export function setTaskMeta($: Dollar, meta: TaskMeta): Promise<TaskMeta> {
  return update($, taskAtom, () => meta)
}

/** How full the context window is; read while drawing, it subscribes the pane to each new fill. */
export function readContext($: Dollar): Promise<ContextFill | null> {
  return read($, contextAtom)
}

/**
 * The fill the engine measured, as three numbers: only once `tokens` is a
 * number and the window is known; `percent` the engine's, else worked out.
 * Null otherwise (a fresh session, or one just compacted).
 */
export function contextFillOf(context: Pick<SessionContextUsage, 'tokens' | 'window' | 'percent'> | undefined): ContextFill | null {
  if (context === undefined) return null
  const tokens = context.tokens
  const window = context.window
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || typeof window !== 'number' || !Number.isFinite(window) || !(window > 0)) return null
  const percent = typeof context.percent === 'number' && Number.isFinite(context.percent) ? context.percent : Math.round((tokens / window) * 100)
  return { tokens, window, percent }
}

/** Writes the context fill; skips the write when it did not change, so the pane draws again only when it did. */
export async function setContext($: Dollar, fill: ContextFill | null): Promise<void> {
  const held = await read($, contextAtom)
  const isSame = held === null || fill === null ? held === fill : held.tokens === fill.tokens && held.window === fill.window && held.percent === fill.percent
  if (isSame) return
  await update($, contextAtom, () => fill)
}

/** Whether this session's one unasked open of the pane is spent. */
export async function isAutoOpenSpent($: Dollar, sessionId: string): Promise<boolean> {
  return (await read($, autoOpenAtom)) === sessionId
}

/** Spends this session's unasked open: the pane opened, or the person opened or closed it themself. */
export async function spendAutoOpen($: Dollar, sessionId: string): Promise<void> {
  if ((await read($, autoOpenAtom)) === sessionId) return
  await update($, autoOpenAtom, () => sessionId)
}

/** Whether this session's main turn started (in this process or before a reload): it has a live line. */
export async function isLiveStarted($: Dollar, sessionId: string): Promise<boolean> {
  return (await read($, liveAtom)) === sessionId
}

/** This session's main turn started: its live line stays across a reload. */
export async function markLiveStarted($: Dollar, sessionId: string): Promise<void> {
  if ((await read($, liveAtom)) === sessionId) return
  await update($, liveAtom, () => sessionId)
}

/** The session whose desktop list has `Show all` open; read while drawing, it subscribes the pane. */
export function readShowAll($: Dollar): Promise<string | null> {
  return read($, showAllAtom)
}

/** Opens the whole list for this session (its id), or closes it (null). */
export function setShowAll($: Dollar, sessionId: string | null): Promise<string | null> {
  return update($, showAllAtom, () => sessionId)
}

/** The `$.store` key of the sessions whose pane the person closed or opened themself: ids only. */
const SPENT_KEY = 'spentSessions'
/** Sessions it keeps, the latest last. */
export const SPENT_HELD = 20

async function spentSessions($: Dollar): Promise<string[]> {
  const held = await $.store.get(SPENT_KEY).catch(() => undefined)
  return Array.isArray(held) ? held.filter((one): one is string => typeof one === 'string') : []
}

/**
 * Keeps, across a relaunch, that the person closed this session's pane or
 * opened it themself (`$.state` lives as long as the engine): a session
 * resumed in a new process must not open it unasked again. Ids only, the
 * last SPENT_HELD. The unasked open itself is not kept: opening that once
 * more after a relaunch is harmless, and it would cost a write a session.
 */
export async function keepSpent($: Dollar, sessionId: string): Promise<void> {
  const list = await spentSessions($)
  if (list.includes(sessionId)) return
  await $.store.set(SPENT_KEY, [...list, sessionId].slice(-SPENT_HELD))
}

/** Whether the person spent this session's open in an earlier process. */
export async function isSpentKept($: Dollar, sessionId: string): Promise<boolean> {
  return (await spentSessions($)).includes(sessionId)
}

export function readCounts($: Dollar): Promise<Counts> {
  return read($, countsAtom)
}

export function setScan($: Dollar, scan: ScanState): Promise<ScanState> {
  return update($, scanAtom, () => scan)
}

export function setHistory($: Dollar, history: HistoryAgg): Promise<HistoryAgg | null> {
  return update($, historyAtom, () => history)
}

/** A scan the last copy of the module was running ended with it. */
export async function markScanInterrupted($: Dollar): Promise<void> {
  const scan = await read($, scanAtom)
  if (scan.status === 'running') await update($, scanAtom, held => ({ ...held, status: 'interrupted' as const }))
}

// ------------------------------------------------------------ paths

export function kiteDir(home: string): string {
  return `${home.replace(/\/+$/, '')}/.local/share/kite/console`
}

export function sessionFile(home: string, sessionId: string): string {
  return `${kiteDir(home)}/sessions/${safeName(sessionId)}.jsonl`
}

export function safeName(text: string): string {
  const name = text.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 128)
  return name === '' || name.startsWith('.') ? `_${name}` : name
}

// ------------------------------------------------------------ sanitize

const ACTIONS = new Set(['read', 'search', 'list', 'command', 'web', 'connector', 'write', 'send', 'agent', 'other'])
const COLORS = new Set<Color>(['green', 'yellow', 'red'])
const HEX = /^[0-9a-f]{8,128}$/i

const BUILTIN_TOOLS = new Set([
  'Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'NotebookRead', 'Glob', 'Grep', 'LS', 'LSP', 'Bash', 'PowerShell', 'Monitor',
  'WebFetch', 'WebSearch', 'ReadMcpResourceTool', 'ReadMcpResourceDirTool', 'AskUserQuestion',
  'memory_read', 'memory_list', 'memory_write', 'UserPrompt', ...RULES.agentTools, ...RULES.bookkeepingTools,
])

// Custom rules can contain a person's own labels, just as custom tools can.
const BUILTIN_RULES = new Set([
  ...[...RULES.secretFiles, ...RULES.secretCommands, ...RULES.outbound.commands, ...RULES.outbound.cloudCopy].map(rule => rule.id),
  ...RULES.personalDirs.map(dir => 'path.personal.' + dir.kind),
  ...Object.values(RULES.connectorKinds).map(kind => 'connector.private.' + kind),
  ...Object.values(COMBO_RULES),
  'fallback', 'tool.unknown', 'call.denied', 'call.error', 'user.message', 'user.answer',
  'agent.memory', 'agent.skill', 'agent.message', 'agent.task', 'agent.todo', 'agent.bookkeeping',
  'path.tool_results', 'path.instructions', 'path.project', 'path.inbound', 'path.cwd', 'path.other_project',
  'path.agent_temp', 'path.outside_home', 'path.volume', 'path.other_user', 'path.system',
  'secret.command', 'secret.command.echo_var', 'secret.material.result', 'secret.upload',
  'connector.control', 'connector.internal', 'connector.write', 'connector.web', 'connector.other', 'connector.screen',
  'outbound', 'outbound.connector', 'outbound.upload.personal', 'outbound.curl', 'outbound.wget', 'outbound.httpie',
  'outbound.ssh', 'outbound.sftp', 'outbound.scp', 'outbound.rsync', 'outbound.nc', 'outbound.mail', 'outbound.gh', 'outbound.gh_api',
  'external.connector', 'external.gh_api', 'external.gh_issue', 'external.gh_pr_comments',
  'bash.unnamed', 'bash.no_reads', 'web.fetch', 'web.fetch.query', 'web.curl', 'web.curl.query', 'web.search', 'web.local',
])

function storedTool(tool: string): string {
  if (BUILTIN_TOOLS.has(tool)) return tool
  return tool === 'Connector' || tool?.startsWith('mcp__') ? 'Connector' : 'Tool'
}

/** A folder ID for a listing, or a folder and file ID for a read. */
export function storedTarget(row: Pick<Access, 'action' | 'target'>, salt: string): string {
  const path = String(row.target ?? '')
  if (/^folder#[0-9a-f]{8}(:[0-9a-f]{8})?$/.test(path)) return path
  if (!(path.startsWith('/') || path.startsWith('~/'))) return ''
  if (row.action === 'list') return `folder#${hashText(salt + '\n' + (path.replace(/\/+$/, '') || '/'))}`
  if (row.action !== 'read') return ''
  const folder = path.slice(0, path.lastIndexOf('/')) || '/'
  return `folder#${hashText(salt + '\n' + folder)}:${hashText(salt + '\n' + path)}`
}

/** The only representation of an access row written to host state or a file. */
export function storedRow(row: Access, salt: string): Access {
  const out: Access = {
    id: String(row.id),
    sessionId: String(row.sessionId),
    at: Number(row.at) || 0,
    tool: storedTool(row.tool),
    action: (ACTIONS.has(row.action) ? row.action : 'other') as Access['action'],
    target: storedTarget(row, salt),
    category: String(row.category) as Category,
    color: COLORS.has(row.color) ? row.color : 'green',
    finalColor: COLORS.has(row.finalColor) ? row.finalColor : 'green',
    ruleId: BUILTIN_RULES.has(row.ruleId) ? row.ruleId : 'custom',
    secretFingerprints: (Array.isArray(row.secretFingerprints) ? row.secretFingerprints : [])
      .filter(print => typeof print === 'string' && HEX.test(print))
      .slice(0, 32),
    flags: {
      isPrivate: row.flags?.isPrivate === true,
      isExternal: row.flags?.isExternal === true,
      isOutbound: row.flags?.isOutbound === true,
    },
    source: row.source === 'backfill' ? 'backfill' : 'live',
  }
  const inputPrints = (Array.isArray(row.inputSecretFingerprints) ? row.inputSecretFingerprints : [])
    .filter(print => typeof print === 'string' && HEX.test(print))
    .slice(0, 32)
  if (inputPrints.length > 0) out.inputSecretFingerprints = inputPrints
  if (typeof row.bytes === 'number' && Number.isFinite(row.bytes)) out.bytes = Math.max(0, Math.round(row.bytes))
  if (row.agentId !== undefined) out.agentId = String(row.agentId)
  if (row.completesCombo === true) out.completesCombo = true
  return out
}

// ------------------------------------------------------------ errors

/** Counts caught failures (one by default). Never throws: a failure here is dropped. */
export async function countError($: Dollar, stage: string, count = 1): Promise<void> {
  try {
    await update($, healthAtom, health => ({
      errors: health.errors + count,
      byStage: { ...health.byStage, [stage]: (health.byStage[stage] ?? 0) + count },
    }))
  } catch {
    // Nothing left to tell.
  }
}

// ------------------------------------------------------------ home, salt, rules

let homeHeld: Promise<string> | undefined
let saltHeld: Promise<string> | undefined
let rulesHeld: Promise<{ rules: Rules; stamp: string }> | undefined

/** HOME, read once per load. */
export function homeOf($: Dollar): Promise<string> {
  if (homeHeld === undefined) {
    const asked = $.env.get('HOME').then(value => {
      if (value === undefined || value === '') throw new Error('HOME unset')
      return value
    })
    homeHeld = asked
    asked.catch(() => {
      if (homeHeld === asked) homeHeld = undefined
    })
  }
  return homeHeld
}

const SALT = /^[0-9a-f]{64}$/

function randomHex(bytes: number): string {
  const buf = crypto.getRandomValues(new Uint8Array(bytes))
  return [...buf].map(b => b.toString(16).padStart(2, '0')).join('')
}

/**
 * The per-install salt for secret fingerprints, at ~/.local/share/kite/console/salt,
 * made once with crypto.getRandomValues. Read back after writing, so two
 * sessions that race agree on what landed.
 */
export async function loadSalt($: Dollar, home: string): Promise<string> {
  const path = `${kiteDir(home)}/salt`
  const held = await $.fs.read(path).then(
    text => text.trim(),
    () => '',
  )
  if (SALT.test(held)) return held
  await $.fs.write(path, `${randomHex(32)}\n`)
  const landed = (await $.fs.read(path)).trim()
  if (!SALT.test(landed)) throw new Error('salt unreadable')
  return landed
}

/**
 * Makes ~/.local/share/kite/console readable by its owner only (mode 700)
 * and checks it took: `chmod` then `ls -ld`, by argument vector, no shell.
 * Resolves whether the folder is owner-only. Run once per load, after the
 * salt made the folder; a failure is the caller's to count.
 */
export async function securePrivateDir($: Dollar, home: string): Promise<boolean> {
  const dir = kiteDir(home)
  if (!(await $.fs.exists(dir).catch(() => false))) return false
  await $.process.run(['chmod', '700', dir], { timeoutMs: 5000 })
  const listed = await $.process.run(['ls', '-ld', dir], { timeoutMs: 5000 })
  return listed.exitCode === 0 && /^drwx------/.test(listed.stdout.trim())
}

let secured: Promise<boolean> | undefined

/** The data folder made owner-only, once per load (after the salt made it); a refusal or a folder left open is counted. */
export function securedOf($: Dollar): Promise<boolean> {
  if (secured === undefined) {
    const asked = homeOf($)
      .then(home => securePrivateDir($, home))
      .then(async isPrivate => {
        if (!isPrivate) await countError($, 'perms')
        return isPrivate
      })
    secured = asked
    asked.catch(async () => {
      if (secured === asked) secured = undefined
      await countError($, 'perms')
    })
  }
  return secured
}

/** The salt, made or read once per load. */
export function saltOf($: Dollar): Promise<string> {
  if (saltHeld === undefined) {
    const asked = homeOf($).then(home => loadSalt($, home))
    saltHeld = asked
    asked.catch(() => {
      if (saltHeld === asked) saltHeld = undefined
    })
  }
  return saltHeld
}

/** The person's own rules at ~/.local/share/kite/console/rules.json, when there. */
export async function loadUserRules($: Dollar, home: string): Promise<unknown> {
  const path = `${kiteDir(home)}/rules.json`
  if (!(await $.fs.exists(path).catch(() => false))) return undefined
  return JSON.parse(await $.fs.read(path)) as unknown
}

/** A short stable hash of a text (FNV-1a), for the cache's rules stamp. */
export function hashText(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

/**
 * The rules in force (the built-in ones merged with the person's own) and
 * a stamp of the person's part, read once per load: a rules file that does
 * not parse counts an error and is left out.
 */
export function userRulesOf($: Dollar): Promise<{ rules: Rules; stamp: string }> {
  if (rulesHeld === undefined) {
    rulesHeld = homeOf($)
      .then(home => loadUserRules($, home))
      .then(user =>
        user === undefined ? { rules: RULES, stamp: 'none' } : { rules: mergeRules(RULES, user), stamp: `user:${hashText(JSON.stringify(user))}` },
      )
      .catch(async () => {
        await countError($, 'rules')
        return { rules: RULES, stamp: 'none' }
      })
  }
  return rulesHeld
}

// ------------------------------------------------------------ live rows

function chipOf(row: Access, items?: ChipItems): Chip {
  const chip: Chip = { color: row.finalColor, category: row.category, action: row.action }
  if (row.flags.isOutbound) chip.isSent = true
  if (row.completesCombo) chip.completesCombo = true
  if (row.ruleId === COMBO_RULES.after) chip.isAfterCombo = true
  if (items !== undefined) {
    chip.marks = items.marks
    chip.items = items.items
    if (items.reason !== undefined) chip.reason = items.reason
  }
  return chip
}

/**
 * A chip for a call read back from the transcript (a reload, a resumed
 * session), so the earlier tool rows carry their marks again. Never over a
 * chip already there: a live one wins. Only marks, counts and a fixed reason word.
 */
export async function seedChip($: Dollar, requestId: string, base: Pick<Chip, 'color' | 'category' | 'action' | 'isSent'>, items: ChipItems): Promise<void> {
  const ref = memberOf(chipFamily, { requestId })
  if ((await read($, ref)) !== null) return
  const chip: Chip = { ...base, marks: items.marks, items: items.items }
  if (items.reason !== undefined) chip.reason = items.reason
  await update($, ref, held => held ?? chip)
}

/** The tracker for `sessionId`: the one in $.state, or a fresh one. */
export async function loadTracker($: Dollar, sessionId: string): Promise<Tracker> {
  const held = await read($, trackerAtom)
  return held.sessionId === sessionId ? held : emptyTracker(sessionId)
}

/**
 * Commits a batch of judged rows of one session: the last 1000 rows, the
 * counts, the tracker as it stands after them, one chip per call (with the
 * marks of the memories it took, when `marks` has them), the status line,
 * and a debounced write to the session's file. A row of another session
 * starts the values over (a /clear).
 */
export async function commitLive(
  $: Dollar,
  sessionId: string,
  batch: readonly Access[],
  tracker: Tracker,
  home: string | undefined,
  salt: string,
  marks?: ReadonlyMap<string, ChipItems>,
): Promise<Counts> {
  const rows = batch.map(row => storedRow(row, salt))
  const counts = await update($, countsAtom, held => {
    const base = held.sessionId === sessionId ? held : emptyCounts(sessionId)
    return rows.reduce(addToCounts, base)
  })
  await update($, rowsAtom, held => {
    const kept = held.length > 0 && held[0]?.sessionId !== sessionId ? [] : held
    return [...kept, ...rows].slice(-ROWS_KEPT)
  })
  await update($, trackerAtom, () => tracker)
  for (const row of rows) {
    if (row.category !== 'user') await update($, memberOf(chipFamily, { requestId: row.id }), () => chipOf(row, marks?.get(row.id)))
  }
  if (home !== undefined) schedulePersist($, home, sessionId, rows)
  return counts
}

// ------------------------------------------------------------ persistence

type Pending = { home: string; sessionId: string; rows: Access[] }

// Metadata-only JSON lines, one file per session, written in a debounced
// flush. The file's text is held from the first flush on, so a flush is
// one write; a reload reads the file back first.
const pending: Pending[] = []
let flushTimer: { cancel: () => void } | undefined
let persisted: { path: string; text: string } | undefined
let flushing: Promise<void> | undefined

function schedulePersist($: Dollar, home: string, sessionId: string, rows: readonly Access[]): void {
  const last = pending.at(-1)
  if (last && last.sessionId === sessionId && last.home === home) last.rows.push(...rows)
  else pending.push({ home, sessionId, rows: [...rows] })
  if (flushTimer === undefined) {
    flushTimer = $.clock.after(FLUSH_MS, () => {
      flushTimer = undefined
      void flushPersist($)
    })
  }
}

/** Writes what waits, now; resolves once it is on disk (or counted failed). */
export async function flushPersist($: Dollar): Promise<void> {
  while (flushing !== undefined) await flushing
  if (pending.length === 0) return
  const running = writePending($)
  flushing = running
  try {
    await running
  } finally {
    if (flushing === running) flushing = undefined
  }
}

async function writePending($: Dollar): Promise<void> {
  while (pending.length > 0) {
    const batch = pending.shift()
    if (batch === undefined || batch.rows.length === 0) continue
    const path = sessionFile(batch.home, batch.sessionId)
    try {
      // No salt, no file: a name is never written for want of one.
      const salt = await saltOf($)
      const lines = batch.rows.map(row => JSON.stringify(row))
      if (persisted?.path !== path) {
        const isThere = await $.fs.exists(path).catch(() => false)
        const previous = isThere ? await readWhole($, path) : ''
        // A legacy session log can contain raw targets. Never copy those into a new write.
        const safe = previous.split('\n').filter(Boolean).map(line => JSON.stringify(storedRow(JSON.parse(line) as Access, salt)))
        persisted = { path, text: safe.length ? safe.join('\n') + '\n' : '' }
      }
      const text = `${persisted.text}${lines.join('\n')}\n`
      await $.fs.write(path, text)
      persisted = { path, text }
    } catch {
      persisted = undefined
      await countError($, 'persist')
    }
  }
}
