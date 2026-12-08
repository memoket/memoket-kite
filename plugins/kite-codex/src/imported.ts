// Codex imports a Claude Code session as plain messages. Each tool call becomes
// a note naming the tool and a few input fields (or the input as JSON, cut at
// 2,000 characters), each result a note cut at 4,000 characters, and the first
// import ends with a marker. The notes carry no call ids, so a result joins
// its call only where their order leaves no doubt.

/** The turn ids Codex gives the turns it imports. */
export const IMPORT_TURN = /^external-import-turn-[1-9]\d*$/
/** The message that closes a first import. Later appends of the same session leave it out. */
export const IMPORT_END = '<EXTERNAL SESSION IMPORTED>'
/** The agent whose sessions Codex imports. */
export const IMPORT_SOURCE = 'Claude Code'

const CALL = 'external_agent_tool_call'
const RESULT = 'external_agent_tool_result'
const OPEN = /^\[(?:external_agent_tool_call: ([^\]\n]+)|external_agent_tool_result(: error)?)\]\n/
const NESTED_TAG = /^\[\/?external_agent_tool_(?:call|result)(?:[:\]])/m

export type Note = { tool: string; body: string } | { result: string; isError: boolean }

/** The importer can join prose and tools in one message. Only a standalone note identifies a call. */
export function noteOf(text: string): Note | undefined {
  const open = OPEN.exec(text)
  if (!open) return undefined
  const tool = open[1]
  const close = `[/${tool === undefined ? RESULT : CALL}]`
  if (!text.endsWith(close)) return undefined
  const inside = text.slice(open[0].length, -close.length)
  if ((inside && !inside.endsWith('\n')) || NESTED_TAG.test(inside)) return undefined
  const body = inside.slice(0, -1)
  return tool === undefined ? { result: body, isError: open[2] !== undefined } : { tool, body }
}

// Tools whose command can run over several lines. Their input has no file field.
const SHELLS = new Set(['Bash', 'PowerShell'])

/**
 * A call's input as the note kept it: the JSON object it printed, or the
 * description, command and file it picked out of the input, in that order.
 * Undefined when the note cannot say for sure: JSON cut short, no tool name,
 * a field out of order, or a field broken over lines where it has one line.
 */
export function inputOf(tool: string, body: string): Record<string, unknown> | undefined {
  if (tool === '' || tool === 'unknown') return undefined
  if (body.startsWith('input: ')) {
    try {
      const value: unknown = JSON.parse(body.slice('input: '.length))
      return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
    } catch {
      return undefined
    }
  }
  const isShell = SHELLS.has(tool)
  const input: Record<string, unknown> = {}
  let rest = body
  for (const [field, key, isMultiline] of [['description', 'description', false], ['command', 'command', isShell], ['file', 'file_path', false]] as const) {
    if (!rest.startsWith(field + ': ')) continue
    const value = rest.slice(field.length + 2)
    const cut = isMultiline ? -1 : value.indexOf('\n')
    input[key] = cut < 0 ? value : value.slice(0, cut)
    rest = cut < 0 ? '' : value.slice(cut + 1)
  }
  if (rest !== '' || Object.keys(input).length === 0 || (isShell && input.command === undefined)) return undefined
  return input
}

export type ImportedCall = { id: string; tool: string; input: Record<string, unknown>; result?: string; isError?: boolean }
type Waiting = { id: string; tool: string; input?: Record<string, unknown> }

const isAlike = (a: Waiting, b: Waiting): boolean => a.tool === b.tool && JSON.stringify(a.input) === JSON.stringify(b.input)
const isKnown = (call: Waiting): call is Waiting & { input: Record<string, unknown> } => call.input !== undefined

/**
 * Joins calls and their results. Claude Code finishes calls made together in
 * any order, so results join calls by position only when one call waits or
 * the waiting calls are alike. Calls made together that all returned keep
 * their input without a result; a failure among them, or a missing result,
 * leaves the whole group out.
 */
export class ImportedCalls {
  private calls: Waiting[] = []
  private results: { text: string; isError: boolean }[] = []

  /** The calls this note completes. `id` names the call a call note opens. */
  add(note: Note, id: string): ImportedCall[] {
    if ('tool' in note) {
      const done = this.results.length > 0 ? this.end() : []
      this.calls.push({ id, tool: note.tool, input: inputOf(note.tool, note.body) })
      return done
    }
    this.results.push({ text: note.result, isError: note.isError })
    return this.results.length >= this.calls.length ? this.end() : []
  }

  /** Closes the group in progress: the import ended, or this thread took over. */
  end(): ImportedCall[] {
    const { calls, results } = this
    this.calls = []
    this.results = []
    if (calls.length === 0 || results.length !== calls.length) return []
    if (calls.every(call => isAlike(call, calls[0]!))) {
      return calls.flatMap((call, i) => (isKnown(call) ? [{ id: call.id, tool: call.tool, input: call.input, result: results[i]!.text, isError: results[i]!.isError }] : []))
    }
    if (results.some(result => result.isError)) return []
    return calls.filter(isKnown).map(call => ({ id: call.id, tool: call.tool, input: call.input }))
  }
}
