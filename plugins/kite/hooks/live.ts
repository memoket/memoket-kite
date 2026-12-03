// The live line: while the agent works, what it reaches for, what came back
// and what it sends out, one thing at a time, on one list line above the
// list (ui/live-draw.ts draws it). A pure machine: events come in (a main
// turn's start and end, a call's reach, its land), time comes from the
// injected clock, and what goes out is the line as drawn and the calls whose
// items the list leaves out a moment longer (held back), so a landing joins
// the list as its mark sinks rather than before it is drawn. No `$` here.
//
//   think  the row is empty; one short segment travels along the shelf
//   reach  the store's mark rises out of the shelf, dashed, at work
//   held   what came back, graded by level and named as the list line it
//          becomes, held long enough to read, then handed off: its mark
//          sinks through the shelf and its items join the list
//   run    further calls on the same store while a landing is fresh fold
//          into it: one slot per item, filled as each call lands
//   send   a message is composed, then launched along its lane to the place
//
// Pacing: never two of the line's redraws within GAP. A change that comes
// sooner is worked out now for the time it will be drawn and shown then, so
// the drawing's phases are right when it appears. The pane's own redraw
// that ends the wordmark's red is known ahead and shared.

import type { Call, ItemLevel, ItemSource, Judgement } from './model'
import { destinationPayloads, placeOf } from './carry'
import { callReach, inputName } from './items'
import type { ItemCtx } from './items'
import type { Rules } from './rules'
import type { ListLine } from './ui/draw'
import { SLOT_KIND, SOURCE_NAMES, nounOf } from './ui/draw'
import type { Kind } from './ui/pictograms'
import { EXIT, FLIGHT, RW, composing, idleRow, landed, launching, nothing, reaching, rowSvg, shelfSvg, stageOf, ticksSvg, ticksWidth } from './ui/live-draw'
import type { Enter, Exit, LiveView, Mark, Own, Row, Stage, Ticks, Words } from './ui/live-draw'

/** A landing stays this long, by its level (a name needs about 600 ms). */
export const HOLD: Record<ItemLevel, number> = { ordinary: 620, private: 720, high: 900 }
/** A call on the same store this soon after a landing folds into it. */
export const FRESH = 600
/** A folded burst ends this long after its last result. */
export const QUIET = 350
/** The name leaves this long after its mark starts to sink. */
export const AFTER = 260
/** Least time between two of the line's redraws. */
export const GAP = 150
/** How long the place a message reached stays named. */
export const ARRIVED = 1300
/** How long the wordmark stays red as a high-risk item arrives (the pane's own redraw ends it). */
export const FLASH_MS = 1200
/** No item is held back longer than this. */
export const HOLD_CAP = 2000
/** A reach whose land never comes (denied, failed, lost) is cleared after this. */
export const REACH_TIMEOUT = 15_000
/** Calls that landed before their reach was known, remembered so a late reach is not shown. */
const EARLY_MAX = 64
/** A timer this far past due was dropped (a refused dispatch never runs its fn): the line falls back to rest. */
export const OVERDUE = 1000

/** What a call names as it starts, from its input alone. */
export type Reach = {
  /** The store it reaches; absent for a send. */
  source?: ItemSource
  /** A file's base name, a listed folder, a channel. */
  name?: string
  /** A search query, its operator words dropped. */
  query?: string
  /** It sends out: the place it goes. */
  send?: { place: string }
}

/** What a starting call names, judged from its input alone: the store it reaches, or the place it sends to. */
export async function reachOfCall(call: Call, judgement: Judgement, ctx: ItemCtx, rules?: Rules): Promise<Reach | undefined> {
  if (judgement.flags.isOutbound) {
    const first = (await destinationPayloads(call, judgement, ctx, rules))[0]
    if (first === undefined) return undefined
    const name = inputName(call.input)
    return { send: { place: placeOf(first) }, ...(name !== undefined ? { name } : {}) }
  }
  return callReach(call, judgement, ctx, rules)
}

/** A list line a call adds or changes, as the line names its landing. */
export type LandLine = Pick<ListLine, 'id' | 'kind' | 'level' | 'depth' | 'count' | 'isStack' | 'name'> & { tag?: { word: string } }

/** What came back: the list lines it adds or changes; for a send, where it went and whether it carried a memory. */
export type Land = { lines: readonly LandLine[]; sent?: { place: string; isCarried: boolean } }

export type Timer = { cancel: () => void }

/** The machine's world: a clock in ms, a timer (a refused one may throw, or simply never fire), a redraw request. */
export type LiveEnv = {
  now: () => number
  after: (ms: number, fn: () => void) => Timer
  redraw: () => void
}

export type Line = {
  turnStart: () => void
  /** Drawn at rest from now on, as after a main turn that started before a reload. */
  resume: () => void
  /** `isAborted`: the person interrupted the turn, so no call still out will come back. */
  turnEnd: (isAborted?: boolean) => void
  reach: (id: string, reach: Reach) => void
  land: (id: string, land: Land) => void
  /** A call came back that the line has not seen reach: a reach of it that comes later is not shown. */
  done: (id: string) => void
  /** The content's width for the next drawing (the send's stage, the shelf's pace). */
  setWidth: (cw: number) => void
  /** Whether a land of this call would be drawn (so its lines are worth working out). */
  wants: (id: string) => boolean
  /** Calls whose items the list leaves out now. */
  heldBack: () => ReadonlySet<string>
  /** Calls whose sends (the places they reached) the list leaves out now; a call whose items are held back is among them. */
  sendsBack: () => ReadonlySet<string>
  /** The line as drawn now; undefined before a main turn started. */
  view: () => LiveView | undefined
}

/** The list lines `after` has that `before` did not, or has changed (level, depth, count, name): what a landing becomes. */
export function touchedLines(before: readonly ListLine[], after: readonly ListLine[]): LandLine[] {
  const was = new Map(before.map(line => [line.id, line]))
  return after.filter(line => {
    const old = was.get(line.id)
    return old === undefined || old.level !== line.level || old.depth !== line.depth || old.count !== line.count || old.name !== line.name
  }).map(line => ({ id: line.id, kind: line.kind, level: line.level, depth: line.depth, count: line.count, isStack: line.isStack, name: line.name, ...(line.tag ? { tag: { word: line.tag.word } } : {}) }))
}

const LEVEL_RANK: Record<ItemLevel, number> = { ordinary: 0, private: 1, high: 2 }

function commonest<T>(list: readonly T[]): T | undefined {
  const tally = new Map<T, number>()
  let best: T | undefined
  let most = 0
  for (const v of list) {
    const c = (tally.get(v) ?? 0) + 1
    tally.set(v, c)
    if (c > most) [most, best] = [c, v]
  }
  return best
}

/** A note about the person is drawn as a page: the 12 px notebook's rings read as a bracket. */
const drawn = (kind: Kind): Kind => (kind === 'note' ? 'doc' : kind)

const countWords = (count: number, noun: string): string => `${count} ${count === 1 ? noun.replace(/s$/, '') : noun}`

/** The mark a reach rises with: its store's, a file's page when it names one. */
function reachKind(reach: Reach): Kind {
  if (reach.send) return 'chat'
  const source = reach.source ?? 'other'
  return source === 'files' && /\.\w+$/.test(reach.name ?? '') ? 'doc' : drawn(SLOT_KIND[source])
}

type Result = { m: Mark; total: number; lines: readonly LandLine[]; words: Words }

/** What a landing is drawn as, and the words beside it; null when nothing came back. */
function resultOf(lines: readonly LandLine[], reach: Reach): Result | null {
  if (lines.length === 0) return null
  const total = lines.reduce((a, l) => a + l.count, 0)
  const first = lines[0]!
  if (lines.length === 1 && !first.isStack) {
    return { m: { kind: drawn(first.kind), level: first.level, depth: first.depth, isStack: false }, total, lines, words: { name: first.name, isDim: first.level === 'ordinary', ...(first.tag ? { tag: first.tag.word } : {}) } }
  }
  const source = reach.source ?? 'other'
  const kind = SLOT_KIND[source] === 'folder' ? 'folder' : drawn(commonest(lines.map(l => l.kind)) ?? 'doc')
  const level = lines.reduce<ItemLevel>((a, l) => (LEVEL_RANK[l.level] > LEVEL_RANK[a] ? l.level : a), 'ordinary')
  const tag = lines.find(l => l.level === 'high')?.tag?.word
  return { m: { kind, level, depth: commonest(lines.map(l => l.depth)) ?? 'subject', isStack: true }, total, lines, words: { name: countWords(total, nounOf(kind, source)), isDim: level === 'ordinary', ...(tag ? { tag } : {}) } }
}

type Mode = 'think' | 'reach' | 'held' | 'run' | 'send'
/** A wait on the clock: when it is due, and what it runs then (once, at the real time, never before `due`). */
type Later = { isLive: boolean; due: number; run: () => void; timer?: Timer }
type Shown = { id: string; reach: Reach; kind: Kind; isLanded: boolean; timeout?: Later; land?: Land }
/** A call held back: its items and its sends each join at the redraw numbered here (absent: not released yet). */
type Held = { at: number; isHigh: boolean; items?: number; sends?: number; isCapped: boolean; cap?: Later }

/** A new line, at rest until a main turn starts. */
export function createLine(env: LiveEnv, cw = 320): Line {
  let stage: Stage = stageOf(cw)
  let width = cw
  let isStarted = false
  let isActive = false
  /** Nothing is drawn yet but the first turn's thinking: a first known width can still remake it. */
  let isFirstThink = false

  // ---------------------------------------------------------- what is drawn

  let row: Row = idleRow(0)
  let rowSrc = rowSvg(row, stage)
  let shelf = { travels: false, at: 0, hasGhost: false }
  let shelfSrc = ''
  let words: Words | null = null
  let isLeaving = false
  let visible: LiveView | undefined

  function setRow(t: number, next: { own: Own; w: number; alt: string; enter?: Enter; exit?: Exit }): void {
    // A ghost only within one stage: the send's wide drawing cannot leave inside the narrow one.
    const prev = next.exit && row.w === next.w ? row : undefined
    // Whatever is still leaving the stage goes first: the last result sinking, or the one this reach takes over from.
    const leaving = prev && prev.prev && prev.exit && t - prev.at < EXIT[prev.exit] ? EXIT[prev.exit] - (t - prev.at) : 0
    // Drawings three back have left long ago (each redraw is at least 100 ms after the last): let them go.
    if (prev?.prev) prev.prev.prev = undefined
    row = { delay: leaving, ...next, prev, gap: t - row.at, at: t }
    rowSrc = rowSvg(row, stage)
  }

  function setShelf(t: number, travels: boolean): void {
    if (shelf.travels === travels && shelfSrc !== '') return
    const isGhost = shelf.travels && !travels
    shelfSrc = shelfSvg(stage, travels, isGhost ? t - shelf.at : undefined)
    shelf = { travels, at: t, hasGhost: isGhost }
  }

  function snapshot(): LiveView {
    return { rowSrc, rowAlt: row.alt, rowW: row.w, shelfSrc, words, isLeaving }
  }

  // ---------------------------------------------------------- time

  /** Every wait on the clock not yet run or cancelled: one far past due was dropped. */
  const laters = new Set<Later>()

  /** Runs `fn` at `t` (or as soon after as the clock comes), with the time it really runs. */
  function later(t: number, fn: (t: number) => void): Later {
    const ev: Later = { isLive: true, due: t, run: () => undefined }
    ev.run = () => {
      if (!ev.isLive) return
      ev.isLive = false
      laters.delete(ev)
      fn(Math.max(t, env.now()))
    }
    laters.add(ev)
    try {
      ev.timer = env.after(Math.max(0, t - env.now()), ev.run)
    } catch {
      ev.isLive = false
      laters.delete(ev)
      safe()
    }
    return ev
  }

  function cancel(ev: Later | null | undefined): void {
    if (!ev) return
    ev.isLive = false
    laters.delete(ev)
    ev.timer?.cancel()
  }

  /**
   * A refused `clock.after` need not throw: its fn simply never runs. A wait
   * far past its time is taken for one, at the next event or drawing, and the
   * line falls back to rest, so it is never stuck on a landing.
   */
  function checkOverdue(): void {
    if (laters.size === 0) return
    const now = env.now()
    for (const ev of laters) {
      if (now - ev.due > OVERDUE) {
        safe()
        return
      }
    }
  }

  // ---------------------------------------------------------- held back

  const held = new Map<string, Held>()
  let seq = 0
  let shownSeq = 0
  let isHighJoining = false

  function hold(id: string, isHigh: boolean): void {
    if (held.has(id)) return
    const entry: Held = { at: env.now(), isHigh, isCapped: false }
    held.set(id, entry)
    entry.cap = later(entry.at + HOLD_CAP, () => {
      entry.isCapped = true
      env.redraw()
    })
  }

  /** A call no longer shown: whatever it brought goes straight to the list. */
  function unhold(id: string): void {
    cancel(held.get(id)?.cap)
    held.delete(id)
  }

  /** Its items join the list at the next redraw; its sends stay out (a message still in flight). */
  function releaseItems(id: string): void {
    const entry = held.get(id)
    if (entry === undefined || entry.items !== undefined) return
    entry.items = seq + 1
    if (entry.isHigh) isHighJoining = true
  }

  /** Its items and its sends join the list at the next redraw. */
  function release(id: string): void {
    releaseItems(id)
    const entry = held.get(id)
    if (entry !== undefined && entry.sends === undefined) entry.sends = seq + 1
  }

  function outOf(part: 'items' | 'sends'): ReadonlySet<string> {
    checkOverdue()
    const out = new Set<string>()
    const now = env.now()
    for (const [id, entry] of held) {
      if (entry.isCapped || now - entry.at >= HOLD_CAP) continue
      const at = entry[part]
      if (at !== undefined && at <= shownSeq) continue
      out.add(id)
    }
    return out
  }

  let last = -GAP
  let lastOwn = -GAP
  /** The pane's own redraws ahead: the end of the wordmark's red. */
  const fixed: number[] = []

  /** When a change wanted at `t` is drawn: not within GAP of the last redraw; the pane's own redraw is shared when it comes first. */
  function slot(t: number): number {
    for (;;) {
      const t1 = Math.max(t, last + GAP)
      if (fixed.length === 0 || fixed[0]! >= t1 + 100) return t1
      const f = fixed.shift()!
      if (f <= last) continue
      if (f >= t1 || (f >= t && f - last >= 100 && f - lastOwn >= GAP)) return f
      last = f
    }
  }

  function show(view: LiveView, at: number): void {
    if (at <= shownSeq) return
    visible = view
    shownSeq = at
    // Joined and drawn: nothing left to hold.
    for (const [id, entry] of held) {
      if (entry.items !== undefined && entry.items <= shownSeq && entry.sends !== undefined && entry.sends <= shownSeq) {
        cancel(entry.cap)
        held.delete(id)
      }
    }
    env.redraw()
  }

  /** The line as it is now, shown at `t` (now or a moment ahead). */
  function emit(t: number): void {
    // A ghost that has left is dropped from the source, so a drawing remade by the host cannot replay it.
    if (!shelf.travels && shelf.hasGhost && t - shelf.at > 300) {
      shelf.hasGhost = false
      shelfSrc = shelfSvg(stage, false)
    }
    isFirstThink = false
    seq++
    const at = seq
    const view = snapshot()
    if (isHighJoining) {
      isHighJoining = false
      fixed.push(t + FLASH_MS)
      fixed.sort((a, b) => a - b)
    }
    const now = env.now()
    if (t <= now) {
      last = lastOwn = now
      show(view, at)
      return
    }
    last = lastOwn = t
    later(t, real => {
      // Drawn when the clock really came (a timer can be late): the next change is paced from then.
      last = Math.max(last, real)
      lastOwn = Math.max(lastOwn, real)
      show(view, at)
    })
  }

  // ---------------------------------------------------------- the states

  let mode: Mode = 'think'
  /** The calls the line shows: the one reaching or held, a burst's, a send. */
  const calls = new Map<string, Shown>()
  let source: ItemSource | undefined
  let heldOne: { id: string; m: Mark; at: number; total: number; lines: readonly LandLine[]; reach: Reach; timer: Later | null } | null = null
  /** A burst: its mark, its slots, and every list line its calls brought (what the words name). */
  let run: { m: Mark; tk: Ticks | null; lines: LandLine[]; reach: Reach; timer: Later | null } | null = null
  let pending: { call: Shown; ev: Later } | null = null
  let clearing: Later | null = null
  let sendTimers: Later[] = []
  const early: string[] = []

  const say = (w: Words | null): void => {
    cancel(clearing)
    clearing = null
    words = w
    isLeaving = false
  }

  function dropCalls(): void {
    for (const call of calls.values()) cancel(call.timeout)
    calls.clear()
  }

  function noteEarly(id: string): void {
    if (!early.includes(id)) early.push(id)
    if (early.length > EARLY_MAX) early.shift()
  }

  /** The line's thing joins the list: its mark sinks through the shelf (a send's fades), its name stays, dim, until the mark is gone. */
  function handOff(t: number): Exit {
    cancel(heldOne?.timer)
    cancel(run?.timer)
    for (const ev of sendTimers) cancel(ev)
    sendTimers = []
    if (heldOne) release(heldOne.id)
    for (const call of calls.values()) if (call.isLanded) release(call.id)
    const exit: Exit = row.w === RW ? 'sink' : 'fade'
    setRow(t, { own: nothing, w: row.w, exit, alt: 'Idle' })
    if (words && words.ticks && run?.tk) words = { ...words, ticks: { ...words.ticks, src: ticksSvg(run.tk, { wrap: 'fo' }) } }
    isLeaving = true
    mode = 'think'
    heldOne = null
    run = null
    dropCalls()
    emit(t)
    cancel(clearing)
    clearing = later(t + AFTER, t1 => {
      const t2 = slot(t1)
      say(null)
      // The mark has sunk and the name left: only now does the segment travel again, so a reach right behind never cuts a stub of it.
      if (mode === 'think' && !pending && isActive) setShelf(t2, true)
      emit(t2)
    })
    return exit
  }

  function rise(call: Shown, t: number): void {
    dropCalls()
    calls.set(call.id, call)
    setShelf(t, false)
    const r = call.reach
    if (r.send) {
      mode = 'send'
      source = undefined
      say({ place: r.send.place, ...(r.name ? { more: r.name } : {}) })
      // Back already while it waited to rise: launched at once, so a send is always drawn.
      if (call.land) {
        launch(call, call.land, t)
        return
      }
      setRow(t, { own: composing(stage), w: stage.sw, enter: 'rise', exit: 'fade', alt: 'Sending' })
    } else {
      setRow(t, { own: reaching(call.kind), w: RW, enter: 'rise', exit: 'sink', alt: 'Reaching' })
      const more = r.query?.split(/\s+/).filter(w => w !== '' && !w.includes(':')).join(' ')
      say(r.name ? { name: r.name, isDim: true } : { name: SOURCE_NAMES[r.source ?? 'other'], isDim: true, ...(more ? { more } : {}) })
      mode = 'reach'
      source = r.source
    }
    emit(t)
  }

  /** The next call on the store a landing still shows: one line, a slot per item. */
  function fold(t: number, isWorking: boolean): void {
    const h = heldOne!
    cancel(h.timer)
    release(h.id)
    const m = { ...h.m, isStack: true }
    const tk = h.total > 1 && h.total <= 8 ? { slots: h.total, filled: [] } : null
    run = { m, tk, lines: [...h.lines], reach: h.reach, timer: null }
    // The stack that is standing there stays as it is, its drawing untouched.
    if (!h.m.isStack) setRow(t, { own: landed(m), w: RW, enter: 'fade', exit: 'fade', alt: 'Taking' })
    if (tk && isWorking) words = { ...(words ?? {}), ticks: { src: ticksSvg(tk, { working: true, wrap: 'fi' }), w: ticksWidth(tk) } }
    mode = 'run'
    heldOne = null
  }

  function isRunning(): boolean {
    for (const call of calls.values()) if (!call.isLanded) return true
    return false
  }

  /** The burst ends a moment after its last result, once none of its calls is still out. */
  function quiet(t: number): void {
    if (!run) return
    cancel(run.timer)
    run.timer = isRunning() ? null : later(t + QUIET, t1 => handOff(slot(t1)))
  }

  function reach(id: string, r: Reach): void {
    checkOverdue()
    if (!isStarted || early.includes(id) || calls.has(id)) return
    // A call that touches no memory is not shown.
    if (!r.send && r.source === undefined) return
    const call: Shown = { id, reach: r, kind: reachKind(r), isLanded: false }
    const t0 = env.now()
    call.timeout = later(t0 + REACH_TIMEOUT, () => expire(id))
    if (!r.send && mode === 'run' && source === r.source && run) {
      // Another call of the burst: the next slot is at work.
      calls.set(id, call)
      cancel(run.timer)
      run.timer = null
      if (!run.tk || !words?.ticks) return
      const t = slot(t0)
      words = { ...words, ticks: { ...words.ticks, src: ticksSvg(run.tk, { working: true }) } }
      emit(t)
      return
    }
    // Reaching the same store already: the mark there says it.
    if (!r.send && mode === 'reach' && source === r.source) {
      calls.set(id, call)
      return
    }
    if (pending) {
      // At most one reach waits: the newer one takes its place, the older is simply not shown.
      cancel(pending.call.timeout)
      unhold(pending.call.id)
      pending.call = call
      return
    }
    const t = slot(t0)
    if (!r.send && mode === 'held' && heldOne && source === r.source && t - heldOne.at < FRESH) {
      calls.set(id, call)
      fold(t, true)
      emit(t)
      return
    }
    if (mode !== 'think') {
      // The line is still taken: its thing is handed off first, and the reach follows it out.
      const exit = handOff(t)
      wait(call, t + EXIT[exit])
      return
    }
    // The last thing is still sinking: the reach rises, its name with it, once it has gone (never a name beside another's mark).
    const gone = row.prev !== undefined && row.exit !== undefined ? row.at + EXIT[row.exit] : 0
    if (gone > t) {
      wait(call, gone)
      return
    }
    rise(call, t)
  }

  /** The one reach that waits: it rises at `t`, unless a newer one takes its place first. */
  function wait(call: Shown, t: number): void {
    const ev = later(t, t1 => {
      const p = pending
      pending = null
      if (p) rise(p.call, slot(t1))
    })
    pending = { call, ev }
  }

  function land(id: string, l: Land): void {
    checkOverdue()
    if (!isStarted) return
    const p = pending?.call.id === id ? pending : null
    const call = calls.get(id) ?? p?.call
    if (call === undefined) {
      // Not shown, or back before its reach was known: its items go straight to the list.
      noteEarly(id)
      return
    }
    if (call.isLanded) return
    cancel(call.timeout)
    call.isLanded = true
    const r = call.reach
    const isHigh = l.lines.some(line => line.level === 'high')
    if (r.send) {
      if (p) {
        // Its message has not risen yet: it is launched as it rises, its place out of the list until it arrives.
        call.land = l
        hold(id, isHigh)
        if (isHigh) releaseItems(id)
        return
      }
      launch(call, l)
      return
    }
    const result = resultOf(l.lines, r)
    if (p) {
      // Its reach has not been drawn yet (the line was being handed off): the result takes the line directly.
      cancel(p.ev)
      pending = null
      if (result === null) return
      calls.set(id, call)
      source = r.source
    }
    if (result === null) {
      calls.delete(id)
      if (mode === 'run') {
        quiet(env.now())
        return
      }
      // Nothing came back: the reach clears, unless another call on the store is still out.
      if (!isRunning() && mode === 'reach') handOff(slot(env.now()))
      return
    }
    hold(id, isHigh)
    const t = slot(env.now())
    if (mode === 'held' && heldOne && heldOne.id !== id) fold(t, false)
    if (mode === 'run' && run) {
      // One call of the burst is back: its item's slot fills in its colour, and the list line below deepens in the same redraw.
      release(id)
      const level = result.lines.reduce<ItemLevel>((a, line) => (LEVEL_RANK[line.level] > LEVEL_RANK[a] ? line.level : a), run.m.level)
      if (level !== run.m.level) {
        run.m = { ...run.m, level }
        setRow(t, { own: landed(run.m), w: RW, enter: 'fade', exit: 'fade', alt: 'Taking' })
      }
      // Lines of its own (parallel reads of one store, not a list's gets): the burst is named as what its calls brought together.
      const known = new Set(run.lines.map(line => line.id))
      const isOwn = result.lines.some(line => !known.has(line.id))
      for (const line of result.lines) {
        const i = run.lines.findIndex(one => one.id === line.id)
        if (i >= 0) run.lines[i] = line
        else run.lines.push(line)
      }
      const together = isOwn ? resultOf(run.lines, run.reach)?.words : undefined
      const base = together ? { ...together, ...(words?.ticks ? { ticks: words.ticks } : {}) } : (words ?? {})
      const tag = result.lines.find(line => line.level === 'high')?.tag?.word ?? base.tag
      if (run.tk) {
        const room = run.tk.slots - run.tk.filled.length
        const fresh = result.lines.slice(0, room).map(line => line.level)
        const isNew = base.ticks === undefined
        run.tk.filled.push(...fresh)
        words = { ...base, ...(tag ? { tag } : {}), ticks: { src: ticksSvg(run.tk, { fresh: fresh.length, wasWorking: !isNew, ...(isNew ? { wrap: 'fi' as const } : {}) }), w: ticksWidth(run.tk) } }
      } else words = { ...base, ...(tag ? { tag } : {}) }
      emit(t)
      quiet(t)
      return
    }
    const level = result.m.level
    // The row is no longer empty: the segment stops (a result that took the line straight from a hand-off).
    setShelf(t, false)
    // Graded: an ordinary result fades in, a private one is drawn across, a high one fills red from its foot,
    // in the same redraw as the list's red line and the wordmark's flash.
    setRow(t, { own: landed(result.m), w: RW, enter: level === 'high' ? 'fill' : level === 'private' ? 'wipe' : 'fade', exit: 'fade', alt: level === 'high' ? 'High risk' : level === 'private' ? 'Private' : 'Taken' })
    say(result.words)
    mode = 'held'
    const h = { id, m: result.m, at: t, total: result.total, lines: result.lines, reach: r, timer: null as Later | null }
    heldOne = h
    if (level === 'high') release(id)
    emit(t)
    h.timer = later(t + HOLD[level], t1 => handOff(slot(t1)))
  }

  /**
   * The message leaves along its lane; on arrival the place is named (red
   * when it carried a memory) and the pane's lines say where it went. High
   * items its own take brought (a shell send that read a personal file) are
   * never held: they join in this redraw; its other items join on arrival.
   */
  function launch(call: Shown, l: Land, at?: number): void {
    const place = l.sent?.place ?? call.reach.send?.place ?? ''
    const isCarried = l.sent?.isCarried === true
    const more = call.reach.name
    const isHigh = l.lines.some(line => line.level === 'high')
    hold(call.id, isHigh)
    if (isHigh) releaseItems(call.id)
    const t = at ?? slot(env.now())
    setRow(t, { own: launching(stage, isCarried), w: stage.sw, exit: 'fade', alt: 'Sent' })
    emit(t)
    sendTimers.push(later(t + FLIGHT, t1 => {
      const t2 = slot(t1)
      release(call.id)
      say({ place, ...(more ? { more } : {}), isSent: isCarried })
      emit(t2)
      sendTimers.push(later(t2 + ARRIVED, t3 => {
        const t4 = slot(t3)
        // The drawing fades; the words leave after it.
        setRow(t4, { own: nothing, w: stage.sw, exit: 'fade', alt: 'Idle' })
        say({ place, ...(more ? { more } : {}) })
        mode = 'think'
        sendTimers = []
        dropCalls()
        emit(t4)
        clearing = later(t4 + EXIT.fade + 20, t5 => {
          const t6 = slot(t5)
          say(null)
          // As after a hand-off: the segment travels once the row is empty and stays so.
          if (mode === 'think' && !pending && isActive) setShelf(t6, true)
          emit(t6)
        })
      }))
    }))
  }

  /** A reach whose land never came: cleared, so the line is never stuck on it. */
  function expire(id: string): void {
    if (pending?.call.id === id) {
      cancel(pending.call.timeout)
      cancel(pending.ev)
      unhold(id)
      pending = null
      return
    }
    const call = calls.get(id)
    if (call === undefined || call.isLanded) return
    cancel(call.timeout)
    calls.delete(id)
    if (isRunning()) return
    if (mode === 'run') quiet(env.now())
    else if (mode === 'reach' || mode === 'send') handOff(slot(env.now()))
  }

  /** A refused or dropped timer: the line falls back to rest, nothing held back, so it is never stuck. */
  function safe(): void {
    for (const ev of [...laters]) cancel(ev)
    sendTimers = []
    mode = 'think'
    heldOne = null
    run = null
    pending = null
    clearing = null
    calls.clear()
    source = undefined
    const now = env.now()
    row = idleRow(now)
    rowSrc = rowSvg(row, stage)
    shelf = { travels: false, at: now, hasGhost: false }
    shelfSrc = shelfSvg(stage, false)
    words = null
    isLeaving = false
    isFirstThink = false
    seq++
    visible = snapshot()
    shownSeq = seq
    held.clear()
    try {
      env.redraw()
    } catch {
      // Drawn at rest at the pane's next redraw.
    }
  }

  return {
    turnStart: () => {
      checkOverdue()
      isActive = true
      if (!isStarted) {
        isStarted = true
        const t = slot(env.now())
        row = idleRow(t)
        rowSrc = rowSvg(row, stage)
        setShelf(t, true)
        emit(t)
        isFirstThink = true
        return
      }
      if (mode !== 'think' || shelf.travels || pending) return
      const t = slot(env.now())
      setShelf(t, true)
      emit(t)
    },
    resume: () => {
      if (isStarted) return
      isStarted = true
      const t = slot(env.now())
      row = idleRow(t)
      rowSrc = rowSvg(row, stage)
      setShelf(t, false)
      emit(t)
    },
    turnEnd: (isAborted?: boolean) => {
      checkOverdue()
      isActive = false
      if (!isStarted) return
      if (isAborted) {
        // Interrupted: no call still out will come back, so none is drawn as still reaching.
        if (pending && !pending.call.isLanded) expire(pending.call.id)
        for (const call of [...calls.values()]) if (!call.isLanded) expire(call.id)
      }
      if (!shelf.travels) return
      // The answer is written: the shelf comes to rest.
      const t = slot(env.now())
      setShelf(t, false)
      emit(t)
    },
    reach,
    land,
    done: (id: string) => {
      if (!calls.has(id) && pending?.call.id !== id) noteEarly(id)
    },
    setWidth: (next: number) => {
      if (!(Number.isFinite(next) && next > 0) || next === width) return
      width = next
      stage = stageOf(next)
      if (isFirstThink && visible !== undefined && shelf.travels) {
        // Only the first thinking is drawn, and not yet for this width: made again for it, as it is first drawn.
        shelf = { travels: true, at: env.now(), hasGhost: false }
        shelfSrc = shelfSvg(stage, true)
        visible = { ...visible, shelfSrc }
      }
    },
    wants: (id: string) => calls.has(id) || pending?.call.id === id,
    heldBack: () => outOf('items'),
    sendsBack: () => outOf('sends'),
    view: () => {
      checkOverdue()
      return isStarted ? visible : undefined
    },
  }
}
