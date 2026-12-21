import type { Register } from 'claude-code'

import { beginQuestion, clearQuestion, endQuestion, noteCards, showQuestion } from './cards'
import { registerCommands } from './commands'
import { beginMemoryRead, textOf } from './handoff-check'
import { READ_TOOLS, sharedMemoryOp, WRITE_TOOLS } from './items'
import { registerMasking } from './mask'
import { renderCard, renderQuestion } from './ui/card'

export { continueLineOf } from './commands'

export const register: Register = (on, options) => {
  registerCommands(on)
  for (const tool of [...READ_TOOLS, ...WRITE_TOOLS]) {
    on('tool.call', { tool }, async ($, e, next) => {
      const done = sharedMemoryOp(tool) === 'read' ? beginMemoryRead() : undefined
      const asking = e.tool === 'mcp__kite_memory__request_access'
      if (asking) await beginQuestion($, e).catch(() => {})
      try {
        const ran = await next(e)
        if (ran.deny === undefined && !ran.isError) {
          const text = ran.text ?? (textOf(ran.result) || JSON.stringify(ran.result))
          await noteCards($, e.tool_use_id, e.tool, text, e.agentId).catch(() => {})
        }
        return ran
      } finally {
        done?.()
        if (asking) endQuestion($, e.tool_use_id)
      }
    })
  }

  if (options.maskSecrets !== false) registerMasking(on)

  on('classic.Elicitation', async ($, e, next) => {
    const result = await next(e)
    if (!result.block && !result.preventContinuation) showQuestion($, e)
    return result
  })

  on('classic.ElicitationResult', ($, e, next) => {
    clearQuestion($)
    return next(e)
  })

  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => renderCard($, e, await next(e)))
  on('ui.render', { component: 'AbovePrompt' }, ($, e, next) => renderQuestion($, e, () => next(e)))
}
