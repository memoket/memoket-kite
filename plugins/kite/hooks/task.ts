// Each task holds its own reads and matches later sends against their evidence.
import type { Raised } from './alert'
import { carries, contentShingles, destinationPayloads, placeOf } from './carry'
import type { CarryPayload, ResolveGitRemote } from './carry'
import { extractItems, sourceOfCall, splitMcp } from './items'
import type { ItemCtx } from './items'
import type { Call, Ctx, Destination, ItemSource, Judgement, MemoryItem } from './model'
import { isUnder, resolvePath } from './rules'
import type { Rules } from './rules'
import { maskSecrets } from './secrets'
import { newestDestinations, taskView } from './view'
import type { ConnectedSource, TaskView } from './view'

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
  /** The store a connector call reached, items or none. */
  source?: ItemSource
  connector?: string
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

/**
 * The memory items one judged call took, stamped with when it ran, its agent
 * and where its result can be read back; the store it reached; what it sent.
 * No `$`. Its parts never throw; a caller still counts one that does.
 */
export async function takeOf(
  call: Call,
  judgement: Judgement,
  ctx: Ctx,
  meta: {
    id: string
    at: number
    agentId?: string
    transcriptPath?: string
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
      if (meta.transcriptPath !== undefined) member.transcriptPath = meta.transcriptPath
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
  const source = sourceOfCall(call, judgement, itemCtx, rules)
  if (source !== undefined) {
    take.source = source
    const split = splitMcp(call.tool)
    if (split !== undefined) take.connector = split.server
  }
  return take
}

export type TaskHold = {
  sessionId: string
  /** The person's first prompt of the session, and when it was typed. */
  title?: { text: string; at: number }
  /** The session's name as the app shows it (its latest `custom-title`), preferred over all else. */
  name?: string
  /** The engine's own title for the session (its latest `ai-title`), when it has no name. */
  aiName?: string
  /** Items by tool_use_id, in the order the calls were taken. */
  calls: Map<string, MemoryItem[]>
  /** Stores a call reached, with the servers that reached them. */
  touched: Map<ItemSource, Set<string>>
  /** Each place sent to (its host, else its fixed label) and when it was last sent to. Memory only. */
  outbound: Map<string, number>
  /** Each send's places, when it was sent, and the place's send before it: what a send held back on the live line leaves out. */
  sends: Map<string, { name: string; at: number; before?: number }[]>
  noteTitles: Map<string, string>
  shingled: Set<Evidence>
  shingleCount: number
  evidence: Map<string, { owner: MemoryItem; parts: Evidence[]; at: Moment }>
  /** Live sends received before the historical reads are in place, released when the load finishes. */
  duringLoad?: CallTake[]
  /** `waitingForTranscript`: the transcript was missing or empty when checked and may still appear. */
  loadState: 'starting' | 'waitingForTranscript' | 'done'
  items: number
  rev: number
}

/** Items held at most: past it the oldest calls' items are let go. */
export const TASK_ITEMS_MAX = 20_000
function takenBefore(end: Moment, start: Moment): boolean {
  if (end.lane === 'session-start') return true
  if (end.lane === start.lane && end.order !== undefined && start.order !== undefined) return end.order < start.order
  if (!end.at || !start.at) return false
  return end.at < start.at || (end.at === start.at && end.lane === start.lane)
}

export function carried(h: TaskHold, take: CallTake, sends?: Raised[]): boolean {
  const start = take.started
  if (!start || !take.payloads?.length) return false
  let changed = false
  for (const held of h.evidence.values()) {
    if (held.owner.toolUseId === take.id || !takenBefore(held.at, start)) continue
    for (const payload of take.payloads) {
      // One place per host: two hosts behind one label are two places.
      const place = placeOf(payload)
      const previous = held.owner.destinations?.find(d => d.name === place)
      let matched = 0
      let memberChanged = false
      for (const part of held.parts) {
        if (!carries(part.member, part.hashes, part.prints, payload)) continue
        matched++
        if (held.owner.isStack) {
          const before = part.member.destinations ?? []
          const last = before.find(d => d.name === place)
          if (!last || last.at < start.at) {
            part.member.destinations = newestDestinations([...before, { name: place, at: start.at }])
            memberChanged = true
          }
        }
      }
      if (!matched || (previous && previous.at >= start.at && !memberChanged)) continue
      const destination = { name: place, at: Math.max(previous?.at ?? 0, start.at) }
      const count = held.owner.isStack ? held.parts.filter(p => p.member.destinations?.some(d => d.name === place)).length : 1
      held.owner.destinations = newestDestinations([...(held.owner.destinations ?? []).filter(p => p.name !== place), count > 1 ? { ...destination, count } : destination])
      changed = true
      sends?.push({ type: 'sent', item: held.owner, to: payload })
    }
  }
  return changed
}

/** Sends remembered for the live line's hold-back: only the latest few can be on it. */
const SENDS_HELD = 64
/** Places remembered as sent to: past it the place sent to longest ago is let go. A place a memory went to stays on its item. */
const OUTBOUND_HELD = 64

/** One call's take into the hold; false when it changed nothing. `sends`: the memories it carried to a place, for the band (calls seen run here alone). */
export function holdTake(h: TaskHold, take: CallTake, sends?: Raised[]): boolean {
  let changed = carried(h, take, sends)
  for (const payload of take.payloads ?? []) {
    const place = placeOf(payload)
    const at = take.started?.at ?? 0
    const last = h.outbound.get(place)
    if (last !== undefined && last >= at) continue
    h.outbound.set(place, at)
    if (h.outbound.size > OUTBOUND_HELD) {
      let oldest: [string, number] | undefined
      for (const one of h.outbound) if (oldest === undefined || one[1] < oldest[1]) oldest = one
      h.outbound.delete(oldest![0])
    }
    const sent = h.sends.get(take.id) ?? []
    sent.push({ name: place, at, ...(last !== undefined ? { before: last } : {}) })
    h.sends.set(take.id, sent)
    while (h.sends.size > SENDS_HELD) h.sends.delete(h.sends.keys().next().value as string)
    changed = true
  }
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
  if (take.source !== undefined) {
    const servers = h.touched.get(take.source) ?? new Set<string>()
    if (!h.touched.has(take.source)) changed = true
    if (take.connector !== undefined) servers.add(take.connector)
    h.touched.set(take.source, servers)
  }
  return changed
}

export function holdPrompt(h: TaskHold, prompt: { at: number; text: string }): boolean {
  if (h.title !== undefined && h.title.at <= prompt.at) return false
  h.title = prompt
  return true
}

/**
 * The task's title: the session's name, else its ai-title, else the first
 * prompt. The prompt only once the load is done, so a name read back from
 * the transcript never replaces a long prompt a moment after it was drawn.
 */
function titleOfHold(h: TaskHold): string {
  return h.name ?? h.aiName ?? (h.loadState !== 'starting' ? h.title?.text : undefined) ?? ''
}

/** Calls the live line holds back a moment (it is still showing them land): whose items, and whose sends, the list leaves out. */
export type HeldBack = { items: ReadonlySet<string>; sends: ReadonlySet<string> }

/**
 * The task as the pane shows it. `without`: what the live line holds back:
 * those calls' items, and the places their sends reached, are left out
 * until it hands them off (a send's place until its message arrives).
 */
export function taskViewOfHold(h: TaskHold, provider: string, connected: ConnectedSource[], rules?: Rules, without?: HeldBack): TaskView {
  const items: MemoryItem[] = []
  for (const [id, list] of h.calls) if (without === undefined || !without.items.has(id)) items.push(...list)
  let outbound: Destination[] = Array.from(h.outbound, ([name, at]) => ({ name, at }))
  const unsent = without === undefined ? [] : [...without.sends].flatMap(id => h.sends.get(id) ?? [])
  if (unsent.length > 0) {
    const isUnsent = (d: Destination): boolean => unsent.some(one => one.name === d.name && one.at === d.at)
    outbound = outbound.flatMap(d => {
      const one = unsent.find(u => u.name === d.name && u.at === d.at)
      if (one === undefined) return [d]
      return one.before !== undefined ? [{ name: d.name, at: one.before }] : []
    })
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!
      if (item.destinations?.some(isUnsent)) items[i] = { ...item, destinations: item.destinations.filter(d => !isUnsent(d)) }
    }
  }
  return taskView({
    sessionId: h.sessionId,
    title: titleOfHold(h),
    items,
    provider,
    outbound,
    noteTitles: h.noteTitles,
    connected,
    touched: [...h.touched.keys()],
    status: h.loadState === 'starting' ? 'loading' : items.length > 0 ? 'ready' : 'empty',
    ...(rules !== undefined ? { rules } : {}),
  })
}

export function createHold(sessionId: string, rev = 0): TaskHold {
  return { sessionId, calls: new Map(), touched: new Map(), outbound: new Map(), sends: new Map(), noteTitles: new Map(), evidence: new Map(), shingled: new Set(), shingleCount: 0, loadState: 'starting', items: 0, rev }
}

export function createTaskLedger(sessionId: string) {
  const hold = createHold(sessionId)
  hold.loadState = 'done'
  return {
    add: (take: CallTake): void => { holdTake(hold, take) },
    view: (provider: string, rules?: Rules): TaskView => taskViewOfHold(hold, provider, [], rules),
  }
}
