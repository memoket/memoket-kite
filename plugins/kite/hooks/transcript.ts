// Reading Claude Code's own transcripts: ranged byte reads of at most
// 4 MiB, lines split on the newline byte (so a character cut by a chunk
// edge is never decoded in halves), only `user` and `assistant` records,
// and the on-demand preview of one call's result.
//
// Nothing read here is stored: the parser hands back events that hold the
// tool input and result text in memory only, for the classifier.

import type { EngineInterface } from 'claude-code'

import { maskKeyFile, maskSecrets } from './secrets'

/** The most one read takes: the engine's own ceiling. */
export const CHUNK_BYTES = 4 * 1024 * 1024
/** A line longer than this is skipped whole (a giant inline image, say). */
export const MAX_LINE_BYTES = 64 * 1024 * 1024
/** How many lines a preview shows. */
export const PREVIEW_LINES = 40
const PREVIEW_LINE_CHARS = 400

export type Fs = Pick<EngineInterface['fs'], 'read' | 'stat' | 'list' | 'exists'>

/**
 * What these readers take of `$`: its file system. Each is handed `$`
 * itself (validate follows `$` only into functions declared at a file's
 * top), so a test may hand a stand-in with just `fs`.
 */
export type FsDollar = { fs: Fs }

const decoder = new TextDecoder()
const encoder = new TextEncoder()

type Base64Decoder = { fromBase64?: (text: string) => Uint8Array }

export function decodeBase64(text: string): Uint8Array {
  const native = (Uint8Array as unknown as Base64Decoder).fromBase64
  if (typeof native === 'function') return native(text)
  const binary = atob(text)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}

export function utf8Bytes(text: string): number {
  // Cheap for ASCII-heavy text; exact for any.
  let ascii = true
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) {
      ascii = false
      break
    }
  }
  return ascii ? text.length : encoder.encode(text).length
}

function concat(parts: readonly Uint8Array[], total: number): Uint8Array {
  if (parts.length === 1 && parts[0]) return parts[0]
  const out = new Uint8Array(total)
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

async function readBytes($: FsDollar, path: string, offset: number, length: number): Promise<Uint8Array> {
  const { base64 } = await $.fs.read(path, { as: 'bytes', offset, length })
  return decodeBase64(base64)
}

/** Read at most 40 lines of a local file, without reading its unbounded body. */
export async function readFileHead($: FsDollar, path: string, size: number): Promise<string> {
  const parts: Uint8Array[] = []
  const limit = Math.min(size, 128 * 1024)
  let offset = 0
  let lines = 0
  while (offset < limit && lines < PREVIEW_LINES) {
    const bytes = await readBytes($, path, offset, Math.min(4096, limit - offset))
    if (!bytes.length) break
    let end = 0
    while (end < bytes.length && lines < PREVIEW_LINES) {
      if (bytes[end++] === 10) lines++
    }
    parts.push(bytes.subarray(0, end))
    offset += end
  }
  const text = decoder.decode(concat(parts, offset))
  // Don't show an arbitrary fragment of an assignment or a key cut by the byte ceiling.
  return offset < size && lines < PREVIEW_LINES ? text.slice(0, Math.max(0, text.lastIndexOf('\n'))) : text.replace(/\n$/, '')
}

export type LineStats = { bytes: number; lines: number; skipped: number }

export type LineOptions = {
  /** Bytes per read, at most CHUNK_BYTES. */
  chunkBytes?: number
  /** The file's size when the caller already statted it. */
  size?: number
  /** Called after each chunk, with the bytes consumed so far. */
  onChunk?: (bytesDone: number) => void | Promise<void>
}

/**
 * Calls `onLine` for every non-empty line of the file, in order. A line is
 * split on the newline byte across chunk edges; a line over MAX_LINE_BYTES
 * is skipped. `onLine` returning `false` stops the walk.
 */
export async function forEachLine(
  $: FsDollar,
  path: string,
  onLine: (line: string) => void | boolean | Promise<void | boolean>,
  options: LineOptions = {},
): Promise<LineStats> {
  const stats: LineStats = { bytes: 0, lines: 0, skipped: 0 }
  for await (const line of transcriptLines($, path, stats, options)) {
    if ((await onLine(line)) === false) break
  }
  return stats
}

/** A resumable, chunked walk so main and agent transcripts can be merged by time. */
export async function* transcriptLines(
  $: FsDollar, path: string, stats: LineStats, options: LineOptions = {},
): AsyncGenerator<string> {
  const chunk = Math.max(1, Math.min(options.chunkBytes ?? CHUNK_BYTES, CHUNK_BYTES))
  const size = options.size ?? (await $.fs.stat(path)).size
  let carry: Uint8Array[] = []
  let carryLen = 0
  let isSkipping = false
  let offset = 0

  function* lines(text: string): Generator<string> {
    for (const line of text.split('\n')) {
      if (line === '') continue
      stats.lines++
      yield line
    }
  }

  while (offset < size) {
    const bytes = await readBytes($, path, offset, Math.min(chunk, size - offset))
    if (bytes.length === 0) break
    offset += bytes.length
    stats.bytes = offset
    const last = bytes.lastIndexOf(10)
    if (last < 0) {
      if (isSkipping) continue
      carry.push(bytes.slice())
      carryLen += bytes.length
      if (carryLen > MAX_LINE_BYTES) {
        carry = []
        carryLen = 0
        isSkipping = true
      }
      await options.onChunk?.(offset)
      continue
    }
    let start = 0
    if (isSkipping) {
      // The rest of a giant line runs to the first newline of this chunk.
      start = bytes.indexOf(10) + 1
      isSkipping = false
      stats.skipped++
    }
    const head = bytes.subarray(start, last)
    const region = carryLen > 0 ? concat([...carry, head], carryLen + head.length) : head
    carry = []
    carryLen = 0
    if (start <= last) yield* lines(decoder.decode(region))
    const rest = bytes.subarray(last + 1)
    if (rest.length > 0) {
      carry = [rest.slice()]
      carryLen = rest.length
    }
    await options.onChunk?.(offset)
  }
  if (carryLen > 0 && !isSkipping) yield* lines(decoder.decode(concat(carry, carryLen)))
  if (isSkipping) stats.skipped++
}

/** A name record's text: one line, keys masked, then at most 200 characters by code point. */
function nameOfRecord(line: string, type: string, field: string): string | undefined {
  if (!line.includes(`"${type}"`)) return undefined
  try {
    const rec = JSON.parse(line) as Record<string, unknown> | null
    const value = rec?.[field]
    if (rec?.type !== type || typeof value !== 'string') return undefined
    const name = value.replace(/\s+/g, ' ').trim()
    // Masked before the cut, so a cut never shows the head of a key.
    return name === '' ? undefined : Array.from(maskSecrets(name)).slice(0, 200).join('')
  } catch {
    return undefined
  }
}

/**
 * The session's name as the app shows it, from a `custom-title` record
 * (the desktop writes one each time it names or renames the session),
 * keys masked. Undefined for any other line.
 */
export function sessionNameOf(line: string): string | undefined {
  return nameOfRecord(line, 'custom-title', 'customTitle')
}

/**
 * The short title the engine wrote for the session, from an `ai-title`
 * record, keys masked: the task's title when the session has no name.
 * Undefined for any other line.
 */
export function aiTitleOf(line: string): string | undefined {
  return nameOfRecord(line, 'ai-title', 'aiTitle')
}

/** Bytes from the end of a transcript searched first for its latest names. */
export const NAME_TAIL_FIRST_BYTES = 64 * 1024
/** Bytes searched when the first read found no name record. */
export const NAME_TAIL_BYTES = 512 * 1024

export type SessionNames = { name?: string; aiName?: string }

async function namesInTail($: FsDollar, path: string, size: number, bytes: number): Promise<SessionNames> {
  // One byte before the range, so a line starting right at it is seen whole.
  const offset = Math.max(0, size - bytes - 1)
  const lines = decoder.decode(await readBytes($, path, offset, size - offset)).split('\n')
  // A read that starts inside a line drops that line's head.
  if (offset > 0) lines.shift()
  const out: SessionNames = {}
  for (const line of lines) {
    const name = sessionNameOf(line)
    if (name !== undefined) out.name = name
    const aiName = aiTitleOf(line)
    if (aiName !== undefined) out.aiName = aiName
  }
  return out
}

/**
 * The latest session name and ai-title near the end of a transcript: the
 * last NAME_TAIL_FIRST_BYTES first, the last NAME_TAIL_BYTES only when that
 * held neither. A field is absent when none was found.
 */
export async function readSessionNames($: FsDollar, path: string): Promise<SessionNames> {
  const { size } = await $.fs.stat(path)
  if (size <= 0) return {}
  const first = await namesInTail($, path, size, NAME_TAIL_FIRST_BYTES)
  if (first.name !== undefined || first.aiName !== undefined || size <= NAME_TAIL_FIRST_BYTES) return first
  return namesInTail($, path, size, NAME_TAIL_BYTES)
}

/** The latest session name near the end of a transcript (readSessionNames); undefined when none is there. */
export async function readSessionName($: FsDollar, path: string): Promise<string | undefined> {
  return (await readSessionNames($, path)).name
}

/** Reads a whole text file of any size, by ranges past 4 MiB. */
export async function readWhole($: FsDollar, path: string): Promise<string> {
  const { size } = await $.fs.stat(path)
  if (size <= CHUNK_BYTES) return $.fs.read(path)
  const parts: Uint8Array[] = []
  let offset = 0
  while (offset < size) {
    const bytes = await readBytes($, path, offset, Math.min(CHUNK_BYTES, size - offset))
    if (bytes.length === 0) break
    parts.push(bytes)
    offset += bytes.length
  }
  return decoder.decode(concat(parts, offset))
}

// ---------------------------------------------------------------- records

type Block = {
  type?: unknown
  id?: unknown
  name?: unknown
  input?: unknown
  tool_use_id?: unknown
  content?: unknown
  is_error?: unknown
  text?: unknown
}

type Rec = {
  type?: unknown
  uuid?: unknown
  timestamp?: unknown
  sessionId?: unknown
  agentId?: unknown
  isSidechain?: unknown
  cwd?: unknown
  isMeta?: unknown
  isCompactSummary?: unknown
  isVisibleInTranscriptOnly?: unknown
  mcpCallNotReadOnly?: unknown
  message?: { content?: unknown }
}

export type RecordMeta = {
  at: number
  sessionId?: string
  agentId?: string
  isSidechain: boolean
  cwd?: string
}

export type ToolUseEvent = RecordMeta & {
  kind: 'use'
  id: string
  tool: string
  input: Record<string, unknown>
}

export type ToolResultEvent = RecordMeta & {
  kind: 'result'
  id: string
  /** The result as the model read it: memory only. */
  text: string
  isError: boolean
  /** The record carried `mcpCallNotReadOnly` (the engine writes a reason such as "no_hint"). */
  isNotReadOnly: boolean
}

export type MessageEvent = RecordMeta & {
  kind: 'message'
  id: string
  bytes: number
  /**
   * Only when parseLineWithText was asked (the task's title): the message as
   * written, engine wrappers included, for taskTitleOf to take apart. Memory only.
   */
  text?: string
}

export type ParseOptions = {
  /**
   * Keep a message's text, and take a message that starts with an engine
   * wrapper too (`<system-reminder>`, then the prompt, in one string or in
   * blocks), so the title finds the words behind it. For the title only:
   * nothing that counts messages asks for this.
   */
  withText?: boolean
}

export type TranscriptEvent = ToolUseEvent | ToolResultEvent | MessageEvent

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)

const PERSISTED_OPEN = '<persisted-output>\n'
const PERSISTED_PREVIEW = /^Preview \(first [^)]*\):$/m
const PERSISTED_CLOSE = '\n...\n</persisted-output>'

/**
 * A large result as Claude Code keeps it in the transcript: a
 * `<persisted-output>` wrapper naming where the whole output was saved, then
 * a preview of its start. What the model read is the preview, so that is the
 * text: the wrapper and the saved file's path go, anything after the wrapper
 * stays. The saved file is never read. Any other text is as it was.
 */
export function unwrapPersisted(text: string): string {
  if (!text.startsWith(PERSISTED_OPEN)) return text
  const head = PERSISTED_PREVIEW.exec(text)
  if (head === null) return text
  const body = text.slice(head.index + head[0].length + 1)
  const close = body.indexOf(PERSISTED_CLOSE)
  if (close < 0) return body
  const after = body.slice(close + PERSISTED_CLOSE.length)
  return `${body.slice(0, close)}${after.trim() === '' ? '' : after}`
}

/** A tool_result block's content as the model read it (a large one's preview, out of its wrapper). */
export function resultText(content: unknown): string {
  if (typeof content === 'string') return unwrapPersisted(content)
  if (!Array.isArray(content)) return ''
  const out: string[] = []
  for (const block of content as Block[]) {
    if (block?.type === 'text' && typeof block.text === 'string') out.push(block.text)
    else if (block?.type === 'image') out.push('[image]')
    else if (block?.type === 'document') out.push('[document]')
  }
  return unwrapPersisted(out.join('\n'))
}

function metaOf(rec: Rec): RecordMeta {
  const at = typeof rec.timestamp === 'string' ? Date.parse(rec.timestamp) : NaN
  return {
    at: Number.isFinite(at) ? at : 0,
    sessionId: str(rec.sessionId),
    agentId: str(rec.agentId),
    isSidechain: rec.isSidechain === true,
    cwd: str(rec.cwd),
  }
}

/** Whether a person's own words: not a wrapper the engine wrote around output. */
function isPersonText(text: string): boolean {
  const lead = text.trimStart()
  return lead !== '' && !lead.startsWith('<')
}

/**
 * The events one transcript line holds: tool uses of an assistant record,
 * tool results and the person's own text of a user record. Every other
 * record type (api-request-blob, attachment, summary, ...) yields nothing.
 */
export function parseLine(line: string): TranscriptEvent[] {
  return parseRecord(line, {})
}

/** parseLine, keeping each message's text, wrapped ones too (for the task's title only). */
export function parseLineWithText(line: string): TranscriptEvent[] {
  return parseRecord(line, { withText: true })
}

function parseRecord(line: string, options: ParseOptions): TranscriptEvent[] {
  if (!/"type"\s*:\s*"(?:user|assistant)"/.test(line)) return []
  let rec: Rec
  try {
    rec = JSON.parse(line) as Rec
  } catch {
    return []
  }
  if (rec === null || typeof rec !== 'object') return []
  const content = rec.message?.content
  if (rec.type === 'assistant') {
    if (!Array.isArray(content)) return []
    const meta = metaOf(rec)
    const out: TranscriptEvent[] = []
    for (const block of content as Block[]) {
      if (block?.type !== 'tool_use') continue
      const id = str(block.id)
      const tool = str(block.name)
      if (id === undefined || tool === undefined) continue
      const input = block.input !== null && typeof block.input === 'object' ? (block.input as Record<string, unknown>) : {}
      out.push({ ...meta, kind: 'use', id, tool, input })
    }
    return out
  }
  if (rec.type !== 'user') return []
  const meta = metaOf(rec)
  const isQuiet = rec.isMeta === true || rec.isCompactSummary === true || rec.isVisibleInTranscriptOnly === true
  const uuid = str(rec.uuid)
  if (typeof content === 'string') {
    if (isQuiet || uuid === undefined) return []
    if (options.withText === true) return content.trim() === '' ? [] : [{ ...meta, kind: 'message', id: uuid, bytes: utf8Bytes(content), text: content }]
    if (!isPersonText(content)) return []
    return [{ ...meta, kind: 'message', id: uuid, bytes: utf8Bytes(content) }]
  }
  if (!Array.isArray(content)) return []
  const out: TranscriptEvent[] = []
  const texts: string[] = []
  for (const block of content as Block[]) {
    if (block?.type === 'tool_result') {
      const id = str(block.tool_use_id)
      if (id === undefined) continue
      out.push({
        ...meta,
        kind: 'result',
        id,
        text: resultText(block.content),
        isError: block.is_error === true,
        // Written as a reason string ("no_hint"), not a boolean: any value but false counts.
        isNotReadOnly: rec.mcpCallNotReadOnly !== undefined && rec.mcpCallNotReadOnly !== null && rec.mcpCallNotReadOnly !== false,
      })
    } else if (block?.type === 'text' && typeof block.text === 'string') {
      texts.push(block.text)
    }
  }
  if (out.length === 0 && texts.length > 0 && !isQuiet && uuid !== undefined) {
    const text = texts.join('\n')
    if (options.withText === true) {
      if (text.trim() !== '') out.push({ ...meta, kind: 'message', id: uuid, bytes: utf8Bytes(text), text })
    } else if (isPersonText(text)) out.push({ ...meta, kind: 'message', id: uuid, bytes: utf8Bytes(text) })
  }
  return out
}

// ---------------------------------------------------------------- preview

/**
 * Finds the last line of the file holding `needle`, reading backward by
 * ranges, so a live session's recent call is found without a full pass.
 * `accept` says whether a line holding it is the one wanted.
 */
async function findLineBackward(
  $: FsDollar,
  path: string,
  needle: string,
  accept: (line: string) => boolean,
  chunkBytes = CHUNK_BYTES,
): Promise<string | undefined> {
  const { size } = await $.fs.stat(path)
  let end = size
  // Bytes of the line that runs on into the chunk read before (later in the file).
  let carry: Uint8Array[] = []
  let carryLen = 0
  const check = (region: Uint8Array): string | undefined => {
    const text = decoder.decode(region)
    let from = text.length
    for (;;) {
      const at = text.lastIndexOf(needle, from)
      if (at < 0) return undefined
      const lineStart = text.lastIndexOf('\n', at) + 1
      const lineEnd = text.indexOf('\n', at)
      const line = text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd)
      if (accept(line)) return line
      if (lineStart === 0) return undefined
      from = lineStart - 1
    }
  }
  while (end > 0) {
    const start = Math.max(0, end - chunkBytes)
    const bytes = await readBytes($, path, start, end - start)
    end = start
    const first = start === 0 ? -1 : bytes.indexOf(10)
    if (start > 0 && first < 0) {
      carry = [bytes.slice(), ...carry]
      carryLen += bytes.length
      if (carryLen > MAX_LINE_BYTES) {
        carry = []
        carryLen = 0
      }
      continue
    }
    const tail = bytes.subarray(first + 1)
    const region = carryLen > 0 ? concat([tail, ...carry], tail.length + carryLen) : tail
    const found = check(region)
    if (found !== undefined) return found
    carry = first > 0 ? [bytes.slice(0, first)] : []
    carryLen = first > 0 ? first : 0
  }
  return undefined
}

async function walkJsonl($: FsDollar, dir: string, depth: number, out: string[]): Promise<void> {
  if (depth > 6) return
  const entries = await $.fs.list(dir).catch(() => [])
  for (const entry of entries) {
    const path = `${dir}/${entry.name}`
    if (entry.kind === 'dir') await walkJsonl($, path, depth + 1, out)
    else if (entry.kind === 'file' && entry.name.endsWith('.jsonl')) out.push(path)
  }
}

async function subagentFiles($: FsDollar, transcriptPath: string, agentId?: string): Promise<string[]> {
  if (!transcriptPath.endsWith('.jsonl')) return []
  const root = `${transcriptPath.slice(0, -'.jsonl'.length)}/subagents`
  const out: string[] = []
  await walkJsonl($, root, 0, out)
  if (agentId !== undefined) {
    const own = `agent-${agentId}.jsonl`
    out.sort((a, b) => Number(b.endsWith(own)) - Number(a.endsWith(own)))
  }
  return out
}

function previewOf(line: string, toolUseId: string): string | undefined {
  let rec: Rec
  try {
    rec = JSON.parse(line) as Rec
  } catch {
    return undefined
  }
  if (rec?.type !== 'user' || !Array.isArray(rec.message?.content)) return undefined
  for (const block of rec.message.content as Block[]) {
    if (block?.type === 'tool_result' && block.tool_use_id === toolUseId) return resultText(block.content)
  }
  return undefined
}

export type PreviewOptions = {
  /** The row read a key file or ran a key command (category `secret`): every value on every line is masked. */
  isKeyFile?: boolean
}

/**
 * At most PREVIEW_LINES lines of a text, each cut short, secrets masked: keys by
 * format and values of key names always, and for a key-file read every value
 * (maskKeyFile). Masked before the lines are cut short, so a cut never splits a key.
 */
export function clipPreview(text: string, options: PreviewOptions = {}): string {
  const lines = text.split('\n')
  // Cut far past what is shown first, so masking stays bounded and still sees a key whole.
  const head = lines.slice(0, PREVIEW_LINES).map(line => line.slice(0, PREVIEW_LINE_CHARS * 10)).join('\n')
  const masked = options.isKeyFile === true ? maskKeyFile(head) : maskSecrets(head)
  const kept = masked.split('\n').map(line => (line.length > PREVIEW_LINE_CHARS ? `${line.slice(0, PREVIEW_LINE_CHARS)}…` : line))
  if (lines.length > PREVIEW_LINES) kept.push(`… ${lines.length - PREVIEW_LINES} more lines`)
  return kept.join('\n')
}

/**
 * What came back to the model for one call, read on demand from the
 * transcript: at most 40 lines, secrets masked. Looks in `transcriptPath`,
 * then in that session's subagent transcripts (the agent's own first).
 * Resolves `undefined` when the result is not there (not written yet, or
 * the transcript is gone). Never stored.
 */
export async function readPreview(
  $: FsDollar,
  transcriptPath: string,
  toolUseId: string,
  agentId?: string,
  options: PreviewOptions = {},
): Promise<string | undefined> {
  const needle = JSON.stringify(toolUseId)
  const accept = (line: string): boolean => previewOf(line, toolUseId) !== undefined
  const candidates = [transcriptPath]
  for (const path of candidates) {
    const isThere = await $.fs.exists(path).catch(() => false)
    if (!isThere) continue
    const line = await findLineBackward($, path, needle, accept)
    if (line !== undefined) return clipPreview(previewOf(line, toolUseId) ?? '', options)
  }
  for (const path of await subagentFiles($, transcriptPath, agentId)) {
    const line = await findLineBackward($, path, needle, accept)
    if (line !== undefined) return clipPreview(previewOf(line, toolUseId) ?? '', options)
  }
  return undefined
}

/** A session's subagent transcripts (`<session>/subagents/**.jsonl`). */
export function listSubagentTranscripts($: FsDollar, transcriptPath: string): Promise<string[]> {
  return subagentFiles($, transcriptPath)
}

/**
 * What came back to the model for one call, whole, as the transcript holds it:
 * for the detail view, which masks what it shows. Looks where readPreview does.
 * Memory only: never stored.
 */
export async function readResultText($: FsDollar, transcriptPath: string, toolUseId: string, agentId?: string): Promise<string | undefined> {
  const needle = JSON.stringify(toolUseId)
  const accept = (line: string): boolean => previewOf(line, toolUseId) !== undefined
  const paths = [transcriptPath]
  if (await $.fs.exists(transcriptPath).catch(() => false)) {
    const line = await findLineBackward($, transcriptPath, needle, accept)
    if (line !== undefined) return previewOf(line, toolUseId)
  }
  for (const path of await subagentFiles($, transcriptPath, agentId)) {
    if (paths.includes(path)) continue
    const line = await findLineBackward($, path, needle, accept)
    if (line !== undefined) return previewOf(line, toolUseId)
  }
  return undefined
}

function inputOf(line: string, toolUseId: string): Record<string, unknown> | undefined {
  for (const event of parseLine(line)) if (event.kind === 'use' && event.id === toolUseId) return event.input
  return undefined
}

/**
 * What the agent asked for in one call (its tool_use input), read on demand
 * from the transcript where readResultText looks: for the detail view, which
 * masks what it shows. Memory only: never stored.
 */
export async function readToolInput($: FsDollar, transcriptPath: string, toolUseId: string, agentId?: string): Promise<Record<string, unknown> | undefined> {
  const needle = JSON.stringify(toolUseId)
  const accept = (line: string): boolean => inputOf(line, toolUseId) !== undefined
  if (await $.fs.exists(transcriptPath).catch(() => false)) {
    const line = await findLineBackward($, transcriptPath, needle, accept)
    if (line !== undefined) return inputOf(line, toolUseId)
  }
  for (const path of await subagentFiles($, transcriptPath, agentId)) {
    if (path === transcriptPath) continue
    const line = await findLineBackward($, path, needle, accept)
    if (line !== undefined) return inputOf(line, toolUseId)
  }
  return undefined
}

export const __test = { findLineBackward }
