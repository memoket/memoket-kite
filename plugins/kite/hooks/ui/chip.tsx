// The 16 px mark under each tool row: one pictogram per memory the call
// took (high first), the red word of its first high item, an arrow when
// something left the machine. A call that took nothing personal and sent
// nothing keeps its row bare, so a coding session's many reads stay quiet.
// The engine's own row stays in the tree (`row`, from `await next(e)`).
// The data is the `chip` family in $.state: kinds, levels and depths only.

import type { EngineInterface, RenderElement, RenderInput } from 'claude-code'

import { readChip } from '../store'
import type { Table } from './tree'
import { chipTree, sizedSvg } from './tree'

/** The tool row `row` (the engine's own, from next) with KITE's marks under it. */
export async function renderChip($: EngineInterface, e: RenderInput<'ToolUse'>, row: RenderElement): Promise<RenderElement> {
  const chip = await readChip($, e.requestId)
  // No chip yet, or one an older version stored without marks: the row as it was.
  if (chip === null || chip.marks === undefined) return row
  // Nothing personal taken and nothing sent: no mark at all.
  if (chip.marks.length === 0 && chip.isSent !== true) return row
  let E: Table
  if (e.surface === 'terminal') {
    const { Box, Text, Button } = $.ui.resolve(e)
    E = { Box, Text, Button }
  } else {
    const { Box, Text, Button, Svg } = $.ui.resolve(e)
    E = { Box, Text, Button, Svg: sizedSvg(Svg) }
  }
  return E.Box({ flexDirection: 'column', children: [row, chipTree(E, chip.marks, chip.isSent === true, chip.reason, 'auto', chip.items)] })
}
