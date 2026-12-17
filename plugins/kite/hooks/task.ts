// Each task holds its own reads and matches later sends against their evidence.
import type { Raised } from './alert'
import { carries, contentShingles, destinationPayloads } from './carry'
import type { CarryPayload, ResolveGitRemote } from './carry'
import { extractItems } from './items'
import type { ItemCtx } from './items'
import type { Call, Ctx, Judgement, MemoryItem } from './model'
import { isUnder, resolvePath } from './paths'
import type { Rules } from './rules'
import { maskSecrets } from './secrets'
import { taskView } from './view'
import type { TaskView } from './view'

type Moment = { at: number; lane: string; order?: number }

type Evidence = {
  member: MemoryItem
  hashes?: Set<number>
  prints?: readonly string[]
}

/** Content hashes held per session. Past it the oldest are evicted; titles and key fingerprints still match. */
const MAX_SHINGLES = 256_000

function dropHashes(h: TaskHold, entry: Evidence): void {
  if (h.shingled.delete(entry)) h.shingleCount -= entry.hashes?.size ?? 0
  delete entry.hashes
}

function indexHashes(h: TaskHold, parts: readonly Evidence[]): void {
  for (const entry of parts) {
    if (!entry.hashes?.size) continue
    h.shingled.add(entry)
    h.shingleCount += entry.hashes.size
  }
  while (h.shingleCount > MAX_SHINGLES) dropHashes(h, h.shingled.values().next().value!)
}

/** What one call took, as the task holds it. */
export type CallTake = {
  id: string
  items: MemoryItem[]
  evidence?: Map<string, Evidence[]>
  started?: Moment
  finished?: Moment
  payloads?: CarryPayload[]
  /** Titles observed in MEMORY.md indexes. No index text is retained. */
  noteTitles?: Map<string, string>
}

/** Note titles from a MEMORY.md index's links to files beside it. Links are never followed. */
function indexNoteTitles(index: string, text: string, titles: Map<string, string>, rules?: Rules): void {
  const dir = index.slice(0, index.lastIndexOf('/')) || '/'
  const link = /^\s*[-*+]\s+\[(.+?)\]\((?:<([^>\r\n]+)>|([^\s)]+))(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'))?\)/gm
  for (const match of text.matchAll(link)) {
    let relative = (match[2] ?? match[3] ?? '').split('#', 1)[0] ?? ''
    try { relative = decodeURIComponent(relative) } catch { continue }
    if (!/\.md$/i.test(relative) || /^(?:\/|~|\$|[a-z][\w+.-]*:)/i.test(relative)) continue
    const path = resolvePath(relative, dir, dir)
    if (!isUnder(path, dir)) continue
    const title = maskSecrets(match[1]!, rules).trim().slice(0, 160)
    if (title) titles.set(path, title)
  }
}

export async function takeOf(
  call: Call,
  judgement: Judgement,
  ctx: Ctx,
  meta: {
    id: string
    at: number
    agentId?: string
    serverTools?: (server: string) => readonly string[]
    outerRepo?: string
    madeHere?: (abs: string) => boolean
    /** Where a listing's names are on disk (checkListing). */
    listed?: (abs: string) => boolean | undefined
    gitRemote?: ResolveGitRemote
    lane?: string
    startOrder?: number
    endOrder?: number
    endedAt?: number
  },
  rules?: Rules,
): Promise<CallTake> {
  const itemCtx: ItemCtx = { ...ctx }
  if (meta.serverTools !== undefined) itemCtx.serverTools = meta.serverTools
  if (meta.outerRepo !== undefined) itemCtx.outerRepo = meta.outerRepo
  if (meta.madeHere !== undefined) itemCtx.madeHere = meta.madeHere
  if (meta.listed !== undefined) itemCtx.listed = meta.listed
  const evidence = new Map<string, Evidence[]>()
  const noteTitles = new Map<string, string>()
  const items = extractItems({ ...call, id: meta.id }, judgement, itemCtx, rules, (ownerId, member, text) => {
    const entry: Evidence = { member }
    if (text && member.source === 'memory' && member.ref?.endsWith('/MEMORY.md')) {
      indexNoteTitles(member.ref, text, noteTitles, rules)
    }
    if (member.source === 'keys') {
      const suffix = member.ref?.slice((member.ref.lastIndexOf('#') + 1))
      // A named key has only its own value. A whole key file represents all of its values.
      if (member.ref?.includes('#')) {
        entry.prints = judgement.outputKeyFingerprints?.get(`name:${member.title}`) ?? judgement.outputKeyFingerprints?.get(`kind:${suffix}`)
        if (!entry.prints && typeof call.input.command === 'string' && call.input.command.trim() === `printenv ${member.title}`) entry.prints = judgement.secretFingerprints
      } else entry.prints = judgement.secretFingerprints
    } else if (text) entry.hashes = contentShingles(text)
    const parts = evidence.get(ownerId) ?? []
    parts.push(entry)
    evidence.set(ownerId, parts)
  })
  for (const item of items) {
    for (const member of [item, ...(item.members ?? [])]) {
      member.at = meta.at
      if (meta.agentId !== undefined) member.agentId = meta.agentId
    }
  }
  const lane = meta.lane ?? 'live'
  const take: CallTake = { id: meta.id, items, evidence, finished: { at: meta.endedAt ?? meta.at, order: meta.endOrder, lane } }
  if (noteTitles.size) take.noteTitles = noteTitles
  const payloads = await destinationPayloads(call, judgement, ctx, rules, meta.gitRemote)
  if (payloads.length) {
    take.started = { at: meta.at, order: meta.startOrder, lane }
    take.payloads = payloads
  }
  return take
}

export type TaskHold = {
  sessionId: string
  /** Items by tool_use_id, in the order the calls were taken. */
  calls: Map<string, MemoryItem[]>
  noteTitles: Map<string, string>
  shingled: Set<Evidence>
  shingleCount: number
  evidence: Map<string, { owner: MemoryItem; parts: Evidence[]; at: Moment }>
  /** Live sends received before the historical reads are in place, released when the load finishes. */
  duringLoad?: CallTake[]
  /** `waitingForTranscript`: the transcript was missing or empty when checked and may still appear. */
  loadState: 'starting' | 'waitingForTranscript' | 'done'
  items: number
}

/** Items held at most: past it the oldest calls' items are let go. */
const TASK_ITEMS_MAX = 20_000

function takenBefore(end: Moment, start: Moment): boolean {
  if (end.lane === 'session-start') return true
  if (end.lane === start.lane && end.order !== undefined && start.order !== undefined) return end.order < start.order
  if (!end.at || !start.at) return false
  return end.at < start.at || (end.at === start.at && end.lane === start.lane)
}

export function carried(h: TaskHold, take: CallTake, sends?: Raised[]): void {
  const start = take.started
  if (!sends || !start || !take.payloads?.length) return
  for (const { owner, parts, at } of h.evidence.values()) {
    if (owner.toolUseId === take.id || !takenBefore(at, start)) continue
    for (const payload of take.payloads) {
      if (parts.some(part => carries(part.member, part.hashes, part.prints, payload))) {
        sends.push({ type: 'sent', item: owner, to: payload })
      }
    }
  }
}

export function holdTake(h: TaskHold, take: CallTake, sends?: Raised[]): boolean {
  carried(h, take, sends)
  let changed = false
  for (const [path, title] of take.noteTitles ?? []) {
    if (h.noteTitles.get(path) === title) continue
    h.noteTitles.set(path, title)
    changed = true
  }
  if (take.items.length > 0 && !h.calls.has(take.id)) {
    h.calls.set(take.id, take.items)
    for (const item of take.items) {
      const parts = take.evidence?.get(item.id) ?? [{ member: item }]
      indexHashes(h, parts)
      h.evidence.set(item.id, { owner: item, parts, at: take.finished ?? { at: item.at ?? 0, lane: 'live' } })
    }
    h.items += take.items.length
    changed = true
    while (h.items > TASK_ITEMS_MAX && h.calls.size > 1) {
      const oldest = h.calls.keys().next().value as string
      for (const item of h.calls.get(oldest) ?? []) {
        h.evidence.get(item.id)?.parts.forEach(part => dropHashes(h, part))
        h.evidence.delete(item.id)
        h.items--
      }
      h.calls.delete(oldest)
    }
  }
  return changed
}

export function taskViewOfHold(h: TaskHold, rules?: Rules): TaskView {
  const items = [...h.calls.values()].flat()
  return taskView({
    sessionId: h.sessionId,
    items,
    noteTitles: h.noteTitles,
    status: h.loadState === 'starting' ? 'loading' : items.length > 0 ? 'ready' : 'empty',
    rules,
  })
}

export function createHold(sessionId: string): TaskHold {
  return { sessionId, calls: new Map(), noteTitles: new Map(), evidence: new Map(), shingled: new Set(), shingleCount: 0, loadState: 'starting', items: 0 }
}
