// A Claude Code session as Codex's importer writes it into a thread's history:
// every message a user or agent message with its plain text, tool calls and
// results as tagged notes, the first import closed by a marker. Fictional data.

const CALL = 'external_agent_tool_call'
const RESULT = 'external_agent_tool_result'

/** The importer's cut: past `max` characters, the first `max - 3` and `...`. */
export function cut(text, max) {
  const chars = [...text]
  return chars.length <= max ? text : chars.slice(0, max - 3).join('') + '...'
}

/** A tool call note: description, command and file when the input has them, else the input as JSON. */
export function callNote(name, input) {
  const lines = [`[${CALL}: ${name}]`]
  if (input !== null && typeof input === 'object' && !Array.isArray(input)) {
    if (typeof input.description === 'string') lines.push(`description: ${input.description}`)
    if (typeof input.command === 'string') lines.push(`command: ${input.command}`)
    const file = typeof input.file_path === 'string' ? input.file_path : input.file
    if (typeof file === 'string') lines.push(`file: ${file}`)
    if (lines.length === 1) lines.push(`input: ${cut(JSON.stringify(input), 2000)}`)
  } else if (input !== undefined) lines.push(`input: ${cut(JSON.stringify(input), 2000)}`)
  lines.push(`[/${CALL}]`)
  return lines.join('\n')
}

/** A tool result note, its text cut at 4,000 characters. */
export function resultNote(text, isError = false) {
  const label = isError ? `[${RESULT}: error]` : `[${RESULT}]`
  return text ? `${label}\n${cut(text, 4000)}\n[/${RESULT}]` : `${label}\n[/${RESULT}]`
}

/** A message's parts joined as the importer joins them. */
export const message = (...parts) => parts.join('\n\n')

/**
 * The history lines of an import: `messages` as [role, text], role `user`
 * or `assistant` (a message holding only results is the agent's). `first`:
 * the number of the first imported turn; `marker`: whether this import
 * closes with the marker (an append of new turns does not).
 */
export function importLines(messages, { stamp, startedAt = 946_684_800, first = 1, marker = true } = {}) {
  const row = (type, payload) => ({ type, timestamp: stamp, payload })
  const lines = []
  let turn
  for (const [role, text] of messages) {
    if (role === 'user') {
      if (turn !== undefined) lines.push(row('event_msg', { type: 'task_complete', turn_id: turn, last_agent_message: null, started_at: startedAt }))
      turn = `external-import-turn-${first++}`
      lines.push(row('event_msg', { type: 'task_started', turn_id: turn, started_at: startedAt, model_context_window: null, collaboration_mode_kind: 'default' }))
      lines.push(row('event_msg', { type: 'user_message', message: text, images: null, local_images: [], text_elements: [] }))
      lines.push(row('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] }))
    } else if (turn !== undefined) {
      lines.push(row('event_msg', { type: 'agent_message', message: text, phase: null, memory_citation: null }))
      lines.push(row('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }))
    }
  }
  if (turn !== undefined) {
    if (marker) lines.push(row('event_msg', { type: 'agent_message', message: '<EXTERNAL SESSION IMPORTED>', phase: null, memory_citation: null }))
    lines.push(row('event_msg', { type: 'token_count', info: { total_token_usage: { total_tokens: 42 }, last_token_usage: { total_tokens: 42 } }, rate_limits: null }))
    lines.push(row('event_msg', { type: 'task_complete', turn_id: turn, last_agent_message: null, started_at: startedAt, completed_at: startedAt }))
  }
  return lines
}
