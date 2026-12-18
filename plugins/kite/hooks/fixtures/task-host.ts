import type { EngineInterface } from 'claude-code'
import { HOME, type FakeFile } from './transcripts'

export function fakeDollar(files: Record<string, FakeFile>) {
  const held = new Map(Object.entries(files))
  const file = (path: string) => {
    const entry = held.get(path)
    if (!entry) throw new Error('ENOENT')
    return entry
  }
  const $ = {
    fs: {
      read: async (path: string, options?: { as?: string }) =>
        options?.as === 'bytes' ? { base64: btoa(file(path).text) } : file(path).text,
      stat: async (path: string) => ({ kind: 'file', size: file(path).text.length, mtimeMs: file(path).mtimeMs }),
      exists: async (path: string) => held.has(path),
    },
    session: { info: async () => ({ platform: 'linux' }) },
    env: { get: async (name: string) => name === 'HOME' ? HOME : undefined },
    clock: {},
  }
  return { $: $ as unknown as EngineInterface, held }
}
