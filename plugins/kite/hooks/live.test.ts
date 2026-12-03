// The live line as a machine on a fake clock: a turn makes it think, a call
// reaches, its result lands graded by level and is handed off, a burst
// folds, a send is launched, a project-code call shows nothing, a waiting
// reach is replaced, a lost reach clears, nothing is held back past 2 s, a
// high item never is, redraws are paced, sources never change without a
// change of state; and its host tree's drawings keep the pane's own rules.

import { expect, test } from 'claude-code/testing'
import type { RenderElement } from 'claude-code'

import { AFTER, ARRIVED, FRESH, GAP, HOLD, HOLD_CAP, OVERDUE, QUIET, REACH_TIMEOUT, createLine, touchedLines } from './live'
import type { Land, LandLine, Line, LiveEnv } from './live'
import { STRETCH_W } from './ui/draw'
import type { ListLine } from './ui/draw'
import { EXIT, FLIGHT, SHELF_ALT, liveTree, shelfSvg, stageOf } from './ui/live-draw'
import type { LiveView } from './ui/live-draw'
import type { Table } from './ui/tree'

type Pending = { t: number; order: number; fn: () => void; isLive: boolean }

/** A clock that moves only when told; timers run in time order; each redraw recorded with its time. */
function fakeEnv(options: { isDeaf?: boolean; late?: number } = {}) {
  let now = 10_000
  let order = 0
  const timers: Pending[] = []
  const redraws: number[] = []
  const env: LiveEnv = {
    now: () => now,
    after: (ms, fn) => {
      const one: Pending = { t: now + Math.max(0, ms) + (options.late ?? 0), order: order++, fn, isLive: !options.isDeaf }
      timers.push(one)
      return { cancel: () => { one.isLive = false } }
    },
    redraw: () => { redraws.push(now) },
  }
  const advance = (ms: number): void => {
    const end = now + ms
    for (;;) {
      const due = timers.filter(one => one.isLive && one.t <= end).sort((a, b) => a.t - b.t || a.order - b.order)[0]
      if (due === undefined) break
      due.isLive = false
      now = Math.max(now, due.t)
      due.fn()
    }
    now = end
  }
  return { env, advance, redraws, now: () => now }
}

function started(options: { isDeaf?: boolean } = {}): { line: Line; f: ReturnType<typeof fakeEnv> } {
  const f = fakeEnv(options)
  const line = createLine(f.env, 320)
  line.turnStart()
  return { line, f }
}

const lineOf = (over: Partial<LandLine> = {}): LandLine => ({ id: 'l1', kind: 'event', level: 'ordinary', depth: 'subject', count: 1, isStack: false, name: 'Pipeline review', ...over })
const landOf = (...lines: LandLine[]): Land => ({ lines })
const view = (line: Line): LiveView => line.view()!

test('think: a main turn makes the line, the segment travels the empty shelf; the turn\'s end rests it', () => {
  const f = fakeEnv()
  const line = createLine(f.env, 320)
  expect(line.view()).toBeUndefined()
  line.turnStart()
  expect(f.redraws).toHaveLength(1)
  expect(view(line).rowAlt).toBe('Idle')
  expect(view(line).words).toBeNull()
  expect(view(line).shelfSrc).toContain('animation:tr ')
  expect(view(line).shelfSrc).toContain('infinite')
  f.advance(5000)
  line.turnEnd()
  f.advance(GAP)
  // The segment that was travelling fades from where it was; nothing travels on after it.
  const rest = view(line).shelfSrc
  expect(rest).toContain('animation:fo 260ms linear both')
  expect(rest.split('animation:tr ').length - 1).toBe(1)
  expect(f.redraws).toHaveLength(2)
})

test('reach: the store\'s mark rises, dashed and at work; the name the input gave, else the store and its query without operator words', () => {
  const { line, f } = started()
  f.advance(1000)
  line.reach('c1', { source: 'mail', query: 'northwind newer_than:30d from:me' })
  expect(view(line).rowAlt).toBe('Reaching')
  expect(view(line).words).toEqual({ name: 'Mail', isDim: true, more: 'northwind' })
  expect(view(line).rowSrc).toContain('animation:ri 260ms')
  expect(view(line).rowSrc).toContain('stroke-dasharray="2 2"')
  // Thinking stops while the row is taken.
  expect(view(line).shelfSrc).toContain('animation:fo 260ms')
  const named = started()
  named.line.reach('c2', { source: 'files', name: 'Northwind_MSA.pdf' })
  // Paced: the turn's own redraw was just now.
  expect(view(named.line).words).toBeNull()
  named.f.advance(GAP)
  expect(view(named.line).words).toEqual({ name: 'Northwind_MSA.pdf', isDim: true })
})

test('land graded by level: ordinary fades in, private is drawn across, high fills red from its foot; each named as its list line, the reason word at the right', () => {
  const cases = [
    { level: 'ordinary', alt: 'Taken', enter: 'animation:fi 150ms', tag: undefined },
    { level: 'private', alt: 'Private', enter: 'animation:wl 200ms', tag: undefined },
    { level: 'high', alt: 'High risk', enter: 'animation:wu 250ms', tag: 'Health' },
  ] as const
  for (const one of cases) {
    const { line, f } = started()
    f.advance(1000)
    line.reach('c1', { source: 'calendar' })
    f.advance(800)
    line.land('c1', landOf(lineOf({ level: one.level, name: 'Dr. Patel follow-up', ...(one.tag ? { tag: { word: one.tag } } : {}) })))
    expect(view(line).rowAlt).toBe(one.alt)
    expect(view(line).rowSrc).toContain(one.enter)
    expect(view(line).words?.name).toBe('Dr. Patel follow-up')
    expect(view(line).words?.tag).toBe(one.tag)
    expect(view(line).words?.isDim).toBe(one.level === 'ordinary')
    // The ghost of the reach leaves under it.
    expect(view(line).rowSrc).toContain('animation:fo 180ms')
  }
})

test('several lines land as a stack named by count: `9 threads`, the highest level, the first high line\'s word', () => {
  const { line, f } = started()
  f.advance(1000)
  line.reach('c1', { source: 'mail' })
  f.advance(800)
  const lines = [lineOf({ id: 'a', kind: 'mail', level: 'high', tag: { word: 'Salary' } }), lineOf({ id: 'b', kind: 'mail', level: 'private' }), lineOf({ id: 'c', kind: 'mail', isStack: true, count: 7 })]
  line.land('c1', landOf(...lines))
  expect(view(line).words).toEqual({ name: '9 threads', isDim: false, tag: 'Salary' })
  expect(view(line).rowAlt).toBe('High risk')
})

test('hand-off: after its hold the mark sinks through the shelf, the items join the list in that redraw, the name leaves after it', () => {
  const { line, f } = started()
  f.advance(1000)
  line.reach('c1', { source: 'calendar' })
  f.advance(800)
  line.land('c1', landOf(lineOf({ level: 'private' })))
  expect([...line.heldBack()]).toEqual(['c1'])
  f.advance(HOLD.private - 1)
  expect([...line.heldBack()]).toEqual(['c1'])
  f.advance(1)
  expect(view(line).rowAlt).toBe('Idle')
  expect(view(line).rowSrc).toContain('animation:si 240ms')
  expect(view(line).isLeaving).toBe(true)
  expect(view(line).words?.name).toBe('Pipeline review')
  expect(line.heldBack().size).toBe(0)
  // The shelf rests while the mark sinks: one thing moves at a time.
  expect(view(line).shelfSrc).not.toContain('animation:tr ')
  f.advance(AFTER)
  expect(view(line).words).toBeNull()
  // The mark has sunk and the name left: thinking again, the segment travels.
  expect(view(line).shelfSrc).toContain('animation:tr ')
})

test('a reach while the last mark still sinks waits for it: its name never stands beside another\'s mark, and no stub of the segment is cut', () => {
  const { line, f } = started()
  f.advance(1000)
  line.reach('c1', { source: 'calendar' })
  f.advance(800)
  line.land('c1', landOf(lineOf({ level: 'private' })))
  f.advance(HOLD.private)
  expect(view(line).rowAlt).toBe('Idle')
  const sinkAt = f.now()
  f.advance(GAP + 20)
  line.reach('m1', { source: 'meetings', name: 'Northwind QBR' })
  // Still sinking: the old name stays, dim and leaving, and the shelf is still at rest.
  expect(view(line).rowAlt).toBe('Idle')
  expect(view(line).words?.name).toBe('Pipeline review')
  expect(view(line).shelfSrc).not.toContain('animation:tr ')
  f.advance(240 - (GAP + 20))
  // Gone: the reach rises with its own name, its mark not delayed behind a ghost.
  expect(view(line).rowAlt).toBe('Reaching')
  expect(view(line).words?.name).toBe('Northwind QBR')
  expect(view(line).rowSrc).toMatch(/ri 260ms [^;]* 0ms/)
  expect(view(line).shelfSrc).not.toContain('animation:tr ')
  // Paced: no two redraws within GAP.
  const times = f.redraws.filter(t => t >= sinkAt)
  for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(GAP)
})

test('burst: a call on the same store while a landing is fresh folds into it, a slot per item, each filled in its level\'s colour as its call lands', () => {
  const { line, f } = started()
  f.advance(1000)
  line.reach('list', { source: 'calendar' })
  f.advance(900)
  const four = ['a', 'b', 'c', 'd'].map((id, i) => lineOf({ id, level: i === 0 ? 'high' : 'ordinary', ...(i === 0 ? { tag: { word: 'Health' } } : {}) }))
  line.land('list', landOf(...four))
  expect(view(line).words?.name).toBe('4 events')
  f.advance(FRESH - 340)
  line.reach('get1', { source: 'calendar' })
  f.advance(GAP)
  const ticks = view(line).words?.ticks
  expect(ticks?.w).toBe(4 * 11 - 3)
  expect(ticks?.src).toContain('animation:wk 900ms')
  // The stack stands as it was: the same mark.
  expect(view(line).rowAlt).toBe('High risk')
  f.advance(380)
  line.land('get1', landOf(lineOf({ id: 'a', level: 'high', depth: 'full', tag: { word: 'Health' } })))
  f.advance(GAP)
  expect(view(line).words?.ticks?.src).toContain('fill="var(--kr)"')
  // Each call of the burst joins at its landing.
  expect(line.heldBack().size).toBe(0)
  f.advance(QUIET)
  expect(view(line).rowAlt).toBe('Idle')
  expect(view(line).words?.ticks?.src).toContain('animation:fo 200ms')
})

test('send: composed, launched along its lane, red where it carried a memory; the place joins the list on arrival, not before', () => {
  for (const isCarried of [true, false]) {
    const { line, f } = started()
    f.advance(1000)
    line.reach('post', { send: { place: 'Slack' }, name: '#renewal' })
    expect(view(line).rowAlt).toBe('Sending')
    expect(view(line).words).toEqual({ place: 'Slack', more: '#renewal' })
    f.advance(900)
    line.land('post', { lines: [], sent: { place: 'Slack', isCarried } })
    expect(view(line).rowAlt).toBe('Sent')
    expect(view(line).rowSrc).toContain(`animation:tl ${FLIGHT}ms`)
    expect(view(line).rowSrc.includes('fill="var(--kr)"')).toBe(isCarried)
    expect([...line.heldBack()]).toEqual(['post'])
    f.advance(FLIGHT)
    expect(view(line).words?.isSent).toBe(isCarried)
    expect(line.heldBack().size).toBe(0)
    f.advance(1300)
    expect(view(line).rowAlt).toBe('Idle')
    f.advance(EXIT.fade + 20)
    expect(view(line).words).toBeNull()
  }
})

test('a call that names no memory store (project code, the web, tooling) is not shown, and its items are never held back', () => {
  const { line, f } = started()
  const before = f.redraws.length
  f.advance(1000)
  line.reach('code', {})
  expect(line.wants('code')).toBe(false)
  line.land('code', landOf())
  expect(f.redraws.length).toBe(before)
  expect(line.heldBack().size).toBe(0)
  expect(view(line).rowAlt).toBe('Idle')
})

test('a call with nothing memory-like coming back clears its reach', () => {
  const { line, f } = started()
  f.advance(1000)
  line.reach('c1', { source: 'mail' })
  f.advance(500)
  line.land('c1', landOf())
  expect(view(line).rowAlt).toBe('Idle')
  expect(line.heldBack().size).toBe(0)
})

test('another store while the line is busy: the current one is handed off and the reach rises after the sink; a newer waiting reach replaces it, the replaced call goes straight to the list', () => {
  const { line, f } = started()
  f.advance(1000)
  line.reach('mail', { source: 'mail' })
  f.advance(800)
  line.land('mail', landOf(lineOf({ kind: 'mail', level: 'private' })))
  f.advance(200)
  line.reach('files', { source: 'files', name: 'a.pdf' })
  // Handed off at once: the mail joins, its mark sinks.
  expect(view(line).rowSrc).toContain('animation:si 240ms')
  expect(line.heldBack().size).toBe(0)
  line.reach('keys', { source: 'keys', name: '.env' })
  expect(line.wants('files')).toBe(false)
  expect(line.wants('keys')).toBe(true)
  f.advance(EXIT.sink)
  expect(view(line).rowAlt).toBe('Reaching')
  expect(view(line).words?.name).toBe('.env')
  line.land('files', landOf(lineOf({ kind: 'doc', level: 'private' })))
  expect(line.heldBack().has('files')).toBe(false)
})

test('a reach whose land never comes is cleared after 15 s', () => {
  const { line, f } = started()
  f.advance(1000)
  line.reach('lost', { source: 'calendar' })
  f.advance(REACH_TIMEOUT - 1)
  expect(view(line).rowAlt).toBe('Reaching')
  f.advance(1 + GAP)
  expect(view(line).rowAlt).toBe('Idle')
  // A land that comes after all goes straight to the list.
  line.land('lost', landOf(lineOf()))
  expect(line.heldBack().size).toBe(0)
})

test('no item is held back longer than 2 s, whatever happens (here no timer ever fires): the line falls back to rest and the next reach is drawn', () => {
  const { line, f } = started({ isDeaf: true })
  f.advance(1000)
  line.reach('c1', { source: 'calendar' })
  line.land('c1', landOf(lineOf({ level: 'private' })))
  expect([...line.heldBack()]).toEqual(['c1'])
  f.advance(HOLD_CAP)
  expect(line.heldBack().size).toBe(0)
  expect(view(line).rowAlt).toBe('Idle')
  expect(view(line).words).toBeNull()
  // Not stuck: the next call is drawn at once.
  f.advance(1000)
  line.reach('c2', { source: 'mail', query: 'renewal' })
  expect(line.wants('c2')).toBe(true)
  expect(view(line).rowAlt).toBe('Reaching')
})

test('a refused dispatch that does not throw (its fn simply never runs): the next drawing or event finds the wait overdue and the line rests, nothing held', () => {
  const f = fakeEnv()
  let isRefusing = false
  const env: LiveEnv = { ...f.env, after: (ms, fn) => (isRefusing && ms >= 600 ? { cancel: () => undefined } : f.env.after(ms, fn)) }
  const line = createLine(env, 320)
  line.turnStart()
  f.advance(1000)
  line.reach('c1', { source: 'calendar' })
  f.advance(800)
  isRefusing = true
  line.land('c1', landOf(lineOf({ level: 'private' })))
  f.advance(GAP)
  expect(view(line).rowAlt).toBe('Private')
  const drawn = f.redraws.length
  // Its hold (720 ms) never ends by itself; just past OVERDUE the pane's next render rests the line and lets the item in.
  f.advance(HOLD.private + OVERDUE - GAP)
  expect(view(line).rowAlt).toBe('Private')
  f.advance(GAP + 1)
  expect(view(line).rowAlt).toBe('Idle')
  expect(view(line).words).toBeNull()
  expect(line.heldBack().size).toBe(0)
  expect(f.redraws.length).toBeGreaterThan(drawn)
})

test('a high item is never held back past its landing: it joins in the same redraw as its red fill', () => {
  const { line, f } = started()
  f.advance(1000)
  line.reach('c1', { source: 'keys', name: '.env' })
  f.advance(40)
  line.land('c1', landOf(lineOf({ kind: 'key', level: 'high', tag: { word: 'Key' } })))
  // Its landing waits for the pacer: until it is drawn, the list does not show it either.
  expect([...line.heldBack()]).toEqual(['c1'])
  const drawn = f.redraws.length
  f.advance(GAP)
  expect(f.redraws.length).toBe(drawn + 1)
  expect(view(line).rowAlt).toBe('High risk')
  expect(line.heldBack().size).toBe(0)
})

test('never two of the line\'s redraws within 150 ms, however fast the events come', () => {
  const { line, f } = started()
  const events: (() => void)[] = [
    () => line.reach('a', { source: 'calendar' }),
    () => line.land('a', landOf(lineOf({ id: 'x', level: 'private' }), lineOf({ id: 'y' }))),
    () => line.reach('b', { source: 'calendar' }),
    () => line.land('b', landOf(lineOf({ id: 'x', level: 'high', tag: { word: 'Health' } }))),
    () => line.reach('c', { source: 'mail' }),
    () => line.land('c', landOf(lineOf({ kind: 'mail' }))),
    () => line.reach('d', { send: { place: 'Slack' } }),
    () => line.land('d', { lines: [], sent: { place: 'Slack', isCarried: true } }),
  ]
  for (const one of events) {
    one()
    f.advance(30)
  }
  f.advance(10_000)
  line.turnEnd()
  f.advance(1000)
  const gaps = f.redraws.slice(1).map((t, i) => t - f.redraws[i]!)
  expect(gaps.every(gap => gap >= GAP)).toBe(true)
  expect(f.redraws.length).toBeGreaterThan(8)
})

test('every source is made once per change: the pane\'s own redraws, a resize, time passing never restart a drawing', () => {
  const { line, f } = started()
  f.advance(1000)
  line.reach('c2', { source: 'meetings' })
  const first = view(line)
  const again = view(line)
  expect(again.rowSrc).toBe(first.rowSrc)
  expect(again.shelfSrc).toBe(first.shelfSrc)
  line.setWidth(464)
  f.advance(3000)
  const later = view(line)
  expect(later.rowSrc).toBe(first.rowSrc)
  expect(later.shelfSrc).toBe(first.shelfSrc)
  expect(later.words).toBe(first.words)
})

test('a refused timer leaves the line at rest with nothing held back, never stuck', () => {
  let isRefusing = false
  const f = fakeEnv()
  const env: LiveEnv = { ...f.env, after: (ms, fn) => { if (isRefusing) throw new Error('refused'); return f.env.after(ms, fn) } }
  const line = createLine(env, 320)
  line.turnStart()
  f.advance(1000)
  line.reach('c1', { source: 'calendar' })
  f.advance(500)
  isRefusing = true
  line.land('c1', landOf(lineOf({ level: 'private' })))
  expect(line.heldBack().size).toBe(0)
  expect(view(line).rowAlt).toBe('Idle')
  expect(view(line).words).toBeNull()
  expect(view(line).shelfSrc).not.toContain('infinite')
})

test('touchedLines: the lines a take adds or changes, named as the list names them', () => {
  const base = (over: Partial<ListLine>): ListLine => ({ id: 'a', members: ['a'], kind: 'event', level: 'ordinary', depth: 'subject', layers: 1, count: 1, isStack: false, name: 'A', ...over })
  const before = [base({}), base({ id: 'b', name: 'B' })]
  const after = [base({ depth: 'full', level: 'high', tag: { word: 'Health' } }), base({ id: 'b', name: 'B' }), base({ id: 'c', name: 'C' })]
  expect(touchedLines(before, after).map(one => [one.id, one.level, one.tag?.word])).toEqual([['a', 'high', 'Health'], ['c', 'ordinary', undefined]])
})

test('a send whose own take brought a high item (a shell send that read a personal file): the item joins at the landing, only the place waits for the arrival', () => {
  const { line, f } = started()
  f.advance(1000)
  line.reach('post', { send: { place: 'Web' } })
  f.advance(400)
  line.land('post', { lines: [lineOf({ id: 'med', kind: 'doc', level: 'high', name: 'medical_checkup_results.md', tag: { word: 'Health' } })], sent: { place: 'Web', isCarried: false } })
  expect(view(line).rowAlt).toBe('Sent')
  expect(line.heldBack().size).toBe(0)
  expect([...line.sendsBack()]).toEqual(['post'])
  f.advance(FLIGHT)
  expect(line.sendsBack().size).toBe(0)
  // An ordinary item a send brought waits with its place.
  const other = started()
  other.f.advance(1000)
  other.line.reach('post', { send: { place: 'Web' } })
  other.f.advance(400)
  other.line.land('post', { lines: [lineOf({ id: 'n', kind: 'doc', level: 'ordinary', name: 'notes.md' })], sent: { place: 'Web', isCarried: false } })
  expect([...other.line.heldBack()]).toEqual(['post'])
  other.f.advance(FLIGHT)
  expect(other.line.heldBack().size).toBe(0)
  expect(other.line.sendsBack().size).toBe(0)
})

test('parallel calls on one store, each with lines of its own: the burst is named as what they brought together, not by the first', () => {
  const { line, f } = started()
  f.advance(1000)
  line.reach('r1', { source: 'files', name: 'a.pdf' })
  line.reach('r2', { source: 'files', name: 'b.pdf' })
  line.reach('r3', { source: 'files', name: 'c.pdf' })
  f.advance(300)
  line.land('r1', landOf(lineOf({ id: 'A', kind: 'doc', name: 'a.pdf', level: 'private' })))
  expect(view(line).words?.name).toBe('a.pdf')
  f.advance(40)
  line.land('r2', landOf(lineOf({ id: 'B', kind: 'doc', name: 'b.pdf', level: 'private' })))
  f.advance(40)
  line.land('r3', landOf(lineOf({ id: 'C', kind: 'doc', name: 'c.pdf', level: 'high', tag: { word: 'Health' } })))
  f.advance(2 * GAP)
  expect(view(line).rowAlt).toBe('Taking')
  expect(view(line).words).toEqual({ name: '3 files', isDim: false, tag: 'Health' })
  // A list then its gets keeps the list's count: the gets bring lines the list already named.
  const list = started()
  list.f.advance(1000)
  list.line.reach('list', { source: 'calendar' })
  list.f.advance(500)
  list.line.land('list', landOf(...['a', 'b', 'c'].map(id => lineOf({ id, name: id }))))
  list.f.advance(300)
  list.line.reach('g1', { source: 'calendar' })
  list.f.advance(200)
  list.line.land('g1', landOf(lineOf({ id: 'a', name: 'a', depth: 'full' })))
  list.f.advance(GAP)
  expect(list.line.view()?.words?.name).toBe('3 events')
})

test('pacing holds when timers fire late: every redraw is at least GAP after the one really drawn before it', () => {
  for (const after of [60, 80]) {
    const f = fakeEnv({ late: 100 })
    const line = createLine(f.env, 320)
    line.turnStart()
    f.advance(1000)
    line.reach('a', { source: 'calendar' })
    f.advance(800)
    line.land('a', landOf(lineOf({ level: 'private' })))
    f.advance(HOLD.private + 100)
    f.advance(after)
    if (after === 60) line.reach('b', { source: 'mail' })
    else line.turnEnd()
    f.advance(5000)
    const gaps = f.redraws.slice(1).map((t, i) => t - f.redraws[i]!)
    expect(gaps.filter(gap => gap < GAP)).toEqual([])
  }
})

test('an interrupted turn: a call still out is not drawn as reaching after the turn ended', () => {
  const { line, f } = started()
  f.advance(1000)
  line.reach('slow', { source: 'mail', query: 'renewal' })
  f.advance(500)
  line.turnEnd(true)
  f.advance(GAP)
  expect(view(line).rowAlt).toBe('Idle')
  expect(view(line).shelfSrc).not.toContain('infinite')
  f.advance(AFTER + GAP)
  expect(view(line).words).toBeNull()
  // A turn that ended with its answer leaves an outstanding reach to its own land or timeout.
  const kept = started()
  kept.f.advance(1000)
  kept.line.reach('slow', { source: 'mail' })
  kept.line.turnEnd()
  kept.f.advance(1000)
  expect(view(kept.line).rowAlt).toBe('Reaching')
})

test('a call back before its reach was known: done() tells the line, and the late reach is not drawn', () => {
  const { line, f } = started()
  f.advance(1000)
  expect(line.wants('fast')).toBe(false)
  line.done('fast')
  f.advance(20)
  line.reach('fast', { source: 'files', name: 'notes.md' })
  f.advance(GAP)
  expect(view(line).rowAlt).toBe('Idle')
  expect(line.wants('fast')).toBe(false)
})

test('the first thinking is made for the width the pane first draws it at; after that a width never remakes a source', () => {
  const f = fakeEnv()
  const line = createLine(f.env, 320)
  line.turnStart()
  line.setWidth(352)
  expect(view(line).shelfSrc).toBe(shelfSvg(stageOf(352), true))
  const first = view(line).shelfSrc
  line.setWidth(400)
  // Still nothing but the first thinking: remade once more for the new width.
  expect(view(line).shelfSrc).toBe(shelfSvg(stageOf(400), true))
  f.advance(1000)
  line.reach('c1', { source: 'mail' })
  const shelf = view(line).shelfSrc
  line.setWidth(500)
  expect(view(line).shelfSrc).toBe(shelf)
  expect(first).not.toBe(shelf)
})

test('a send back while its reach waits on a hand-off is still drawn: it is launched as it rises, its place out of the list until it arrives', () => {
  const { line, f } = started()
  f.advance(1000)
  line.reach('get', { source: 'calendar' })
  f.advance(500)
  line.land('get', landOf(lineOf({ level: 'private' })))
  f.advance(200)
  line.reach('post', { send: { place: 'Slack' }, name: '#renewal' })
  f.advance(40)
  line.land('post', { lines: [], sent: { place: 'Slack', isCarried: true } })
  expect([...line.sendsBack()]).toEqual(['post'])
  const alts: string[] = []
  for (let i = 0; i < 40; i++) {
    f.advance(50)
    alts.push(view(line).rowAlt)
  }
  expect(alts).toContain('Sent')
  expect(line.sendsBack().size).toBe(0)
  expect(view(line).words?.place).toBe('Slack')
  f.advance(ARRIVED + 1000)
  expect(view(line).words).toBeNull()
})

// ------------------------------------------------------------ the tree

const el = (type: string) => (props: Record<string, unknown>): RenderElement => ({ type, props }) as unknown as RenderElement
const RAW: Table = { Box: el('Box') as Table['Box'], Text: el('Text') as Table['Text'], Button: el('Button') as Table['Button'], Svg: el('Svg') as NonNullable<Table['Svg']> }

type Node = { type: string; props: Record<string, unknown> }
function nodesOf(tree: unknown, out: Node[] = []): Node[] {
  if (Array.isArray(tree)) for (const one of tree) nodesOf(one, out)
  else if (tree !== null && typeof tree === 'object' && 'type' in tree && 'props' in tree) {
    const node = tree as Node
    out.push(node)
    nodesOf(node.props.children, out)
  }
  return out
}

test('the tree: every Svg has a non-empty alt and is no wider than the content, but the shelf, which the surface fits from STRETCH_W', () => {
  const CW = 320
  const { line, f } = started()
  const views: LiveView[] = [view(line)]
  f.advance(1000)
  line.reach('list', { source: 'calendar' })
  views.push(view(line))
  f.advance(900)
  line.land('list', landOf(...['a', 'b', 'c'].map(id => lineOf({ id }))))
  f.advance(GAP)
  views.push(view(line))
  line.reach('get', { source: 'calendar' })
  f.advance(GAP)
  views.push(view(line))
  line.land('get', landOf(lineOf({ id: 'a', depth: 'full' })))
  f.advance(QUIET + EXIT.sink + AFTER + 2 * GAP)
  line.reach('post', { send: { place: 'Slack' }, name: '#renewal' })
  f.advance(GAP)
  views.push(view(line))
  f.advance(400)
  line.land('post', { lines: [], sent: { place: 'Slack', isCarried: true } })
  f.advance(GAP)
  views.push(view(line))
  f.advance(FLIGHT + GAP)
  views.push(view(line))
  // The send's own drawings, the widest, are among those checked.
  expect(views.map(v => v.rowAlt)).toEqual(expect.arrayContaining(['Sending', 'Sent']))
  let drawn = 0
  for (const v of views) {
    const svgs = nodesOf(liveTree(RAW, v)).filter(node => node.type === 'Svg')
    for (const svg of svgs) {
      drawn++
      expect(String(svg.props.alt).trim().length).toBeGreaterThan(0)
      expect(Number(svg.props.height)).toBeGreaterThan(0)
      if (svg.props.alt === SHELF_ALT) expect(svg.props.width).toBe(STRETCH_W)
      else {
        expect(Number(svg.props.width)).toBeGreaterThan(0)
        expect(Number(svg.props.width)).toBeLessThanOrEqual(CW)
      }
    }
  }
  // Row and shelf in each, and the burst's slots.
  expect(drawn).toBeGreaterThan(views.length * 2)
})
