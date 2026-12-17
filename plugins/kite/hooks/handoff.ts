// Continuing this conversation in Codex, or a Codex conversation here, through
// `kite handoff`. Each press prepares the move once; the card, the move and its
// receipt share that prepared object, held in module memory only.

import type { EngineInterface } from 'claude-code'

import { parseCommand } from './bash'
import { currentProvider, readTaskView, repoResolver, runTaskLoad, taskRules } from './capture'
import { judge } from './classify'
import { extractItems } from './items'
import type { Call, ItemDepth, ItemKind, ItemLevel, ItemSource, MemoryItem } from './model'
import { isHeldNote } from './model'
import { isAbsolutePath, isWindowsExecutable, isWindowsPath, resolvePath } from './paths'
import { RULES, secretFileRule } from './rules'
import type { Rules } from './rules'
import { classOrder, judgeItem } from './sensitivity'
import { maskSecrets } from './secrets'
import { homeOf, kiteHomeOf, userRulesOf, windowsHost } from './store'
import type { TaskItem, TaskView } from './view'
import { memoryKey, reasonWord } from './view'

type Dollar = EngineInterface

/** How long one `kite handoff` run may take: starting Codex and an import take seconds, a large one more. */
export const RUN_MS = 120_000
/** The one line the pane shows when kite.json is missing. */
export const MISSING_KITE = 'Install memoket-kite, then run kite setup claude'
/** The running line while `--check` reads what would cross. */
export const CHECKING = 'Checking'
const CHANGED = 'This conversation changed; press again'
const INCOMPLETE = 'The handoff check was incomplete. Press again.'
const NO_ANSWER = 'Codex did not answer. Try again.'
const TIMEOUT = 'Codex timed out. Try again.'
const ERRORS = [
  CHANGED, INCOMPLETE, NO_ANSWER, TIMEOUT,
  'Codex did not find this session. Check the conversation and try again.',
  'This conversation already continued in Codex. Open its Codex thread.',
  'The Codex conversation this one continued in was archived or deleted. Restore it in Codex, or start a new Claude Code session.',
  'Codex is not installed. Install the Codex app or CLI and try again.',
  'Codex did not open. Open the conversation in Codex.',
  "KITE could not use its folder. Check KITE_HOME and the folder's permissions.",
]

// ------------------------------------------------------------ the crossing

/** One row of the card: what crosses, in the list's look. `label` is the item's own title, '' when it has none. */
export type CrossingRow = {
  class: string
  label: string
  kind: ItemKind
  level: ItemLevel
  depth: ItemDepth
  source: ItemSource
  /** How many memories the row stands for (a folded stack's names). */
  count: number
  isStack: boolean
  word: string
  /** Keys and high items: the word is red. */
  isRed: boolean
}

/**
 * The crossing summary, the same shape both ways: where it goes, key and class
 * counts (what the receipt keeps), the classes the conversation's own words
 * touch (`words`, from the command's check) and the rows the card names.
 */
export type Crossing = { to: string; secrets: number; classes: Record<string, number>; words: Record<string, number>; items: CrossingRow[] }

/** Whether the card has a row to show: a key, or a high or private item the session took. */
export function holdsSomething(crossing: Crossing): boolean {
  return crossing.items.length > 0
}

/** The person's own stores, whose high and private items the card names. */
const PERSONAL: ReadonlySet<ItemSource> = new Set<ItemSource>(['mail', 'calendar', 'meetings', 'chat', 'docs', 'files', 'photos', 'memory', 'shared'])

/** Keys first, then high, then private. */
function weightOf(row: CrossingRow): number {
  return row.class === 'key' ? 3 : row.level === 'high' ? 2 : row.level === 'private' ? 1 : 0
}

/** An item as a card row, when the card names it: a key with a value, or a high or private item from a personal source. */
function rowOf(item: TaskItem): CrossingRow | undefined {
  const isKey = item.kind === 'key' && item.hasNoKeyValue !== true
  if (!isKey && (item.level === 'ordinary' || !PERSONAL.has(item.source))) return undefined
  const word = isKey ? 'Key' : (reasonWord(item) ?? (item.level === 'high' ? 'High risk' : 'Private'))
  const cls = isKey ? 'key' : (item.reason ?? item.level)
  const isStack = item.isStack === true
  return {
    class: cls,
    label: maskSecrets(item.title),
    kind: item.kind,
    level: item.level,
    depth: item.depth,
    source: item.source,
    count: isStack ? Math.max(1, item.count ?? 1) : 1,
    isStack,
    word,
    isRed: isKey || item.level === 'high',
  }
}

/**
 * What this session's conversation would carry into Codex, from the items the
 * session took (the task view). A held note is left out: only its summary
 * entered the conversation. Pure.
 */
export function crossingOf(view: Pick<TaskView, 'sources'>, to: string): Crossing {
  const crossing: Crossing = { to, secrets: 0, classes: {}, words: {}, items: [] }
  for (const item of view.sources.flatMap(source => source.items)) {
    if (isHeldNote(item)) continue
    const row = rowOf(item)
    if (row === undefined) continue
    if (row.class === 'key') crossing.secrets += row.count
    else crossing.classes[row.class] = (crossing.classes[row.class] ?? 0) + row.count
    crossing.items.push(row)
  }
  crossing.items.sort((a, b) => weightOf(b) - weightOf(a))
  return crossing
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`
}

function countOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

/** A key row: masked on its way here, never red; going into Codex as written, red. */
function keyRow(label: string, count: number, isMasked: boolean): CrossingRow {
  return { class: 'key', label, kind: 'key', level: isMasked ? 'private' : 'high', depth: 'full', source: 'keys', count, isStack: false, word: isMasked ? 'Masked' : 'Key', isRed: !isMasked }
}

/**
 * The command's crossing summary, going `to` a provider. From Codex the keys
 * were masked before the packet left the command, so one row says how many,
 * never red. Into Codex (`isKeyMasked` false) Codex reads them as written, so
 * each is a red row under the label the command masked. Word classes stay
 * counts, for the receipt and the line of mentions, never rows. Pure.
 */
export function crossingFrom(value: unknown, masked: number, to: string, options: { isKeyMasked?: boolean } = {}): Crossing {
  const isKeyMasked = options.isKeyMasked ?? true
  const summary = isRecord(value) ? value : {}
  const counts: Record<string, number> = {}
  if (isRecord(summary.classes)) for (const [name, count] of Object.entries(summary.classes)) if (countOf(count) > 0) counts[name] = countOf(count)
  const secrets = Math.max(countOf(summary.secrets), masked)
  const listed = Array.isArray(summary.items) ? summary.items.filter(isRecord) : []
  const keys = listed.filter(one => one.class === 'secret' && typeof one.label === 'string' && one.label !== '').map(one => String(one.label))
  const items: CrossingRow[] = []
  if (!isKeyMasked && keys.length > 0) items.push(...keys.map(label => keyRow(label, 1, false)))
  else if (secrets > 0) items.push(keyRow(plural(secrets, 'key'), secrets, isKeyMasked))
  return { to, secrets, classes: counts, words: counts, items }
}

/**
 * The card for a move into Codex: the keys the session took (named by their
 * variables), then any further key the command's check of the whole
 * conversation found, by its masked label (one that does not start with a
 * taken key's name first), then the items the session took. Counts are the
 * larger of the two. Pure.
 */
export function cardCrossing(checked: Crossing, taken: Crossing): Crossing {
  const takenKeys = taken.items.filter(row => row.class === 'key')
  const names = takenKeys.map(row => row.label).filter(label => label !== '')
  const isNamed = (label: string): boolean => names.some(name => label.startsWith(name))
  const found = checked.items.filter(row => row.class === 'key')
  const further = [...found.filter(row => !isNamed(row.label)), ...found.filter(row => isNamed(row.label))].slice(0, Math.max(0, checked.secrets - taken.secrets))
  const items = [...takenKeys, ...further, ...taken.items.filter(row => row.class !== 'key')]
  items.sort((a, b) => weightOf(b) - weightOf(a))
  const classes = { ...checked.classes }
  for (const [name, count] of Object.entries(taken.classes)) classes[name] = Math.max(classes[name] ?? 0, count)
  return { to: checked.to, secrets: Math.max(checked.secrets, taken.secrets), classes, words: checked.words, items }
}

/** The most rows the card names; past them a dim `+N more`. */
export const CARD_ROWS = 5
/** The most classes the line of mentions names before `and N more`. */
const MENTIONS_SHOWN = 4

/**
 * The card's dim line as words: the classes the conversation's own words touch
 * (never an item's reason) that none of the first CARD_ROWS rows names, in the
 * order reasons rank, unlisted classes last. Never a key: keys are rows. Pure.
 */
export function mentionsOf(crossing: Crossing, order: readonly string[] = classOrder((taskRules() ?? RULES).policy)): string[] {
  const shown = new Set(crossing.items.slice(0, CARD_ROWS).map(row => row.word.toLowerCase()))
  const rank = (name: string): number => (order.includes(name) ? order.indexOf(name) : order.length)
  const named = Object.entries(crossing.words).filter(([name, count]) => count > 0 && name !== 'secret' && name !== 'key').map(([name]) => name)
  named.sort((a, b) => rank(a) - rank(b))
  const words: string[] = []
  for (const name of named) {
    const word = (reasonWord({ reason: name }) ?? name).toLowerCase()
    if (!shown.has(word) && !words.includes(word)) words.push(word)
  }
  return words
}

/** The card's dim line: `Also mentions health, salary, money`, past MENTIONS_SHOWN `and N more`; '' for none. */
export function mentionsLine(words: readonly string[]): string {
  if (words.length === 0) return ''
  const more = words.length - MENTIONS_SHOWN
  return `Also mentions ${words.slice(0, MENTIONS_SHOWN).join(', ')}${more > 0 ? ` and ${more} more` : ''}`
}

// ------------------------------------------------------------ the command's answers

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

export type CodexThread = { id: string; title: string; updatedAt?: number }

/** A receipt as the detail shows it: ids, counts and the time; the title only in memory. */
export type Receipt = {
  direction: 'to-codex' | 'from-codex'
  to: string
  thread: string
  title: string
  at: number
  secrets: number
  classes: Record<string, number>
  opened?: boolean
  /** False when the move went through but `kite` could not write its receipt to disk. */
  recorded?: boolean
  turns?: number
  omitted?: number
}

type Tool = { name: string; input: string }
type Packet = { thread: string; title: string; text: string; tools: Tool[]; turns: number; omitted: number; masked: number }
type Summary = { to: string; secrets: number; classes: Record<string, number>; items: { class: string; label: string }[] }
type Direction = 'to-codex' | 'from-codex'
type Prepared = { source: string; destination: string; provider: string; title: string; crossing: Summary } & (
  { direction: 'to-codex'; revision: { size: number; mtime: string }; session: string | null; target: string | null; labels: string[] } |
  { direction: 'from-codex'; revision: { turns: number; lastItem: string | null }; packet: Packet }
)

function named(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function validSummary(value: unknown): value is Summary {
  return isRecord(value) && named(value.to) && count(value.secrets) &&
    isRecord(value.classes) && Object.entries(value.classes).every(([key, n]) => named(key) && count(n)) &&
    Array.isArray(value.items) && value.items.every(row => isRecord(row) && named(row.class) && named(row.label)) &&
    value.items.filter(row => row.class === 'secret').length === value.secrets
}

function validPrepared(value: unknown, direction: Direction, source: string, destination: string, provider: string | undefined, labelCount: number): value is Prepared {
  if (!isRecord(value) || value.direction !== direction || value.source !== source || value.destination !== destination ||
    !named(value.provider) || (provider !== undefined && value.provider !== provider) || !named(value.title) ||
    !validSummary(value.crossing) || value.crossing.to !== value.provider || !isRecord(value.revision)) return false
  const rev = value.revision
  if (direction === 'to-codex') return count(rev.size) && typeof rev.mtime === 'string' && /^-?\d+$/.test(rev.mtime) &&
    (value.session === null || typeof value.session === 'string' && UUID.test(value.session)) &&
    (value.target === null || typeof value.target === 'string' && UUID.test(value.target)) &&
    Array.isArray(value.labels) && value.labels.length === labelCount && value.labels.every(label => typeof label === 'string')
  const packet = value.packet
  return UUID.test(source) && UUID.test(destination) && count(rev.turns) && (rev.lastItem === null || named(rev.lastItem)) && isRecord(packet) &&
    packet.thread === source && packet.title === value.title && typeof packet.text === 'string' && count(packet.turns) &&
    count(packet.omitted) && packet.turns + packet.omitted <= rev.turns && count(packet.masked) && packet.masked === value.crossing.secrets &&
    Array.isArray(packet.tools) && packet.tools.every(tool => isRecord(tool) && named(tool.name) && typeof tool.input === 'string')
}

/**
 * What a Codex conversation brought here, as the `From Codex` group: its
 * keys, masked before they left the command; the person's files and keys its
 * typed calls name (only their names came, tool output never does); the words
 * it mentions. Module memory only.
 */
export type FromCodex = { rows: CrossingRow[]; mentions: string[] }

/** A time the command gave: epoch seconds or milliseconds, or an ISO date. */
function timeOf(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value < 1e12 ? value * 1000 : value
  if (typeof value === 'string') {
    const at = Date.parse(value)
    return Number.isNaN(at) ? undefined : at
  }
  return undefined
}

/** `codex-threads` output: `{ threads: [...] }` or a bare list; newest first (an undated one last), at most 20. Pure. */
export function threadsOf(value: unknown): CodexThread[] {
  const list: unknown[] = Array.isArray(value) ? value : isRecord(value) && Array.isArray(value.threads) ? value.threads : []
  const threads = list.flatMap((one): CodexThread[] => {
    if (!isRecord(one) || typeof one.id !== 'string' || one.id === '') return []
    const title = typeof one.title === 'string' && one.title.trim() !== '' ? maskSecrets(one.title.trim()) : 'Conversation from Codex'
    const updatedAt = timeOf(one.updatedAt)
    return [{ id: one.id, title, ...(updatedAt !== undefined ? { updatedAt } : {}) }]
  })
  // A stable sort: threads the command gave in one time keep its order.
  threads.sort((a, b) => (b.updatedAt ?? -Infinity) - (a.updatedAt ?? -Infinity))
  return threads.slice(0, 20)
}

/** How long ago, in one short word: `now`, `5m`, `3h`, `2d`, `4w`, `5mo`. */
export function ageOf(at: number | undefined, now: number): string {
  if (at === undefined) return ''
  const minutes = Math.max(0, Math.floor((now - at) / 60_000))
  if (minutes < 1) return 'now'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  if (days < 14) return `${days}d`
  return days < 60 ? `${Math.floor(days / 7)}w` : `${Math.floor(days / 30)}mo`
}

/** Read only a complete JSON answer from the command. */
export function jsonOf(stdout: string): unknown {
  try { return JSON.parse(stdout) } catch { return undefined }
}

/** Only the command's fixed errors may be displayed. */
export function errorOf(ran: { stdout: string; stderr: string }): string {
  // The command can warn (a damaged policy) before it fails; the reason it failed is its last line.
  const last = ran.stderr.split('\n').map(line => line.trim()).filter(line => line !== '').at(-1)
  return ERRORS.find(message => last === `kite: ${message}`) ?? NO_ANSWER
}

/** `isCommand`: shown by /kite codex, whose output row the host adds to the transcript after the check. */
type Card = { handoff: Prepared; crossing: Crossing; kite: string; fromCodex?: FromCodex; isCommand?: boolean }

/**
 * The pane's one line about the last handoff of this session. A move into
 * Codex ends in exactly one of: done and opened (`Continued in Codex`), done
 * and not opened (`Open in Codex`), or a failure with its one-line reason
 * (`Could not continue in Codex`). A failure that is not such a move (a
 * Codex conversation that could not come here, KITE not set up) is its text.
 */
export type HandoffLine =
  | { state: 'running'; text: string; direction: 'to-codex' | 'from-codex'; since: number }
  | { state: 'error'; text: string; direction?: 'to-codex' }
  | { state: 'done'; receipt: Receipt; error?: string }

/** `isShown`: a refresh of a list already on screen, which stays drawn while it reads. */
type Threads = { status: 'loading' | 'ready' | 'absent'; list: CodexThread[]; isShown?: boolean }

type Held = { sessionId: string; card?: Card; line?: HandoffLine; threads?: Threads; fromCodex?: FromCodex; isAllThreads: boolean; isReceiptOpen: boolean }

let held: Held | undefined
let busy: Held | undefined

/**
 * This session's handoff memory; a new session (a /clear) starts it over.
 * An id that could not be read ('') is no new session: the memory stays, so
 * a failed read can never orphan a move in flight.
 */
function heldOf(sessionId: string): Held {
  if (held !== undefined && (sessionId === '' || held.sessionId === sessionId)) return held
  held = { sessionId, isAllThreads: false, isReceiptOpen: false }
  return held
}

/** What the pane draws of the handoff for this session. */
export type HandoffView = {
  card?: { to: string; rows: CrossingRow[]; mentions: string[] }
  line?: HandoffLine
  /** Absent while loading, and where Codex or KITE is missing. */
  threads?: CodexThread[]
  isAllThreads: boolean
  receipt?: Receipt
  /** A move into Codex that failed, opened from its line: the one-line reason. */
  failure?: string
  /** What the last Codex conversation appended here brought with it. */
  fromCodex?: FromCodex
}

export function handoffView(sessionId: string): HandoffView {
  const h = held?.sessionId === sessionId ? held : undefined
  if (h === undefined) return { isAllThreads: false }
  const receipt = h.isReceiptOpen && h.line?.state === 'done' ? h.line.receipt : undefined
  const failure = h.isReceiptOpen && h.line?.state === 'error' && h.line.direction === 'to-codex' ? h.line.text : undefined
  return {
    ...(h.card !== undefined ? { card: { to: h.card.crossing.to, rows: h.card.crossing.items, mentions: mentionsOf(h.card.crossing) } } : {}),
    ...(h.line !== undefined ? { line: h.line } : {}),
    // A refresh keeps the list it had on screen, an empty one too; a first read shows nothing until it lands.
    ...(h.threads?.status === 'ready' || h.threads?.isShown === true ? { threads: h.threads.list } : {}),
    isAllThreads: h.isAllThreads,
    ...(receipt !== undefined ? { receipt } : {}),
    ...(failure !== undefined ? { failure } : {}),
    ...(h.fromCodex !== undefined && h.card === undefined ? { fromCodex: h.fromCodex } : {}),
  }
}

function redraw($: Dollar): void {
  try {
    $.ui.invalidate('ui.render')
  } catch {
    // Drawn at the pane's next change, or by the next look while a run is on (lookAgain).
  }
}

/** How often the pane looks again while a run is on: whichever `$` started it, the pane sees it end within this. */
export const LOOK_MS = 1_000
/** How long past RUN_MS a run may stay `running` before the pane ends it: a run whose answer never came. */
export const STALE_MS = 15_000

let lookTimer: { cancel: () => void } | undefined

/**
 * Drawn while a run is on: the pane asks to be drawn again in LOOK_MS with
 * its own `$`, so the end of a run is drawn even when the redraw the run
 * asked for was lost (a `$` the host no longer serves). One timer at a time.
 * A run still `running` STALE_MS past RUN_MS is ended as not finished, and
 * the next press may run again.
 */
export function lookAgain($: Dollar, sessionId: string, now: number): void {
  const h = held?.sessionId === sessionId ? held : undefined
  const line = h?.line
  if (h === undefined || line?.state !== 'running') return
  if (now - line.since > RUN_MS + STALE_MS) {
    if (busy === h) busy = undefined
    held = { ...h, line: failure(line.direction, TIMEOUT), isReceiptOpen: false }
    return
  }
  lookTimer?.cancel()
  try {
    lookTimer = $.clock.after(LOOK_MS, () => {
      lookTimer = undefined
      redraw($)
    })
  } catch {
    // Drawn again at the pane's next change.
  }
}

/** The `kite` executable kite.json names, when the file and the executable are there. */
export async function kiteCommandOf($: Dollar): Promise<string | undefined> {
  try {
    const folder = await kiteHomeOf($)
    if (folder === undefined) return undefined
    const json = JSON.parse(await $.fs.read(`${folder}/kite.json`)) as unknown
    const kite = isRecord(json) ? json.kite : undefined
    if (typeof kite !== 'string' || !isAbsolutePath(kite)) return undefined
    if (await windowsHost($) || isWindowsPath(folder) || isWindowsPath(kite)) {
      if (!isWindowsExecutable(kite, 'either')) return undefined
    }
    return (await $.fs.exists(kite)) ? kite : undefined
  } catch {
    return undefined
  }
}

/** Runs `kite handoff ...` with --json and reads its answer; a refusal or a failure is one short line. */
async function runKite($: Dollar, argv: readonly string[], input?: unknown): Promise<{ json: Record<string, unknown> | unknown[] } | { error: string }> {
  try {
    const ran = await $.process.run([...argv, '--json'], { timeoutMs: RUN_MS, ...(input === undefined ? {} : { stdin: JSON.stringify(input) }) })
    if (ran.exitCode !== 0) return { error: errorOf(ran) }
    if (ran.isStdoutTruncated) return { error: INCOMPLETE }
    const json = jsonOf(ran.stdout)
    return isRecord(json) || Array.isArray(json) ? { json } : { error: INCOMPLETE }
  } catch (error) {
    return { error: error instanceof Error && /timed? ?out|deadline/i.test(error.message) ? TIMEOUT : NO_ANSWER }
  }
}

function setLine($: Dollar, h: Held, line: HandoffLine | undefined): void {
  if (held !== h) return
  h.line = line
  h.isReceiptOpen = false
  redraw($)
}

/** The time a run starts at, by the host's clock (a test's own), else the machine's. */
async function nowOf($: Dollar): Promise<number> {
  return $.clock.now().catch(() => Date.now())
}

async function running($: Dollar, text: string, direction: 'to-codex' | 'from-codex'): Promise<HandoffLine> {
  return { state: 'running', text, direction, since: await nowOf($) }
}

function failure(direction: Direction, text: string): HandoffLine {
  return { state: 'error', text, ...(direction === 'to-codex' ? { direction } : {}) }
}

/** The words a finished move leaves, for /kite codex and /kite continue: its line in the pane, no title. */
function endWords(line: HandoffLine | undefined): string {
  if (line?.state === 'done') {
    if (line.receipt.direction === 'from-codex') return HANDOFF_END.fromDone
    return line.receipt.opened === false ? HANDOFF_END.open : HANDOFF_END.done
  }
  return line?.state === 'error' ? line.text : HANDOFF_END.done
}

/** How a move into Codex ends, in the pane's words. */
export const HANDOFF_END = {
  done: 'Continued in Codex',
  open: 'Open in Codex',
  failed: 'Could not continue in Codex',
  fromDone: 'Continued from Codex',
} as const

// ------------------------------------------------------------ one check and one move per press

/** `isCommand`: run by /kite codex rather than a press. */
export function continueInCodex($: Dollar, isCommand = false): Promise<string> {
  return prepare($, 'to-codex', undefined, isCommand)
}

export function continueHere($: Dollar, thread: string): Promise<string> {
  return prepare($, 'from-codex', thread)
}

/** `/kite continue ID`, which a Codex conversation's `Continue in Claude Code` leaves in the composer. */
export function isThreadId(text: string): boolean {
  return UUID.test(text)
}

async function prepare($: Dollar, direction: Direction, thread?: string, isCommand = false): Promise<string> {
  const sessionId = await $.session.id().catch(() => '')
  if (busy) return 'A handoff is already running'
  const h = heldOf(sessionId)
  if (h.card) {
    // A command now adds its own output row too, so the open card must expect it.
    if (isCommand && h.card.handoff.direction === 'to-codex') h.card.isCommand = true
    return cardWords(h.card)
  }
  busy = h
  try {
    if (!sessionId) throw new Error(CHANGED)
    const kite = await kiteCommandOf($)
    if (!kite) {
      setLine($, h, { state: 'error', text: MISSING_KITE })
      return MISSING_KITE
    }
    setLine($, h, await running($, CHECKING, direction))
    const card = await check($, h, kite, direction, thread)
    if (holdsSomething(card.crossing)) {
      h.card = isCommand ? { ...card, isCommand } : card
      setLine($, h, undefined)
      return cardWords(card)
    }
    await execute($, h, card)
  } catch (error) {
    return await reportFailure($, h, direction, error)
  } finally {
    if (busy === h) busy = undefined
  }
  return endWords(h.line)
}

/** Match Python's spelling of the Windows transcript path. */
async function transcriptOf($: Dollar): Promise<string> {
  const { platform, transcriptPath } = await $.session.info()
  return ['win32', 'windows'].includes(platform) && isWindowsPath(transcriptPath) ? transcriptPath.replace(/\//g, '\\') : transcriptPath
}

/** The command's `--prepare` for this session, validated and read into a card. Throws one of ERRORS. */
async function check($: Dollar, h: Held, kite: string, direction: Direction, thread?: string): Promise<Card> {
  const sessionId = h.sessionId
  const source = thread ?? await transcriptOf($)
  if (!source) throw new Error(CHANGED)
  const destination = direction === 'to-codex' ? 'Codex' : sessionId
  let provider: string | undefined
  let taken: Crossing | undefined
  let loading = false
  if (direction === 'to-codex') {
    await Promise.race([runTaskLoad($).catch(() => undefined), new Promise<void>(resolve => { try { $.clock.after(20_000, resolve) } catch { resolve() } })])
    const view = await readTaskView($)
    loading = view.status === 'loading'
    taken = crossingOf(view, '')
  } else {
    provider = await currentProvider($)
  }
  const labels = taken?.items.flatMap(row => [row.label, row.word, row.class])
  const args = provider === undefined ? ['--transcript', source] : [source, '--destination', destination, '--provider', provider]
  const checked = await runKite($, [kite, 'handoff', direction, ...args, '--prepare'], labels)
  if ('error' in checked) throw new Error(checked.error)
  const handoff = checked.json
  if (!validPrepared(handoff, direction, source, destination, provider, labels?.length ?? 0)) throw new Error(INCOMPLETE)
  let fromCodex: FromCodex | undefined
  let crossing = crossingFrom(handoff.crossing, 0, handoff.provider, { isKeyMasked: direction === 'from-codex' })
  if (handoff.direction === 'to-codex' && taken) {
    taken.classes = {}
    taken.items.forEach((row, i) => {
      const at = i * 3
      row.label = handoff.labels[at]!
      row.word = handoff.labels[at + 1]!
      if (row.class !== handoff.labels[at + 2]) row.class = 'custom'
      if (row.class !== 'key') taken.classes[row.class] = (taken.classes[row.class] ?? 0) + row.count
    })
    crossing = cardCrossing(crossing, taken)
    if (loading && !holdsSomething(crossing)) throw new Error(INCOMPLETE)
    const items = [...handoff.crossing.items.filter(row => row.class !== 'secret')]
    for (const row of crossing.items) {
      if (row.class === 'key') {
        for (let i = 0; i < row.count; i++) items.push({ class: 'secret', label: row.label || 'Key' })
      } else if (row.label) {
        items.push({ class: row.class, label: row.label })
      }
    }
    handoff.crossing = { to: crossing.to, secrets: crossing.secrets, classes: crossing.classes, items }
  } else if (handoff.direction === 'from-codex') {
    fromCodex = fromCodexRows(handoff.crossing, await toolItems($, handoff.packet.tools), handoff.packet.masked)
    const names = fromCodex.rows.filter(row => row.depth === 'name' && row.level !== 'ordinary')
    const counts: Record<string, number> = {}
    for (const row of names) counts[row.class] = (counts[row.class] ?? 0) + row.count
    crossing.classes = { ...crossing.classes }
    for (const [name, count] of Object.entries(counts)) crossing.classes[name] = Math.max(crossing.classes[name] ?? 0, count)
    crossing.items.push(...names)
    handoff.crossing.classes = crossing.classes
    handoff.crossing.items.push(...names.map(row => ({ class: row.class, label: row.label || row.kind })))
  }
  if (held !== h || await $.session.id() !== sessionId) throw new Error(CHANGED)
  return { handoff, crossing, kite, fromCodex }
}

async function reportFailure($: Dollar, h: Held, direction: Direction, error: unknown): Promise<string> {
  const message = error instanceof Error && ERRORS.includes(error.message) ? error.message : NO_ANSWER
  // A new pane must be able to show the reason even though the old session's card is gone.
  const session = message === CHANGED ? await $.session.id().catch(() => '') : h.sessionId
  setLine($, session && session !== h.sessionId ? heldOf(session) : h, failure(direction, message))
  return message
}

function cardWords(card: Card): string {
  return `Goes to ${card.crossing.to} with this conversation. Answer in the KITE pane.`
}

async function verifySession($: Dollar, h: Held, p: Prepared): Promise<void> {
  const matches = p.direction === 'to-codex' ? await transcriptOf($) === p.source :
    await currentProvider($) === p.provider && p.destination === h.sessionId
  const sessionId = await $.session.id()
  if (!matches || sessionId !== h.sessionId || held !== h) throw new Error(CHANGED)
}

/** Hands a Codex conversation's packet to this session; false when the session refused it. */
type Deliver = (text: string) => Promise<boolean>

/** Execute exactly the object shown on the card. The command verifies the source revision. */
async function execute($: Dollar, h: Held, card: Card, deliver?: Deliver): Promise<void> {
  const p = card.handoff
  setLine($, h, await running($, p.direction === 'to-codex' ? 'Continuing in Codex' : 'Reading from Codex', p.direction))
  await verifySession($, h, p)
  const got = await runKite($, [card.kite, 'handoff', 'execute'], p)
  if ('error' in got) throw new Error(got.error)
  const out = got.json
  if (!isRecord(out) || !named(out.thread)) throw new Error(INCOMPLETE)
  const receipt: Receipt = { direction: p.direction, to: p.provider, thread: out.thread, title: p.title, at: Date.now(), secrets: p.crossing.secrets, classes: p.crossing.classes }
  if (p.direction === 'to-codex') {
    if (typeof out.opened !== 'boolean') throw new Error(INCOMPLETE)
    receipt.opened = out.opened
    if (out.recorded === false) receipt.recorded = false
  } else {
    if (out.thread !== p.source) throw new Error(INCOMPLETE)
    const packet = p.packet
    await verifySession($, h, p)
    const taken = deliver ? await deliver(packetText(packet)) : await appendPacket($, packetText(packet))
    if (!taken) {
      setLine($, h, { state: 'error', text: 'Claude Code did not take the conversation. Press again.' })
      return
    }
    const group = card.fromCodex
    h.fromCodex = group && (group.rows.length || group.mentions.length) ? group : undefined
    receipt.turns = packet.turns
    receipt.omitted = packet.omitted
  }
  setLine($, h, { state: 'done', receipt })
}

async function appendPacket($: Dollar, text: string): Promise<boolean> {
  const added = await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } })
  return added.deny === undefined
}

const ASK_CONTINUE = 'Continue'
const ASK_CANCEL = 'Cancel'
export const NOT_CONTINUED = 'Not continued from Codex.'

/** One line for the host's own question: where it goes and what it carries, keys masked. */
function askWords(card: Card): string {
  const keys = card.crossing.items.filter(row => row.class === 'key').reduce((sum, row) => sum + row.count, 0)
  const words = [...new Set(card.crossing.items.filter(row => row.class !== 'key').map(row => row.word))]
  const carried = [...(keys ? [`${keys} masked ${keys === 1 ? 'key' : 'keys'}`] : []), ...words.slice(0, 3)]
  return `Goes to ${card.crossing.to} with this conversation: ${carried.join(', ')}. Continue?`
}

/**
 * `/kite continue ID` sent as a message, as the desktop app sends the line Codex prefills.
 * The conversation enters with the message instead of after it, so Claude picks it up at
 * once. Something sensitive asks first in the host's own dialog, which waits on the person.
 */
export async function continueWithMessage($: Dollar, thread: string): Promise<{ text: string; context: string } | { drop: string }> {
  const sessionId = await $.session.id().catch(() => '')
  if (busy) return { drop: 'A handoff is already running' }
  const h = heldOf(sessionId)
  busy = h
  try {
    if (!sessionId) throw new Error(CHANGED)
    const kite = await kiteCommandOf($)
    if (!kite) {
      setLine($, h, { state: 'error', text: MISSING_KITE })
      return { drop: MISSING_KITE }
    }
    setLine($, h, await running($, CHECKING, 'from-codex'))
    const card = await check($, h, kite, 'from-codex', thread)
    if (holdsSomething(card.crossing)) {
      const answer = await $.ui.ask(askWords(card), { header: 'KITE', options: [ASK_CONTINUE, ASK_CANCEL] }).catch(() => ASK_CANCEL)
      if (answer !== ASK_CONTINUE) {
        setLine($, h, undefined)
        return { drop: NOT_CONTINUED }
      }
    }
    let packet: string | undefined
    await execute($, h, card, async text => {
      packet = text
      return true
    })
    if (packet === undefined) return { drop: endWords(h.line) }
    return { text: `Continue this conversation from Codex: ${card.handoff.title}`, context: packet }
  } catch (error) {
    return { drop: await reportFailure($, h, 'from-codex', error) }
  } finally {
    if (busy === h) busy = undefined
  }
}

/** The list's one read in flight, and whose: a second ask for the same session joins it. */
let threadsRun: { h: Held; run: Promise<void> } | undefined

/** Whether the pane, drawing this session, should ask for its Codex conversations: not yet asked since it opened. */
export function wantsThreads(sessionId: string): boolean {
  return sessionId !== '' && (held?.sessionId !== sessionId || held.threads === undefined)
}

/**
 * The project's Codex conversations, once per opening of the pane, or anew
 * on `force` (the refresh). KITE or Codex missing: the section stays absent.
 * `sessionId`: the session the pane draws, when the caller knows it.
 */
export async function loadThreads($: Dollar, force = false, sessionId?: string): Promise<void> {
  const h = heldOf(sessionId ?? (await $.session.id().catch(() => '')))
  if (threadsRun?.h === h) return threadsRun.run
  const run = readThreads($, h, force)
  threadsRun = { h, run }
  try {
    await run
  } finally {
    if (threadsRun?.run === run) threadsRun = undefined
  }
}

async function readThreads($: Dollar, h: Held, force: boolean): Promise<void> {
  if (h.threads !== undefined && !force) return
  const isShown = h.threads?.status === 'ready'
  const list = h.threads?.list ?? []
  h.threads = { status: 'loading', list, ...(isShown ? { isShown } : {}) }
  const kite = await kiteCommandOf($)
  const got = kite === undefined ? undefined : await runKite($, [kite, 'handoff', 'codex-threads'])
  // Settled even when another session took the pane meanwhile, so a return to this one never finds it loading.
  // A refresh that fails keeps the list it had on screen; a first read that fails leaves the section out.
  if (got !== undefined && !('error' in got)) h.threads = { status: 'ready', list: threadsOf(got.json) }
  else h.threads = force && isShown ? { status: 'ready', list } : { status: 'absent', list: [] }
  if (held === h) redraw($)
}

/** The pane closed: its Codex list is read again when it opens. */
export function forgetThreads(): void {
  if (held !== undefined && held.threads?.status !== 'loading') held.threads = undefined
}

export function toggleThreads($: Dollar): void {
  if (held === undefined) return
  held.isAllThreads = !held.isAllThreads
  redraw($)
}

/** Only typed tool metadata can supply evidence of a call. A clipped input is ambiguous. */
export function toolCall({ name, input }: Tool): Call | undefined {
  if (!input.trim() || input.length >= 120 || input.endsWith('…')) return undefined
  if (name === 'shell') return { tool: 'Bash', input: { command: input } }
  if (name === 'view image') return { tool: 'Read', input: { file_path: input } }
  if ((name === 'Bash' || name === 'PowerShell') && input.startsWith('command: ')) return { tool: 'Bash', input: { command: input.slice(9) } }
  if (name === 'Read' && input.startsWith('file: ')) return { tool: 'Read', input: { file_path: input.slice(6) } }
  return undefined
}

/** A taken item as a row of the group: only its name came, so a key file is no key value and never red. */
function nameRow(item: MemoryItem): CrossingRow {
  const isKey = item.kind === 'key' || item.source === 'keys'
  const level: ItemLevel = isKey ? 'private' : item.level
  const word = isKey ? 'Name only' : (reasonWord(item) ?? (level === 'high' ? 'High risk' : level === 'private' ? 'Private' : ''))
  return { class: isKey ? 'key' : (item.reason ?? level), label: item.title, kind: item.kind, level, depth: 'name', source: item.source, count: 1, isStack: false, word, isRed: !isKey && level === 'high' }
}

/**
 * The group from the command's summary (one row per masked key, by the label
 * it masked; the words for the dim line) and the items the classifier found
 * in the packet's typed calls, each once. Keys first, then high, private, the
 * rest. Pure.
 */
function fromCodexRows(summary: unknown, items: readonly MemoryItem[], masked = 0): FromCodex {
  const crossing = crossingFrom(summary, masked, 'Anthropic')
  const listed = isRecord(summary) && Array.isArray(summary.items) ? summary.items.filter(isRecord) : []
  const labels = [...new Set(listed.filter(one => one.class === 'secret' && typeof one.label === 'string' && one.label !== '').map(one => maskSecrets(String(one.label))))]
  const rows = labels.length > 0 ? labels.map(label => keyRow(label, 1, true)) : crossing.items
  const seen = new Set<string>()
  for (const item of items) {
    const key = memoryKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    rows.push(nameRow({ ...item, title: maskSecrets(item.title) }))
  }
  rows.sort((a, b) => weightOf(b) - weightOf(a))
  return { rows, mentions: mentionsOf({ ...crossing, items: rows }) }
}

/** Paths explicitly named by a typed argument. Prose inside argument values stays prose. */
function argumentPaths(value: unknown, key = ''): string[] {
  if (typeof value === 'string') return /^(?:files?|file_?paths?|file_?names?|notebook_path|paths?)$/i.test(key) ? [value] : []
  if (Array.isArray(value)) return value.flatMap(field => argumentPaths(field, key))
  return isRecord(value) ? Object.entries(value).flatMap(([name, field]) => argumentPaths(field, name)) : []
}

/** A visible path can cross even when the tool edited a file or its command was clipped. */
function pathsInTool({ name, input }: Tool, cwd: string, home: string, rules: Rules): string[] {
  if (name === 'edit') return input.split(', ')
  if (name === 'view image') return [input]
  if (['Read', 'Edit', 'Write', 'MultiEdit', 'NotebookRead', 'NotebookEdit'].includes(name) && input.startsWith('file: ')) return [input.slice(6)]
  const args = jsonOf(input.startsWith('input: ') ? input.slice(7) : input)
  let command: string | undefined
  if (name === 'shell') command = input
  if (name === 'Bash' || name === 'PowerShell') {
    if (input.startsWith('command: ')) command = input.slice(9)
    else if (isRecord(args) && typeof args.command === 'string') command = args.command
  }
  if (!command) return argumentPaths(args)
  const paths = parseCommand(command, cwd, home, rules)
  return [...paths.reads, ...paths.lists, ...paths.writes, ...paths.uploads]
}

/** Apply the current policy to the name alone, even outside the person's usual file roots. */
function sensitiveFileName(path: string, id: string, home: string, rules: Rules): MemoryItem | undefined {
  const title = path.split(/[\\/]/).at(-1)
  if (!title || title === '…') return undefined
  const isKeyFile = secretFileRule(path, home, rules) !== undefined
  const item: MemoryItem = {
    id, toolUseId: id, ref: path, title, depth: 'name', level: 'ordinary',
    source: isKeyFile ? 'keys' : 'files', kind: isKeyFile ? 'key' : 'doc', hasNoKeyValue: isKeyFile,
  }
  const judged = judgeItem(item, rules)
  return judged.level === 'ordinary' ? undefined : { ...item, ...judged }
}

/** Classify what each typed input carries before offering the move. */
async function toolItems($: Dollar, tools: readonly Tool[]): Promise<MemoryItem[]> {
  if (tools.length === 0) return []
  try {
    const [cwd, home, { rules }] = await Promise.all([$.session.cwd(), homeOf($), userRulesOf($)])
    const repos = repoResolver($)
    // No fingerprint of these calls is kept: a salt of their own, gone with them.
    const ctx = { cwd, home, cwdRepo: await repos.resolve(cwd), salt: crypto.randomUUID(), repoOf: (path: string) => repos.lookup(path) }
    const items: MemoryItem[] = []
    for (const [i, tool] of tools.entries()) {
      const id = `codex-line-${i}`
      const call = toolCall(tool)
      const named = call && { ...call, id }
      const found = named ? extractItems(named, await judge(named, ctx, rules), ctx, rules) : []
      items.push(...found)
      for (const path of new Set(pathsInTool(tool, cwd, home, rules))) {
        if (!path.trim()) continue
        const abs = resolvePath(path, cwd, home)
        if (found.some(item => item.ref === abs)) continue
        const name = sensitiveFileName(abs, id, home, rules)
        if (name) items.push(name)
      }
    }
    return items
  } catch {
    throw new Error(INCOMPLETE)
  }
}

/** Heads the row the model reads, so it knows where the conversation came from. */
function packetText(packet: Packet): string {
  const lines = [`Continuing a Codex conversation: ${packet.title}`]
  if (packet.omitted) lines.push(`${packet.omitted} earlier turn${packet.omitted === 1 ? '' : 's'} left out.`)
  if (packet.text) lines.push(packet.text)
  for (const tool of packet.tools) lines.push(`[tool] ${tool.name}: ${tool.input}`)
  return lines.join('\n\n')
}

export async function answerCard($: Dollar, isContinue: boolean): Promise<void> {
  const h = held
  const card = h?.card
  if (!h || !card || busy) return
  h.card = undefined
  if (!isContinue) return setLine($, h, undefined)
  busy = h
  try {
    await execute($, h, card).catch(async error => {
      if (card.isCommand !== true || !(error instanceof Error) || error.message !== CHANGED) throw error
      // The host stores /kite codex's own output row after the check, so the stamp the card holds is
      // always stale. A second check stands for the card only when the person would see the same card.
      const again = await check($, h, card.kite, 'to-codex')
      if (!sameCrossing(again.crossing, card.crossing)) {
        h.card = again
        setLine($, h, undefined)
        return
      }
      await execute($, h, again)
    })
  } catch (error) {
    await reportFailure($, h, card.handoff.direction, error)
  } finally {
    if (busy === h) busy = undefined
  }
}

/** Whether two checks would draw the same card: destination, counts, words and rows. */
function sameCrossing(a: Crossing, b: Crossing): boolean {
  const rows = (crossing: Crossing) => crossing.items.map(row => [row.class, row.label, row.kind, row.level, row.depth, row.source, row.count, row.isStack, row.word, row.isRed])
  const counts = (record: Record<string, number>) => Object.entries(record).sort(([x], [y]) => x.localeCompare(y))
  return a.to === b.to && a.secrets === b.secrets &&
    JSON.stringify([counts(a.classes), counts(a.words), rows(a)]) === JSON.stringify([counts(b.classes), counts(b.words), rows(b)])
}

/**
 * `Open in Codex`, the line a move left when Codex did not come forward: the
 * command opens the same link again. Opened, the line becomes `Continued in
 * Codex`; else it stays for another try.
 */
export async function openInCodex($: Dollar): Promise<void> {
  const h = held
  const line = h?.line
  if (h === undefined || busy || line?.state !== 'done' || line.receipt.direction !== 'to-codex' || line.receipt.opened !== false) return
  busy = h
  try {
    const kite = await kiteCommandOf($)
    if (kite === undefined) return setLine($, h, { ...line, error: MISSING_KITE })
    const got = await runKite($, [kite, 'handoff', 'open', line.receipt.thread])
    if (h.line !== line) return
    if ('error' in got) return setLine($, h, { ...line, error: got.error })
    if (!isRecord(got.json) || got.json.thread !== line.receipt.thread || got.json.opened !== true) return setLine($, h, { ...line, error: INCOMPLETE })
    setLine($, h, { state: 'done', receipt: { ...line.receipt, opened: true } })
  } finally {
    if (busy === h) busy = undefined
  }
}

/** Opens the detail of the last handoff (its receipt, or why a move into Codex failed), or closes it. */
export function openReceipt($: Dollar, isOpen: boolean): void {
  if (held === undefined) return
  held.isReceiptOpen = isOpen
  redraw($)
}

/** The Codex conversation a `Continue here` press names, by its Button's key. */
function threadOfPress(element: string): string | undefined {
  const thread = /^kite:codex:(.+)$/.exec(element)?.[1]
  return thread === 'all' || thread === 'refresh' ? undefined : thread
}

/** Whether a press, by its Button's key, runs `kite handoff`. */
export function isHandoffPress(element: string): boolean {
  return ['kite:codex', 'kite:handoff:continue', 'kite:handoff:open', 'kite:codex:refresh'].includes(element) || threadOfPress(element) !== undefined
}

/**
 * Runs a handoff press with the press's own `$`, which the host does not hold
 * to a render's time, so a long import's end is still drawn. Other presses
 * keep the pane Buttons' own closures.
 */
export async function runHandoffPress($: Dollar, element: string): Promise<void> {
  if (element === 'kite:codex') {
    await continueInCodex($)
    return
  }
  if (element === 'kite:handoff:continue') return answerCard($, true)
  if (element === 'kite:handoff:open') return openInCodex($)
  if (element === 'kite:codex:refresh') return loadThreads($, true)
  const thread = threadOfPress(element)
  if (thread !== undefined) await continueHere($, thread)
}

/** For tests: a clean slate, and a move into Codex left running since `since`. */
export const __handoffTest = {
  reset: (): void => {
    held = undefined
    busy = undefined
    threadsRun = undefined
    lookTimer?.cancel()
    lookTimer = undefined
  },
  running: (sessionId: string, since: number): void => {
    held = { sessionId, isAllThreads: false, isReceiptOpen: false, line: { state: 'running', text: 'Continuing in Codex', direction: 'to-codex', since } }
    busy = held
  },
}
