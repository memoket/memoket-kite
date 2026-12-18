// Calls are judged in order off the tool path. Only counts and error totals enter host state.

import type { EngineInterface, ToolCallResult } from 'claude-code'

import { isHeldNote, type Call, type Ctx, type Judgement, type MemoryItem } from './model'
import { parseCommand } from './bash'
import { configuredPushUrl, type ResolveGitRemote } from './carry'
import { judge, targetsOf } from './classify'
import { isAgentMemory, isInstructionFile, isInstructionName, listingPlan, needsToolCatalog, sharedNotes, splitMcp } from './items'
import { WINDOWS_ROOT, isAbsolutePath, isUnder, isWindowsPath, normalizePath, resolvePath } from './paths'
import { RULES, type Rules } from './rules'
import { collectLabelValues, labelMasker } from './secrets'
import { countError, hashText, homeOf, setTaskMeta, userRulesOf } from './store'
import { transcriptLines, listSubagentTranscripts, parseLine, unwrapPersisted } from './transcript'
import type { ToolResultEvent, ToolUseEvent } from './transcript'
import { byId, memoryKey, taskMetaOf, type TaskView } from './view'
import { noteAlerts, redrawBand, type Raised } from './alert'
import { noteCards } from './cards'
import { carried, createHold, holdTake, takeOf, taskViewOfHold, type CallTake, type TaskHold } from './task'

type Dollar = EngineInterface

/** The classifier the pipeline runs; a test hands its own to judgeBatch. */
type Classifier = {
  judge: (call: Call, ctx: Ctx, rules?: Rules) => Promise<Judgement>
  targetsOf: (call: Call, ctx: Pick<Ctx, 'cwd' | 'home'>, rules?: Rules) => string[]
}

const CLASSIFIER: Classifier = { judge, targetsOf }

// ------------------------------------------------------------ the call

/** Keys tool.call carries beside a tool's own arguments. */
const RESERVED = new Set(['tool', 'tool_use_id', 'agentId', 'requestMeta', 'consent'])

type CallEvent = { readonly tool: string; readonly tool_use_id: string; readonly agentId?: string } & { readonly [key: string]: unknown }

/** The most of a result held for judging: the classifier's MAX_SCAN. */
const HELD_TEXT = 4 * 1024 * 1024

function inputOf(e: CallEvent): Record<string, unknown> {
  const input: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(e)) if (!RESERVED.has(key)) input[key] = value
  return input
}

/** The classifier's view of a finished live call. Memory only. */
function callOf(e: CallEvent, ran: ToolCallResult): Call {
  const call: Call = { tool: String(e.tool), input: inputOf(e), isReadOnly: ran.isReadOnly === true }
  // A large result kept as a preview in a wrapper: the preview is what the model read.
  if (typeof ran.text === 'string') call.resultText = unwrapPersisted(ran.text.length > HELD_TEXT ? ran.text.slice(0, HELD_TEXT) : ran.text)
  if (ran.isError === true) call.isError = true
  return call
}

/** A finished call as the queue holds it: the Call, its id and agent. The engine's `ran` object is not kept. */
export function itemOf(e: CallEvent, ran: ToolCallResult, at: number, cwd?: Promise<string | undefined>): CallItem {
  const call = callOf(e, ran)
  const item: CallItem = { kind: 'call', call, id: String(e.tool_use_id), at }
  if (typeof e.agentId === 'string' && e.agentId !== '') item.agentId = e.agentId
  if (cwd) item.cwd = cwd
  return item
}

// ------------------------------------------------------------ repo roots

function normalize(path: string): string {
  if (isWindowsPath(path)) return normalizePath(path)
  const trimmed = path.replace(/\/+$/, '')
  return trimmed === '' ? '/' : trimmed
}

function parentOf(dir: string): string {
  const cut = dir.lastIndexOf('/')
  // Never walk above a share root or turn C:/ into drive-relative C:.
  const root = WINDOWS_ROOT.exec(dir)?.[0]
  if (root && cut < root.length) return root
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
    if (!isAbsolutePath(absPath)) return undefined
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
      const marker = dir.endsWith('/') ? `${dir}.git` : `${dir}/.git`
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
    if (!isAbsolutePath(absPath)) return undefined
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

/** The load's one resolver; its cache serves live calls and transcript replay. */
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
    if (!isAbsolutePath(absPath)) return undefined
    const held = this.held.get(absPath)
    if (held !== undefined) return held
    const answer = await this.stat(absPath).catch(() => undefined)
    const real = typeof answer === 'string' ? answer : answer?.realPath
    if (typeof real !== 'string' || !isAbsolutePath(real)) return undefined
    const landed = normalize(real)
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

/** The load's one real-path cache, for live calls and transcript replay. */
export function realPaths($: Dollar): RealPaths {
  reals ??= new RealPaths(path => $.fs.stat(path, { resolve: true }).then(stat => ({ realPath: stat.realPath, mtimeMs: stat.mtimeMs })))
  return reals
}

// ------------------------------------------------------------ what the agent made

const FILE_WRITERS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'Monitor'])

function madePath(path: string): string {
  return isWindowsPath(path) ? normalizePath(path).toLowerCase() : path.replace(/\/+$/, '')
}

/**
 * What the agent made in this session, by path, in memory only: files it
 * wrote, folders it made, and folders it wrote into. Its own output (a render,
 * an export, a frame) is not the person's memory when it reads it back. Built
 * in call order, live and on a load alike, so a reload has it again.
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
      const isGuarded = (dir: string): boolean => parentOf(dir) === dir || dir === home || isUnder(home, dir) || roots.some(root => root === dir || isUnder(root, dir))
      for (const w of writes) {
        const abs = madePath(w)
        // A copy into a root (`cp x ~/Documents/`) names the root: never the agent's.
        if (!isAbsolutePath(abs) || isGuarded(abs)) continue
        this.exact.add(abs)
        const parent = parentOf(abs)
        if (!isGuarded(parent)) this.into.add(parent)
      }
      for (const d of dirs) {
        const abs = madePath(d)
        if (isAbsolutePath(abs) && !isGuarded(abs)) this.made.add(abs)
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
    const p = madePath(abs)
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
 * taken: the folders it listed, then each name's possible places, at most
 * LISTED_CHECKS names (past it a name reads as unchecked). The stats also give
 * the real-path cache each file's change time, which MadeHere asks. Undefined
 * when the call is no listing or none of its folders is there any more (moved,
 * or stat refused): its names then read as unchecked.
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
    // A plan with no roots (`ls -d`) checks its names alone.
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
async function resolveAround(targets: readonly string[], cwd: string, repos: RepoResolver, realCache: RealPaths | undefined): Promise<string | undefined> {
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

type CallItem = {
  kind: 'call'
  /** The finished call as the classifier sees it (its text cut to HELD_TEXT). */
  call: Call
  /** tool_use_id */
  id: string
  /** Set for a subagent's call. */
  agentId?: string
  /** When the call started, epoch ms. */
  at: number
  lane?: string
  startOrder?: number
  endOrder?: number
  endedAt?: number
  /** The calling loop's own directory, asked while the call ran. */
  cwd?: Promise<string | undefined>
}

type MessageItem = { kind: 'message'; labelValues: Map<string, string> }
export type QueueItem = CallItem | MessageItem

/** What the judging needs of the session, asked once per batch. */
type Surroundings = {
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
const QUEUE_CHARS_MAX = 64 * 1024 * 1024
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

export function noteMessage($: Dollar, text: string): void {
  try {
    const labelValues = new Map<string, string>()
    collectLabelValues([text], heldRules ?? RULES, labelValues)
    if (labelValues.size) {
      enqueue($, { kind: 'message', labelValues })
      scheduleDrain($)
    }
    ensureTaskLoaded($)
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

let salt: string | undefined

async function surroundings($: Dollar): Promise<Surroundings> {
  const [sessionId, info, cwd, home, rules] = await Promise.all([
    $.session.id(),
    $.session.info(),
    $.session.cwd(),
    homeOf($),
    userRulesOf($),
  ])
  salt ??= crypto.randomUUID()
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

// The host overlays these variables. Git must not write repository paths or arguments to inherited trace files.
const gitTraceEnv = {
  GIT_TRACE: '0', GIT_TRACE_SETUP: '0', GIT_TRACE_PERFORMANCE: '0', GIT_TRACE_REFS: '0',
  GIT_TRACE_BARE: '0', GIT_TRACE_FSMONITOR: '0', GIT_TRACE_SHALLOW: '0', GIT_TRACE_WORKING_TREE_ENCODING: '0',
  GIT_TRACE_PACKET: '0', GIT_TRACE_PACKFILE: '0', GIT_TRACE_PACK_ACCESS: '0', GIT_TRACE_CURL: '0',
  GIT_TRACE2: '0', GIT_TRACE2_EVENT: '0', GIT_TRACE2_PERF: '0',
  GIT_REDIRECT_STDOUT: '', GIT_REDIRECT_STDERR: '', GIT_REDIRECT_STDIN: '',
}

/** Resolve Git's configured push URL without contacting the remote. */
async function gitRemoteOf($: Dollar, cwd: string, alias?: string): Promise<string | undefined> {
  try {
    const git = async (...args: string[]): Promise<string | undefined> => {
      const result = await $.process.run(['git', ...args], { cwd, env: gitTraceEnv, timeoutMs: 1500 })
      return result.exitCode === 0 ? result.stdout.trim() || undefined : undefined
    }
    return await configuredPushUrl(alias, git, path => $.fs.exists(`${cwd}/${path}`))
  } catch {
    return undefined
  }
}

async function drainQueue($: Dollar): Promise<void> {
  if (running !== undefined || taskLoad !== undefined) return
  const mine = generation
  const run = (async () => {
    while (queue.length > 0 && mine === generation) {
      const batch = takeAll()
      try {
        const env = await surroundings($)
        void refreshTools($, false)
        env.serverTools = toolsOfServer
        heldRules = env.rules
        const h = holdOf(env.sessionId)
        env.made = madeOf(h, env)
        for (const item of batch) {
          if (item.kind === 'call') collectLabelValues([JSON.stringify(item.call.input), item.call.resultText ?? ''], env.rules ?? RULES, h.labelValues)
          else for (const [value, masked] of item.labelValues) h.labelValues.set(value, masked)
        }
        const out = await judgeBatch(batch, env, repoResolver($), realPaths($))
        // Given up while it waited: a newer run owns the state now.
        if (mine !== generation || hold !== h) return
        if (out.failures > 0) await countError($, 'classify', out.failures)
        const sends: Raised[] = []
        const changed = holdBatch(env.sessionId, out.takes, sends)
        for (const take of out.takes) await noteCards($, h, take.id)
        if (out.takes.length > 0) await raiseAlerts($, h, env.rules, sends, out.takes)
        if (changed) await commitTask($, env.rules)
        // A new session, or a transcript the engine had not written at startup.
        if (h.loadState === 'starting' || (h.loadState === 'waitingForTranscript' && env.transcriptPath !== '')) requestTaskLoad($)
      } catch {
        await countError($, 'drain')
      }
    }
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

/** For tests: the clock the watchdog reads, a clean slate. */
export const __test = {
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

type BatchResult = { failures: number; takes: CallTake[] }

/**
 * The outermost repository around `repo` (a worktree inside its main
 * checkout, a package inside a monorepo), its parents resolved through the
 * load's cache.
 */
async function outerRepoOf(repo: string | undefined, repos: RepoResolver): Promise<string | undefined> {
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

async function judgeCall(
  item: CallItem,
  env: Surroundings,
  repos: RepoResolver,
  realCache: RealPaths | undefined,
  classifier: Classifier,
  catalog?: Promise<void>,
): Promise<CallTake> {
  const { call } = item
  const cwd = (item.cwd ? await item.cwd : undefined) ?? env.cwd
  const base = { cwd, home: env.home }
  const cwdRepo = await resolveAround(classifier.targetsOf(call, base, env.rules), cwd, repos, realCache)
  const ctx: Ctx = { ...base, repoOf: path => repos.lookup(path), salt: env.salt, cwdRepo }
  if (realCache) ctx.realOf = path => realCache.lookup(path)
  const judgement = await classifier.judge(call, ctx, env.rules)
  if (catalog && needsToolCatalog(call, judgement, env.rules)) await catalog
  const outerRepo = await outerRepoOf(cwdRepo, repos)
  const made = env.made
  made?.note(call, ctx, env.rules, item.at)
  const listed = await checkListing(call, ctx, env.rules, realCache)
  return takeOf(call, judgement, ctx, {
    id: item.id,
    at: item.at,
    gitRemote: env.gitRemote,
    lane: item.lane,
    startOrder: item.startOrder,
    endOrder: item.endOrder,
    endedAt: item.endedAt,
    agentId: item.agentId,
    serverTools: env.serverTools,
    outerRepo,
    madeHere: made ? (abs: string) => made.has(abs, realCache?.mtimeOf(abs)) : undefined,
    listed,
  }, env.rules)
}

export async function judgeBatch(
  batch: readonly QueueItem[],
  env: Surroundings,
  repos: RepoResolver,
  realCache?: RealPaths,
  classifier: Classifier = CLASSIFIER,
): Promise<BatchResult> {
  const takes: CallTake[] = []
  let failures = 0
  for (const item of batch) {
    if (item.kind === 'message') continue
    try {
      takes.push(await judgeCall(item, env, repos, realCache, classifier))
    } catch {
      failures++
    }
  }
  return { failures, takes }
}

// ------------------------------------------------------------ the task's memories, held

/** How often the session's connectors are asked for again. */
const CONNECTED_MS = 5 * 60_000

let provider = 'Anthropic'
let providerRead: Promise<void> | undefined
let providerSession: string | undefined

/** The provider serving this Claude session at the time of a handoff. */
export async function currentProvider($: Dollar): Promise<string> {
  const { kind } = await $.session.identity()
  if (kind === 'bedrock') return 'Amazon Bedrock'
  if (kind === 'vertex') return 'Google Vertex AI'
  if (kind === 'foundry') return 'Microsoft Foundry'
  return 'Anthropic'
}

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
      const resolved = await currentProvider($)
      if (id === providerSession) provider = resolved
    } catch { /* Anthropic is the default. */ }
  })()
  return providerRead
}

type Hold = TaskHold & { made: MadeHere; labelValues: Map<string, string> }

let hold: Hold | undefined
let heldRules: Rules | undefined
let connectedAt = 0
const serverTools = new Map<string, string[]>()

function toolsOfServer(server: string): readonly string[] {
  return serverTools.get(server) ?? []
}

function holdOf(sessionId: string): Hold {
  if (hold === undefined || hold.sessionId !== sessionId) {
    hold = { ...createHold(sessionId), made: new MadeHere(), labelValues: new Map() }
  }
  return hold
}

/** The hold's record of what the agent made, its start time from the session when known. */
function madeOf(h: Hold, env: Pick<Surroundings, 'startedAt'>): MadeHere {
  if (env.startedAt !== undefined) h.made.startedAt = env.startedAt
  return h.made
}

/** A drained batch into the hold of its session; true when the task changed. `sends` gathers the memories it carried, for the band. */
export function holdBatch(sessionId: string, takes: readonly CallTake[], sends?: Raised[]): boolean {
  const h = holdOf(sessionId)
  let changed = false
  for (const take of takes) {
    if (take.payloads?.length && h.duringLoad) h.duringLoad.push({ id: take.id, items: [], payloads: take.payloads, started: take.started })
    changed = holdTake(h, take, sends) || changed
  }
  return changed
}

function viewOfHold(h: Hold, rules?: Rules): TaskView {
  const view = taskViewOfHold(h, rules)
  if (h.labelValues.size) {
    const mask = labelMasker([], rules, h.labelValues)
    for (const source of view.sources) {
      for (const item of source.items) {
        item.title = mask(item.title)
        if (item.who) item.who = item.who.map(mask)
        if (item.reason && mask(item.reason) !== item.reason) item.reason = 'custom'
      }
    }
  }
  return view
}

async function commitTask($: Dollar, rules?: Rules): Promise<void> {
  const h = hold
  if (h === undefined) return
  try {
    const meta = taskMetaOf(viewOfHold(h, rules), h.loadState === 'done')
    await setTaskMeta($, meta)
  } catch {
    await countError($, 'task.commit')
  }
}

async function refreshTools($: Dollar, force: boolean): Promise<void> {
  const at = now()
  if (!force && at - connectedAt < CONNECTED_MS) return
  connectedAt = at
  try {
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
  } catch {
    await countError($, 'task.connected')
  }
}

type ReplayCheck = { path: string; bytes?: number; incomplete?: boolean }

async function settleCalls($: Dollar): Promise<void> {
  while (taskLoad || running || queue.length) await (taskLoad ?? running ?? drainQueue($))
}

export async function handoffView($: Dollar, sessionId: string) {
  const { transcriptPath } = await $.session.info()
  const { size, mtimeMs } = await $.fs.stat(transcriptPath)
  const check: ReplayCheck = { path: transcriptPath }
  await settleCalls($)
  await runTaskLoad($, check)
  await settleCalls($)
  const h = hold
  if (h?.sessionId !== sessionId || h.loadState !== 'done' || check.incomplete || check.bytes !== size) return
  const order = liveOrder
  return {
    view: viewOfHold(h, heldRules),
    current: async () => {
      const stat = await $.fs.stat(transcriptPath)
      return stat.size === size && stat.mtimeMs === mtimeMs && order === liveOrder && h === hold
    },
  }
}

export function taskRules(): Rules | undefined {
  return heldRules
}

let taskLoad: Promise<void> | undefined
let isLoadWanted = false

export function ensureTaskLoaded($: Dollar): void {
  if (hold?.loadState !== 'done') requestTaskLoad($)
}

/** Asks for the session's transcript to be read back into the hold, off the asking hook's time. Never throws. */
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
export async function runTaskLoad($: Dollar, check?: ReplayCheck): Promise<void> {
  if (taskLoad !== undefined) return taskLoad
  const run = loadTask($, check)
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

async function loadTask($: Dollar, check?: ReplayCheck): Promise<void> {
  try {
    const env = await surroundings($)
    const catalog = refreshTools($, true)
    env.serverTools = toolsOfServer
    heldRules = env.rules
    const h = holdOf(env.sessionId)
    env.made = madeOf(h, env)
    if (check ? env.transcriptPath !== check.path : h.loadState === 'done') return
    let readMain = false
    /** What calls seen run here carried, when the read-back holds them before the drain does: raised as the drain would. */
    const sends: Raised[] = []
    if (env.transcriptPath !== '' && (await $.fs.exists(env.transcriptPath).catch(() => false))) {
      const files = [env.transcriptPath, ...(await listSubagentTranscripts($, env.transcriptPath).catch(() => [] as string[]))]
      h.duringLoad ??= []
      // The engine installs its own context notes before the first tool call.
      await takeContextMemory($, true, env.startedAt ?? 0)
      const streams = files.map(path => loadFile($, path, path === env.transcriptPath, h, check))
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
        if (!replayed.has(call.use.id) && !(check && h.calls.has(call.use.id))) {
          replayed.add(call.use.id)
          await replayCall($, call, env, h, catalog, sends, check)
        }
        heads[first] = await streams[first]!.next()
      }
      const bytes = Number(heads[0]?.value)
      readMain = bytes > 0
      if (check) check.bytes = bytes
    }
    if (hold !== h) return
    for (const take of h.duringLoad ?? []) carried(h, take, liveIds.has(take.id) ? sends : undefined)
    delete h.duringLoad
    h.loadState = readMain ? 'done' : 'waitingForTranscript'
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

async function replayCall($: Dollar, entry: ReplayCall, env: Surroundings, h: Hold, catalog: Promise<void>, sends: Raised[], check?: ReplayCheck): Promise<void> {
  const { use, result, path } = entry
  try {
    const call: Call = { tool: use.tool, input: use.input, resultText: result.text }
    if (result.isError) call.isError = true
    if (use.tool.startsWith('mcp__')) call.isReadOnly = !result.isNotReadOnly
    const item: CallItem = {
      kind: 'call',
      call,
      id: use.id,
      agentId: use.agentId ?? entry.agent ?? (use.isSidechain ? 'sidechain' : undefined),
      cwd: Promise.resolve(use.cwd ?? result.cwd),
      at: use.at,
      endedAt: replayTime(entry),
      lane: path,
      startOrder: entry.startOrder,
      endOrder: entry.endOrder,
    }
    const take = await judgeCall(item, env, repoResolver($), realPaths($), CLASSIFIER, catalog)
    if (hold !== h) return
    holdTake(h, take, liveIds.has(use.id) ? sends : undefined)
    await noteCards($, h, use.id)
  } catch {
    if (check) check.incomplete = true
    await countError($, 'task.load.call')
  }
}

/** Keep one finished call per transcript in the merge, releasing result text as each call is judged. */
async function* loadFile($: Dollar, path: string, isMain: boolean, h: Hold, check?: ReplayCheck): AsyncGenerator<ReplayCall, number> {
  const pending = new Map<string, { use: ToolUseEvent; startOrder: number }>()
  const agent = isMain ? undefined : AGENT_FILE.exec(path)?.[1]
  let lastYield = Date.now()
  let order = 0
  const stats = { bytes: 0, lines: 0, skipped: 0 }
  for await (const line of transcriptLines($, path, stats, { chunkBytes: 64 * 1024 })) {
    if (hold !== h) break
    collectLabelValues([line], heldRules ?? RULES, h.labelValues)
    for (const event of parseLine(line)) {
      ++order
      if (event.kind === 'use') {
        if (!pending.has(event.id)) pending.set(event.id, { use: event, startOrder: order })
      } else {
        const use = pending.get(event.id)
        if (use === undefined) continue
        pending.delete(event.id)
        yield { path, agent, ...use, result: event, endOrder: order }
      }
    }
    if (Date.now() - lastYield >= LOAD_YIELD_MS) {
      await $.clock.now()
      lastYield = Date.now()
    }
  }
  if (check && stats.skipped) check.incomplete = true
  return stats.bytes
}

// ------------------------------------------------------------ notes the engine put in the context

/** The connector a note the engine loaded itself is taken through (the context, no call). */
const CONTEXT_CONNECTOR = 'Context'

/** How often the context's memory files are asked for again. */
const CONTEXT_MEMORY_MS = 5 * 60_000
let contextMemoryAt = 0

/**
 * The notes and instructions the engine loaded into the context (the
 * session's `memoryFiles` breakdown, estimated locally), each read and taken
 * as a Read of it would be, at full depth. Held once per session under an id
 * from the path's hash, never the path. At most every few minutes unless `force`.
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
      if (typeof file?.path !== 'string' || !isAbsolutePath(file.path)) continue
      const path = isWindowsPath(file.path) ? normalizePath(file.path) : file.path
      const memory = isAgentMemory(path, env.home, env.rules)
      if (!memory) {
        if (!isInstructionName(path)) continue
        await repos.resolve(path)
      }
      const instruction = isInstructionFile(path, ctx, env.rules)
      if (!memory && !instruction) continue
      const id = `ctx:${hashText(isWindowsPath(path) ? path.toLowerCase() : path)}`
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
        }
      }
      if (hold !== h) return
      if (holdTake(h, take)) changed = true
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

async function raiseAlerts($: Dollar, h: Hold, rules: Rules | undefined, sends: readonly Raised[], calls: readonly CallTake[] = []): Promise<void> {
  try {
    if (hold !== h || !isTurnSession(h.sessionId)) return
    const items = viewOfHold(h, rules).sources.flatMap(source => source.items)
    const reads: MemoryItem[] = items.filter(item => item.source !== 'shared' && item.level === 'high' && item.toolUseIds.some(id => liveIds.has(id)))
    const mask = h.labelValues.size ? labelMasker([], rules, h.labelValues) : undefined
    for (const call of calls) {
      for (const item of sharedNotes(call.items)) {
        if (item.level === 'high' && !isHeldNote(item)) reads.push(mask ? { ...item, title: mask(item.title) } : item)
      }
    }
    const raised: Raised[] = reads
      .sort((a, b) => (a.at ?? 0) - (b.at ?? 0) || byId(a.id, b.id))
      .map(item => ({ type: 'read', item }))
    if (sends.length > 0) {
      const byKey = new Map(items.map(item => [memoryKey(item), item] as const))
      for (const one of sends) raised.push({ ...one, item: byKey.get(memoryKey(one.item)) ?? one.item })
    }
    if (raised.length === 0) return
    const noted = noteAlerts(h.sessionId, raised, provider, (rules ?? RULES).policy)
    if (noted === 'error') await countError($, 'band.raise')
    else if (noted === 'changed') await redrawBand($)
  } catch {
    await countError($, 'band.raise')
  }
}

let turnSession: string | undefined

export function isTurnSession(sessionId: string): boolean {
  return turnSession === sessionId
}

export async function noteTurn($: Dollar): Promise<void> {
  try {
    turnSession = await $.session.id()
  } catch {
    await countError($, 'turn')
  }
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
    contextMemoryAt = 0
    startedAts.clear()
    connectedAt = 0
    serverTools.clear()
    taskLoad = undefined
    isLoadWanted = false
    turnSession = undefined
    liveIds.clear()
  },
}
