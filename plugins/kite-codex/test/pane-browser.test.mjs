import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { examplePane } from './pane-fixture.mjs'

const chrome = process.env.KITE_HEADLESS_CHROME

// This host speaks the same public app bridge as the desktop. It supplies only fictional views.
function host(resource, view) {
  const frame = document.querySelector('iframe')
  const problems = new Set()
  let stage = 'loading'
  let polls = 0
  function check(ok, name) { if (!ok) problems.add(name) }
  function luminance(color) {
    const channels = color.match(/\d+/g).slice(0, 3).map(value => Number(value) / 255)
      .map(n => n <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4)
    return channels[0] * .2126 + channels[1] * .7152 + channels[2] * .0722
  }
  function contrast(el, doc) {
    const ink = luminance(getComputedStyle(el).color)
    const ground = luminance(getComputedStyle(doc.body).backgroundColor)
    return (Math.max(ink, ground) + .05) / (Math.min(ink, ground) + .05)
  }
  const history = 'Waiting for local thread history'
  const note = 'redacted sample\n' + 'long-segment'.repeat(22)
  let theme = 'light'
  addEventListener('message', event => {
    if (event.source !== frame.contentWindow) return
    const { id, method, params } = event.data
    const reply = result => frame.contentWindow.postMessage({ jsonrpc: '2.0', id, result }, '*')
    if (method === 'ui/initialize') reply({ protocolVersion: params.protocolVersion, hostContext: { theme } })
    if (method !== 'tools/call' || params.name !== 'kite_poll') return
    polls++
    let next = structuredClone(view)
    if (stage === 'loading' || stage === 'empty') {
      next = { ...next, cards: [], availability: stage === 'loading' ? history : undefined,
        model: { groups: [], reach: ['files'], state: stage === 'loading' ? 'loading' : 'start' } }
    }
    const selected = next.cards.find(card => card.item.id === params.arguments.selected)
    if (selected) selected.preview = { fields: [], text: note }
    reply({ content: [], _meta: { view: next } })
  })
  const tick = setInterval(() => {
    const doc = frame.contentDocument
    if (!polls || !doc || doc.getElementById('startup')) return
    if (stage === 'loading') {
      check(doc.body.innerText.includes(history), 'missing history status')
      check(!doc.body.innerText.includes('Nothing taken yet'), 'unobserved history shown as empty')
      stage = 'empty'
    } else if (stage === 'empty' && doc.body.innerText.includes('Nothing taken yet')) {
      check(doc.body.innerText.includes('Files'), 'verified empty source list')
      stage = 'list'
    } else if (stage === 'list' && doc.querySelector('[data-action="kite:all"]')) {
      const button = doc.querySelector('[data-action="kite:all"]')
      check(contrast(button, doc) >= 4.5, 'light muted text contrast')
      theme = 'dark'
      frame.contentWindow.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { theme } }, '*')
      stage = 'dark'
    } else if (stage === 'dark' && doc.documentElement.style.colorScheme === 'dark') {
      const risk = [...doc.querySelectorAll('span')].find(span => span.textContent === 'Salary')
      check(contrast(risk, doc) >= 4.5, 'dark alert text contrast')
      const invoice = [...doc.querySelectorAll('button')].find(button => button.textContent === 'Contractor invoice')
      invoice.focus()
      invoice.click()
      stage = 'detail'
    } else if (stage === 'detail' && doc.body.textContent.includes(note)) {
      check(doc.documentElement.scrollWidth === doc.documentElement.clientWidth, 'unbroken preview overflows viewport')
      check(doc.body.innerText.includes(note), 'preview line breaks lost')
      doc.querySelector('[data-action="kite:close"]').click()
      check(doc.activeElement.textContent === 'Contractor invoice', 'return focus')
      document.querySelector('output').textContent = JSON.stringify([...problems])
      clearInterval(tick)
    }
  }, 50)
  frame.srcdoc = resource
}

test('the desktop widget distinguishes unavailable history and keeps detail text readable', { skip: !chrome && 'Set KITE_HEADLESS_CHROME to run the browser checks' }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kite-pane-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const html = await readFile(new URL('../dist/pane.html', import.meta.url), 'utf8')
  const literal = value => JSON.stringify(value).replaceAll('<', '\\u003c')
  const page = join(dir, 'pane.html')
  await writeFile(page, `<!doctype html><iframe style="width:420px;height:700px;border:0"></iframe><output>pending</output>
<script>(${host})(${literal(html)}, ${literal(await examplePane())})</script>`)
  // Chrome on macOS aborts in single-process mode, so the browser keeps its usual processes.
  const result = spawnSync(chrome, ['--headless', '--no-sandbox', '--disable-gpu',
    '--disable-software-rasterizer', '--disable-background-networking', '--disable-component-update', '--disable-sync',
    '--no-first-run', '--disable-crash-reporter', '--host-resolver-rules=MAP * ~NOTFOUND', '--disable-dev-shm-usage',
    '--user-data-dir=' + join(dir, 'profile'), '--virtual-time-budget=12000', '--dump-dom', pathToFileURL(page).href],
  { encoding: 'utf8', timeout: 25000, maxBuffer: 3 * 1024 * 1024 })
  assert.equal(result.status, 0, result.error?.message ?? result.stderr)
  assert.equal(result.stdout.match(/<output>([^<]+)<\/output>/)?.[1], '[]')
})
