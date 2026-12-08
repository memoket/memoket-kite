// The request behind an opened card. All its inputs and outputs stay in module memory.
import { flagValues, parseCommand, positionals } from '../bash'
import { detailSource, formatDates, isSecretField, splitMcp } from '../items'
import type { MemoryItem } from '../model'
import { RULES } from '../rules'
import type { Rules } from '../rules'
import { MASK, maskSecrets } from '../secrets'

type Input = Record<string, unknown>
const MAX_REQUEST = 300
const RECORD_NOUN: Partial<Record<MemoryItem['kind'], string>> = {
  event: 'an event', mail: 'a mail thread', recording: 'a meeting', chat: 'a chat',
  contact: 'a contact', note: 'a note', image: 'an image', doc: 'a document',
}

function clipped(text: string, limit: number): string {
  return text.length <= limit ? text : text.slice(0, limit - 1) + '…'
}

/** Mask before clipping, including nested named values which have no recognizable key format. */
export function askedOf(input?: Input, rules?: Rules): string | undefined {
  const sensitive = (name: string) => isSecretField(name, rules) || /^(?:proxy-)?authorization$/i.test(name)
  function maskedValue(this: Record<string, unknown>, key: string, value: unknown): unknown {
    const name = this.name ?? this.key
    return sensitive(key) || (key === 'value' && typeof name === 'string' && sensitive(name)) ? MASK : value
  }
  const parts: string[] = []
  for (const [name, value] of Object.entries(input ?? {})) {
    if (value === null || value === undefined || value === '') continue
    const raw = sensitive(name) ? MASK : typeof value === 'string' ? value : JSON.stringify(value, maskedValue)
    parts.push(name + ' ' + maskSecrets(raw, rules))
    if (parts.length === 4) break
  }
  if (!parts.length) return undefined
  return clipped(formatDates(maskSecrets(parts.join(', '), rules)).replace(/\s+/g, ' '), MAX_REQUEST)
}

export function rawRequestOf(item: MemoryItem, input?: Input, rules?: Rules): string | undefined {
  const tool = item.tool ?? item.connector
  if (!tool || tool === 'Context') return undefined
  const split = splitMcp(tool)
  const name = split ? [split.server.replace(/^claude_ai_/, ''), split.name].filter(Boolean).join('.') : tool
  return clipped([maskSecrets(name, rules), askedOf(input, rules)].filter(Boolean).join('\n'), MAX_REQUEST)
}

// A description or query may itself be a pasted command, a path or an internal identifier.
function humanWords(value: unknown, rules?: Rules): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.replace(/\s+/g, ' ').trim()
  if (!text || /[/\\`]|mcp__|__[\w-]+__|\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b|(?:\$\(|&&|\|\||\s\|\s)/i.test(text)) return undefined
  if (/^(?:cat|cd|ls|rg|grep|sed|awk|curl|git|sh|bash|python3?|node|printf)\s/.test(text) || /(?:^|\s)--?[a-z]+(?:=|\s|$)/i.test(text)) return undefined
  return clipped(formatDates(maskSecrets(text, rules)), 160)
}

/** Recover a literal search term using the same shell grammar as the observer. */
function shellSearch(command: string, rules: Rules): string | undefined {
  let reason: string | undefined
  parseCommand(command, '/', '/', rules, step => {
    const spec = rules.readCommands[step.name]
    if (reason || spec?.kind !== 'search') return
    const { flags, pos } = positionals(step.args, spec.valueFlags)
    if (flags.some(flag => spec.noScriptFlags?.includes(flag))) return
    const explicit = flagValues(step.args, ['-e', '--regexp'], spec.valueFlags)[0]
    const raw = explicit ?? (flags.some(flag => spec.scriptFlags?.includes(flag)) ? undefined : pos[0]?.v)
    const term = raw && !/[\u0000-\u0002]/.test(raw) ? humanWords(raw, rules) : undefined
    reason = term ? 'Searched files for "' + term + '"' : 'Searched files'
  })
  return reason
}

export function whyOf(item: MemoryItem, input?: Input, rules?: Rules): string {
  const tool = item.tool ?? item.connector ?? ''
  const shell = /^(Bash|PowerShell|Monitor)$/.test(tool)
  if (shell || tool === 'Task' || tool === 'Agent') {
    const words = humanWords(input?.description, rules)
    if (words && input?.description !== input?.command) return words
  }
  const split = splitMcp(tool)
  const query = humanWords(input?.query ?? input?.search_query ?? input?.searchQuery ?? input?.q ?? (tool === 'Grep' ? input?.pattern : undefined), rules)
  const term = query ? ' for "' + query + '"' : ''
  if (tool === 'Context') return item.origin?.label === 'your instructions' ? 'Loaded your instructions' : 'Loaded a memory note'
  if (tool === 'WebFetch' || (item.source === 'docs' && /fetch/i.test(split?.name ?? ''))) return 'Fetched a web page'
  if (tool === 'WebSearch') return 'Searched the web' + term
  if (item.source === 'screen') return 'Captured the screen'
  if (split) {
    const source = detailSource(item)
    if (query || /(?:^|[_-])(?:search|list|query|find|lookup|browse)(?:$|[_-])/i.test(split.name)) return 'Searched ' + source + term
    if (/transcript/i.test(split.name)) return 'Opened a transcript'
    return 'Opened ' + (RECORD_NOUN[item.kind] ?? 'a record')
  }
  if (tool === 'Bash' && typeof input?.command === 'string') {
    const reason = shellSearch(input.command, rules ?? RULES)
    if (reason) return reason
  }
  if (tool === 'Grep') return 'Searched files' + term
  if (tool === 'Glob' || tool === 'LS' || item.depth === 'name') return 'Listed a folder'
  if (tool === 'Task' || tool === 'Agent') return 'Ran a task'
  return item.kind === 'note' ? 'Opened a memory note' : 'Opened a file'
}
