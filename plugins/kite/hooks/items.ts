import { CLASS_NAME, isRecord, type DisplayClasses } from './labels'
import type { MemoryItem } from './model'
import { maskSecrets } from './secrets'
import { CONTENT_SCAN, emphasis } from './sensitivity'

export const READ_TOOLS = [
  'mcp__kite_memory__request_access', 'mcp__kite_memory__recall', 'mcp__kite_memory__query',
  'mcp__kite_memory__history', 'mcp__kite_memory__overview',
] as const

export const WRITE_TOOLS = [
  'mcp__kite_memory__remember', 'mcp__kite_memory__remember_conversation', 'mcp__kite_memory__forget',
] as const

export function sharedMemoryOp(tool: string): 'read' | 'store' | 'forget' | undefined {
  if (READ_TOOLS.some(name => name === tool)) return 'read'
  if (WRITE_TOOLS.some(name => name === tool)) return tool === 'mcp__kite_memory__forget' ? 'forget' : 'store'
}

type Obj = Record<string, unknown>

function str(v: unknown): string | undefined {
  if (typeof v === 'string') {
    const t = v.trim()
    return t === '' ? undefined : t
  }
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return undefined
}

export function oneLine(text: string, max = 160): string {
  const one = maskSecrets(text).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

export function parseLoose(text: string | undefined): unknown {
  if (!text || text.trimStart().startsWith('<persisted-output>')) return
  const start = text.search(/[\[{]/)
  const end = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'))
  if (start < 0 || end <= start) return
  try { return JSON.parse(text.slice(start, end + 1)) } catch { return }
}

/** The MCP SDK can wrap a KITE note response in a single result field. */
export function sharedResult(text: string | undefined): Obj | undefined {
  const root = parseLoose(text)
  if (!isRecord(root)) return undefined
  if (Object.keys(root).length === 1 && typeof root.result === 'string') {
    const inner = parseLoose(root.result)
    return isRecord(inner) ? inner : undefined
  }
  return root
}

function stringsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.map(str).filter(s => s !== undefined) : []
}

function heldClasses(note: Obj): string[] {
  return [...new Set(stringsOf(note.classes).filter(name => CLASS_NAME.test(name)))]
}

function sharedRows(result: Obj | undefined): Obj[] {
  const rows = Array.isArray(result?.notes) ? result.notes.filter(isRecord) : []
  const review = isRecord(result?.review) ? result.review.notes : undefined
  if (!Array.isArray(review)) return rows
  const listed = new Set(rows.map(note => str(note.id)))
  for (const note of review) {
    if (!isRecord(note)) continue
    const id = str(note.id)
    if (id && listed.has(id)) continue
    listed.add(id)
    rows.push(note)
  }
  return rows
}

// Only a disclosed note can be rechecked. Its body must stay out of the card and plugin state.
const disclosed = new WeakMap<MemoryItem, string>()

export function recheck(item: MemoryItem, classes: DisplayClasses): MemoryItem {
  const text = disclosed.get(item)
  if (text === undefined) return item
  return { ...item, reason: undefined, ...emphasis(item.title, text, classes) }
}

export function memoryItems(tool: string, text?: string, agentId?: string, classes?: DisplayClasses): MemoryItem[] {
  return memoryResult(tool, text, agentId, classes) ?? []
}

export function memoryResult(tool: string, text?: string, agentId?: string, classes?: DisplayClasses): MemoryItem[] | undefined {
  if (sharedMemoryOp(tool) !== 'read') return []
  const items: MemoryItem[] = []
  const result = sharedResult(text)
  if (!result) return
  for (const entry of [result, result.review]) {
    if (isRecord(entry) && 'notes' in entry && (!Array.isArray(entry.notes) || !entry.notes.every(isRecord))) return
  }
  for (const note of sharedRows(result)) {
    const body = note.held || (note.action !== undefined && note.action !== 'share') ? undefined : str(note.text)
    if (body === undefined && !note.held && !Array.isArray(note.classes) && note.action !== 'summary') continue
    const id = str(note.id)
    const title = body ? oneLine(body.split('\n', 1)[0]!, 80) : ''
    const item: MemoryItem = {
      ref: id, source: 'shared', kind: 'note', title, agentId,
      depth: body ? 'full' : 'subject', level: 'ordinary',
    }
    if (body) {
      const content = [body, str(note.source), ...stringsOf(note.topics)].join('\n')
      if (!classes) disclosed.set(item, content.slice(0, CONTENT_SCAN))
      Object.assign(item, emphasis(title, content, classes))
    } else {
      item.classes = heldClasses(note)
      item.requestable = note.requestable === true
    }
    const by = str(note.by)
    if (by) {
      if (!id?.includes('.~') && by === 'claude-code') item.writer = 'Claude Code'
      else if (!id?.includes('.~') && by === 'codex') item.writer = 'Codex'
      else item.writer = oneLine(by)
    }
    if (note.kind === 'recording' || note.kind === 'audio') item.recording = true
    items.push(item)
  }
  return items
}
