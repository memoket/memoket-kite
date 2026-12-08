import test from 'node:test'
import assert from 'node:assert/strict'
import { importSource } from './source.mjs'
import { examplePane } from './pane-fixture.mjs'

const { taskView, memoryKey } = await importSource('../../kite/hooks/view.ts')
const { paneView } = await importSource('../src/pane.ts')

test('app projection excludes transcript evidence, masks displayed labels and keeps card selection stable', () => {
  const hidden = ['fictional', 'private', 'value'].join('-')
  const item = { id: hidden, title: `password=${hidden}`, kind: 'key', source: 'keys', level: 'high', reason: 'key', depth: 'full',
    pointer: hidden, transcriptPath: hidden, ref: hidden, who: [hidden], toolUseId: hidden, connector: 'Bash' }
  const task = taskView({ sessionId: hidden, title: `Prepare password=${hidden}`, items: [item], provider: 'OpenAI' })
  const view = paneView(task, undefined, new Set([memoryKey(item)]))
  const json = JSON.stringify(view)
  assert.ok(!json.includes(hidden))
  assert.equal(view.model.risk[0].id, view.cards[0].item.id)
  assert.equal(view.cards[0].caption, 'Value hidden')
  assert.equal(paneView(task).cards[0].item.id, view.cards[0].item.id)
})

test('nested-only reads count as taken and have no provider route', () => {
  const item = { id: 'call:0', title: 'Workshop agenda', kind: 'doc', source: 'files', level: 'ordinary', depth: 'full', toolUseId: 'call' }
  const task = taskView({ sessionId: 'sample', items: [item], provider: 'OpenAI' })
  const view = paneView(task, undefined, new Set())
  assert.equal(view.model.stats.taken, 1)
  assert.equal(view.model.delivery.count, 0)
  assert.equal(view.model.route.rows[0].place.count, 0)
  assert.deepEqual(view.model.route.lines, [])
  assert.equal(view.cards[0].reachedProvider, false)
})

test('places sent nothing cross the app boundary as masked names only, folded under the route map', () => {
  const hidden = ['fictional', 'host', 'token'].join('-')
  const item = { id: 'call:0', title: 'Workshop agenda', kind: 'doc', source: 'files', level: 'ordinary', depth: 'full', toolUseId: 'call' }
  const task = taskView({ sessionId: 'idle', items: [item], provider: 'OpenAI', outbound: [{ name: 'GitHub', at: 2 }, { name: `password=${hidden}`, at: 1 }] })
  const view = paneView(task)
  assert.deepEqual(view.model.route.rows.map(row => row.place?.name).filter(Boolean), ['OpenAI'])
  assert.equal(view.model.route.idle.length, 2)
  assert.equal(view.model.route.idle[0], 'GitHub')
  assert.ok(!JSON.stringify(view).includes(hidden))
})

test('fictional closing view includes the full risk list, grouped cards and observed destinations', async () => {
  const view = await examplePane()
  assert.deepEqual(view.model.stats, { sent: 2, high: 7, taken: 12 })
  assert.equal(view.model.risk.length, 8)
  assert.equal(view.model.delivery.count, 11)
  assert.equal(view.model.route.rows.find(row => row.place?.tone === 'red').place.name, 'relay.example')
  assert.equal(view.cards.length, 12)
})

test('one open card receives its masked preview and a key never exposes its value', () => {
  const items = ['doc', 'key'].map((kind, index) => ({
    id: `record:${index}`, title: 'Sample', kind, source: kind === 'doc' ? 'files' : 'keys',
    level: kind === 'doc' ? 'ordinary' : 'high', depth: 'full', toolUseId: `record-${index}`,
  }))
  const task = taskView({ sessionId: 'preview', items })
  const initial = paneView(task)
  const [doc, key] = ['doc', 'key'].map(kind => initial.cards.find(card => card.item.kind === kind))
  const hidden = ['fictional', 'assigned', 'value'].join('-')
  const lookup = () => ({ fields: [{ name: 'Subject', value: 'Fictional mail' }], text: `password=${hidden}` })
  const open = paneView(task, undefined, undefined, { id: doc.item.id, lookup })
  assert.equal(open.cards.filter(card => card.preview).length, 1)
  assert.equal(open.cards.find(card => card.preview).preview.fields[0].value, 'Fictional mail')
  assert.ok(!JSON.stringify(open).includes(hidden))
  const openedKey = paneView(task, undefined, undefined, { id: key.item.id, lookup })
  assert.ok(openedKey.cards.every(card => !card.preview))
})

test('a card says whether a preview will come, so its open detail reads as loading until it does', () => {
  const items = ['doc', 'key', 'event'].map((kind, index) => ({
    id: `record:${index}`, title: 'Sample', kind, source: kind === 'key' ? 'keys' : 'files', level: 'ordinary', depth: 'full', toolUseId: `record-${index}`,
  }))
  const task = taskView({ sessionId: 'preview', items })
  const lookup = item => item.kind === 'event' ? undefined : { fields: [{ name: 'Subject', value: 'Fictional note' }] }
  const kinds = view => Object.fromEntries(view.cards.map(card => [card.item.kind, [!!card.previewable, !!card.preview]]))
  const closed = paneView(task, undefined, undefined, { lookup })
  assert.deepEqual(kinds(closed), { doc: [true, false], key: [false, false], event: [false, false] })
  const doc = closed.cards.find(card => card.item.kind === 'doc')
  assert.deepEqual(kinds(paneView(task, undefined, undefined, { id: doc.item.id, lookup })), { doc: [false, true], key: [false, false], event: [false, false] })
})
