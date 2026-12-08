import { createHash } from 'node:crypto'
import { detailSource, itemDetail, taskTitleOf, type ItemDetail } from '../../kite/hooks/items'
import { maskSecrets } from '../../kite/hooks/secrets'
import { memoryKey, newestDestinations, reasonWord, unfoldItems, type TaskItem, type TaskView } from '../../kite/hooks/view'
import { paneModel, riskLines, type ListLine, type PaneModel } from '../../kite/hooks/ui/draw'
import { whyOf } from '../../kite/hooks/ui/request'
import type { ClaudeLine } from './claude'

export type PaneCard = {
  item: Pick<TaskItem, 'id' | 'title' | 'source' | 'kind' | 'level' | 'depth' | 'when' | 'reason' | 'destinations' | 'isStack' | 'count'>
  location: string
  word?: string
  caption?: string
  why: string
  reachedProvider: boolean
  preview?: ItemDetail
  /** A preview comes once this card is selected: until then its detail shows a reading state. */
  previewable?: true
}

export type PaneView = {
  title: string
  provider: string
  availability?: string
  model: PaneModel
  cards: PaneCard[]
  /** Present when KITE is installed: the header offers Continue in Claude Code, with how the last press went. */
  claude?: Partial<ClaudeLine>
}

// A call id can contain a path or connector reference. The browser only needs a stable selection key.
function displayId(id: string): string {
  return createHash('sha256').update(id).digest('base64url').slice(0, 24)
}

/** Only the fields drawn in the pane cross the app boundary. Raw requests and results stay out of the widget. */
export function paneView(task: TaskView, availability?: string, providerItems?: ReadonlySet<string>,
  selected?: { id?: string; lookup: (item: TaskItem) => ItemDetail | undefined }, mask: (text: string) => string = maskSecrets): PaneView {
  const masked = (text?: string) => text === undefined ? undefined : mask(text)
  const displayLine = (line: ListLine): ListLine => ({
    ...line, id: displayId(line.id), members: line.members.map(displayId), name: mask(line.name),
    where: masked(line.where), origin: masked(line.origin),
    tag: line.tag && { ...line.tag, word: mask(line.tag.word) },
  })
  const model = paneModel(task)
  const provider = mask(task.provider)
  const cards: PaneCard[] = []
  const providerCounts = new Map<string, number>()
  for (const source of task.sources) {
    for (const item of source.items) {
      const members = unfoldItems([item])
      const allReached = providerItems === undefined || providerItems.has(memoryKey(item))
      for (const member of members) {
        const reachedProvider = allReached || providerItems!.has(memoryKey(member))
        if (reachedProvider) providerCounts.set(source.source, (providerCounts.get(source.source) ?? 0) + (member.isStack ? member.count ?? 1 : 1))
        const { id, title, source: store, kind, level, depth, when, reason, destinations, isStack, count } = member
        const detail = itemDetail(member, undefined)
        const key = displayId(id)
        // A single press asks for one masked preview, matching the lifetime of the open card.
        const found = kind !== 'key' && store !== 'keys' ? selected?.lookup(member) : undefined
        const preview = selected?.id === key ? found : undefined
        cards.push({
          item: { id: key, title: mask(title), source: store, kind, level, depth, when, reason: masked(reason), isStack, count,
            destinations: newestDestinations(destinations ?? []).map(place => ({ name: mask(place.name), at: place.at })) },
          location: mask(detail.location ?? detailSource(member)), word: masked(reasonWord(member)),
          caption: masked(detail.caption), why: mask(whyOf(member)), reachedProvider,
          ...(preview ? { preview: {
            fields: preview.fields.map(field => ({ name: mask(field.name), value: mask(field.value) })),
            text: masked(preview.text), caption: masked(preview.caption), location: masked(preview.location),
            moreFields: preview.moreFields, messageCount: masked(preview.messageCount),
          } } : found ? { previewable: true } : {}),
        })
      }
    }
  }
  model.groups = model.groups.map(group => ({ ...group, origin: masked(group.origin), lines: group.lines.map(displayLine) }))
  if (model.risk) model.risk = riskLines(model.groups)
  const reached = Array.from(providerCounts.values()).reduce((sum, n) => sum + n, 0)
  if (model.delivery) model.delivery = { provider, count: reached, places: model.delivery.places.map(place => ({ ...place, name: mask(place.name) })) }
  if (model.route) {
    const route = model.route
    route.lines = route.lines.filter(line => line.isRed || providerCounts.has(route.rows[line.from]!.source!.source))
    for (const row of route.rows) {
      if (row.source) row.source.places = row.source.places.map(place => mask(place))
      if (row.place?.tone === 'ink') row.place.count = reached
      if (row.place) row.place.name = mask(row.place.name)
    }
    route.idle = route.idle.map(name => mask(name))
  }
  return { title: taskTitleOf(mask(task.title)) ?? '', provider, availability: masked(availability), model, cards }
}
