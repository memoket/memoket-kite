import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { memoryItems } from '../../kite/hooks/items'
import { displayClasses, kiteHomeFrom } from '../../kite/hooks/labels'
import { writeResult } from '../../kite/hooks/writes'
import { hookCall } from './adapter'
import { memoryNotice, writeNotice } from './notices'

const MAX_RECORD_BYTES = 16 * 1024 * 1024
const MAX_MARKERS = 512

function noteClasses() {
  const home = kiteHomeFrom(process.env.KITE_HOME, homedir())
  if (!home) return
  try {
    const path = join(home, 'policy.json')
    if (!statSync(path).isFile()) return
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path))
    return displayClasses(JSON.parse(text))
  } catch { return }
}

function trimMarkers(dir: string, current: string): void {
  const names = readdirSync(dir).filter(name => name !== current && /^notice-[a-f0-9]{64}$/.test(name))
  if (names.length < MAX_MARKERS) return
  const markers = names.flatMap(name => {
    const path = join(dir, name)
    const info = lstatSync(path, { throwIfNoEntry: false })
    return info?.isFile() && info.size === 0 ? [{ path, at: info.mtimeMs }] : []
  })
  markers.sort((a, b) => b.at - a.at)
  for (const marker of markers.slice(MAX_MARKERS / 2)) unlinkSync(marker.path)
}

function duplicate(session: string, id: string): boolean {
  const data = process.env.PLUGIN_DATA
  if (!data || !isAbsolute(data)) return false
  try {
    const plugin = realpathSync(fileURLToPath(new URL('../', import.meta.url)))
    let parent = resolve(data)
    while (parent !== dirname(parent) && !lstatSync(parent, { throwIfNoEntry: false })) parent = dirname(parent)
    const existing = realpathSync(parent)
    if (existing === plugin || existing.startsWith(plugin + sep)) return false
    mkdirSync(data, { recursive: true, mode: 0o700 })
    const dir = realpathSync(data)
    if (dir === dirname(dir) || dir === plugin || dir.startsWith(plugin + sep)) return false
    const key = createHash('sha256').update(JSON.stringify([session, id])).digest('hex')
    const name = 'notice-' + key
    try {
      writeFileSync(join(dir, name), '', { flag: 'wx', mode: 0o600 })
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EEXIST'
    }
    trimMarkers(dir, name)
  } catch { return false }
  return false
}

async function notice(): Promise<string | undefined> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of process.stdin) {
    bytes += chunk.length
    if (bytes <= MAX_RECORD_BYTES) chunks.push(chunk)
  }
  if (bytes > MAX_RECORD_BYTES) return
  const event = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
  const call = hookCall(event)
  if (!call || duplicate(call.session, call.id)) return
  if (call.op !== 'read') {
    if (call.failed) return 'KITE: Call failed.'
    return writeNotice(writeResult(call.tool, call.text))
  }
  if (call.failed) return 'KITE: Call failed. No notes returned.'
  return memoryNotice(call.text ? memoryItems(call.tool, call.text, undefined, noteClasses()) : [])
}

process.stdout.on('error', () => {})
const message = await notice().catch(() => undefined)
if (message) process.stdout.write(JSON.stringify({ systemMessage: message }) + '\n')
