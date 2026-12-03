import { execFile } from 'node:child_process'
import { access } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { configuredPushUrl } from '../../kite/hooks/carry'
import { judge } from '../../kite/hooks/classify'
import type { Call, Ctx } from '../../kite/hooks/model'
import { takeOf } from '../../kite/hooks/task'
import { isProviderHost } from './provider'
import { record, type Fields } from './record'

function fields(value: unknown): Fields {
  if (typeof value === 'string') {
    try { return fields(JSON.parse(value)) } catch { return {} }
  }
  return record(value)
}

function blockText(blocks: unknown[]): string {
  return blocks.map(value => {
    const block = fields(value)
    if (encrypted(block)) return ''
    if ((block.type === 'text' || block.type === 'input_text') && typeof block.text === 'string') return block.text
    if (block.type === 'resource') {
      const resource = fields(block.resource)
      if (typeof resource.text === 'string') return resource.text
    }
    if (block.type === 'image' || block.type === 'input_image') return '[image]'
    return ''
  }).filter(Boolean).join('\n')
}

function encrypted(block: Fields): boolean {
  return block.type === 'text' && fields(block._meta)['codex/encryptedContent'] === true
}

function responseText(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return blockText(value)
  if (!value || typeof value !== 'object') return undefined
  const result = fields(value)
  // An encrypted block makes Codex use the content blocks in place of the structured alternative.
  if (Array.isArray(result.content) && result.content.some(block => encrypted(fields(block)))) return blockText(result.content)
  if (result.structuredContent != null) return JSON.stringify(result.structuredContent)
  if (Array.isArray(result.content)) return blockText(result.content)
  if (typeof result.output === 'string') return result.output
  return JSON.stringify(result)
}

function shellFailed(response: unknown): boolean {
  if (typeof response !== 'string') {
    const code = fields(response).exit_code
    return typeof code === 'number' && code !== 0
  }
  // The Bash hook has no exit code. This complete diagnostic comes from the launcher before the tool runs.
  const refusal = 'sandbox-exec: sandbox_apply: Operation not permitted'
  const output = response.trimEnd()
  if (!output.endsWith(refusal)) return false
  const header = output.slice(0, -refusal.length)
  return !header || /^(?:Chunk ID: [^\r\n]+\r?\n)?Wall time: \d+(?:\.\d+)? seconds\r?\nProcess exited with code [1-9]\d*\r?\n(?:Original token count: \d+\r?\n)?Output:\r?\n$/.test(header)
}

export function normalizeCall(toolName: string, toolInput: unknown, toolResponse?: unknown, id?: string, failed = false): Call {
  let name = toolName.replace(/^functions\./, '')
  let input = fields(toolInput)
  if (name === 'exec_command' || name === 'shell_command' || name === 'Bash') {
    name = 'Bash'
    input = { ...input, command: input.command ?? input.cmd }
  } else if (name === 'apply_patch') {
    const patch = typeof toolInput === 'string' ? toolInput : String(input.command ?? '')
    const paths = Array.from(patch.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm), m => m[1].trim())
    // The success receipt confirms writes and returns no old file contents.
    name = 'Write'
    input = { file_path: paths[0] ?? '', file_paths: paths, content: patch }
  } else if (name === 'view_image') {
    name = 'Read'
    input = { file_path: input.path }
  } else if (name === 'web_search') {
    name = 'WebSearch'
  }
  const call: Call = { tool: name, input }
  if (id) call.id = id
  const result = responseText(toolResponse)
  if (result !== undefined) call.resultText = result
  if (failed || (name === 'Bash' && shellFailed(toolResponse)) || (typeof toolResponse === 'object' && fields(toolResponse).isError === true)) call.isError = true
  return call
}

export function hookCall(event: Fields): Call | undefined {
  if (event.hook_event_name !== 'PostToolUse' && event.hook_event_name !== 'PreToolUse') return undefined
  if (typeof event.tool_name !== 'string' || !event.tool_name || typeof event.tool_use_id !== 'string' || !event.tool_use_id) return undefined
  if (event.tool_input === undefined || (event.hook_event_name === 'PostToolUse' && event.tool_response === undefined)) return undefined
  const call = normalizeCall(event.tool_name, event.tool_input, event.tool_response, event.tool_use_id)
  // Codex reports a silent shell completion as an empty string.
  if (event.hook_event_name === 'PostToolUse' && call.tool === 'Bash' && call.resultText === undefined) return undefined
  return call
}

const run = promisify(execFile)
async function gitRemote(cwd: string, alias?: string): Promise<string | undefined> {
  // Git's ambient traces can write repository paths and arguments outside the plugin data directory.
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/^GIT_(?:TRACE|REDIRECT_STD)/i.test(key)) delete env[key]
  }
  // Trace2 can also select file targets in system and global Git configuration.
  Object.assign(env, { GIT_TRACE2: '0', GIT_TRACE2_EVENT: '0', GIT_TRACE2_PERF: '0' })
  const git = async (...args: string[]): Promise<string | undefined> => {
    try { return (await run('git', args, { cwd, env, timeout: 1500, maxBuffer: 8192 })).stdout.trim() || undefined } catch { return undefined }
  }
  return configuredPushUrl(alias, git, file => access(join(cwd, file)).then(() => true, () => false))
}

export async function assessCall(call: Call, ctx: Ctx, at: number, provider?: string) {
  const workdir = call.tool === 'Bash' ? call.input.workdir : undefined
  const effective = typeof workdir === 'string' && workdir.startsWith('/') ? { ...ctx, cwd: workdir } : ctx
  const judgement = await judge(call, effective)
  const take = await takeOf(call, judgement, effective, { id: call.id ?? 'call', at, gitRemote })
  if (call.isError) delete take.payloads
  else if (provider && take.payloads) take.payloads = take.payloads.filter(payload => !isProviderHost(payload.host, provider))
  return take
}
