import type { EngineInterface, On, Register } from 'claude-code'

import { askCwd, ensureTaskLoaded, nextCallOrder, readProvider, noteCall, noteTurn, requestTaskLoad, takeContextMemory } from './capture'
import { beginQuestion, clearQuestion, endQuestion, showQuestion } from './cards'
import { installCommand, registerCommands, registerPrompts } from './commands'
import { countError, userRulesOf } from './store'
import { renderBand } from './ui/band'
import { renderCard } from './ui/card'

export { continueLineOf } from './commands'

export const register: Register = on => {
  observeCalls(on)
  registerPrompts(on)
  observeSession(on)
  registerCommands(on)
  render(on)
}

function observeCalls(on: On): void {
  on('tool.call', async ($, e, next) => {
    const at = Date.now()
    const startOrder = nextCallOrder()
    const cwd = askCwd($)
    const asking = e.tool === 'mcp__kite_memory__request_access'
    if (asking) await beginQuestion($, e).catch(() => countError($, 'cards.ask'))
    try {
      const ran = await next(e)
      noteCall($, e, ran, at, cwd, startOrder)
      return ran
    } finally {
      if (asking) endQuestion($, e.tool_use_id)
    }
  })

  on('classic.Elicitation', async ($, e, next) => {
    const result = await next(e)
    if (!result.block && !result.preventContinuation) showQuestion($, e)
    return result
  })

  on('classic.ElicitationResult', ($, e, next) => {
    clearQuestion($)
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    const ran = await next(e)
    if (e.agentId === undefined) await noteTurn($)
    return ran
  })
}

function observeSession(on: On): void {
  on('session.measure', async ($, e, next) => {
    const ran = await next(e)
    void takeContextMemory($)
    return ran
  })

  on('session.attach', { surface: 'desktop' }, async ($, e, next) => {
    const ran = await next(e)
    try { ensureTaskLoaded($) } catch { void countError($, 'task.attach') }
    return ran
  })

  on('session.start', async ($, e, next) => {
    try {
      await startUp($)
    } catch {
      await countError($, 'start')
    }
    return next(e)
  })
}

function render(on: On): void {
  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => renderCard($, e, await next(e)))
  on('ui.render', { component: 'AbovePrompt' }, ($, e, next) => renderBand($, e, () => next(e)))
}

async function startUp($: EngineInterface): Promise<void> {
  await readProvider($)
  await installCommand($)
  requestTaskLoad($)
  void userRulesOf($)
}
