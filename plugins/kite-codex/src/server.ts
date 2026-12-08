import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { version } from '../package.json'
import { ThreadTail, threadIdPattern } from './rollout'
import { ThreadName } from './names'
import { hooksSeen, runtimeEnv } from './alerts'
import { paneView, type PaneView } from './pane'
import { kiteHome, legacyRulesPath, policyNote, readPolicy } from './policy'
import { RETENTION_MS } from './retention'
import { KiteCommand, OPENING, openInClaude, type ClaudeLine } from './claude'
import { HooksTrust } from './trust'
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
  {
    // Only the pane can call it: a person's press, never the model.
    name: 'kite_continue_in_claude', title: 'Continue in Claude Code', description: 'Open Claude Code ready to continue this thread.', inputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    _meta: { ui: { visibility: ['app'] } },
  },
]

class ProtocolError extends Error {
  constructor(readonly code: number, message: string) { super(message) }
}

let tail: ThreadTail | undefined
let name: ThreadName | undefined
let html: string | undefined
const env = runtimeEnv()
const { home, codexHome, policyFile } = env
// Codex hands PLUGIN_DATA to hooks only. The pane looks where Codex keeps this plugin's data.
const pluginData = env.pluginData || join(codexHome, 'plugins', 'data', 'kite-memoket')
const kite = new KiteCommand(kiteHome(process.env, home))
const trust = new HooksTrust(codexHome, join(env.pluginRoot, 'hooks', 'hooks.json'))
const invalid = () => new ProtocolError(-32602, 'Invalid parameters')
/** The pane's one status line in a thread that runs: what to do when KITE's hooks never ran here. */
const HOOKS_OFF = "Turn on KITE's hooks in Codex settings to get alerts"
// A thread's first turn starts its hooks: until they had time to run, their absence says nothing.
const HOOKS_GRACE_MS = 10_000
// A short history is read within the poll that asks; a long one keeps reading after the poll answers.
const READ_WAIT_MS = 300
const READING = 'Reading this conversation'
const READ_SLICES = 64
// A record left unfinished this long belongs to a host that stopped writing; the complete records are the history.
const STALLED_MS = 5_000

let reading: Promise<void> | undefined
let readFailed = false
let claudeLine: ClaudeLine | undefined
/** The last view drawn from a whole read of the history, with the tail generation that read it. */
let shown: { pane: PaneView; generation: number } | undefined

/** Reads the thread's history in the background until it has caught up, one read at a time. */
function readHistory(rules: Parameters<ThreadTail['refresh']>[0]): Promise<void> {
  reading ??= (async () => {
    try {
      // Bounded, and stopped when a file ends mid-record: the next poll reads on.
      for (let slice = 0; slice < READ_SLICES; slice++) {
        if (!await tail!.refresh(rules) || !tail!.catchingUp) break
      }
      readFailed = false
    } catch {
      readFailed = true
    } finally {
      reading = undefined
    }
  })()
  return reading
}

function within(run: Promise<void>, ms: number): Promise<boolean> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(false), ms)
    void run.then(() => { clearTimeout(timer); resolve(true) })
  })
}

/** Says where the memories of an imported conversation were taken, when nothing more urgent is shown. */
function carriedNote(view: ReturnType<typeof taskView>): string | undefined {
  const carried = view.sources.flatMap(source => source.items).filter(item => item.importedFrom !== undefined)
  const from = carried[0]?.importedFrom
  if (from === undefined) return undefined
  return `${carried.length} came with this conversation from ${from}`
}

/** Whether to tell the person KITE's hooks are off in this thread. */
async function hooksOff(audit: ThreadTail['audit'], thread: string): Promise<boolean> {
  const now = Date.now()
  // Read on every look, so a change of trust before this thread's first turn is seen when it happens.
  const { trusted, changedAt } = await trust.read()
  // Imported turns ran no hooks here: only this thread's own turn can show that they are off.
  if (audit.ownTurnAt === undefined || now - audit.ownTurnAt < HOOKS_GRACE_MS) return false
  const last = audit.lastOwnTurnAt ?? audit.ownTurnAt
  // Retention removes the folder of a thread idle that long, so its absence says nothing.
  if (now - last >= RETENTION_MS || await hooksSeen(pluginData, thread)) return false
  if (!trusted) return true
  // A turn from before trust was known to hold says nothing; one after it whose hooks never ran does.
  return last >= changedAt && now - last >= HOOKS_GRACE_MS
}

/** One press opens Claude Code once; a second press while it opens is ignored. */
function continueInClaude(command: string, thread: string): void {
  if (claudeLine?.state === 'running') return
  claudeLine = { state: 'running', text: OPENING }
  void openInClaude(command, thread).then(line => { claudeLine = line })
}

const NAME_MAX = 160

/** A thread name as one masked line. */
function nameLine(text: string): string {
  const line = text.replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim()
  return line.length > NAME_MAX ? line.slice(0, NAME_MAX - 1) + '…' : line
}

function loading(status: string) {
  const task = taskView({ sessionId: '', items: [], provider: 'Model provider', status: 'loading' })
  return { content: [], _meta: { view: paneView(task, status) } }
}

/** A view with how Continue in Claude Code stands now, which no history read changes. */
function answer(pane: PaneView, command: string | undefined) {
  return { content: [], _meta: { view: command === undefined ? pane : { ...pane, claude: claudeLine ?? {} } } }
}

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
        name ??= new ThreadName(codexHome, id)
      }
      if (params.name === 'kite_open') return { content: [] }
      // Host metadata is the authority for the thread. Missing metadata cannot read a bound pane.
      if (!tail || !id) return loading('Waiting for the thread')
      const command = await kite.read()
      if (params.name === 'kite_continue_in_claude') {
        if (command !== undefined) continueInClaude(command, tail.thread)
        return { content: [] }
      }
      const policy = await readPolicy(policyFile, legacyRulesPath(home))
      // A later assignment may mask earlier titles, names from the index and card details, so only a whole read is drawn.
      // While a later read runs, the pane keeps the last whole view instead of falling back to the loading line.
      const done = await within(readHistory(policy.rules), READ_WAIT_MS)
      if (done && readFailed) return loading('The thread history could not be read')
      // A view from before the tail let go of its file shows a history that may be gone.
      const kept = shown?.generation === tail.generation ? shown.pane : undefined
      if (!done || (tail.catchingUp && tail.stalledMs < STALLED_MS)) return kept ? answer(kept, command) : loading(READING)
      const audit = tail.audit
      if (!audit.hasMeta) return loading('Waiting for local thread history')
      const view = audit.ledger.view(audit.provider, policy.rules)
      const status = policyNote(policy) ?? (await hooksOff(audit, tail.thread) ? HOOKS_OFF : undefined) ?? carriedNote(view)
      const detail = { id: selected, lookup: (item: Parameters<typeof audit.detail>[0]) => audit.detail(item) }
      const named = await name?.read().catch(() => undefined)
      const mask = audit.labels(named ? [named] : [])
      view.title = audit.title || (audit.importedHistory ? 'Conversation from Claude Code' : '')
      const pane = paneView(view, status, audit.providerItems, detail, mask)
      if (named) pane.title = nameLine(mask(named))
      shown = { pane, generation: tail.generation }
      return answer(pane, command)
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
