// Keeps the Console's files to what the 30-day view still uses: after a
// completed full scan, at most once a day, index entries the scan did not use
// are removed, and so are the session journals earlier versions wrote, which
// nothing reads. The host's file API cannot delete, so this runs `/bin/rm` on
// paths checked to resolve inside the Console's own folders.

import type { EngineInterface, FsEntry } from 'claude-code'

import { isMissing, kiteDir } from './store'

const DAY_MS = 24 * 60 * 60 * 1000
type Folder = 'sessions' | 'index'
type Dollar = Pick<EngineInterface, 'fs' | 'store'>
export type Remove = (paths: string[]) => Promise<void>
const REMOVE_BATCH = 100

// Only names a Console writer produced are candidates, so a file someone put
// beside them is never removed. The index is keyed by 40 hex digits in every
// version; a journal was named by its session id with other characters made `_`.
const INDEX_NAME = /^[0-9a-f]{40}\.json$/
const JOURNAL_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,128}\.jsonl$/

/** Removes files with the system's `rm`, in batches; `--` keeps a name from reading as an option. */
export function removeWith($: Pick<EngineInterface, 'process'>): Remove {
  return async paths => {
    for (let at = 0; at < paths.length; at += REMOVE_BATCH) {
      const ran = await $.process.run(['/bin/rm', '-f', '--', ...paths.slice(at, at + REMOVE_BATCH)], { timeoutMs: 10_000 })
      if (ran.exitCode !== 0) throw new Error('rm failed')
    }
  }
}

function isRemovable(folder: Folder, entry: Pick<FsEntry, 'name' | 'kind' | 'isLink'>, usedIndex: ReadonlySet<string>): boolean {
  if (entry.kind !== 'file' || entry.isLink) return false
  if (folder === 'index') return INDEX_NAME.test(entry.name) && !usedIndex.has(entry.name)
  return JOURNAL_NAME.test(entry.name)
}

// Every entry must resolve inside the Console folder as it really is, so a
// linked folder or file below it can never point the removal elsewhere.
function samePath(resolved: string | undefined, expected: string): boolean {
  return resolved?.replace(/\\/g, '/') === expected.replace(/\\/g, '/')
}

async function removableIn($: Dollar, home: string, realRoot: string, folder: Folder, usedIndex: ReadonlySet<string>, found: string[]): Promise<number> {
  let errors = 0
  const dir = `${kiteDir(home)}/${folder}`
  const expected = `${realRoot}/${folder}`
  try {
    const stat = await $.fs.stat(dir, { resolve: true })
    if (stat.isLink || stat.kind !== 'dir' || !samePath(stat.realPath, expected)) return 1
    for (const entry of await $.fs.list(dir)) {
      if (!isRemovable(folder, entry, usedIndex)) continue
      const path = `${dir}/${entry.name}`
      try {
        const current = await $.fs.stat(path, { resolve: true })
        if (samePath(current.realPath, `${expected}/${entry.name}`) && isRemovable(folder, { name: entry.name, ...current }, usedIndex)) {
          found.push(path)
        }
      } catch (error) {
        if (!isMissing(error)) errors++
      }
    }
  } catch (error) {
    if (!isMissing(error)) errors++
  }
  return errors
}

/**
 * Runs once a completed full scan knows every index entry it used. Returns the
 * failures caught; the day is spent only by a run without one, so a failed
 * run is tried again at the next scan.
 */
export async function pruneAfterScan($: Dollar, home: string, now: number, usedIndex: ReadonlySet<string>, remove: Remove): Promise<number> {
  try {
    const last = await $.store.get('retentionAt')
    if (typeof last === 'number' && now - last < DAY_MS) return 0
    const { realPath } = await $.fs.stat(kiteDir(home), { resolve: true })
    if (!realPath) return 1
    const found: string[] = []
    const errors = await removableIn($, home, realPath, 'sessions', usedIndex, found) + await removableIn($, home, realPath, 'index', usedIndex, found)
    if (found.length) await remove(found)
    if (errors === 0) await $.store.set('retentionAt', now)
    return errors
  } catch {
    return 1
  }
}
