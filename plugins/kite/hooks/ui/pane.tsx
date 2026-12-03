// The KITE pane, one task at a time: for this task (this session, titled by
// the person's first prompt), which of the person's memories the agent took,
// as a list, one group per source and one line per item, the high-risk ones
// in red; and, as its last line, how full the context window is. Swiss flat
// design: draw.ts draws, tree.ts places, this file wires `$`.
//
// What it draws from: the task's counts and the context fill in $.state (a
// read subscribes the pane) and the items in capture.ts's module memory. An
// opened item's fields are read from Claude Code's own transcript on press,
// masked, and held here in memory only, a few at a time.

import type { EngineInterface, RenderElement, RenderInput } from 'claude-code'

import { liveViewOf, readItemDetail, readTaskView, taskRules } from '../capture'
import { FLASH_MS } from '../live'
import type { ItemDetail } from '../items'
import { matchedTerms, reasonSignals } from '../sensitivity'
import { countError, readContext, readSelected, readShowAll, setSelected, setShowAll } from '../store'
import { readToolInput } from '../transcript'
import type { TaskItem, TaskView } from '../view'
import { memoryKey, newestDestinations, reasonWord, unfoldItems } from '../view'
import type { Mode, PaneModel } from './draw'
import { chipSvg, geometryOf, paneModel, walkOrder } from './draw'
import { liveTree } from './live-draw'
import { CELL_PX, RED, deskBody, detailTree, paneTree, sizedSvg, terminalTree } from './tree'
import type { DetailHandlers, DetailModel, PaneHandlers, Table } from './tree'
import { rawRequestOf, whyOf } from './request'
export { askedOf } from './request'

export const PANE = 'kite'
export const PANE_TITLE = 'KITE'

type Dollar = EngineInterface

/** A hook cannot tell light from dark: every Svg carries both palettes and picks by `prefers-color-scheme`. */
const MODE: Mode = 'auto'

// ------------------------------------------------------------ module memory

type Read = ItemDetail & { why: string; rawRequest?: string; matched: string[] }
type OpenRead = { sessionId: string; id: string; toolUseId: string; showDetails: boolean; value?: Read }
// Only the currently open card holds a preview. A late read cannot replace a newer selection.
let active: OpenRead | undefined

/** Items already drawn in this session, by the memory they stand for: a new high-risk one flashes the wordmark. */
let seenSession: string | undefined
const seen = new Set<string>()

/** How long the wordmark stays red as a high-risk item arrives (live.ts, which shares the redraw that ends it). */
export { FLASH_MS }
let isFlashing = false
let flashTimer: { cancel: () => void } | undefined

/**
 * Turns the wordmark red, and back after FLASH_MS: its words are host Text,
 * which cannot animate, so a timer draws the pane again once the red is
 * over. A later high-risk arrival starts the time again.
 */
function flash($: Dollar): void {
  isFlashing = true
  flashTimer?.cancel()
  try {
    flashTimer = $.clock.after(FLASH_MS, () => {
      isFlashing = false
      flashTimer = undefined
      try {
        $.ui.invalidate('ui.render')
      } catch {
        // Drawn in ink again at the pane's next change.
      }
    })
  } catch {
    // No timer: no red that could not end.
    isFlashing = false
  }
}

/** Ids that arrived since the last drawing; the first drawing of a session moves nothing. */
function arrivals(view: TaskView): Set<string> {
  const out = new Set<string>()
  if (view.status === 'loading') return out
  const items = view.sources.flatMap(source => source.items)
  if (seenSession !== view.sessionId) {
    seenSession = view.sessionId
    seen.clear()
    for (const item of items) seen.add(memoryKey(item))
    return out
  }
  for (const item of items) {
    const key = memoryKey(item)
    if (!seen.has(key)) {
      seen.add(key)
      out.add(item.id)
    }
  }
  return out
}

// ------------------------------------------------------------ reading an item

type Card = {
  item: TaskItem
  members?: TaskItem[]
  siblings: TaskItem[]
  title?: string
}

function cardOf(view: TaskView, model: PaneModel, id: string): Card | undefined {
  const all = unfoldItems(view.sources.flatMap(source => source.items))
  let item = all.find(one => one.id === id)
  let members: TaskItem[] | undefined
  let title: string | undefined
  if (!item) {
    const line = model.groups.flatMap(group => group.lines).find(one => one.isStack && one.id === id)
    if (!line) return undefined
    const byId = new Map(all.map(one => [one.id, one]))
    members = line.members.map(member => byId.get(member)).filter((one): one is TaskItem => one !== undefined)
    const first = members[0]
    if (!first) return undefined
    title = line.name
    // Only a call common to the whole stack can explain the stack as a whole.
    const common = members.every(member => member.toolUseId === first.toolUseId)
    item = {
      ...first, id, title, kind: line.kind, isStack: true, level: line.level, count: line.count,
      toolUseId: common ? first.toolUseId : '',
      destinations: newestDestinations(members.flatMap(one => one.destinations ?? [])),
    }
  }
  const call = item.toolUseId
  const exclude = new Set(members?.map(member => member.id) ?? [id])
  const siblings = call ? all.filter(other => !exclude.has(other.id) && other.toolUseIds.includes(call)) : []
  return { item, members, title, siblings }
}

async function readCard($: Dollar, card: Card): Promise<Read> {
  const { item } = card
  const rules = taskRules()
  const input = async () => {
    if (!item.toolUseId || item.connector === 'Context') return undefined
    const path = item.transcriptPath ?? (await $.session.info()).transcriptPath
    return path ? readToolInput($, path, item.toolUseId, item.agentId) : undefined
  }
  const [detail, args] = await Promise.all([
    card.members ? Promise.resolve<ItemDetail>({ fields: [] }) : readItemDetail($, item),
    input().catch(() => undefined),
  ])
  const groups = item.level === 'high' && !card.members ? reasonSignals(item) : []
  // Current disk text is a preview. Only observed words can explain the historical high mark.
  const said = [item.title, ...(item.who ?? []), ...(detail.matched ?? []),
    item.ref?.startsWith('/') && item.kind !== 'key' && item.kind !== 'note' ? detail.location : '',
    detail.caption === 'as on disk now' ? '' : detail.text].filter(Boolean).join('\n')
  return {
    ...detail,
    why: item.toolUseId ? whyOf(item, args, rules) : '',
    rawRequest: item.toolUseId ? rawRequestOf(item, args, rules) : undefined,
    matched: groups.length > 0 ? matchedTerms(said, groups, rules) : [],
  }
}

function beginRead(view: TaskView, card: Card): OpenRead {
  active = { id: card.item.id, sessionId: view.sessionId, toolUseId: card.item.toolUseId, showDetails: false }
  return active
}

async function finishRead($: Dollar, entry: OpenRead, card: Card): Promise<void> {
  if (active !== entry) return
  const read = await readCard($, card).catch(() => ({ fields: [], why: card.item.toolUseId ? whyOf(card.item) : '', matched: [] }))
  if (active !== entry) return
  entry.value = read
  $.ui.invalidate('ui.render')
}

/** Each press takes a fresh, masked preview, including files which may have changed on disk. */
export async function openItem($: Dollar, id: string): Promise<void> {
  const view = await readTaskView($)
  const card = cardOf(view, paneModel(view), id)
  if (!card) return
  const entry = beginRead(view, card)
  await setSelected($, { id })
  await finishRead($, entry, card)
}

export async function closeItem($: Dollar): Promise<void> {
  active = undefined
  await setSelected($, null)
}

function detailOf($: Dollar, view: TaskView, card: Card, model: PaneModel): { model: DetailModel; on: DetailHandlers } {
  const { item, members, siblings, title } = card
  const order = walkOrder(model)
  const at = order.indexOf(item.id)
  const prev = at > 0 ? order[at - 1] : undefined
  const next = at >= 0 ? order[at + 1] : undefined
  // Selections survive a module reload; a deeper later read keeps the first item's id.
  if (active?.id !== item.id || active.sessionId !== view.sessionId || active.toolUseId !== item.toolUseId) {
    const entry = beginRead(view, card)
    $.clock.after(0, () => { void finishRead($, entry, card) })
  }
  const entry = active!
  const read = entry.value
  const d: DetailModel = {
    ...read, fields: read?.fields ?? [], matched: read?.matched ?? [],
    why: read?.why ?? (item.toolUseId ? whyOf(item) : ''),
    item, members, siblings, title, provider: view.provider,
    word: item.level === 'high' ? reasonWord(item) : undefined,
    showDetails: entry.showDetails, isReading: !read && !members,
    hasPrev: prev !== undefined, hasNext: next !== undefined,
  }
  return { model: d, on: {
    prev: () => prev === undefined ? undefined : openItem($, prev),
    next: () => next === undefined ? undefined : openItem($, next),
    close: () => closeItem($),
    open: id => () => openItem($, id),
    toggleDetails: () => {
      if (active !== entry) return
      entry.showDetails = !entry.showDetails
      $.ui.invalidate('ui.render')
    },
  } }
}

// ------------------------------------------------------------ drawing

/** A minimized pane: the reds as chip marks, and the first one's word. */
function glance(E: Table, view: TaskView): RenderElement {
  const items = view.sources.flatMap(source => source.items)
  const reds = items.filter(item => item.level === 'high')
  const shown = (reds.length > 0 ? reds : items.filter(item => item.level === 'private')).slice(0, 6)
  const marks = shown.map(item => ({ kind: item.kind, level: item.level, depth: item.depth }))
  const parts: RenderElement[] = []
  if (E.Svg !== undefined) parts.push(E.Svg({ source: chipSvg(marks, false, MODE).svg, alt: `${reds.length} high risk` }))
  const word = reds[0] === undefined ? undefined : reasonWord(reds[0])
  if (word !== undefined) parts.push(E.Text({ color: RED, weight: 'bold', size: 'caption', children: word }))
  return E.Box({ flexDirection: 'row', gap: 1, alignItems: 'center', children: parts })
}

/** `Show all` pressed: the whole list opens for this session, or closes. A refusal is counted. */
async function toggleAll($: Dollar, sessionId: string, isOpen: boolean): Promise<void> {
  try {
    await setShowAll($, isOpen ? null : sessionId)
  } catch {
    await countError($, 'pane.all')
  }
}

/** The pane: the task's memories at rest, as a list, or one opened item. */
export async function renderPane($: Dollar, e: RenderInput<'Pane'>): Promise<RenderElement> {
  const [selected, context] = await Promise.all([readSelected($), readContext($)])
  // The desktop's list is where the live line is drawn: only there are the calls it is still showing held back.
  const isList = e.surface === 'desktop' && e.props.placement !== 'widget'
  let view = await readTaskView($, { isLiveList: isList && selected === null })
  const on: PaneHandlers = { open: (id: string) => () => openItem($, id) }
  // Inline the frame fits the tree: a least height there would hold the frame open, mostly blank.
  const bodyRows = e.props.placement === 'inline' ? undefined : e.props.scroll?.bodyRows
  let model = paneModel(view)
  const open = selected === null ? undefined : cardOf(view, model, selected.id)
  if (isList && selected !== null && open === undefined) {
    // A selection no longer in the task: the list is drawn after all.
    view = await readTaskView($, { isLiveList: true })
    model = paneModel(view)
  }

  if (e.surface === 'terminal') {
    const width = Math.max(1, e.props.bodyColumns) * CELL_PX
    const { Box, Text, Button, Markdown } = $.ui.resolve(e)
    const E: Table = { Box, Text, Button, Markdown }
    if (open !== undefined) {
      const d = detailOf($, view, open, model)
      return detailTree(E, d.model, width, MODE, d.on)
    }
    return terminalTree(E, model, view.title, on, { context, width, ...(bodyRows !== undefined ? { bodyRows } : {}) })
  }

  const { Box, Text, Button, Svg, Markdown } = $.ui.resolve(e)
  const body = deskBody(e.props.bodyColumns)
  // Drawn for the content's width down to MIN_W (240 px); a body narrower still gets them scaled down whole.
  const E: Table = { Box, Text, Button, Svg: sizedSvg(Svg, body.maxWidth), Markdown }
  if (e.props.placement === 'widget') return glance(E, view)
  if (open !== undefined) {
    const d = detailOf($, view, open, model)
    return detailTree(E, d.model, body.width, MODE, d.on, body.isCapped)
  }
  // The wordmark turns red for a moment as a high-risk item arrives (the desktop).
  const arriving = e.surface === 'desktop' ? arrivals(view) : new Set<string>()
  if (arriving.size > 0 && view.sources.some(source => source.items.some(item => item.level === 'high' && arriving.has(item.id)))) flash($)
  // The live line, on the desktop's list once a main turn of this session started: its sources as its last change made them.
  const lineView = e.surface === 'desktop' && model.state !== 'loading' ? liveViewOf(view.sessionId, geometryOf(body.width).CW) : undefined
  const live = lineView === undefined ? undefined : liveTree(E, lineView)
  // The whole list under the lines that matter, while this session has it open.
  const isExpanded = view.sessionId !== '' && (await readShowAll($)) === view.sessionId
  const listOn: PaneHandlers = { ...on, toggleAll: () => toggleAll($, view.sessionId, isExpanded) }
  return paneTree(E, { model, title: view.title, width: body.width, isCapped: body.isCapped, mode: MODE, context, flashRed: isFlashing, isExpanded, ...(bodyRows !== undefined ? { bodyRows } : {}), ...(live !== undefined ? { live } : {}) }, listOn)
}

/** For tests: the module memory as it stands, and a clean slate. */
export const __paneTest = {
  reset: (): void => {
    active = undefined
    seen.clear()
    seenSession = undefined
    flashTimer?.cancel()
    flashTimer = undefined
    isFlashing = false
  },
}
