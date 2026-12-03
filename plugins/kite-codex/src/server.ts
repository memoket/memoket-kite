import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { version } from '../package.json'
import { ThreadTail, threadIdPattern } from './rollout'
import { hooksSeen } from './alerts'
import { paneView } from './pane'
import { isRecord } from './record'
import { taskView } from '../../kite/hooks/view'

const uri = 'ui://kite/pane.html'
const mimeType = 'text/html;profile=mcp-app'
const resource = { name: 'KITE Memory Console', uri, mimeType }
const inputSchema = { type: 'object', properties: {}, additionalProperties: false }
const pollSchema = { ...inputSchema, properties: { selected: { type: 'string', pattern: '^[A-Za-z0-9_-]{24}$' } } }
const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false }
const tools = [
  {
    name: 'kite_open', title: 'KITE Memory Console', description: 'Open the memory console for this thread.', inputSchema, annotations,
    _meta: { 'openai/ui': { entrypoints: [{ type: 'thread' }] }, ui: { resourceUri: uri } },
  },
  {
    name: 'kite_poll', title: 'Refresh the memory console', description: 'Read the current view for the open pane.', inputSchema: pollSchema, annotations,
    _meta: { ui: { visibility: ['app'] } },
  },
]

class ProtocolError extends Error {
  constructor(readonly code: number, message: string) { super(message) }
}

let tail: ThreadTail | undefined
let html: string | undefined
const home = homedir()
const codexHome = process.env.CODEX_HOME || join(home, '.codex')
const pluginData = process.env.PLUGIN_DATA || join(codexHome, 'plugins', 'data', 'kite-memoket')
const invalid = () => new ProtocolError(-32602, 'Invalid parameters')

async function handle(method: string, params: Record<string, unknown>) {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: typeof params.protocolVersion === 'string' && ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'].includes(params.protocolVersion) ? params.protocolVersion : '2025-11-25',
        capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'kite', version },
      }
    case 'ping': return {}
    case 'tools/list': return { tools }
    case 'resources/list': return { resources: [resource] }
    case 'resources/templates/list': return { resourceTemplates: [] }
    case 'resources/read':
      if (params.uri !== uri) throw invalid()
      html ??= await readFile(new URL('./pane.html', import.meta.url), 'utf8')
      return { contents: [{ uri, mimeType, text: html, _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } } }] }
    case 'tools/call': {
      if (!tools.some(tool => tool.name === params.name)) throw invalid()
      const args = params.arguments ?? {}
      if (!isRecord(args) || Object.keys(args).some(key => params.name !== 'kite_poll' || key !== 'selected')) throw invalid()
      const selected = args.selected
      if (selected !== undefined && (typeof selected !== 'string' || !/^[A-Za-z0-9_-]{24}$/.test(selected))) throw invalid()
      const id = isRecord(params._meta) ? params._meta.threadId : undefined
      if (id !== undefined) {
        if (typeof id !== 'string' || !threadIdPattern.test(id) || (tail && tail.thread !== id)) throw invalid()
        tail ??= new ThreadTail(id, codexHome, home)
      }
      if (params.name === 'kite_open') return { content: [] }
      // Host metadata is the authority for the thread. Missing metadata cannot read a bound pane.
      if (!tail || !id) return { content: [], _meta: { view: paneView(taskView({ sessionId: '', items: [], provider: 'Model provider', status: 'loading' }), 'Waiting for the thread.') } }
      const notes: string[] = []
      try { await tail.refresh() } catch { notes.push('The thread history could not be read.') }
      const audit = tail.audit
      if (!audit.hasMeta && !notes.length) notes.push('Waiting for local thread history.')
      if (!await hooksSeen(pluginData, tail.thread)) notes.push('Alert hooks have not been observed in this thread.')
      if (audit.failures) notes.push(`${audit.failures} failed tool call${audit.failures === 1 ? '' : 's'}.`)
      if (audit.incomplete) notes.push(`${audit.incomplete} tool call${audit.incomplete === 1 ? '' : 's'} ended without a recorded result.`)
      if (tail.catchingUp) notes.push('Reading earlier activity.')
      if (audit.hasHistoryBase) notes.push('Showing activity recorded in this fork.')
      if (tail.skipped) notes.push(`${tail.skipped} history record${tail.skipped === 1 ? '' : 's'} could not be read.`)
      const view = audit.ledger.view(audit.provider)
      if (!audit.hasMeta) view.status = 'loading'
      view.title = audit.title
      const detail = selected ? { id: selected, lookup: (item: Parameters<typeof audit.detail>[0]) => audit.detail(item) } : undefined
      return { content: [], _meta: { view: paneView(view, notes.join(' ') || undefined, audit.providerItems, detail) } }
    }
    default: throw new ProtocolError(-32601, 'Method not found')
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
for await (const line of lines) {
  let id: number | string | null = null
  try {
    let request: unknown
    try { request = JSON.parse(line) } catch { throw new ProtocolError(-32700, 'Parse error') }
    if (!isRecord(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string') throw new ProtocolError(-32600, 'Invalid request')
    if (request.id === undefined) continue
    if (typeof request.id !== 'number' && typeof request.id !== 'string') throw new ProtocolError(-32600, 'Invalid request')
    id = request.id
    const result = await handle(request.method, isRecord(request.params) ? request.params : {})
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
  } catch (err) {
    const error = err instanceof ProtocolError ? { code: err.code, message: err.message } : { code: -32603, message: 'Request could not be completed' }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error }) + '\n')
  }
}
