import { execFile } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { isWindowsExecutable } from '../../kite/hooks/paths'
import { isRecord } from './record'

// `kite handoff to-claude` prints only these; anything else becomes the last one.
const ERRORS = [
  'Claude Code did not open. Install Claude Code and try again.',
  'Codex did not find this session. Check the conversation and try again.',
  'Codex is not installed. Install the Codex app or CLI and try again.',
  'Codex timed out. Try again.',
  'Codex did not answer. Try again.',
]
const RUN_MS = 60_000
const LOOK_MS = 5_000

const OPENED = 'Opened in Claude Code'
export const OPENING = 'Opening Claude Code'

export type ClaudeLine = { state: 'running' | 'done' | 'error'; text: string }

/** Node cannot run a Windows batch file without a shell. */
export function runnableKite(kite: string, windows = process.platform === 'win32'): boolean {
  return windows ? isWindowsExecutable(kite, 'native') : isAbsolute(kite)
}

/** The `kite` executable `kite setup` recorded in kite.json, when both are there. */
async function kiteCommand(folder: string | undefined): Promise<string | undefined> {
  if (folder === undefined) return undefined
  try {
    const json: unknown = JSON.parse(await readFile(join(folder, 'kite.json'), 'utf8'))
    const kite = isRecord(json) ? json.kite : undefined
    if (typeof kite !== 'string' || !runnableKite(kite)) return undefined
    return (await stat(kite)).isFile() ? kite : undefined
  } catch {
    return undefined
  }
}

/** Looks for kite.json at most every LOOK_MS: the pane polls every second. */
export class KiteCommand {
  private value: Promise<string | undefined> | undefined
  private lookedAt = 0
  constructor(private readonly folder: string | undefined) {}

  read(now = Date.now()): Promise<string | undefined> {
    if (this.value === undefined || now - this.lookedAt >= LOOK_MS) {
      this.lookedAt = now
      this.value = kiteCommand(this.folder)
    }
    return this.value
  }
}

/** The fixed line for how `kite handoff to-claude` ended. Host diagnostics never reach the pane. */
function claudeEnd(exitCode: number | null, stdout: string, stderr: string): ClaudeLine {
  if (exitCode === 0) {
    try {
      const out: unknown = JSON.parse(stdout)
      if (isRecord(out) && out.opened === true) return { state: 'done', text: OPENED }
    } catch {
      // An answer that is not complete JSON did not say Claude Code opened.
    }
    return { state: 'error', text: ERRORS[0]! }
  }
  const said = stderr.trim().replace(/^kite: /, '')
  return { state: 'error', text: ERRORS.find(message => message === said) ?? ERRORS.at(-1)! }
}

/** Runs `kite handoff to-claude THREAD --json`; resolves to the line the pane shows. */
export function openInClaude(kite: string, thread: string): Promise<ClaudeLine> {
  return new Promise(resolve => {
    execFile(kite, ['handoff', 'to-claude', thread, '--json'], { timeout: RUN_MS, encoding: 'utf8' }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof error.code === 'number' ? error.code : null
      resolve(claudeEnd(code, stdout, stderr))
    })
  })
}
