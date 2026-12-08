import { detailTree, paneTree, quietAction, RED, type HandoffParts, type Table } from '../../kite/hooks/ui/tree'
import { walkOrder } from '../../kite/hooks/ui/draw'
import { newestDestinations, type TaskItem } from '../../kite/hooks/view'
import { palette, type Theme } from '../../kite/hooks/ui/pictograms'
import type { PaneCard, PaneView } from './pane'

// The shared tree measures numbered widths in character cells and named spaces in host pixels.
const spaces: Record<string, number> = { xs: 8, sm: 12, md: 16, lg: 28 }
const size = (value: number | string, unit = 'ch') => typeof value === 'number' ? `${value}${unit}` : value in spaces ? `${spaces[value]}px` : value

type Child = Node | string | number | null | undefined | false | Child[]
function append(parent: HTMLElement, children: Child) {
  if (Array.isArray(children)) children.forEach(child => append(parent, child))
  else if (children instanceof Node) parent.append(children)
  else if (typeof children === 'string' || typeof children === 'number') parent.append(String(children))
}

type Props<K extends keyof Table> = Omit<Parameters<NonNullable<Table[K]>>[0], 'children'> & { children?: Child }
const elements = {
  Box(p: Props<'Box'>) {
    const el = document.createElement('div')
    el.className = 'box'
    for (const key of ['alignItems', 'flexDirection', 'flexWrap', 'flexGrow', 'flexShrink', 'justifyContent'] as const) {
      if (p[key] !== undefined) el.style[key] = String(p[key])
    }
    for (const key of ['width', 'minWidth', 'height', 'minHeight', 'marginTop', 'marginLeft', 'marginRight', 'paddingLeft', 'gap'] as const) {
      if (p[key] !== undefined) el.style[key] = size(p[key], /height|top/i.test(key) ? 'lh' : 'ch')
    }
    if (p.paddingX !== undefined) el.style.paddingInline = p.paddingX === 'xl' ? '24px' : p.paddingX === 'lg' ? '16px' : size(p.paddingX)
    if (p.marginX !== undefined) el.style.marginInline = size(p.marginX)
    append(el, p.children)
    return el
  },
  Text(p: Props<'Text'>) {
    const el = document.createElement('span')
    if (p.dimColor) el.classList.add('dim')
    if (p.size) el.classList.add(p.size)
    if (p.color) el.style.color = p.color === RED ? 'var(--alert-text)' : p.color
    if (p.weight && p.weight !== 'regular') el.style.fontWeight = ({ medium: '500', semibold: '600', bold: '700' })[p.weight]
    if (p.tabular) el.style.fontVariantNumeric = 'tabular-nums'
    if (p.wrap === 'truncate-end') el.classList.add('truncate')
    if (p.maxLines !== undefined && p.maxLines > 1) Object.assign(el.style, { display: '-webkit-box', webkitLineClamp: String(p.maxLines), webkitBoxOrient: 'vertical', overflow: 'hidden' })
    append(el, p.children)
    return el
  },
  Button(p: Omit<Props<'Button'>, 'onPress'> & { onPress: () => void }) {
    const el = document.createElement('button')
    el.type = 'button'
    el.dataset.action = p.key
    el.textContent = p.label ?? ''
    if (p.dimColor) el.classList.add('dim')
    if (p.key === 'kite:all') el.setAttribute('aria-expanded', String(p.label === 'Hide'))
    if (p.key === 'kite:places') el.setAttribute('aria-expanded', String(p.label === 'Hide places'))
    const nav: Record<string, string> = { 'kite:prev': 'Previous memory', 'kite:next': 'Next memory', 'kite:close': 'Back to list' }
    const label = p.key && nav[p.key]
    if (label) {
      el.setAttribute('aria-label', label)
      el.disabled = Boolean(p.dimColor)
    }
    el.addEventListener('click', p.onPress)
    return el
  },
  Svg(p: Props<'Svg'>) {
    // Only the shared pictogram and route builders produce markup. All observed strings use text nodes.
    const svg = new DOMParser().parseFromString(p.source, 'image/svg+xml').documentElement
    svg.setAttribute('role', 'img')
    svg.setAttribute('aria-label', p.alt)
    if (p.width) svg.setAttribute('width', String(p.width))
    if (p.height) svg.setAttribute('height', String(p.height))
    return document.importNode(svg, true)
  },
}
// The shared constructors return opaque host elements. In the browser each child is a DOM node.
const table = elements as unknown as Table
const asNode = (tree: ReturnType<Table['Box']>) => tree as unknown as HTMLElement

function taskItem(card: PaneCard): TaskItem {
  return { ...card.item, calls: 1, toolUseIds: [], toolUseId: '' }
}

const CONTINUE_IN_CLAUDE = 'Continue in Claude Code'

/** The header's quiet `Continue in Claude Code` and the line the last press left, as Claude Code's pane draws its own. */
function claudeParts(view: PaneView, onClaude: () => void): HandoffParts {
  if (view.claude === undefined) return {}
  const { state, text } = view.claude
  const line = state === undefined || text === undefined ? undefined
    : table.Text({ dimColor: state !== 'error', maxLines: 2, children: state === 'running' ? `${text}…` : text })
  return { action: quietAction(table, 'kite:claude', CONTINUE_IN_CLAUDE, onClaude), ...(line ? { line } : {}) }
}

export function render(view: PaneView, selected: string | undefined, expanded: boolean, theme: Theme,
  onSelect: (id?: string) => void, onExpand: () => void, placesOpen = false, onPlaces: () => void = () => {}, onClaude: () => void = () => {}): HTMLElement {
  const width = Math.min(document.documentElement.clientWidth, 600)
  const colors = palette[theme]
  const style = document.documentElement.style
  style.colorScheme = theme
  style.setProperty('--ground', colors.ground)
  style.setProperty('--ink', colors.ink)
  style.setProperty('--dim', theme === 'light' ? '#707070' : colors.greyText)
  style.setProperty('--alert-text', theme === 'dark' ? '#ff4963' : colors.red)
  const status = view.availability ? document.createElement('p') : undefined
  if (status) {
    status.className = 'status'
    status.setAttribute('role', 'status')
    status.textContent = view.availability!
    if (view.model.state === 'loading') {
      status.classList.add('waiting')
      return status
    }
  }
  const cards = new Map(view.cards.map(card => [card.item.id, card]))
  let card = selected && cards.get(selected)
  let members: TaskItem[] | undefined
  if (selected && !card) {
    const line = view.model.groups.flatMap(group => group.lines).find(line => line.id === selected && line.isStack)
    if (line) {
      const found = line.members.flatMap(id => cards.get(id) ?? [])
      const first = found[0]
      if (first) {
        members = found.map(taskItem)
        card = { ...first, item: { ...first.item, id: line.id, title: line.name, count: line.count, isStack: true, kind: line.kind, level: line.level,
          destinations: newestDestinations(members.flatMap(item => item.destinations ?? [])) }, reachedProvider: found.some(one => one.reachedProvider), why: '' }
      }
    }
  }
  if (card) {
    const order = walkOrder(view.model)
    const at = order.indexOf(selected!)
    const item = taskItem(card)
    const text = { full: 'Full content', excerpt: 'Excerpt', subject: 'Subject', name: 'Name only', unknown: 'Unknown' }[item.depth]
    return asNode(detailTree(table, {
      item, title: item.title, location: card.preview?.location ?? card.location, word: item.level === 'high' ? card.word : undefined,
      fields: card.preview?.fields ?? (members || card.caption ? [] : [{ name: 'Read', value: text }]),
      text: card.preview?.text, moreFields: card.preview?.moreFields, messageCount: card.preview?.messageCount,
      caption: card.preview?.caption ?? card.caption, why: card.why, members, siblings: [], matched: [], provider: card.reachedProvider ? view.provider : 'Provider delivery unconfirmed',
      isReading: !members && !card.preview && card.previewable === true, hasPrev: at > 0, hasNext: at >= 0 && at < order.length - 1,
    }, width, theme, {
      close: () => onSelect(), prev: () => onSelect(order[at - 1]), next: () => onSelect(order[at + 1]), open: id => () => onSelect(id), toggleDetails: () => {},
    }))
  }
  return asNode(paneTree(table, { model: view.model, title: view.title, width, mode: theme, context: null, isExpanded: expanded, isPlacesOpen: placesOpen,
    live: status as unknown as ReturnType<Table['Box']>, handoff: claudeParts(view, onClaude) }, { open: id => () => onSelect(id), toggleAll: onExpand, togglePlaces: onPlaces }))
}
