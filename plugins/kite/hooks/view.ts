import type { ItemDepth, ItemLevel, ItemReason, ItemSignal, ItemSource, MemoryItem } from './model'
import type { Rules } from './rules'
import type { TaskMeta } from '../types'
import { LEVEL_RANK } from './model'
import { DEFAULT_POLICY } from './policy-data'
import { higher, judgeItem } from './sensitivity'
import { maskSecrets } from './secrets'

const DEPTH_RANK: Record<ItemDepth, number> = { unknown: 0, name: 1, subject: 2, excerpt: 3, full: 4 }

/** One memory as the task view shows it: the items of every call that took it, merged. */
export type TaskItem = MemoryItem & {
  /** Calls that took it. */
  toolUseIds: string[]
}

type TaskSource = {
  source: ItemSource
  /** Highest level first, then the memory's own time, newest first. */
  items: TaskItem[]
  byLevel: Record<ItemLevel, number>
}

type TaskStatus = 'empty' | 'loading' | 'ready'

export type TaskView = {
  sessionId: string
  /** `loading` while the session's own transcript is read back (a mod loaded mid-session). */
  status: TaskStatus
  sources: TaskSource[]
  counts: {
    items: number
    byLevel: Record<ItemLevel, number>
  }
}

type TaskInput = {
  sessionId: string
  items: readonly MemoryItem[]
  noteTitles?: ReadonlyMap<string, string>
  status?: TaskStatus
  rules?: Rules
}

function zeroLevels(): Record<ItemLevel, number> {
  return { ordinary: 0, private: 0, high: 0 }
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
  const base: TaskItem = isDeeper
    ? { ...held, kind: item.kind, toolUseId: item.toolUseId, depth: item.depth, pointer: item.pointer, otherPointers: item.otherPointers, tool: item.tool, connector: item.connector ?? held.connector, agentId: item.agentId, isMixed: item.isMixed, isBesideKeyFile: item.isBesideKeyFile }
    : { ...held }
  if (base.isMixed !== true) delete base.isMixed
  if (base.isBesideKeyFile !== true) delete base.isBesideKeyFile
  // A key file is clear only while no read of it brought a key value back.
  if (item.hasNoKeyValue !== true) delete base.hasNoKeyValue
  if (base.pointer === undefined) delete base.pointer
  if (base.otherPointers === undefined) delete base.otherPointers
  if (base.agentId === undefined) delete base.agentId
  if (item.isInstruction) base.isInstruction = true
  if (titleRank(item) > titleRank(base)) {
    base.title = item.title
    base.titleFrom = item.titleFrom ?? 'field'
  }
  base.when ??= item.when
  if (base.when === undefined) delete base.when
  const who = union(base.who, item.who, 8)
  if (who !== undefined && who.length > 0) base.who = who
  if (item.people !== undefined) base.people = Math.max(base.people ?? 0, item.people)
  if (item.othersWords === true) base.othersWords = true
  const signals = union<ItemSignal>(base.signals, item.signals, 8)
  if (signals !== undefined && signals.length > 0) base.signals = signals
  if (item.count !== undefined) base.count = Math.max(base.count ?? 0, item.count)
  if (item.at !== undefined) base.at = base.at === undefined ? item.at : Math.min(base.at, item.at)
  if (!base.toolUseIds.includes(item.toolUseId)) base.toolUseIds = [...base.toolUseIds, item.toolUseId]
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
    held.set(key, before === undefined ? { ...item, toolUseIds: [item.toolUseId] } : mergeInto(before, item))
  }
  const out: TaskItem[] = []
  for (const item of held.values()) {
    if (item.toolUseIds.length > 1) {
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

export function taskView(input: TaskInput): TaskView {
  const merged = mergeItems(input.items.map(item => namedNote(item, input)), input.rules)
  const bySource = new Map<ItemSource, TaskItem[]>()
  for (const item of merged) {
    const list = bySource.get(item.source) ?? []
    list.push(item)
    bySource.set(item.source, list)
  }
  const counts = { items: merged.length, byLevel: zeroLevels() }
  const sources: TaskSource[] = []
  for (const [source, list] of bySource) {
    list.sort(byLevelThenTime)
    const levels = zeroLevels()
    for (const item of list) {
      levels[item.level]++
      counts.byLevel[item.level]++
    }
    sources.push({ source, items: list, byLevel: levels })
  }
  const top = (s: TaskSource): number => (s.byLevel.high > 0 ? 2 : s.byLevel.private > 0 ? 1 : 0)
  sources.sort((a, b) => top(b) - top(a) || b.byLevel.high - a.byLevel.high || b.byLevel.private - a.byLevel.private || b.items.length - a.items.length || (a.source < b.source ? -1 : 1))
  return {
    sessionId: input.sessionId,
    status: input.status ?? (merged.length > 0 ? 'ready' : 'empty'),
    sources,
    counts,
  }
}

export function emptyTaskMeta(sessionId: string): TaskMeta {
  return { sessionId, items: 0, byLevel: zeroLevels(), bySource: {}, isLoaded: false }
}

/** The task view's counts and nothing else: what $.state may hold. No title, person, time or path. */
export function taskMetaOf(view: TaskView, isLoaded: boolean): TaskMeta {
  const bySource: Record<string, Record<ItemLevel, number>> = {}
  for (const source of view.sources) bySource[source.source] = { ...source.byLevel }
  return {
    sessionId: view.sessionId,
    items: view.counts.items,
    byLevel: { ...view.counts.byLevel },
    bySource,
    isLoaded,
  }
}

export function classWord(name: string): string {
  return Object.hasOwn(DEFAULT_POLICY.classes, name) ? name.charAt(0).toUpperCase() + name.slice(1) : name
}

const REASON_WORDS: ReadonlyMap<ItemReason, string> = new Map([
  ['key', 'Key'],
  ['colleague_private', 'Personal'],
  ['others_words', 'Their words'],
  ['about_you', 'About you'],
  ['mail_full', 'Mail'],
])

/** A private conversation names the matter it touched. A custom class keeps its own name. */
export function reasonWord({ reason, signals, source }: Pick<MemoryItem, 'reason' | 'signals'> & { source?: ItemSource }): string | undefined {
  if (reason === undefined) return undefined
  if (source === 'shared') return classWord(reason)
  if (reason === 'colleague_private') {
    reason = ['family', 'health', 'personal'].find(name => signals?.includes(name)) ?? reason
  }
  return REASON_WORDS.get(reason) ?? classWord(reason)
}
