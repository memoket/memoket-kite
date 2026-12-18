import { sharedMemoryOp } from '../../kite/hooks/items'
import { isRecord } from '../../kite/hooks/labels'

type Fields = Record<string, unknown>

function fields(value: unknown): Fields {
  if (typeof value === 'string') {
    try { return fields(JSON.parse(value)) } catch { return {} }
  }
  return isRecord(value) ? value : {}
}

function encrypted(block: Fields): boolean {
  return block.type === 'text' && fields(block._meta)['codex/encryptedContent'] === true
}

function blockText(blocks: Fields[]): string {
  return blocks.map(block => {
    if (encrypted(block)) return ''
    if ((block.type === 'text' || block.type === 'input_text') && typeof block.text === 'string') return block.text
    if (block.type === 'resource') {
      const { text } = fields(block.resource)
      if (typeof text === 'string') return text
    }
    if (block.type === 'image' || block.type === 'input_image') return '[image]'
    return ''
  }).filter(Boolean).join('\n')
}

function responseText(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return blockText(value.map(fields))
  if (!isRecord(value)) return
  const blocks = Array.isArray(value.content) ? value.content.map(fields) : undefined
  // Codex suppresses structured content when a block is encrypted.
  if (blocks?.some(encrypted)) return blockText(blocks)
  if (value.structuredContent != null) return JSON.stringify(value.structuredContent)
  if (blocks) return blockText(blocks)
  return typeof value.output === 'string' ? value.output : JSON.stringify(value)
}

export function hookCall(event: unknown) {
  if (!isRecord(event) || event.hook_event_name !== 'PostToolUse' || typeof event.tool_name !== 'string') return
  const tool = event.tool_name.replace(/^functions\./, '')
  const op = sharedMemoryOp(tool)
  if (!op || typeof event.session_id !== 'string' || !event.session_id || typeof event.cwd !== 'string') return
  if (typeof event.tool_use_id !== 'string' || !event.tool_use_id || event.tool_input === undefined || event.tool_response === undefined) return
  const failed = isRecord(event.tool_response) && event.tool_response.isError === true
  const read = op === 'read' && !failed
  return { tool, session: event.session_id, id: event.tool_use_id, failed, text: read ? responseText(event.tool_response) : undefined }
}
