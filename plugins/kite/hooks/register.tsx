import type { EngineInterface, Register } from 'claude-code'

import { SOURCE_NAMES } from './items'
import type { ItemSource } from './model'
import { clearBand, redrawBand } from './alert'
import { continueHere, continueInCodex, continueWithMessage, isThreadId } from './handoff'
import { askCwd, ensureTaskLoaded, nextCallOrder, readProvider, noteCall, noteMessage, noteTurn, requestTaskLoad, runTaskLoad, takeContextMemory } from './capture'
import { beginQuestion, clearQuestion, endQuestion, showQuestion } from './cards'
import { countError, readHealth, readTaskMeta, userRulesOf } from './store'
import { renderBand } from './ui/band'
import { renderCard } from './ui/card'

type Dollar = EngineInterface

/** The person's next message clears the alert band above the prompt. Never throws. */
async function clearOnMessage($: Dollar): Promise<void> {
  try {
    if (clearBand()) await redrawBand($)
  } catch {
    await countError($, 'band.clear')
  }
}

async function startUp($: Dollar): Promise<void> {
  await readProvider($)
  try {
    await $.command.register({
      name: 'kite',
      description: 'Continue a conversation in Codex, bring one here or check memory and policy status',
      argumentHint: '[codex|continue ID|status]',
      immediate: true,
    })
  } catch {
    await countError($, 'command')
  }
  requestTaskLoad($)
  void userRulesOf($)
}

/**
 * Origins that are the person: Enter in the terminal (`composer`), the desktop app and other
 * SDK hosts, which send what the person typed (`sdk`), and Remote Control (`bridge`).
 */
const PERSON_ORIGINS = new Set(['composer', 'sdk', 'bridge'])

function isPerson(origin: { kind: string }): boolean {
  return PERSON_ORIGINS.has(origin.kind)
}

// One line, `/kite continue ID`, alone or inside the tags a desktop paste adds.
const CONTINUE_LINE = /^\s*(?:<pasted_content id="[^"<>]*">\s*)?\/kite[ \t]+continue[ \t]+(\S+)\s*(?:<\/pasted_content id="[^"<>]*">)?\s*$/

/** The Codex conversation id a message asks to continue here, when it is only that line. */
export function continueLineOf(text: string): string | undefined {
  const thread = CONTINUE_LINE.exec(text)?.[1]
  return thread !== undefined && isThreadId(thread) ? thread : undefined
}

async function continueFromMessage($: Dollar, thread: string): Promise<{ text: string; context: string } | { drop: string }> {
  try {
    return await continueWithMessage($, thread)
  } catch {
    await countError($, 'handoff')
    return { drop: 'Codex did not answer. Try again.' }
  }
}

export const register: Register = on => {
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

  on('prompt.submit', async ($, e, next) => {
    const thread = e.command === undefined && isPerson(e.origin) ? continueLineOf(e.text) : undefined
    if (thread !== undefined) {
      const moved = await continueFromMessage($, thread)
      if ('drop' in moved) return moved
      return next({ ...e, text: moved.text, context: [...(e.context ?? []), moved.context] })
    }
    const ran = await next(e)
    if (!('drop' in ran) && e.isMeta !== true) void clearOnMessage($)
    if (!('drop' in ran) && e.command === undefined && e.isMeta !== true) {
      noteMessage($, ran.text)
    }
    return ran
  }).catch(($, e, next) => {
    void countError($, 'prompt.submit')
    return next(e)
  })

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

  on('command.run', { command: 'kite' }, async ($, e) => {
    const [word = '', thread = '', ...extra] = e.args.trim().split(/\s+/)
    const action = word.toLowerCase()
    const isHandoff = (action === 'codex' && thread === '') || action === 'continue'
    // A handoff starts only from the person, never from a command another plugin or the model sent.
    if (isHandoff && !isPerson(e.origin)) return { isTextDisplayOnly: true }
    if (action === 'continue' && (!isThreadId(thread) || extra.length > 0)) {
      return { text: 'Use /kite continue with a Codex conversation id.', isTextDisplayOnly: true }
    }
    if (action === 'status' && thread === '') return { text: await statusLine($), isTextDisplayOnly: true }
    if (isHandoff) {
      const text = await (action === 'codex' ? continueInCodex($) : continueHere($, thread)).catch(async () => {
        await countError($, 'handoff')
        return 'Codex did not answer. Try again.'
      })
      return { text, isTextDisplayOnly: true }
    }
    return { text: 'Use /kite codex, /kite continue ID or /kite status.', isTextDisplayOnly: true }
  })

  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => renderCard($, e, await next(e)))
  on('ui.render', { component: 'AbovePrompt' }, ($, e, next) => renderBand($, e, () => next(e)))
}

/**
 * One line of counts about this session's task: whether its transcript is
 * there, whether it was read back, the memories held by source, and the
 * failures caught by stage. Waits for a load in progress, at most 20 s.
 */
async function statusLine($: EngineInterface): Promise<string> {
  const info = await $.session.info().catch(() => undefined)
  const path = info?.transcriptPath ?? ''
  const isThere = path !== '' && (await $.fs.exists(path).catch(() => false))
  await Promise.race([runTaskLoad($).catch(() => undefined), new Promise<void>(resolve => { try { $.clock.after(20_000, () => resolve()) } catch { resolve() } })])
  const meta = await readTaskMeta($)
  await userRulesOf($)
  const health = await readHealth($)
  const sources = Object.entries(meta.bySource).map(([source, levels]) => `${SOURCE_NAMES[source as ItemSource] ?? source} ${Object.values(levels).reduce((a, b) => a + b, 0)}`).join(', ')
  const policyErrors = health.byStage.policy ?? 0
  const otherErrors = health.errors - policyErrors
  return [
    `Transcript ${path === '' ? 'unknown' : isThere ? 'found' : 'missing'}`,
    isThere && meta.isLoaded ? 'History loaded' : 'History unavailable',
    `${meta.items} ${meta.items === 1 ? 'memory' : 'memories'}${sources !== '' ? ` (${sources})` : ''}`,
    otherErrors ? `${otherErrors} plugin error${otherErrors === 1 ? '' : 's'}` : '',
    policyErrors
      ? `Policy file ignored (${policyErrors} error${policyErrors === 1 ? '' : 's'}). Run kite policy check.`
      : 'Policy OK',
  ].filter(Boolean).join(' · ')
}
