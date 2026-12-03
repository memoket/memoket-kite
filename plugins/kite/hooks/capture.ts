// The live capture layer. Observe only: the tool.call hook (in
// register.tsx) awaits next(e) and returns exactly what next returned. Its
// own work is `askCwd` before and `noteCall` after, both of which catch
// everything: they put the finished call on a queue (as the classifier's
// Call: the engine's result object is not kept), and a timer judges the
// queue off the call path, in the order the calls ended. Every failure is
// caught, counted and kept away from the call. The queue is capped, and a
// timer that never fired or a drain stuck on a `$` call that never settles
// is given up after WATCHDOG_MS, so one bad dispatch cannot stop judging.
//
// `$` is handed only to functions declared at a file's top, as validate
// requires; the queue is module state.
//
// The task's memory items (items.ts) are worked out in the same drain, off
// the call path, and held here in module memory only: their titles, people
// and times never reach $.state or a file. $.state gets their counts
// (TaskMeta), which is what a pane subscribes to. A load of the mod
// (session.start: a mid-session enable, a reload, a worker respawn) reads the
// session's own transcript back, so the whole task is held again.
//
// The live line (live.ts) is told here too: what a starting call reaches,
// judged from its input aside (the call never waits), and what each take
// brought, named as the list lines it adds or changes. While the line shows
// a landing, the pane's view leaves that call's items out (held back) until
// the mark hands off; the counts in $.state never leave anything out.

import type { EngineInterface, ToolCallResult } from 'claude-code'

import type { Access, Call, Ctx, Destination, ItemSource, Judgement, MemoryItem } from './model'
import type { TaskMeta, Tracker } from '../types'
import { parseCommand } from './bash'
import { carries, contentShingles, destinationPayloads } from './carry'
import type { CarryPayload, ResolveGitRemote } from './carry'
import { judge, targetsOf } from './classify'
import { extractItems, isAgentMemory, isInstructionFile, itemDetail, listingPlan, needsToolCatalog, sourceOfCall, sourceOfTool, splitMcp, taskTitleOf } from './items'
import type { ItemCtx, ItemDetail } from './items'
import { RULES, isUnder, resolvePath, secretFileRule } from './rules'
import { maskSecrets } from './secrets'
import type { Rules } from './rules'
import { track } from './session'
import { commitLive, contextFillOf, countError, hashText, homeOf, isLiveStarted, loadTracker, markLiveStarted, readTaskMeta, saltOf, seedChip, setContext, setTaskMeta, userRulesOf } from './store'
import { aiTitleOf, transcriptLines, listSubagentTranscripts, parseLineWithText, readFileHead, readResultText, readSessionNames, sessionNameOf, unwrapPersisted, utf8Bytes } from './transcript'
import type { ToolResultEvent, ToolUseEvent } from './transcript'
import { byId, chipMarksOf, memoryKey, newestDestinations, taskMetaOf, taskView } from './view'
import type { ConnectedSource, TaskItem, TaskView } from './view'
import { createLine, reachOfCall, touchedLines } from './live'
import { noteAlerts, redrawBand } from './alert'
import type { Raised } from './alert'
import type { Line, LiveEnv } from './live'
import { paneModel } from './ui/draw'
import type { PaneModel } from './ui/draw'
import type { LiveView } from './ui/live-draw'

type Dollar = EngineInterface

/** The classifier the pipeline runs; a test hands its own to judgeBatch. */
export type Classifier = {
  judge: (call: Call, ctx: Ctx, rules?: Rules) => Promise<Judgement>
  targetsOf: (call: Call, ctx: Pick<Ctx, 'cwd' | 'home'>, rules?: Rules) => string[]
}

export const CLASSIFIER: Classifier = { judge, targetsOf }

// ------------------------------------------------------------ the call

/** Keys tool.call carries beside a tool's own arguments. */
const RESERVED = new Set(['tool', 'tool_use_id', 'agentId', 'requestMeta', 'consent'])

export type CallEvent = { readonly tool: string; readonly tool_use_id: string; readonly agentId?: string } & { readonly [key: string]: unknown }

/** The most of a result held for judging: what the classifier scans (its MAX_SCAN). */
export const HELD_TEXT = 4 * 1024 * 1024

/** The classifier's view of a finished live call. Memory only. */
export function callOf(e: CallEvent, ran: ToolCallResult): Call {
  const input: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(e)) {
    if (!RESERVED.has(key)) input[key] = value
  }
  const call: Call = { tool: String(e.tool), input, isReadOnly: ran.isReadOnly === true }
  // A large result kept as a preview in a wrapper: the preview is what the model read.
  if (typeof ran.text === 'string') call.resultText = unwrapPersisted(ran.text.length > HELD_TEXT ? ran.text.slice(0, HELD_TEXT) : ran.text)
  if (ran.isError === true) call.isError = true
  return call
}

/**
 * A finished call as the queue holds it: the Call, its id, agent and size,
 * measured now; the engine's `ran` (its structured result, its full text)
 * is dropped here.
 */
export function itemOf(e: CallEvent, ran: ToolCallResult, at: number, cwd?: Promise<string | undefined>): CallItem {
  const call = callOf(e, ran)
  const item: CallItem = { kind: 'call', call, id: String(e.tool_use_id), at }
  if (typeof e.agentId === 'string' && e.agentId !== '') item.agentId = e.agentId
  if (typeof ran.text === 'string') item.bytes = utf8Bytes(ran.text)
  if (cwd) item.cwd = cwd
  return item
}

// ------------------------------------------------------------ repo roots

function normalize(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  return trimmed === '' ? '/' : trimmed
}

function parentOf(dir: string): string {
  const cut = dir.lastIndexOf('/')
  return cut <= 0 ? '/' : dir.slice(0, cut)
}

/**
 * Git roots by walking up with an existence check of `<dir>/.git` (a
 * folder, or a file for a worktree or submodule), each directory's answer
 * cached. `lookup` answers synchronously from the cache, for Ctx.repoOf.
 */
export class RepoResolver {
  private readonly dirs = new Map<string, string | null>()
  private readonly exists: (path: string) => Promise<boolean>

  constructor(exists: (path: string) => Promise<boolean>) {
    this.exists = exists
  }

  async resolve(absPath: string): Promise<string | undefined> {
    if (!absPath.startsWith('/')) return undefined
    const chain: string[] = []
    let dir = normalize(absPath)
    let found: string | null = null
    for (;;) {
      const held = this.dirs.get(dir)
      if (held !== undefined) {
        found = held
        break
      }
      chain.push(dir)
      const marker = dir === '/' ? '/.git' : `${dir}/.git`
      if (await this.exists(marker).catch(() => false)) {
        found = dir
        break
      }
      const parent = parentOf(dir)
      if (parent === dir) break
      dir = parent
    }
    for (const seen of chain) this.dirs.set(seen, found)
    return found ?? undefined
  }

  lookup(absPath: string): string | undefined {
    if (!absPath.startsWith('/')) return undefined
    let dir = normalize(absPath)
    for (;;) {
      const held = this.dirs.get(dir)
      if (held !== undefined) return held ?? undefined
      const parent = parentOf(dir)
      if (parent === dir) return undefined
      dir = parent
    }
  }
}

let resolver: RepoResolver | undefined

/** The load's one resolver; its cache serves live calls and the backfill. */
export function repoResolver($: Dollar): RepoResolver {
  resolver ??= new RepoResolver(path => $.fs.exists(path))
  return resolver
}

// ------------------------------------------------------------ real paths

const REALS_HELD = 20_000

/**
 * Where a path lands with every symbolic link followed (`$.fs.stat(p,
 * { resolve: true })`), cached for the load; a path that is not there is
 * asked again next time. `lookup` answers synchronously, for Ctx.realOf.
 */
export class RealPaths {
  private readonly held = new Map<string, string>()
  private readonly mtimes = new Map<string, number>()
  private readonly stat: (path: string) => Promise<string | { realPath?: string; mtimeMs?: number } | undefined>

  /** `stat`: where a path lands, or that and when it last changed (the same stat answers both). */
  constructor(stat: (path: string) => Promise<string | { realPath?: string; mtimeMs?: number } | undefined>) {
    this.stat = stat
  }

  async resolve(absPath: string): Promise<string | undefined> {
    if (!absPath.startsWith('/')) return undefined
    const held = this.held.get(absPath)
    if (held !== undefined) return held
    const answer = await this.stat(absPath).catch(() => undefined)
    const real = typeof answer === 'string' ? answer : answer?.realPath
    if (typeof real !== 'string' || !real.startsWith('/')) return undefined
    const landed = real.length > 1 ? real.replace(/\/+$/, '') : real
    if (this.held.size >= REALS_HELD) {
      this.held.clear()
      this.mtimes.clear()
    }
    this.held.set(absPath, landed)
    if (typeof answer === 'object' && typeof answer.mtimeMs === 'number' && Number.isFinite(answer.mtimeMs)) this.mtimes.set(absPath, answer.mtimeMs)
    return landed
  }

  lookup(absPath: string): string | undefined {
    return this.held.get(absPath)
  }

  /** When the path last changed, as the stat that resolved it said; undefined when it was never resolved. */
  mtimeOf(absPath: string): number | undefined {
    return this.mtimes.get(absPath)
  }
}

let reals: RealPaths | undefined

/** The load's one real-path cache, for live calls and the backfill. */
export function realPaths($: Dollar): RealPaths {
  reals ??= new RealPaths(path => $.fs.stat(path, { resolve: true }).then(stat => ({ realPath: stat.realPath, mtimeMs: stat.mtimeMs })))
  return reals
}

// ------------------------------------------------------------ what the agent made

const FILE_WRITERS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'Monitor'])

/**
 * What the agent made in this session, by path, in memory only: the files it
 * wrote (Write, Edit, a redirect, a copy's or an encoder's output), the
 * folders it made (`mkdir`), and the folders it wrote into. Its own output
 * (a render, an export, a frame) is not the person's memory when it reads or
 * lists it back. Built in the order the calls ran, the same way live and on
 * a load, so a reload has it again. Home, the person's own folders and
 * anything above them are never taken for the agent's.
 */
export class MadeHere {
  private readonly exact = new Set<string>()
  private readonly made = new Set<string>()
  private readonly into = new Set<string>()
  /** When the session began: a file in a folder the agent wrote into, changed since, is the agent's. */
  startedAt: number | undefined
  /** The earliest call it noted: the session's start when the session cannot say. */
  private firstAt: number | undefined

  /** Notes one call's writes, before its own items are taken (a write then a read in one command). */
  note(call: Call, ctx: Pick<Ctx, 'cwd' | 'home'>, rules: Rules = RULES, at?: number): void {
    if (typeof at === 'number' && Number.isFinite(at) && at > 0 && (this.firstAt === undefined || at < this.firstAt)) this.firstAt = at
    try {
      const writes: string[] = []
      const dirs: string[] = []
      if (FILE_WRITERS.has(call.tool)) {
        const p = call.input.file_path ?? call.input.notebook_path
        if (typeof p === 'string' && p !== '') writes.push(resolvePath(p, ctx.cwd, ctx.home))
      } else if (SHELL_TOOLS.has(call.tool) && typeof call.input.command === 'string') {
        const parsed = parseCommand(call.input.command, ctx.cwd, ctx.home, rules)
        writes.push(...parsed.writes)
        dirs.push(...parsed.madeDirs)
      }
      const home = ctx.home.replace(/\/+$/, '')
      const roots = (rules.personalFileDirs ?? RULES.personalFileDirs).map(dir => `${home}/${dir.replace(/^\/+|\/+$/g, '')}`)
      // Home, a personal root, or a folder above one: never the agent's own.
      const isGuarded = (dir: string): boolean => dir === '/' || dir === home || isUnder(home, dir) || roots.some(root => root === dir || isUnder(root, dir))
      for (const w of writes) {
        const abs = w.replace(/\/+$/, '')
        // A copy into a root (`cp x ~/Documents/`) names the root: never the agent's.
        if (!abs.startsWith('/') || isGuarded(abs)) continue
        this.exact.add(abs)
        const parent = abs.slice(0, abs.lastIndexOf('/')) || '/'
        if (!isGuarded(parent)) this.into.add(parent)
      }
      for (const d of dirs) {
        const abs = d.replace(/\/+$/, '')
        if (abs.startsWith('/') && !isGuarded(abs)) this.made.add(abs)
      }
    } catch {
      // Nothing noted: the call's items stand as they are.
    }
  }

  /**
   * Whether a path is the agent's own: a file it wrote, anything under a
   * folder it made, or a file in a folder it wrote into that changed since
   * the session began (or whose time is not known).
   */
  has(abs: string, mtimeMs?: number): boolean {
    const p = abs.replace(/\/+$/, '')
    if (this.exact.has(p)) return true
    for (const dir of this.made) if (p === dir || isUnder(p, dir)) return true
    const since = this.startedAt ?? this.firstAt
    for (const dir of this.into) {
      if (p === dir || !isUnder(p, dir)) continue
      if (mtimeMs === undefined || since === undefined || mtimeMs >= since) return true
    }
    return false
  }
}

/**
 * Where a listing's names really are, checked on disk before the call is
 * taken: the folders it listed, then every place each name may be in (at
 * most LISTED_CHECKS names, so a listing of thousands costs no more than
 * that; past it a name reads as an unchecked one). Each stat goes through
 * the real-path cache, which also learns when the file last changed (what
 * MadeHere asks). Undefined when the call is not such a listing, or when
 * none of the folders it listed is there now (an old transcript whose files
 * moved, or stat refused): its names then read as unchecked ones.
 */
export async function checkListing(call: Call, ctx: Ctx, rules: Rules | undefined, realCache: RealPaths | undefined): Promise<((abs: string) => boolean | undefined) | undefined> {
  if (realCache === undefined) return undefined
  try {
    const plan = listingPlan(call, ctx, rules)
    if (plan === undefined) return undefined
    const known = new Map<string, boolean>()
    const check = async (paths: readonly string[]): Promise<void> => {
      const fresh = [...new Set(paths)].filter(path => !known.has(path))
      for (let i = 0; i < fresh.length; i += LISTED_BATCH) {
        const part = fresh.slice(i, i + LISTED_BATCH)
        const found = await Promise.all(part.map(path => realCache.resolve(path).then(real => real !== undefined)))
        part.forEach((path, k) => known.set(path, found[k] === true))
      }
    }
    await check(plan.roots)
    // No folder listed is there now (it moved since): nothing can be placed. A plan with no roots (`ls -d`) checks its names alone.
    if (plan.roots.length > 0 && !plan.roots.some(root => known.get(root) === true)) return undefined
    await check(plan.places.flat())
    return abs => known.get(abs)
  } catch {
    return undefined
  }
}

/** Stats a listing check asks at once. */
const LISTED_BATCH = 64

/**
 * Fills both caches for a call before it is judged: each target's git root,
 * where it lands, and that place's git root; the same for the working folder
 * and its repo. Returns the working folder's repo as spelled.
 */
export async function resolveAround(targets: readonly string[], cwd: string, repos: RepoResolver, realCache: RealPaths | undefined): Promise<string | undefined> {
  for (const target of targets) {
    await repos.resolve(target)
    const real = realCache ? await realCache.resolve(target) : undefined
    if (real !== undefined && real !== target) await repos.resolve(real)
  }
  const cwdRepo = await repos.resolve(cwd)
  if (realCache) {
    for (const dir of cwdRepo === undefined ? [cwd] : [cwd, cwdRepo]) {
      const real = await realCache.resolve(dir)
      if (real !== undefined && real !== dir) await repos.resolve(real)
    }
  }
  return cwdRepo
}

// ------------------------------------------------------------ the queue

export type CallItem = {
  kind: 'call'
  /** The finished call as the classifier sees it (its text cut to HELD_TEXT). */
  call: Call
  /** tool_use_id */
  id: string
  /** Set for a subagent's call. */
  agentId?: string
  /** UTF-8 bytes of the whole result text, measured when the call ended. */
  bytes?: number
  /** When the call started, epoch ms. */
  at: number
  startOrder?: number
  endOrder?: number
  endedAt?: number
  /** The calling loop's own directory, asked while the call ran. */
  cwd?: Promise<string | undefined>
}

export type MessageItem = {
  kind: 'message'
  id: string
  at: number
  /** UTF-8 bytes of the prompt as typed. */
  bytes: number
  /** The prompt as the task's title (taskTitleOf: its first sentence, keys masked, 80 characters): memory only. */
  title?: string
}

export type QueueItem = CallItem | MessageItem

/** What the judging needs of the session, asked once per batch. */
export type Surroundings = {
  sessionId: string
  home: string
  salt: string
  /** The main conversation's transcript file; empty when none is kept. */
  transcriptPath: string
  /** The session's own directory, for a call whose loop said none. */
  cwd: string
  /** The rules in force; the classifier's own when absent. */
  rules?: Rules
  /** The tools each MCP server offers, for naming an id-named server's store. */
  serverTools?: (server: string) => readonly string[]
  /** When the session began (`$.session.usage().startedAt`), when known. */
  startedAt?: number
  /** What the agent made in this session so far: its own output is not the person's. */
  made?: MadeHere
  gitRemote?: ResolveGitRemote
}

/** Items held at most; past it the oldest are dropped and counted. */
export const QUEUE_MAX = 2000
/** Result characters held at most across the queue. */
export const QUEUE_CHARS_MAX = 64 * 1024 * 1024
/** A timer that has not fired, or a drain that has not ended, after this long is given up. */
export const WATCHDOG_MS = 30_000

const queue: QueueItem[] = []
let queuedChars = 0
let isScheduled = false
let scheduledAt = 0
let running: Promise<void> | undefined
let runningSince = 0
/** Bumped when a stuck drain is given up: that run commits nothing if it ever resumes. */
let generation = 0
let now: () => number = () => Date.now()

/** Items waiting to be judged. */
export function pendingCount(): number {
  return queue.length
}

function charsOf(item: QueueItem): number {
  return item.kind === 'call' ? (item.call.resultText?.length ?? 0) : 0
}

function enqueue($: Dollar, item: QueueItem): void {
  queue.push(item)
  queuedChars += charsOf(item)
  let dropped = 0
  while (queue.length > 1 && (queue.length > QUEUE_MAX || queuedChars > QUEUE_CHARS_MAX)) {
    const old = queue.shift() as QueueItem
    queuedChars -= charsOf(old)
    dropped++
  }
  if (dropped > 0) void countError($, 'capture.dropped', dropped)
}

function takeAll(): QueueItem[] {
  const batch = queue.splice(0, queue.length)
  queuedChars = 0
  return batch
}

/**
 * Before the call: the calling loop's directory (a subagent's own), asked
 * without waiting. Never throws.
 */
export function askCwd($: Dollar): Promise<string | undefined> | undefined {
  try {
    return $.session.cwd().then(
      dir => dir,
      () => undefined,
    )
  } catch {
    return undefined
  }
}

let liveOrder = 0
export function nextCallOrder(): number {
  return ++liveOrder
}

/** After the call: queue it unless it was refused. Never throws. */
export function noteCall($: Dollar, e: CallEvent, ran: ToolCallResult, at: number, cwd: Promise<string | undefined> | undefined, startOrder?: number): void {
  try {
    if (ran.deny !== undefined) return
    noteLiveId(String(e.tool_use_id))
    enqueue($, { ...itemOf(e, ran, at, cwd), startOrder, endOrder: nextCallOrder(), endedAt: Date.now() })
    scheduleDrain($)
  } catch {
    void countError($, 'capture')
  }
}

/** The person's own message, once it entered: measured, and kept as the task's title in memory only. Never throws. */
export function noteMessage($: Dollar, text: string): void {
  try {
    const item: MessageItem = { kind: 'message', id: crypto.randomUUID(), at: Date.now(), bytes: utf8Bytes(text) }
    const title = taskTitleOf(text)
    if (title !== undefined) item.title = title
    enqueue($, item)
    scheduleDrain($)
  } catch {
    void countError($, 'capture')
  }
}

/**
 * Asks a timer to drain the queue, unless one is asked or a drain runs. A
 * timer refused at once is asked again on the next call; one that never
 * fired, or a drain stuck on a `$` call, is given up after WATCHDOG_MS.
 */
function scheduleDrain($: Dollar): void {
  const at = now()
  if (running !== undefined) {
    if (at - runningSince < WATCHDOG_MS) return
    // Stuck: the batch it holds is given up, and a newer run takes over.
    generation++
    running = undefined
    void countError($, 'drain.watchdog')
  }
  if (isScheduled) {
    if (at - scheduledAt < WATCHDOG_MS) return
    // A refused clock.after dispatch never runs its fn.
    isScheduled = false
    void countError($, 'drain.watchdog')
  }
  isScheduled = true
  scheduledAt = at
  try {
    $.clock.after(0, () => {
      isScheduled = false
      void drainQueue($)
    })
  } catch {
    isScheduled = false
    void countError($, 'drain.timer')
  }
}

export async function surroundings($: Dollar): Promise<Surroundings> {
  const [sessionId, info, cwd, home, salt, rules] = await Promise.all([
    $.session.id(),
    $.session.info(),
    $.session.cwd(),
    homeOf($),
    saltOf($),
    userRulesOf($),
  ])
  const env: Surroundings = { sessionId, transcriptPath: info.transcriptPath, cwd, home, salt, rules: rules.rules }
  env.gitRemote = (cwd, alias) => gitRemoteOf($, cwd, alias)
  const startedAt = await sessionStartOf($, sessionId)
  if (startedAt !== undefined) env.startedAt = startedAt
  return env
}

const startedAts = new Map<string, Promise<number | undefined>>()

/** When the session began, asked once per session (`$.session.usage().startedAt`); undefined when it cannot say. */
function sessionStartOf($: Dollar, sessionId: string): Promise<number | undefined> {
  let held = startedAts.get(sessionId)
  if (held === undefined) {
    held = (async () => {
      try {
        const startedAt = (await $.session.usage()).startedAt
        return typeof startedAt === 'number' && Number.isFinite(startedAt) ? startedAt : undefined
      } catch {
        return undefined
      }
    })()
    if (startedAts.size > 8) startedAts.clear()
    startedAts.set(sessionId, held)
  }
  return held
}

/** Resolve Git's configured push URL without contacting the remote. */
async function gitRemoteOf($: Dollar, cwd: string, alias?: string): Promise<string | undefined> {
  try {
    const git = async (...args: string[]): Promise<string | undefined> => {
      const result = await $.process.run(['git', ...args], { cwd, timeoutMs: 1500 })
      return result.exitCode === 0 ? result.stdout.trim() || undefined : undefined
    }
    let name = alias
    if (!name) {
      const branch = await git('symbolic-ref', '--quiet', '--short', 'HEAD')
      if (branch) name = await git('config', '--get', `branch.${branch}.pushRemote`)
      name ??= await git('config', '--get', 'remote.pushDefault')
      if (!name && branch) name = await git('config', '--get', `branch.${branch}.remote`)
      if (!name) {
        const remotes = await git('remote')
        name = remotes && !remotes.includes('\n') ? remotes : 'origin'
      }
    }
    if (name === '.') return '.'
    const url = await git('remote', 'get-url', '--push', '--', name)
    if (url || !alias) return url
    // Git accepts an existing local directory even without a leading ./.
    return await $.fs.exists(`${cwd}/${alias}`) ? '.' : undefined
  } catch {
    return undefined
  }
}

const agentFiles = new Map<string, string>()

/** A subagent's own transcript file when it is there, else the main one. */
export async function agentTranscriptPath($: Dollar, main: string, agentId: string): Promise<string> {
  const key = `${main}\n${agentId}`
  const held = agentFiles.get(key)
  if (held !== undefined) return held
  if (!main.endsWith('.jsonl')) return main
  const own = `${main.slice(0, -'.jsonl'.length)}/subagents/agent-${agentId}.jsonl`
  if (await $.fs.exists(own).catch(() => false)) {
    agentFiles.set(key, own)
    return own
  }
  // Not cached: the agent's file appears once it writes.
  return main
}

async function drainQueue($: Dollar): Promise<void> {
  if (running !== undefined || taskLoad !== undefined) return
  const mine = generation
  const run = (async () => {
    while (queue.length > 0 && mine === generation) {
      const batch = takeAll()
      try {
        const env = await surroundings($)
        const tracker = await loadTracker($, env.sessionId).catch(() => undefined)
        const agentPaths = new Map<string, string>()
        for (const item of batch) {
          const agentId = item.kind === 'call' ? item.agentId : undefined
          if (agentId && env.transcriptPath && !agentPaths.has(agentId)) {
            agentPaths.set(agentId, await agentTranscriptPath($, env.transcriptPath, agentId))
          }
        }
        // Asked aside: a host slow to list its tools never holds judging up.
        void refreshConnected($, env.rules, false)
        env.serverTools = toolsOfServer
        heldRules = env.rules
        heldHome = env.home
        const h = holdOf(env.sessionId)
        env.made = madeOf(h, env)
        let taskChanged = false
        /** The sends this batch carried, for the band. */
        const sends: Raised[] = []
        // The live line names landings in this batch: its clock read as it is told.
        if (live?.sessionId === env.sessionId) await readLiveClock($)
        const out = await judgeBatch(batch, env, repoResolver($), tracker, CLASSIFIER, agentPaths, realPaths($), take => {
          if (mine !== generation || hold !== h) return
          // The live line names a landing as the list lines it becomes: the list before and after this take.
          const sessionLine = live?.sessionId === env.sessionId ? live.line : undefined
          const line = sessionLine?.wants(take.id) ? sessionLine : undefined
          // Back before the line saw it reach (its reach is worked out aside): a late reach of it is not drawn.
          if (sessionLine !== undefined && line === undefined) sessionLine.done(take.id)
          const before = line ? modelOfHold(h, env.rules) : undefined
          taskChanged = holdBatch(env.sessionId, { takes: [take], prompts: [] }, sends) || taskChanged
          if (line && before) noteLand($, line, take, before, modelOfHold(h, env.rules))
        })
        // Given up while it waited: a newer run owns the state now.
        if (mine !== generation) return
        if (out.failures > 0) await countError($, 'classify', out.failures)
        if (out.itemFailures > 0) await countError($, 'items', out.itemFailures)
        // Each call's chip carries the marks of what it took (kind, level, depth: no title).
        const marks = new Map(out.takes.map(take => [take.id, chipMarksOf(take.items)] as const))
        if (out.rows.length > 0) await commitLive($, env.sessionId, out.rows, out.tracker, env.home, env.salt, marks)
        const isNamed = await refreshName($, env.sessionId, env.transcriptPath)
        if (holdBatch(env.sessionId, { takes: [], prompts: out.prompts }) || taskChanged || isNamed) await commitTask($, env.rules)
        // The band above the prompt, from the task as the list shows it (a take a read-back held first included).
        if (out.takes.length > 0) await raiseAlerts($, h, env.rules, sends)
        // A new session, or a transcript the engine had not written at startup.
        if (h.loadState === 'starting' || (h.loadState === 'waitingForTranscript' && env.transcriptPath !== '')) requestTaskLoad($)
      } catch {
        await countError($, 'drain')
      }
    }
    // The context fill as it stands after these calls (the response that asked for them), for the pane's
    // last line: session.measure says it only at a turn's end. Free without a breakdown; an equal fill writes nothing.
    if (mine === generation) await refreshContext($)
  })()
  running = run
  runningSince = now()
  try {
    await run
  } finally {
    if (running === run) {
      running = undefined
      if (queue.length > 0) scheduleDrain($)
    }
  }
}

/** The context fill from the session's usage, written when it changed; a refusal is counted. */
async function refreshContext($: Dollar): Promise<void> {
  try {
    await setContext($, contextFillOf((await $.session.usage()).context))
  } catch {
    await countError($, 'context')
  }
}

/** For tests: the drain in progress, the clock the watchdog reads, a clean slate. */
export const __test = {
  draining: (): Promise<void> => running ?? Promise.resolve(),
  queued: (): readonly QueueItem[] => queue,
  setNow: (fn: () => number): void => {
    now = fn
  },
  reset: (): void => {
    queue.splice(0, queue.length)
    queuedChars = 0
    isScheduled = false
    running = undefined
    generation++
    now = () => Date.now()
  },
}

// ------------------------------------------------------------ judging

type Moment = { at: number; lane: string; order?: number }

type Evidence = {
  member: MemoryItem
  hashes?: Set<number>
  prints?: readonly string[]
}

/** The session's indexed content is bounded. Taken titles and key fingerprints still match after hash eviction. */
const MAX_SHINGLES = 256_000

function dropHashes(h: Hold, entry: Evidence): void {
  if (h.shingled.delete(entry)) h.shingleCount -= entry.hashes?.size ?? 0
  delete entry.hashes
}

function indexHashes(h: Hold, parts: readonly Evidence[]): void {
  for (const entry of parts) {
    if (!entry.hashes?.size) continue
    h.shingled.add(entry)
    h.shingleCount += entry.hashes.size
  }
  while (h.shingleCount > MAX_SHINGLES) dropHashes(h, h.shingled.values().next().value!)
}

/** What one call took, as the task holds it. */
export type CallTake = {
  id: string
  items: MemoryItem[]
  /** The store a connector call reached, items or none. */
  source?: ItemSource
  connector?: string
  evidence?: Map<string, Evidence[]>
  started?: Moment
  finished?: Moment
  payloads?: CarryPayload[]
  /** Titles observed in MEMORY.md indexes. No index text is retained. */
  noteTitles?: Map<string, string>
}

export type BatchResult = {
  rows: Access[]
  tracker: Tracker
  failures: number
  /** Per call, the memory items it took (memory only). */
  takes: CallTake[]
  /** The person's prompts, as title candidates (memory only). */
  prompts: { at: number; text: string }[]
  /** Calls whose items could not be worked out (their rows stand). */
  itemFailures: number
}

function messageRow(item: MessageItem, env: Surroundings): Access {
  const row: Access = {
    id: item.id,
    sessionId: env.sessionId,
    at: item.at,
    tool: 'UserPrompt',
    action: 'other',
    target: 'you',
    category: 'user',
    color: 'green',
    finalColor: 'green',
    ruleId: 'user.message',
    secretFingerprints: [],
    flags: { isPrivate: false, isExternal: false, isOutbound: false },
    bytes: item.bytes,
    source: 'live',
  }
  if (env.transcriptPath) row.transcriptPath = env.transcriptPath
  return row
}

type Judged = { row: Access; judgement: Judgement; ctx: Ctx }

async function judgeCall(
  item: CallItem,
  env: Surroundings,
  repos: RepoResolver,
  classifier: Classifier,
  agentPaths: ReadonlyMap<string, string>,
  realCache: RealPaths | undefined,
): Promise<Judged> {
  const call = item.call
  const cwd = (item.cwd ? await item.cwd : undefined) ?? env.cwd
  const base = { cwd, home: env.home }
  const cwdRepo = await resolveAround(classifier.targetsOf(call, base, env.rules), cwd, repos, realCache)
  const ctx: Ctx = { ...base, repoOf: path => repos.lookup(path), salt: env.salt }
  if (cwdRepo !== undefined) ctx.cwdRepo = cwdRepo
  if (realCache !== undefined) ctx.realOf = path => realCache.lookup(path)
  const judgement = await classifier.judge(call, ctx, env.rules)
  const agentId = item.agentId
  const transcriptPath = (agentId !== undefined ? agentPaths.get(agentId) : undefined) ?? (env.transcriptPath || undefined)
  // Measured when the call ended, over the whole text (the held text may be cut).
  const bytes = item.bytes ?? judgement.bytes
  const row: Access = {
    id: item.id,
    sessionId: env.sessionId,
    at: item.at,
    tool: call.tool,
    action: judgement.action,
    target: judgement.target,
    category: judgement.category,
    color: judgement.color,
    ruleId: judgement.ruleId,
    secretFingerprints: judgement.secretFingerprints,
    flags: judgement.flags,
    finalColor: judgement.color,
    source: 'live',
  }
  if (judgement.inputSecretFingerprints !== undefined && judgement.inputSecretFingerprints.length > 0) {
    row.inputSecretFingerprints = judgement.inputSecretFingerprints
  }
  if (bytes !== undefined) row.bytes = bytes
  if (agentId !== undefined) row.agentId = agentId
  if (transcriptPath !== undefined) row.transcriptPath = transcriptPath
  return { row, judgement, ctx }
}

/**
 * The outermost repository around `repo` (a worktree inside its main
 * checkout, a package inside a monorepo), its parents resolved through the
 * load's cache.
 */
export async function outerRepoOf(repo: string | undefined, repos: RepoResolver): Promise<string | undefined> {
  let outer = repo
  for (let i = 0; outer !== undefined && i < 8; i++) {
    const parent = parentOf(outer)
    if (parent === outer || parent === '/') break
    const above = await repos.resolve(parent)
    if (above === undefined || above === outer) break
    outer = above
  }
  return outer
}

/**
 * The memory items one judged call took, stamped with when it ran, its agent
 * and where its result can be read back; the store it reached; what it sent.
 * No `$`. Its parts never throw; a caller still counts one that does.
 */
export async function takeOf(
  call: Call,
  judgement: Judgement,
  ctx: Ctx,
  meta: {
    id: string
    at: number
    agentId?: string
    transcriptPath?: string
    serverTools?: (server: string) => readonly string[]
    outerRepo?: string
    madeHere?: (abs: string) => boolean
    /** Where a listing's names are on disk (checkListing). */
    listed?: (abs: string) => boolean | undefined
    gitRemote?: ResolveGitRemote
    lane?: string
    startOrder?: number
    endOrder?: number
    endedAt?: number
  },
  rules?: Rules,
): Promise<CallTake> {
  const itemCtx: ItemCtx = { ...ctx }
  if (meta.serverTools !== undefined) itemCtx.serverTools = meta.serverTools
  if (meta.outerRepo !== undefined) itemCtx.outerRepo = meta.outerRepo
  if (meta.madeHere !== undefined) itemCtx.madeHere = meta.madeHere
  if (meta.listed !== undefined) itemCtx.listed = meta.listed
  const evidence = new Map<string, Evidence[]>()
  const noteTitles = new Map<string, string>()
  const items = extractItems({ ...call, id: meta.id }, judgement, itemCtx, rules, (ownerId, member, text) => {
    const entry: Evidence = { member }
    if (text && member.source === 'memory' && member.ref?.endsWith('/MEMORY.md')) {
      indexNoteTitles(member.ref, text, noteTitles, rules)
    }
    if (member.source === 'keys') {
      const suffix = member.ref?.slice((member.ref.lastIndexOf('#') + 1))
      // A named key has only its own value. A whole key file represents all of its values.
      if (member.ref?.includes('#')) {
        entry.prints = judgement.outputKeyFingerprints?.get(`name:${member.title}`) ?? judgement.outputKeyFingerprints?.get(`kind:${suffix}`)
        if (!entry.prints && typeof call.input.command === 'string' && call.input.command.trim() === `printenv ${member.title}`) entry.prints = judgement.secretFingerprints
      } else entry.prints = judgement.secretFingerprints
    } else if (text) entry.hashes = contentShingles(text)
    const parts = evidence.get(ownerId) ?? []
    parts.push(entry)
    evidence.set(ownerId, parts)
  })
  for (const item of items) {
    for (const member of [item, ...(item.members ?? [])]) {
      member.at = meta.at
      if (meta.agentId !== undefined) member.agentId = meta.agentId
      if (meta.transcriptPath !== undefined) member.transcriptPath = meta.transcriptPath
    }
  }
  const lane = meta.lane ?? 'live'
  const take: CallTake = { id: meta.id, items, evidence, finished: { at: meta.endedAt ?? meta.at, order: meta.endOrder, lane } }
  if (noteTitles.size) take.noteTitles = noteTitles
  const payloads = await destinationPayloads(call, judgement, ctx, rules, meta.gitRemote)
  if (payloads.length) {
    take.started = { at: meta.at, order: meta.startOrder, lane }
    take.payloads = payloads
  }
  const source = sourceOfCall(call, judgement, itemCtx, rules)
  if (source !== undefined) {
    take.source = source
    const split = splitMcp(call.tool)
    if (split !== undefined) take.connector = split.server
  }
  return take
}

/**
 * Judges a batch in order and feeds the tracker; no `$`. A call the
 * classifier throws on is counted in `failures` and left out; the rest
 * go on.
 */
export async function judgeBatch(
  batch: readonly QueueItem[],
  env: Surroundings,
  repos: RepoResolver,
  held: Tracker | undefined,
  classifier: Classifier = CLASSIFIER,
  agentPaths: ReadonlyMap<string, string> = new Map(),
  realCache?: RealPaths,
  onTake?: (take: CallTake) => void,
): Promise<BatchResult> {
  let tracker: Tracker = held !== undefined && held.sessionId === env.sessionId ? held : { sessionId: env.sessionId, contexts: {} }
  const rows: Access[] = []
  const takes: CallTake[] = []
  const prompts: { at: number; text: string }[] = []
  let failures = 0
  let itemFailures = 0
  for (const item of batch) {
    try {
      if (item.kind === 'message') {
        rows.push(messageRow(item, env))
        if (item.title !== undefined) prompts.push({ at: item.at, text: item.title })
        continue
      }
      const { row, judgement, ctx } = await judgeCall(item, env, repos, classifier, agentPaths, realCache)
      const outcome = track(tracker, { id: row.id, at: row.at, agentId: row.agentId, flags: row.flags, color: row.color, ruleId: row.ruleId })
      tracker = outcome.tracker
      row.finalColor = outcome.finalColor
      row.ruleId = outcome.ruleId
      if (outcome.completesCombo) row.completesCombo = true
      rows.push(row)
      try {
        const outerRepo = await outerRepoOf(ctx.cwdRepo, repos)
        // This call's own writes first: a file it made and read back in one command is its own.
        const made = env.made
        made?.note(item.call, ctx, env.rules, item.at)
        const listed = await checkListing(item.call, ctx, env.rules, realCache)
        const meta = {
          id: row.id,
          at: row.at,
          gitRemote: env.gitRemote,
          startOrder: item.startOrder, endOrder: item.endOrder, endedAt: item.endedAt,
          ...(row.agentId !== undefined ? { agentId: row.agentId } : {}),
          ...(row.transcriptPath !== undefined ? { transcriptPath: row.transcriptPath } : {}),
          ...(env.serverTools !== undefined ? { serverTools: env.serverTools } : {}),
          ...(outerRepo !== undefined ? { outerRepo } : {}),
          ...(made !== undefined ? { madeHere: (abs: string) => made.has(abs, realCache?.mtimeOf(abs)) } : {}),
          ...(listed !== undefined ? { listed } : {}),
        }
        const take = await takeOf(item.call, judgement, ctx, meta, env.rules)
        if (onTake) {
          onTake(take)
          takes.push({ id: take.id, items: take.items })
        } else takes.push(take)
      } catch {
        itemFailures++
      }
    } catch {
      failures++
    }
  }
  return { rows, tracker, failures, takes, prompts, itemFailures }
}

// ------------------------------------------------------------ the task's memories, held

type Hold = {
  sessionId: string
  /** The person's first prompt of the session, and when it was typed. */
  title?: { text: string; at: number }
  /** The session's name as the app shows it (its latest `custom-title`), preferred over all else. */
  name?: string
  /** The engine's own title for the session (its latest `ai-title`), when it has no name. */
  aiName?: string
  /** Items by tool_use_id, in the order the calls were taken. */
  calls: Map<string, MemoryItem[]>
  /** Stores a call reached, with the servers that reached them. */
  touched: Map<ItemSource, Set<string>>
  outbound: Map<string, number>
  /** Each send's places, when it was sent, and the place's send before it: what a send held back on the live line leaves out. */
  sends: Map<string, { name: string; at: number; before?: number }[]>
  noteTitles: Map<string, string>
  shingled: Set<Evidence>
  shingleCount: number
  evidence: Map<string, { owner: MemoryItem; parts: Evidence[]; at: Moment }>
  /** Live sends received before the historical reads are in place, released when the load finishes. */
  duringLoad?: CallTake[]
  /** A checked but missing or empty transcript can appear after startup. */
  loadState: 'starting' | 'waitingForTranscript' | 'done'
  items: number
  rev: number
  /** What the agent made in the session, by path: memory only. */
  made: MadeHere
}

/** Items held at most: past it the oldest calls' items are let go. */
export const TASK_ITEMS_MAX = 20_000
/** How often the session's connectors are asked for again. */
const CONNECTED_MS = 5 * 60_000

let provider = 'Anthropic'
let providerRead: Promise<void> | undefined
let providerSession: string | undefined

/** Read once at start. Only the fixed display word survives the identity lookup. */
export async function readProvider($: Dollar): Promise<void> {
  const id = await $.session.id().catch(() => undefined)
  if (id !== providerSession) {
    providerSession = id
    providerRead = undefined
    provider = 'Anthropic'
  }
  providerRead ??= (async () => {
    try {
      const { kind } = await $.session.identity()
      if (id !== providerSession) return
      if (kind === 'bedrock') provider = 'Amazon Bedrock'
      else if (kind === 'vertex') provider = 'Google Vertex AI'
      else if (kind === 'foundry') provider = 'Microsoft Foundry'
    } catch { /* Anthropic is the default. */ }
  })()
  return providerRead
}

let hold: Hold | undefined
/** The rules the last drain or load judged by, for the view (a drawing asks `$` for nothing but state). */
let heldRules: Rules | undefined
/** HOME as the last drain or load saw it: the detail says a folder under it as `~`. */
let heldHome: string | undefined
let connected: ConnectedSource[] = []
let connectedAt = 0
const serverTools = new Map<string, string[]>()

function toolsOfServer(server: string): readonly string[] {
  return serverTools.get(server) ?? []
}

function holdOf(sessionId: string): Hold {
  if (hold === undefined || hold.sessionId !== sessionId) {
    hold = { sessionId, calls: new Map(), touched: new Map(), outbound: new Map(), sends: new Map(), noteTitles: new Map(), evidence: new Map(), shingled: new Set(), shingleCount: 0, loadState: 'starting', items: 0, rev: (hold?.rev ?? 0) + 1, made: new MadeHere() }
  }
  return hold
}

/** The hold's record of what the agent made, its start time from the session when known. */
function madeOf(h: Hold, env: Pick<Surroundings, 'startedAt'>): MadeHere {
  if (env.startedAt !== undefined) h.made.startedAt = env.startedAt
  return h.made
}

function takenBefore(end: Moment, start: Moment): boolean {
  if (end.lane === 'session-start') return true
  if (end.lane === start.lane && end.order !== undefined && start.order !== undefined) return end.order < start.order
  if (!end.at || !start.at) return false
  return end.at < start.at || (end.at === start.at && end.lane === start.lane)
}

function carried(h: Hold, take: CallTake, sends?: Raised[]): boolean {
  const start = take.started
  if (!start || !take.payloads?.length) return false
  let changed = false
  for (const held of h.evidence.values()) {
    if (held.owner.toolUseId === take.id || !takenBefore(held.at, start)) continue
    for (const payload of take.payloads) {
      const previous = held.owner.destinations?.find(d => d.name === payload.name)
      let matched = 0
      let memberChanged = false
      for (const part of held.parts) {
        if (!carries(part.member, part.hashes, part.prints, payload)) continue
        matched++
        if (held.owner.isStack) {
          const before = part.member.destinations ?? []
          const last = before.find(d => d.name === payload.name)
          if (!last || last.at < start.at) {
            part.member.destinations = newestDestinations([...before, { name: payload.name, at: start.at }])
            memberChanged = true
          }
        }
      }
      if (!matched || (previous && previous.at >= start.at && !memberChanged)) continue
      const destination = { name: payload.name, at: Math.max(previous?.at ?? 0, start.at) }
      const count = held.owner.isStack ? held.parts.filter(p => p.member.destinations?.some(d => d.name === payload.name)).length : 1
      held.owner.destinations = newestDestinations([...(held.owner.destinations ?? []).filter(p => p.name !== payload.name), count > 1 ? { ...destination, count } : destination])
      changed = true
      sends?.push({ type: 'sent', item: held.owner, place: payload.name })
    }
  }
  return changed
}

/** Sends remembered for the live line's hold-back: only the latest few can be on it. */
const SENDS_HELD = 64

/** One call's take into the hold; false when it changed nothing. `sends`: the memories it carried to a place, for the band (calls seen run here alone). */
function holdTake(h: Hold, take: CallTake, sends?: Raised[]): boolean {
  let changed = carried(h, take, sends)
  for (const payload of take.payloads ?? []) {
    const at = take.started?.at ?? 0
    const last = h.outbound.get(payload.name)
    if (last !== undefined && last >= at) continue
    h.outbound.set(payload.name, at)
    const sent = h.sends.get(take.id) ?? []
    sent.push({ name: payload.name, at, ...(last !== undefined ? { before: last } : {}) })
    h.sends.set(take.id, sent)
    while (h.sends.size > SENDS_HELD) h.sends.delete(h.sends.keys().next().value as string)
    changed = true
  }
  for (const [path, title] of take.noteTitles ?? []) {
    if (h.noteTitles.get(path) === title) continue
    h.noteTitles.set(path, title)
    changed = true
  }
  if (take.items.length > 0 && !h.calls.has(take.id)) {
    h.calls.set(take.id, take.items)
    for (const item of take.items) {
      const parts = take.evidence?.get(item.id) ?? [{ member: item }]
      indexHashes(h, parts)
      h.evidence.set(item.id, { owner: item, parts, at: take.finished ?? { at: item.at ?? 0, lane: 'live' } })
    }
    h.items += take.items.length
    changed = true
    while (h.items > TASK_ITEMS_MAX && h.calls.size > 1) {
      const oldest = h.calls.keys().next().value as string
      for (const item of h.calls.get(oldest) ?? []) {
        h.evidence.get(item.id)?.parts.forEach(part => dropHashes(h, part))
        h.evidence.delete(item.id)
        h.items--
      }
      h.calls.delete(oldest)
    }
  }
  if (take.source !== undefined) {
    const servers = h.touched.get(take.source) ?? new Set<string>()
    if (!h.touched.has(take.source)) changed = true
    if (take.connector !== undefined) servers.add(take.connector)
    h.touched.set(take.source, servers)
  }
  return changed
}

function holdPrompt(h: Hold, prompt: { at: number; text: string }): boolean {
  if (h.title !== undefined && h.title.at <= prompt.at) return false
  h.title = prompt
  return true
}

/** A drained batch into the hold of its session; true when the task changed. `sends` gathers the memories it carried, for the band. */
export function holdBatch(sessionId: string, out: Pick<BatchResult, 'takes' | 'prompts'>, sends?: Raised[]): boolean {
  const h = holdOf(sessionId)
  let changed = false
  for (const take of out.takes) {
    if (take.payloads?.length && h.duringLoad) h.duringLoad.push({ id: take.id, items: [], payloads: take.payloads, started: take.started })
    changed = holdTake(h, take, sends) || changed
  }
  for (const prompt of out.prompts) changed = holdPrompt(h, prompt) || changed
  if (changed) h.rev++
  return changed
}

/**
 * The task's title: the session's name, else its ai-title, else the first
 * prompt. The prompt only once the load is done, so a name read back from
 * the transcript never replaces a long prompt a moment after it was drawn.
 */
function titleOfHold(h: Hold): string {
  return h.name ?? h.aiName ?? (h.loadState !== 'starting' ? h.title?.text : undefined) ?? ''
}

/** Calls the live line holds back a moment (it is still showing them land): whose items, and whose sends, the list leaves out. */
export type HeldBack = { items: ReadonlySet<string>; sends: ReadonlySet<string> }

/**
 * The task as the pane shows it. `without`: what the live line holds back:
 * those calls' items, and the places their sends reached, are left out
 * until it hands them off (a send's place until its message arrives).
 */
function viewOfHold(h: Hold, rules?: Rules, without?: HeldBack): TaskView {
  const items: MemoryItem[] = []
  for (const [id, list] of h.calls) if (without === undefined || !without.items.has(id)) items.push(...list)
  let outbound: Destination[] = Array.from(h.outbound, ([name, at]) => ({ name, at }))
  const unsent = without === undefined ? [] : [...without.sends].flatMap(id => h.sends.get(id) ?? [])
  if (unsent.length > 0) {
    const isUnsent = (d: Destination): boolean => unsent.some(one => one.name === d.name && one.at === d.at)
    outbound = outbound.flatMap(d => {
      const one = unsent.find(u => u.name === d.name && u.at === d.at)
      if (one === undefined) return [d]
      return one.before !== undefined ? [{ name: d.name, at: one.before }] : []
    })
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!
      if (item.destinations?.some(isUnsent)) items[i] = { ...item, destinations: item.destinations.filter(d => !isUnsent(d)) }
    }
  }
  return taskView({
    sessionId: h.sessionId,
    title: titleOfHold(h),
    items,
    provider,
    outbound,
    noteTitles: h.noteTitles,
    connected,
    touched: [...h.touched.keys()],
    status: h.loadState === 'starting' ? 'loading' : items.length > 0 ? 'ready' : 'empty',
    ...(rules !== undefined ? { rules } : {}),
  })
}

/** How often a drain looks again for the session's name (the app names a session after its first turns). */
const NAME_MS = 20_000
let nameAt = 0

/** The session's latest name and ai-title from its transcript's tail into the hold, at most every NAME_MS; true when either changed. */
async function refreshName($: Dollar, sessionId: string, transcriptPath: string): Promise<boolean> {
  const h = hold
  if (h === undefined || h.sessionId !== sessionId || transcriptPath === '') return false
  const at = now()
  if (at - nameAt < NAME_MS) return false
  nameAt = at
  try {
    const { name, aiName } = await readSessionNames($, transcriptPath)
    if (hold !== h) return false
    let changed = false
    if (name !== undefined && name !== h.name) {
      h.name = name
      changed = true
    }
    if (aiName !== undefined && aiName !== h.aiName) {
      h.aiName = aiName
      changed = true
    }
    if (changed) h.rev++
    return changed
  } catch {
    return false
  }
}

/** The hold's counts into $.state, where the pane reads them (and is drawn again). */
async function commitTask($: Dollar, rules?: Rules): Promise<void> {
  const h = hold
  if (h === undefined) return
  try {
    const meta = taskMetaOf(viewOfHold(h, rules), { rev: h.rev, isLoaded: h.loadState !== 'starting' })
    await setTaskMeta($, meta)
  } catch {
    await countError($, 'task.commit')
  }
}

/**
 * Stores the session's connectors reach, from `$.tool.list()`: one per MCP
 * server (its own name, its tools' names); asked again every few minutes.
 */
async function refreshConnected($: Dollar, rules: Rules | undefined, force: boolean): Promise<void> {
  const at = now()
  if (!force && at - connectedAt < CONNECTED_MS) return
  connectedAt = at
  try {
    const before = JSON.stringify(connected)
    const tools = await $.tool.list()
    const byServer = new Map<string, string[]>()
    for (const tool of tools) {
      if (tool.mcp !== true) continue
      const split = splitMcp(tool.name)
      if (split === undefined) continue
      const names = byServer.get(split.server) ?? []
      names.push(split.name)
      byServer.set(split.server, names)
    }
    for (const [server, names] of byServer) serverTools.set(server, names)
    const bySource = new Map<ItemSource, string[]>()
    for (const [server, names] of byServer) {
      const source = sourceOfTool(server, '', rules, names)
      if (source === undefined || source === 'screen') continue
      const list = bySource.get(source) ?? []
      if (!list.includes(server)) list.push(server)
      bySource.set(source, list)
    }
    connected = [...bySource.entries()].map(([source, connectors]) => ({ source, connectors }))
    if (hold !== undefined && JSON.stringify(connected) !== before) {
      hold.rev++
      await commitTask($, rules)
    }
  } catch {
    await countError($, 'task.connected')
  }
}

/**
 * What the task pane draws: the task's memories by source, from module
 * memory. Read while drawing, it subscribes to the counts in $.state, which
 * change whenever the held items do. `isLiveList`: for the desktop list,
 * where the live line is drawn: what it holds back is left out a moment.
 * Every other reader (the terminal, the glance, a card) sees it all.
 */
export async function readTaskView($: Dollar, options: { isLiveList?: boolean } = {}): Promise<TaskView> {
  const meta: TaskMeta = await readTaskMeta($)
  const rules = heldRules
  const h = hold
  if (h === undefined || (meta.sessionId !== '' && h.sessionId !== meta.sessionId)) {
    // Not held yet (the load reads the transcript back): the counts alone.
    return taskView({ sessionId: meta.sessionId, items: [], provider, status: 'loading' })
  }
  const line = options.isLiveList === true && live?.sessionId === h.sessionId ? live.line : undefined
  return viewOfHold(h, rules, line === undefined ? undefined : { items: line.heldBack(), sends: line.sendsBack() })
}

/** The rules the last drain or load judged by (the person's rules.json merged in), for the detail view. */
export function taskRules(): Rules | undefined {
  return heldRules
}

/** What readItemDetail takes of `$`: files, and where the session's transcript is. */
export type DetailDollar = { fs: Pick<Dollar['fs'], 'read' | 'stat' | 'list' | 'exists'>; session: Pick<Dollar['session'], 'info'> }

/** Resolve only the selected local file. A link into a key store has no disk preview. */
async function diskDetail($: DetailDollar, item: MemoryItem, rules: Rules | undefined, home: string | undefined): Promise<ItemDetail | undefined> {
  const ref = item.ref
  if (!ref?.startsWith('/') || item.kind === 'folder' || item.kind === 'key' || item.kind === 'image' || item.pointer !== undefined || item.tool?.startsWith('mcp__')) return undefined
  const stat = await $.fs.stat(ref, { resolve: true })
  if (stat.kind !== 'file' || (stat.isLink && !stat.realPath)) return undefined
  const path = stat.realPath ?? ref
  if (secretFileRule(ref, home ?? '', rules) || secretFileRule(path, home ?? '', rules)) return undefined
  const head = await readFileHead($, path, stat.size)
  // A name-only note may get its front matter in the hero, never any disk text in its content.
  return itemDetail({ ...item, depth: 'full' }, head, rules, home, true)
}

/** Read an item's own result. Re-read from disk only for context notes, inseparable files or note descriptions. */
export async function readItemDetail($: DetailDollar, item: TaskItem | MemoryItem, rules = heldRules, home = heldHome): Promise<ItemDetail> {
  let detail = itemDetail(item, undefined, rules, home)
  if (item.source === 'keys' || item.isStack) return detail
  const initialLocation = detail.location
  try {
    if (item.connector !== CONTEXT_CONNECTOR && item.depth !== 'name') {
      const path = item.transcriptPath ?? (await $.session.info()).transcriptPath
      if (path) {
        const text = await readResultText($, path, item.toolUseId, item.agentId)
        detail = itemDetail(item, text, rules, home)
      }
    }
  } catch {
    // The transcript may have disappeared since the item was captured.
  }
  const wantsBody = item.depth !== 'name' && !detail.text && (item.connector === CONTEXT_CONNECTOR || item.isMixed || item.isBesideKeyFile)
  if (wantsBody || (item.kind === 'note' && detail.location === initialLocation)) {
    try {
      const disk = await diskDetail($, item, rules, home)
      if (disk && wantsBody) return disk
      if (disk?.location) detail.location = disk.location
    } catch {
      // A file may have moved. Its last attributable transcript lines still stand.
    }
  }
  return detail
}

// ------------------------------------------------------------ the task, read back

let taskLoad: Promise<void> | undefined
let isLoadWanted = false

/** Asks for the session's transcript to be read back into the hold, off the asking hook's time. Never throws. */
/**
 * Reads the session back unless that is done: a client attaching to an old
 * session, or the person opening the pane, may come before any tool call that
 * would otherwise ask again (a transcript the start-up check missed).
 */
export function ensureTaskLoaded($: Dollar): void {
  if (hold?.loadState !== 'done') requestTaskLoad($)
}

export function requestTaskLoad($: Dollar): void {
  if (taskLoad !== undefined) {
    isLoadWanted = true
    return
  }
  try {
    $.clock.after(0, () => {
      void runTaskLoad($)
    })
  } catch {
    void countError($, 'task.timer')
  }
}

/** Reads the current session's transcripts back into the hold; resolves when done (or counted failed). */
export async function runTaskLoad($: Dollar): Promise<void> {
  if (taskLoad !== undefined) return taskLoad
  const run = loadTask($)
  taskLoad = run
  try {
    await run
  } finally {
    if (taskLoad === run) taskLoad = undefined
    if (queue.length) scheduleDrain($)
    if (isLoadWanted) {
      isLoadWanted = false
      requestTaskLoad($)
    }
  }
}

async function loadTask($: Dollar): Promise<void> {
  try {
    const env = await surroundings($)
    const catalog = refreshConnected($, env.rules, true)
    env.serverTools = toolsOfServer
    heldRules = env.rules
    heldHome = env.home
    const h = holdOf(env.sessionId)
    madeOf(h, env)
    if (h.loadState === 'done') return
    let readMain = false
    /** What calls seen run here carried, when the read-back holds them before the drain does: raised as the drain would. */
    const sends: Raised[] = []
    if (env.transcriptPath !== '' && (await $.fs.exists(env.transcriptPath).catch(() => false))) {
      const files = [env.transcriptPath, ...(await listSubagentTranscripts($, env.transcriptPath).catch(() => [] as string[]))]
      h.duringLoad ??= []
      // The engine installs its own context notes before the first tool call.
      await takeContextMemory($, true, env.startedAt ?? 0)
      const streams = files.map(path => loadFile($, path, path === env.transcriptPath, h))
      const heads = await Promise.all(streams.map(stream => stream.next()))
      const replayed = new Set<string>()
      for (;;) {
        if (hold !== h) return
        let first = -1
        for (let i = 0; i < heads.length; i++) {
          const next = heads[i]!
          if (next.done) continue
          const best = first < 0 ? undefined : heads[first]!.value as ReplayCall
          if (!best || replayTime(next.value) < replayTime(best)) first = i
        }
        if (first < 0) break
        const call = heads[first]!.value as ReplayCall
        if (!replayed.has(call.use.id)) {
          replayed.add(call.use.id)
          await replayCall($, call, env, h, catalog, sends)
        }
        heads[first] = await streams[first]!.next()
      }
      readMain = Number(heads[0]?.value) > 0
    }
    if (hold !== h) return
    for (const take of h.duringLoad ?? []) carried(h, take, liveIds.has(take.id) ? sends : undefined)
    delete h.duringLoad
    h.loadState = readMain ? 'done' : 'waitingForTranscript'
    h.rev++
    await commitTask($, env.rules)
    // A call seen run here that the read-back held first (the engine wrote it before the drain ran): its alerts.
    await raiseAlerts($, h, env.rules, sends)
    // The notes the engine itself put into the context (MEMORY.md, each session).
    if (!readMain) void takeContextMemory($, true, env.startedAt ?? 0)
  } catch {
    await countError($, 'task.load')
  } finally {
    if (hold) delete hold.duringLoad
  }
}

const AGENT_FILE = /\/agent-([^/]+)\.jsonl$/
const LOAD_YIELD_MS = 20

type ReplayCall = { path: string; agent?: string; use: ToolUseEvent; result: ToolResultEvent; startOrder: number; endOrder: number }

function replayTime(call: ReplayCall): number {
  return call.result.at || call.use.at
}

async function replayCall($: Dollar, entry: ReplayCall, env: Surroundings, h: Hold, catalog: Promise<void>, sends: Raised[]): Promise<void> {
  const { use, result, path } = entry
  try {
    const call: Call = { tool: use.tool, input: use.input, resultText: result.text }
    if (result.isError) call.isError = true
    if (use.tool.startsWith('mcp__')) call.isReadOnly = !result.isNotReadOnly
    const cwd = use.cwd ?? result.cwd ?? env.cwd
    const base = { cwd, home: env.home }
    const repos = repoResolver($)
    const reals = realPaths($)
    const cwdRepo = await resolveAround(CLASSIFIER.targetsOf(call, base, env.rules), cwd, repos, reals)
    const ctx: Ctx = { ...base, repoOf: p => repos.lookup(p), salt: env.salt, realOf: p => reals.lookup(p) }
    if (cwdRepo !== undefined) ctx.cwdRepo = cwdRepo
    const judgement = await CLASSIFIER.judge(call, ctx, env.rules)
    // An opaque connector's advertised tools can identify what a generic read returned.
    if (needsToolCatalog(call, judgement, env.rules)) {
      await catalog
      if (hold !== h) return
    }
    const agentId = use.agentId ?? entry.agent ?? (use.isSidechain ? 'sidechain' : undefined)
    const outerRepo = await outerRepoOf(cwdRepo, repos)
    // In the order the calls ran, as live: this call's own writes before its items.
    h.made.note(call, ctx, env.rules, use.at)
    const listed = await checkListing(call, ctx, env.rules, reals)
    const take = await takeOf(
      call,
      judgement,
      ctx,
      {
        id: use.id,
        at: use.at,
        endedAt: replayTime(entry), lane: path, startOrder: entry.startOrder, endOrder: entry.endOrder, gitRemote: env.gitRemote,
        ...(agentId !== undefined ? { agentId } : {}),
        transcriptPath: env.transcriptPath || path,
        serverTools: toolsOfServer,
        ...(outerRepo !== undefined ? { outerRepo } : {}),
        madeHere: (abs: string) => h.made.has(abs, reals.mtimeOf(abs)),
        ...(listed !== undefined ? { listed } : {}),
      },
      env.rules,
    )
    // A call seen run here is the live one: what it carried raises the band, as the drain would have.
    if (holdTake(h, take, liveIds.has(use.id) ? sends : undefined)) h.rev++
    // The chip under the call's tool row, as live drew it: the marks only (kind, level, depth), never a title.
    // ToolUse also has an independent, neutral arrow for outbound calls.
    const ci = chipMarksOf(take.items)
    if (judgement.category !== 'user' && (ci.marks.length > 0 || judgement.flags.isOutbound)) {
      await seedChip($, use.id, { color: judgement.color, category: judgement.category, action: judgement.action, ...(judgement.flags.isOutbound ? { isSent: true } : {}) }, ci)
    }
  } catch {
    await countError($, 'task.load.call')
  }
}

/** Keep one finished call per transcript in the merge, releasing result text as each call is judged. */
async function* loadFile($: Dollar, path: string, isMain: boolean, h: Hold): AsyncGenerator<ReplayCall, number> {
  const pending = new Map<string, { use: ToolUseEvent; startOrder: number }>()
  const agent = isMain ? undefined : AGENT_FILE.exec(path)?.[1]
  let lastYield = Date.now()
  let order = 0
  const stats = { bytes: 0, lines: 0, skipped: 0 }
  for await (const line of transcriptLines($, path, stats, { chunkBytes: 64 * 1024 })) {
    if (hold !== h) break
    if (isMain) {
      const name = sessionNameOf(line)
      if (name !== undefined && name !== h.name) {
        h.name = name
        h.rev++
      }
      const aiName = aiTitleOf(line)
      if (aiName !== undefined && aiName !== h.aiName) {
        h.aiName = aiName
        h.rev++
      }
    }
    for (const event of parseLineWithText(line)) {
      ++order
      if (event.kind === 'use') {
        if (!pending.has(event.id)) pending.set(event.id, { use: event, startOrder: order })
      } else if (event.kind === 'result') {
        const use = pending.get(event.id)
        if (use === undefined) continue
        pending.delete(event.id)
        yield { path, agent, ...use, result: event, endOrder: order }
      } else if (isMain && event.agentId === undefined && !event.isSidechain && event.text !== undefined) {
        const title = taskTitleOf(event.text)
        if (title !== undefined && holdPrompt(h, { at: event.at || Date.now(), text: title })) h.rev++
      }
    }
    if (Date.now() - lastYield >= LOAD_YIELD_MS) {
      await $.clock.now()
      lastYield = Date.now()
    }
  }
  return stats.bytes
}

// ------------------------------------------------------------ notes the engine put in the context

/** The connector a note the engine loaded itself is taken through (the context, no call). */
export const CONTEXT_CONNECTOR = 'Context'

/** Resolve labels from the observed local index. Links are never followed. */
function indexNoteTitles(index: string, text: string, titles: Map<string, string>, rules?: Rules): void {
  const dir = parentOf(index)
  const link = /^\s*[-*+]\s+\[(.+?)\]\((?:<([^>\r\n]+)>|([^\s)]+))(?:[ \t]+(?:"[^"\r\n]*"|'[^'\r\n]*'))?\)/gm
  for (const match of text.matchAll(link)) {
    let relative = (match[2] ?? match[3] ?? '').split('#', 1)[0] ?? ''
    try { relative = decodeURIComponent(relative) } catch { continue }
    if (!/\.md$/i.test(relative) || /^(?:\/|~|\$|[a-z][\w+.-]*:)/i.test(relative)) continue
    const path = resolvePath(relative, dir, dir)
    if (!isUnder(path, dir)) continue
    const title = maskSecrets(match[1]!, rules).trim().slice(0, 160)
    if (title) titles.set(path, title)
  }
}

/** How often the context's memory files are asked for again. */
const CONTEXT_MEMORY_MS = 5 * 60_000
let contextMemoryAt = 0

/**
 * The notes and instructions the engine loaded into the context, from the session's own breakdown of its window
 * (`memoryFiles`, estimated locally): each one's file read into memory and
 * taken as a Read of it would be, so the same rules name and judge it, at
 * full depth. Held under a stable id from the path's hash (never the path),
 * once per session. At most every few minutes, `force` aside.
 */
export async function takeContextMemory($: Dollar, force = false, firstKnownAt?: number): Promise<void> {
  const at = now()
  if (!force && at - contextMemoryAt < CONTEXT_MEMORY_MS) return
  contextMemoryAt = at
  const before = hold
  try {
    const env = await surroundings($)
    if (hold !== before && hold?.sessionId !== env.sessionId) return
    const h = holdOf(env.sessionId)
    const usage = await $.session.usage({ breakdown: 'summary' })
    if (hold !== h) return
    const files = usage.context.breakdown?.memoryFiles ?? []
    if (files.length === 0) return
    const repos = repoResolver($)
    const ctx: Ctx = { cwd: env.cwd, home: env.home, cwdRepo: await repos.resolve(env.cwd), salt: env.salt, repoOf: p => repos.lookup(p) }
    const made = madeOf(h, env)
    let changed = false
    for (const file of files) {
      const path = typeof file?.path === 'string' ? file.path : ''
      if (!path.startsWith('/')) continue
      const memory = isAgentMemory(path, env.home, env.rules)
      if (!memory) {
        if (!/\/(?:CLAUDE|AGENTS)\.md$/.test(path)) continue
        await repos.resolve(path)
      }
      const instruction = isInstructionFile(path, ctx, env.rules)
      if (!memory && !instruction) continue
      const id = `ctx:${hashText(path)}`
      if (h.calls.has(id)) continue
      if (instruction) {
        const mtime = await $.fs.stat(path).then(stat => stat.mtimeMs).catch(() => undefined)
        if (made.has(path, mtime)) continue
      }
      const text = await $.fs.read(path).catch(() => undefined)
      if (typeof text !== 'string') continue
      const call: Call = { tool: 'Read', input: { file_path: path }, resultText: text }
      const judgement = await CLASSIFIER.judge(call, ctx, env.rules)
      const take = await takeOf(call, judgement, ctx, { id, at: firstKnownAt ?? at, lane: firstKnownAt !== undefined ? 'session-start' : 'live' }, env.rules)
      for (const item of take.items) {
        for (const member of [item, ...(item.members ?? [])]) {
          member.depth = 'full'
          member.connector = CONTEXT_CONNECTOR
          member.tool = CONTEXT_CONNECTOR
          member.loadedAtStart = true
        }
      }
      if (hold !== h) return
      if (holdTake(h, take)) {
        h.rev++
        changed = true
      }
    }
    if (changed) await commitTask($, env.rules)
  } catch {
    await countError($, 'context.memory')
  }
}

// ------------------------------------------------------------ the band's alerts

/** Tool use ids this process saw run (tool.call), ids only: only their memories raise the band. */
const liveIds = new Set<string>()
/** Ids remembered at most; past it the oldest are let go. */
const LIVE_IDS_HELD = 4096

function noteLiveId(id: string): void {
  if (liveIds.has(id)) return
  liveIds.add(id)
  if (liveIds.size > LIVE_IDS_HELD) liveIds.delete(liveIds.values().next().value as string)
}

/**
 * The band after a drained batch or a read-back. A read: each memory the
 * task view judges high that a call seen run here took, at the list's own
 * level (a note its index titles as health is high in both). A send: each
 * memory `sends` says was carried, as the list names it. Only in a session
 * whose main turn started here. alert.ts keeps each once. Never throws; a
 * failure is counted.
 */
async function raiseAlerts($: Dollar, h: Hold, rules: Rules | undefined, sends: readonly Raised[]): Promise<void> {
  try {
    if (hold !== h || !isTurnSession(h.sessionId)) return
    const items = viewOfHold(h, rules).sources.flatMap(source => source.items)
    const raised: Raised[] = items
      .filter(item => item.level === 'high' && item.toolUseIds.some(id => liveIds.has(id)))
      .sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || byId(a.id, b.id))
      .map(item => ({ type: 'read', item }))
    if (sends.length > 0) {
      const byKey = new Map(items.map(item => [memoryKey(item), item] as const))
      for (const one of sends) raised.push({ ...one, item: byKey.get(memoryKey(one.item)) ?? one.item })
    }
    if (raised.length === 0) return
    const noted = noteAlerts(h.sessionId, raised, provider)
    if (noted === 'error') await countError($, 'band.raise')
    else if (noted === 'changed') await redrawBand($)
  } catch {
    await countError($, 'band.raise')
  }
}

// ------------------------------------------------------------ the live line

/** The live line of the session whose main turn started in this process. Module memory: names and titles live only here and in the drawn tree. */
let live: { sessionId: string; line: Line } | undefined
/** The session whose main turn started in this process, on any surface: only its calls raise the band. An id only. */
let turnSession: string | undefined

/** Whether a main turn of this session started here (or its live line came back after a reload): a session opened for reading never alerts. */
export function isTurnSession(sessionId: string): boolean {
  return turnSession === sessionId || live?.sessionId === sessionId
}
/** The content width the desktop list last drew the line for: a new line's first drawing is made for it. */
let liveCw: number | undefined
/**
 * The line's clock is the host's (`$.clock`, what its timers run by), read
 * as it is told something: `$.clock.now()` at each turn, reach and drain, and
 * a timer that resolves says its time has come. The wall clock carries it
 * between reads; it never runs back.
 */
let liveOffset = 0
let liveLast = 0

function liveNow(): number {
  liveLast = Math.max(liveLast, Date.now() + liveOffset)
  return liveLast
}

/** The host's time as read now. */
function liveAt(hostNow: number): void {
  if (Number.isFinite(hostNow)) liveOffset = hostNow - Date.now()
}

/** Reads the host's clock for the line; a refused read leaves it as it was. */
async function readLiveClock($: Dollar): Promise<void> {
  liveAt(await $.clock.now().catch(() => Number.NaN))
}

/** The line's world: the host's clock, `$.clock` timers (a refused one throws, or never fires: the line falls back to rest either way), a redraw of the pane. */
function liveEnv($: Dollar): LiveEnv {
  return {
    now: liveNow,
    after: (ms, fn) => {
      const due = liveNow() + ms
      return $.clock.after(ms, () => {
        // Resolved: the host's clock is at least at its time.
        if (due > liveNow()) liveAt(due)
        fn()
      })
    },
    redraw: () => {
      try {
        $.ui.invalidate('ui.render')
      } catch {
        // Drawn at the pane's next change.
      }
    },
  }
}

/**
 * The main loop's turn started or ended: the line thinks or rests. A
 * session's first turn makes its line, where it can be drawn: a session the
 * desktop shows (a terminal never draws it). `isAborted`: the person
 * interrupted the turn. Never throws.
 */
export async function noteTurn($: Dollar, isStart: boolean, isAborted = false): Promise<void> {
  try {
    const sessionId = await $.session.id()
    if (isStart) turnSession = sessionId
    await readLiveClock($)
    if (isStart && live?.sessionId !== sessionId) {
      const surfaces = await $.session.surfaces().catch(() => [] as readonly string[])
      if (!surfaces.includes('desktop')) return
      live = { sessionId, line: createLine(liveEnv($), liveCw) }
      void markLiveStarted($, sessionId).catch(() => countError($, 'live.mark'))
    }
    if (live === undefined || live.sessionId !== sessionId) return
    if (isStart) live.line.turnStart()
    else live.line.turnEnd(isAborted)
  } catch {
    await countError($, 'live')
  }
}

/**
 * After a reload (a new copy of this module, a respawned worker): a session
 * whose main turn had started gets its line back, at rest, so the list does
 * not jump. A session opened for reading never had one. Never throws.
 */
export async function resumeLive($: Dollar): Promise<void> {
  try {
    if (live !== undefined) return
    const sessionId = await $.session.id()
    if (!(await isLiveStarted($, sessionId))) return
    const surfaces = await $.session.surfaces().catch(() => [] as readonly string[])
    if (!surfaces.includes('desktop') || live !== undefined) return
    await readLiveClock($)
    live = { sessionId, line: createLine(liveEnv($), liveCw) }
    live.line.resume()
  } catch {
    await countError($, 'live.resume')
  }
}

/**
 * Before a call: what it reaches, to the live line, worked out aside so the
 * call never waits on it. Only once a main turn made a line. Never throws.
 */
export function noteReach($: Dollar, e: CallEvent, cwd: Promise<string | undefined> | undefined): void {
  const held = live
  if (held === undefined) return
  void (async () => {
    try {
      const input: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(e)) if (!RESERVED.has(key)) input[key] = value
      const call: Call = { tool: String(e.tool), input }
      const [home, salt, rules] = await Promise.all([homeOf($), saltOf($), userRulesOf($)])
      const dir = (cwd ? await cwd : undefined) ?? (await $.session.cwd())
      const repos = repoResolver($)
      const base = { cwd: dir, home }
      const cwdRepo = await resolveAround(CLASSIFIER.targetsOf(call, base, rules.rules), dir, repos, realPaths($))
      const ctx: ItemCtx = { ...base, repoOf: path => repos.lookup(path), salt, serverTools: toolsOfServer }
      if (cwdRepo !== undefined) ctx.cwdRepo = cwdRepo
      const outerRepo = await outerRepoOf(cwdRepo, repos)
      if (outerRepo !== undefined) ctx.outerRepo = outerRepo
      const made = hold?.sessionId === held.sessionId ? hold.made : undefined
      if (made !== undefined) ctx.madeHere = abs => made.has(abs)
      const judgement = await CLASSIFIER.judge(call, ctx, rules.rules)
      const reach = await reachOfCall(call, judgement, ctx, rules.rules)
      if (reach === undefined) return
      await readLiveClock($)
      if (live === held) held.line.reach(String(e.tool_use_id), reach)
    } catch {
      await countError($, 'live.reach')
    }
  })()
}

/** The list as it would stand with every held item in it: what a landing is named after. */
function modelOfHold(h: Hold, rules?: Rules): PaneModel {
  const items: MemoryItem[] = []
  for (const list of h.calls.values()) items.push(...list)
  return paneModel(taskView({ sessionId: h.sessionId, items, provider, outbound: Array.from(h.outbound, ([name, at]) => ({ name, at })), noteTitles: h.noteTitles, connected, touched: [...h.touched.keys()], status: 'ready', ...(rules !== undefined ? { rules } : {}) }))
}

/** A take to the live line: the list lines it added or changed; for a send, its place and whether it carried a memory there. Never throws. */
function noteLand($: Dollar, line: Line, take: CallTake, before: PaneModel, after: PaneModel): void {
  try {
    const place = take.payloads?.[0]?.name
    const countAt = (model: PaneModel): number => model.delivery?.places.find(one => one.name === place)?.count ?? 0
    const lines = touchedLines(before.groups.flatMap(group => group.lines), after.groups.flatMap(group => group.lines))
    line.land(take.id, { lines, ...(place !== undefined ? { sent: { place, isCarried: countAt(after) > countAt(before) } } : {}) })
  } catch {
    void countError($, 'live.land')
  }
}

/** The live line as the pane draws it, for this session (drawn for content `cw` px wide from its next change); undefined until a main turn started. */
export function liveViewOf(sessionId: string, cw: number): LiveView | undefined {
  if (live === undefined || live.sessionId !== sessionId) return undefined
  liveCw = cw
  live.line.setWidth(cw)
  return live.line.view()
}

/** For tests: the hold as it stands (memory only), and a clean slate. */
export const __taskTest = {
  hold: (): Readonly<Hold> | undefined => hold,
  view: (rules?: Rules): TaskView | undefined => (hold === undefined ? undefined : viewOfHold(hold, rules)),
  reset: (): void => {
    hold = undefined
    provider = 'Anthropic'
    providerRead = undefined
    heldRules = undefined
    heldHome = undefined
    contextMemoryAt = 0
    startedAts.clear()
    connected = []
    connectedAt = 0
    serverTools.clear()
    taskLoad = undefined
    isLoadWanted = false
    nameAt = 0
    live = undefined
    turnSession = undefined
    liveIds.clear()
    liveCw = undefined
    liveOffset = 0
    liveLast = 0
  },
}
