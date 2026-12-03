import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { open, readdir, realpath } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { Call, Ctx } from '../../kite/hooks/model'
import { createTaskLedger, type CallTake } from '../../kite/hooks/task'
import { carries, contentShingles } from '../../kite/hooks/carry'
import { findSecrets, fingerprint, knownInputFingerprints } from '../../kite/hooks/secrets'
import { itemDetail, taskTitleOf, type ItemDetail } from '../../kite/hooks/items'
import { memoryKey, type TaskItem } from '../../kite/hooks/view'
import { assessCall, normalizeCall } from './adapter'
import { readProvider } from './provider'
import { MAX_RECORD_BYTES } from './limits'
import { record, type Fields as Wire } from './record'

const uuid = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}'
export const threadIdPattern = new RegExp(`^${uuid}$`, 'i')
const rolloutName = new RegExp(`^rollout-(\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2})-(${uuid})(?:_(${uuid}))?\\.jsonl$`, 'i')
const utf8 = new TextDecoder('utf-8', { fatal: true })
const MAX_PREVIEW_BYTES = 4 * 1024 * 1024
const MAX_PREVIEWS = 2000
const BYTES_PER_POLL = 8 * 1024 * 1024
const REWRITE_PROBE_BYTES = 256

const string = (value: unknown): string => typeof value === 'string' ? value : ''

function localPath(value: unknown): string | undefined {
  const path = string(value)
  if (path.startsWith('file:')) {
    try { return fileURLToPath(path) } catch { return undefined }
  }
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path) ? path : undefined
}

function textParts(output: unknown): string {
  return Array.isArray(output) ? output.filter(p => p?.type === 'input_text' || p?.type === 'text').map(p => string(p.text)).join('\n') : string(output)
}

function commandText(args: unknown): string {
  if (!Array.isArray(args) || !args.every(v => typeof v === 'string')) return ''
  const shellFlag = args.findIndex(arg => /^-[a-z]*c$/.test(arg))
  if (shellFlag > 0 && /(?:^|\/)(?:ba|da|z|k)?sh$/.test(args[0])) return args[shellFlag + 1] ?? ''
  return args.map(arg => /^[\w+./:@=-]+$/.test(arg) ? arg : "'" + arg.replaceAll("'", "'\\''") + "'").join(' ')
}

function mcpName(server: unknown, name: unknown, appName?: unknown): string {
  const tool = string(name)
  if (!tool || !string(server)) return ''
  if (tool.startsWith('mcp__')) return tool
  if (server === 'codex_apps' && !tool.includes('__') && appName) {
    const connector = string(appName).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
    if (connector) return `mcp__codex_apps__${connector}__${tool.replace(new RegExp('^' + connector + '_'), '')}`
  }
  return `mcp__${server}__${tool}`
}

function toolsName(p: Wire): string {
  const name = string(p.name)
  if (!name || name.startsWith('mcp__')) return name
  return string(p.namespace).startsWith('mcp__') ? `${p.namespace}__${name}` : name
}

function inputOf(input: unknown): Wire {
  if (typeof input !== 'string') return record(input)
  try { return record(JSON.parse(input)) } catch { return {} }
}

function failed(item: Wire): boolean {
  return item.status === 'failed' || item.status === 'declined' || record(item.result).isError === true || item.error != null
}

type Observation = { call: Call; cwd?: string; contextLabel?: string; delivery?: boolean }

function web(action: Wire, id: string): Observation[] {
  if (action.type === 'search') {
    const queries = [...new Set([action.query, ...(Array.isArray(action.queries) ? action.queries : [])].filter(q => typeof q === 'string' && q))]
    return queries.map((query, i) => ({ call: normalizeCall('WebSearch', { query }, undefined, i ? id + '-' + i : id) }))
  }
  if (action.type === 'open_page' || action.type === 'find_in_page') {
    const calls = [{ call: normalizeCall('WebFetch', { url: action.url }, undefined, id) }]
    if (action.type === 'find_in_page' && typeof action.pattern === 'string') calls.push({ call: normalizeCall('WebSearch', { query: action.pattern }, undefined, id + '-find') })
    return calls
  }
  return []
}

function completed(item: Wire): Observation[] {
  const id = string(item.id)
  if (!id) return []
  if (item.type === 'CommandExecution') {
    const command = commandText(item.command)
    if (!command) return []
    return [{ call: normalizeCall('Bash', { command }, item.aggregated_output, id, failed(item) || !!item.exit_code), cwd: localPath(item.cwd) }]
  }
  if (item.type === 'McpToolCall') {
    const tool = mcpName(item.server, item.tool, item.appName)
    if (!tool || item.server === 'kite') return []
    const fields = record(item.result)
    const result = item.result ? { content: fields.content, structuredContent: fields.structuredContent } : undefined
    const call = normalizeCall(tool, item.arguments, result, id, failed(item))
    if (typeof item.readOnlyHint === 'boolean') call.isReadOnly = item.readOnlyHint
    return [{ call }]
  }
  if (item.type === 'ImageView') return [{ call: normalizeCall('view_image', { path: localPath(item.path) }, '[image]', id) }]
  if (item.type === 'WebSearch') return web(record(item.action), id)
  if (item.type === 'FileChange') {
    return Object.keys(record(item.changes)).map((path, i) => ({
      call: normalizeCall('Write', { file_path: path }, undefined, i ? id + '-' + i : id, failed(item)),
    }))
  }
  return []
}

const injections: Record<string, { label: string; source: string }> = {
  'memories.instructions': { label: 'Memory summary', source: 'harness' },
  'agents_md.instructions': { label: 'AGENTS.md', source: 'agents_md' },
  'skills.selected_skill_instructions': { label: 'Selected skill', source: 'skills' },
  'skills.catalog': { label: 'Skills catalog', source: 'skills' },
}

function contextReads(p: Wire, id: string, home: string, cwd: string): Observation[] {
  const meta = record(p.internal_chat_message_metadata_passthrough)
  const kinds = meta.content_item_kinds
  const metadata = Array.isArray(meta.content_item_metadata) ? meta.content_item_metadata : []
  if (!Array.isArray(p.content) || !Array.isArray(kinds) || (p.role !== 'user' && p.role !== 'developer')) return []
  return p.content.flatMap((part, index) => {
    const kind = kinds[index]
    if (typeof kind !== 'string' || !Object.hasOwn(injections, kind)) return []
    const { label, source } = injections[kind]
    const attribution = record(metadata[index])
    const provenance = record(attribution.provenance)
    // Older history can keep the kind alone or identify a tool by its namespace.
    if (attribution.provenance == null) {
      if (typeof attribution.source_tool_namespace === 'string') return []
    } else if (provenance.hook === true || (provenance.type !== source && provenance.type !== 'unknown' && provenance.type !== 'user_configured')) return []
    const text = string(part?.text)
    if (!text.trim()) return []
    // The classifier uses the source path to select its rules. No file is opened.
    const path = kind === 'agents_md.instructions' ? join(cwd, 'AGENTS.md') : join(home, '.codex', 'memories', label + '.md')
    return [{ call: normalizeCall('Read', { file_path: path }, text, id + '-part-' + index), contextLabel: label, delivery: true }]
  })
}

type Pending = { tool: string; input: Wire; cwd?: string }
const MAX_TRACKED_CALLS = 20_000

function remember<K, V>(map: Map<K, V>, key: K, value: V) {
  map.set(key, value)
  if (map.size > MAX_TRACKED_CALLS) map.delete(map.keys().next().value!)
}

// Result text stays local to a line. Only shared classifier evidence is needed by later sends.
export class RolloutAudit {
  readonly providerItems = new Set<string>()
  readonly ledger: ReturnType<typeof createTaskLedger>
  readonly ctx: Ctx
  private pending = new Map<string, Pending>()
  private seen = new Map<string, true>()
  private candidates = new Map<string, NonNullable<CallTake['evidence']>>()
  private providerByCall = new Map<string, string[]>()
  private details = new Map<string, { detail: ItemDetail; bytes: number }>()
  private detailBytes = 0
  private position = 0
  provider = 'OpenAI'
  title = ''
  failures = 0
  incomplete = 0
  hasHistoryBase = false
  hasMeta = false

  constructor(readonly thread: string, readonly codexHome: string, home: string) {
    this.ledger = createTaskLedger(thread)
    this.ctx = { home, cwd: process.cwd(), repoOf: () => undefined, salt: randomBytes(24).toString('hex') }
  }

  private async take(observation: Observation, at: number) {
    const { call, cwd, delivery, contextLabel } = observation
    const id = call.id!
    const repeated = this.seen.has(id)
    if (repeated && (!delivery || !call.resultText || !this.providerByCall.has(id))) return
    const ctx = { ...this.ctx, cwd: cwd ?? this.ctx.cwd }
    const take = await assessCall(call, ctx, at, this.provider)
    if (call.isError) {
      // A failed shell can name an unreadable target in stderr. Only actual returned key material proves a read.
      take.items = take.items.filter(item => item.source === 'keys' && take.evidence?.get(item.id)?.some(part => part.prints?.length))
      const kept = new Set(take.items.map(item => item.id))
      for (const key of take.evidence?.keys() ?? []) if (!kept.has(key)) take.evidence?.delete(key)
    }
    if (repeated) {
      // A direct tool can print a smaller result than its local completion. Only returned members travelled.
      const taken = new Set(this.providerByCall.get(id))
      for (const item of take.items.flatMap(item => item.members ?? [item])) {
        const key = memoryKey(item)
        if (taken.has(key)) this.providerItems.add(key)
      }
      return
    }
    remember(this.seen, id, true)
    if (call.isError) this.failures++
    for (const item of take.items) {
      if (contextLabel && item.source !== 'keys') {
        item.title = contextLabel
        item.titleFrom = 'field'
        item.connector = 'Context'
        item.loadedAtStart = true
        item.ref = 'context:/' + contextLabel
        item.origin = { label: 'Context' }
      }
    }
    if (!contextLabel && call.resultText) {
      for (const item of take.items.flatMap(item => item.members ?? [item])) {
        const detail = itemDetail(item, call.resultText, undefined, ctx.home)
        if (!detail.fields.length && !detail.text && !detail.caption) continue
        const bytes = Buffer.byteLength(JSON.stringify(detail))
        const key = memoryKey(item)
        this.detailBytes -= this.details.get(key)?.bytes ?? 0
        this.details.delete(key)
        this.details.set(key, { detail, bytes })
        this.detailBytes += bytes
      }
      // Recent masked previews have a separate bound from the task's long-lived counts and matched sends.
      while (this.detailBytes > MAX_PREVIEW_BYTES || this.details.size > MAX_PREVIEWS) {
        const key = this.details.keys().next().value!
        this.detailBytes -= this.details.get(key)!.bytes
        this.details.delete(key)
      }
    }
    if (take.started) take.started.order = this.position
    if (take.finished) take.finished.order = this.position
    this.ledger.add(take)
    const keys = take.items.flatMap(item => [item, ...(item.members ?? [])].map(memoryKey))
    if (keys.length) remember(this.providerByCall, id, keys)
    if (delivery) this.markCall(id)
    else if (take.evidence?.size) remember(this.candidates, id, take.evidence)
  }

  detail(item: TaskItem): ItemDetail | undefined {
    return this.details.get(memoryKey(item))?.detail
  }

  private markCall(id: string) {
    for (const key of this.providerByCall.get(id) ?? []) this.providerItems.add(key)
    this.candidates.delete(id)
  }

  private async printed(text: string) {
    if (!text || !this.candidates.size) return
    const secrets = await Promise.all(findSecrets(text).map(value => fingerprint(value, this.ctx.salt)))
    const known = await knownInputFingerprints(text, this.ctx.salt)
    const payload = { name: this.provider, parts: [text], hashes: contentShingles(text), keyPrints: new Set([...secrets, ...known]) }
    for (const [id, evidence] of this.candidates) {
      let all = true
      for (const parts of evidence.values()) {
        for (const part of parts) {
          const key = memoryKey(part.member)
          if (carries(part.member, part.hashes, part.prints, payload)) {
            this.providerItems.add(key)
          }
          if (!this.providerItems.has(key)) all = false
        }
      }
      if (all) this.candidates.delete(id)
    }
  }

  async line(line: Wire): Promise<void> {
    const p = record(line.payload)
    const at = Date.parse(string(line.timestamp)) || 0
    this.position++
    if (line.type === 'session_meta') {
      this.hasMeta = p.id === this.thread
      if (!this.hasMeta) throw new Error('Thread mismatch')
      this.hasHistoryBase = !!p.history_base
      this.ctx.cwd = localPath(p.cwd) ?? this.ctx.cwd
      this.ctx.cwdRepo = this.ctx.cwd
      this.provider = await readProvider(this.codexHome, string(p.model_provider) || undefined)
      return
    }
    // A matching filename alone is insufficient to bind private thread data.
    if (!this.hasMeta) return
    if (line.type === 'turn_context') {
      this.ctx.cwd = localPath(p.cwd) ?? this.ctx.cwd
      return
    }
    const id = string(p.call_id) || string(p.id) || 'line-' + this.position
    let observations: Observation[] = []
    if (line.type === 'event_msg') {
      if (['task_complete', 'turn_complete', 'turn_aborted'].includes(string(p.type))) {
        for (const [callId, request] of this.pending) {
          if (request.tool !== 'exec' && request.tool !== 'wait' && !this.seen.has(callId)) this.incomplete++
        }
        this.pending.clear()
      }
      if (p.type === 'user_message' && !this.title) this.title = taskTitleOf(string(p.message)) ?? ''
      if (p.type === 'item_completed') {
        const item = record(p.item)
        if (item.type === 'UserMessage' && !this.title) this.title = taskTitleOf(textParts(item.content)) ?? ''
        observations = completed(item)
      }
      if (p.type === 'mcp_tool_call_end') observations = completed({
        type: 'McpToolCall', id, ...record(p.invocation), appName: p.app_name, result: record(p.result).Ok, error: record(p.result).Err, readOnlyHint: p.read_only_hint,
      })
      if (p.type === 'web_search_end') observations = web(record(p.action), id)
    } else if (line.type === 'response_item') {
      if (p.type === 'function_call' || p.type === 'custom_tool_call' || p.type === 'local_shell_call') {
        const tool = p.type === 'local_shell_call' ? 'Bash' : toolsName(p)
        if (!tool) return
        const action = record(p.action)
        const input: Wire = p.type === 'local_shell_call' ? { command: commandText(action.command) }
          : p.type === 'custom_tool_call' ? { command: p.input } : inputOf(p.arguments)
        remember(this.pending, id, { tool, input: tool === 'exec' || tool === 'wait' ? {} : input, cwd: localPath(input.workdir ?? action.working_directory) })
      } else if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
        const request = this.pending.get(id)
        this.pending.delete(id)
        const hasImage = request?.tool === 'view_image' && Array.isArray(p.output) && p.output.some(part => part?.type === 'input_image')
        const text = textParts(p.output) || (hasImage ? '[image]' : '')
        const limit = record(line.metadata).fallback_token_limit_override
        // A byte bound is conservative for a token budget. Large outputs may be trimmed again by the harness.
        const delivery = typeof limit !== 'number' || Buffer.byteLength(text) <= limit
        if (request?.tool === 'exec' || request?.tool === 'wait') {
          if (delivery) await this.printed(text)
        } else if (request && !request.tool.startsWith('mcp__kite__')) {
          const error = /^Process exited with code [1-9]/m.test(text) || /^tool call error:/i.test(text)
          observations.push({ call: normalizeCall(request.tool, request.input, text, id, error), cwd: request.cwd, delivery })
        }
      } else if (p.type === 'web_search_call' && !failed(p)) observations = web(record(p.action), id)
      else if (p.type === 'message') observations = contextReads(p, id, this.ctx.home, this.ctx.cwd)
    }
    for (const observation of observations) await this.take(observation, at)
  }
}

async function entries(dir: string) {
  return readdir(dir, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return []
    throw err
  })
}

async function dateParts(dir: string, pattern: RegExp): Promise<string[]> {
  return (await entries(dir)).filter(e => e.isDirectory() && pattern.test(e.name)).map(e => e.name).sort().reverse()
}

async function findRollout(sessions: string, thread: string): Promise<string | undefined> {
  // A revert can leave the original on disk. Follow the newest date, then timestamp and rollout UUID.
  for (const y of await dateParts(sessions, /^\d{4}$/)) {
    const year = join(sessions, y)
    for (const m of await dateParts(year, /^\d{2}$/)) {
      const month = join(year, m)
      for (const d of await dateParts(month, /^\d{2}$/)) {
        const dir = join(month, d)
        let latest: { key: string; name: string } | undefined
        for (const entry of await entries(dir)) {
          if (!entry.isFile()) continue
          const match = rolloutName.exec(entry.name)
          if (match?.[2]?.toLowerCase() !== thread.toLowerCase()) continue
          const key = match[1] + (match[3] ?? match[2]).toLowerCase()
          if (!latest || key > latest.key) latest = { key, name: entry.name }
        }
        if (latest) return join(dir, latest.name)
      }
    }
  }
}

export class ThreadTail {
  audit: RolloutAudit
  private path?: string
  private identity?: string
  private offset = 0
  private prefix = Buffer.alloc(0)
  private boundary = Buffer.alloc(0)
  private partial: Buffer[] = []
  private partialBytes = 0
  private skipping = false
  private nextSearch = 0
  private lastOrdinal = -1
  skipped = 0
  catchingUp = false
  constructor(readonly thread: string, readonly codexHome: string, readonly home: string) {
    if (!threadIdPattern.test(thread)) throw new Error('Invalid thread identifier')
    this.audit = new RolloutAudit(thread, codexHome, home)
  }

  private reset() {
    this.audit = new RolloutAudit(this.thread, this.codexHome, this.home)
    this.identity = undefined
    this.offset = 0
    this.prefix = Buffer.alloc(0)
    this.boundary = Buffer.alloc(0)
    this.partial = []
    this.partialBytes = 0
    this.skipping = false
    this.lastOrdinal = -1
    this.skipped = 0
    this.catchingUp = false
  }

  async refresh() {
    const sessions = join(this.codexHome, 'sessions')
    if (Date.now() >= this.nextSearch) {
      this.nextSearch = Date.now() + (this.path ? 5000 : 2000)
      const path = await findRollout(sessions, this.thread)
      if (path !== this.path) { this.reset(); this.path = path }
    }
    if (!this.path) return
    let file
    try {
      // Symlinked date directories must never lead a reader outside this sessions tree.
      const [root, path] = await Promise.all([realpath(sessions), realpath(this.path)])
      if (!relative(root, path).startsWith('..' + sep) && path === join(root, relative(sessions, this.path))) {
        file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
      }
    } catch (err) {
      if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err
    }
    if (!file) {
      this.reset()
      this.path = undefined
      this.nextSearch = 0
      return
    }
    try {
      const info = await file.stat()
      if (!info.isFile()) return
      const identity = info.dev + ':' + info.ino
      if (this.identity !== identity || info.size < this.offset) this.reset()
      else if (this.offset) {
        // A truncate and rewrite between polls can retain its inode and grow past the old offset.
        const sameBytes = async (expected: Buffer, position: number) => {
          const probe = Buffer.alloc(expected.length)
          return (await file.read(probe, 0, probe.length, position)).bytesRead === probe.length && expected.equals(probe)
        }
        if (!await sameBytes(this.prefix, 0) || !await sameBytes(this.boundary, this.offset - this.boundary.length)) this.reset()
      }
      this.identity = identity
      const buffer = Buffer.alloc(128 * 1024)
      // A poll yields to the UI after a bounded slice of an old thread.
      const end = Math.min(info.size, this.offset + BYTES_PER_POLL)
      this.catchingUp = end < info.size
      while (this.offset < end) {
        const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, end - this.offset), this.offset)
        if (!bytesRead) break
        if (this.prefix.length < REWRITE_PROBE_BYTES) this.prefix = Buffer.concat([this.prefix, buffer.subarray(0, Math.min(bytesRead, REWRITE_PROBE_BYTES - this.prefix.length))])
        this.boundary = Buffer.from(Buffer.concat([this.boundary, buffer.subarray(Math.max(0, bytesRead - REWRITE_PROBE_BYTES), bytesRead)]).subarray(-REWRITE_PROBE_BYTES))
        this.offset += bytesRead
        let start = 0
        for (;;) {
          const lf = buffer.subarray(0, bytesRead).indexOf(10, start)
          const piece = buffer.subarray(start, lf < 0 ? bytesRead : lf)
          if (!this.skipping) {
            if (this.partialBytes + piece.length > MAX_RECORD_BYTES) {
              this.skipping = true
              this.partial = []
              this.partialBytes = 0
              this.skipped++
            } else if (piece.length) {
              this.partial.push(Buffer.from(piece))
              this.partialBytes += piece.length
            }
          }
          if (lf < 0) break
          if (!this.skipping && this.partialBytes) {
            let row
            try { row = JSON.parse(utf8.decode(Buffer.concat(this.partial, this.partialBytes))) } catch { this.skipped++ }
            const header = row?.type === 'session_meta'
            if (row && (header || this.audit.hasMeta && (!Number.isSafeInteger(row.ordinal) || row.ordinal > this.lastOrdinal))) {
              if (Number.isSafeInteger(row.ordinal)) this.lastOrdinal = Math.max(this.lastOrdinal, row.ordinal)
              try { await this.audit.line(row) } catch (err) {
                // A mismatched session header invalidates everything already parsed from this file.
                if (!this.audit.hasMeta) { this.reset(); throw err }
                this.skipped++
              }
            }
          }
          this.skipping = false
          this.partial = []
          this.partialBytes = 0
          start = lf + 1
        }
      }
    } finally { await file.close() }
  }
}
