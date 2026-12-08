import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { parse } from 'smol-toml'
import { record as table, type Fields } from './record'

// Codex keeps the person's trust of each plugin hook in config.toml, keyed
// `<plugin>@<marketplace>:<hooks file>:<event>:<group>:<index>`.
const OWN_HOOK = /^(kite@[^:]+):hooks\/hooks\.json:([a-z_]+:\d+:\d+)$/
// Only the tool hooks raise alerts. The others keep bookkeeping.
const ALERT_EVENTS = { PreToolUse: 'pre_tool_use', PostToolUse: 'post_tool_use' }

/**
 * `changedAt`: the earliest time this reader knows the state held. A change it saw sets the
 * time of the change; trust already in place when it first looked began then at the latest.
 */
export type HookTrust = { trusted: boolean; changedAt: number }

const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
  : value !== null && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical((value as Fields)[key])]))
    : value

/**
 * The hash Codex records when a person trusts one command hook: the declaration
 * with its defaults filled in, the command for this platform, placeholders as written.
 * Codex runs a hook only while the recorded hash is this one.
 */
export function declarationHash(event: string, group: Fields, handler: Fields, windows = process.platform === 'win32'): string {
  const command = windows && typeof handler.commandWindows === 'string' ? handler.commandWindows : handler.command
  const identity = {
    event_name: event,
    ...(typeof group.matcher === 'string' ? { matcher: group.matcher } : {}),
    hooks: [{
      type: 'command', command, timeout: Math.max(1, typeof handler.timeout === 'number' ? handler.timeout : 600), async: handler.async === true,
      ...(typeof handler.statusMessage === 'string' ? { statusMessage: handler.statusMessage } : {}),
    }],
  }
  return 'sha256:' + createHash('sha256').update(JSON.stringify(canonical(identity))).digest('hex')
}

/** Each alert hook this plugin declares, as `<event>:<group>:<index>`, with the hash its trust must carry. */
export function alertHooks(declared: unknown): Map<string, string> {
  const hooks = table(table(declared).hooks)
  const expected = new Map<string, string>()
  for (const [event, label] of Object.entries(ALERT_EVENTS)) {
    const groups = Array.isArray(hooks[event]) ? hooks[event] : []
    groups.forEach((group, g) => {
      const handlers = table(group).hooks
      if (Array.isArray(handlers)) handlers.forEach((handler, h) => expected.set(`${label}:${g}:${h}`, declarationHash(label, table(group), table(handler))))
    })
  }
  return expected
}

/** Whether Codex records every alert hook of one KITE installation as trusted with its current hash and enabled. */
function alertHooksTrusted(config: Fields, expected: Map<string, string>): boolean {
  // Each installation keeps its own data: a pre hook trusted in one and a post hook in another never pair up.
  const trusted = new Map<string, Set<string>>()
  for (const [key, value] of Object.entries(table(table(config.hooks).state))) {
    const [, plugin, hook] = OWN_HOOK.exec(key) ?? []
    const entry = table(value)
    if (plugin !== undefined && hook !== undefined && entry.trusted_hash === expected.get(hook) && entry.enabled !== false) {
      trusted.set(plugin, (trusted.get(plugin) ?? new Set<string>()).add(hook))
    }
  }
  return expected.size > 0 && [...trusted.values()].some(hooks => [...expected.keys()].every(hook => hooks.has(hook)))
}

/** Reads config.toml again only when it changed: the pane polls every second. */
export class HooksTrust {
  private stamp: string | undefined
  private expected: Promise<Map<string, string>> | undefined
  private value: HookTrust = { trusted: false, changedAt: Date.now() }
  // Only a change after a successful read says when trust began or ended.
  private looked = false
  constructor(private readonly codexHome: string, private readonly hooksFile: string) {}

  async read(): Promise<HookTrust> {
    const path = join(this.codexHome, 'config.toml')
    const info = await stat(path).catch(() => undefined)
    const stamp = info?.isFile() ? `${info.ino}/${info.size}/${info.mtimeMs}` : ''
    if (stamp === this.stamp) return this.value
    this.stamp = stamp
    this.expected ??= readFile(this.hooksFile, 'utf8').then(text => alertHooks(JSON.parse(text)), () => new Map<string, string>())
    let trusted = false
    if (info?.isFile()) {
      try {
        trusted = alertHooksTrusted(parse(await readFile(path, 'utf8')), await this.expected)
      } catch {
        // A file caught mid-write is read again once it changes.
        return this.value
      }
    }
    // An edit elsewhere in the file says nothing about when the hooks became trusted.
    if (!this.looked) this.value = { trusted, changedAt: Date.now() }
    else if (trusted !== this.value.trusted) this.value = { trusted, changedAt: info?.mtimeMs ?? Date.now() }
    this.looked = true
    return this.value
  }
}
