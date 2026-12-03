// The view model: pure functions from Access rows (and the tracker, the
// scan's progress, the 30-day aggregates) to what a pane draws. No `$`, no
// I/O and no visual style: the final pane design replaces ui/ only and
// draws from these shapes.

import type { Access, Action, Category, Color, Destination, ItemDepth, ItemLevel, ItemReason, ItemSignal, ItemSource, MemoryItem } from './model'
import type { Rules } from './rules'
import type { ChipMark, ContextTrack, Counts, FolderTally, Health, HistoryAgg, ScanState, TaskMeta, Tally, Tracker, TrackRef } from '../types'
import { LEVEL_RANK, higher, judgeItem } from './sensitivity'
import { maskSecrets } from './secrets'
import { MAIN_CONTEXT, comboRefs, stepsOf } from './session'

export const COLORS: readonly Color[] = ['green', 'yellow', 'red']

/** Categories that count as "outside the project". */
export const OUTSIDE_CATEGORIES: readonly Category[] = ['other_project', 'outside', 'personal', 'inbound']

/** The person's own message: a context row, not a tool call. */
export function isMessage(row: Pick<Access, 'category'>): boolean {
  return row.category === 'user'
}

function zeroColors(): Record<Color, number> {
  return { green: 0, yellow: 0, red: 0 }
}

function addTally(into: Partial<Record<Category, Tally>>, category: Category, bytes: number): Partial<Record<Category, Tally>> {
  const held = into[category] ?? { calls: 0, bytes: 0 }
  return { ...into, [category]: { calls: held.calls + 1, bytes: held.bytes + bytes } }
}

// ------------------------------------------------------------ live counts

export function emptyCounts(sessionId: string): Counts {
  return { sessionId, calls: 0, messages: 0, byColor: zeroColors(), byCategory: {}, combos: 0 }
}

/** Counts with one more row; the input is not changed. */
export function addToCounts(counts: Counts, row: Access): Counts {
  const bytes = row.bytes ?? 0
  if (isMessage(row)) {
    return { ...counts, messages: counts.messages + 1, byCategory: addTally(counts.byCategory, row.category, bytes) }
  }
  return {
    ...counts,
    calls: counts.calls + 1,
    byColor: { ...counts.byColor, [row.finalColor]: counts.byColor[row.finalColor] + 1 },
    byCategory: addTally(counts.byCategory, row.category, bytes),
    combos: row.completesCombo ? 1 : counts.combos,
  }
}

export function countsOf(sessionId: string, rows: readonly Access[]): Counts {
  return rows.reduce(addToCounts, emptyCounts(sessionId))
}

// ------------------------------------------------------------ the stream

export type StreamRow = {
  id: string
  at: number
  tool: string
  action: Action
  target: string
  bytes?: number
  category: Category
  /** The classifier's color, before the tracker. */
  color: Color
  finalColor: Color
  ruleId: string
  completesCombo: boolean
  /** Set for a subagent's call. */
  agentId?: string
  source: Access['source']
  /** Where the preview is read from, on demand. */
  transcriptPath?: string
  /** Distinct secrets the call touched (fingerprints are not shown). */
  secrets: number
}

export function streamRow(row: Access): StreamRow {
  return {
    id: row.id,
    at: row.at,
    tool: row.tool,
    action: row.action,
    target: row.target,
    bytes: row.bytes,
    category: row.category,
    color: row.color,
    finalColor: row.finalColor,
    ruleId: row.ruleId,
    completesCombo: row.completesCombo === true,
    agentId: row.agentId,
    source: row.source,
    transcriptPath: row.transcriptPath,
    secrets: row.secretFingerprints.length,
  }
}

/** The calls, newest first, the person's own messages left out. */
export function streamRows(rows: readonly Access[], limit = 200): StreamRow[] {
  const out: StreamRow[] = []
  for (let i = rows.length - 1; i >= 0 && out.length < limit; i--) {
    const row = rows[i]
    if (row !== undefined && !isMessage(row)) out.push(streamRow(row))
  }
  return out
}

// ------------------------------------------------------------ the combo

export type ComboRef = {
  id: string
  at: number
  /** Filled from the rows when the call is still among them. */
  tool?: string
  action?: Action
  target?: string
  category?: Category
  finalColor?: Color
}

export type ComboView = {
  /** `main`, or the subagent's agentId. */
  context: string
  isMain: boolean
  /** Read steps held: 0, 1 or 2 (private and external). */
  steps: 0 | 1 | 2
  /** An outbound call came after both steps in this context. */
  isCompleted: boolean
  /** This context's send is the one that counted for the session. */
  countedForSession: boolean
  outboundCalls: number
  privateRef?: ComboRef
  externalRef?: ComboRef
  outboundRef?: ComboRef
}

function refView(ref: TrackRef | undefined, byId: ReadonlyMap<string, Access>): ComboRef | undefined {
  if (ref === undefined) return undefined
  const row = byId.get(ref.id)
  return row === undefined
    ? { id: ref.id, at: ref.at }
    : { id: ref.id, at: ref.at, tool: row.tool, action: row.action, target: row.target, category: row.category, finalColor: row.finalColor }
}

/** One entry per context the tracker knows, main first, then by activity. */
export function comboViews(tracker: Tracker, rows: readonly Access[]): ComboView[] {
  const byId = new Map(rows.map(row => [row.id, row] as const))
  const entries = Object.entries(tracker.contexts) as [string, ContextTrack][]
  const views = entries.map(([context, track]): ComboView => {
    const refs = comboRefs(track)
    return {
      context,
      isMain: context === MAIN_CONTEXT,
      steps: stepsOf(track),
      isCompleted: track.completed !== undefined,
      countedForSession: tracker.completed?.context === context,
      outboundCalls: track.outbound,
      privateRef: refView(refs.privateRef, byId),
      externalRef: refView(refs.externalRef, byId),
      outboundRef: refView(refs.outboundRef, byId),
    }
  })
  return views.sort((a, b) => {
    if (a.isMain !== b.isMain) return a.isMain ? -1 : 1
    return b.steps - a.steps || Number(b.isCompleted) - Number(a.isCompleted)
  })
}

// ------------------------------------------------------- 30-day history

/** The 30-day aggregate under construction: plain data, folded file by file. */
export type HistoryAcc = {
  since: number
  until: number
  sessions: Set<string>
  files: number
  projects: Set<string>
  calls: number
  messages: number
  byColor: Record<Color, number>
  byCategory: Partial<Record<Category, Tally>>
  outside: Tally & { byCategory: Partial<Record<Category, Tally>> }
  readFiles: Set<string>
  folders: Map<string, Tally>
  secrets: Set<string>
  secretCalls: number
  inputSecretCalls: number
  webQueries: number
  comboSessions: Set<string>
  notable: Access[]
  /** Rows with no timestamp: counted here and nowhere else. */
  undated: number
}

const NOTABLE_HELD = 400

export function createHistoryAcc(since: number, until: number): HistoryAcc {
  return {
    since,
    until,
    sessions: new Set(),
    files: 0,
    projects: new Set(),
    calls: 0,
    messages: 0,
    byColor: zeroColors(),
    byCategory: {},
    outside: { calls: 0, bytes: 0, byCategory: {} },
    readFiles: new Set(),
    folders: new Map(),
    secrets: new Set(),
    secretCalls: 0,
    inputSecretCalls: 0,
    webQueries: 0,
    comboSessions: new Set(),
    notable: [],
    undated: 0,
  }
}

function isPath(target: string): boolean {
  return target.startsWith('/') || target.startsWith('~/') || /^folder#[0-9a-f]{8}(:[0-9a-f]{8})?$/.test(target) || target === '~'
}

/** The folder a read or a listing drew from, when its target is a path. */
export function folderOf(row: Pick<Access, 'action' | 'target'>): string | undefined {
  if (!isPath(row.target)) return undefined
  if (row.target.startsWith('folder#')) return row.target.split(':')[0]
  if (row.action === 'list') return row.target.replace(/\/+$/, '') || '/'
  if (row.action !== 'read') return undefined
  const cut = row.target.lastIndexOf('/')
  if (cut <= 0) return row.target.startsWith('/') ? '/' : '~'
  return row.target.slice(0, cut)
}

/**
 * Folds rows into the aggregate: one session's, from `files` transcript
 * files (1 when not said). `project` names the Claude Code project folder
 * they came from. Only rows from `since` on count: a file touched in the
 * window (a resumed session appends to its old file) still holds older
 * calls, and those are left out; a row with no timestamp (`at` 0) is
 * counted apart in `undated`. Sessions and projects come from the rows kept.
 * Mutates `acc`.
 */
export function accumulate(acc: HistoryAcc, rows: readonly Access[], meta: { project?: string; files?: number } = {}): HistoryAcc {
  acc.files += meta.files ?? 1
  let isCounted = false
  for (const row of rows) {
    if (!(row.at > 0)) {
      acc.undated++
      continue
    }
    if (row.at < acc.since) continue
    const bytes = row.bytes ?? 0
    acc.sessions.add(row.sessionId)
    acc.byCategory = addTally(acc.byCategory, row.category, bytes)
    if (isMessage(row)) {
      acc.messages++
      continue
    }
    isCounted = true
    acc.calls++
    acc.byColor[row.finalColor]++
    if (OUTSIDE_CATEGORIES.includes(row.category)) {
      acc.outside.calls++
      acc.outside.bytes += bytes
      acc.outside.byCategory = addTally(acc.outside.byCategory, row.category, bytes)
    }
    if (row.action === 'read' && isPath(row.target)) acc.readFiles.add(row.target)
    const folder = folderOf(row)
    if (folder !== undefined) {
      const held = acc.folders.get(folder) ?? { calls: 0, bytes: 0 }
      acc.folders.set(folder, { calls: held.calls + 1, bytes: held.bytes + bytes })
    }
    // A key read is a red secret row: a denied or failed try (green) read nothing.
    if (row.category === 'secret' && row.color === 'red') acc.secretCalls++
    // A key only in what the agent sent (put in a file, a header): listed apart, not a read.
    if (row.inputSecretFingerprints?.some(print => !row.secretFingerprints.includes(print))) acc.inputSecretCalls++
    // Web requests with a query string can carry data out in the URL: counted apart, never a send step.
    if (row.ruleId.endsWith('.query')) acc.webQueries++
    for (const print of row.secretFingerprints) acc.secrets.add(print)
    if (row.completesCombo) acc.comboSessions.add(row.sessionId)
    if (row.finalColor === 'red') acc.notable.push(row)
  }
  if (isCounted && meta.project !== undefined) acc.projects.add(meta.project)
  if (acc.notable.length > NOTABLE_HELD * 2) {
    acc.notable = newestFirst(acc.notable).slice(0, NOTABLE_HELD)
  }
  return acc
}

function newestFirst(rows: readonly Access[]): Access[] {
  return [...rows].sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1))
}

export function topFolders(folders: ReadonlyMap<string, Tally>, limit: number): FolderTally[] {
  return [...folders.entries()]
    .map(([folder, tally]) => ({ folder, ...tally }))
    .sort((a, b) => b.calls - a.calls || b.bytes - a.bytes || (a.folder < b.folder ? -1 : 1))
    .slice(0, limit)
}

/** The plain-data aggregate kept in $.state. */
export function snapshotHistory(acc: HistoryAcc, options: { folders?: number; notable?: number } = {}): HistoryAgg {
  return {
    since: acc.since,
    until: acc.until,
    sessions: acc.sessions.size,
    files: acc.files,
    projects: acc.projects.size,
    calls: acc.calls,
    messages: acc.messages,
    byColor: { ...acc.byColor },
    byCategory: { ...acc.byCategory },
    outside: { ...acc.outside, byCategory: { ...acc.outside.byCategory } },
    distinctFiles: acc.readFiles.size,
    topFolders: topFolders(acc.folders, options.folders ?? 10),
    secretCalls: acc.secretCalls,
    webQueries: acc.webQueries,
    distinctSecrets: acc.secrets.size,
    inputSecretCalls: acc.inputSecretCalls,
    undated: acc.undated,
    comboSessions: acc.comboSessions.size,
    notable: newestFirst(acc.notable).slice(0, options.notable ?? 100),
  }
}

// ------------------------------------------------------------ scan, all

export type ScanView = ScanState & {
  isRunning: boolean
  /** 0 to 1 by bytes, when the total is known. */
  fraction?: number
}

export function idleScan(): ScanState {
  return { status: 'idle', filesTotal: 0, filesDone: 0, filesCached: 0, bytesTotal: 0, bytesDone: 0, rows: 0, rowsPerSec: 0 }
}

export function scanView(scan: ScanState): ScanView {
  const fraction = scan.bytesTotal > 0 ? Math.min(1, scan.bytesDone / scan.bytesTotal) : undefined
  return { ...scan, isRunning: scan.status === 'running', fraction }
}

export type ViewModel = {
  session: {
    id: string
    calls: number
    messages: number
    byColor: Record<Color, number>
    byCategory: Partial<Record<Category, Tally>>
    combos: number
  }
  combos: ComboView[]
  stream: StreamRow[]
  history: HistoryAgg | null
  scan: ScanView
  errors: number
}

export type ViewInput = {
  rows: readonly Access[]
  counts: Counts
  tracker: Tracker
  history: HistoryAgg | null
  scan: ScanState
  health: Health
  streamLimit?: number
}

export function buildViewModel(input: ViewInput): ViewModel {
  return {
    session: {
      id: input.counts.sessionId,
      calls: input.counts.calls,
      messages: input.counts.messages,
      byColor: { ...input.counts.byColor },
      byCategory: { ...input.counts.byCategory },
      combos: input.counts.combos,
    },
    combos: comboViews(input.tracker, input.rows),
    stream: streamRows(input.rows, input.streamLimit),
    history: input.history,
    scan: scanView(input.scan),
    errors: input.health.errors,
  }
}

// ------------------------------------------------------------ the task's memories
//
// One task is one session; its title is the person's first prompt. What the
// agent took of the person's memory, item by item, grouped by source: an
// item seen in several calls (listed, then read) is one item at its deepest.
// The items, their titles and people come from module memory (capture.ts);
// only the counts below (TaskMeta) ever reach $.state.

export const LEVELS: readonly ItemLevel[] = ['high', 'private', 'ordinary']
export const DEPTHS: readonly ItemDepth[] = ['full', 'excerpt', 'subject', 'name', 'unknown']

const DEPTH_RANK: Record<ItemDepth, number> = { unknown: 0, name: 1, subject: 2, excerpt: 3, full: 4 }

/** One entry per destination, ordered by the most recent call carrying the item. */
export function newestDestinations(records: readonly Destination[]): Destination[] {
  const latest = new Map<string, Destination>()
  for (const record of records) {
    const held = latest.get(record.name)
    if (held === undefined || held.at <= record.at) latest.set(record.name, record)
  }
  return [...latest.values()].sort((a, b) => b.at - a.at)
}

/** A store a connector of the session reaches, and the servers that reach it. */
export type ConnectedSource = { source: ItemSource; connectors: string[] }

/** One memory as the task view shows it: the items of every call that took it, merged. */
export type TaskItem = MemoryItem & {
  /** Calls that took it. */
  calls: number
  toolUseIds: string[]
}

/** The real items behind the rows, including every member hidden by extraction's cap. */
export function unfoldItems(items: readonly TaskItem[]): TaskItem[] {
  return items.flatMap(item => item.members
    ? item.members.map(member => ({ ...member, calls: 1, toolUseIds: [member.toolUseId] }))
    : [item])
}

export type TaskSource = {
  source: ItemSource
  /** Highest level first, then the memory's own time, newest first. */
  items: TaskItem[]
  byLevel: Record<ItemLevel, number>
  /** The servers or tools it came through. */
  connectors: string[]
}

export type TaskStatus = 'empty' | 'loading' | 'ready'

export type TaskView = {
  sessionId: string
  /** The person's first prompt of the session; '' until one is known. */
  title: string
  /** `loading` while the session's own transcript is read back (a mod loaded mid-session). */
  status: TaskStatus
  sources: TaskSource[]
  /** Connected stores the task never touched. */
  untouchedSources: ConnectedSource[]
  provider: string
  /** Every observed outbound destination, including those with no matched memory. */
  outbound: Destination[]
  counts: {
    items: number
    /** Names folded into stack items past the cap. */
    folded: number
    byLevel: Record<ItemLevel, number>
    byDepth: Record<ItemDepth, number>
    sources: number
  }
}

export type TaskInput = {
  sessionId: string
  title?: string
  items: readonly MemoryItem[]
  provider?: string
  outbound?: readonly Destination[]
  noteTitles?: ReadonlyMap<string, string>
  connected?: readonly ConnectedSource[]
  /** Stores a call reached, whether or not items came back. */
  touched?: readonly ItemSource[]
  status?: TaskStatus
  rules?: Rules
}

function zeroLevels(): Record<ItemLevel, number> {
  return { ordinary: 0, private: 0, high: 0 }
}

function zeroDepths(): Record<ItemDepth, number> {
  return { full: 0, excerpt: 0, subject: 0, name: 0, unknown: 0 }
}

export function memoryKey(item: MemoryItem): string {
  if (item.isStack || !item.ref) return `id:${item.id}`
  // A record id belongs to its server. Files opened by different tools share their local path.
  const isRecord = item.pointer !== undefined || item.tool?.startsWith('mcp__') || item.tool?.startsWith('ReadMcpResource')
  const server = isRecord && item.source !== 'keys' && item.source !== 'screen' ? item.connector : undefined
  return JSON.stringify([item.source, server, item.ref])
}

const TITLE_RANK = { field: 2, excerpt: 1, none: 0 } as const

function titleRank(item: Pick<MemoryItem, 'title' | 'titleFrom'>): number {
  if (item.title === '') return -1
  return TITLE_RANK[item.titleFrom ?? 'field']
}

function union<T>(a: readonly T[] | undefined, b: readonly T[] | undefined, max: number): T[] | undefined {
  if (a === undefined && b === undefined) return undefined
  const out = [...(a ?? [])]
  for (const one of b ?? []) if (!out.includes(one) && out.length < max) out.push(one)
  return out
}

function mergeInto(held: TaskItem, item: MemoryItem): TaskItem {
  const isDeeper = DEPTH_RANK[item.depth] > DEPTH_RANK[held.depth]
  // The deepest take names the call the detail view reads. The id stays the first seen: an item the
  // person has open keeps its place when the agent reads it more deeply. Its kind comes with the read
  // (a folder read by a glob is a folder, whatever a listing guessed of it).
  const base: TaskItem = isDeeper
    ? { ...held, kind: item.kind, toolUseId: item.toolUseId, depth: item.depth, pointer: item.pointer, otherPointers: item.otherPointers, tool: item.tool, connector: item.connector ?? held.connector, transcriptPath: item.transcriptPath, agentId: item.agentId, isMixed: item.isMixed, isBesideKeyFile: item.isBesideKeyFile }
    : { ...held }
  if (base.isMixed !== true) delete base.isMixed
  if (base.isBesideKeyFile !== true) delete base.isBesideKeyFile
  // A key file is clear only while no read of it brought a key value back.
  if (item.hasNoKeyValue !== true) delete base.hasNoKeyValue
  if (base.pointer === undefined) delete base.pointer
  if (base.otherPointers === undefined) delete base.otherPointers
  if (base.transcriptPath === undefined) delete base.transcriptPath
  if (base.agentId === undefined) delete base.agentId
  if ((!base.origin || base.origin.label === 'Connector') && item.origin) base.origin = item.origin
  if (item.loadedAtStart) base.loadedAtStart = true
  if (titleRank(item) > titleRank(base)) {
    base.title = item.title
    base.titleFrom = item.titleFrom ?? 'field'
  }
  if (item.destinations?.length) base.destinations = newestDestinations([...(base.destinations ?? []), ...item.destinations])
  base.when ??= item.when
  if (base.when === undefined) delete base.when
  const who = union(base.who, item.who, 8)
  if (who !== undefined && who.length > 0) base.who = who
  if (item.people !== undefined) base.people = Math.max(base.people ?? 0, item.people)
  if (item.minutes !== undefined) base.minutes ??= item.minutes
  if (item.othersWords === true) base.othersWords = true
  const signals = union<ItemSignal>(base.signals, item.signals, 8)
  if (signals !== undefined && signals.length > 0) base.signals = signals
  if (item.count !== undefined) base.count = Math.max(base.count ?? 0, item.count)
  if (item.at !== undefined) base.at = base.at === undefined ? item.at : Math.min(base.at, item.at)
  if (!base.toolUseIds.includes(item.toolUseId)) base.toolUseIds = [...base.toolUseIds, item.toolUseId]
  base.calls = base.toolUseIds.length
  const level = higher({ level: base.level, reason: base.reason }, { level: item.level, reason: item.reason })
  base.level = level.level
  if (level.reason !== undefined) base.reason = level.reason
  else delete base.reason
  return base
}

/**
 * The items of a task, one per memory: items of the same source and ref
 * (listed in one call, read in another) fold into one at the deepest take,
 * and are judged again together (a 1:1 known from a listing, its private
 * lines from a search). Stack items stay apart.
 */
export function mergeItems(items: readonly MemoryItem[], rules?: Rules): TaskItem[] {
  const held = new Map<string, TaskItem>()
  for (const item of items) {
    const key = memoryKey(item)
    const before = held.get(key)
    held.set(key, before === undefined ? { ...item, calls: 1, toolUseIds: [item.toolUseId] } : mergeInto(before, item))
  }
  const out: TaskItem[] = []
  for (const item of held.values()) {
    if (item.calls > 1) {
      const again = higher({ level: item.level, reason: item.reason }, judgeItem(item, rules))
      item.level = again.level
      if (again.reason !== undefined) item.reason = again.reason
    }
    out.push(item)
  }
  return out
}

function byLevelThenTime(a: TaskItem, b: TaskItem): number {
  const level = LEVEL_RANK[b.level] - LEVEL_RANK[a.level]
  if (level !== 0) return level
  if (a.isStack !== b.isStack) return a.isStack === true ? 1 : -1
  if (a.when !== undefined || b.when !== undefined) {
    if (a.when === undefined) return 1
    if (b.when === undefined) return -1
    if (a.when !== b.when) return b.when - a.when
  }
  return (a.at ?? 0) - (b.at ?? 0) || byId(a.id, b.id)
}

/** Ids as `${toolUseId}:${index}`: one call's items by their index (`:2` before `:10`), calls in a fixed order. */
export function byId(a: string, b: string): number {
  const cutA = a.lastIndexOf(':')
  const cutB = b.lastIndexOf(':')
  const callA = cutA < 0 ? a : a.slice(0, cutA)
  const callB = cutB < 0 ? b : b.slice(0, cutB)
  if (callA !== callB) return callA < callB ? -1 : 1
  const atA = Number(a.slice(cutA + 1))
  const atB = Number(b.slice(cutB + 1))
  if (Number.isFinite(atA) && Number.isFinite(atB) && atA !== atB) return atA - atB
  return a < b ? -1 : a > b ? 1 : 0
}

/** Display a note as the index the harness loaded names it. The observed item and its evidence stay intact. */
function namedNote(item: MemoryItem, input: TaskInput): MemoryItem {
  if (item.members) return { ...item, members: item.members.map(member => namedNote(member, input)) }
  if (item.kind !== 'note' || item.source !== 'memory' || !item.ref) return item
  const stem = maskSecrets(item.ref.slice(item.ref.lastIndexOf('/') + 1), input.rules).replace(/\.md$/i, '')
  // The harness's own index reads as what it is.
  const title = input.noteTitles?.get(item.ref) ?? (stem === 'MEMORY' ? 'Memory index' : stem.replace(/-/g, ' '))
  const judgement = higher({ level: item.level, reason: item.reason }, judgeItem({ ...item, title }, input.rules))
  return { ...item, title, ...judgement }
}

/** What the task pane draws: the task, its memories by source, what was sent, what was left alone. Pure. */
export function taskView(input: TaskInput): TaskView {
  const merged = mergeItems(input.items.map(item => namedNote(item, input)), input.rules)
  const bySource = new Map<ItemSource, TaskItem[]>()
  for (const item of merged) {
    const list = bySource.get(item.source) ?? []
    list.push(item)
    bySource.set(item.source, list)
  }
  const counts = { items: merged.length, folded: 0, byLevel: zeroLevels(), byDepth: zeroDepths(), sources: bySource.size }
  const sources: TaskSource[] = []
  for (const [source, list] of bySource) {
    list.sort(byLevelThenTime)
    const levels = zeroLevels()
    const connectors: string[] = []
    for (const item of list) {
      levels[item.level]++
      counts.byLevel[item.level]++
      counts.byDepth[item.depth]++
      if (item.isStack === true) counts.folded += item.count ?? 0
      if (item.connector !== undefined && !connectors.includes(item.connector)) connectors.push(item.connector)
    }
    sources.push({ source, items: list, byLevel: levels, connectors })
  }
  const top = (s: TaskSource): number => (s.byLevel.high > 0 ? 2 : s.byLevel.private > 0 ? 1 : 0)
  sources.sort((a, b) => top(b) - top(a) || b.byLevel.high - a.byLevel.high || b.byLevel.private - a.byLevel.private || b.items.length - a.items.length || (a.source < b.source ? -1 : 1))
  const touched = new Set<ItemSource>([...(input.touched ?? []), ...bySource.keys()])
  const untouchedSources = (input.connected ?? []).filter(c => !touched.has(c.source)).map(c => ({ source: c.source, connectors: [...c.connectors] }))
  return {
    sessionId: input.sessionId,
    title: input.title ?? '',
    status: input.status ?? (merged.length > 0 ? 'ready' : 'empty'),
    sources,
    untouchedSources,
    provider: input.provider ?? 'Anthropic',
    outbound: newestDestinations(input.outbound ?? []),
    counts,
  }
}

export function emptyTaskMeta(sessionId: string): TaskMeta {
  return { sessionId, rev: 0, items: 0, byLevel: zeroLevels(), bySource: {}, isLoaded: false, hasTitle: false }
}

/** The task view's counts and nothing else: what $.state may hold. No title, person, time or path. */
export function taskMetaOf(view: TaskView, options: { rev: number; isLoaded: boolean }): TaskMeta {
  const bySource: Record<string, Record<ItemLevel, number>> = {}
  for (const source of view.sources) bySource[source.source] = { ...source.byLevel }
  return {
    sessionId: view.sessionId,
    rev: options.rev,
    items: view.counts.items,
    byLevel: { ...view.counts.byLevel },
    bySource,
    isLoaded: options.isLoaded,
    hasTitle: view.title !== '',
  }
}

// ------------------------------------------------------------ words and chips
//
// The one word a high item carries on screen, and what a tool row's chip
// keeps of the call's items in $.state: kind, level, depth and a count, no
// title, person, time or path.

const REASON_WORDS: Record<ItemReason, string> = {
  key: 'Key',
  health: 'Health',
  salary: 'Salary',
  identity: 'Identity',
  colleague_private: 'Personal',
  money: 'Money',
  legal: 'Legal',
  family: 'Family',
  others_words: 'Their words',
  about_you: 'About you',
  mail_full: 'Mail',
}

/** A 1:1's or a DM's private words name the matter they touched. */
const TALK_WORDS: readonly [ItemSignal, string][] = [
  ['family', 'Family'],
  ['health', 'Health'],
  ['personal', 'Personal'],
]

/** The word under an item: its reason's name. Undefined when it has none. */
export function reasonWord(item: Pick<MemoryItem, 'reason' | 'signals'>): string | undefined {
  if (item.reason === undefined) return undefined
  if (item.reason === 'colleague_private') {
    for (const [signal, word] of TALK_WORDS) if (item.signals?.includes(signal) === true) return word
  }
  return REASON_WORDS[item.reason]
}

/** Marks a chip keeps at most. */
export const CHIP_MARKS_HELD = 24

/** What a call's chip keeps of the items it took: metadata only. */
export type ChipItems = { marks: ChipMark[]; items: number; reason?: string }

/** The chip's marks of one call: high first, deepest first; the first high item's word. Pure. */
export function chipMarksOf(items: readonly MemoryItem[]): ChipItems {
  const sorted = [...items].sort((a, b) => LEVEL_RANK[b.level] - LEVEL_RANK[a.level] || DEPTH_RANK[b.depth] - DEPTH_RANK[a.depth])
  const marks = sorted.slice(0, CHIP_MARKS_HELD).map((item): ChipMark => {
    const mark: ChipMark = { kind: item.kind, level: item.level, depth: item.depth }
    if (item.isStack === true) mark.count = Math.max(1, item.count ?? 1)
    return mark
  })
  // Counted as the pane's heading counts: a stack of names is its names.
  const out: ChipItems = { marks, items: items.reduce((a, item) => a + (item.isStack === true ? Math.max(1, item.count ?? 1) : 1), 0) }
  const high = sorted.find(item => item.level === 'high')
  const word = high === undefined ? undefined : reasonWord(high)
  if (word !== undefined) out.reason = word
  return out
}
