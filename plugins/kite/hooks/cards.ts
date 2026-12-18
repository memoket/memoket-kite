import { atom, memberOf, read, update } from 'claude-code'
import type { ClassicHookInputs, EngineInterface } from 'claude-code'
import type { Chip } from '../types'

import { memoryResult, oneLine, sharedMemoryOp } from './items'
import { CLASS_NAME } from './labels'
import { isHeldNote, type MemoryItem } from './model'
import { classWord } from './view'

const chipFamily = atom({ plugin: 'kite', key: 'chip' } as const, null as Chip | null, { shape: 'chip-2' })

type Origin = { writer?: string; recording?: boolean }
type Held = Origin & { held: string; name?: never }
export type Note = Held | (Origin & { name: string; held?: never })
type Question = { reason: string; notes: Held[] }

type AccessSchema = {
  properties?: { answer?: { 'x-kite-access'?: { reason?: unknown; notes?: unknown } } }
}
type Pending = { sessionId: string; agentId?: string; ids: string[]; reason: string }
type Calls = { sessionId: string; calls: Map<string, MemoryItem[] | undefined>; history?: Promise<void> }

const pending = new Map<string, Pending>()
let active: { id: string; labels: Map<string, string[]>; visible: boolean } | undefined
let session: Calls | undefined

function heldNote(item: MemoryItem): Held {
  const words = item.classes?.map(classWord).join(', ')
  return { writer: item.writer, recording: item.recording, held: words || 'Held' }
}

/** Each row reflects only that call, even after another read releases a held note. */
export function cardNotes(items: readonly MemoryItem[]): Note[] {
  return items.map(item => isHeldNote(item)
    ? heldNote(item)
    : { writer: item.writer, recording: item.recording, name: item.title || 'Note' })
}

function redraw($: EngineInterface): void {
  try { $.ui.invalidate('ui.render') } catch {}
}

function callsFor(sessionId: string): Calls {
  if (session?.sessionId !== sessionId) session = { sessionId, calls: new Map() }
  return session
}

export function memoryCalls(sessionId: string): ReadonlyMap<string, MemoryItem[] | undefined> | undefined {
  return session?.sessionId === sessionId ? session.calls : undefined
}

async function restoreCards($: EngineInterface, current: Calls): Promise<void> {
  const saved = new Map<string, MemoryItem[] | undefined>()
  for (const row of await $.session.messages()) {
    for (const use of row.toolUses) {
      if (use.isError || sharedMemoryOp(use.tool) !== 'read' || !use.text) continue
      const notes = memoryResult(use.tool, use.text)
      if (notes === undefined || notes.length) saved.set(use.tool_use_id, notes)
    }
  }
  current.calls = new Map([...saved, ...current.calls])
}

/** Only the count leaves module memory. */
export async function noteCards($: EngineInterface, id: string, items: MemoryItem[] | undefined): Promise<void> {
  callsFor(await $.session.id()).calls.set(id, items)
  if (!items?.length) return
  if (active) redraw($)
  await update($, memberOf(chipFamily, { requestId: id }), () => ({ items: items.length }))
}

export async function readCards($: EngineInterface, id: string): Promise<Note[]> {
  await read($, memberOf(chipFamily, { requestId: id }))
  const current = callsFor(await $.session.id())
  if (!current.calls.has(id)) await (current.history ??= restoreCards($, current).catch(() => {}))
  return cardNotes(current.calls.get(id) ?? [])
}

export async function beginQuestion($: EngineInterface, e: { tool_use_id: string; agentId?: string; [key: string]: unknown }): Promise<void> {
  if (!Array.isArray(e.ids) || typeof e.reason !== 'string') return
  const ids = [...new Set(e.ids.filter((id): id is string => typeof id === 'string'))]
  if (!ids.length) return
  const sessionId = await $.session.id()
  const current = callsFor(sessionId)
  if (!current.history) {
    const known = new Set<string>()
    for (const notes of current.calls.values()) {
      for (const note of notes ?? []) if (note.agentId === e.agentId && note.ref) known.add(note.ref)
    }
    if (ids.some(id => !known.has(id))) current.history = restoreCards($, current).catch(() => {})
  }
  await current.history
  pending.set(e.tool_use_id, { sessionId, agentId: e.agentId, ids, reason: oneLine(e.reason, 300) })
}

export function clearQuestion($: EngineInterface): void {
  if (!active) return
  active = undefined
  redraw($)
}

export function endQuestion($: EngineInterface, id: string): void {
  pending.delete(id)
  if (active?.id === id) clearQuestion($)
}

export function showQuestion($: EngineInterface, e: ClassicHookInputs['Elicitation']): void {
  if (active) {
    clearQuestion($)
    return
  }
  if (e.mcp_server_name !== 'kite_memory' || e.mode === 'url') return
  const schema = e.requested_schema as AccessSchema | undefined
  const access = schema?.properties?.answer?.['x-kite-access']
  if (typeof access?.reason !== 'string' || !access.notes || typeof access.notes !== 'object' || Array.isArray(access.notes)) return
  const labels = new Map<string, string[]>()
  for (const [id, classes] of Object.entries(access.notes)) {
    if (!Array.isArray(classes) || !classes.every(name => typeof name === 'string' && CLASS_NAME.test(name))) return
    labels.set(id, classes)
  }
  if (!labels.size) return
  const reason = oneLine(access.reason, 300)
  const ids = [...labels.keys()]
  let match: string | undefined
  for (const [id, call] of pending) {
    if (call.sessionId !== e.session_id || call.reason !== reason || !ids.every(key => call.ids.includes(key))) continue
    if (match !== undefined) return
    match = id
  }
  if (match === undefined) return
  active = { id: match, labels, visible: false }
  redraw($)
}

export function questionFor(sessionId: string, hasSurvey: boolean): Question | undefined {
  if (!active) return undefined
  const ask = pending.get(active.id)
  if (ask?.sessionId !== sessionId) return undefined
  if (!hasSurvey) {
    if (active.visible) active = undefined
    return undefined
  }
  active.visible = true
  if (session?.sessionId !== sessionId) return undefined
  const held = new Map<string, Held>()
  for (const items of session.calls.values()) {
    for (const item of items ?? []) {
      if (item.agentId !== ask.agentId || !item.ref) continue
      const classes = active.labels.get(item.ref)
      if (!classes) continue
      if (item.requestable && isHeldNote(item)) held.set(item.ref, heldNote({ ...item, classes }))
      else held.delete(item.ref)
    }
  }
  const notes = ask.ids.flatMap(id => held.get(id) ?? [])
  if (notes.length) return { reason: ask.reason, notes }
  return undefined
}
