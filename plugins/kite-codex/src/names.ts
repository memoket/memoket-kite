import { open, readFile, stat, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { isRecord } from './record'

// Codex keeps a thread's name apart from its history: a name the person or
// Codex gave it goes to an append-only index, and an imported session's title
// to the import ledger. The sidebar shows the newest of these.
const INDEX = 'session_index.jsonl'
const LEDGER = 'external_agent_session_imports.json'
// The append-only index is read from the end, one bounded chunk at a time. The import ledger is one JSON document.
const CHUNK_BYTES = 1024 * 1024
const RECHECK_MS = 2000
// The bytes before the last line break a look read: the next look finds them unchanged only after an append.
const EDGE_BYTES = 256

/** What one look at the index found, kept so that a look after an append reads only the rows it added. */
type IndexLook = {
  ino: number
  /** Where the last line break the look read ends: every byte before it is part of a whole row. */
  end: number
  edge: Buffer
  /** The name the newest of those whole rows gives the thread, '' when that row clears it. */
  rows?: string
  /** The thread's name, also from a last row Codex has not ended with a line break. */
  value?: string
}

/** The lines in the index from `from` to `size`, newest first, with one chunk and one line in memory at a time. */
async function* linesBackward(file: FileHandle, size: number, from: number): AsyncGenerator<Buffer> {
  let end = size
  // The start of a line whose beginning lies in an earlier chunk.
  let rest = Buffer.alloc(0)
  while (end > from) {
    const start = Math.max(from, end - CHUNK_BYTES)
    const chunk = Buffer.alloc(end - start)
    if ((await file.read(chunk, 0, chunk.length, start)).bytesRead !== chunk.length) throw new Error('Index shrank while read')
    let text = Buffer.concat([chunk, rest])
    for (let lf = text.lastIndexOf(10); lf >= 0; lf = text.lastIndexOf(10)) {
      yield text.subarray(lf + 1)
      text = text.subarray(0, lf)
    }
    rest = Buffer.from(text)
    end = start
  }
  yield rest
}

/** The name one index row gives `thread`: undefined when the row is not its entry, '' when the entry clears the name. */
function entryName(line: Buffer, thread: string): string | undefined {
  const text = line.toString('utf8')
  if (!text.toLowerCase().includes(thread)) return undefined
  try {
    const entry: unknown = JSON.parse(text)
    if (!isRecord(entry) || typeof entry.id !== 'string' || entry.id.toLowerCase() !== thread) return undefined
    return typeof entry.thread_name === 'string' ? entry.thread_name.trim() : ''
  } catch {
    // A line being written is read again at the next look.
    return undefined
  }
}

async function sameBytes(file: FileHandle, expected: Buffer, position: number): Promise<boolean> {
  const probe = Buffer.alloc(expected.length)
  return (await file.read(probe, 0, probe.length, position)).bytesRead === probe.length && expected.equals(probe)
}

/** The newest name the index holds for `thread`, reading only the rows added since `before` when the index grew by an append. */
async function lookAtIndex(path: string, ino: number, size: number, thread: string, before?: IndexLook): Promise<IndexLook> {
  const file = await open(path, 'r')
  try {
    // An append leaves every byte before the last line break the previous look read as it was.
    const appended = before !== undefined && before.ino === ino && size >= before.end
      && await sameBytes(file, before.edge, before.end - before.edge.length) ? before : undefined
    const from = appended?.end ?? 0
    let rows = appended?.rows
    let end = from
    let last: string | undefined
    let first = true
    for await (const line of linesBackward(file, size, from)) {
      if (first) {
        // What follows the last line break is a row still being written, or one Codex left without a break.
        first = false
        end = size - line.length
        last = entryName(line, thread)
        continue
      }
      const name = entryName(line, thread)
      if (name !== undefined) {
        rows = name
        break
      }
    }
    const edge = Buffer.alloc(Math.min(EDGE_BYTES, end))
    if ((await file.read(edge, 0, edge.length, end - edge.length)).bytesRead !== edge.length) throw new Error('Index shrank while read')
    return { ino, end, edge, rows, value: (last ?? rows) || undefined }
  } finally {
    await file.close()
  }
}

/** The title the import ledger gave `thread`, when Codex imported it. */
function importedTitle(text: string, thread: string): string | undefined {
  try {
    const ledger: unknown = JSON.parse(text)
    const records = isRecord(ledger) && Array.isArray(ledger.records) ? ledger.records : []
    const own = records.filter(one => isRecord(one) && typeof one.imported_thread_id === 'string' && one.imported_thread_id.toLowerCase() === thread)
    const title = own.map(one => (isRecord(one) && typeof one.title === 'string' ? one.title.trim() : '')).filter(Boolean).at(-1)
    // Codex can cut a first-message title in the middle of a credential. Use the full prompt instead.
    return title && !/(?:\.\.\.|…)$/u.test(title) ? title : undefined
  } catch {
    return undefined
  }
}

/** One thread's name as Codex shows it, read again only when one of its files changed. */
export class ThreadName {
  private readonly thread: string
  private files = new Map<string, { stamp: string; value?: string; index?: IndexLook }>()
  private nextLook = 0

  constructor(private readonly codexHome: string, thread: string) {
    this.thread = thread.toLowerCase()
  }

  async read(now = Date.now()): Promise<string | undefined> {
    if (now >= this.nextLook) {
      this.nextLook = now + RECHECK_MS
      await Promise.all([INDEX, LEDGER].map(async name => {
        const path = join(this.codexHome, name)
        const info = await stat(path).catch(() => undefined)
        if (!info?.isFile()) {
          this.files.delete(name)
          return
        }
        const stamp = `${info.ino}/${info.size}/${info.mtimeMs}`
        const known = this.files.get(name)
        if (stamp === known?.stamp) return
        if (name === INDEX) {
          const index = await lookAtIndex(path, info.ino, info.size, this.thread, known?.index).catch(() => undefined)
          this.files.set(name, { stamp, value: index?.value, index })
        } else {
          this.files.set(name, { stamp, value: importedTitle(await readFile(path, 'utf8').catch(() => ''), this.thread) })
        }
      }))
    }
    return this.files.get(INDEX)?.value ?? this.files.get(LEDGER)?.value
  }
}
