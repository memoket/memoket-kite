import { render } from './pane-dom'
import { version } from '../package.json'
import type { PaneView } from './pane'
import type { Theme } from '../../kite/hooks/ui/pictograms'

const main = document.querySelector('main')!
const preference = matchMedia('(prefers-color-scheme: dark)')
let view: PaneView | undefined
let signature = ''
let selected: string | undefined
let expanded = false
let placesOpen = false
let returnFocus = ''
let listScroll = 0
let hostTheme: Theme | undefined
let ready = false
let sequence = 0
let pending: { id: number; method: string; tool?: string; at: number } | undefined
// While the server says it is still reading, or has not answered yet, a slow answer is not a missing one.
const PATIENCE_MS = 5000
const READING_PATIENCE_MS = 20_000
let answered = false
let lastWidth = 0

function focusAction(action?: string) {
  if (action) main.querySelector<HTMLButtonElement>(`[data-action="${CSS.escape(action)}"]`)?.focus({ preventScroll: true })
}
function draw(action?: string) {
  if (!view) return
  const focused = action ?? (document.activeElement as HTMLElement)?.dataset.action
  main.replaceChildren(render(view, selected, expanded, hostTheme ?? (preference.matches ? 'dark' : 'light'), select, toggle, placesOpen, togglePlaces, continueInClaude))
  focusAction(focused)
}
function select(id?: string) {
  if (!selected) {
    returnFocus = (document.activeElement as HTMLElement)?.dataset.action ?? ''
    listScroll = window.scrollY
  }
  selected = id
  draw(id ? 'kite:close' : returnFocus)
  window.scrollTo(0, id ? 0 : listScroll)
  update()
}
function toggle() {
  expanded = !expanded
  draw('kite:all')
}
function togglePlaces() {
  placesOpen = !placesOpen
  draw('kite:places')
}
function continueInClaude() {
  if (ready) request('tools/call', { name: 'kite_continue_in_claude', arguments: {} })
}
function context(value: { theme?: string } | undefined) {
  if ((value?.theme === 'dark' || value?.theme === 'light') && value.theme !== hostTheme) {
    hostTheme = value.theme
    draw()
  }
}
function unavailable() {
  const message = 'Live audit unavailable. Waiting for the desktop app.'
  if (view) {
    if (view.availability !== message) { view = { ...view, availability: message }; signature = ''; draw() }
  } else {
    const startup = document.querySelector('#startup')
    if (startup) startup.textContent = message
  }
}
function request(method: string, params: { name?: string; [field: string]: unknown }) {
  pending = { id: ++sequence, method, tool: params.name, at: Date.now() }
  parent.postMessage({ jsonrpc: '2.0', id: sequence, method, params }, '*')
}
function update() {
  const patience = !answered || view?.model.state === 'loading' ? READING_PATIENCE_MS : PATIENCE_MS
  if (pending && Date.now() - pending.at < patience) return
  if (pending) unavailable()
  if (!ready) request('ui/initialize', { appInfo: { name: 'KITE Memory Console', version }, appCapabilities: {}, protocolVersion: '2026-01-26' })
  else if (!document.hidden) request('tools/call', { name: 'kite_poll', arguments: selected ? { selected } : {} })
}
window.addEventListener('message', event => {
  if (event.source !== parent || event.data?.jsonrpc !== '2.0') return
  const data = event.data
  if (data.method === 'ui/notifications/host-context-changed') { context(data.params); return }
  if (!pending || data.id !== pending.id) return
  const method = pending.method
  const tool = pending.tool
  pending = undefined
  if (data.error || !data.result || data.result.isError) { unavailable(); return }
  // The press answers at once; how it went comes with the next poll.
  if (tool === 'kite_continue_in_claude') { update(); return }
  if (method === 'ui/initialize') {
    context(data.result.hostContext)
    parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} }, '*')
    ready = true
    update()
    return
  }
  const next = data.result._meta?.view as PaneView | undefined
  if (!next?.model || !Array.isArray(next.cards)) { unavailable(); return }
  answered = true
  const json = JSON.stringify(next)
  if (json === signature) return
  view = next
  signature = json
  draw()
})
preference.addEventListener('change', () => draw())
window.addEventListener('resize', () => {
  if (document.documentElement.clientWidth === lastWidth) return
  lastWidth = document.documentElement.clientWidth
  draw()
})
window.addEventListener('keydown', e => { if (e.key === 'Escape' && selected) select() })
document.addEventListener('visibilitychange', () => { if (!document.hidden) update() })
update()
const timer = window.setInterval(update, 1000)
window.addEventListener('pagehide', () => window.clearInterval(timer), { once: true })
