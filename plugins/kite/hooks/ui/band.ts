import type { EngineInterface, RenderChildren, RenderElement, RenderInput } from 'claude-code'

import { shownAlert, type Shown } from '../alert'
import { questionFor } from '../cards'
import { isTurnSession } from '../capture'
import { countError } from '../store'
import { cardElements, cardTree, RED } from './card'

function alertLine($: EngineInterface, e: RenderInput<'AbovePrompt'>, { alert, more }: Shown): RenderElement {
  const { Box, Text } = $.ui.resolve(e)
  const parts: RenderChildren[] = [Text({ color: RED, children: '■' }), ' ', Text({ maxLines: 1, children: alert.name })]
  if (more) parts.push(' ', Text({ dimColor: true, children: `+${more}` }))
  if (alert.type === 'sent') parts.push(' → ', Text({ color: RED, children: alert.place }))
  else {
    if (e.surface === 'desktop') parts.push(' → ', Text({ dimColor: true, children: alert.place }))
    if (alert.word) parts.push('  ', Text({ color: RED, children: alert.word }))
  }
  return Box({ key: 'kite:band', children: Text({ wrap: 'truncate-end', maxLines: 1, children: parts }) })
}

export async function renderBand($: EngineInterface, e: RenderInput<'AbovePrompt'>, pass: () => Promise<RenderElement>): Promise<RenderElement> {
  try {
    const sessionId = await $.session.id()
    const ask = questionFor(sessionId, e.props.hasSurvey)
    if (ask) return cardTree(cardElements($, e), ask.notes, ask.reason)
    if (!e.props.hasSurvey && isTurnSession(sessionId)) {
      const shown = shownAlert(sessionId)
      if (shown) return alertLine($, e, shown)
    }
  } catch {
    await countError($, 'band')
  }
  return pass()
}
