// The alert band above the prompt, wired: the `AbovePrompt` row of this
// plugin. It draws the newest alert of this session (alert.ts) and passes
// (`next(e)`) while a survey holds the band, when there is none, and in a
// session whose main turn never started here (an old one opened for
// reading). `View` opens the pane on the item's detail card through the
// pane's own open and selection path, then clears the band.

import type { EngineInterface, RenderElement, RenderInput } from 'claude-code'

import { clearBand, redrawBand, shownAlert } from '../alert'
import type { Alert } from '../alert'
import { isTurnSession, readTaskView } from '../capture'
import { countError } from '../store'
import { memoryKey } from '../view'
import type { TaskView } from '../view'
import { bandText, bandTree, isNarrowBand, trailWidth } from './band-draw'
import { PANE, PANE_TITLE, openItem } from './pane'
import { CELL_PX, sizedSvg } from './tree'
import type { Table } from './tree'

type Dollar = EngineInterface

/** The trail's length, fixed for an alert as it is first drawn: a resize never makes its source again. */
let trailHeld: { seq: number; w: number } | undefined

function trailOf(alert: Alert, width: number): number {
  if (trailHeld?.seq !== alert.seq) trailHeld = { seq: alert.seq, w: trailWidth(width) }
  return trailHeld.w
}

/** The id the pane opens for an alert's memory: its line as the task holds it now (a stack's own line). */
function openIdOf(view: TaskView, alert: Alert): string {
  const item = view.sources.flatMap(source => source.items).find(one => memoryKey(one) === alert.key)
  if (item === undefined) return alert.id
  return item.isStack === true ? `stack:${item.id}` : item.id
}

/** `View`: the pane opens on the item's detail card, then the band clears. Failures are counted, never thrown. */
async function viewAlert($: Dollar, alert: Alert): Promise<void> {
  try {
    await $.ui.open({ id: PANE, title: PANE_TITLE })
  } catch {
    await countError($, 'band.view')
  }
  try {
    await openItem($, openIdOf(await readTaskView($), alert))
  } catch {
    await countError($, 'band.view')
  }
  if (clearBand()) await redrawBand($)
}

/**
 * This plugin's row of the band above the prompt: the newest alert, or
 * what is beneath (`pass`, called once, outside the try: a failure beneath
 * is its own, never counted or drawn twice here). Never throws of its own.
 */
export async function renderBand($: Dollar, e: RenderInput<'AbovePrompt'>, pass: () => Promise<RenderElement>): Promise<RenderElement> {
  let row: RenderElement | undefined
  try {
    if (!e.props.hasSurvey) row = await bandRow($, e)
  } catch {
    await countError($, 'band')
  }
  return row ?? pass()
}

/** The row for this session's alert; undefined when there is none, or the session's main turn never started here. */
async function bandRow($: Dollar, e: RenderInput<'AbovePrompt'>): Promise<RenderElement | undefined> {
  const sessionId = await $.session.id()
  if (!isTurnSession(sessionId)) return undefined
  const shown = shownAlert(sessionId)
  if (shown === undefined) return undefined
  const onView = () => viewAlert($, shown.alert)
  if (e.surface === 'desktop') {
    const width = Math.max(1, e.props.bodyColumns) * CELL_PX
    const { Box, Text, Button, Svg } = $.ui.resolve(e)
    const E: Table = { Box, Text, Button, Svg: sizedSvg(Svg, width) }
    return bandTree(E, { ...shown, trailW: trailOf(shown.alert, width), isNarrow: isNarrowBand(width), width }, onView)
  }
  // The terminal, VS Code and the phone: the same alert as one line of text.
  const { Box, Text, Button } = $.ui.resolve(e)
  return bandText({ Box, Text, Button }, shown)
}

/** For tests: a clean slate. */
export const __bandTest = {
  reset: (): void => {
    trailHeld = undefined
  },
}
