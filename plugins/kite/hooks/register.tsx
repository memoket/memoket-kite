import type { Register } from 'claude-code'

import { beginQuestion, clearQuestion, endQuestion, noteCards, showQuestion } from './cards'
import { registerCommands } from './commands'
import { beginMemoryRead } from './handoff-check'
import { memoryResult, READ_TOOLS } from './items'
import { renderCard, renderQuestion } from './ui/card'

export { continueLineOf } from './commands'

export const register: Register = on => {
  registerCommands(on)
  for (const tool of READ_TOOLS) {
    on('tool.call', { tool }, async ($, e, next) => {
      const done = beginMemoryRead()
      const asking = e.tool === 'mcp__kite_memory__request_access'
      if (asking) await beginQuestion($, e).catch(() => {})
      try {
        const ran = await next(e)
        if (ran.deny === undefined && !ran.isError) {
          const items = memoryResult(e.tool, ran.text, e.agentId)
          await noteCards($, e.tool_use_id, items).catch(() => {})
        }
        return ran
      } finally {
        done()
        if (asking) endQuestion($, e.tool_use_id)
      }
    })
  }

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
