// The 30-day backfill: Claude Code's own transcripts, read back, judged by the
// same classifier and tracker as live calls, and folded into the 30-day
// aggregates. Each file's rows (metadata only) are cached by size and mtime, so a
// second scan reads only what changed. It never stores a result, a command's
// output or a message.

import type { EngineInterface, FsEntry } from 'claude-code'

import type { Access, Call } from './model'
import type { Rules } from './rules'
import type { ScanState } from '../types'
import { CLASSIFIER, RealPaths, RepoResolver, realPaths, repoResolver, resolveAround } from './capture'
import type { Classifier } from './capture'
import { emptyTracker, oncePerSession, track } from './session'
import { isWindowsPath } from './paths'
import { countError, homeOf, isMissing, kiteDir, saltOf, storedRow, setHistory, setScan, userRulesOf } from './store'
import { pruneAfterScan, removeWith } from './retention'
import { forEachLine, parseLine, readWhole } from './transcript'
import type { ToolResultEvent, ToolUseEvent } from './transcript'
import { accumulate, createHistoryAcc, snapshotHistory } from './view'

type Dollar = EngineInterface

export const WINDOW_MS = 30 * 24 * 60 * 60 * 1000
// Bumped whenever the classifier's answers change, so cached rows are judged again.
const INDEX_FORMAT = 'kite-index-6'
const PROGRESS_MS = 250
const HISTORY_MS = 1000
const YIELD_MS = 20

export type TranscriptFile = {
  path: string
  size: number
  mtimeMs: number
  /** The Claude Code project folder's name under projects/. */
  project: string
  /** The session the file belongs to: its main transcript's name. */
  session: string
  /** Set for a subagent's file: the agent id its name carries. */
  agentId?: string
}

type SessionGroup = {
  project: string
  session: string
  newest: number
  files: TranscriptFile[]
}

export type ScanOptions = {
  classifier?: Classifier
  /** Bytes per read (at most 4 MiB); tests use small chunks. */
  chunkBytes?: number
}

/** Home, salt, the rules stamp (it keys the cache) and CLAUDE_CONFIG_DIR. */
async function backfillSurroundings($: Dollar): Promise<{ home: string; salt: string; rules: Rules; rulesStamp: string; configDir?: string }> {
  const [home, salt, rules, configDir] = await Promise.all([homeOf($), saltOf($), userRulesOf($), $.env.get('CLAUDE_CONFIG_DIR')])
  return { home, salt, rules: rules.rules, rulesStamp: rules.stamp, ...(configDir ? { configDir } : {}) }
}

// ------------------------------------------------------------ finding them

/** Where Claude Code keeps transcripts: CLAUDE_CONFIG_DIR, else ~/.claude. */
function projectsRoot(home: string, configDir: string | undefined): string {
  const root = configDir !== undefined && configDir !== '' ? configDir : `${home}/.claude`
  return `${root.replace(/\/+$/, '')}/projects`
}

const AGENT_FILE = /^agent-(.+)\.jsonl$/

type ListFolder = (path: string) => Promise<FsEntry[]>

async function walkSubagents(list: ListFolder, dir: string, since: number, into: TranscriptFile[], base: Omit<TranscriptFile, 'path' | 'size' | 'mtimeMs' | 'agentId'>, depth: number): Promise<void> {
  if (depth > 8) return
  const entries = await list(dir)
  for (const entry of entries) {
    const path = `${dir}/${entry.name}`
    if (entry.kind === 'dir') {
      await walkSubagents(list, path, since, into, base, depth + 1)
    } else if (entry.kind === 'file' && entry.name.endsWith('.jsonl') && entry.mtimeMs >= since) {
      const agentId = AGENT_FILE.exec(entry.name)?.[1]
      into.push({ ...base, path, size: entry.size, mtimeMs: entry.mtimeMs, ...(agentId ? { agentId } : {}) })
    }
  }
}

/**
 * Every transcript changed since `since`: each project's <session>.jsonl and
 * everything under <session>/subagents/, grouped by session, newest first.
 */
async function listTranscripts($: Dollar, root: string, since: number, onError?: () => void): Promise<SessionGroup[]> {
  const groups = new Map<string, SessionGroup>()
  const list: ListFolder = path => $.fs.list(path).catch(error => {
    if (!isMissing(error)) onError?.()
    return []
  })
  const add = (file: TranscriptFile): void => {
    const key = `${file.project}/${file.session}`
    const group = groups.get(key) ?? { project: file.project, session: file.session, newest: 0, files: [] }
    group.files.push(file)
    group.newest = Math.max(group.newest, file.mtimeMs)
    groups.set(key, group)
  }
  const projects = await list(root)
  for (const project of projects) {
    if (project.kind !== 'dir') continue
    const dir = `${root}/${project.name}`
    const entries = await list(dir)
    for (const entry of entries) {
      if (entry.kind === 'file' && entry.name.endsWith('.jsonl')) {
        if (entry.mtimeMs < since) continue
        add({ path: `${dir}/${entry.name}`, size: entry.size, mtimeMs: entry.mtimeMs, project: project.name, session: entry.name.slice(0, -'.jsonl'.length) })
      } else if (entry.kind === 'dir') {
        const sub = `${dir}/${entry.name}/subagents`
        const found: TranscriptFile[] = []
        await walkSubagents(list, sub, since, found, { project: project.name, session: entry.name }, 0)
        found.forEach(add)
      }
    }
  }
  const out = [...groups.values()]
  for (const group of out) {
    // The main conversation first, then its agents by age.
    group.files.sort((a, b) => Number(a.agentId !== undefined) - Number(b.agentId !== undefined) || a.mtimeMs - b.mtimeMs)
  }
  return out.sort((a, b) => b.newest - a.newest)
}

// ------------------------------------------------------------ the cache

type IndexEntry = { v: string; size: number; mtimeMs: number; rows: Access[] }

// Index keys can be guessed from common paths or rules. Keep them distinct across installations.
async function cacheFingerprint(salt: string, field: 'path' | 'rules', text: string): Promise<string> {
  const data = new TextEncoder().encode(`${salt}\n${field}\n${text}`)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data))
  return [...digest.subarray(0, 20)].map(b => b.toString(16).padStart(2, '0')).join('')
}

async function readIndex($: Dollar, path: string, file: TranscriptFile, version: string, salt: string): Promise<Access[] | undefined> {
  if (!(await $.fs.exists(path).catch(() => false))) return undefined
  const entry = JSON.parse(await readWhole($, path)) as Partial<IndexEntry>
  if (entry.v !== version || entry.size !== file.size || entry.mtimeMs !== file.mtimeMs) return undefined
  return Array.isArray(entry.rows) ? entry.rows.map(row => storedRow(row, salt)) : undefined
}

async function writeIndex($: Dollar, path: string, file: TranscriptFile, version: string, rows: Access[]): Promise<void> {
  const entry: IndexEntry = { v: version, size: file.size, mtimeMs: file.mtimeMs, rows }
  await $.fs.write(path, JSON.stringify(entry))
}

// ------------------------------------------------------------ one file

type FileEnv = { home: string; salt: string; repos: RepoResolver; rules?: Rules; reals?: RealPaths }

/** What scanFile takes of `$`: files, and the clock it yields through. */
type ScanDollar = { fs: Dollar['fs']; clock: Pick<Dollar['clock'], 'now'> }

/**
 * Reads one transcript and judges its calls in the order their results
 * landed: tool_use blocks paired with tool_result blocks by id, each id
 * once. A use that never got its result is judged last, with no result.
 */
export async function scanFile($: ScanDollar, file: TranscriptFile, options: ScanOptions, env: FileEnv, onBytes?: (bytes: number) => void): Promise<Access[]> {
  const classifier = options.classifier ?? CLASSIFIER
  const pending = new Map<string, ToolUseEvent>()
  const seen = new Set<string>()
  const rows: Access[] = []
  let tracker = emptyTracker(file.session)
  let lastYield = Date.now()
  let failures = 0

  const judgeOne = async (use: ToolUseEvent, result: ToolResultEvent | undefined): Promise<void> => {
    const isMcp = use.tool.startsWith('mcp__')
    const call: Call = { tool: use.tool, input: use.input }
    if (result !== undefined) {
      call.resultText = result.text
      if (result.isError) call.isError = true
    }
    if (isMcp) call.isReadOnly = !(result?.isNotReadOnly ?? false)
    const cwd = use.cwd ?? result?.cwd ?? env.home
    const base = { cwd, home: env.home }
    try {
      const reals = env.reals
      const cwdRepo = await resolveAround(classifier.targetsOf(call, base, env.rules), cwd, env.repos, reals)
      const ctx = { ...base, ...(cwdRepo ? { cwdRepo } : {}), repoOf: (path: string) => env.repos.lookup(path), salt: env.salt }
      const judgement = await classifier.judge(call, reals ? { ...ctx, realOf: path => reals.lookup(path) } : ctx, env.rules)
      const agentId = use.agentId ?? file.agentId ?? (use.isSidechain ? 'sidechain' : undefined)
      const outcome = track(tracker, {
        id: use.id,
        at: use.at,
        agentId,
        flags: judgement.flags,
        color: judgement.color,
        ruleId: judgement.ruleId,
      })
      tracker = outcome.tracker
      const row: Access = {
        id: use.id,
        sessionId: use.sessionId ?? file.session,
        at: use.at,
        tool: use.tool,
        action: judgement.action,
        target: judgement.target,
        category: judgement.category,
        color: judgement.color,
        ruleId: outcome.ruleId,
        secretFingerprints: judgement.secretFingerprints,
        flags: judgement.flags,
        finalColor: outcome.finalColor,
        source: 'backfill',
        transcriptPath: file.path,
      }
      const bytes = judgement.bytes ?? (result === undefined ? undefined : new TextEncoder().encode(result.text).length)
      if (bytes !== undefined) row.bytes = bytes
      if (judgement.inputSecretFingerprints !== undefined && judgement.inputSecretFingerprints.length > 0) {
        row.inputSecretFingerprints = judgement.inputSecretFingerprints
      }
      if (agentId !== undefined) row.agentId = agentId
      if (outcome.completesCombo) row.completesCombo = true
      rows.push(row)
    } catch {
      failures++
    }
  }

  await forEachLine(
    $,
    file.path,
    async line => {
      for (const event of parseLine(line)) {
        if (event.kind === 'use') {
          if (!seen.has(event.id) && !pending.has(event.id)) pending.set(event.id, event)
        } else if (event.kind === 'result') {
          const use = pending.get(event.id)
          if (use === undefined) continue
          pending.delete(event.id)
          seen.add(event.id)
          await judgeOne(use, event)
        } else if (file.agentId === undefined && event.agentId === undefined && !event.isSidechain && !seen.has(event.id)) {
          seen.add(event.id)
          rows.push({
            id: event.id,
            sessionId: event.sessionId ?? file.session,
            at: event.at,
            tool: 'UserPrompt',
            action: 'other',
            target: 'you',
            category: 'user',
            color: 'green',
            finalColor: 'green',
            ruleId: 'user.message',
            secretFingerprints: [],
            flags: { isPrivate: false, isExternal: false, isOutbound: false },
            bytes: event.bytes,
            source: 'backfill',
            transcriptPath: file.path,
          })
        }
      }
      // Hand the environment back now and then: a host round trip.
      if (Date.now() - lastYield >= YIELD_MS) {
        await $.clock.now()
        lastYield = Date.now()
      }
    },
    { size: file.size, chunkBytes: options.chunkBytes, onChunk: bytes => onBytes?.(bytes) },
  )
  for (const use of pending.values()) {
    seen.add(use.id)
    await judgeOne(use, undefined)
  }
  scanFailures += failures
  return rows
}

/** Calls the classifier threw on, across scanFile runs; the scan counts them. */
let scanFailures = 0

// ------------------------------------------------------------ the scan

let active: Promise<void> | undefined

export function isScanning(): boolean {
  return active !== undefined
}

/**
 * Asks for a scan: started from a timer, off the asking hook's own time,
 * unless one is running.
 */
export function requestScan($: Dollar): void {
  if (active !== undefined) return
  $.clock.after(0, () => {
    void startBackfill($).catch(() => countError($, 'backfill'))
  })
}

/** Runs the backfill unless one is running; resolves when it ends. */
function startBackfill($: Dollar, options: ScanOptions = {}): Promise<void> {
  if (active) return active
  const run = runBackfill($, options)
  active = run
  run
    .finally(() => {
      if (active === run) active = undefined
    })
    .catch(() => undefined)
  return run
}

async function runBackfill($: Dollar, options: ScanOptions): Promise<void> {
  const startedAt = await $.clock.now()
  let scan: ScanState = { status: 'running', startedAt, filesTotal: 0, filesDone: 0, filesCached: 0, bytesTotal: 0, bytesDone: 0, rows: 0, rowsPerSec: 0 }
  await setScan($, scan)
  try {
    const env = await backfillSurroundings($)
    const since = startedAt - WINDOW_MS
    let listErrors = 0
    const groups = await listTranscripts($, projectsRoot(env.home, env.configDir), since, () => { listErrors++ })
    if (listErrors) await countError($, 'backfill.list', listErrors)
    const files = groups.flatMap(group => group.files)
    scan = { ...scan, filesTotal: files.length, bytesTotal: files.reduce((sum, file) => sum + file.size, 0) }
    await setScan($, scan)

    const rulesKey = env.rulesStamp === 'none' ? 'none' : await cacheFingerprint(env.salt, 'rules', env.rulesStamp)
    const version = isWindowsPath(env.home) ? `${INDEX_FORMAT}:win:${rulesKey}` : `${INDEX_FORMAT}:${rulesKey}`
    const repos = repoResolver($)
    const acc = createHistoryAcc(since, startedAt)
    const usedIndex = new Set<string>()
    const seenIds = new Set<string>()
    let parsedRows = 0
    let parsedMs = 0
    let lastProgress = 0
    let lastHistory = Date.now()

    const progress = async (force: boolean): Promise<void> => {
      const now = Date.now()
      if (!force && now - lastProgress < PROGRESS_MS) return
      lastProgress = now
      const rowsPerSec = parsedMs > 0 ? Math.round((parsedRows * 1000) / parsedMs) : 0
      scan = { ...scan, rowsPerSec }
      await setScan($, scan)
    }

    for (const group of groups) {
      const groupRows: Access[] = []
      for (const file of group.files) {
        const bytesBefore = scan.bytesDone
        try {
          const key = await cacheFingerprint(env.salt, 'path', file.path)
          const cachePath = `${kiteDir(env.home)}/index/${key}.json`
          usedIndex.add(`${key}.json`)
          const cached = await readIndex($, cachePath, file, version, env.salt).catch(() => {
            void countError($, 'backfill.index')
            return undefined
          })
          if (cached !== undefined) {
            groupRows.push(...cached)
            scan = { ...scan, filesCached: scan.filesCached + 1 }
          } else {
            const began = Date.now()
            const rows = await scanFile($, file, options, { home: env.home, salt: env.salt, repos, rules: env.rules, reals: realPaths($) }, bytes => {
              scan = { ...scan, bytesDone: bytesBefore + bytes }
              void progress(false)
            })
            parsedMs += Date.now() - began
            parsedRows += rows.length
            // Tallied as a cached file's rows are, so one file read in two transcripts counts once.
            const safe = rows.map(row => storedRow(row, env.salt))
            groupRows.push(...safe)
            await writeIndex($, cachePath, file, version, safe).catch(() => countError($, 'backfill.index'))
          }
        } catch {
          await countError($, 'backfill.file')
        }
        scan = { ...scan, filesDone: scan.filesDone + 1, bytesDone: bytesBefore + file.size }
        await progress(false)
      }
      const fresh = groupRows.filter(row => {
        if (seenIds.has(row.id)) return false
        seenIds.add(row.id)
        return true
      })
      accumulate(acc, oncePerSession(fresh), { project: group.project, files: group.files.length })
      scan = { ...scan, rows: scan.rows + fresh.length }
      if (Date.now() - lastHistory > HISTORY_MS) {
        lastHistory = Date.now()
        await setHistory($, snapshotHistory(acc))
      }
    }
    if (scanFailures > 0) await countError($, 'backfill.classify', scanFailures)
    scanFailures = 0
    acc.until = await $.clock.now()
    await setHistory($, snapshotHistory(acc))
    await progress(true)
    scan = { ...scan, status: 'done', finishedAt: await $.clock.now() }
    await setScan($, scan)
    // A listing that failed leaves the used set short; keep the index until a full scan.
    if (listErrors === 0) {
      const errors = await pruneAfterScan($, env.home, scan.finishedAt ?? startedAt, usedIndex, removeWith($))
      if (errors) await countError($, 'backfill.retention', errors)
    }
  } catch {
    await countError($, 'backfill')
    scan = { ...scan, status: 'failed', finishedAt: await $.clock.now().catch(() => Date.now()) }
    await setScan($, scan).catch(() => undefined)
  }
}
