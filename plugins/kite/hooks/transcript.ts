// Reading Claude Code's own transcripts by ranged byte reads, split on the
// newline byte so a character cut by a chunk edge is never decoded in halves.
// Nothing read here is stored: events hold tool input and result text in
// memory only, for the classifier.

import type { EngineInterface } from 'claude-code'

/** The most one read takes: the engine's own ceiling. */
const CHUNK_BYTES = 4 * 1024 * 1024
/** A line longer than this is skipped whole (a giant inline image, say). */
const MAX_LINE_BYTES = 64 * 1024 * 1024

type Fs = Pick<EngineInterface['fs'], 'read' | 'stat' | 'list'>

/**
 * What these readers take of `$`. Each is handed `$` itself (validate follows
 * `$` only into functions declared at a file's top), so a test may hand a
 * stand-in with just `fs`.
 */
type FsDollar = { fs: Fs }

const decoder = new TextDecoder()

type Base64Decoder = { fromBase64?: (text: string) => Uint8Array }

export function decodeBase64(text: string): Uint8Array {
  const native = (Uint8Array as unknown as Base64Decoder).fromBase64
  if (typeof native === 'function') return native(text)
  const binary = atob(text)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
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

type LineStats = { bytes: number; lines: number; skipped: number }

type LineOptions = {
  /** Bytes per read, at most CHUNK_BYTES. */
  chunkBytes?: number
}

/** A resumable, chunked walk so main and agent transcripts can be merged by time. */
export async function* transcriptLines(
  $: FsDollar, path: string, stats: LineStats, options: LineOptions = {},
): AsyncGenerator<string> {
  const chunk = Math.max(1, Math.min(options.chunkBytes ?? CHUNK_BYTES, CHUNK_BYTES))
  const size = (await $.fs.stat(path)).size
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
  }
  if (carryLen > 0 && !isSkipping) yield* lines(decoder.decode(concat(carry, carryLen)))
  if (isSkipping) stats.skipped++
}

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
  timestamp?: unknown
  agentId?: unknown
  isSidechain?: unknown
  cwd?: unknown
  mcpCallNotReadOnly?: unknown
  message?: { content?: unknown }
}

type RecordMeta = {
  at: number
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

type TranscriptEvent = ToolUseEvent | ToolResultEvent

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)

const PERSISTED_OPEN = '<persisted-output>\n'
const PERSISTED_PREVIEW = /^Preview \(first [^)]*\):$/m
const PERSISTED_CLOSE = '\n...\n</persisted-output>'

/**
 * The preview the model read of a large result, which the transcript keeps
 * in a `<persisted-output>` wrapper naming where the whole output was saved.
 * The wrapper and the saved path go, anything after the wrapper stays, and
 * the saved file is never read. Any other text is returned unchanged.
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
    agentId: str(rec.agentId),
    isSidechain: rec.isSidechain === true,
    cwd: str(rec.cwd),
  }
}

export function parseLine(line: string): TranscriptEvent[] {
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
  if (rec.type !== 'user' || !Array.isArray(content)) return []
  const meta = metaOf(rec)
  const out: TranscriptEvent[] = []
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
    }
  }
  return out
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

export async function listSubagentTranscripts($: FsDollar, transcriptPath: string): Promise<string[]> {
  if (!transcriptPath.endsWith('.jsonl')) return []
  const root = `${transcriptPath.slice(0, -'.jsonl'.length)}/subagents`
  const out: string[] = []
  await walkJsonl($, root, 0, out)
  return out
}
