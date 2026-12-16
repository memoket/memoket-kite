import type { TaskMeta } from '../../types'
import { observation } from './capture'
import { HOME, NOW, PROJECT, REPO } from './transcripts'
import type { FakeFile } from './transcripts'

export const SESSION = 'task-session-0001'
export const LIVE = `${HOME}/.claude/projects/${PROJECT}/${SESSION}.jsonl`

export function toBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}

/** The `$` the load takes, from memory: files, the session, the clock, state, the tool list. */
export function fakeDollar(files: Record<string, FakeFile>, listTools?: () => Promise<{ name: string; description: string; mcp: boolean }[]>) {
  const task = observation<TaskMeta>()
  const w = { held: new Map(Object.entries(files)) }
  const state = new Map<string, { value: unknown; version: number }>()
  const keyOf = (ref: { plugin: string; key: string; id?: string }): string => `${ref.plugin}/${ref.key}/${ref.id ?? ''}`
  const bytes = (path: string): Uint8Array => {
    const file = w.held.get(path)
    if (file === undefined) throw new Error(`ENOENT: ${path}`)
    return new TextEncoder().encode(file.text)
  }
  const isDir = (path: string): boolean => [...w.held.keys()].some(key => key.startsWith(`${path.replace(/\/+$/, '')}/`))
  const $ = {
    fs: {
      read: async (path: string, options?: { as?: string; offset?: number; length?: number }) => {
        const all = bytes(path)
        const start = options?.offset ?? 0
        const part = all.subarray(start, options?.length === undefined ? all.length : start + options.length)
        return options?.as === 'bytes' ? { base64: toBase64(part) } : new TextDecoder().decode(part)
      },
      write: async (path: string, text: string) => {
        w.held.set(path, { text, mtimeMs: NOW })
      },
      stat: async (path: string, options?: { resolve?: boolean }) => {
        const file = w.held.get(path)
        if (file) return { kind: 'file', size: bytes(path).length, mtimeMs: file.mtimeMs, isLink: false, ...(options?.resolve ? { realPath: path } : {}) }
        if (isDir(path)) return { kind: 'dir', size: 0, mtimeMs: 0, isLink: false, ...(options?.resolve ? { realPath: path } : {}) }
        throw new Error(`ENOENT: ${path}`)
      },
      list: async (dir: string) => {
        const prefix = `${dir.replace(/\/+$/, '')}/`
        const out = new Map<string, { name: string; kind: 'file' | 'dir'; size: number; mtimeMs: number; isLink: boolean }>()
        for (const path of w.held.keys()) {
          if (!path.startsWith(prefix)) continue
          const rest = path.slice(prefix.length)
          const cut = rest.indexOf('/')
          out.set(cut < 0 ? rest : rest.slice(0, cut), { name: cut < 0 ? rest : rest.slice(0, cut), kind: cut < 0 ? 'file' : 'dir', size: 0, mtimeMs: NOW, isLink: false })
        }
        return [...out.values()]
      },
      exists: async (path: string) => (path.endsWith('/.git') ? path === `${REPO}/.git` : w.held.has(path) || isDir(path)),
    },
    session: {
      id: async () => SESSION,
      info: async () => ({ transcriptPath: LIVE, platform: 'linux', isHosted: false }),
      cwd: async () => REPO,
    },
    env: { get: async (name: string) => (name === 'HOME' ? HOME : undefined) },
    clock: { now: async () => NOW, after: (_ms: number, fn: () => void) => (void Promise.resolve().then(fn), { cancel: () => undefined }) },
    tool: {
      list: listTools ?? (async () => [
        { name: 'mcp__memoket__list_conversations', description: '', mcp: true },
        { name: 'mcp__claude_ai_Gmail__search_threads', description: '', mcp: true },
        { name: 'Read', description: '', mcp: false },
      ]),
    },
    state: {
      get: async (ref: { plugin: string; key: string; id?: string }) => state.get(keyOf(ref)) ?? { value: undefined, version: 0 },
      set: async (ref: { plugin: string; key: string; id?: string }, value: unknown, options?: { ifVersion?: number }) => {
        const held = state.get(keyOf(ref)) ?? { value: undefined, version: 0 }
        if (options?.ifVersion !== undefined && options.ifVersion !== held.version) return { isSet: false, version: held.version }
        state.set(keyOf(ref), { value, version: held.version + 1 })
        if (ref.key === 'task') task.publish((value as { value: TaskMeta }).value)
        return { isSet: true, version: held.version + 1 }
      },
    },
  }
  return { $: $ as never, held: w.held, state, waitForTask: task.waitFor }
}
