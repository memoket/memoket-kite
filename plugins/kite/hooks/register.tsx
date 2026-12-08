// KITE: shows, live and for the past 30 days, what the agent pulled into its
// context with each tool call, colored by sensitivity, and for the current
// task (one session) which of the person's memories it took, item by item.
// It never blocks, asks or rewrites: every hook here hands on exactly what it
// was handed. Local only: no network.

import type { EngineInterface, Register } from 'claude-code'

import { SOURCE_NAMES } from './items'
import type { ItemSource } from './model'
import { clearBand, redrawBand } from './alert'
import { isScanning, requestScan } from './backfill'
import { continueHere, continueInCodex, continueWithMessage, forgetThreads, isHandoffPress, isThreadId, kiteCommandOf, runHandoffPress } from './handoff'
import { askCwd, ensureTaskLoaded, nextCallOrder, readProvider, noteCall, noteMessage, noteReach, noteTurn, requestTaskLoad, resumeLive, runTaskLoad, takeContextMemory } from './capture'
import { contextFillOf, countError, readHealth, readTaskMeta, isAutoOpenSpent, isSpentKept, keepSpent, markScanInterrupted, saltOf, securedOf, setContext, spendAutoOpen, userRulesOf } from './store'
import { renderBand } from './ui/band'
import { renderChip } from './ui/chip'
import { HANDOFF_WORDS } from './ui/handoff-draw'
import { PANE, PANE_TITLE, renderPane } from './ui/pane'

type Dollar = EngineInterface

/** The layout a /kite saw, kept with the session it ran in. */
type StoredLayout = { sessionId?: string; isFullscreen?: boolean }

/**
 * Whether the pane is a sidebar here, so it may open unasked: the desktop app,
 * or a terminal whose own /kite (this session's, not an earlier one's) ran in
 * the fullscreen layout. A terminal's layout is fixed per session and raises
 * no session.attach, so another session's answer says nothing of this one.
 */
async function isSidebar($: Dollar): Promise<boolean> {
  const surfaces = await $.session.surfaces().catch(() => [] as readonly string[])
  if (surfaces.includes('desktop')) return true
  if (!surfaces.includes('terminal')) return false
  const layout = (await $.store.get('layout').catch(() => undefined)) as StoredLayout | undefined
  if (layout?.isFullscreen !== true || typeof layout.sessionId !== 'string') return false
  const sessionId = await $.session.id().catch(() => undefined)
  return sessionId !== undefined && sessionId === layout.sessionId
}

/** Opens the pane; a refusal is counted, never thrown. */
async function openPane($: Dollar): Promise<void> {
  try {
    await $.ui.open({ id: PANE, title: PANE_TITLE })
  } catch {
    await countError($, 'pane')
  }
}

/**
 * The session whose person's message came in while the pane could not be
 * opened (the desktop had not attached yet): the desktop's attach opens it
 * then. Module memory, an id only.
 */
let promptSeenIn: string | undefined

/**
 * The pane opens unasked once a session: as the person's first message of
 * the session starts its turn, where the pane is a sidebar. A /kite, or the
 * person closing the pane, spends that open for the session, across a
 * relaunch too; the next session opens it again. Never awaited by the
 * prompt it follows.
 */
async function openOnFirstMessage($: Dollar): Promise<void> {
  try {
    const sessionId = await $.session.id()
    promptSeenIn = sessionId
    if (await isAutoOpenSpent($, sessionId)) return
    if (await isSpentKept($, sessionId)) {
      // Spent by the person in an earlier process: held for this one too, so the store is read once.
      await spendAutoOpen($, sessionId)
      return
    }
    if (!(await isSidebar($))) return
    await spendAutoOpen($, sessionId)
    await openPane($)
  } catch {
    await countError($, 'open')
  }
}

/**
 * `Continue in Codex` picked from the menu on a transcript row: the pane
 * opens on the card, or on the line the move leaves.
 */
async function continueFromMenu($: Dollar): Promise<void> {
  await openPane($)
  await continueInCodex($).catch(() => countError($, 'handoff'))
}

/** Spends this session's unasked open, the person's doing: kept across a relaunch. A session with no id has none to spend. */
async function spendOpen($: Dollar): Promise<void> {
  const sessionId = await $.session.id().catch(() => undefined)
  if (sessionId === undefined) return
  await spendAutoOpen($, sessionId)
  await keepSpent($, sessionId)
}

/** The person's next message clears the alert band above the prompt. Never throws. */
async function clearOnMessage($: Dollar): Promise<void> {
  try {
    if (clearBand()) await redrawBand($)
  } catch {
    await countError($, 'band.clear')
  }
}

/** At start: the command, a scan the last load left running, the status line. */
async function startUp($: Dollar): Promise<void> {
  await readProvider($)
  // On its own: a name another plugin holds costs /kite, not the rest of the start.
  try {
    await $.command.register({
      name: 'kite',
      description: 'Show what the agent pulled into its context; /kite scan reads the last 30 days; /kite codex continues this conversation in Codex; /kite continue ID picks up a Codex conversation here',
      argumentHint: '[scan|codex|continue ID]',
      immediate: true,
    })
  } catch {
    await countError($, 'command')
  }
  // A scan the last copy of this module was running ended with it.
  if (!isScanning()) await markScanInterrupted($)
  // The task so far, read back from the session's own transcript (a load mid-session sees all of it).
  requestTaskLoad($)
  // After a reload mid-session the live line comes back, at rest. Not awaited.
  void resumeLive($)
  // The plugin shows no status line: clear any it left set.
  try { $.ui.status(undefined) } catch { /* nothing to clear */ }
  // The context fill as it stands, for the pane's last line; session.measure keeps it after.
  try {
    await setContext($, contextFillOf((await $.session.usage()).context))
  } catch {
    await countError($, 'context')
  }
  // The salt makes the data folder; then it is made owner-only.
  void saltOf($)
    .then(
      () => securedOf($),
      () => countError($, 'salt'),
    )
    .catch(() => undefined)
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
    void openPane($).catch(() => undefined)
    return await continueWithMessage($, thread)
  } catch {
    await countError($, 'handoff')
    return { drop: 'Codex did not answer. Try again.' }
  }
}

export const register: Register = on => {
  // Observe only: await next(e), hand back exactly what it returned.
  // Before it, the live line is told what the call reaches (worked out aside, never awaited).
  on('tool.call', async ($, e, next) => {
    const at = Date.now()
    const startOrder = nextCallOrder()
    const cwd = askCwd($)
    try { noteReach($, e, cwd) } catch { void countError($, 'live.reach') }
    const ran = await next(e)
    noteCall($, e, ran, at, cwd, startOrder)
    return ran
  }).catch(($, e, next) => {
    void countError($, 'tool.call')
    return next(e)
  })

  // The main loop's turn: the live line thinks while it runs and rests when it ends. Aside: the turn never waits.
  on('turn.start', async ($, e, next) => {
    const ran = await next(e)
    if (e.agentId === undefined) void noteTurn($, true)
    return ran
  }).catch(($, e, next) => {
    void countError($, 'turn.start')
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const ran = await next(e)
    if (e.agentId === undefined) void noteTurn($, false, e.isAborted === true)
    return ran
  }).catch(($, e, next) => {
    void countError($, 'turn.complete')
    return next(e)
  })

  // The person's own message, once it entered: its size, and the first one as the task's title (memory only).
  // The session's first one also opens the pane, aside: the prompt never waits on it.
  // Any message clears the alert band, aside too.
  on('prompt.submit', async ($, e, next) => {
    // The desktop app sends a prompt prefilled from a link as pasted text, not as a command,
    // so `/kite continue ID` from Codex's button arrives here. It is KITE's own command: the
    // handoff runs with its check, and the line never reaches the model.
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
      void openOnFirstMessage($)
    }
    return ran
  }).catch(($, e, next) => {
    void countError($, 'prompt.submit')
    return next(e)
  })

  // How full the context window is, after each turn: three numbers for the pane's last line.
  // And, at most every few minutes, the notes the engine itself put into the context (aside).
  on('session.measure', async ($, e, next) => {
    const ran = await next(e)
    try {
      await setContext($, contextFillOf(e.context))
    } catch {
      await countError($, 'context')
    }
    void takeContextMemory($)
    return ran
  }).catch(($, e, next) => {
    void countError($, 'session.measure')
    return next(e)
  })

  // The desktop attached after the person's first message was in: the open it could not make then, made now.
  // Only for a session whose message this load saw, so viewing an old session opens nothing.
  on('session.attach', { surface: 'desktop' }, async ($, e, next) => {
    const ran = await next(e)
    // A client opening an old session: read it back now, not at the next tool call.
    try { ensureTaskLoaded($) } catch { void countError($, 'task.attach') }
    void (async () => {
      const id = await $.session.id().catch(() => undefined)
      if (id !== undefined && id === promptSeenIn) await openOnFirstMessage($)
    })()
    return ran
  }).catch(($, e, next) => {
    void countError($, 'session.attach')
    return next(e)
  })

  on('session.start', async ($, e, next) => {
    try {
      await startUp($)
    } catch {
      await countError($, 'start')
    }
    return next(e)
  })

  // The person closed the pane: it stays closed for the rest of this session, unless they run /kite.
  on('ui.close', async ($, e, next) => {
    try {
      if (e.id === 'kite' && e.origin.kind === 'person') await spendOpen($)
      if (e.id === 'kite') forgetThreads()
    } catch {
      await countError($, 'close')
    }
    return next(e)
  }).catch(($, e, next) => {
    void countError($, 'ui.close')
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
    // `/kite status`: what the pane holds for this session, in counts. Nothing is opened.
    if (action === 'status' && thread === '') return { text: await statusLine($), isTextDisplayOnly: true }
    try {
      const sessionId = await $.session.id().catch(() => undefined)
      const layout: StoredLayout = { isFullscreen: e.presentation.isFullscreen, ...(sessionId !== undefined ? { sessionId } : {}) }
      await $.store.set('layout', layout)
      // Opened by the person: the first message has nothing left to open.
      await spendOpen($)
    } catch {
      await countError($, 'layout')
    }
    await openPane($)
    try { ensureTaskLoaded($) } catch { void countError($, 'task.open') }
    // `/kite codex` and `/kite continue ID`: the card in the pane when the crossing holds something; else the move, its line in the pane.
    if (isHandoff) {
      const text = await (action === 'codex' ? continueInCodex($, true) : continueHere($, thread)).catch(async () => {
        await countError($, 'handoff')
        return 'Codex did not answer. Try again.'
      })
      return { text, isTextDisplayOnly: true }
    }
    if (action === 'scan' && thread === '') {
      const already = isScanning()
      requestScan($)
      return {
        text: already ? 'A scan is already running.' : 'Reading the last 30 days of transcripts.',
        isTextDisplayOnly: true,
      }
    }
    return { text: 'Pane opened. /kite scan reads the last 30 days.', isTextDisplayOnly: true }
  })

  on('ui.render', { component: 'Pane', requestId: 'kite' }, ($, e) => renderPane($, e))

  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => renderChip($, e, await next(e)))

  // A press that runs `kite handoff` runs on the press's own `$`. A Button's closure holds the `$` of the render that drew it,
  // which the host holds to a render's time; a Codex import can outlast that, and its end would then be drawn by no one.
  on('ui.press', { plugin: 'kite' }, async ($, e, next) => {
    const menu = e.component === 'ContextMenu' && e.element === 'kite:codex'
    const pane = e.component === 'Pane' && e.requestId === 'kite' && isHandoffPress(e.element)
    if (!menu && !pane) return next(e)
    if (menu) await continueFromMenu($)
    else await runHandoffPress($, e.element).catch(() => countError($, 'handoff'))
    return { element: e.element }
  }).catch(($, e, next) => next(e))

  // The menu on a transcript row (the desktop): `Continue in Codex`, once kite.json names KITE's command.
  on('ui.render', { component: 'ContextMenu' }, async ($, e, next) => {
    if ((await kiteCommandOf($)) === undefined) return next(e)
    const { Button } = $.ui.resolve(e)
    return Button({ key: 'kite:codex', label: HANDOFF_WORDS.action, onPress: () => continueFromMenu($) })
  })

  // The band above the prompt: this plugin's row, the newest alert of the session, else what is beneath.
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
    otherErrors ? `${otherErrors} Console error${otherErrors === 1 ? '' : 's'}` : '',
    policyErrors
      ? `Policy file ignored (${policyErrors} error${policyErrors === 1 ? '' : 's'}). Run kite policy check.`
      : 'Policy OK',
  ].filter(Boolean).join(' · ')
}
