import type { On } from 'claude-code'

import { continueHere, continueInCodex, continueWithMessage, isThreadId } from './handoff'

export function registerCommands(on: On): void {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'kite',
      description: 'Continue a conversation in Codex or bring a Codex conversation here',
      argumentHint: '[codex|continue ID]',
      immediate: true,
    }).catch(() => {})
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    const thread = e.command === undefined && isPerson(e.origin) ? continueLineOf(e.text) : undefined
    if (thread === undefined) return next(e)
    const moved = await continueWithMessage($, thread)
    if ('drop' in moved) return moved
    return next({ ...e, text: moved.text, context: [...(e.context ?? []), moved.context] })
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
    if (isHandoff) {
      const text = await (action === 'codex' ? continueInCodex($) : continueHere($, thread))
      return { text, isTextDisplayOnly: true }
    }
    return { text: 'Use /kite codex or /kite continue ID.', isTextDisplayOnly: true }
  })
}

/**
 * Origins that are the person: Enter in the terminal (`composer`), the desktop app and other
 * SDK hosts, which send what the person typed (`sdk`), and Remote Control (`bridge`).
 */
const PERSON_ORIGINS = new Set(['composer', 'sdk', 'bridge'])

function isPerson(origin: { kind: string }): boolean {
  return PERSON_ORIGINS.has(origin.kind)
}

// Desktop pastes may wrap the command in pasted_content tags.
const CONTINUE_LINE = /^\s*(?:<pasted_content id="[^"<>]*">\s*)?\/kite[ \t]+continue[ \t]+(\S+)\s*(?:<\/pasted_content id="[^"<>]*">)?\s*$/

export function continueLineOf(text: string): string | undefined {
  const thread = CONTINUE_LINE.exec(text)?.[1]
  return thread !== undefined && isThreadId(thread) ? thread : undefined
}
