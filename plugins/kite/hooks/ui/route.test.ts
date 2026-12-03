// The desktop list's top half, drawn: the three numbers, the route map (its
// rows, its places, its curves and dots, its slices tiling one drawing), and
// the lines that matter above `Show all`. Every title, place and person here
// is made up.

import { expect, test } from 'claude-code/testing'

import type { MemoryItem } from '../model'
import { taskView } from '../view'
import { ROUTE_PITCH, geometryOf, paneModel, routeOf, routeSlices, routeWidth, svgDoc } from './draw'
import type { RouteSource } from './draw'
import { palette } from './pictograms'
import { RED, RISK_MAX, ROUTE_ALT, ROUTE_BARE_CW, STAT_WORDS, paneTree, routeLeft, sizedSvg, svgSizeOf } from './tree'
import type { PaneHandlers, Table } from './tree'

type Node = { type: string; props: Record<string, unknown> }

const RAW: Table = {
  Box: props => ({ type: 'Box', props }) as never,
  Text: props => ({ type: 'Text', props }) as never,
  Button: props => ({ type: 'Button', props }) as never,
  Svg: props => ({ type: 'Svg', props }) as never,
}

function nodesOf(children: unknown, out: Node[] = []): Node[] {
  if (Array.isArray(children)) for (const child of children) nodesOf(child, out)
  else if (children !== null && typeof children === 'object' && 'type' in children) {
    const node = children as Node
    out.push(node)
    nodesOf(node.props.children, out)
  }
  return out
}

/** A node's text, its nested Texts included. */
function textOf(part: unknown): string {
  if (typeof part === 'string') return part
  if (Array.isArray(part)) return part.map(textOf).join('')
  return part !== null && typeof part === 'object' && 'props' in part ? textOf((part as Node).props.children) : ''
}

let n = 0
function item(source: MemoryItem['source'], kind: MemoryItem['kind'], level: MemoryItem['level'], depth: MemoryItem['depth'], extra: Partial<MemoryItem> = {}): MemoryItem {
  n++
  return { id: `r${n}:0`, toolUseId: `r${n}`, source, kind, level, depth, title: `item ${n}`, ref: `ref${n}`, ...(level === 'high' ? { reason: 'health' as const } : {}), ...extra }
}

const OPEN: PaneHandlers = { open: () => () => undefined }

/** A fictional developer task: keys, mail, calendar, notes, a chat, files; one key carried to a webhook. */
function devTask() {
  const at = 1_000
  const items = [
    item('keys', 'key', 'high', 'full', { title: '.env', reason: 'key', destinations: [{ name: 'webhook.site', at }] }),
    item('keys', 'key', 'high', 'full', { title: 'credentials', reason: 'key' }),
    item('mail', 'mail', 'private', 'full', { title: 'Invoice failed', reason: 'mail_full' }),
    ...Array.from({ length: 5 }, (_, i) => item('mail', 'mail', 'ordinary', 'subject', { title: `Receipt ${i}` })),
    ...Array.from({ length: 3 }, (_, i) => item('calendar', 'event', 'ordinary', 'subject', { title: `Sync ${i}` })),
    ...Array.from({ length: 4 }, (_, i) => item('memory', 'note', 'private', 'full', { title: `Note ${i}`, reason: 'about_you' })),
    item('chat', 'chat', 'private', 'excerpt', { title: '#payments thread', reason: 'others_words' }),
    ...Array.from({ length: 23 }, (_, i) => item('files', 'doc', 'ordinary', 'name', { title: `file-${i}.txt` })),
  ]
  return taskView({ sessionId: 's', title: 'Fix the webhook retry bug', items, outbound: [{ name: 'GitHub', at: at + 5 }] })
}

test('route map: one row per source in the list\'s order, its store\'s mark at its highest line\'s level, its count; the provider in ink, a carried place red, an empty send dim with 0', () => {
  const model = paneModel(devTask())
  const route = model.route!
  expect(route.rows.map(row => row.source?.name)).toEqual(model.groups.map(group => group.name))
  expect(route.rows.map(row => row.source?.count)).toEqual(model.groups.map(group => group.count))
  // The store's own mark at the group's highest-level line's level and depth, two layers past one item; ink where the group holds anything above ordinary.
  const keys = route.rows.find(row => row.source?.source === 'keys')!.source!
  expect(keys.chip).toEqual({ kind: 'key', level: 'high', depth: 'full', layers: 2 })
  // Files a folder, notes a note, though both groups' lines are documents: every row known by its look, as at the start.
  expect(route.rows.find(row => row.source?.source === 'files')!.source!.chip).toEqual({ kind: 'folder', level: 'ordinary', depth: 'name', layers: 2 })
  expect(route.rows.find(row => row.source?.source === 'memory')!.source!.chip.kind).toBe('note')
  expect(keys.isInk).toBe(true)
  expect(keys.places).toEqual(['webhook.site'])
  expect(route.rows.find(row => row.source?.source === 'calendar')!.source!.isInk).toBe(false)
  expect(route.rows.find(row => row.source?.source === 'chat')!.source!.chip.layers).toBe(1)
  // Places: the carried one red on its source's row (the keys), the provider at the middle row, the empty send dim at the bottom.
  const places = route.rows.map(row => row.place)
  const keyRow = route.rows.findIndex(row => row.source?.source === 'keys')
  expect(places[keyRow]).toEqual({ name: 'webhook.site', count: 1, tone: 'red' })
  expect(places[Math.floor((route.rows.length - 1) / 2)]).toEqual({ name: 'Anthropic', count: 39, tone: 'ink' })
  expect(places.at(-1)).toEqual({ name: 'GitHub', count: 0, tone: 'dim' })
  expect(places.filter(Boolean)).toHaveLength(3)
  // Lines: every source to the provider, grey; the keys row to the webhook, red.
  const middle = Math.floor((route.rows.length - 1) / 2)
  expect(route.lines.filter(line => !line.isRed)).toEqual(route.rows.map((_, i) => ({ from: i, to: middle, isRed: false })))
  expect(route.lines.filter(line => line.isRed)).toEqual([{ from: keyRow, to: keyRow, isRed: true }])

  // Drawn: grey 0.75 px curves and red 1.5 px, a cubic from the left edge to the right with control points at 55% and 45%.
  const cw = 320
  const w = routeWidth(cw)
  expect(w).toBe(58)
  const { slices } = routeSlices(route, cw, 'light')
  const svg = slices[0]!
  const y = (row: number): number => row * ROUTE_PITCH + ROUTE_PITCH / 2
  const r = (v: number): string => String(Math.round(v * 100) / 100)
  expect(svg).toContain(`<path d="M0,${y(keyRow)} C${r(w * 0.55)},${y(keyRow)} ${r(w * 0.45)},${y(keyRow)} ${w},${y(keyRow)}" fill="none" stroke="${palette.light.red}" stroke-width="1.5"/>`)
  expect(svg).toContain(`<path d="M0,${y(0)} C${r(w * 0.55)},${y(0)} ${r(w * 0.45)},${y(middle)} ${w},${y(middle)}" fill="none" stroke="${palette.light.grey}" stroke-width="0.75"/>`)
  expect((svg.match(/stroke-width="0.75"/g) ?? []).length).toBe(route.rows.length)
  expect((svg.match(/stroke-width="1.5"/g) ?? []).length).toBe(1)
  // A dot at each place end a line reaches: grey r 1.6 at the provider, red r 2 at the webhook; none at GitHub, which no memory reached.
  expect(svg).toContain(`<circle cx="${w}" cy="${y(middle)}" r="1.6" fill="${palette.light.grey}"/>`)
  expect(svg).toContain(`<circle cx="${w}" cy="${y(keyRow)}" r="2" fill="${palette.light.red}"/>`)
  expect((svg.match(/<circle /g) ?? []).length).toBe(2)
  // Never wider than 58 px at 320, in step with the content, never under 40.
  expect([240, 320, 400, 552].map(routeWidth)).toEqual([44, 58, 73, 100])
  expect(routeWidth(100)).toBe(40)
})

const src = (i: number, places: string[] = []): RouteSource => ({ source: 'files', name: `Source ${i}`, count: 1, chip: { kind: 'doc', level: 'ordinary', depth: 'subject', layers: 1 }, isInk: false, places })

test('route map: the provider at the middle row, a carried place on its source\'s row (its red line flat), empty sends from the bottom up', () => {
  const six = routeOf('Anthropic', 6, Array.from({ length: 6 }, (_, i) => src(i, i === 3 ? ['b.example'] : [])), [{ name: 'a.example', count: 2 }, { name: 'b.example', count: 1 }, { name: 'GitHub', count: 0 }])
  expect(six.rows.map(row => row.place?.name)).toEqual(['a.example', undefined, 'Anthropic', 'b.example', undefined, 'GitHub'])
  expect(six.lines.filter(line => line.isRed)).toEqual([{ from: 3, to: 3, isRed: true }])
  // The 12-02 task's shape: the keys fifth of six carry to a webhook. The red line runs flat on the keys row, crossing no grey one;
  // the empty send takes the bottom row left free.
  const dev = routeOf('Anthropic', 40, Array.from({ length: 6 }, (_, i) => src(i, i === 4 ? ['Web'] : [])), [{ name: 'Web', count: 1 }, { name: 'GitHub', count: 0 }])
  expect(dev.rows.map(row => row.place?.name)).toEqual([undefined, undefined, 'Anthropic', undefined, 'Web', 'GitHub'])
  expect(dev.lines.filter(line => line.isRed)).toEqual([{ from: 4, to: 4, isRed: true }])
  // A carried place whose source sits on the provider's row: the nearest free row, the one above first.
  const onMiddle = routeOf('Anthropic', 5, Array.from({ length: 5 }, (_, i) => src(i, i === 2 ? ['a.example'] : [])), [{ name: 'a.example', count: 1 }])
  expect(onMiddle.rows.map(row => row.place?.name)).toEqual([undefined, 'a.example', 'Anthropic', undefined, undefined])
  // Two places from one source: its row, then the nearest free one.
  const two = routeOf('Anthropic', 5, Array.from({ length: 5 }, (_, i) => src(i, i === 4 ? ['a.example', 'b.example'] : [])), [{ name: 'a.example', count: 1 }, { name: 'b.example', count: 1 }])
  expect(two.rows.map(row => row.place?.name)).toEqual([undefined, undefined, 'Anthropic', 'b.example', 'a.example'])
  // The carried places reach past the middle: they step around the provider, who keeps floor((rows - 1) / 2).
  const three = routeOf('Amazon Bedrock', 3, [src(0), src(1), src(2)], [{ name: 'a.example', count: 1 }, { name: 'b.example', count: 1 }])
  expect(three.rows.map(row => [row.place?.name, row.place?.tone])).toEqual([['a.example', 'red'], ['Amazon Bedrock', 'ink'], ['b.example', 'red']])
  // An even count: the upper of the two middle rows.
  const four = routeOf('Anthropic', 4, [src(0), src(1), src(2), src(3)], [])
  expect(four.rows.findIndex(row => row.place?.name === 'Anthropic')).toBe(1)
})

test('route map: more places than sources adds rows with an empty left side', () => {
  const route = routeOf('Anthropic', 1, [src(0, ['a.example', 'b.example'])], [{ name: 'a.example', count: 1 }, { name: 'b.example', count: 1 }, { name: 'GitHub', count: 0 }, { name: 'Gmail', count: 0 }])
  expect(route.rows).toHaveLength(5)
  expect(route.rows.map(row => row.source?.name)).toEqual(['Source 0', undefined, undefined, undefined, undefined])
  expect(route.rows.map(row => row.place?.name)).toEqual(['a.example', 'b.example', 'Anthropic', 'Gmail', 'GitHub'])
  expect(route.lines).toEqual([{ from: 0, to: 2, isRed: false }, { from: 0, to: 0, isRed: true }, { from: 0, to: 1, isRed: true }])
  // The rows past the sources keep the left column's width, empty, so the slices stay in one column.
  const model = { ...paneModel(taskView({ sessionId: 's', items: [item('mail', 'mail', 'private', 'full')] })), route }
  const nodes = nodesOf(paneTree(RAW, { model, title: '', width: 400, mode: 'light', context: null }, OPEN))
  const rows = nodes.filter(node => node.type === 'Box' && String(node.props.key ?? '').startsWith('route:'))
  expect(rows).toHaveLength(5)
  for (const row of rows) expect((row.props.children as Node[])[0]?.props.width).toBe(routeLeft(geometryOf(400).CW))
  expect((rows[4]!.props.children as Node[])[0]?.props.children).toBeNull()
})

test('route map: the slices\' viewBox windows tile the one drawing exactly, one width and the row pitch each', () => {
  const route = paneModel(devTask()).route!
  for (const cw of [208, 320, 552]) {
    const w = routeWidth(cw)
    const { width, slices } = routeSlices(route, cw, 'auto')
    expect(width).toBe(w)
    expect(slices).toHaveLength(route.rows.length)
    const inner = (one: string): string => one.replace(/^<svg[^>]*>/, '')
    slices.forEach((one, i) => {
      // Each window starts where the one above it ends: no gap and no overlap down the whole drawing.
      expect(/<svg\b[^>]*>/.exec(one)?.[0]).toContain(`width="${w}" height="${ROUTE_PITCH}" viewBox="0 ${i * ROUTE_PITCH} ${w} ${ROUTE_PITCH}"`)
      expect(svgSizeOf(one)).toEqual({ width: w, height: ROUTE_PITCH })
      // The same drawing behind every window.
      expect(inner(one)).toBe(inner(slices[0]!))
    })
    // The windows cover the whole drawing, top to bottom: its last curve ends inside the last window.
    const bottom = Math.max(...route.lines.flatMap(line => [line.from, line.to])) * ROUTE_PITCH + ROUTE_PITCH / 2
    expect(bottom).toBeLessThan(slices.length * ROUTE_PITCH)
    // The same as the one drawing cut by svgDoc's own window.
    expect(slices[1]).toBe(svgDoc(w, ROUTE_PITCH, '', 'auto', '', false, ROUTE_PITCH).replace('</svg>', '') + inner(slices[1]!).replace(/^<style>.*?<\/style>/, ''))
  }
  // In the pane: one Box row a slice, no gap or margin down between them, every slice the same width and the pitch tall, its alt said.
  const model = paneModel(devTask())
  const nodes = nodesOf(paneTree(RAW, { model, title: '', width: 368, mode: 'auto', context: null }, OPEN))
  const map = nodes.find(node => node.props.key === 'route')!
  expect(map.props.gap).toBeUndefined()
  const rows = (map.props.children as Node[])
  for (const row of rows) {
    expect(row.props.marginTop).toBeUndefined()
    expect(row.props.flexDirection).toBe('row')
    const slice = nodesOf(row).find(node => node.type === 'Svg' && node.props.alt === ROUTE_ALT)!
    expect(slice.props).toMatchObject({ width: routeWidth(geometryOf(368).CW), height: ROUTE_PITCH })
  }
})

test('route map: its sources stay byte-identical across unrelated renders, and are made once per change', () => {
  const view = devTask()
  const slicesOf = (title: string, context: { tokens: number; window: number; percent: number } | null, flashRed = false): string[] =>
    nodesOf(paneTree(RAW, { model: paneModel(view), title, width: 400, mode: 'auto', context, flashRed }, OPEN)).filter(node => node.props.alt === ROUTE_ALT).map(node => String(node.props.source))
  const first = slicesOf('One title', null)
  expect(first.length).toBeGreaterThan(0)
  expect(slicesOf('Another title', { tokens: 1, window: 10, percent: 10 }, true)).toEqual(first)
  // An equal route built again hands back the very same strings.
  const a = routeSlices(paneModel(view).route!, 352, 'auto')
  const b = routeSlices(paneModel(view).route!, 352, 'auto')
  expect(a.slices.every((one, i) => one === b.slices[i])).toBe(true)
  // A change of what it shows makes new ones.
  const sent = taskView({ sessionId: 's', items: [...view.sources.flatMap(source => source.items), item('calendar', 'event', 'ordinary', 'subject', { destinations: [{ name: 'a.example', at: 9_000 }] })] })
  expect(routeSlices(paneModel(sent).route!, 352, 'auto').slices[0]).not.toBe(a.slices[0])
})

test('route map rows: chip, name and count on the left in a fixed share, the place right; names cut on one line down to a 240 px content', () => {
  const model = paneModel(devTask())
  // The left share: 40%, never much past 150 px of content on a wide pane, 48% on a tight one.
  expect([208, 240, 280, 299, 300, 320, 400, 464, 552].map(routeLeft)).toEqual(['48%', '48%', '48%', '48%', '40%', '40%', '38%', '32%', '27%'])
  for (const width of [240, 272, 320, 420, 600]) {
    const g = geometryOf(width)
    const nodes = nodesOf(paneTree({ ...RAW, Svg: sizedSvg(RAW.Svg!, g.CW) }, { model, title: '', width, mode: 'light', context: null }, OPEN))
    const rows = nodes.filter(node => node.type === 'Box' && String(node.props.key ?? '').startsWith('route:'))
    for (const row of rows) {
      const [left, slice, right] = row.props.children as Node[]
      expect(left?.props).toMatchObject({ width: routeLeft(g.CW), flexShrink: 0 })
      expect(slice?.props.flexShrink).toBe(0)
      expect(right?.props).toMatchObject({ flexGrow: 1, flexShrink: 1, minWidth: 0 })
      // The source's name and the place's line: one line each, cut at the end.
      const named = nodesOf(row).filter(node => node.type === 'Text' && (node.props.wrap !== undefined || Array.isArray(node.props.children)))
      expect(named.length).toBeGreaterThan(0)
      for (const text of named) expect(text.props).toMatchObject({ wrap: 'truncate-end', maxLines: 1 })
      // Every drawing no wider than the content.
      for (const svg of nodesOf(row).filter(node => node.type === 'Svg')) expect(Number(svg.props.width)).toBeLessThanOrEqual(g.CW)
    }
    // The name's tone as the list's; the count dim at the column's right edge.
    const keys = rows.find(row => textOf(row).includes('Keys'))!
    const [left] = keys.props.children as Node[]
    const [, nameBox, countBox] = left!.props.children as Node[]
    expect(nameBox?.props).toMatchObject({ flexGrow: 1, flexShrink: 1, minWidth: 0 })
    expect(nodesOf(nameBox).find(node => node.type === 'Text')?.props.dimColor).toBeUndefined()
    expect(nodesOf(countBox).find(node => node.type === 'Text')?.props).toMatchObject({ dimColor: true, tabular: true, children: '2' })
    const files = rows.find(row => textOf(row).includes('Files'))!
    expect(nodesOf((files.props.children as Node[])[0]).find(node => node.type === 'Text')?.props.dimColor).toBe(true)
    // The places: the provider in ink, the carried one red, the empty one dim; every count dim, in a Box of its own
    // that never shrinks, so a cut takes the name and never the number. On a tight pane the provider's count
    // (the `taken` number just above) is left out on the narrowest.
    const placeText = (name: string): Node => nodes.find(node => node.type === 'Text' && node.props.children === name)!
    expect(placeText('webhook.site').props).toMatchObject({ color: RED, wrap: 'truncate-end', maxLines: 1 })
    expect(placeText('GitHub').props.dimColor).toBe(true)
    const red = rows.find(row => textOf(row).includes('webhook.site'))!
    const [placeName, placeCount] = ((red.props.children as Node[])[2]!.props.children as Node[])
    expect(placeName?.props).toMatchObject({ flexShrink: 1, minWidth: 0 })
    expect(placeCount?.props).toMatchObject({ flexShrink: 0, marginLeft: 'xs' })
    expect(nodesOf(placeCount).find(node => node.type === 'Text')?.props).toMatchObject({ dimColor: true, tabular: true, children: '1' })
    const provider = rows.find(row => textOf(row).includes('Anthropic'))!
    expect(textOf((provider.props.children as Node[])[2])).toBe(g.CW < ROUTE_BARE_CW ? 'Anthropic' : 'Anthropic39')
  }
})

test('stats: sent elsewhere, high-risk and taken; red, ink and dim above 0, dim at 0', () => {
  const model = paneModel(devTask())
  expect(model.stats).toEqual({ sent: 1, high: 2, taken: 39 })
  const cells = (m: typeof model): Node[] => {
    const strip = nodesOf(paneTree(RAW, { model: m, title: '', width: 420, mode: 'light', context: null }, OPEN)).find(node => node.props.key === 'stats')!
    return strip.props.children as Node[]
  }
  const [sent, high, taken] = cells(model).map(cell => (cell.props.children as Node[]))
  for (const [cell, label] of [[sent, STAT_WORDS.sent], [high, STAT_WORDS.high], [taken, STAT_WORDS.taken]] as const) {
    expect(cell![0]!.props).toMatchObject({ size: 'title', weight: 'medium' })
    expect(cell![1]!.props).toMatchObject({ size: 'caption', dimColor: true, children: label })
  }
  expect(sent![0]!.props).toMatchObject({ color: RED, children: '1' })
  expect(high![0]!.props).toMatchObject({ children: '2' })
  expect(high![0]!.props.dimColor).toBeUndefined()
  expect(high![0]!.props.color).toBeUndefined()
  expect(taken![0]!.props).toMatchObject({ dimColor: true, children: '39' })
  // Nothing sent, nothing high: both dim, 0.
  const quiet = paneModel(taskView({ sessionId: 's', items: [item('mail', 'mail', 'ordinary', 'subject')], outbound: [{ name: 'GitHub', at: 1 }] }))
  expect(quiet.stats).toEqual({ sent: 0, high: 0, taken: 1 })
  const [qSent, qHigh] = cells(quiet).map(cell => (cell.props.children as Node[]))
  expect(qSent![0]!.props).toMatchObject({ dimColor: true, children: '0' })
  expect(qSent![0]!.props.color).toBeUndefined()
  expect(qHigh![0]!.props).toMatchObject({ dimColor: true, children: '0' })
  // A stack carried somewhere counts each member it carried, once whatever the places.
  const stack = item('meetings', 'recording', 'private', 'subject', { isStack: true, count: 5, destinations: [{ name: 'a.example', at: 1, count: 3 }, { name: 'b.example', at: 2, count: 2 }] })
  expect(paneModel(taskView({ sessionId: 's', items: [stack] })).stats?.sent).toBe(3)
  // The start shows no numbers and no map.
  const start = paneModel(taskView({ sessionId: 's', items: [], connected: [{ source: 'mail', connectors: ['gmail'] }] }))
  const startNodes = nodesOf(paneTree(RAW, { model: start, title: '', width: 420, mode: 'light', context: null }, OPEN))
  expect(startNodes.some(node => node.props.key === 'stats' || node.props.key === 'route' || node.props.key === 'all')).toBe(false)
})

test('lines that matter: sent first, then high, each drawn as the list draws a line, at most six and then `+N more`; each opens its detail card', () => {
  const highs = Array.from({ length: 7 }, (_, i) => item('calendar', 'event', 'high', 'full', { title: `High ${i}`, when: 1_000 + i }))
  const sent = item('mail', 'mail', 'ordinary', 'subject', { title: 'Carried mail', destinations: [{ name: 'a.example', at: 5 }] })
  const model = paneModel(taskView({ sessionId: 's', items: [...highs, sent, item('mail', 'mail', 'private', 'full')] }))
  expect(model.risk?.map(line => line.name)).toEqual(['Carried mail', ...model.groups[0]!.lines.filter(line => line.level === 'high').map(line => line.name)])
  const opened: string[] = []
  const on: PaneHandlers = { open: id => () => { opened.push(id) } }
  const nodes = nodesOf(paneTree(RAW, { model, title: '', width: 420, mode: 'light', context: null }, on))
  const box = nodes.find(node => node.props.key === 'risk')!
  const lines = (box.props.children as Node[]).filter(node => String(node.props.key).startsWith('risk:') && node.props.key !== 'risk:more')
  expect(lines).toHaveLength(RISK_MAX)
  // The rest: a dim `+N more` row, the count of lines left out.
  expect(nodesOf(box).find(node => node.type === 'Text' && node.props.children === `+${model.risk!.length - RISK_MAX} more`)?.props.dimColor).toBe(true)
  // Drawn as a list line: the chip, the name a plain Button, the place red at the right before any reason word.
  const first = lines[0]!
  const button = nodesOf(first).find(node => node.type === 'Button')!
  expect(button.props).toMatchObject({ plain: true, label: 'Carried mail', key: `open-risk:${sent.id}`, hover: { underline: true } })
  expect(nodesOf(first).find(node => node.type === 'Text' && node.props.children === 'a.example')?.props).toMatchObject({ color: RED })
  expect(nodesOf(lines[1]).find(node => node.type === 'Text' && node.props.children === 'Health')?.props).toMatchObject({ color: RED })
  ;(button.props.onPress as () => void)()
  expect(opened).toEqual([sent.id])
  // Collapsed: no group of the list is drawn, and `Show all` says how many there are.
  expect(nodes.some(node => String(node.props.key ?? '').startsWith('group:'))).toBe(false)
  expect(nodes.find(node => node.props.key === 'kite:all')?.props).toMatchObject({ label: `Show all ${model.stats!.taken} ›`, plain: true, dimColor: true })
  // None that matter: the rule, then `Show all` straight under it.
  const calm = paneModel(taskView({ sessionId: 's', items: [item('mail', 'mail', 'private', 'full')] }))
  expect(nodesOf(paneTree(RAW, { model: calm, title: '', width: 420, mode: 'light', context: null }, OPEN)).some(node => node.props.key === 'risk')).toBe(false)
})

test('the desktop list\'s order: header, live line, numbers, route map, rule, lines that matter, `Show all`, the groups when shown, the context line; every Svg has an alt and fits', () => {
  const model = paneModel(devTask())
  const live = RAW.Box({ key: 'live', children: null })
  for (const isExpanded of [false, true]) {
    const tree = paneTree({ ...RAW, Svg: sizedSvg(RAW.Svg!, 352) }, { model, title: 'Fix the webhook retry bug', width: 400, mode: 'auto', context: { tokens: 68_000, window: 200_000, percent: 34 }, live, isExpanded }, OPEN) as unknown as Node
    const kids = tree.props.children as (Node | null)[]
    const keys = kids.map(kid => (kid?.props.key as string | undefined) ?? (kid?.props.marginTop === 'md' && (kid.props.children as Node | undefined)?.type === 'Svg' ? 'rule' : kid?.props.flexGrow === 1 ? 'spacer' : 'other'))
    expect(keys.slice(0, 7)).toEqual(['other', 'live', 'stats', 'route', 'rule', 'risk', 'all'])
    // Under the live line's shelf (a hairline) the numbers sit `md` down, as under every rule; with no live line, `lg` under the header.
    expect(kids.find(kid => kid?.props.key === 'stats')?.props.marginTop).toBe('md')
    const bare = paneTree({ ...RAW, Svg: sizedSvg(RAW.Svg!, 352) }, { model, title: 'Fix the webhook retry bug', width: 400, mode: 'auto', context: null, isExpanded }, OPEN) as unknown as Node
    expect((bare.props.children as (Node | null)[]).find(kid => kid?.props.key === 'stats')?.props.marginTop).toBe('lg')
    expect(keys.filter(key => key.startsWith('group:'))).toHaveLength(isExpanded ? model.groups.length : 0)
    expect(keys.slice(-2)).toEqual(['spacer', 'other'])
    expect(nodesOf(kids.find(kid => kid?.props.key === 'all')).find(node => node.type === 'Button')?.props.label).toBe(isExpanded ? 'Hide' : 'Show all 39 ›')
    for (const svg of nodesOf(tree).filter(node => node.type === 'Svg')) {
      expect(String(svg.props.alt).trim().length).toBeGreaterThan(0)
      const own = svgSizeOf(String(svg.props.source))
      if (own.width !== 4096) expect(own.width!).toBeLessThanOrEqual(352)
    }
  }
})
