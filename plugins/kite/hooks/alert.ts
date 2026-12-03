// The alert band above the prompt: the newest thing worth stopping for in
// this session, a high item read into the model or a memory carried to a
// place other than the model's provider. The capture drain raises alerts
// (capture.ts, where it learns what a call took and where a memory went);
// the band draws the newest one (ui/band.ts) until the person's next
// message or their `View`.
//
// Module memory only: an alert's name, place and the keys that keep each
// one from being raised twice live here and in the drawn tree, never in
// $.state, $.store or a file. `$` is handed only to the top-level functions
// that redraw, as validate requires.

import type { EngineInterface } from 'claude-code'

import type { MemoryItem } from './model'
import { GAP } from './live'
import { countError } from './store'
import { memoryKey, reasonWord } from './view'
import type { ChipLook } from './ui/draw'
import { nounOf } from './ui/draw'

type Dollar = EngineInterface

/** What a take raised for the band: a high item joining the task, or a memory carried to a place. */
export type Raised = { type: 'read'; item: MemoryItem } | { type: 'sent'; item: MemoryItem; place: string }

/** One alert as the band draws it. */
export type Alert = {
  type: 'read' | 'sent'
  /** The memory it is about, as the task view keys it (memoryKey): what `View` opens. */
  key: string
  /** The item's id when it was raised, should the task no longer know the key. */
  id: string
  /** Its list line's name. */
  name: string
  /** Its list line's chip. */
  chip: ChipLook
  /** A read: the provider it went into. A send: the place it was carried to. */
  place: string
  /** A read: the red reason word. */
  word?: string
  /** Raised order, across sessions: a newer alert has a larger one. */
  seq: number
}

/** What the band shows: the newest alert (a send over a read), and how many more of its kind this turn raised. */
export type Shown = { alert: Alert; more: number }

/** The newest of each kind, and how many of each were raised since the band last cleared. */
type Band = { sessionId: string; read?: Alert; sent?: Alert; reads: number; sends: number }

let band: Band | undefined
/** The session the raised keys belong to: a new one starts them over. */
let keysSession: string | undefined
const readKeys = new Set<string>()
const sentKeys = new Set<string>()
/** Keys remembered at most per kind; past it the oldest are let go. */
const KEYS_HELD = 4096
let seq = 0

function remember(keys: Set<string>, key: string): boolean {
  if (keys.has(key)) return false
  keys.add(key)
  if (keys.size > KEYS_HELD) keys.delete(keys.values().next().value as string)
  return true
}

/** An item's list name: its title, or a stack's count and noun. */
function nameOf(item: MemoryItem): string {
  if (item.isStack === true) {
    const count = Math.max(1, item.count ?? 1)
    return `${count} ${nounOf(item.kind, item.source)}`
  }
  return item.title !== '' ? item.title : item.kind
}

function chipOf(item: MemoryItem): ChipLook {
  return { kind: item.kind, level: item.level, depth: item.depth === 'unknown' ? 'subject' : item.depth, layers: item.isStack === true ? 2 : 1 }
}

/**
 * What a batch raised, into the band of its session: each item's read once
 * a session, each (item, place) send once. `changed` when the band changed;
 * `error` when raising failed, for the caller (who holds `$`) to count.
 * Never throws.
 */
export function noteAlerts(sessionId: string, raised: readonly Raised[], provider: string): 'changed' | 'unchanged' | 'error' {
  try {
    return raise(sessionId, raised, provider) ? 'changed' : 'unchanged'
  } catch {
    // The band stays as it was: an alert is never worth a lost take.
    return 'error'
  }
}

function raise(sessionId: string, raised: readonly Raised[], provider: string): boolean {
  if (keysSession !== sessionId) {
    keysSession = sessionId
    readKeys.clear()
    sentKeys.clear()
    band = undefined
  }
  let changed = false
  for (const one of raised) {
    const key = memoryKey(one.item)
    if (one.type === 'read' ? !remember(readKeys, key) : !remember(sentKeys, `${key}\n${one.place}`)) continue
    if (band === undefined || band.sessionId !== sessionId) band = { sessionId, reads: 0, sends: 0 }
    const alert: Alert = { type: one.type, key, id: one.item.id, name: nameOf(one.item), chip: chipOf(one.item), place: one.type === 'sent' ? one.place : provider, seq: ++seq }
    if (one.type === 'read') {
      const word = reasonWord(one.item)
      if (word !== undefined) alert.word = word
      band.read = alert
      band.reads++
    } else {
      band.sent = alert
      band.sends++
    }
    changed = true
  }
  return changed
}

/**
 * The band of this session: the newest send, else the newest read;
 * undefined when there is none. `more` counts the others of the shown kind
 * only: a send's `+N` is memories carried out, never the reads before it.
 */
export function shownAlert(sessionId: string): Shown | undefined {
  if (band === undefined || band.sessionId !== sessionId) return undefined
  if (band.sent !== undefined) return { alert: band.sent, more: Math.max(0, band.sends - 1) }
  return band.read === undefined ? undefined : { alert: band.read, more: Math.max(0, band.reads - 1) }
}

/** The band clears: the person's next message, or their `View`. True when there was one. */
export function clearBand(): boolean {
  const had = band?.read !== undefined || band?.sent !== undefined
  band = undefined
  return had
}

// ------------------------------------------------------------ redrawing

/** A timer this far past due was dropped (a refused dispatch never runs its fn): the next ask draws at once. */
const OVERDUE = 1000

let redrawAt = Number.NEGATIVE_INFINITY
let redrawDue: { at: number; timer: { cancel: () => void } } | undefined

/**
 * Draws the band again (`$.ui.invalidate('ui.render')`), never twice within
 * GAP (150 ms), as the live line paces itself: an ask that comes sooner is
 * drawn once at the end of the gap. A refusal is counted. Never throws.
 */
export async function redrawBand($: Dollar): Promise<void> {
  try {
    const now = await $.clock.now()
    if (redrawDue !== undefined) {
      if (now - redrawDue.at < OVERDUE) return
      redrawDue = undefined
    }
    const wait = Math.max(0, redrawAt + GAP - now)
    if (wait === 0) {
      redrawAt = now
      $.ui.invalidate('ui.render')
      return
    }
    const at = now + wait
    redrawDue = {
      at,
      timer: $.clock.after(wait, () => {
        redrawDue = undefined
        redrawAt = at
        try {
          $.ui.invalidate('ui.render')
        } catch {
          // Drawn at the next redraw of the band.
        }
      }),
    }
  } catch {
    redrawDue = undefined
    await countError($, 'band.redraw')
  }
}

/** For tests: a clean slate. */
export const __alertTest = {
  reset: (): void => {
    band = undefined
    keysSession = undefined
    readKeys.clear()
    sentKeys.clear()
    redrawDue?.timer.cancel()
    redrawDue = undefined
    redrawAt = Number.NEGATIVE_INFINITY
  },
}
