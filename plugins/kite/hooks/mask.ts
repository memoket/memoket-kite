import type { On, ToolCallResult } from 'claude-code'
import { COLOUR, credentialSpans, type SecretSpan } from './credentials'
import { valueSpans } from './secret-values'

export const OUTPUT_LIMIT = 8 * 1024 * 1024
const INDEX_LIMIT = 256 * 1024
const TOO_LARGE = 'KITE withheld this output because it exceeds the secret scan limit. Request a smaller result.'
const FAILED = 'KITE could not check this output for secrets'
const TOOLS = /^(?:Read|Bash|Grep|Glob|WebFetch|NotebookRead|mcp__.+__.+)$/

type Summary = { count: number; name?: string }
const notices = new Map<string, string>()
export const maskingNotice = (id: string): string | undefined => notices.get(id)

const GREP_PREFIX = /^(?:(?:[^\s:="']{1,512}:)?\d+:|(?:[^\s:="']{1,512}?-)?\d+-(?!\d))/gm

function restoreOffsets(text: string, removed: RegExp, spans: SecretSpan[]): void {
  const offsets = new Uint32Array(text.length)
  let offset = 0
  let from = 0
  for (const hit of text.matchAll(removed)) {
    const at = hit.index - offset
    offsets.fill(offset, from, at)
    from = at
    offset += hit[0].length
  }
  offsets.fill(offset, from)
  for (const span of spans) {
    span.start += offsets[span.start]!
    span.end += offsets[span.end - 1]!
  }
}

function visible(text: string, grep: boolean) {
  const plain = text.replace(COLOUR, '')
  const value = grep ? plain.replace(GREP_PREFIX, '') : plain
  return {
    value,
    restore(spans: SecretSpan[]) {
      if (!spans.length) return
      if (value !== plain) restoreOffsets(plain, GREP_PREFIX, spans)
      if (plain !== text) restoreOffsets(text, COLOUR, spans)
    },
  }
}

function spansOf(text: string, field?: string): SecretSpan[] {
  if (text.length < 4) return []
  return credentialSpans(text, field).concat(valueSpans(text))
}

// Index by source offset so overlaps cost one pass even on dense input.
function replace(text: string, spans: SecretSpan[], summary: Summary): string {
  if (!spans.length) return text
  const starts = new Map<number, SecretSpan>()
  for (const span of spans) {
    const prev = starts.get(span.start)
    if (!prev) starts.set(span.start, span)
    else {
      prev.end = Math.max(prev.end, span.end)
      prev.name ??= span.name
    }
  }
  const parts: string[] = []
  let end = 0
  for (let at = 0; at < text.length; at++) {
    const span = starts.get(at)
    if (!span) continue
    if (at >= end) {
      parts.push(text.slice(end, at), span.name ? `[secret ${span.name}]` : '[secret]')
      summary.count++
      summary.name = span.name
    }
    end = Math.max(end, span.end)
  }
  return parts.join('') + text.slice(end)
}

// Aho-Corasick finds unlabeled copies in other fields without rescanning per credential.
// The longest match ending at each position covers every shorter suffix.
class Prefix {
  next = new Map<string, Prefix>()
  fallback?: Prefix
  length = 0

  advance(char: string): Prefix {
    let node: Prefix = this
    while (node.fallback && !node.next.has(char)) node = node.fallback
    return node.next.get(char) ?? node
  }
}

function repeatedValues(values: Set<string>, size: number) {
  const root = new Prefix()
  const long: string[] = []
  let budget = INDEX_LIMIT
  for (const value of values) {
    if (2 * value.length > size) continue
    if (value.length > 4096) {
      if (long.length >= 32) throw TOO_LARGE
      long.push(value)
      continue
    }
    if ((budget -= value.length) < 0) throw TOO_LARGE
    let node = root
    for (const char of value) {
      if (!node.next.has(char)) node.next.set(char, new Prefix())
      node = node.next.get(char)!
    }
    node.length = value.length
  }
  const queue = [root]
  for (const node of queue) {
    for (const [char, child] of node.next) {
      child.fallback = node.fallback?.advance(char) ?? root
      child.length = Math.max(child.length, child.fallback.length)
      queue.push(child)
    }
  }
  return (text: string, spans: SecretSpan[]) => {
    for (const value of long) {
      for (let at = text.indexOf(value); at >= 0; at = text.indexOf(value, at + value.length)) {
        spans.push({ start: at, end: at + value.length })
      }
    }
    if (!root.next.size) return
    let names: Uint8Array | undefined
    for (const { nameStart, name } of spans) {
      if (nameStart === undefined || !name) continue
      names ??= new Uint8Array(text.length)
      names.fill(1, nameStart, nameStart + name.length)
    }
    let node = root
    let end = 0
    for (const char of text) {
      node = node.advance(char)
      end += char.length
      if (node.length && !names?.[end - node.length]) spans.push({ start: end - node.length, end })
    }
  }
}

export function maskOutput(ran: ToolCallResult, summary: Summary = { count: 0 }, tool?: string): ToolCallResult {
  let remaining = OUTPUT_LIMIT
  let nodes = 16_384
  const known = new Set<string>()
  type Copy = () => unknown
  function inspect(value: unknown, depth: number, field?: string): Copy {
    if (--nodes < 0 || depth > 64) throw TOO_LARGE
    if (typeof value === 'string') {
      if ((remaining -= value.length) < 0) throw TOO_LARGE
      const view = visible(value, tool === 'Grep' && (!field || field === 'content'))
      const spans = spansOf(view.value, field)
      for (const span of spans) known.add(view.value.slice(span.start, span.end))
      return () => {
        if (field !== 'type' && field !== 'mode') repeats(view.value, spans)
        view.restore(spans)
        return replace(value, spans, summary)
      }
    }
    if (Array.isArray(value)) {
      if (value.length > nodes) throw TOO_LARGE
      const children = value.map(child => inspect(child, depth + 1))
      return () => children.map(copy => copy())
    }
    if (value && typeof value === 'object') {
      const children: [string, Copy][] = []
      for (const key in value) {
        if (Object.hasOwn(value, key)) children.push([key, inspect((value as Record<string, unknown>)[key], depth + 1, key)])
      }
      return () => Object.fromEntries(children.map(([key, copy]) => [key, copy()]))
    }
    return () => value
  }
  let repeats: ReturnType<typeof repeatedValues>
  try {
    if (ran.deny !== undefined) {
      inspect(ran.deny, 0)
      return known.size ? { deny: FAILED } : ran
    }
    const copy = inspect(ran.result, 0)
    if (!known.size && ran.text !== undefined && ran.text !== ran.result) {
      if (ran.text.length > OUTPUT_LIMIT) return { deny: TOO_LARGE }
      if (spansOf(visible(ran.text, tool === 'Grep').value).length) return { deny: FAILED }
    }
    const context = ran.context
    const copyContext = context && inspect(context, 0)
    if (!known.size) return ran
    if (ran.isError) return { deny: FAILED }
    repeats = repeatedValues(known, OUTPUT_LIMIT - remaining)
    if (copyContext && (copyContext() as string[]).some((value, i) => value !== context[i])) return { deny: FAILED }
    return context ? { result: copy(), context } : { result: copy() }
  } catch (error) {
    return { deny: error === TOO_LARGE ? TOO_LARGE : FAILED }
  }
}

export function registerMasking(on: On): void {
  on('tool.call', { tool: TOOLS }, async (_, e, next) => {
    const ran = await next(e)
    const summary: Summary = { count: 0 }
    const answer = maskOutput(ran, summary, e.tool)
    if (answer.deny === undefined && summary.count) {
      const suffix = summary.count > 1 ? 's' : summary.name ? ` (${summary.name})` : ''
      notices.set(e.tool_use_id, `KITE masked ${summary.count} secret${suffix}`)
      if (notices.size > 256) notices.delete(notices.keys().next().value!)
    }
    return answer
  }).catch(() => ({ deny: FAILED }))
}
