import type { EngineInterface } from 'claude-code'

import { memoryCalls } from './cards'
import { DISPLAY_CLASSES } from './display-data'
import { memoryResult, oneLine, parseLoose, recheck, sharedMemoryOp } from './items'
import { displayClasses, isRecord, kiteHomeFrom, type DisplayClasses } from './labels'
import type { ItemSource, MemoryItem } from './model'
import { isWindowsPath } from './paths'
import { emphasis } from './sensitivity'

type Dollar = EngineInterface
type Fields = Record<string, unknown>

export async function windowsHost($: Dollar): Promise<boolean> {
  const info = await $.session.info().catch(() => undefined)
  if (info?.platform) return ['win32', 'windows'].includes(info.platform)
  return isWindowsPath(await $.env.get('USERPROFILE').catch(() => undefined) ?? '')
}

export async function homeOf($: Dollar): Promise<string> {
  const home = await $.env.get('HOME')
  const windows = await windowsHost($)
  if (!windows && home && !isWindowsPath(home)) return home
  const profile = await $.env.get('USERPROFILE').catch(() => undefined)
  if (profile && isWindowsPath(profile)) return profile
  if (!home || (windows && !isWindowsPath(home))) throw new Error('Home unavailable')
  return home
}

export async function kiteHomeOf($: Dollar): Promise<string | undefined> {
  return kiteHomeFrom(await $.env.get('KITE_HOME'), await homeOf($))
}

export async function handoffClasses($: Dollar): Promise<DisplayClasses> {
  const home = await kiteHomeOf($)
  if (home) {
    const path = home + '/policy.json'
    try {
      const { kind, size } = await $.fs.stat(path)
      if (kind === 'file') return displayClasses(JSON.parse(await policyText($, path, size)))
    } catch {}
  }
  return DISPLAY_CLASSES
}

export function textOf(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join('\n')
  if (isRecord(value)) return textOf(value.text ?? value.content)
  return ''
}

function records(value: unknown): Fields[] {
  if (Array.isArray(value)) return value.flatMap(records)
  if (!isRecord(value)) return []
  for (const key of ['items', 'events', 'messages', 'threads', 'emails', 'mails', 'files', 'results', 'conversations', 'recordings', 'transcripts', 'summaries', 'data', 'result', 'structuredContent', 'response', 'output']) {
    const children = value[key]
    if (key === 'result' && typeof children === 'string') return records(parseLoose(children))
    if (Array.isArray(children) || isRecord(children)) return records(children)
  }
  return [value]
}

function personalSource(tool: string): ItemSource | undefined {
  if (!tool.startsWith('mcp__')) return
  if (/calendar|events?\b/i.test(tool)) return 'calendar'
  if (/mail|inbox|threads?\b/i.test(tool)) return 'mail'
  if (/meetings?|memoket|plaud|recordings?|transcripts?/i.test(tool)) return 'meetings'
  if (/slack|chat|messages?\b/i.test(tool)) return 'chat'
  if (/drive|notion|dropbox|docs?/i.test(tool)) return 'docs'
}

function mailText(part: unknown): string {
  if (!isRecord(part)) return ''
  const data = isRecord(part.body) ? part.body.data : undefined
  const parts = Array.isArray(part.parts) ? part.parts.map(mailText) : []
  if (typeof data === 'string' && /^text\//i.test(String(part.mimeType ?? 'text/plain'))) {
    const bytes = atob(data.replace(/-/g, '+').replace(/_/g, '/'))
    parts.unshift(decoder.decode(Uint8Array.from(bytes, c => c.charCodeAt(0))))
  }
  return parts.filter(Boolean).join('\n')
}

function personalItems(source: ItemSource, text: string, classes: DisplayClasses): MemoryItem[] {
  const kind = source === 'calendar' ? 'event' : source === 'meetings' ? 'recording' :
    source === 'mail' || source === 'chat' ? source : 'doc'
  const items: MemoryItem[] = []
  const json = parseLoose(text)
  if (json === undefined && /^[\[{]/.test(text.trimStart())) throw new Error('Incomplete result')
  for (const row of records(json ?? { text })) {
    const headers = isRecord(row.payload) ? row.payload.headers : row.headers
    const subject = Array.isArray(headers) ? headers.find(h => isRecord(h) && /^subject$/i.test(String(h.name)))?.value : undefined
    const heading = [row.subject, subject, row.title, row.name, row.meeting_title, row.summary].find(v => typeof v === 'string')
    const body = textOf([row.description, row.body, row.text, row.content, row.textBody, row.bodyText, row.plaintextBody, row.plain, row.html,
      source === 'mail' ? mailText(row.payload) : '',
      row.lines, row.segments, row.transcript, row.notes, row.brief, row.markdown, source === 'meetings' ? row.summary : ''])
    const excerpt = textOf([row.snippet, row.preview, row.bodyPreview, row.match_context])
    const title = oneLine(heading ?? (source === 'meetings' ? body.slice(0, 80) : ''))
    const full = body && !row.content_truncated && !row.has_more
    const item: MemoryItem = {
      source, kind, title, depth: full ? 'full' : body || excerpt ? 'excerpt' : 'subject',
      ...emphasis(title, textOf([body, excerpt]), classes),
    }
    const id = row.conversation_id ?? row.threadId ?? row.eventId ?? row.id
    if (typeof id === 'string') item.ref = id
    const conversation = (source === 'chat' || source === 'meetings') && (body || excerpt)
    if (item.level === 'ordinary' && (conversation || source === 'mail' && full)) {
      item.level = 'private'
      item.reason = source === 'mail' ? 'mail_full' : 'others_words'
    }
    if (item.level !== 'ordinary') items.push(item)
  }
  return items
}

const KEY_NAME = /^(?:\.env(?:\..*)?|id_(?:rsa|dsa|ed25519|ecdsa)(?:_sk)?|[._]netrc|\.npmrc|\.pypirc|\.git-credentials|\.claude\.json)$|\.(?:pem|key|p12|pfx|keychain-db)$/i
const KEY_PATH = /(?:^|\/)(?:\.aws\/credentials|\.config\/(?:git\/credentials|gh\/hosts\.yml|gcloud\/(?:credentials\.db|access_tokens\.db|application_default_credentials\.json|legacy_credentials\/.+))|\.docker\/config\.json|\.kube\/config|\.claude\/\.credentials\.json|\.codex\/auth\.json|Library\/Keychains\/.+|\.gnupg\/(?:private-keys-v1\.d\/.+|secring\.gpg)|\.ssh\/[^/]+)$/i
const EXAMPLE = /^\.env(?:\.dist|\.example\..*|.*\.(?:example|sample|template))$/i
const PUBLIC_KEY = /(?:\.pub(?:\.pem)?|public.*\.(?:pem|key)|[-_]cert\.pem)$|^(?:cacert|ca-bundle|ca-certificates|cert|chain|fullchain)\.pem$/i
const SSH_CONFIG = /(?:^|\/)\.ssh\/(?:config|known_hosts(?:\.old)?|authorized_keys2?|[^/]+\.sock|environment)$/i

export function namedFile(path: string, classes: DisplayClasses): MemoryItem | undefined {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '')
  const title = normalized.split('/').at(-1)
  if (!title || title === '…') return
  if ((KEY_NAME.test(title) || KEY_PATH.test(normalized)) && !EXAMPLE.test(title) && !PUBLIC_KEY.test(title) && !SSH_CONFIG.test(normalized)) {
    return { ref: path, title, source: 'files', kind: 'key', level: 'private', depth: 'name', hasNoKeyValue: true, reason: 'key_name' }
  }
  const level = emphasis(normalized, '', classes)
  if (level.level === 'ordinary') return
  return { ref: path, title, source: 'files', kind: 'doc', depth: 'name', ...level }
}

export function shellPaths(command: string): string[] {
  const paths: string[] = []
  let program = ''
  for (const match of command.matchAll(/"([^"\n]+)"|'([^'\n]+)'|([^\s"'|;&<>]+)|([|;&<>\n])/g)) {
    if (match[4]) {
      program = match[4] === '<' || match[4] === '>' ? 'redirect' : ''
      continue
    }
    const token = match[1] ?? match[2] ?? match[3]!
    if (!program) {
      program = token
      continue
    }
    if (token.startsWith('-')) {
      const assignment = token.indexOf('=')
      if (assignment !== -1) paths.push(token.slice(assignment + 1))
      continue
    }
    if (/[\\/]|\.\w+$/.test(token) || !/^(?:echo|printf|write-output)$/i.test(program)) paths.push(token)
  }
  return paths
}

type Read = { tool: string; source?: ItemSource; paths?: string[] }

function readOf(block: Fields): Read | undefined {
  const tool = block.name
  if (typeof tool !== 'string') return
  if (sharedMemoryOp(tool) === 'read') return { tool }
  if (isRecord(block.input)) {
    if (tool === 'Read' && typeof block.input.file_path === 'string') return { tool, paths: [block.input.file_path] }
    if ((tool === 'Bash' || tool === 'PowerShell') && typeof block.input.command === 'string') {
      return { tool, paths: shellPaths(block.input.command) }
    }
  }
  const source = personalSource(tool)
  if (source) return { tool, source }
}

function resultItems(read: Read, content: unknown, classes: DisplayClasses): MemoryItem[] | undefined {
  if (read.paths) return read.paths.flatMap(path => namedFile(path, classes) ?? [])
  const text = textOf(content)
  if (!text || text.trimStart().startsWith('<persisted-output>')) return
  if (!read.source) return memoryResult(read.tool, text, undefined, classes)
  return personalItems(read.source, text, classes)
}

const decoder = new TextDecoder()
const CHUNK = 4 * 1024 * 1024

async function* fileChunks($: Dollar, path: string, size: number) {
  for (let offset = 0; offset < size;) {
    const length = Math.min(size - offset, CHUNK)
    const { base64 } = await $.fs.read(path, { as: 'bytes', offset, length })
    const bytes = atob(base64)
    if (!bytes.length || bytes.length > length) throw new Error('Incomplete read')
    offset += bytes.length
    yield { bytes, offset }
  }
}

async function policyText($: Dollar, path: string, size: number): Promise<string> {
  if (size <= CHUNK) {
    const text = await $.fs.read(path)
    if (!text.includes('\ufffd')) return text
  }
  const data = new Uint8Array(size)
  for await (const { bytes, offset } of fileChunks($, path, size)) {
    const start = offset - bytes.length
    for (let i = 0; i < bytes.length; i++) data[start + i] = bytes.charCodeAt(i)
  }
  const text = decoder.decode(data)
  const check = new TextEncoder().encode(text)
  if (check.length !== size || check.some((v, i) => v !== data[i])) throw new Error('Invalid UTF-8')
  return text
}

async function* transcriptRows($: Dollar, path: string, size: number): AsyncGenerator<Fields> {
  let pending = ''
  for await (const { bytes, offset } of fileChunks($, path, size)) {
    const binary = pending + bytes
    const end = offset === size ? binary.length : binary.lastIndexOf('\n') + 1
    pending = binary.slice(end)
    if (pending.length > 64 * 1024 * 1024) throw new Error('Incomplete transcript')
    const data = new Uint8Array(end)
    for (let i = 0; i < end; i++) data[i] = binary.charCodeAt(i)
    for (const line of decoder.decode(data).split('\n')) {
      if (!line.trim()) continue
      const row = JSON.parse(line)
      if (!isRecord(row)) throw new Error('Incomplete transcript')
      yield row
    }
  }
}

async function readItems($: Dollar, path: string, size: number, classes: DisplayClasses, signal: AbortSignal, sessionId: string) {
  const recent = new Map(memoryCalls(sessionId))
  const pending = new Map<string, Read>()
  const items: MemoryItem[] = []
  for await (const row of transcriptRows($, path, size)) {
    if (signal.aborted) return
    if (!isRecord(row.message) || !Array.isArray(row.message.content)) continue
    for (const block of row.message.content) {
      if (!isRecord(block)) continue
      if (row.type === 'assistant' && block.type === 'tool_use' && typeof block.id === 'string') {
        const read = readOf(block)
        if (read) pending.set(block.id, read)
      }
      if (row.type !== 'user' || block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue
      const read = pending.get(block.tool_use_id)
      if (!read) continue
      pending.delete(block.tool_use_id)
      if (block.is_error) continue
      const result = resultItems(read, block.content, classes)
      if (result) {
        if (!recent.get(block.tool_use_id)) recent.delete(block.tool_use_id)
        for (const item of result) items.push(item)
      } else if (!recent.has(block.tool_use_id)) {
        throw new Error('Incomplete result')
      }
    }
  }
  if (pending.size) return
  for (const notes of recent.values()) {
    if (!notes) throw new Error('Incomplete result')
    for (const note of notes) items.push(recheck(note, classes))
  }
  return items
}

const reads = new Set<Promise<void>>()
let revision = 0

export function beginMemoryRead(): () => void {
  revision++
  let done!: () => void
  const read = new Promise<void>(resolve => { done = resolve })
  reads.add(read)
  return () => {
    reads.delete(read)
    done()
  }
}

/** Only the requested export needs personal item labels. Python checks all fields for secrets. */
export async function handoffSnapshot($: Dollar, sessionId: string, signal: AbortSignal) {
  const { transcriptPath } = await $.session.info()
  const classes = await handoffClasses($)
  while (reads.size && !signal.aborted) await Promise.all(reads)
  if (signal.aborted) return
  const initial = revision
  let stat = await $.fs.stat(transcriptPath)
  while (!signal.aborted && stat.size > 0 && await $.session.id() === sessionId) {
    const { size, mtimeMs } = stat
    const items = await readItems($, transcriptPath, size, classes, signal, sessionId)
    if (items) {
      return {
        items,
        classes,
        current: async () => {
          const latest = await $.fs.stat(transcriptPath)
          return latest.size === size && latest.mtimeMs === mtimeMs && initial === revision
        },
      }
    }
    do {
      if (signal.aborted) return
      await new Promise<void>(resolve => $.clock.after(100, () => resolve()))
      stat = await $.fs.stat(transcriptPath)
    } while (stat.size === size && stat.mtimeMs === mtimeMs)
  }
}
