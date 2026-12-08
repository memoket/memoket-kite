import { createHash } from 'node:crypto'
import { lstatSync, readdirSync, realpathSync, rmdirSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs'
import { dirname, isAbsolute, join, sep } from 'node:path'

const DAY_MS = 86_400_000
/** How long a thread's bookkeeping outlives the newest file a hook wrote there. */
export const RETENTION_MS = 60 * DAY_MS
const threadName = /^thread-[a-f0-9]{64}$/
const dailyClaim = /^retention-(\d+)$/
const startMarker = /^start-[0-9a-f]{32}$/
// Detached hooks arrive in either order, so a pre hook that lands after its own post hook leaves a start
// marker no hook reads. An hour outlasts Codex's ten-minute default hook timeout and an ordinary tool call;
// a call still running after that is judged from its end, as when its pre hook comes late.
const START_MARKER_MS = 3_600_000

/** The folder name for one thread's bookkeeping. It does not reveal the thread id. */
export const threadFolder = (session: string) => 'thread-' + createHash('sha256').update(session).digest('hex')

const identity = (path: string) => lstatSync(path, { bigint: true })

function sameDirectory(a: BigIntStats, b: BigIntStats): boolean {
  return a.isDirectory() && b.isDirectory() && a.dev === b.dev && a.ino === b.ino
}

function claimDay(root: string, rootId: BigIntStats, day: number, now: number): boolean {
  // Yesterday's claim can still be less than 24 hours old just after midnight.
  try {
    const previous = lstatSync(join(root, 'retention-' + (day - 1)))
    if (!previous.isFile() || now - previous.mtimeMs < DAY_MS) return false
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  // A data folder replaced by a link since it was resolved must not receive the claim.
  if (!sameDirectory(identity(root), rootId)) return false
  try {
    writeFileSync(join(root, 'retention-' + day), '', { flag: 'wx', mode: 0o600 })
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    return false
  }
}

/** Hook receipts form a flat directory of regular files. Leave any other layout alone. */
function staleFiles(dir: string, cutoff: number): string[] | undefined {
  const names = readdirSync(dir)
  if (!names.length && lstatSync(dir).mtimeMs >= cutoff) return
  for (const name of names) {
    const file = lstatSync(join(dir, name))
    if (!file.isFile() || file.mtimeMs >= cutoff) return
  }
  return names
}

function pruneOthers(root: string, rootId: BigIntStats, active: string, now: number) {
  const day = Math.floor(now / DAY_MS)
  if (!lstatSync(join(root, active)).isDirectory() || !claimDay(root, rootId, day, now)) return
  const cutoff = now - RETENTION_MS
  const expired = new Map<string, BigIntStats>()
  const names = readdirSync(root)
  for (const name of names) {
    if (name === active || !threadName.test(name)) continue
    const dir = identity(join(root, name))
    if (dir.isDirectory() && staleFiles(join(root, name), cutoff)) expired.set(name, dir)
  }
  // Finish the scan first, then check again for hooks that wrote in the meantime.
  for (const [name, dir] of expired) {
    const path = join(root, name)
    // A folder replaced by a link since the scan would lead a removal outside the data folder.
    const unchanged = () => sameDirectory(identity(root), rootId) && sameDirectory(identity(path), dir)
    const files = unchanged() ? staleFiles(path, cutoff) : undefined
    if (!files) continue
    let removed = true
    for (const file of files) {
      if (!unchanged()) { removed = false; break }
      unlinkSync(join(path, file))
    }
    if (removed && unchanged()) rmdirSync(path)
  }
  for (const name of names) {
    const claim = dailyClaim.exec(name)
    if (claim && Number(claim[1]) < day && sameDirectory(identity(root), rootId) && lstatSync(join(root, name)).isFile()) unlinkSync(join(root, name))
  }
  expireStarts(root, rootId, names, now)
}

/** Removes start markers older than the window from every thread folder still there, the active one included. */
function expireStarts(root: string, rootId: BigIntStats, names: string[], now: number) {
  for (const name of names) {
    if (!threadName.test(name)) continue
    const path = join(root, name)
    const dir = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    if (!dir?.isDirectory()) continue
    // A folder replaced by a link since the scan would lead a removal outside the data folder.
    const unchanged = () => sameDirectory(identity(root), rootId) && sameDirectory(identity(path), dir)
    for (const file of readdirSync(path)) {
      if (!startMarker.test(file)) continue
      try {
        const info = lstatSync(join(path, file))
        if (info.isFile() && now - info.mtimeMs >= START_MARKER_MS && unchanged()) unlinkSync(join(path, file))
      } catch (error) {
        // A post hook took this marker meanwhile.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
  }
}

export function pruneThreads(base: string | undefined, current: unknown, pluginRoot?: string, now = Date.now()): void {
  if (!base || !isAbsolute(base) || typeof current !== 'string' || !current) return
  try {
    // The observer writes through links in the configured path, so retention resolves them the same way.
    const root = realpathSync.native(base)
    if (root === dirname(root)) return
    if (pluginRoot) {
      const plugin = realpathSync.native(pluginRoot)
      if (root === plugin || root.startsWith(plugin + sep)) return
    }
    const rootId = identity(root)
    if (!rootId.isDirectory()) return
    pruneOthers(root, rootId, threadFolder(current), now)
  } catch {
    // A missing, busy or unreadable directory can wait until another hook's daily scan.
  }
}
