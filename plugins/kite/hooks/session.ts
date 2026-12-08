// The danger-combo tracker. Pure: no `$`, no I/O.
//
// Within one context (the main conversation, or one subagent) the agent reads
// private content and external content, in any order, and then sends something
// out. The send that completes the combo is red; a send after only one of the
// two reads is yellow. Later sends in a context whose combo already completed
// are yellow, so one busy session does not fill the red list.
//
// One call fills one step only: a call that is both private and external
// (a private mail that someone else wrote) is one step, never two. An
// outbound call is a send step only; its own read flags are not steps.

import type { Access, Color, Flags } from './model'
import type { ContextTrack, TrackRef, Tracker } from '../types'

const MAIN_CONTEXT = 'main'

export const COMBO_RULES = {
  /** Red: this send completed the session's combo (`completesCombo`). */
  complete: 'combo.complete',
  /** Red: this send completed its context's combo after another context counted the session's. */
  armed: 'combo.armed',
  /** Yellow: a send in a context whose combo already completed. */
  after: 'combo.after',
  /** Yellow: a send after one of the two reads. */
  partial: 'combo.partial',
} as const

const RANK: Record<Color, number> = { green: 0, yellow: 1, red: 2 }

function contextOf(agentId: string | undefined): string {
  return agentId === undefined || agentId === '' ? MAIN_CONTEXT : agentId
}

export function emptyTracker(sessionId: string): Tracker {
  return { sessionId, contexts: {} }
}

function emptyContext(): ContextTrack {
  return { outbound: 0 }
}

/** Two distinct calls that between them cover private and external, if any. */
function pairOf(track: ContextTrack): { privateRef: TrackRef; externalRef: TrackRef } | undefined {
  const both = track.both ?? []
  if (track.privateOnly && track.externalOnly) {
    return { privateRef: track.privateOnly, externalRef: track.externalOnly }
  }
  if (track.privateOnly && both[0]) {
    return { privateRef: track.privateOnly, externalRef: both[0] }
  }
  if (track.externalOnly && both[0]) {
    return { privateRef: both[0], externalRef: track.externalOnly }
  }
  if (both[0] && both[1]) {
    return { privateRef: both[0], externalRef: both[1] }
  }
  return undefined
}

/** How many of the two read steps a context holds: 0, 1 or 2. */
function stepsOf(track: ContextTrack | undefined): 0 | 1 | 2 {
  if (track === undefined) return 0
  if (pairOf(track) !== undefined) return 2
  const any = track.privateOnly ?? track.externalOnly ?? track.both?.[0]
  return any === undefined ? 0 : 1
}

export type TrackInput = {
  id: string
  at: number
  agentId?: string
  flags: Flags
  color: Color
  ruleId: string
}

export type TrackOutcome = {
  tracker: Tracker
  finalColor: Color
  ruleId: string
  completesCombo: boolean
}

/**
 * Feeds one judged call to the tracker, in the order the calls completed.
 * Returns a new tracker (the input is not changed) and the call's final
 * color: never lower than the classifier's own.
 */
export function track(tracker: Tracker, call: TrackInput): TrackOutcome {
  const context = contextOf(call.agentId)
  const before = tracker.contexts[context] ?? emptyContext()
  const next: ContextTrack = { ...before, both: before.both ? [...before.both] : undefined }
  const ref: TrackRef = { id: call.id, at: call.at }
  let finalColor = call.color
  let ruleId = call.ruleId
  let completesCombo = false
  let completed = tracker.completed

  if (call.flags.isOutbound) {
    next.outbound = before.outbound + 1
    const steps = stepsOf(before)
    // This context's combo completed with an earlier send: this one only repeats it.
    const isAfter = steps === 2 && before.completed !== undefined
    const comboColor: Color = isAfter ? 'yellow' : steps === 2 ? 'red' : steps === 1 ? 'yellow' : 'green'
    if (steps === 2 && completed === undefined) {
      completesCombo = true
      next.completed = ref
      completed = { context, id: call.id, at: call.at }
    } else if (steps === 2 && next.completed === undefined) {
      // Another context completed first: this one is armed all the same.
      next.completed = ref
    }
    if (RANK[comboColor] > RANK[call.color]) {
      finalColor = comboColor
      ruleId = completesCombo
        ? COMBO_RULES.complete
        : isAfter
          ? COMBO_RULES.after
          : steps === 2
            ? COMBO_RULES.armed
            : COMBO_RULES.partial
    } else if (completesCombo) {
      ruleId = COMBO_RULES.complete
    }
  } else if (call.flags.isPrivate && call.flags.isExternal) {
    const both = next.both ?? []
    if (both.length < 2) both.push(ref)
    next.both = both
  } else if (call.flags.isPrivate) {
    next.privateOnly ??= ref
  } else if (call.flags.isExternal) {
    next.externalOnly ??= ref
  }
  if (next.both === undefined) delete next.both

  return {
    tracker: {
      ...tracker,
      contexts: { ...tracker.contexts, [context]: next },
      ...(completed ? { completed } : {}),
    },
    finalColor,
    ruleId,
    completesCombo,
  }
}

/**
 * The combo counts once per session. The backfill tracks each transcript
 * file on its own (a file is one context), so a session whose main
 * conversation and a subagent both completed the combo has two such rows:
 * keep `completesCombo` on the earliest and mark the others armed.
 */
export function oncePerSession(rows: readonly Access[]): Access[] {
  const first = new Map<string, Access>()
  for (const row of rows) {
    if (!row.completesCombo) continue
    const held = first.get(row.sessionId)
    if (held === undefined || row.at < held.at || (row.at === held.at && row.id < held.id)) {
      first.set(row.sessionId, row)
    }
  }
  return rows.map(row => {
    if (!row.completesCombo || first.get(row.sessionId) === row) return row
    const { completesCombo: _drop, ...rest } = row
    return { ...rest, ruleId: row.ruleId === COMBO_RULES.complete ? COMBO_RULES.armed : row.ruleId }
  })
}
