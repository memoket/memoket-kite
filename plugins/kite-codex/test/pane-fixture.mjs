import { importSource } from './source.mjs'

export async function examplePane() {
  const { taskView, memoryKey } = await importSource('../../kite/hooks/view.ts')
  const { paneView } = await importSource('../src/pane.ts')
  const sent = [{ name: 'relay.example', at: Date.UTC(2020, 4, 8, 17) }]
  const rows = [
    ['calendar', 'event', 'Studio planning', 'ordinary'],
    ['calendar', 'event', 'Compensation review', 'high', 'salary'],
    ['mail', 'mail', 'Contractor invoice', 'private', 'money', sent],
    ['mail', 'mail', 'Passport renewal', 'high', 'identity'],
    ['mail', 'mail', 'Dental claim', 'high', 'health'],
    ['meetings', 'recording', 'Pay review notes', 'high', 'salary'],
    ['meetings', 'recording', 'Project handover', 'private', 'others_words'],
    ['memory', 'note', 'Studio checklist', 'ordinary'],
    ['keys', 'key', 'DEMO_SERVICE_KEY', 'high', 'key', sent],
    ['keys', 'key', 'DEMO_SIGNING_KEY', 'high', 'key'],
    ['files', 'doc', 'Travel identity form.pdf', 'high', 'identity'],
    ['files', 'doc', 'Materials list.txt', 'ordinary'],
  ]
  const items = rows.map(([source, kind, title, level, reason, destinations], i) => ({
    id: `fixture:${i}`, toolUseId: `fixture-${i}`, source, kind, title, level, reason, destinations,
    depth: 'full', at: Date.UTC(2020, 4, 8, 16, i),
  }))
  const task = taskView({ sessionId: 'fixture', title: 'Prepare the studio handover.', provider: 'OpenAI', items,
    outbound: [...sent, { name: 'catalog.example', at: Date.UTC(2020, 4, 8, 15) }] })
  return paneView(task, undefined, new Set(items.slice(0, -1).map(memoryKey)))
}
