// What one call took of the person's own memory, item by item.
// Pure: no I/O, no `$`; runs in the mod's environment and under plain Node.
//
// One call in (the classifier's Call, its Judgement and Ctx), the memory
// items it brought back out: this event, this mail thread, this meeting, this
// file, this note about the person, this key. Project code, web pages and the
// agent's own bookkeeping are not the person's memory and yield nothing.
//
// Connector results are read as JSON (a generic walk for arrays of records,
// with adapters for calendars, mail, meeting recorders, chat, drives and
// notes); a personal source whose result does not parse still yields one item,
// of unknown depth. A key is named, never valued. Titles, people and times are
// content: the capture layer holds the items in memory only.

import type { Call, Ctx, ItemDepth, ItemKind, ItemLevel, ItemReason, ItemSignal, ItemSource, Judgement, MemoryItem } from './model'
import { WHOLE_READERS, parseCommand } from './bash'
import type { ParsedCommand } from './bash'
import { classifyPath } from './classify'
import { RULES, displayPath, globBase, hasGlob, isSecretName, isUnder, matchGlob, resolvePath, secretFileRule } from './rules'
import type { ConnectorKind, Rules } from './rules'
import { findSecrets, hasAssignedValue, maskSecrets, MASK, secretKinds } from './secrets'
import { contentSignals, CONTENT_SCAN, judgeItem, LEVEL_RANK, matchedTerms, reasonSignals } from './sensitivity'

/**
 * Ctx, plus the tools each MCP server offers (an id-named server is known by
 * them), the outermost repository around the working folder (a worktree
 * sits inside its main checkout), which the capture layer resolves, and
 * whether a path is something the agent made in this session (its own
 * output: a render, an export, a note it wrote), which is not the person's.
 */
export type ItemCtx = Ctx & {
  serverTools?: (server: string) => readonly string[]
  outerRepo?: string
  madeHere?: (abs: string) => boolean
  /**
   * Whether a place a listing's name may be in is there on disk, as the
   * capture layer found it before the call was taken (listingPlan): true,
   * false, or undefined for a place it did not check. Absent: nothing of the
   * call was checked.
   */
  listed?: (abs: string) => boolean | undefined
}

type Obj = Record<string, unknown>

/** An item before it is named and judged. */
type Draft = Omit<MemoryItem, 'id' | 'level' | 'reason' | 'toolUseId'>

const KIND_OF: Record<ItemSource, ItemKind> = {
  calendar: 'event',
  mail: 'mail',
  meetings: 'recording',
  chat: 'chat',
  docs: 'doc',
  files: 'doc',
  memory: 'note',
  keys: 'key',
  screen: 'screen',
  contacts: 'contact',
  photos: 'image',
  browser: 'doc',
  other: 'doc',
}

const DEPTH_RANK: Record<ItemDepth, number> = { unknown: 0, name: 1, subject: 2, excerpt: 3, full: 4 }

export function deeper(a: ItemDepth, b: ItemDepth): ItemDepth {
  return DEPTH_RANK[b] > DEPTH_RANK[a] ? b : a
}

// ------------------------------------------------------------ small helpers

function isObj(v: unknown): v is Obj {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function str(v: unknown): string | undefined {
  if (typeof v === 'string') {
    const t = v.trim()
    return t === '' ? undefined : t
  }
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return undefined
}

function oneLine(text: string, max = 160): string {
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

function baseName(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  return trimmed.slice(trimmed.lastIndexOf('/') + 1) || trimmed
}

/** `clientSecret` as `client_secret`: the form secret names are matched in. */
function snake(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
}

function words(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

/** The tool's verbs: a get, fetch or read hands back one thing whole; a list or search, many in part. */
function verbOf(name: string): 'get' | 'list' | 'other' {
  for (const w of words(name)) {
    if (['get', 'fetch', 'read', 'view', 'show', 'open', 'download', 'export', 'retrieve', 'describe'].includes(w)) return 'get'
    if (['list', 'search', 'query', 'find', 'browse', 'lookup', 'recent', 'history', 'scan'].includes(w)) return 'list'
  }
  return 'other'
}

const IMAGE_EXT = /\.(png|jpe?g|gif|heic|heif|webp|tiff?|bmp|svg|raw|cr2|nef|dng)$/i

function fileKind(name: string, isDir = false): ItemKind {
  if (isDir) return 'folder'
  return IMAGE_EXT.test(name) ? 'image' : 'doc'
}

/** Epoch ms from an ISO text, a number of seconds or ms, a Slack `ts`, or `{ dateTime | date }`. */
export function whenOf(v: unknown): number | undefined {
  if (v === undefined || v === null) return undefined
  if (isObj(v)) return whenOf(v.dateTime ?? v.date_time ?? v.date ?? v.datetime ?? v.timestamp)
  if (typeof v === 'number' && Number.isFinite(v)) {
    if (v >= 1e11) return Math.round(v)
    // Seconds, from 2001 on: a small number is a count, not a time.
    return v >= 1e9 ? Math.round(v * 1000) : undefined
  }
  if (typeof v !== 'string') return undefined
  const t = v.trim()
  if (/^\d{9,13}(\.\d+)?$/.test(t)) return whenOf(Number(t))
  // A date without a time denotes the local civil day, not midnight UTC.
  if (/^\d{4}-\d\d-\d\d$/.test(t)) return civilDate(t).getTime()
  const at = Date.parse(t)
  return Number.isFinite(at) ? at : undefined
}

const WHEN_KEYS = [
  'start', 'started_at', 'start_at', 'start_time', 'startTime', 'startDate', 'date', 'internalDate', 'sent_at', 'sentDateTime',
  'receivedDateTime', 'received_at', 'datetime', 'created_at', 'createdAt', 'created', 'createdTime', 'created_time',
  'modifiedTime', 'modified_at', 'last_edited_time', 'updated_at', 'updatedAt', 'updated', 'timestamp', 'ts', 'time',
]

function firstWhen(o: Obj): number | undefined {
  for (const key of WHEN_KEYS) {
    const at = whenOf(o[key])
    if (at !== undefined) return at
  }
  return undefined
}

/** A person as a short name: a display name, else an address. */
function personOf(v: unknown): string | undefined {
  if (typeof v === 'string') {
    const t = v.trim()
    if (t === '' || t.length > 120) return undefined
    // `Name <a@b.c>` keeps the name.
    const named = /^"?([^"<]+?)"?\s*<[^>]+>$/.exec(t)
    return named ? named[1]!.trim() : t
  }
  if (!isObj(v)) return undefined
  for (const key of ['displayName', 'display_name', 'real_name', 'name', 'fullName', 'full_name', 'username', 'user_name', 'nickname']) {
    const name = str(v[key])
    if (name !== undefined && name.length <= 120) return name
  }
  for (const key of ['email', 'emailAddress', 'address', 'mail']) {
    const inner = v[key]
    if (isObj(inner)) {
      const deep = personOf(inner)
      if (deep !== undefined) return deep
    }
    const mail = str(inner)
    if (mail !== undefined && mail.length <= 120) return mail
  }
  return undefined
}

function peopleOf(v: unknown, into: string[], max = 8): void {
  if (into.length >= max || v === undefined || v === null) return
  if (Array.isArray(v)) {
    for (const one of v) peopleOf(one, into, max)
    return
  }
  if (typeof v === 'string' && v.includes(',') && v.includes('@')) {
    for (const one of v.split(',')) peopleOf(one, into, max)
    return
  }
  const name = personOf(v)
  if (name !== undefined && !into.includes(name)) into.push(name)
}

/** Joins the text a record carries under `keys` (strings, string arrays, transcript lines), up to `max` characters. */
function textOf(o: Obj, keys: readonly string[], max = 20_000): string {
  const out: string[] = []
  let size = 0
  const push = (s: string): void => {
    if (size >= max) return
    out.push(s)
    size += s.length + 1
  }
  for (const key of keys) {
    const v = o[key]
    if (typeof v === 'string') push(v)
    else if (Array.isArray(v)) {
      for (const one of v) {
        if (typeof one === 'string') push(one)
        else if (isObj(one)) {
          const line = str(one.text) ?? str(one.content) ?? str(one.snippet) ?? str(one.body)
          if (line !== undefined) push(line)
        }
        if (size >= max) break
      }
    } else if (isObj(v)) {
      const inner = str(v.text) ?? str(v.content) ?? str(v.plain) ?? str(v.data)
      if (inner !== undefined) push(inner)
    }
  }
  return out.join('\n')
}

function hasAny(o: Obj, keys: readonly string[]): boolean {
  return keys.some(key => {
    const v = o[key]
    if (typeof v === 'string') return v.trim() !== ''
    if (Array.isArray(v)) return v.length > 0
    return isObj(v)
  })
}

function escapePointer(key: string): string {
  return key.replace(/~/g, '~0').replace(/\//g, '~1')
}

/** The value at a `/a/b/3` pointer into parsed JSON. */
export function atPointer(root: unknown, pointer: string): unknown {
  if (pointer === '' || pointer === '/') return root
  let at: unknown = root
  for (const raw of pointer.replace(/^\//, '').split('/')) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~')
    if (Array.isArray(at)) at = at[Number(key)]
    else if (isObj(at)) at = at[key]
    else return undefined
  }
  return at
}

// ------------------------------------------------------------ JSON results

/**
 * A result's JSON, when it holds one: the whole text, else the stretch from
 * its first `{` or `[` to its last `}` or `]` (a connector that wraps its JSON
 * in a sentence or an `<untrusted-data>` tag).
 */
export function parseLoose(text: string | undefined): unknown {
  if (typeof text !== 'string') return undefined
  const t = text.trim()
  if (t === '') return undefined
  if (t.startsWith('{') || t.startsWith('[')) {
    try {
      return JSON.parse(t) as unknown
    } catch {
      // Several blocks, or a tail: try the stretch.
    }
  }
  const opens = [t.indexOf('{'), t.indexOf('[')].filter(i => i >= 0)
  if (opens.length === 0) return undefined
  const start = Math.min(...opens)
  const end = Math.max(t.lastIndexOf('}'), t.lastIndexOf(']'))
  if (end <= start) return undefined
  try {
    return JSON.parse(t.slice(start, end + 1)) as unknown
  } catch {
    return undefined
  }
}

type Located = { o: Obj; pointer: string }

const WRAPPERS = ['result', 'data', 'response', 'value', 'body', 'structuredContent', 'output']

/** Steps into `{ result: ... }`, `{ data: ... }` and the like while the wrapper is all there is to read. */
function unwrap(root: unknown, pointer = ''): { value: unknown; pointer: string } {
  let value = root
  let at = pointer
  for (let i = 0; i < 4 && isObj(value); i++) {
    const keys = Object.keys(value)
    const wrap = WRAPPERS.find(key => key in (value as Obj) && (isObj((value as Obj)[key]) || Array.isArray((value as Obj)[key])))
    if (wrap === undefined) break
    // Only when the rest is bookkeeping (`tool`, `took_ms`, `page`, `type`, an error that is null).
    const rest = keys.filter(key => key !== wrap)
    const isBookkeeping = rest.every(key => {
      const v = (value as Obj)[key]
      return typeof v !== 'object' || v === null || key === 'error' || key === 'meta' || key === 'pagination'
    })
    if (!isBookkeeping) break
    value = (value as Obj)[wrap]
    at = `${at}/${escapePointer(wrap)}`
  }
  return { value, pointer: at }
}

const RECORD_KEYS = [
  'title', 'subject', 'summary', 'name', 'filename', 'file_name', 'topic', 'snippet', 'text', 'start', 'started_at', 'start_at',
  'conversation_id', 'threadId', 'thread_id', 'mimeType', 'attendees', 'participants', 'from', 'ts', 'body', 'content',
  'payload', 'messages', 'lines', 'displayName', 'emailAddresses', 'properties', 'url',
]

function isRecord(v: unknown): v is Obj {
  return isObj(v) && RECORD_KEYS.some(key => key in v)
}

/** Keys under which a result keeps its list of records. */
const LIST_KEYS = new Set([
  'items', 'results', 'events', 'messages', 'threads', 'emails', 'mails', 'files', 'documents', 'docs', 'pages', 'notes',
  'conversations', 'recordings', 'meetings', 'records', 'hits', 'matches', 'entries', 'data', 'value', 'contacts', 'people',
  'connections', 'summaries', 'transcripts', 'briefs', 'list',
])
/** Keys that name a record whole: a root that has one is the record itself (a get of one event). */
const NAMING_KEYS = ['title', 'subject', 'summary', 'name', 'filename', 'file_name', 'topic']
/** Arrays that are the parts of one thing (a transcript's lines), not a list of things. */
const WHOLE_KEYS = ['lines', 'transcript', 'segments', 'utterances', 'paragraphs']

type Candidate = { pointer: string; key: string; depth: number; size: number; richness: number }

function richnessOf(list: readonly unknown[]): number {
  let total = 0
  let n = 0
  for (const one of list.slice(0, 20)) {
    if (!isObj(one)) continue
    n++
    total += Math.min(8, RECORD_KEYS.filter(key => key in one).length)
  }
  return n === 0 ? 0 : total / n
}

/** Every array of records under `root`, each with where it sits; an array of records is not looked inside. */
function recordArrays(root: unknown, pointer: string, key: string, depth: number, out: Candidate[]): void {
  if (depth > 5) return
  if (Array.isArray(root)) {
    if (root.some(isRecord) || (root.length === 0 && LIST_KEYS.has(key))) {
      out.push({ pointer, key, depth, size: root.length, richness: richnessOf(root) })
      return
    }
    root.forEach((one, i) => {
      if (isObj(one) || Array.isArray(one)) recordArrays(one, `${pointer}/${i}`, key, depth + 1, out)
    })
    return
  }
  if (!isObj(root)) return
  for (const [k, v] of Object.entries(root)) {
    if (Array.isArray(v) || isObj(v)) recordArrays(v, `${pointer}/${escapePointer(k)}`, k, depth + 1, out)
  }
}

/** Whether the parsed result held an empty list where records would be (`items: []`, `total: 0`). */
function isEmptyResult(root: unknown): boolean {
  const { value } = unwrap(root)
  if (Array.isArray(value)) return value.length === 0
  if (!isObj(value)) return false
  if (value.total === 0 || value.count === 0 || value.resultSizeEstimate === 0) return true
  const arrays = Object.values(value).filter(Array.isArray) as unknown[][]
  return arrays.length > 0 && arrays.every(a => a.length === 0)
}

/**
 * The records of a result: the list under a list key (`items`, `results`,
 * `events` ...), else the root when it names one record (a get), else the
 * richest array of records found.
 */
function recordsOf(root: unknown): { recs: Located[]; isEmpty: boolean } {
  const { value, pointer } = unwrap(root)
  if (Array.isArray(value)) {
    const recs: Located[] = []
    value.forEach((one, i) => {
      if (isObj(one)) recs.push({ o: one, pointer: `${pointer}/${i}` })
    })
    return { recs, isEmpty: value.length === 0 }
  }
  if (!isObj(value)) return { recs: [], isEmpty: false }
  const found: Candidate[] = []
  recordArrays(value, pointer, '', 0, found)
  const listed = found.filter(c => LIST_KEYS.has(c.key))
  const shallow = listed.length > 0 ? Math.min(...listed.map(c => c.depth)) : 0
  const preferred = listed.filter(c => c.depth === shallow).sort((a, b) => Number(b.size > 0) - Number(a.size > 0) || b.richness - a.richness)[0]
  let chosen: Candidate | undefined = preferred
  if (chosen === undefined) {
    // One thing whole: it names itself, it is one transcript (`{ transcript: [...] }`),
    // or it is a record itself (a Gmail message whose subject sits in `payload.headers`).
    if (NAMING_KEYS.some(key => typeof value[key] === 'string' || Array.isArray(value[key])) || WHOLE_KEYS.some(key => Array.isArray(value[key])) || isRecord(value)) {
      return { recs: [{ o: value, pointer }], isEmpty: false }
    }
    chosen = found.filter(c => c.size > 0).sort((a, b) => b.richness - a.richness || a.depth - b.depth)[0]
  }
  if (chosen === undefined) return isRecord(value) ? { recs: [{ o: value, pointer }], isEmpty: false } : { recs: [], isEmpty: isEmptyResult(root) }
  const list = atPointer(root, chosen.pointer)
  const recs: Located[] = []
  if (Array.isArray(list)) {
    list.forEach((one, i) => {
      if (isObj(one)) recs.push({ o: one, pointer: `${chosen!.pointer}/${i}` })
    })
  }
  return { recs, isEmpty: recs.length === 0 }
}

// ------------------------------------------------------------ sources of a connector call

export function splitMcp(tool: string): { server: string; name: string } | undefined {
  if (!tool.startsWith('mcp__')) return undefined
  const rest = tool.slice(5)
  const sep = rest.indexOf('__')
  return sep === -1 ? { server: rest, name: '' } : { server: rest.slice(0, sep), name: rest.slice(sep + 2) }
}

function longestKeyword<T>(map: Record<string, T> | undefined, text: string): T | undefined {
  if (map === undefined) return undefined
  let best: string | undefined
  for (const key of Object.keys(map)) {
    if (text.includes(key.toLowerCase()) && (best === undefined || key.length > best.length)) best = key
  }
  return best === undefined ? undefined : map[best]
}

const KIND_SOURCE: Partial<Record<ConnectorKind, ItemSource>> = {
  mail: 'mail',
  chat: 'chat',
  calendar: 'calendar',
  contacts: 'contacts',
  recordings: 'meetings',
  notes: 'docs',
  photos: 'photos',
}

function toolSource(name: string, rules: Rules): ItemSource | undefined {
  const map = rules.itemToolSources ?? RULES.itemToolSources
  return map[name] ?? map[name.toLowerCase()]
}

function isScreenServer(server: string): 'desktop' | 'browser' | undefined {
  const s = server.toLowerCase()
  if (s.includes('computer-use') || s.includes('computer_use')) return 'desktop'
  if (/browser|chrome|playwright|puppeteer/.test(s)) return 'browser'
  return undefined
}

function isCapture(name: string, input: Obj, resultText = ''): boolean {
  if (/screenshot|(^|_)zoom$/.test(name)) return true
  if (resultText.includes('[image]')) return true
  const action = str(input.action)
  if (action === 'screenshot' || action === 'zoom') return true
  const actions = input.actions
  if (!Array.isArray(actions)) return false
  return actions.some(a => {
    if (!isObj(a)) return false
    const own = str(a.action)
    const inner = isObj(a.input) ? str(a.input.action) : undefined
    return own === 'screenshot' || own === 'zoom' || inner === 'screenshot' || inner === 'zoom' || /screenshot/.test(str(a.name) ?? '')
  })
}

/** A source from the tool and server names, null for an excluded server, undefined to consult its tools. */
function sourceFromNames(server: string, name: string, rules: Rules): ItemSource | null | undefined {
  const s = server.toLowerCase()
  const screen = isScreenServer(server)
  if (screen !== undefined) return screen === 'desktop' ? 'screen' : null
  const internal = (rules.internalServers ?? []).some(p => s.startsWith(p.toLowerCase()))
  if (internal) return null
  const byTool = toolSource(name, rules)
  if (byTool !== undefined) return byTool
  const byServer = longestKeyword(rules.itemSourceKeywords ?? RULES.itemSourceKeywords, s)
  if (byServer !== undefined) return byServer
  // A server named for code or the web holds none of the person's stores.
  const serverKind = longestKeyword(rules.connectorKinds, s)
  return serverKind === 'code' || serverKind === 'web' ? null : undefined
}

/** Whether the advertised tools can decide the source of items from this result. */
export function needsToolCatalog(call: Call, judgement: Judgement, rules: Rules = RULES): boolean {
  if (call.isError === true || judgement.action !== 'connector' || !call.resultText?.trim()) return false
  const mcp = splitMcp(call.tool)
  if (mcp === undefined || (rules.itemSkipTools ?? RULES.itemSkipTools).includes(mcp.name)) return false
  if (sourceFromNames(mcp.server, mcp.name, rules) !== undefined) return false
  const root = parseLoose(call.resultText)
  return !isEmptyResult(root) || recordsOf(root).recs.length > 0
}

/**
 * The store an MCP tool reads, by its own name, its server's name, the tools
 * its server offers, then the classifier's kind; undefined when it is not one
 * of the person's stores (code hosting, the web, the host's plumbing).
 */
export function sourceOfTool(server: string, name: string, rules: Rules = RULES, serverTools?: readonly string[], kind?: string): ItemSource | undefined {
  const source = sourceFromNames(server, name, rules)
  if (source !== undefined) return source ?? undefined
  if (serverTools !== undefined && serverTools.length > 0) {
    const tally = new Map<ItemSource, number>()
    for (const tool of serverTools) {
      const one = toolSource(tool, rules)
      if (one !== undefined) tally.set(one, (tally.get(one) ?? 0) + 1)
    }
    const best = [...tally.entries()].sort((a, b) => b[1] - a[1])[0]
    if (best !== undefined) return best[0]
  }
  if (kind !== undefined) return KIND_SOURCE[kind as ConnectorKind]
  return undefined
}

/** The store a record's own fields say it is from, for a server nothing else names. */
function sourceOfShape(root: unknown): ItemSource | undefined {
  const { recs } = recordsOf(root)
  const o = recs[0]?.o
  if (o === undefined) return undefined
  if (('attendees' in o || 'organizer' in o) && ('start' in o || 'end' in o)) return 'calendar'
  if ('threadId' in o || 'labelIds' in o || ('snippet' in o && 'from' in o) || 'payload' in o) return 'mail'
  if ('mimeType' in o || 'webViewLink' in o) return 'docs'
  if ('ts' in o && ('user' in o || 'channel' in o) && 'text' in o) return 'chat'
  if ('conversation_id' in o || ('participants' in o && ('started_at' in o || 'duration_seconds' in o)) || ('duration' in o && 'start_at' in o)) {
    return 'meetings'
  }
  if ('emailAddresses' in o || 'phoneNumbers' in o) return 'contacts'
  return undefined
}

function kindFromRule(ruleId: string): string | undefined {
  const m = /^connector\.private\.([a-z_]+)$/.exec(ruleId)
  return m ? m[1] : undefined
}

// ------------------------------------------------------------ adapters

type Adapted = { drafts: Draft[]; isRecognized: boolean }

const TITLE_KEYS = ['subject', 'title', 'name', 'filename', 'file_name', 'topic', 'display_name', 'displayName', 'channel_name']
const CONTENT_KEYS = ['body', 'text', 'content', 'transcript', 'lines', 'description', 'markdown', 'html', 'plain', 'textBody', 'bodyText', 'note', 'notes', 'summary', 'brief', 'message']
const SNIPPET_KEYS = ['snippet', 'highlight', 'highlights', 'excerpt', 'preview', 'match_context', 'matches', 'match']
const TRUNCATED_KEYS = ['content_truncated', 'has_more', 'truncated', 'is_truncated']

function titleOf(o: Obj, keys: readonly string[] = TITLE_KEYS): string | undefined {
  for (const key of keys) {
    const v = o[key]
    const t = str(v)
    if (t !== undefined && t.length <= 400) return t
    // Notion: `properties.title.title[0].plain_text`; a `{ title: [{ plain_text }] }`.
    if (Array.isArray(v)) {
      const plain = v.map(x => (isObj(x) ? str(x.plain_text) ?? str(x.text) : str(x))).filter(Boolean).join('')
      if (plain !== '') return plain
    }
  }
  if (isObj(o.properties)) {
    for (const prop of Object.values(o.properties)) {
      if (isObj(prop) && (prop.type === 'title' || Array.isArray(prop.title))) {
        const plain = titleOf(prop, ['title'])
        if (plain !== undefined) return plain
      }
    }
  }
  return undefined
}

/** A record's headers as Gmail's API returns them: `payload.headers: [{ name, value }]`. */
function headersOf(o: Obj): Record<string, string> {
  const out: Record<string, string> = {}
  const payload = isObj(o.payload) ? o.payload : o
  const list = payload.headers
  if (!Array.isArray(list)) return out
  for (const h of list) {
    if (isObj(h)) {
      const name = str(h.name)
      const value = str(h.value)
      if (name !== undefined && value !== undefined) out[name.toLowerCase()] = value
    }
  }
  return out
}

function isTruncated(o: Obj): boolean {
  return TRUNCATED_KEYS.some(key => o[key] === true)
}

/** The first words of an excerpt, as a title when the record has none. */
function excerptTitle(text: string): string | undefined {
  const first = text.split('\n').map(line => line.trim()).find(line => line !== '')
  return first === undefined ? undefined : oneLine(first, 80)
}

function draft(source: ItemSource, fields: Partial<Draft> & { title?: string }): Draft {
  const title = fields.title ?? ''
  const out: Draft = {
    ...fields,
    source,
    kind: fields.kind ?? KIND_OF[source],
    title,
    titleFrom: fields.titleFrom ?? (title === '' ? 'none' : 'field'),
    depth: fields.depth ?? 'unknown',
  }
  return out
}

function unknownDraft(source: ItemSource, connector?: string): Draft {
  return draft(source, { title: '', titleFrom: 'none', depth: 'unknown', ...(connector ? { connector } : {}) })
}

/** A meeting's length in minutes, from fields that name their unit (`duration_seconds`, `duration_ms`). */
function minutesOf(o: Obj): number | undefined {
  const seconds = typeof o.duration_seconds === 'number' ? o.duration_seconds : typeof o.duration_ms === 'number' ? o.duration_ms / 1000 : undefined
  return seconds !== undefined && Number.isFinite(seconds) && seconds > 0 ? Math.max(1, Math.round(seconds / 60)) : undefined
}

// Meetings: Memoket (`list_conversations`, `search_recordings`, `get_summaries`,
// `get_transcripts`, `get_brief`), recorder apps (`list_files`, `get_note`,
// `get_transcript`), Granola-like notes. One item per conversation.
function meetingDrafts(root: unknown, name: string, input: Obj, rules: Rules): Adapted {
  const { recs, isEmpty } = recordsOf(root)
  if (recs.length === 0) return { drafts: [], isRecognized: isEmpty }
  const verb = verbOf(name)
  const isTranscript = /transcript/.test(name)
  const groups = new Map<string, { recs: Located[] }>()
  recs.forEach((rec, i) => {
    const o = rec.o
    const ref = str(o.conversation_id) ?? str(o.conversationId) ?? str(o.meeting_id) ?? str(o.recording_id) ?? str(o.note_id) ?? str(o.id) ?? str(input.conversation_id) ?? str(input.id) ?? `#${i}`
    const held = groups.get(ref) ?? { recs: [] }
    held.recs.push(rec)
    groups.set(ref, held)
  })
  const drafts: Draft[] = []
  for (const [ref, group] of groups) {
    let title: string | undefined
    let when: number | undefined
    const who: string[] = []
    const speakers = new Set<string>()
    let participants: number | undefined
    let content = ''
    let hasLines = false
    let isWhole = true
    let hasContent = false
    let minutes: number | undefined
    for (const { o } of group.recs) {
      title ??= titleOf(o, ['title', 'name', 'topic', 'meeting_title'])
      when ??= firstWhen(o)
      minutes ??= minutesOf(o)
      const plist = Array.isArray(o.participants) ? o.participants : Array.isArray(o.participant_details) ? o.participant_details : Array.isArray(o.attendees) ? o.attendees : undefined
      if (plist !== undefined) {
        participants = Math.max(participants ?? 0, plist.length)
        peopleOf(plist, who)
      }
      if (Array.isArray(o.participant_details)) peopleOf(o.participant_details, who)
      const lines = Array.isArray(o.lines) ? o.lines : Array.isArray(o.transcript) ? o.transcript : Array.isArray(o.segments) ? o.segments : undefined
      if (lines !== undefined) {
        hasLines = hasLines || lines.length > 0
        for (const line of lines) {
          if (!isObj(line)) continue
          const who1 = personOf(line.speaker) ?? personOf(line.speaker_name) ?? personOf(line.participant)
          if (who1 !== undefined) speakers.add(who1)
        }
        if (o.has_more === true) isWhole = false
        const total = typeof o.total_line_count === 'number' ? o.total_line_count : undefined
        const count = typeof o.line_count === 'number' ? o.line_count : lines.length
        if (total !== undefined && count < total) isWhole = false
      }
      if (isTruncated(o) && o.has_more !== false) isWhole = false
      const text = textOf(o, ['summary', 'content', 'text', 'snippet', 'match_context', 'brief', 'notes', 'note', 'markdown', 'lines', 'transcript', 'segments'])
      if (text !== '') {
        hasContent = true
        content += `${text}\n`
      }
    }
    for (const s of speakers) if (!who.includes(s) && who.length < 8) who.push(s)
    let depth: ItemDepth
    if (hasLines || isTranscript) depth = isTranscript && isWhole && verb === 'get' ? 'full' : 'excerpt'
    else if (hasContent) depth = verb === 'get' && /note|meeting/.test(name) && isWhole ? 'full' : 'excerpt'
    else depth = 'subject'
    if (/download_audio|audio/.test(name)) depth = 'full'
    const fromExcerpt = title === undefined ? excerptTitle(content) : undefined
    const people = participants ?? (depth === 'full' && speakers.size > 0 ? speakers.size : undefined)
    const d = draft('meetings', {
      title: title ?? fromExcerpt ?? '',
      titleFrom: title !== undefined ? 'field' : fromExcerpt !== undefined ? 'excerpt' : 'none',
      depth,
      ref,
      pointer: group.recs[0]!.pointer,
    })
    if (group.recs.length > 1) d.otherPointers = group.recs.slice(1).map(r => r.pointer)
    if (when !== undefined) d.when = when
    if (minutes !== undefined) d.minutes = minutes
    if (who.length > 0) d.who = who
    if (people !== undefined && people > 0) d.people = people
    if (hasContent) {
      d.othersWords = true
      const signals = contentSignals(content, rules)
      if (signals.length > 0) d.signals = signals
    }
    drafts.push(d)
  }
  return { drafts, isRecognized: true }
}

// Calendars: one item per event.
function eventDrafts(root: unknown, name: string, rules: Rules): Adapted {
  const { recs, isEmpty } = recordsOf(root)
  if (recs.length === 0) return { drafts: [], isRecognized: isEmpty }
  const verb = verbOf(name)
  const drafts: Draft[] = []
  for (const { o, pointer } of recs) {
    const title = titleOf(o, ['summary', 'title', 'subject', 'name'])
    const who: string[] = []
    peopleOf(o.organizer, who)
    peopleOf(o.attendees, who)
    const description = textOf(o, ['description', 'body', 'notes', 'bodyPreview'])
    const depth: ItemDepth = verb === 'get' ? 'full' : description !== '' ? 'excerpt' : 'subject'
    const d = draft('calendar', { title: title ?? '', depth, pointer })
    const ref = str(o.id) ?? str(o.eventId) ?? str(o.event_id) ?? str(o.iCalUID)
    if (ref !== undefined) d.ref = ref
    const when = whenOf(o.start) ?? whenOf(o.start_time) ?? whenOf(o.startTime) ?? firstWhen(o)
    if (when !== undefined) d.when = when
    if (who.length > 0) d.who = who
    if (Array.isArray(o.attendees) && o.attendees.length > 0) d.people = o.attendees.length
    const signals = contentSignals(description, rules)
    if (signals.length > 0) d.signals = signals
    drafts.push(d)
  }
  return { drafts, isRecognized: true }
}

// Mail: one item per thread; messages of one thread fold into it.
function mailDrafts(root: unknown, rules: Rules): Adapted {
  const { value, pointer: base } = unwrap(root)
  // A thread whole: `{ id, messages: [...] }`.
  const located: Located[] = []
  if (isObj(value) && Array.isArray(value.messages) && !Array.isArray(value.threads) &&
      (value.id !== undefined || !value.messages.some(m => isObj(m) && (m.threadId || m.thread_id || m.conversationId)))) {
    located.push({ o: value, pointer: base })
  } else {
    const { recs, isEmpty } = recordsOf(root)
    if (recs.length === 0) return { drafts: [], isRecognized: isEmpty }
    located.push(...recs)
  }
  const threads = new Map<string, { recs: Located[] }>()
  located.forEach((rec, i) => {
    const o = rec.o
    const ref = str(o.threadId) ?? str(o.thread_id) ?? str(o.conversationId) ?? str(o.id) ?? `#${i}`
    const held = threads.get(ref) ?? { recs: [] }
    held.recs.push(rec)
    threads.set(ref, held)
  })
  const drafts: Draft[] = []
  for (const [ref, thread] of threads) {
    let title: string | undefined
    let when: number | undefined
    const who: string[] = []
    let body = ''
    let snippet = ''
    let messages = 0
    // A body the source says it cut (`content_truncated`, `has_more`) is part of the mail.
    let isCut = false
    const take = (m: Obj): void => {
      messages++
      if (isTruncated(m)) isCut = true
      const h = headersOf(m)
      title ??= titleOf(m, ['subject', 'title']) ?? h.subject
      const at = whenOf(m.internalDate) ?? whenOf(m.date) ?? whenOf(h.date) ?? firstWhen(m)
      if (at !== undefined) when = when === undefined ? at : Math.max(when, at)
      peopleOf(m.from ?? m.sender ?? h.from, who)
      const text = textOf(m, ['body', 'text', 'textBody', 'bodyText', 'plain', 'html', 'content', 'plaintextBody', 'markdown'])
      const parts = isObj(m.payload) ? partsText(m.payload) : ''
      if (text !== '' || parts !== '') body += `${text}\n${parts}\n`
      const snip = textOf(m, ['snippet', 'preview', 'bodyPreview'])
      if (snip !== '') snippet += `${snip}\n`
    }
    for (const { o } of thread.recs) {
      if (isTruncated(o)) isCut = true
      if (Array.isArray(o.messages)) {
        title ??= titleOf(o, ['subject', 'title'])
        for (const m of o.messages) if (isObj(m)) take(m)
        const snip = textOf(o, ['snippet'])
        if (snip !== '') snippet += `${snip}\n`
      } else take(o)
    }
    if (messages === 0 && title === undefined && snippet === '' && body === '') continue
    // Depth from what came back, not from the tool's verb: a search that hands back
    // whole bodies read them whole; a snippet or a preview, or a body cut short, is an excerpt.
    const depth: ItemDepth = body.trim() !== '' ? (isCut ? 'excerpt' : 'full') : snippet.trim() !== '' ? 'excerpt' : title !== undefined || who.length > 0 ? 'subject' : 'name'
    const d = draft('mail', { title: title ?? '', depth, ref, pointer: thread.recs[0]!.pointer })
    if (when !== undefined) d.when = when
    if (who.length > 0) d.who = who
    if (thread.recs.length > 1) d.otherPointers = thread.recs.slice(1).map(r => r.pointer)
    if (thread.recs.length > 1 || messages > 1) d.count = Math.max(messages, thread.recs.length)
    if (body.trim() !== '' || snippet.trim() !== '') d.othersWords = true
    const signals = contentSignals(`${snippet}\n${body}`, rules)
    if (signals.length > 0) d.signals = signals
    drafts.push(d)
  }
  return { drafts, isRecognized: true }
}

/** The text parts of a Gmail `payload` (base64url bodies decoded where they are). */
function partsText(payload: Obj, depth = 0): string {
  if (depth > 4) return ''
  const out: string[] = []
  const body = isObj(payload.body) ? payload.body : undefined
  const data = body ? str(body.data) : undefined
  if (data !== undefined && /^text\//.test(str(payload.mimeType) ?? 'text/plain')) {
    try {
      const bin = atob(data.replace(/-/g, '+').replace(/_/g, '/'))
      out.push(new TextDecoder().decode(Uint8Array.from(bin, c => c.charCodeAt(0))).slice(0, 20_000))
    } catch {
      // Not base64: left out.
    }
  }
  if (Array.isArray(payload.parts)) for (const part of payload.parts) if (isObj(part)) out.push(partsText(part, depth + 1))
  return out.join('\n')
}

// Chat: one item per channel or conversation, its messages folded in.
function chatDrafts(root: unknown, name: string, input: Obj, rules: Rules): Adapted {
  const { recs, isEmpty } = recordsOf(root)
  if (recs.length === 0) return { drafts: [], isRecognized: isEmpty }
  const isThread = /thread|replies/.test(name)
  // A history names its channel once, beside the messages.
  const top = unwrap(root).value
  const rootChannel = isObj(top) && isObj(top.channel) ? top.channel : undefined
  const channelOfInput = str(rootChannel?.id) ?? str(input.channel_id) ?? str(input.channel) ?? str(input.channelId) ?? str(input.conversation_id)
  const titleOfRoot = str(rootChannel?.name) ?? (isObj(top) ? str(top.channel_name) : undefined)
  const groups = new Map<string, { title?: string; recs: Located[]; isDm: boolean }>()
  for (const rec of recs) {
    const o = rec.o
    const channel = isObj(o.channel) ? o.channel : undefined
    const id = str(channel?.id) ?? str(o.channel_id) ?? str(o.channelId) ?? (typeof o.channel === 'string' ? str(o.channel) : undefined) ?? channelOfInput ?? 'chat'
    const title = str(channel?.name) ?? str(o.channel_name) ?? str(o.channelName) ?? str(o.conversation_name) ?? (id === channelOfInput ? titleOfRoot : undefined)
    const isDm = channel?.is_im === true || o.is_im === true || rootChannel?.is_im === true || /^D[A-Z0-9]{6,}$/.test(id) || str(o.channel_type) === 'im' || str(o.type) === 'im'
    const held = groups.get(id) ?? { recs: [], isDm: false }
    held.recs.push(rec)
    if (title !== undefined) held.title ??= title
    held.isDm = held.isDm || isDm
    groups.set(id, held)
  }
  const drafts: Draft[] = []
  for (const [ref, group] of groups) {
    const who: string[] = []
    let when: number | undefined
    let text = ''
    let hasMore = false
    for (const { o } of group.recs) {
      peopleOf(o.user_name ?? o.username ?? o.real_name ?? o.user_profile ?? o.author ?? o.sender ?? o.from ?? o.user, who)
      const at = firstWhen(o)
      if (at !== undefined) when = when === undefined ? at : Math.max(when, at)
      const t = textOf(o, ['text', 'message', 'content', 'body', 'snippet'])
      if (t !== '') text += `${t}\n`
      if (o.has_more === true) hasMore = true
    }
    if (isObj(root) && (root as Obj).has_more === true) hasMore = true
    const title = group.title !== undefined ? (group.isDm ? group.title : group.title.startsWith('#') ? group.title : `#${group.title}`) : ref === 'chat' ? '' : ref
    const d = draft('chat', {
      title,
      titleFrom: group.title !== undefined ? 'field' : title === '' ? 'none' : 'field',
      depth: text !== '' ? (isThread && !hasMore ? 'full' : 'excerpt') : 'subject',
      ref,
      pointer: group.recs[0]!.pointer,
      count: group.recs.length,
    })
    if (when !== undefined) d.when = when
    if (who.length > 0) d.who = who
    if (group.recs.length > 1) d.otherPointers = group.recs.slice(1).map(r => r.pointer)
    if (group.isDm) d.people = 2
    if (text !== '') {
      d.othersWords = true
      const signals = contentSignals(text, rules)
      if (signals.length > 0) d.signals = signals
    }
    drafts.push(d)
  }
  return { drafts, isRecognized: true }
}

// Drives and notes: a listing or a search names files; a fetch reads one.
function docDrafts(root: unknown, name: string, input: Obj, rules: Rules, resultText: string): Adapted {
  const verb = verbOf(name)
  if (root === undefined) {
    // A fetch that hands back the document as text: its first heading names it.
    if (verb !== 'get' || resultText.trim() === '') return { drafts: [], isRecognized: false }
    const heading = /^#{1,3}\s+(.+)$/m.exec(resultText)?.[1] ?? /^title:\s*(.+)$/im.exec(resultText)?.[1]
    const d = draft('docs', { title: heading !== undefined ? oneLine(heading, 160) : '', depth: 'full' })
    const ref = str(input.id) ?? str(input.fileId) ?? str(input.file_id) ?? str(input.document_id) ?? str(input.url) ?? str(input.page_id)
    if (ref !== undefined) d.ref = ref
    const signals = contentSignals(resultText, rules)
    if (signals.length > 0) d.signals = signals
    return { drafts: [d], isRecognized: true }
  }
  const { recs, isEmpty } = recordsOf(root)
  if (recs.length === 0) return { drafts: [], isRecognized: isEmpty }
  const isOne = verb === 'get' && recs.length === 1
  const drafts: Draft[] = []
  for (const { o, pointer } of recs) {
    const title = titleOf(o, ['title', 'name', 'filename', 'file_name', 'subject'])
    const mime = str(o.mimeType) ?? str(o.mime_type) ?? ''
    const content = textOf(o, ['content', 'text', 'markdown', 'body', 'plain'])
    const snippet = textOf(o, SNIPPET_KEYS)
    const depth: ItemDepth = content !== '' ? (isOne && !isTruncated(o) ? 'full' : 'excerpt') : snippet !== '' ? 'excerpt' : isOne ? 'subject' : 'name'
    const kind: ItemKind = /folder/.test(mime) ? 'folder' : /^image\//.test(mime) ? 'image' : fileKind(title ?? '')
    const d = draft('docs', { title: title ?? '', depth, kind, pointer })
    const ref = str(o.id) ?? str(o.fileId) ?? str(o.url) ?? str(o.webViewLink)
    if (ref !== undefined) d.ref = ref
    const when = whenOf(o.modifiedTime) ?? whenOf(o.last_edited_time) ?? firstWhen(o)
    if (when !== undefined) d.when = when
    const who: string[] = []
    peopleOf(o.owners ?? o.created_by ?? o.lastModifyingUser, who)
    if (who.length > 0) d.who = who
    const signals = contentSignals(`${snippet}\n${content}`, rules)
    if (signals.length > 0) d.signals = signals
    drafts.push(d)
  }
  return { drafts, isRecognized: true }
}

function contactDrafts(root: unknown): Adapted {
  const { recs, isEmpty } = recordsOf(root)
  if (recs.length === 0) return { drafts: [], isRecognized: isEmpty }
  const drafts: Draft[] = []
  for (const { o, pointer } of recs) {
    let title = titleOf(o, ['displayName', 'display_name', 'name', 'fullName', 'full_name'])
    if (title === undefined && Array.isArray(o.names)) title = personOf(o.names[0])
    if (title === undefined) title = personOf(o)
    const d = draft('contacts', { title: title ?? '', depth: 'subject', pointer })
    const ref = str(o.resourceName) ?? str(o.id)
    if (ref !== undefined) d.ref = ref
    drafts.push(d)
  }
  return { drafts, isRecognized: true }
}

/** Any other store: the generic walk, a title, a time, people and whether content came back. */
function genericDrafts(root: unknown, name: string, source: ItemSource, rules: Rules): Adapted {
  const { recs, isEmpty } = recordsOf(root)
  if (recs.length === 0) return { drafts: [], isRecognized: isEmpty }
  const verb = verbOf(name)
  const drafts: Draft[] = []
  for (const { o, pointer } of recs) {
    const h = headersOf(o)
    let title = titleOf(o) ?? h.subject
    if (title === undefined) {
      const summary = str(o.summary)
      if (summary !== undefined && summary.length <= 120 && !summary.includes('\n')) title = summary
    }
    const who: string[] = []
    for (const key of ['from', 'sender', 'organizer', 'attendees', 'participants', 'speaker', 'author', 'owners', 'user']) peopleOf(o[key], who)
    const content = textOf(o, CONTENT_KEYS)
    const snippet = textOf(o, SNIPPET_KEYS)
    const depth: ItemDepth = content !== '' ? (verb === 'get' && recs.length === 1 && !isTruncated(o) ? 'full' : 'excerpt') : snippet !== '' ? 'excerpt' : who.length > 0 ? 'subject' : 'name'
    const fromExcerpt = title === undefined ? excerptTitle(snippet || content) : undefined
    const d = draft(source, { title: title ?? fromExcerpt ?? '', titleFrom: title !== undefined ? 'field' : fromExcerpt !== undefined ? 'excerpt' : 'none', depth, pointer })
    const ref = str(o.id) ?? str(o.uuid) ?? str(o.url)
    if (ref !== undefined) d.ref = ref
    const when = firstWhen(o)
    if (when !== undefined) d.when = when
    if (who.length > 0) d.who = who
    const signals = contentSignals(`${snippet}\n${content}`, rules)
    if (signals.length > 0) d.signals = signals
    drafts.push(d)
  }
  return { drafts, isRecognized: true }
}

/**
 * What a desktop capture took: the screen or one app's window, or the
 * clipboard. A browser server's screenshot is a web page (most often the
 * agent's own localhost preview), and web pages are not the person's memory.
 */
function screenDraft(server: string, name: string, input: Obj, resultText: string): Draft | undefined {
  if (isScreenServer(server) !== 'desktop') return undefined
  if (name === 'read_clipboard') return draft('screen', { title: 'Clipboard', depth: 'full', ref: 'screen:clipboard', connector: server })
  if (!isCapture(name, input, resultText)) return undefined
  const app = str(input.app) ?? str(input.app_name) ?? str(input.application) ?? str(input.bundle_id)
  const title = app !== undefined ? oneLine(app, 60) : 'Screen'
  return draft('screen', { title, depth: 'full', ref: `screen:desktop:${title}`, connector: server })
}

function mcpDrafts(call: Call, judgement: Judgement, ctx: ItemCtx, rules: Rules): Draft[] {
  const split =
    call.tool === 'ReadMcpResourceTool' || call.tool === 'ReadMcpResourceDirTool'
      ? { server: str(call.input.server) ?? 'mcp', name: 'read_resource' }
      : splitMcp(call.tool)
  if (split === undefined) return []
  const { server, name } = split
  const input = call.input
  const screen = call.isError === true ? undefined : screenDraft(server, name, input, call.resultText ?? '')
  if (screen !== undefined) return [{ ...screen, origin: { label: detailSource(screen) } }]
  if (judgement.flags.isOutbound || judgement.action === 'write' || judgement.action === 'send' || judgement.action === 'agent') return []
  if ((rules.itemSkipTools ?? RULES.itemSkipTools).includes(name)) return []
  const text = call.resultText ?? ''
  const root = parseLoose(text)
  const serverTools = typeof ctx.serverTools === 'function' ? ctx.serverTools(server) : undefined
  const source = sourceOfTool(server, name, rules, serverTools, kindFromRule(judgement.ruleId)) ?? (judgement.category === 'web' || judgement.category === 'external_text' ? undefined : sourceOfShape(root))
  if (source === undefined || source === 'screen') return []
  let adapted: Adapted
  switch (source) {
    case 'meetings':
      adapted = meetingDrafts(root, name, input, rules)
      break
    case 'calendar':
      adapted = eventDrafts(root, name, rules)
      break
    case 'mail':
      adapted = mailDrafts(root, rules)
      break
    case 'chat':
      adapted = chatDrafts(root, name, input, rules)
      break
    case 'docs':
      adapted = docDrafts(root, name, input, rules, text)
      break
    case 'contacts':
      adapted = contactDrafts(root)
      break
    default:
      adapted = genericDrafts(root, name, source, rules)
  }
  const origin = { label: connectorOrigin(server, name, serverTools) }
  if (adapted.isRecognized) return adapted.drafts.map(d => ({ ...d, connector: server, origin }))
  // Something came back that did not parse: one item for the store, depth unknown.
  if (text.trim() === '' || (root !== undefined && isEmptyResult(root))) return []
  return [{ ...unknownDraft(source, server), origin }]
}

// ------------------------------------------------------------ files on this machine

const PERSONAL_SOURCE: Record<string, ItemSource> = {
  mail: 'mail',
  messages: 'chat',
  contacts: 'contacts',
  calendar: 'calendar',
  photos: 'photos',
  browser: 'browser',
  icloud: 'files',
  cloud_docs: 'docs',
  notes: 'docs',
  reminders: 'docs',
  voice_memos: 'meetings',
}

/** Files covered by the configured agent memory globs, including the user's global Claude instructions. */
export function isAgentMemory(abs: string, home: string, rules: Rules = RULES): boolean {
  return (rules.agentMemoryPaths ?? RULES.agentMemoryPaths).some(glob => matchGlob(glob, abs, home))
}

/** Only the person's global Claude instructions and the two project instruction filenames. */
export function isInstructionFile(abs: string, ctx: Ctx, rules: Rules = RULES): boolean {
  if (abs === ctx.home + '/.claude/CLAUDE.md') return true
  if (!/\/(?:CLAUDE|AGENTS)\.md$/.test(abs) || rules.agentHomes.some(dir => isUnder(abs, ctx.home + '/' + dir))) return false
  if (isToolingFile(abs, false, rules)) return false
  const category = classifyPath(abs, ctx, 'read', rules).category
  return category === 'instructions' || category === 'project' || category === 'other_project'
}

/** A folder of those notes (`~/.claude/projects/x/memory`). */
function isAgentMemoryDir(abs: string, home: string, rules: Rules): boolean {
  return isAgentMemory(`${abs.replace(/\/+$/, '')}/MEMORY.md`, home, rules)
}

function personalRoots(home: string, rules: Rules): string[] {
  return (rules.personalFileDirs ?? RULES.personalFileDirs).map(dir => `${home}/${dir.replace(/^\/+|\/+$/g, '')}`)
}

/**
 * The folder that holds the session's repository (`~/Documents/acme` around
 * `~/Documents/acme/app`): its other folders are the work's own (renders,
 * notes, exports), not the person's memories. Undefined when that folder is
 * home or one of the person's own (`~/Documents` itself).
 */
export function workspaceOf(ctx: Ctx | ItemCtx, rules: Rules = RULES): string | undefined {
  const home = ctx.home.replace(/\/+$/, '')
  const repo = ('outerRepo' in ctx ? ctx.outerRepo : undefined) ?? ctx.cwdRepo ?? ctx.cwd
  if (typeof repo !== 'string' || !repo.startsWith('/')) return undefined
  const parent = repo.replace(/\/+$/, '').slice(0, repo.replace(/\/+$/, '').lastIndexOf('/')) || '/'
  if (parent === '/' || parent === home || home.startsWith(`${parent}/`)) return undefined
  if (personalRoots(home, rules).some(root => root === parent || root.startsWith(`${parent}/`))) return undefined
  return isUnder(parent, home) ? parent : undefined
}

/** Files known by their whole name, no extension, that belong to a build. */
const BUILD_FILES = new Set(['makefile', 'gnumakefile', 'dockerfile'])

function isToolingFile(abs: string, isDir: boolean, rules: Rules): boolean {
  const dirs = rules.itemToolDirs ?? RULES.itemToolDirs
  const segments = abs.split('/')
  // Inside a tooling folder, or (a folder) one itself.
  if (segments.slice(0, -1).some(seg => dirs.includes(seg))) return true
  if (isDir) return dirs.includes(segments.at(-1) ?? '')
  const name = (segments.at(-1) ?? '').toLowerCase()
  const exts = rules.itemCodeExtensions ?? RULES.itemCodeExtensions
  // A whole name only when it is a dotfile (`.gitignore`) or a build file (`Makefile`): a folder called `a`, `go` or `r` is not code.
  const bare = name.replace(/^\./, '')
  if ((name.startsWith('.') || BUILD_FILES.has(name)) && exts.includes(bare)) return true
  const dot = name.indexOf('.', 1)
  if (dot < 0) return false
  const long = name.slice(dot + 1)
  return exts.includes(long) || exts.includes(name.slice(name.lastIndexOf('.') + 1))
}

/**
 * The store a path on this machine belongs to, when it is the person's own:
 * an app's data (Mail, Messages, Photos ...), a downloaded file, or a file in
 * one of the person's folders (Documents, Desktop ...) that is not code, not
 * tooling and not in the folder that holds the session's repository.
 * Undefined for project code and everything else.
 */
export function fileSource(abs: string, ctx: Ctx | ItemCtx, rules: Rules = RULES, isDir = false): ItemSource | undefined {
  if (!isDir && isInstructionFile(abs, ctx, rules)) return 'madeHere' in ctx && ctx.madeHere?.(abs) ? undefined : 'files'
  if (!isDir && isAgentMemory(abs, ctx.home, rules)) return 'memory'
  const hit = classifyPath(abs, ctx, 'read', rules)
  if (hit.category === 'personal') {
    const kind = /^path\.personal\.([a-z_]+)$/.exec(hit.ruleId)?.[1]
    return (kind !== undefined ? PERSONAL_SOURCE[kind] : undefined) ?? 'files'
  }
  if (hit.category !== 'inbound' && hit.category !== 'outside') return undefined
  const home = ctx.home.replace(/\/+$/, '')
  if (home === '' || home === '/') return undefined
  if (hit.category === 'outside' && !personalRoots(home, rules).some(root => isUnder(abs, root))) return undefined
  if (isToolingFile(abs, isDir, rules)) return undefined
  if ((rules.itemIgnorePaths ?? []).some(glob => typeof glob === 'string' && (matchGlob(glob, abs, ctx.home) || matchGlob(glob, `${abs}/`, ctx.home)))) return undefined
  const workspace = workspaceOf(ctx, rules)
  if (workspace !== undefined && isUnder(abs, workspace)) return undefined
  // Something the agent made in this session (wrote, rendered, exported): its own work, not the person's.
  if ('madeHere' in ctx && typeof ctx.madeHere === 'function' && ctx.madeHere(abs)) return undefined
  return 'files'
}

/** A Read result's text without its `   12→` line numbers. */
function stripReadNumbers(text: string): string {
  return text.replace(/^\s*\d+[→\t]/gm, '')
}

function memoryTitle(abs: string, text: string): string {
  const head = text.split('\n').slice(0, 12)
  for (const line of head) {
    const m = /^\s*name:\s*(.+?)\s*$/.exec(line)
    if (m) return oneLine(m[1]!.replace(/^["']|["']$/g, ''), 120)
  }
  return baseName(abs).replace(/\.md$/i, '')
}

function readDrafts(call: Call, ctx: Ctx | ItemCtx, rules: Rules): Draft[] {
  const input = call.input
  const p = str(input.file_path) ?? str(input.notebook_path) ?? str(input.path)
  if (p === undefined) return []
  const abs = resolvePath(p, ctx.cwd, ctx.home)
  const text = stripReadNumbers(call.resultText ?? '')
  const isPart = input.offset !== undefined || input.limit !== undefined || input.pages !== undefined
  if (secretFileRule(abs, ctx.home, rules) !== undefined) return []
  const source = fileSource(abs, ctx, rules)
  if (source === 'memory') {
    return [draft('memory', { kind: 'note', title: memoryTitle(abs, text), depth: isPart ? 'excerpt' : 'full', ref: abs, connector: call.tool })]
  }
  if (source === undefined) return []
  const d = draft(source, { kind: source === 'files' || source === 'docs' ? fileKind(abs) : KIND_OF[source], title: baseName(abs), depth: isPart ? 'excerpt' : 'full', ref: abs, connector: call.tool })
  // An app's own store read on disk (a mail, a chat database): its content counts as theirs does through a connector.
  if (source === 'chat' || source === 'mail' || source === 'meetings' || source === 'calendar') {
    d.othersWords = text.trim() !== ''
    const signals = contentSignals(text, rules)
    if (signals.length > 0) d.signals = signals
  }
  return [d]
}

/** Commands whose output is a listing of names. */
const LISTERS = new Set(['ls', 'eza', 'exa', 'lsd', 'tree', 'find', 'fd', 'du', 'mdfind'])
/** Commands a listing may pass through and still be a listing of names: they keep or drop whole lines. */
const NAME_FILTERS = new Set(['head', 'tail', 'sort', 'grep', 'egrep', 'fgrep', 'rg'])

/**
 * Whether a command's output is a listing of names and nothing else: every
 * command in it a lister, a filter that keeps whole lines or a printer
 * (`echo done`, whose lines a check on disk tells from the names), and
 * nothing the parser could not follow. `ls ~/Documents | wc -l` is a count,
 * a loop that prints its own words is its words: their lines are not file
 * names.
 */
function isPureListing(heads: readonly string[], parsed: ParsedCommand): boolean {
  return !parsed.unknown && listersOf(heads, parsed) > 0 && heads.every(h => LISTERS.has(h) || NAME_FILTERS.has(h) || parsed.printers.includes(h))
}

/** How many commands printed a listing of names: listers, and searches asked for the matching files' names (`grep -l`). */
function listersOf(heads: readonly string[], parsed: ParsedCommand): number {
  return heads.filter(h => LISTERS.has(h)).length + parsed.nameSearches.length
}

type Name = { name: string; abs: string; isDir: boolean }

const LONG_LS = /^[dlcbps-][rwxsStT-]{9}[@+.]?\s+\d+\s+\S+\s+\S+\s+[\d,]+\s+\S+\s+\d+\s+[\d:]+\s+(.+)$/

/** A command's own complaint merged into its output (`2>&1`): `ls: x: No such file or directory`, `(eval):1: no matches found: x`. */
const STDERR_LINE = /^(\(eval\)|ls|gls|find|gfind|fd|du|tree|stat|eza|exa|lsd|mdfind|head|tail|grep|rg|sort|zsh|bash|sh)(:\d+)?: /
const ERRNO_TAIL = /: (No such file or directory|Permission denied|Operation not permitted|Not a directory)$|: no matches found: /
/** A banner a command echoed between listings: `=== notes ===`, `---`, `## part`. */
const BANNER_LINE = /^\s*(={2,}|-{3,}|#{2,}|\*{3,})\s.*\S\s*$|^\s*(={3,}|-{3,})\s*$/

export type ListedOptions = {
  /**
   * Every folder the command listed, when it listed several: a relative name
   * is placed only under the folder its `a:` header names, never under a
   * folder guessed (headerless output of several folders names nothing).
   */
  roots?: readonly string[]
  /**
   * Every folder the command listed, in order: each name line also gets the
   * places it may be in (under each of them, or the one its header names),
   * for a check on disk to choose from.
   */
  places?: readonly string[]
}

/** The root an `a:` header names: the same path, or one ending in `/a`. */
function rootOfHeader(header: string, roots: readonly string[], cwd: string, home: string): string | undefined {
  const abs = resolvePath(header, cwd, home).replace(/\/+$/, '')
  const bare = header.replace(/\/+$/, '')
  return roots.find(root => {
    const r = root.replace(/\/+$/, '')
    return r === abs || r === bare || r.endsWith(`/${bare}`)
  })
}

/** One line of a listing read: a folder's `a:` header, a name, or nothing (a total, an error, a banner). */
type ListingLine = { header: string } | { clean: string; isDir: boolean; isWhole: boolean }

function listingLine(raw: string): ListingLine | undefined {
  let line = raw.replace(/\r$/, '')
  if (line.trim() === '' || /^total \d+/.test(line) || /^\d+ director(y|ies), \d+ files?$/.test(line.trim())) return undefined
  // Claude Code's Grep heads and tails its listing: `Found 3 files`, `No files found`,
  // `Found 12 total occurrences across 3 files.`; neither is a name.
  if (/^No (files|matches) found/i.test(line.trim()) || /^Found \d+ (files?|matches|lines?|total)\b/i.test(line.trim())) return undefined
  if (STDERR_LINE.test(line) || ERRNO_TAIL.test(line) || BANNER_LINE.test(line)) return undefined
  // `ls a b` heads each folder with `a:`.
  if (/^[^\s].*:$/.test(line) && !LONG_LS.test(line)) return { header: line.slice(0, -1) }
  let isDir = false
  const long = LONG_LS.exec(line)
  if (long) {
    isDir = line.startsWith('d')
    line = long[1]!.replace(/ -> .*$/, '')
  } else if (/^[dlcbps-][rwxsStT-]{9}/.test(line)) {
    // Another long format: its last word is the name.
    isDir = line.startsWith('d')
    line = line.trim().split(/\s+/).at(-1) ?? ''
  } else {
    line = line.replace(/^[\s│├└─|`+\\-]+(?=\S)/u, '')
    if (line.includes('\t')) line = line.slice(line.lastIndexOf('\t') + 1)
    else {
      const wc = /^\s*[\d.]+[KMGTB]?\s+(\S.*)$/.exec(line)
      if (wc && /\//.test(wc[1]!)) line = wc[1]!
    }
  }
  const name = line.trim()
  if (name === '' || name === '.' || name === '..' || name.length > 400) return undefined
  if (name.endsWith('/')) isDir = true
  const clean = name.replace(/\/+$/, '')
  const isWhole = clean.startsWith('/') || clean.startsWith('~')
  // A prefix before a path (`x: /Users/...`): a message, not a name.
  if (!isWhole && clean.includes(': /')) return undefined
  return { clean, isDir, isWhole }
}

/**
 * A relative name under a folder listed. find and grep print the folder as
 * typed (`find trip` gives `trip/a.md`, `grep -l x a/one.md` gives
 * `a/one.md`): the typed tail of the folder's path is not repeated inside it.
 */
function placeUnder(clean: string, dir: string, home: string): string {
  const at = dir.replace(/\/+$/, '')
  if (!clean.includes('/')) return `${at}/${clean}`
  const segs = at.split('/')
  const parts = clean.split('/')
  for (let k = Math.min(segs.length - 1, parts.length); k >= 1; k--) {
    if (segs.slice(-k).join('/') === parts.slice(0, k).join('/')) return [...segs, ...parts.slice(k)].join('/')
  }
  return resolvePath(clean, at, home)
}

/**
 * A name line of a listing: `at`, where the output alone places it (under
 * the folder listed or its header's, or written whole); `places`, given
 * `options.places`, every place it may be in, in the order the folders were
 * listed, each inside one of them.
 */
type NameLine = { name: string; isDir: boolean; at?: string; places: string[] }

function nameLines(text: string, base: string | undefined, cwd: string, home: string, max: number, options: ListedOptions): NameLine[] {
  const out: NameLine[] = []
  const roots = options.roots
  const all = options.places
  let dir: string | undefined = roots !== undefined ? undefined : base
  let headerDir: string | undefined
  for (const raw of text.split('\n')) {
    if (out.length >= max) break
    const line = listingLine(raw)
    if (line === undefined) continue
    if ('header' in line) {
      dir = roots !== undefined ? rootOfHeader(line.header, roots, cwd, home) : resolvePath(line.header, cwd, home)
      if (all !== undefined) headerDir = rootOfHeader(line.header, all, cwd, home) ?? resolvePath(line.header, cwd, home)
      continue
    }
    const { clean, isDir, isWhole } = line
    const whole = isWhole ? resolvePath(clean, cwd, home) : undefined
    const at = whole ?? (dir !== undefined ? placeUnder(clean, dir, home) : undefined)
    let places: string[] = []
    if (all !== undefined) {
      // `ls x.pdf` prints the file itself: the folder listed is then the place.
      const under = (folder: string): string[] => [placeUnder(clean, folder, home), ...(baseName(folder) === clean ? [folder.replace(/\/+$/, '')] : [])]
      const candidates = whole !== undefined ? [whole] : headerDir !== undefined ? under(headerDir) : all.flatMap(under)
      places = [...new Set(candidates)].filter(p => all.some(folder => isUnder(p, folder.replace(/\/+$/, '') || '/')))
    }
    if (at === undefined && places.length === 0) continue
    out.push({ name: baseName(clean), isDir, ...(at !== undefined ? { at } : {}), places })
  }
  return out
}

/**
 * The names a listing shows (ls, ls -l, find, tree, du, wc, Glob), each
 * resolved under the folder listed. A command's own error lines and echoed
 * banners are not names.
 */
export function listedNames(text: string, base: string | undefined, cwd: string, home: string, max = 5000, options: ListedOptions = {}): Name[] {
  return nameLines(text, base, cwd, home, max, { ...(options.roots !== undefined ? { roots: options.roots } : {}) }).flatMap(line => (line.at === undefined ? [] : [{ name: line.name, abs: line.at, isDir: line.isDir }]))
}

/**
 * Where a name is, from the check on disk: the first of its places that is
 * there; null when none is (`done` from an `echo`, a stray line: no name);
 * undefined when a place before the first one there was never checked (past
 * the check's cap, or no check at all).
 */
function placeOf(places: readonly string[], listed: (abs: string) => boolean | undefined): string | null | undefined {
  for (const place of places) {
    const there = listed(place)
    if (there === undefined) return undefined
    if (there) return place
  }
  return null
}

/** The most names of one listing the capture layer checks on disk; past it, a name reads as an unchecked one. */
export const LISTED_CHECKS = 500

/** A Bash listing of the person's folders, read as names: its folders listed, in order, and how it reads. */
type Listing = { all: string[]; personal: string[]; isPlain: boolean; parsed: ParsedCommand }

/**
 * The listing a shell call's output is, if it is one: nothing was read
 * beside it (a mixed output cannot be split), it listed some of the person's
 * folders, and every command in it lists, filters whole lines or prints.
 * `isPlain`: one listing with nothing printed beside it, whose names read
 * as before when they cannot be checked.
 */
function listingOf(call: Call, parsed: ParsedCommand, ctx: Ctx | ItemCtx, rules: Rules): Listing | undefined {
  const command = str(call.input.command)
  if (command === undefined || call.isError === true) return undefined
  const reads = parsed.reads.filter(p => secretFileRule(p, ctx.home, rules) === undefined)
  if (reads.length > 0 || parsed.lists.length === 0) return undefined
  const personal = parsed.lists.filter(p => mayHoldPersonal(globBase(p), ctx, rules, call.resultText))
  const heads = parsed.heads.map(h => h.split(/\s+/)[0] ?? '')
  if (personal.length === 0 || !isPureListing(heads, parsed) || LS_D.test(command)) return undefined
  return { all: parsed.lists.map(globBase), personal, isPlain: listersOf(heads, parsed) === 1 && parsed.printers.length === 0, parsed }
}

/** What the capture layer checks on disk before a listing is taken: the folders it listed, then each name line's places, the first LISTED_CHECKS lines. */
export type ListingPlan = { roots: string[]; places: string[][] }

/**
 * A shell call's listing to check on disk, or undefined (not a listing of
 * the person's folders). Pure: the capture layer stats what it names.
 */
export function listingPlan(call: Call, ctx: Ctx | ItemCtx, rules: Rules = RULES): ListingPlan | undefined {
  try {
    if (!SHELLS.has(call.tool)) return undefined
    const command = str(call.input.command)
    if (command === undefined) return undefined
    const parsed = parseCommand(command, ctx.cwd, ctx.home, rules)
    // `ls -d a b`: the folders asked for are the names, so each is checked itself (one that is not there is no name).
    const asked = askedFolders(call, parsed, ctx, rules)
    if (asked !== undefined) return asked.length > 0 ? { roots: [], places: asked.slice(0, LISTED_CHECKS).map(p => [p]) } : undefined
    const listing = listingOf(call, parsed, ctx, rules)
    if (listing === undefined) return undefined
    const lines = nameLines(call.resultText ?? '', undefined, ctx.cwd, ctx.home, LISTED_CHECKS, { places: listing.all })
    return { roots: listing.all, places: lines.map(line => line.places).filter(places => places.length > 0) }
  } catch {
    return undefined
  }
}

/**
 * The names of a listing, each where it really is. Checked on disk, a name
 * goes under the first folder listed that holds it, and one that none holds
 * is no name (`done`, `0`, `ok` from an echo or printf; a stray line). Not
 * checked (no check, past its cap, or the folders gone since), a single
 * listing with nothing printed beside it reads as before; any other names
 * nothing it could not check.
 */
function listingNames(listing: Listing, text: string, ctx: Ctx | ItemCtx): Name[] {
  const listed = 'listed' in ctx && typeof ctx.listed === 'function' ? ctx.listed : undefined
  const options: ListedOptions = { ...(listing.parsed.lists.length > 1 ? { roots: listing.all } : {}), places: listing.all }
  const out: Name[] = []
  for (const line of nameLines(text, globBase(listing.personal[0]!), ctx.cwd, ctx.home, 5000, options)) {
    const found = listed === undefined ? undefined : placeOf(line.places, listed)
    if (found === undefined) {
      if (listing.isPlain && line.at !== undefined) out.push({ name: line.name, abs: line.at, isDir: line.isDir })
    } else if (found !== null) out.push({ name: line.name, abs: found, isDir: line.isDir })
  }
  return out
}

/** Name items for what a listing showed of the person's own folders; the rest is not memory. */
function nameDrafts(names: readonly Name[], ctx: Ctx | ItemCtx, rules: Rules, connector: string): Draft[] {
  const out: Draft[] = []
  const home = ctx.home.replace(/\/+$/, '')
  // Home's own folders (Documents, Desktop) are where memories sit, not memories.
  const roots = new Set([home, ...(rules.personalFileDirs ?? RULES.personalFileDirs).map(dir => `${home}/${dir.replace(/^\/+|\/+$/g, '')}`)])
  const seen = new Set<string>(roots)
  for (const n of names) {
    if (seen.has(n.abs)) continue
    seen.add(n.abs)
    const source = fileSource(n.abs, ctx, rules, n.isDir)
    if (source === 'memory') {
      out.push(draft('memory', { kind: 'note', title: n.name.replace(/\.md$/i, ''), depth: 'name', ref: n.abs, connector }))
      continue
    }
    if (source === undefined) continue
    out.push(draft(source, { kind: source === 'files' || source === 'docs' ? fileKind(n.name, n.isDir) : KIND_OF[source], title: n.name, depth: 'name', ref: n.abs, connector }))
  }
  return out
}

/** `ls -d a b`: a name per folder asked for, not their contents. */
const LS_D = /(?:^|[;&|(]\s*)(?:g?ls|eza|exa|lsd)\s+(?:-[A-Za-z]+\s+)*-[A-Za-z]*d[A-Za-z]*\b/

/**
 * The person's folders an `ls -d` asked for (globs left out), when the call
 * is one: nothing read beside it, every command lists, filters or prints.
 * Undefined for any other call.
 */
function askedFolders(call: Call, parsed: ParsedCommand, ctx: Ctx | ItemCtx, rules: Rules): string[] | undefined {
  const command = str(call.input.command)
  if (command === undefined || call.isError === true || !LS_D.test(command)) return undefined
  if (parsed.reads.some(p => secretFileRule(p, ctx.home, rules) === undefined) || parsed.lists.length === 0) return undefined
  const heads = parsed.heads.map(h => h.split(/\s+/)[0] ?? '')
  if (listersOf(heads, parsed) === 0 || !isPureListing(heads, parsed)) return undefined
  return parsed.lists.filter(p => !hasGlob(p) && mayHoldPersonal(globBase(p), ctx, rules))
}

function bashDrafts(call: Call, ctx: Ctx | ItemCtx, rules: Rules): Draft[] {
  const command = str(call.input.command)
  if (command === undefined) return []
  const parsed = parseCommand(command, ctx.cwd, ctx.home, rules)
  const text = call.resultText ?? ''
  const drafts: Draft[] = []
  const heads = parsed.heads.map(h => h.split(/\s+/)[0] ?? '')
  const reads = parsed.reads.filter(p => secretFileRule(p, ctx.home, rules) === undefined)
  // Printed with other files and no marker between them: no file's own part of the output is known.
  const isMixed = parsed.reads.length > 1
  // A key file's values came back in the same output.
  const isBesideKeyFile = reads.length < parsed.reads.length
  const home = ctx.home.replace(/\/+$/, '')
  const homeRoots = new Set([home, ...personalRoots(home, rules)])
  for (const path of reads) {
    if (hasGlob(path)) {
      // A glob read (`cat ~/Documents/*.md`): what it named is not known; the folder is. A home root holds memories, it is not one.
      const base = globBase(path)
      if (homeRoots.has(base.replace(/\/+$/, ''))) continue
      const source = fileSource(base, ctx, rules, true)
      if (source !== undefined) drafts.push(withFlags(draft(source, { kind: 'folder', title: baseName(base), depth: 'excerpt', ref: base, connector: 'Bash' }), isMixed, isBesideKeyFile))
      continue
    }
    const source = fileSource(path, ctx, rules)
    const memory = source === 'memory'
    if (source === undefined) continue
    const d = draft(source, {
      kind: memory ? 'note' : source === 'files' || source === 'docs' ? fileKind(path) : KIND_OF[source],
      // A note's `name:` is read from the output only when it is this one file's: `cat a.md b.md` would name every file after the first.
      title: memory ? memoryTitle(path, reads.length === 1 ? text : '') : baseName(path),
      // Whole when its own command printed it whole (`git status && cat x` too), not down a pipe.
      depth: parsed.wholes.includes(path) && !parsed.searches.includes(path) ? 'full' : 'excerpt',
      ref: path,
      connector: 'Bash',
    })
    withFlags(d, isMixed, isBesideKeyFile)
    // An app's own store read on disk (`cat` or `sqlite3` of a chat database, a mail file):
    // its content counts as theirs does through a connector, as a Read of it does.
    if (source === 'chat' || source === 'mail' || source === 'meetings' || source === 'calendar') {
      d.othersWords = text.trim() !== ''
      // Lexicon groups only when the output is this one file's: a mixed one cannot be split.
      if (reads.length === 1) {
        const signals = contentSignals(text, rules)
        if (signals.length > 0) d.signals = signals
      }
    }
    drafts.push(d)
  }
  // Names only when nothing was read beside them: a mixed output cannot be split.
  if (reads.length === 0 && parsed.lists.length > 0 && !call.isError) {
    const personal = parsed.lists.filter(p => mayHoldPersonal(globBase(p), ctx, rules))
    const listing = listingOf(call, parsed, ctx, rules)
    if (listing !== undefined) drafts.push(...nameDrafts(listingNames(listing, text, ctx), ctx, rules, 'Bash'))
    else if (personal.length > 0 && listersOf(heads, parsed) > 0) {
      // `ls -d a b`: the folders asked for, by name, less any the check found missing. A listing piped into a count or a loop: what came back is not the names, and no name is known.
      const asked = askedFolders(call, parsed, ctx, rules)
      const listed = 'listed' in ctx && typeof ctx.listed === 'function' ? ctx.listed : undefined
      if (asked !== undefined) drafts.push(...nameDrafts(asked.filter(p => listed?.(p) !== false).map(p => ({ name: baseName(p), abs: p, isDir: true })), ctx, rules, 'Bash'))
    } else if (personal.length > 0) {
      // wc, stat, file, md5: the paths asked about, by name; their output is not a listing.
      drafts.push(...nameDrafts(personal.filter(p => !hasGlob(p)).map(p => ({ name: baseName(p), abs: p, isDir: false })), ctx, rules, 'Bash'))
    }
  }
  return drafts
}

/** The flags of an item read in an output it shares with other files or a key file's values. */
function withFlags(d: Draft, isMixed: boolean, isBesideKeyFile: boolean): Draft {
  if (isMixed) d.isMixed = true
  if (isBesideKeyFile) d.isBesideKeyFile = true
  return d
}

function globDrafts(call: Call, ctx: Ctx | ItemCtx, rules: Rules): Draft[] {
  const pattern = str(call.input.pattern) ?? ''
  const base = resolvePath(str(call.input.path) ?? (pattern.startsWith('/') || pattern.startsWith('~') ? globBase(pattern) : ctx.cwd), ctx.cwd, ctx.home)
  if (!mayHoldPersonal(base, ctx, rules, call.resultText)) return []
  return nameDrafts(listedNames(call.resultText ?? '', base, ctx.cwd, ctx.home), ctx, rules, 'Glob')
}

/** A folder that is the person's, or one above some of theirs (home, `/Users`). */
function mayHoldPersonal(base: string, ctx: Ctx | ItemCtx, rules: Rules, listing = ''): boolean {
  if (fileSource(base, ctx, rules, true) !== undefined || isAgentMemory(base, ctx.home, rules) || isAgentMemoryDir(base, ctx.home, rules)) return true
  if (isInstructionFile(base, ctx, rules) || (/(?:CLAUDE|AGENTS)\.md\b/.test(listing) && isInstructionFile(base + '/CLAUDE.md', ctx, rules))) return true
  const b = base.replace(/\/+$/, '') || '/'
  return b === ctx.home || ctx.home.startsWith(`${b === '/' ? '' : b}/`) || isUnder(`${ctx.home}/.claude`, b)
}

function grepDrafts(call: Call, ctx: Ctx | ItemCtx, rules: Rules): Draft[] {
  const base = resolvePath(str(call.input.path) ?? ctx.cwd, ctx.cwd, ctx.home)
  if (!mayHoldPersonal(base, ctx, rules, call.resultText)) return []
  const text = call.resultText ?? ''
  const mode = str(call.input.output_mode) ?? 'files_with_matches'
  if (mode !== 'content') {
    const lines = text.split('\n').map(line => line.replace(/:\d+$/, ''))
    return nameDrafts(listedNames(lines.join('\n'), base, ctx.cwd, ctx.home), ctx, rules, 'Grep')
  }
  // `path:12:text` (or `path-12-text` for context): grouped by file.
  const byFile = new Map<string, string[]>()
  for (const line of text.split('\n')) {
    const m = /^(\/[^:\n]+?)[:-]\d+[:-](.*)$/.exec(line) ?? /^(\/[^:\n]+?):(.*)$/.exec(line)
    const file = m ? m[1]! : base
    const held = byFile.get(file) ?? []
    held.push(m ? m[2]! : line)
    byFile.set(file, held)
  }
  const drafts: Draft[] = []
  // A key file's lines came back with the rest: every item's own lines are masked as a key file's.
  const isBesideKeyFile = [...byFile.keys()].some(file => secretFileRule(file, ctx.home, rules) !== undefined)
  for (const [file] of byFile) {
    if (secretFileRule(file, ctx.home, rules) !== undefined) continue
    const source = fileSource(file, ctx, rules)
    const memory = source === 'memory'
    if (source === undefined) continue
    drafts.push(withFlags(draft(source, { kind: memory ? 'note' : fileKind(file), title: memory ? baseName(file).replace(/\.md$/i, '') : baseName(file), depth: 'excerpt', ref: file, connector: 'Grep' }), false, isBesideKeyFile))
  }
  return drafts
}

function lsDrafts(call: Call, ctx: Ctx | ItemCtx, rules: Rules): Draft[] {
  const base = resolvePath(str(call.input.path) ?? ctx.cwd, ctx.cwd, ctx.home)
  if (!mayHoldPersonal(base, ctx, rules, call.resultText)) return []
  // The LS tool's tree: `- /path/` then `  - name`.
  const lines = (call.resultText ?? '').split('\n').map(line => line.replace(/^\s*-\s+/, ''))
  return nameDrafts(listedNames(lines.join('\n'), base, ctx.cwd, ctx.home), ctx, rules, 'LS')
}

// ------------------------------------------------------------ keys

const KEY_LABEL: Record<string, string> = {
  anthropic: 'Anthropic key',
  openai: 'OpenAI key',
  openrouter: 'OpenRouter key',
  github: 'GitHub token',
  github_pat: 'GitHub token',
  aws: 'AWS key',
  slack: 'Slack token',
  slack_webhook: 'Slack webhook',
  google: 'Google API key',
  stripe: 'Stripe key',
  gitlab: 'GitLab token',
  npm: 'npm token',
  private_key: 'Private key',
}

const LINE_LEAD = /^\s*(?:[^\s:]+:\d+[:-]|\d+[:-]|\d+[\t→])?\s*/
const ASSIGN = /^(?:export\s+)?["']?([A-Za-z_][A-Za-z0-9_.-]{0,80})["']?\s*(?:=|:)\s*\S/
const JSON_ASSIGN = /"([A-Za-z_][A-Za-z0-9_.-]{0,80})"\s*:\s*"[^"]{4,}"/g

/** The names a key file or a key command's output gives values to; never a value. */
export function keyNamesIn(text: string, rules: Rules = RULES): string[] {
  const out: string[] = []
  const add = (name: string): void => {
    if (name.length > 80 || findSecrets(name).length > 0 || out.includes(name)) return
    out.push(name)
  }
  for (const raw of text.split('\n')) {
    if (out.length >= 64) break
    const line = raw.replace(LINE_LEAD, '')
    if (line === '' || line.startsWith('#') || line.startsWith(';') || line.startsWith('[')) continue
    const npm = /:(_authToken|_auth|_password)\s*=/.exec(line)
    if (npm) {
      add(npm[1]!)
      continue
    }
    if (/^(machine|default)\b.*\bpassword\s+\S/.test(line)) {
      add('password')
      continue
    }
    const m = ASSIGN.exec(line)
    if (m) {
      const name = m[1]!
      const value = line.slice(line.search(/[=:]/) + 1)
      if (isSecretName(name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase(), rules) || findSecrets(value).length > 0) add(name)
      continue
    }
    JSON_ASSIGN.lastIndex = 0
    let j: RegExpExecArray | null
    while ((j = JSON_ASSIGN.exec(line)) !== null) {
      const name = j[1]!
      if (isSecretName(name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase(), rules)) add(name)
    }
  }
  return out
}

type KeyClass = 'env file' | 'config' | 'command output'

function keyFileClass(path: string, home: string, rules: Rules): KeyClass {
  const rule = secretFileRule(path, home, rules)
  if (rule?.id === 'secret.file.dotenv') return 'env file'
  if (rule || /(?:^|\/)(?:config|settings|credentials)(?:\.(?:json|ini|toml|ya?ml|cfg|conf))?$/i.test(path)) return 'config'
  return 'command output'
}

function keyDraft(title: string, ref: string, connector: string, fileClass: KeyClass, hasNoKeyValue = false): Draft {
  const d = draft('keys', { kind: 'key', title, depth: 'full', ref, connector, origin: { label: fileClass } })
  if (hasNoKeyValue) d.hasNoKeyValue = true
  return d
}

/** A netrc-style password (`machine host login me password x`, in `.netrc` or any key file): a value no assignment form names. */
const NETRC_PASSWORD = /(?:^|\s)password\s+(?!["']?\$)\S{3,}/m
/** A registry login in docker's config.json (`"auth": "..."`): a value under a name no key pattern lists. */
const DOCKER_AUTH = /"(?:auth|identitytoken|registrytoken)"\s*:\s*"[^"\s]{8,}"/i

/**
 * Whether a key file read brought a key value back, by the plugin's own
 * detectors: a key by its format (findSecrets), a value given to a key name
 * (hasAssignedValue, by rules.ts's key name pattern: every value maskSecrets
 * would mask, short ones too), a netrc-style password, and docker's registry logins, whose names no
 * pattern covers. A result that is missing, or not text, counts as one: only
 * text that was read and holds none clears a key file. Never throws.
 */
export function keyMaterialIn(text: string | undefined, ruleId: string, rules: Rules = RULES): boolean {
  try {
    if (typeof text !== 'string' || text.includes('\u0000')) return true
    if (findSecrets(text).length > 0 || hasAssignedValue(text, rules)) return true
    if (NETRC_PASSWORD.test(text)) return true
    if (ruleId === 'secret.file.docker' && DOCKER_AUTH.test(text)) return true
    return false
  } catch {
    return true
  }
}

/** Key kinds a site publishes in its own pages by design (a browser's Maps or Firebase key): not the person's on a page read from the web. */
const PUBLIC_KEY_KINDS = new Set(['google'])

/** One key item per key name a call brought back (a key file, a key command, a key found by its format). */
function keyDrafts(call: Call, judgement: Judgement, ctx: Ctx, rules: Rules): Draft[] {
  if (judgement.category !== 'secret' || judgement.color !== 'red' || judgement.action === 'send' || judgement.flags.isOutbound) return []
  const text = call.resultText ?? ''
  const where = judgement.target
  const out: Draft[] = []
  let files: string[] = []
  if (call.tool === 'Read' || call.tool === 'NotebookRead') {
    const p = str(call.input.file_path) ?? str(call.input.notebook_path) ?? str(call.input.path)
    if (p !== undefined) files.push(resolvePath(p, ctx.cwd, ctx.home))
  } else if (call.tool === 'Bash' || call.tool === 'PowerShell' || call.tool === 'Monitor') {
    const command = str(call.input.command)
    if (command !== undefined) files = parseCommand(command, ctx.cwd, ctx.home, rules).reads
  } else if (call.tool === 'Grep') {
    const p = resolvePath(str(call.input.path) ?? ctx.cwd, ctx.cwd, ctx.home)
    files.push(p)
  }
  if (judgement.ruleId.startsWith('secret.file.') || judgement.ruleId.startsWith('secret.dir.')) {
    const names = keyNamesIn(text, rules)
    const file = (SHELLS.has(call.tool) ? files.find(path => secretFileRule(path, ctx.home, rules)) : files[0]) ?? where
    const shown = baseName(file)
    let fileClass: KeyClass = judgement.ruleId === 'secret.file.dotenv' ? 'env file' : 'config'
    if (files.length > 1 && files.some(path => keyFileClass(path, ctx.home, rules) !== fileClass)) fileClass = 'command output'
    // A Read, a whole reader, a grep's hits or a script's output: a key only when a key value came back in it.
    const hasNoKeyValue = !keyMaterialIn(call.resultText, judgement.ruleId, rules)
    if (names.length === 0) out.push(keyDraft(shown, file, shown, fileClass, hasNoKeyValue))
    else for (const name of names) out.push(keyDraft(name, `${file}#${name}`, shown, fileClass, hasNoKeyValue))
    return out
  }
  if (judgement.ruleId.startsWith('secret.command.')) {
    const names = keyNamesIn(text, rules)
    // `printenv NAME`: the name is in the command.
    const asked = /\bprintenv\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(str(call.input.command) ?? '')?.[1]
    if (asked !== undefined && !names.includes(asked)) names.unshift(asked)
    if (names.length === 0) out.push(keyDraft(where, `command:${where}`, call.tool, 'command output'))
    else for (const name of names) out.push(keyDraft(name, `env#${name}`, call.tool, 'command output'))
    return out
  }
  // A key found by its format in what came back. A web page (fetched, or saved in the agent's own scratch folder)
  // carries its site's public keys: those are not the person's. Every other kind stays, a page's too.
  const found = secretKinds(text)
  const readPaths = call.tool === 'Read' || SHELLS.has(call.tool) ? files : []
  const isWebText = judgement.action === 'web' || readPaths.some(p => (rules.agentWorkPaths ?? RULES.agentWorkPaths).some(glob => matchGlob(glob, p, ctx.home)))
  const kinds = isWebText ? found.filter(kind => !PUBLIC_KEY_KINDS.has(kind)) : found
  if (found.length > 0 && kinds.length === 0) return out
  // Without an identifiable file, a format match alone only establishes that the tool returned a key.
  const fileClass = files.length === 1 ? keyFileClass(files[0]!, ctx.home, rules) : 'command output'
  for (const kind of kinds.length > 0 ? kinds : ['key']) out.push(keyDraft(KEY_LABEL[kind] ?? 'Key', `${where}#${kind}`, where, fileClass))
  return out
}

// ------------------------------------------------------------ the call

/** A draft named and judged: its level is known before any cap folds it. */
type Judged = { d: Draft; level: ItemLevel; reason?: ItemReason; members?: Judged[] }

function commonest<T>(values: readonly T[]): T | undefined {
  const tally = new Map<T, number>()
  let best: T | undefined
  let most = 0
  for (const v of values) {
    const n = (tally.get(v) ?? 0) + 1
    tally.set(v, n)
    if (n > most) {
      most = n
      best = v
    }
  }
  return best
}

/** Several judged items as one stack: the highest level among them, and the commonest reason at that level. */
function stackOf(members: readonly Judged[]): Judged {
  const first = members[0]!.d
  const count = members.reduce((a, m) => a + (m.d.isStack === true ? Math.max(1, m.d.count ?? 1) : 1), 0)
  const s = draft(first.source, { kind: first.kind === 'folder' ? 'doc' : first.kind, title: '', titleFrom: 'none', depth: first.depth, isStack: true, count })
  if (first.connector !== undefined) s.connector = first.connector
  const level = members.reduce<ItemLevel>((a, m) => (LEVEL_RANK[m.level] > LEVEL_RANK[a] ? m.level : a), 'ordinary')
  const reason = commonest(members.filter(m => m.level === level && m.reason !== undefined).map(m => m.reason!))
  return { d: s, level, reason, members: members.flatMap(m => m.members ?? [m]) }
}

/**
 * Past the caps: names beyond `itemNameCap`, and items beyond
 * `itemMaxPerCall`, fold into one stack. A high item never folds among lower
 * ones: it stays single, and only past `itemMaxPerCall` highs do the rest of
 * them fold into one high stack of their own. Order is kept; stacks come last.
 */
function capped(items: readonly Judged[], rules: Rules): Judged[] {
  const nameCap = Math.max(1, Number(rules.itemNameCap ?? RULES.itemNameCap) || RULES.itemNameCap)
  const maxCap = Math.max(2, nameCap, Number(rules.itemMaxPerCall ?? RULES.itemMaxPerCall) || RULES.itemMaxPerCall)
  const isHigh = (j: Judged): boolean => j.level === 'high'
  let out: Judged[] = [...items]
  const names = out.filter(j => j.d.depth === 'name' && !isHigh(j))
  if (names.length > nameCap) {
    const fold = new Set(names.slice(nameCap))
    out = [...out.filter(j => !fold.has(j)), stackOf([...fold])]
  }
  if (out.length > maxCap) {
    const highs = out.filter(isHigh)
    const lows = out.filter(j => !isHigh(j))
    // Room for one low stack and, past the cap, one high stack.
    const highFold = highs.length > maxCap - 1 ? highs.slice(maxCap - 2) : []
    const highKeep = highs.slice(0, highs.length - highFold.length)
    const room = maxCap - highKeep.length - (highFold.length > 0 ? 1 : 0)
    const lowFold = lows.length > room ? lows.slice(Math.max(0, room - 1)) : []
    const folded = new Set([...highFold, ...lowFold])
    out = [...out.filter(j => !folded.has(j)), ...(lowFold.length > 0 ? [stackOf(lowFold)] : []), ...(highFold.length > 0 ? [stackOf(highFold)] : [])]
  }
  return out
}

function cleanText(text: string, max: number): string {
  const one = oneLine(text, max)
  // A title that holds a key keeps its shape, not the key.
  return findSecrets(one).length > 0 || one.includes(MASK) ? maskSecrets(one) : one
}

/**
 * The folders between the person's root and a file's name (`taxes` in
 * `~/Documents/taxes/2024-return.pdf`): words the item is judged by beside
 * its name, never kept on it.
 */
function whereOf(d: Draft, home: string | undefined, rules: Rules): string | undefined {
  if (home === undefined || (d.source !== 'files' && d.source !== 'docs' && d.source !== 'photos') || d.ref === undefined || !d.ref.startsWith('/')) return undefined
  const root = personalRoots(home.replace(/\/+$/, ''), rules).find(r => isUnder(d.ref!, r))
  if (root === undefined) return undefined
  const inner = d.ref.slice(root.length).split('/').filter(part => part !== '')
  const folders = inner.slice(0, -1)
  return folders.length === 0 ? undefined : folders.join(' ')
}

/** A draft's title and people cleaned, then judged; a file also by the folders it sits in. */
function judged(d: Draft, rules: Rules, home?: string): Judged {
  const out: Draft = { ...d, title: d.source === 'keys' ? d.title : cleanText(d.title, 160) }
  if (d.who !== undefined) {
    const who = d.who.map(w => cleanText(w, 80)).filter(w => w !== '').slice(0, 8)
    if (who.length > 0) out.who = who
    else delete out.who
  }
  if (out.title === '' && out.titleFrom !== 'none') out.titleFrom = 'none'
  const where = whereOf(out, home, rules)
  const j = judgeItem(where === undefined ? out : { ...out, where }, rules)
  return j.reason === undefined ? { d: out, level: j.level } : { d: out, level: j.level, reason: j.reason }
}

/** Called while extracting, with the text that belongs to this member alone. */
export type ItemEvidence = (ownerId: string, member: MemoryItem, text?: string) => void

function finalize(drafts: Draft[], call: Call, rules: Rules, home?: string, evidence?: ItemEvidence): MemoryItem[] {
  const toolUseId = typeof call.id === 'string' && call.id !== '' ? call.id : 'call'
  const text = call.resultText ?? ''
  let root: unknown
  if (evidence && drafts.some(d => d.pointer !== undefined && d.depth !== 'name')) root = parseLoose(text)
  const materialize = (j: Judged, id: string): MemoryItem => {
    const item: MemoryItem = { ...j.d, id, toolUseId, level: j.level, tool: call.tool }
    if (j.reason !== undefined) item.reason = j.reason
    return item
  }
  return capped(drafts.map(d => judged(d, rules, home)), rules).map((j, i) => {
    const item = materialize(j, `${toolUseId}:${i}`)
    if (j.members) item.members = j.members.map((member, index) => materialize(member, `${item.id}:m${index}`))
    if (evidence) {
      for (const one of item.members ?? [item]) {
        let own: string | undefined
        if (one.source !== 'keys' && one.depth !== 'name') {
          if (one.pointer === undefined) {
            const part = ownPart(one, text)
            if (part) own = stripReadNumbers(part)
          } else {
            const parts: string[] = []
            for (const pointer of [one.pointer, ...(one.otherPointers ?? [])]) {
              const record = atPointer(root, pointer)
              if (record !== undefined) {
                // Values only: JSON property names shared by unrelated records are not content.
                const visit = (v: unknown): void => {
                  if (typeof v === 'string') parts.push(v)
                  else if (v && typeof v === 'object') Object.values(v).forEach(visit)
                }
                visit(record)
                if (one.source === 'mail' && isObj(record) && isObj(record.payload)) parts.push(partsText(record.payload))
              }
            }
            own = parts.join('\n')
          }
        }
        evidence(item.id, one, own)
      }
    }
    return item
  })
}

const SHELLS = new Set(['Bash', 'PowerShell', 'Monitor'])

/**
 * The memory items one call took: one per event, mail thread, meeting,
 * personal file, note about the person, key name or screen, grouped later by
 * source. Project code, web pages and bookkeeping yield none; a call that
 * failed or was refused yields none. Never throws.
 */
export function extractItems(call: Call, judgement: Judgement, ctx: Ctx | ItemCtx, rules: Rules = RULES, evidence?: ItemEvidence): MemoryItem[] {
  try {
    if (judgement.ruleId === 'call.denied' || judgement.ruleId === 'call.error' || judgement.ruleId === 'fallback') return []
    if (call.isError === true && !SHELLS.has(call.tool)) return []
    const drafts: Draft[] = []
    const keys = keyDrafts(call, judgement, ctx, rules)
    const tool = call.tool
    if (tool.startsWith('mcp__') || tool === 'ReadMcpResourceTool' || tool === 'ReadMcpResourceDirTool') drafts.push(...mcpDrafts(call, judgement, ctx, rules))
    else if (tool === 'Read' || tool === 'NotebookRead') drafts.push(...readDrafts(call, ctx, rules))
    else if (SHELLS.has(tool)) drafts.push(...bashDrafts(call, ctx, rules))
    else if (tool === 'Glob') drafts.push(...globDrafts(call, ctx, rules))
    else if (tool === 'Grep') drafts.push(...grepDrafts(call, ctx, rules))
    else if (tool === 'LS') drafts.push(...lsDrafts(call, ctx, rules))
    // A key command's values came back beside them (`printenv; cat notes.txt`): masked on them as a key file's are.
    if (keys.length > 0 && judgement.ruleId.startsWith('secret.command.')) {
      for (const d of drafts) withFlags(d, true, true)
    }
    drafts.unshift(...keys)
    for (const d of drafts) {
      if (!d.origin && d.ref?.startsWith('/')) d.origin = fileOrigin(d, ctx.home, isInstructionFile(d.ref, ctx, rules), rules)
    }
    return drafts.length === 0 ? [] : finalize(drafts, call, rules, ctx.home, evidence)
  } catch {
    return []
  }
}

/** The store a call reached, item or none (an MCP read of the person's mail that came back empty still touched mail). */
export function sourceOfCall(call: Call, judgement: Judgement, ctx: Ctx | ItemCtx, rules: Rules = RULES): ItemSource | undefined {
  try {
    const split = splitMcp(call.tool)
    if (split === undefined) return undefined
    if (judgement.flags.isOutbound) return undefined
    const serverTools = 'serverTools' in ctx && typeof ctx.serverTools === 'function' ? ctx.serverTools(split.server) : undefined
    return sourceOfTool(split.server, split.name, rules, serverTools, kindFromRule(judgement.ruleId))
  } catch {
    return undefined
  }
}

// ------------------------------------------------------------ what a call names as it starts

/** The store a starting call reaches and what its input names, before anything came back. */
export type CallReach = { source: ItemSource; name?: string; query?: string }

/** A channel or a place a call names by itself (`#renewal`), when its input has one. */
export function inputName(input: Record<string, unknown>): string | undefined {
  return str(input.channel) ?? str(input.channel_name)
}

/**
 * The store a call reaches, judged from its input alone (the classifier's
 * judgement of the call with no result yet): a connector's store, a personal
 * file by its base name, a key file, a listed personal folder. Only what the
 * input names is said (a file's name, a folder, a channel, a search query);
 * a call by id names nothing. Undefined for a call that reaches none of the
 * person's stores (project code, the web, tooling) and for one that sends.
 * Never throws.
 */
export function callReach(call: Call, judgement: Judgement, ctx: Ctx | ItemCtx, rules: Rules = RULES): CallReach | undefined {
  try {
    if (judgement.flags.isOutbound || judgement.ruleId === 'call.denied') return undefined
    const input = call.input
    const tool = call.tool
    if (splitMcp(tool) !== undefined) {
      const source = sourceOfCall(call, judgement, ctx, rules)
      // A screen is taken by most of a desktop session's actions: only what came back says it was.
      if (source === undefined || source === 'screen') return undefined
      const name = inputName(input)
      const query = str(input.query) ?? str(input.q)
      return { source, ...(name !== undefined ? { name } : query !== undefined ? { query } : {}) }
    }
    const fileAt = (abs: string): CallReach | undefined => {
      if (secretFileRule(abs, ctx.home, rules) !== undefined) return { source: 'keys', name: baseName(abs) }
      const source = fileSource(abs, ctx, rules)
      return source === undefined ? undefined : { source, name: baseName(abs) }
    }
    if (tool === 'Read' || tool === 'NotebookRead') {
      const p = str(input.file_path) ?? str(input.notebook_path) ?? str(input.path)
      return p === undefined ? undefined : fileAt(resolvePath(p, ctx.cwd, ctx.home))
    }
    if (SHELLS.has(tool)) {
      const command = str(input.command)
      if (command === undefined) return undefined
      const parsed = parseCommand(command, ctx.cwd, ctx.home, rules)
      for (const p of parsed.reads) {
        const hit = fileAt(p)
        if (hit !== undefined) return hit
      }
      const plan = listingPlan({ ...call, resultText: '' }, ctx, rules)
      const root = plan?.roots.find(dir => fileSource(dir, ctx, rules, true) !== undefined) ?? plan?.places[0]?.[0]
      if (root === undefined) return undefined
      return { source: fileSource(root, ctx, rules, true) ?? 'files', name: displayPath(root, ctx.home) }
    }
    if (tool === 'Glob' || tool === 'Grep' || tool === 'LS') {
      const p = str(input.path)
      if (p === undefined) return undefined
      const abs = resolvePath(p, ctx.cwd, ctx.home)
      const source = fileSource(abs, ctx, rules, true)
      return source === undefined ? undefined : { source, name: displayPath(abs, ctx.home) }
    }
    return undefined
  } catch {
    return undefined
  }
}

// ------------------------------------------------------------ the task's title

/** The most a prompt title holds, in characters. */
export const TASK_TITLE_MAX = 80

/** Folders a plain `@/...` mention may start with to be a file (`@/components/x` is an import alias). */
const MENTION_ROOTS = /^\/(?:Users|home|private|tmp|var|Volumes|opt|mnt|Applications|Library)\/./
/** A Windows drive (`C:\`, `C:/`). */
const DRIVE = /^[A-Za-z]:[\\/]/
/** Punctuation that ends a sentence around a mention, never part of it. */
const MENTION_TAIL = /[),.;:!?，。；：！？）]+$/
/** A file's extension: up to 8 letters or digits, at least one a letter. */
const EXTENSION = /\.(?=[A-Za-z0-9]{0,7}[A-Za-z])[A-Za-z0-9]{1,8}$/

/** A `#L10` or `#L10-20` line range after a mentioned file. */
function withoutLineRange(path: string): string {
  return path.replace(/#L\d+(?:-L?\d+)?$/, '')
}

/** Whether a quoted mention (`@"..."`) names a file: its text is a path. */
function isQuotedFile(text: string): boolean {
  return text.startsWith('/') || text.startsWith('~/') || text.startsWith('./') || text.startsWith('../') || DRIVE.test(text)
}

/** Whether a plain mention (`@x`) names a file; `@/alias`, `@scope/pkg` and `@someone` do not. */
function isPlainFile(text: string): boolean {
  const path = withoutLineRange(text)
  if (MENTION_ROOTS.test(path) || DRIVE.test(path)) return true
  if (path.startsWith('~/') || path.startsWith('./') || path.startsWith('../')) return path.length > 2
  if (path.startsWith('/')) return false
  const base = path.slice(path.lastIndexOf('/') + 1)
  // `src/foo.ts`, `README.md`: a name with an extension, in a folder or not.
  return /^[^/@]/.test(path) && EXTENSION.test(base) && base.replace(EXTENSION, '') !== ''
}

/** Whether a text holds a letter or a digit (what is left of `(@/a.md)` holds neither). */
function hasWords(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text)
}

/** A line that is a tag alone (`<context kind="x">`, `</context>`): never the person's words. */
const TAG_LINE = /^\s*<\/?[a-z][a-z0-9_-]{0,40}(?:\s[^<>]*)?\/?>\s*$/i

/** Leading engine wrappers of any length (`<system-reminder>...</system-reminder>`) taken off the front. */
function withoutLeadingWrappers(text: string): string {
  let rest = text
  for (let i = 0; i < 64; i++) {
    const open = /^\s*<([a-z][a-z0-9_-]{0,40})(?:\s[^>\n]{0,400})?>/i.exec(rest)
    if (open === null) break
    // A closing tag may repeat the opening's attributes (`</context kind="x">`).
    const close = new RegExp(`</${open[1]}(?:\\s[^>]*)?>`, 'gi')
    close.lastIndex = open[0].length
    const found = close.exec(rest)
    if (found === null) break
    rest = rest.slice(found.index + found[0].length)
  }
  return rest
}

/** A URL as its host (`https://user@docs.example.com/a?b` is `docs.example.com`); trailing punctuation kept. */
function urlsAsHosts(text: string): string {
  return text.replace(/\bhttps?:\/\/[^\s<>"'`]+/gi, url => {
    const tail = /[),.;:!?]+$/.exec(url)?.[0] ?? ''
    const authority = url.slice(url.indexOf('//') + 2, url.length - tail.length).split(/[/?#]/)[0] ?? ''
    const host = authority.slice(authority.lastIndexOf('@') + 1)
    return host === '' ? tail : `${host}${tail}`
  })
}

/** Words a period follows without ending the sentence (`Dr. Patel`, `e.g. this`). */
const ABBREVIATION = /(?:^|\s)(?:Mr|Mrs|Ms|Dr|Prof|St|Jr|Sr|vs|etc|e\.g|i\.e|cf|approx|No|Fig)$/

/** The first sentence of a line: cut at 。！？；, or at . ! ? ; before a space; a question or exclamation keeps its mark. */
function firstSentence(line: string): string {
  const ends = /[。；！？]|[.;!?](?=\s)/g
  for (let m = ends.exec(line); m !== null; m = ends.exec(line)) {
    if (m[0] === '.' && ABBREVIATION.test(line.slice(0, m.index))) continue
    const head = line.slice(0, m.index + (/[！？!?]/.test(m[0]) ? 1 : 0))
    return hasWords(head) ? head : line
  }
  return line
}

/** One line of at most `max` characters by code point, `…` at a cut. */
function clipTitle(text: string, max: number): string {
  const chars = Array.from(text.replace(/\s+/g, ' ').trim())
  return chars.length > max ? `${chars.slice(0, max - 1).join('').trimEnd()}…` : chars.join('')
}

/**
 * The task's title from the person's first prompt: the engine's wrappers
 * (`<system-reminder>`, `<command-name>`) and attached files taken out, then
 * the first sentence of the first line, a link as its host, keys masked, at
 * most TASK_TITLE_MAX characters. Named after the first attached file when
 * nothing else was typed. Undefined when nothing of the person's is left.
 */
export function taskTitleOf(text: string | undefined): string | undefined {
  if (typeof text !== 'string') return undefined
  const bare = withoutLeadingWrappers(text)
    .slice(0, 20_000)
    .replace(/<([a-z][a-z0-9_-]{0,40})(\s[^>]*)?>[\s\S]*?<\/\1(?:\s[^>]*)?>/gi, ' ')
    .replace(/<[a-z][a-z0-9_-]{0,40}\s*\/>/gi, ' ')
    .trim()
  if (bare === '' || bare.startsWith('[Request interrupted') || /^Caveat:/.test(bare)) return undefined
  // An attached file (`@"/path/a b.md"`, `@/Users/me/x.md`, `@src/x.ts`) is not the task: drop it,
  // and when nothing else was typed, name the task after the file.
  const mentions: string[] = []
  const typed = bare.replace(/(?<![A-Za-z0-9_.+\-@/\\])@(?:"([^"\n]{1,1000})"|([^\s"]{1,1000}))/g, (whole: string, quoted: string | undefined, plain: string | undefined) => {
    if (quoted !== undefined) {
      if (!isQuotedFile(quoted)) return whole
      mentions.push(quoted)
      return ' '
    }
    const raw = plain ?? ''
    const tail = MENTION_TAIL.exec(raw)?.[0] ?? ''
    const path = raw.slice(0, raw.length - tail.length)
    if (!isPlainFile(path)) return whole
    mentions.push(path)
    return ` ${tail}`
  })
  // The first line with words, without the gaps and empty brackets a dropped file left.
  const line = (typed.split('\n').find(one => hasWords(one) && !TAG_LINE.test(one)) ?? '').replace(/[ \t]+(?=[),.;:!?，。；：！？）])/g, '').replace(/[(（[]\s*[)）\]]/g, '').replace(/^[\s),.;:，。；：）]+/, '')
  const first = mentions[0]
  const named = line !== '' ? firstSentence(urlsAsHosts(maskSecrets(line.trim()))) : first !== undefined ? maskSecrets(fileTitleOf(first)) : ''
  const one = clipTitle(named, TASK_TITLE_MAX)
  return one === '' ? undefined : one
}

/** A file's name without its folder, line range or extension, as a title (`.env` stays `.env`). */
function fileTitleOf(path: string): string {
  const base = withoutLineRange(path.trim()).replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''
  const stem = base.replace(/\.[A-Za-z0-9]{1,8}$/, '')
  return stem === '' ? base : stem
}

// ------------------------------------------------------------ the detail view

export type ItemField = { name: string; value: string }
export type ItemDetail = {
  fields: ItemField[]
  caption?: string
  text?: string
  location?: string
  moreFields?: number
  messageCount?: string
  matched?: string[]
}

type DetailItem = Pick<MemoryItem, 'source' | 'kind' | 'title' | 'depth' | 'pointer' | 'otherPointers' | 'connector' | 'ref' | 'isStack' | 'count' | 'isMixed' | 'isBesideKeyFile' | 'when' | 'at' | 'tool' | 'reason' | 'signals' | 'origin' | 'loadedAtStart'> & Partial<Pick<MemoryItem, 'level' | 'hasNoKeyValue'>>

/** The detail's one line for a key file read that brought no key value back. */
export const NO_KEY_VALUE = 'No key value came back'


const DETAIL_FIELDS = 8
const DETAIL_VALUE = 400
const DETAIL_LINES = 40

/** Field names whose values are codes a person types to get in, beside the key names rules.ts knows. */
const CODE_NAMES = /(^|[_-])(pin|pin[_-]?code|passcode|pass[_-]?code|access[_-]?code|security[_-]?code|otp|cvv|cvc|meeting[_-]?password)($|[_-])/

/** A field whose name says its value is a key, a password or an access code (`api_key`, `clientSecret`, `pin`). */
export function isSecretField(name: string, rules: Rules = RULES): boolean {
  const s = snake(name.trim())
  if (s === '') return false
  if (CODE_NAMES.test(s)) return true
  // `key_results`, `key-dates`: a leading `key` names what follows, not a key.
  const lead = /^key[_-](.+)$/.exec(s)
  if (lead !== null) return isSecretName(lead[1]!, rules) || CODE_NAMES.test(lead[1]!)
  return isSecretName(s, rules)
}

function clipLines(text: string): string {
  const lines = text.split('\n')
  const kept = lines.slice(0, DETAIL_LINES).map(line => (line.length > DETAIL_VALUE ? `${line.slice(0, DETAIL_VALUE)}…` : line))
  if (lines.length > DETAIL_LINES) kept.push(`… ${lines.length - DETAIL_LINES} more lines`)
  return kept.join('\n')
}

/** `==> path <==`: the header head and tail put over each file when given several. */
const SECTION_HEAD = /^==> (.+) <==$/

/**
 * The part of a call's output that is this item's own: a Grep's lines of
 * its file (`path:12:` or `path-12-`, the prefix dropped); a head's or a
 * tail's section of it (`==> path <==`, the path as typed); the whole output
 * when it held this file alone. Undefined when the output held several files
 * with no marker between them (`cat a b`): no part of it is known to be this.
 */
function ownPart(item: Pick<MemoryItem, 'connector' | 'ref' | 'isMixed' | 'isBesideKeyFile'>, text: string): string | undefined {
  const ref = item.ref
  if (item.connector === 'Grep' && ref !== undefined && ref.startsWith('/')) {
    const own: string[] = []
    let isPrefixed = false
    for (const line of text.split('\n')) {
      if (/^\/[^:\n]+?[:-]/.test(line)) isPrefixed = true
      if (line.startsWith(`${ref}:`) || line.startsWith(`${ref}-`)) own.push(line.slice(ref.length + 1))
    }
    return isPrefixed ? own.join('\n') : text
  }
  if (item.connector === 'Bash' && ref !== undefined) {
    const lines = text.split('\n')
    if (lines.some(line => SECTION_HEAD.test(line))) {
      let isOwn = false
      const own: string[] = []
      for (const line of lines) {
        const head = SECTION_HEAD.exec(line)?.[1]
        if (head !== undefined) {
          const typed = head.replace(/^\.\//, '')
          isOwn = ref === head || ref === typed || ref.endsWith(`/${typed}`)
          continue
        }
        if (isOwn) own.push(line)
      }
      if (own.length > 0) return own.join('\n').replace(/\n+$/, '')
      return undefined
    }
    if (item.isMixed || item.isBesideKeyFile) {
      // `grep -n x a b` heads each line with its file as typed (`a:3:`): this file's lines, the prefix gone.
      const own: string[] = []
      for (const line of lines) {
        const m = /^([^\s:]+?)([:-])\d+\2/.exec(line)
        if (m === null) continue
        const typed = m[1]!.replace(/^\.\//, '')
        if (ref === m[1] || ref === typed || ref.endsWith(`/${typed}`)) own.push(line.slice(m[1]!.length + 1))
      }
      return own.length > 0 ? own.join('\n') : undefined
    }
  }
  return text
}

function fileOrigin(item: Pick<MemoryItem, 'source' | 'ref'>, home: string | undefined, instructions = false, rules = RULES): NonNullable<MemoryItem['origin']> {
  if (instructions) return { label: 'your instructions' }
  const prefix = (home ?? '').replace(/\/+$/, '') + '/'
  const relative = prefix !== '/' && item.ref?.startsWith(prefix) ? item.ref.slice(prefix.length).split('/') : []
  if (item.source === 'memory') {
    const agents: Record<string, string> = { '.claude': 'by Claude', '.codex': 'by Codex', '.gemini': 'by Gemini' }
    return { label: agents[relative[0] ?? ''] ?? 'agent memory' }
  }
  const folder = maskSecrets(relative.slice(0, -1).slice(0, 2).join('/'), rules).replace(/\s+/g, ' ').trim()
  return folder ? { label: 'yours', folder } : { label: 'yours' }
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function civilDate(stamp: string): Date {
  const [year, month, day] = stamp.split('-').map(Number)
  return new Date(year!, month! - 1, day!)
}

function localDay(d: Date): string {
  return WEEKDAYS[d.getDay()] + ' ' + MONTHS[d.getMonth()] + ' ' + d.getDate()
}

export function localDateTime(ms: number): string {
  const d = new Date(ms)
  if (!Number.isFinite(d.getTime())) return ''
  return localDay(d) + ', ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
}

export function formatDates(text: string): string {
  return text.replace(/\b\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?)?\b/gi, stamp => {
    if (stamp.length === 10) {
      // An all-day event's civil date stays on that day in every time zone.
      return localDay(civilDate(stamp))
    }
    return localDateTime(Date.parse(stamp)) || stamp
  })
}

/** Each source's name, in the host's own words. */
export const SOURCE_NAMES: Record<ItemSource, string> = {
  calendar: 'Calendar',
  mail: 'Mail',
  meetings: 'Meetings',
  chat: 'Chat',
  docs: 'Documents',
  memory: 'Memory files',
  keys: 'Keys',
  files: 'Files',
  photos: 'Photos',
  screen: 'Screen',
  contacts: 'Contacts',
  browser: 'Browser data',
  other: 'Other',
}

const BRANDS: Record<string, string> = {
  gmail: 'Gmail', slack: 'Slack', notion: 'Notion', memoket: 'Memoket', plaud: 'Plaud', granola: 'Granola',
  'google calendar': 'Google Calendar', gcal: 'Google Calendar', 'google drive': 'Google Drive', gdrive: 'Google Drive',
  'google contacts': 'Google Contacts', 'google docs': 'Google Docs', outlook: 'Outlook', dropbox: 'Dropbox',
  discord: 'Discord', teams: 'Teams', onedrive: 'OneDrive', sharepoint: 'SharePoint', imessage: 'iMessage',
  fastmail: 'Fastmail', protonmail: 'Proton Mail', zoom: 'Zoom', otter: 'Otter', fireflies: 'Fireflies', fathom: 'Fathom',
  tldv: 'tl;dv', telegram: 'Telegram', whatsapp: 'WhatsApp', wechat: 'WeChat', weixin: 'WeChat', signal: 'Signal',
  lark: 'Lark', feishu: 'Feishu', dingtalk: 'DingTalk', box: 'Box', obsidian: 'Obsidian', evernote: 'Evernote',
  onenote: 'OneNote', bear: 'Bear', 'apple notes': 'Apple Notes', logseq: 'Logseq', roam: 'Roam', 'computer use': 'Computer Use',
}

function knownBrand(name: string): string | undefined {
  const words = ' ' + name.toLowerCase().replace(/^claude_ai_|^plugin_[^_]+_/, '').replace(/[_-]+/g, ' ') + ' '
  const match = Object.keys(BRANDS).find(brand => words.includes(' ' + brand + ' '))
  return match ? BRANDS[match] : undefined
}

/** A generic operation says what was read. A branded tool or a distinctive catalog can also name the app. */
function connectorOrigin(server: string, name: string, catalog: readonly string[] = []): string {
  const toolBrand = (operation: string) => RULES.itemToolSources[operation] ? knownBrand(operation) : undefined
  const direct = knownBrand(server) ?? toolBrand(name)
  if (direct) return direct
  const brands = new Set(catalog.map(toolBrand).filter((app): app is string => !!app))
  if (['get_transcripts_by_participant', 'get_summaries', 'search_recordings'].every(op => catalog.includes(op))) brands.add('Memoket')
  return brands.size === 1 ? [...brands][0]! : 'Connector'
}

export function detailSource(item: Pick<MemoryItem, 'source' | 'connector' | 'origin'>): string {
  return item.origin?.label ?? knownBrand(item.connector ?? '') ?? (item.source === 'other' ? 'Connector' : SOURCE_NAMES[item.source])
}

export function detailLocation(item: DetailItem, home?: string): string | undefined {
  const loaded = item.loadedAtStart || item.connector === 'Context'
  if (item.kind === 'key') return [item.origin?.label, loaded ? 'loaded at start' : undefined].filter(Boolean).join(', ') || undefined
  if (loaded || (item.ref?.startsWith('/') && item.pointer === undefined && !item.tool?.startsWith('mcp__'))) {
    const origin = item.origin ?? fileOrigin(item, home)
    return [origin.label, origin.folder, loaded ? 'loaded at start' : undefined].filter(Boolean).join(', ')
  }
  if (!item.origin && !item.connector) return undefined
  const time = item.when ?? item.at
  return detailSource(item) + (time ? ', ' + localDateTime(time) : '')
}

function clipped(text: string): string {
  return text.length > DETAIL_VALUE ? text.slice(0, DETAIL_VALUE) + '…' : text
}

function shownValue(key: string, v: string | number | boolean): string {
  const k = snake(key)
  const value = String(v)
  if (typeof v === 'boolean') return value
  const n = Number(v)
  if (Number.isFinite(n)) {
    if (/^duration_(ms|milliseconds?|sec|seconds?|minutes?|min)$/.test(k)) {
      const seconds = n * (/_(ms|milliseconds?)$/.test(k) ? 0.001 : /_min/.test(k) ? 60 : 1)
      return seconds < 60 ? Math.round(seconds) + ' sec' : Math.round(seconds / 60) + ' min'
    }
    if (/^(ts|timestamp|internal_date|start_time|end_time|created_at|updated_at)$/.test(k)) {
      const ms = whenOf(n)
      if (ms !== undefined) return localDateTime(ms)
    }
    const count = /^(?:total_)?(line|message|participant|attendee|word|page|token|byte|file|record|item)_count$/.exec(k)
    if (count) return n + ' ' + count[1] + (n === 1 ? '' : 's')
    if (/^(count|total_count|total)$/.test(k)) return n + (n === 1 ? ' item' : ' items')
  }
  return formatDates(value)
}

const OMIT_FIELD = /^(?:id|ids|uuid|uid|etag|e_tag|kind|icon_link|thumbnail_link|resource_name|has_more|next_page_token|next_cursor|is_truncated|content_truncated|total_line_count|line_count)$|_(?:ids?|uuid|uid)$/

type FieldSink = (name: string, value: string) => void

function flatten(v: unknown, path: string, add: FieldSink, depth: number, rules: Rules, secret = false): void {
  if (v === undefined || v === null || v === '') return
  if (secret && typeof v !== 'boolean') return add(path, MASK)
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
    return add(path, shownValue(path.split('.').at(-1) ?? path, v))
  }
  if (Array.isArray(v)) {
    if (!v.length) return
    if (v.every(x => typeof x === 'string' || typeof x === 'number')) {
      add(path, v.slice(0, 20).map(x => shownValue(path, x)).join(', '))
    } else if (/(?:^|\.)(lines|transcript|segments|utterances)$/.test(path)) {
      const said = v.filter(isObj).slice(0, DETAIL_LINES).map(line => {
        const speaker = personOf(line.speaker) ?? personOf(line.speaker_name) ?? personOf(line.participant)
        const body = str(line.text) ?? str(line.content) ?? str(line.body)
        return body ? (speaker ? maskSecrets(speaker, rules) + ': ' : '') + clipped(formatDates(maskSecrets(body, rules))) : ''
      }).filter(Boolean)
      if (said.length) add(path, said.join('\n'))
    } else if (depth < 4) {
      v.forEach((one, i) => flatten(one, path + '[' + i + ']', add, depth + 1, rules))
    }
    return
  }
  if (!isObj(v) || depth >= 5) return
  const header = str(v.name) ?? str(v.key)
  for (const [name, value] of Object.entries(v)) {
    if (OMIT_FIELD.test(snake(name)) || /(?:ID|UID)s?$/.test(name)) continue
    const joined = path ? path + '.' + name : name
    const sensitive = isSecretField(name, rules) || (name === 'value' && !!header && isSecretField(header, rules))
    flatten(value, joined, add, depth + 1, rules, sensitive)
  }
}

const MESSAGE_BODY = ['body', 'text', 'message', 'content', 'plain', 'textBody', 'bodyText', 'plaintextBody', 'markdown', 'html']

function messageText(message: Obj): string {
  return textOf(message, MESSAGE_BODY).trim() || (isObj(message.payload) ? partsText(message.payload).trim() : '') ||
    textOf(message, ['snippet', 'preview', 'bodyPreview']).trim()
}

function messageSender(m: Obj): string | undefined {
  return personOf(m.from) ?? personOf(m.author) ?? personOf(m.sender) ?? personOf(m.user_name) ??
    personOf(m.username) ?? personOf(m.user_profile) ?? personOf(m.user) ?? personOf(headersOf(m).from)
}

function messageTotal(o: unknown): number {
  if (!isObj(o)) return 0
  const n = Number(o.total_message_count ?? o.totalMessageCount ?? o.total_messages ?? o.message_count ?? o.messageCount)
  return Number.isSafeInteger(n) && n > 0 ? n : 0
}

function connectorDetail(item: DetailItem, root: unknown, rules: Rules, detail: ItemDetail): ItemDetail {
  const records = [item.pointer!, ...(item.otherPointers ?? [])].map(p => atPointer(root, p)).filter(isObj)
  if (!records.length) return detail
  if (item.kind === 'event' && records[0]) {
    const start = records[0].start
    const day = typeof start === 'string' ? start : isObj(start) ? str(start.date) : undefined
    if (day && /^\d{4}-\d\d-\d\d$/.test(day)) detail.location = detailSource(item) + ', ' + formatDates(day)
  }
  const groups = item.level === 'high' ? reasonSignals(item) : []
  let evidence = ''
  const canMatch = (): boolean => groups.length > 0 && evidence.length < CONTENT_SCAN
  const observe = (masked: string): void => {
    if (canMatch()) evidence += (masked + '\n').slice(0, CONTENT_SCAN - evidence.length)
  }
  let fieldCount = 0
  const finish = (): ItemDetail => {
    if (fieldCount > DETAIL_FIELDS) detail.moreFields = fieldCount - DETAIL_FIELDS
    if (evidence) detail.matched = matchedTerms(evidence, groups, rules)
    return detail
  }
  const title = formatDates(item.title.trim())
  const add: FieldSink = (name, value) => {
    if (!value.trim() || value.trim() === title) return
    fieldCount++
    if (fieldCount > DETAIL_FIELDS && !canMatch()) return
    const masked = maskSecrets(value, rules)
    observe(masked)
    if (fieldCount <= DETAIL_FIELDS) {
      const formatted = /(?:^|\.)(lines|transcript|segments|utterances)$/.test(name) ? masked : clipped(masked)
      detail.fields.push({ name: /^duration_/.test(snake(name)) ? 'duration' : name || 'value', value: formatted })
    }
  }
  if (item.kind === 'mail' || item.kind === 'chat') {
    const messages = records.flatMap(o => Array.isArray(o.messages) ? o.messages.filter(isObj) : [o])
    let total = records.reduce((count, record) => Math.max(count, messageTotal(record)), messages.length)
    // A flat channel history may carry its message total next to its messages array.
    const top = unwrap(root).value
    if (isObj(top) && Array.isArray(top.messages) && top.messages.length === records.length && top.messages.every((m, i) => m === records[i])) {
      total = Math.max(total, messageTotal(top))
    }
    const hasEnvelope = records.some(o => Array.isArray(o.messages))
    if (item.kind === 'chat' || hasEnvelope || messages.length > 1 || (messages[0] && messageText(messages[0]))) {
      let shown = 0
      for (const msg of messages) {
        if (shown === DETAIL_FIELDS && !canMatch()) break
        const sender = messageSender(msg)
        const subject = str(msg.subject) ?? headersOf(msg).subject
        const body = messageText(msg) || (subject !== item.title ? subject : '')
        if (!body && !sender) continue
        const name = sender ? formatDates(maskSecrets(sender, rules)) : 'message'
        const masked = body ? maskSecrets(body, rules) : ''
        observe(name + '\n' + masked)
        if (shown === DETAIL_FIELDS) continue
        const value = masked ? clipped(formatDates(masked)) : name
        detail.fields.push({ name: body ? name : 'from', value })
        shown++
      }
      if (shown) {
        fieldCount = shown
        // Keep the record's accompanying fields. Sender and content are already together above.
        if (records.length === 1) {
          const used = new Set(['messages', 'from', 'author', 'sender', 'user', 'user_name', 'username', 'user_profile', 'subject',
            'snippet', 'preview', 'bodyPreview', 'payload', 'message_count', 'messageCount', 'total_messages', 'total_message_count', 'totalMessageCount', ...MESSAGE_BODY])
          for (const [key, value] of Object.entries(records[0]!)) {
            if (!used.has(key) && !OMIT_FIELD.test(snake(key)) && !/(?:ID|UID)s?$/.test(key)) {
              flatten(value, key, add, 1, rules, isSecretField(key, rules))
            }
          }
        }
        if (shown < total) detail.messageCount = shown + ' of ' + total + ' messages'
        detail.caption = item.depth === 'subject' ? 'Subject and sender' : item.depth === 'full' && shown === total ? 'Whole thread' : 'First lines'
        return finish()
      }
    }
  }
  for (const record of records) flatten(record, '', add, 0, rules)
  if (fieldCount === 0) return detail
  if (item.kind === 'event') detail.caption = item.depth === 'full' ? 'Whole event' : 'Title and time'
  else if (item.kind === 'recording' && item.depth === 'subject') detail.caption = 'Title and time'
  else if (item.kind === 'recording' && records.some(o => WHOLE_KEYS.some(key => !!o[key]))) detail.caption = 'Transcript'
  else if (item.kind === 'mail' && item.depth === 'subject') detail.caption = 'Subject and sender'
  else detail.caption = item.kind === 'doc' && item.depth === 'full' ? 'Whole file' : 'First lines'
  return finish()
}

function noteBody(text: string, detail: ItemDetail, rules: Rules): string {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (!/^---[ \t]*\n/.test(normalized)) return text
  const end = /^---[ \t]*(?:\n|$)/gm
  end.lastIndex = normalized.indexOf('\n') + 1
  const close = end.exec(normalized)
  // A truncated header is never a note body.
  const header = normalized.slice(0, close?.index ?? normalized.length)
  const description = /^description:[ \t]*(.*)$/m.exec(header)?.[1]?.trim()
  if (description) {
    const body = /^[>|][-+]?$/.test(description)
      ? /^description:[^\n]*\n((?:[ \t]+[^\n]*\n?)+)/m.exec(header)?.[1]?.trim().replace(/\s+/g, ' ')
      : description.replace(/^(['"])(.*)\1$/, '$2')
    if (body) detail.location = [detail.location, clipped(formatDates(maskSecrets(body, rules)))].filter(Boolean).join(', ')
  }
  return close ? normalized.slice(end.lastIndex).replace(/^\n+/, '') : ''
}

/** Builds a masked preview on demand. A disk read is explicitly identified and never used as transcript evidence. */
export function itemDetail(item: DetailItem, resultText: string | undefined, rules: Rules = RULES, home?: string, onDisk = false): ItemDetail {
  const detail: ItemDetail = { fields: [] }
  if (item.isStack) return detail
  const location = detailLocation(item, home)
  if (location) detail.location = location
  if (item.kind === 'key' || item.source === 'keys') return { ...detail, caption: item.hasNoKeyValue === true ? NO_KEY_VALUE : 'Value hidden' }
  if (item.depth === 'name') return { ...detail, caption: 'Name only', text: 'Only its name' }
  if (!resultText?.trim()) return detail
  if (item.pointer !== undefined) return connectorDetail(item, parseLoose(resultText), rules, detail)
  if (resultText.trim() === '[image]' || resultText.includes('\u0000')) return detail
  const own = onDisk ? resultText : ownPart(item, resultText)
  if (!own?.trim()) return detail
  let text = onDisk ? own : stripReadNumbers(own)
  if (item.kind === 'note') text = noteBody(text, detail, rules)
  if (text.trim()) {
    detail.caption = onDisk ? 'as on disk now' : item.depth === 'full' ? 'Whole file' : 'First lines'
    detail.text = clipLines(formatDates(maskSecrets(text, rules)))
  }
  return detail
}

export const __test = { recordsOf, unwrap, verbOf, sourceOfShape, isEmptyResult, KIND_OF }

export type { ItemSignal }
