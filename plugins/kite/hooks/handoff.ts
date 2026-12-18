import type { EngineInterface } from 'claude-code'

import { parseCommand } from './bash'
import { currentProvider, handoffView, repoResolver, taskRules } from './capture'
import { judge } from './classify'
import { extractItems } from './items'
import type { Call, ItemKind, ItemLevel, ItemSource, MemoryItem } from './model'
import { isHeldNote } from './model'
import { isAbsolutePath, isWindowsExecutable, isWindowsPath, resolvePath } from './paths'
import { RULES, secretFileRule } from './rules'
import type { Rules } from './rules'
import { classOrder, judgeItem } from './sensitivity'
import { maskSecrets } from './secrets'
import { homeOf, kiteHomeOf, userRulesOf, windowsHost } from './store'
import type { TaskItem, TaskView } from './view'
import { classWord, memoryKey, reasonWord } from './view'

type Dollar = EngineInterface

/** How long one `kite handoff` run may take: starting Codex and an import take seconds, a large one more. */
export const RUN_MS = 120_000
export const MISSING_KITE = 'Install memoket-kite, then run kite setup claude.'
const CHANGED = 'This conversation changed. Try again.'
const INCOMPLETE = 'The handoff check was incomplete. Try again.'
const NO_ANSWER = 'Codex did not answer. Try again.'
const TIMEOUT = 'Codex timed out. Try again.'
const ERRORS = [
  CHANGED, INCOMPLETE, NO_ANSWER, TIMEOUT,
  'Codex did not find this session. Check the conversation and try again.',
  'This conversation already continued in Codex. Open its Codex thread.',
  'The Codex conversation this one continued in was archived or deleted. Restore it in Codex, or start a new Claude Code session.',
  'Codex is not installed. Install the Codex app or CLI and try again.',
  "KITE could not use its folder. Check KITE_HOME and the folder's permissions.",
]

type CrossingRow = {
  class: string
  label: string
  kind: ItemKind
  level: ItemLevel
  count: number
  word: string
}

type Crossing = { to: string; secrets: number; classes: Record<string, number>; words: Record<string, number>; items: CrossingRow[] }

export function holdsSomething(crossing: Crossing): boolean {
  return crossing.items.length > 0
}

const PERSONAL: ReadonlySet<ItemSource> = new Set<ItemSource>(['mail', 'calendar', 'meetings', 'chat', 'docs', 'files', 'photos', 'memory', 'shared'])

/** Keys first, then high, then private. */
function weightOf(row: CrossingRow): number {
  return row.class === 'key' ? 3 : row.level === 'high' ? 2 : 1
}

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
    count: isStack ? Math.max(1, item.count ?? 1) : 1,
    word,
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

export function crossingFrom({ to, secrets, classes, items }: Summary, direction: Direction): Crossing {
  const rows: CrossingRow[] = []
  if (direction === 'to-codex') {
    for (const { label, class: name } of items) {
      if (name === 'secret') rows.push({ class: 'key', label, kind: 'key', level: 'high', count: 1, word: 'Key' })
    }
  } else if (secrets) {
    rows.push({ class: 'key', label: plural(secrets, 'key'), kind: 'key', level: 'private', count: secrets, word: 'Masked' })
  }
  return { to, secrets, classes, words: classes, items: rows }
}

export function mergeCrossings(checked: Crossing, taken: Crossing): Crossing {
  const takenKeys = taken.items.filter(row => row.class === 'key')
  const names = takenKeys.map(row => row.label).filter(label => label !== '')
  const isNamed = (label: string): boolean => names.some(name => label.startsWith(name))
  const found = checked.items
  const further = [...found.filter(row => !isNamed(row.label)), ...found.filter(row => isNamed(row.label))].slice(0, Math.max(0, checked.secrets - taken.secrets))
  const items = [...takenKeys, ...further, ...taken.items.filter(row => row.class !== 'key')]
  items.sort((a, b) => weightOf(b) - weightOf(a))
  const classes = { ...checked.classes }
  for (const [name, count] of Object.entries(taken.classes)) classes[name] = Math.max(classes[name] ?? 0, count)
  return { to: checked.to, secrets: Math.max(checked.secrets, taken.secrets), classes, words: checked.words, items }
}

const MAX_ITEMS = 5
const MENTIONS_SHOWN = 4

export function mentionsOf(crossing: Crossing, order: readonly string[] = classOrder((taskRules() ?? RULES).policy)): string[] {
  const shown = new Set(crossing.items.slice(0, MAX_ITEMS).map(row => row.word.toLowerCase()))
  const rank = (name: string): number => (order.includes(name) ? order.indexOf(name) : order.length)
  const named = Object.entries(crossing.words).filter(([name, count]) => count > 0 && name !== 'secret' && name !== 'key').map(([name]) => name)
  named.sort((a, b) => rank(a) - rank(b))
  const words: string[] = []
  for (const name of named) {
    const word = classWord(name).toLowerCase()
    if (!shown.has(word) && !words.includes(word)) words.push(word)
  }
  return words
}

export function mentionsLine(words: readonly string[]): string {
  if (words.length === 0) return ''
  const more = words.length - MENTIONS_SHOWN
  return `Also mentions ${words.slice(0, MENTIONS_SHOWN).join(', ')}${more > 0 ? ` and ${more} more` : ''}`
}

// ------------------------------------------------------------ the command's answers

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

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
async function runKite($: Dollar, argv: readonly string[], input?: unknown): Promise<{ json: Record<string, unknown> } | { error: string }> {
  try {
    const ran = await $.process.run([...argv, '--json'], { timeoutMs: RUN_MS, ...(input === undefined ? {} : { stdin: JSON.stringify(input) }) })
    if (ran.exitCode !== 0) return { error: errorOf(ran) }
    if (ran.isStdoutTruncated) return { error: INCOMPLETE }
    const json = jsonOf(ran.stdout)
    return isRecord(json) ? { json } : { error: INCOMPLETE }
  } catch (error) {
    return { error: error instanceof Error && /timed? ?out|deadline/i.test(error.message) ? TIMEOUT : NO_ANSWER }
  }
}

/** Match Python's spelling of the Windows transcript path. */
async function transcriptOf($: Dollar): Promise<string> {
  const { platform = '', transcriptPath } = await $.session.info()
  return ['win32', 'windows'].includes(platform) && isWindowsPath(transcriptPath) ? transcriptPath.replace(/\//g, '\\') : transcriptPath
}

type Checked = { handoff: Prepared; crossing: Crossing }

async function check($: Dollar, sessionId: string, kite: string, thread?: string): Promise<Checked> {
  const direction = thread === undefined ? 'to-codex' : 'from-codex'
  const source = thread ?? await transcriptOf($)
  if (!source) throw new Error(CHANGED)
  const destination = direction === 'to-codex' ? 'Codex' : sessionId
  let provider: string | undefined
  let taken: Crossing | undefined
  let snapshot: Awaited<ReturnType<typeof handoffView>>
  if (direction === 'to-codex') {
    let timer: ReturnType<Dollar['clock']['after']> | undefined
    snapshot = await Promise.race([
      handoffView($, sessionId),
      new Promise<undefined>(resolve => { timer = $.clock.after(20_000, () => resolve(undefined)) }),
    ]).catch(() => undefined).finally(() => timer?.cancel())
    if (!snapshot) throw new Error(INCOMPLETE)
    taken = crossingOf(snapshot.view, '')
  } else {
    provider = await currentProvider($)
  }
  const labels = taken?.items.flatMap(row => [row.label, row.word, row.class])
  const args = provider === undefined ? ['--transcript', source] : [source, '--destination', destination, '--provider', provider]
  const checked = await runKite($, [kite, 'handoff', direction, ...args, '--prepare'], labels)
  if ('error' in checked) throw new Error(checked.error)
  const handoff = checked.json
  if (!validPrepared(handoff, direction, source, destination, provider, labels?.length ?? 0)) throw new Error(INCOMPLETE)
  let crossing = crossingFrom(handoff.crossing, direction)
  if (handoff.direction === 'to-codex' && taken) {
    if (!await snapshot?.current().catch(() => false)) throw new Error(INCOMPLETE)
    taken.classes = {}
    taken.items.forEach((row, i) => {
      const at = i * 3
      row.label = handoff.labels[at]!
      row.word = handoff.labels[at + 1]!
      if (row.class !== handoff.labels[at + 2]) row.class = 'custom'
      if (row.class !== 'key') taken.classes[row.class] = (taken.classes[row.class] ?? 0) + row.count
    })
    crossing = mergeCrossings(crossing, taken)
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
    const names = sensitiveNames(await toolItems($, handoff.packet.tools))
    const counts: Record<string, number> = {}
    for (const row of names) counts[row.class] = (counts[row.class] ?? 0) + row.count
    crossing.classes = { ...crossing.classes }
    for (const [name, count] of Object.entries(counts)) crossing.classes[name] = Math.max(crossing.classes[name] ?? 0, count)
    crossing.items.push(...names)
    handoff.crossing.classes = crossing.classes
    handoff.crossing.items.push(...names.map(row => ({ class: row.class, label: row.label || row.kind })))
  }
  if (await $.session.id() !== sessionId) throw new Error(CHANGED)
  return { handoff, crossing }
}

function question({ handoff, crossing }: Checked): string {
  const where = handoff.direction === 'to-codex' ? 'in Codex' : 'from Codex'
  const lines = [`This conversation goes to ${crossing.to}.`]
  if (handoff.direction === 'to-codex' && crossing.secrets > 0) lines.push('Codex reads the original key values.')
  for (const row of crossing.items.slice(0, MAX_ITEMS)) {
    const label = row.label || (row.count === 1 ? row.kind : plural(row.count, 'item'))
    lines.push(`${row.word} · ${label}`.replace(/\s+/g, ' '))
  }
  if (crossing.items.length > MAX_ITEMS) lines.push(`+${crossing.items.length - MAX_ITEMS} more`)
  const mentions = mentionsLine(mentionsOf(crossing))
  if (mentions) lines.push(mentions)
  lines.push(`Continue ${where}?`)
  return lines.join('\n')
}

async function verifySession($: Dollar, sessionId: string, p: Prepared): Promise<void> {
  const matches = p.direction === 'to-codex' ? await transcriptOf($) === p.source :
    await currentProvider($) === p.provider && p.destination === sessionId
  if (!matches || await $.session.id() !== sessionId) throw new Error(CHANGED)
}

function sameCrossing(a: Checked, b: Checked): boolean {
  if (a.handoff.direction !== 'to-codex' || b.handoff.direction !== 'to-codex') return false
  if (a.handoff.target !== b.handoff.target || a.handoff.session !== b.handoff.session || a.handoff.source !== b.handoff.source) return false
  const summary = ({ to, secrets, classes, words, items }: Crossing) =>
    JSON.stringify([to, secrets, Object.entries(classes).sort(), Object.entries(words).sort(), items])
  return summary(a.crossing) === summary(b.crossing)
}

type Result = { text: string; context?: string }

async function execute($: Dollar, sessionId: string, kite: string, p: Prepared, asMessage: boolean): Promise<Result> {
  const got = await runKite($, [kite, 'handoff', 'execute'], p)
  if ('error' in got) throw new Error(got.error)
  const out = got.json
  if (!named(out.thread)) throw new Error(INCOMPLETE)
  if (p.direction === 'to-codex') {
    if (typeof out.opened !== 'boolean') throw new Error(INCOMPLETE)
    const lines = ['Continued in Codex.']
    if (out.recorded === false) lines.push('Receipt not saved. Check KITE_HOME.')
    if (!out.opened) lines.push(isThreadId(out.thread) ? `To open it, run kite handoff open ${out.thread}` : 'Open the thread in Codex.')
    return { text: lines.join(' ') }
  }
  if (out.thread !== p.source) throw new Error(INCOMPLETE)
  await verifySession($, sessionId, p)
  const text = packetText(p.packet)
  if (asMessage) return { text: `Continue this conversation from Codex: ${p.title}`, context: text }
  const added = await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } })
  return { text: added.deny === undefined ? 'Continued from Codex.' : 'Claude Code did not take the conversation. Try again.' }
}

let busy = false

async function move($: Dollar, thread?: string, asMessage = false): Promise<Result> {
  if (busy) return { text: 'A handoff is already running.' }
  busy = true
  try {
    const sessionId = await $.session.id()
    if (!sessionId) throw new Error(CHANGED)
    const kite = await kiteCommandOf($)
    if (!kite) return { text: MISSING_KITE }
    let checked = await check($, sessionId, kite, thread)
    let previous: Checked | undefined
    for (;;) {
      if (previous ? !sameCrossing(previous, checked) : holdsSomething(checked.crossing)) {
        const answer = await $.ui.ask(question(checked), { header: 'KITE', options: ['Continue', 'Cancel'] }).catch(() => 'Cancel')
        if (answer !== 'Continue') return { text: thread ? 'Not continued from Codex.' : 'Not continued in Codex.' }
      }
      await verifySession($, sessionId, checked.handoff)
      try {
        return await execute($, sessionId, kite, checked.handoff, asMessage)
      } catch (error) {
        if (previous || thread || !holdsSomething(checked.crossing) || !(error instanceof Error) || error.message !== CHANGED) throw error
        await verifySession($, sessionId, checked.handoff)
        previous = checked
        checked = await check($, sessionId, kite)
      }
    }
  } catch (error) {
    return { text: error instanceof Error && ERRORS.includes(error.message) ? error.message : NO_ANSWER }
  } finally {
    busy = false
  }
}

export async function continueInCodex($: Dollar): Promise<string> {
  return (await move($)).text
}

export async function continueHere($: Dollar, thread: string): Promise<string> {
  return (await move($, thread)).text
}

export function isThreadId(text: string): boolean {
  return UUID.test(text)
}

/** A desktop deep link arrives as a pasted command. The approved packet belongs to that message. */
export async function continueWithMessage($: Dollar, thread: string): Promise<{ text: string; context: string } | { drop: string }> {
  const { text, context } = await move($, thread, true)
  return context === undefined ? { drop: text } : { text, context }
}

export function toolCall({ name, input }: Tool): Call | undefined {
  if (!input.trim() || input.length >= 120 || input.endsWith('…')) return undefined
  if (name === 'shell') return { tool: 'Bash', input: { command: input } }
  if (name === 'view image') return { tool: 'Read', input: { file_path: input } }
  if ((name === 'Bash' || name === 'PowerShell') && input.startsWith('command: ')) return { tool: 'Bash', input: { command: input.slice(9) } }
  if (name === 'Read' && input.startsWith('file: ')) return { tool: 'Read', input: { file_path: input.slice(6) } }
  return undefined
}

function sensitiveNames(items: readonly MemoryItem[]): CrossingRow[] {
  const rows: CrossingRow[] = []
  const seen = new Set<string>()
  for (const item of items) {
    const key = memoryKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    const isKey = item.kind === 'key' || item.source === 'keys'
    if (!isKey && item.level === 'ordinary') continue
    const word = isKey ? 'Name only' : (reasonWord(item) ?? (item.level === 'high' ? 'High risk' : 'Private'))
    rows.push({
      class: isKey ? 'key' : (item.reason ?? item.level), label: maskSecrets(item.title), kind: item.kind,
      level: isKey ? 'private' : item.level, count: 1, word,
    })
  }
  return rows.sort((a, b) => weightOf(b) - weightOf(a))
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
