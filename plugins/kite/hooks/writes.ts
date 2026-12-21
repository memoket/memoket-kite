import { COLOUR, credentialSpans, isKeychainName } from './credentials'
import { oneLine, sharedResult } from './items'
import { isRecord } from './labels'
import { valueSpans } from './secret-values'

type Fields = Record<string, unknown>
export type WriteStatus = 'new' | 'already stored' | 'merged' | 'superseded'
export type WriteLine = { name: string; status?: WriteStatus; held?: never } | { held: string; name?: never }
export type WriteResult = { lines: WriteLine[]; summary: string; placeholders?: string[] }

const MAX_PLACEHOLDERS = 3
const REFUSALS = new Map<string, [string, string]>([
  ['secret', ['Secret refused', 'secret refused']],
  ['forgotten', ['Forgotten text cannot be saved again', 'blocked (forgotten text)']],
  ['read_only', ['Read-only target', 'read-only']],
  ['invalid', ['Invalid draft', 'invalid']],
  ['policy', ['Refused by policy', 'refused by policy']],
  ['never', ['Refused by policy', 'refused by policy']],
])

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function size(value: unknown): number {
  return Array.isArray(value) ? value.length : 0
}

function amount(n: number, noun: string, action: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'} ${action}`
}

function storedTitle(item: Fields): string | undefined {
  const { title } = item
  if (item.held || (item.action !== undefined && item.action !== 'share') || typeof title !== 'string') return
  const plain = title.replace(COLOUR, '')
  if (credentialSpans(plain).length || valueSpans(plain).length) return
  return oneLine(plain.split(/[\n\r\u2028\u2029]/, 1)[0]!, 80) || undefined
}

function remember(result: Fields): WriteResult | undefined {
  const { stored, refused } = result
  if (!Array.isArray(stored) || !stored.every(isRecord) || !Array.isArray(refused) || !refused.every(isRecord)) return
  const lines: WriteLine[] = []
  const placeholders: string[] = []
  const totals = { new: 0, 'already stored': 0, merged: 0, superseded: 0 }
  const singleRevision = stored.length === 1 ? size(result.superseded) : 0
  for (const item of stored) {
    const older = isCount(item.superseded) ? item.superseded : singleRevision
    let status: WriteStatus
    let fallback: string
    if (older) {
      totals.superseded += older
      const verb = item.merged === true ? 'Merged and superseded' : 'Superseded'
      status = 'superseded'
      fallback = older === 1 ? `${verb} an older note` : `${verb} ${older} older notes`
    } else if (item.merged === true) {
      status = 'merged'
      fallback = "Merged with another writer's note"
    } else if (item.existing === true) {
      totals['already stored']++
      status = 'already stored'
      fallback = 'Already stored'
    } else {
      totals.new++
      status = 'new'
      fallback = 'New note'
    }
    if (item.merged === true) totals.merged++
    const title = storedTitle(item)
    let name = title ?? fallback
    if (Array.isArray(item.placeholders)) {
      const names = item.placeholders.slice(0, MAX_PLACEHOLDERS).filter(isKeychainName)
      if (names.length) {
        name += ` · Keychain (${names.join(', ')})`
        placeholders.push(...names)
      }
    }
    lines.push(title ? { name, status } : { name })
  }
  const parts = Object.entries(totals).filter(([, n]) => n).map(([label, n]) => `${n} ${label}`)
  const reasons = new Map<string, number>()
  for (const row of refused) {
    const code = typeof row.code === 'string' ? row.code : ''
    const [held, label] = REFUSALS.get(code) ?? ['Draft refused', 'refused']
    lines.push({ held })
    reasons.set(label, (reasons.get(label) ?? 0) + 1)
  }
  for (const [label, n] of reasons) {
    parts.push(label === 'secret refused' ? amount(n, 'secret', 'refused') : `${n} ${label}`)
  }
  const missing = size(result.not_found)
  if (missing) {
    const held = amount(missing, 'target', 'not found')
    lines.push({ held })
    parts.push(held)
  }
  if (lines.length) return { lines, summary: parts.join(', '), placeholders }
}

export function writeResult(tool: string, text?: string): WriteResult | undefined {
  const result = sharedResult(text)
  if (!result) return
  if (tool === 'mcp__kite_memory__remember') return remember(result)
  const lines: WriteLine[] = []
  if (tool === 'mcp__kite_memory__remember_conversation') {
    if (!isRecord(result.screened)) return
    const { values, private_sentences: local } = result.screened
    if (!isCount(values) || !isCount(local)) return
    if (isCount(result.facts)) lines.push({ name: amount(result.facts, 'fact', 'extracted') })
    const replaced = amount(values, 'value', values === 1 ? 'replaced by a placeholder' : 'replaced by placeholders')
    const kept = amount(local, 'sentence', 'kept locally')
    lines.push(values ? { held: replaced } : { name: replaced }, local ? { held: kept } : { name: kept })
  } else if (tool === 'mcp__kite_memory__forget') {
    if (!Array.isArray(result.forgot)) return
    lines.push({ name: amount(result.forgot.length, 'note', 'removed') })
    lines.push({ name: `${size(result.withdrawn)} of the agent's sources withdrawn` })
    const readOnly = size(result.read_only)
    const missing = size(result.not_found)
    if (readOnly) lines.push({ held: `${readOnly} read-only` })
    if (missing) lines.push({ held: `${missing} not found` })
  } else return
  return { lines, summary: lines.map(line => line.name ?? line.held).join(', ') }
}
