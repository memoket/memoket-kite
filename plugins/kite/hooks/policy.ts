// Console policy precedence: shipped profile, legacy word lists, then a valid policy.json.

import { LEVEL_RANK, type ItemLevel } from './model'
import type { Policy, PolicyClass, ReadRule, SendLevel, WriteRule } from './policy-data'

export type { Policy, PolicyClass }

export type PolicyLoad = { policy: Policy; errors: string[] }

export function loadPolicy(defaults: Policy, legacyRules: unknown, userJson: unknown): PolicyLoad {
  const base = withLegacyLexicons(defaults, legacyRules)
  if (userJson === undefined) return { policy: base, errors: [] }
  const errors = overrideErrors(userJson, base)
  if (errors.length) return { policy: base, errors }

  const override = userJson as Override
  const classes = { ...base.classes }
  for (const [name, edit] of Object.entries(override.classes ?? {})) {
    if (Object.hasOwn(classes, name)) classes[name] = editClass(classes[name]!, edit)
    else classes[name] = {
      tier: edit.tier!,
      alert: edit.alert ?? false,
      talkOnly: edit.talkOnly ?? false,
      words: edit.words!,
      context: edit.context ?? [],
      except: edit.except ?? [],
    }
  }
  return {
    policy: {
      ...base,
      classes,
      rules: {
        read: [...(override.rules?.read ?? []), ...base.rules.read],
        write: [...(override.rules?.write ?? []), ...base.rules.write],
      },
      places: { trusted: edited(base.places.trusted, override.places?.trusted ?? []) },
      alerts: { ...base.alerts, ...override.alerts },
    },
    errors,
  }
}

/** Missing files use the base policy. An unreadable file, invalid UTF-8 or invalid JSON fails at the root. */
export function loadPolicyBytes(defaults: Policy, legacyRules: unknown, bytes: Uint8Array | null | undefined): PolicyLoad {
  if (bytes == null) return loadPolicy(defaults, legacyRules, bytes)
  // The hook decoder replaces invalid bytes and drops a leading BOM. Neither round-trips.
  const text = new TextDecoder().decode(bytes)
  const back = new TextEncoder().encode(text)
  let json: unknown = null
  if (back.length === bytes.length && back.every((byte, i) => byte === bytes[i])) {
    try { json = JSON.parse(text) } catch { /* Invalid JSON is a root error too. */ }
  }
  return loadPolicy(defaults, legacyRules, json)
}

export function withLegacyLexicons(policy: Policy, legacyRules: unknown): Policy {
  if (!isRecord(legacyRules)) return policy
  let classes: Record<string, PolicyClass> | undefined
  for (const [name, cls] of Object.entries(policy.classes)) {
    if (name === 'secret') continue
    const words = stringsAt(legacyRules.itemLexicons, name)
    const except = stringsAt(legacyRules.itemLexiconExceptions, name)
    if (!words && !except) continue
    classes ??= { ...policy.classes }
    classes[name] = editClass(cls, { words, except })
  }
  return classes ? { ...policy, classes } : policy
}

export function levelOf(cls: PolicyClass): ItemLevel {
  if (cls.alert) return 'high'
  return cls.tier === 'never' || cls.tier === 'ask' ? 'private' : 'ordinary'
}

export function isTrusted(host: string, policy: Policy): boolean {
  const name = host.toLowerCase().replace(/\.$/, '')
  return policy.places.trusted.some(entry => {
    const trusted = entry.toLowerCase()
    return trusted.startsWith('*.') ? name.endsWith(trusted.slice(1)) : name === trusted
  })
}

export function sendAlerts(level: ItemLevel, policy: Policy): boolean {
  const floor = policy.alerts.send
  return floor === 'any' || LEVEL_RANK[level] >= LEVEL_RANK[floor]
}

/** Whether a path is absolute on any system `kite setup` runs on: POSIX, drive-rooted (`C:/`, `C:\`) or UNC. */
export function isAbsolutePath(path: string): boolean {
  return path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path) || /^\\\\[^\\/]+[\\/][^\\/]+/.test(path)
}

/**
 * KITE's own folder, where policy.json and kite.json live, as the CLI reads
 * `$KITE_HOME`: `~` or a leading `~/` is the home folder, any other relative
 * value is refused (undefined) so the Console never reads a file the CLI does
 * not. Unset or empty, ~/.local/share/kite.
 */
export function kiteHomeFrom(configured: string | undefined, home: string): string | undefined {
  if (!configured) return `${home}/.local/share/kite`
  const dir = configured === '~' ? home : configured.startsWith('~/') ? home + configured.slice(1) : configured
  if (!isAbsolutePath(dir)) return undefined
  const trimmed = dir.replace(/[\\/]+$/, '')
  // A root keeps its separator: `C:` alone names a drive's working folder, not its root.
  return trimmed === '' || /^[A-Za-z]:$/.test(trimmed) ? dir : trimmed
}

type Override = {
  classes?: Record<string, Partial<PolicyClass>>
  rules?: { read?: ReadRule[]; write?: WriteRule[] }
  places?: { trusted?: string[] }
  alerts?: { send?: SendLevel }
}

function editClass(previous: PolicyClass, { words, context, except, ...settings }: Partial<PolicyClass>): PolicyClass {
  const out: PolicyClass = { ...previous, ...settings }
  if (words !== undefined) out.words = edited(previous.words ?? [], words)
  if (context !== undefined) out.context = edited(previous.context ?? [], context)
  if (except !== undefined) out.except = edited(previous.except ?? [], except)
  return out
}

/** `list` edited in order: `"!x"` removes every entry equal to `x`; any other entry is appended unless already there. */
function edited(list: readonly string[], edits: readonly string[]): string[] {
  const out = new Set(list)
  for (const edit of edits) {
    if (edit.startsWith('!')) out.delete(edit.slice(1))
    else out.add(edit)
  }
  return [...out]
}

function stringsAt(lists: unknown, name: string): string[] | undefined {
  const value = isRecord(lists) && Object.hasOwn(lists, name) ? lists[name] : undefined
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : undefined
}

// Validation reports JSON paths in file order. Missing fields and duplicate list entries
// are errors on their container. Rule ids must also be unique across both rule lists.

type Check = (value: unknown, path: string, errors: Set<string>) => void

export const RULE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const CLASS_NAME = /^[a-z][a-z0-9_-]{0,31}$/
const TERM = /^\s*(?!!)\S/
const TERM_EDIT = /^!?\s*[^\s!]/
const LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?'
// Unpaired surrogates cannot round-trip as UTF-8.
const UNPAIRED = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/
const HOST = new RegExp(`^(?:${LABEL}(?:\\.${LABEL})*|\\*\\.${LABEL}(?:\\.${LABEL})+)$`)

function overrideErrors(json: unknown, base: Policy): string[] {
  const errors = new Set<string>()
  if (!isRecord(json)) return ['$']
  const known = new Set([...Object.keys(base.classes), ...Object.keys(isRecord(json.classes) ? json.classes : {})])
  const ids = new Set<string>()
  const id: Check = (value, path, errors) => {
    if (typeof value !== 'string' || !RULE_ID.test(value) || value.startsWith('kite.') || ids.has(value)) errors.add(path)
    if (typeof value === 'string') ids.add(value)
  }
  const tier = oneOf('never', 'ask', 'task', 'open')
  const conditions = {
    tier: oneOrMore(tier),
    class: oneOrMore(scalar(v => typeof v === 'string' && CLASS_NAME.test(v) && known.has(v))),
    place: oneOrMore(oneOf('same-project', 'other-project', 'everywhere')),
    speaker: oneOrMore(oneOf('user', 'agent', 'other')),
    origin: oneOrMore(oneOf('user', 'agent')),
    trust: oneOrMore(oneOf('user', 'external')),
    agent: oneOrMore(text(RULE_ID)),
  }
  const read = rule(id, object({ ...conditions, crossing: flag, own: flag }, { nonempty: true }), ['share', 'summary', 'ask', 'withhold'], 'withhold')
  const write = rule(id, object({ ...conditions, forgotten: flag }, { nonempty: true }), ['store', 'refuse'], 'refuse')
  const builtIn = (cls: PolicyClass): Check => object({
    tier, alert: flag, talkOnly: flag,
    words: wordList(cls.words ?? []),
    context: wordList(cls.context ?? []),
    except: wordList(cls.except ?? []),
  }, { nonempty: true })
  const classes = Object.fromEntries(Object.entries(base.classes).map(([name, cls]) => [name, builtIn(cls)]))
  classes.secret = object({ tier: oneOf('never'), alert: flag }, { nonempty: true })
  const custom = object({
    tier, alert: flag, talkOnly: flag,
    words: wordList(undefined, 1),
    context: wordList(),
    except: wordList(),
  }, { required: ['tier', 'words'] })
  const check = object({
    $schema: text(),
    extends: oneOf('kite-default@0.2', 'kite-default@0.1'),
    classes: object(classes, { names: CLASS_NAME, others: custom }),
    rules: object({ read: list(read, { unique: false }), write: list(write, { unique: false }) }),
    places: object({ trusted: list(text(HOST)) }),
    alerts: object({ send: oneOf('any', 'private', 'high') }),
  })
  check(json, '$', errors)
  return [...errors]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function scalar(valid: (value: unknown) => boolean): Check {
  return (value, path, errors) => { if (!valid(value)) errors.add(path) }
}

const flag = scalar(value => typeof value === 'boolean')
const oneOf = (...allowed: unknown[]): Check => scalar(value => allowed.includes(value))
const text = (pattern?: RegExp, limit = Infinity): Check =>
  scalar(value => typeof value === 'string' && value.length <= limit && !UNPAIRED.test(value) && pattern?.test(value) !== false)

// Both runtimes must be able to compile the resulting pattern.
const TERM_LIMIT = 200
const LIST_LIMIT = 1000

/** A word list or edits to an inherited list. The limit applies after all edits. */
function wordList(inherited?: readonly string[], least = 0): Check {
  const pattern = inherited ? TERM_EDIT : TERM
  const check = list(text(pattern, TERM_LIMIT), { least })
  return (value, path, errors) => {
    const before = errors.size
    check(value, path, errors)
    if (errors.size !== before || !Array.isArray(value)) return
    const terms = inherited ? edited(inherited, value) : value
    if (terms.length > LIST_LIMIT) errors.add(path)
  }
}

function list(item: Check, { least = 0, unique = true } = {}): Check {
  return (value, path, errors) => {
    if (!Array.isArray(value)) {
      errors.add(path)
      return
    }
    if (value.length < least || (unique && new Set(value.map(entry => JSON.stringify(entry))).size !== value.length)) errors.add(path)
    value.forEach((entry, i) => item(entry, `${path}[${i}]`, errors))
  }
}

/** A condition's value: one value, or a list of different values meaning any of them. */
function oneOrMore(item: Check): Check {
  const many = list(item, { least: 1 })
  return (value, path, errors) => (Array.isArray(value) ? many : item)(value, path, errors)
}

type ObjectOptions = { required?: string[]; nonempty?: boolean; names?: RegExp; others?: Check }

function object(members: Record<string, Check>, { required = [], nonempty, names, others }: ObjectOptions = {}): Check {
  return (value, path, errors) => {
    if (!isRecord(value)) {
      errors.add(path)
      return
    }
    const keys = Object.keys(value)
    if (required.some(key => !keys.includes(key)) || (nonempty && keys.length === 0)) errors.add(path)
    for (const key of keys) {
      const at = `${path}.${key}`
      if (names?.test(key) === false) errors.add(at)
      const check = Object.hasOwn(members, key) ? members[key] : others
      if (check === undefined) errors.add(at)
      else check(value[key], at, errors)
    }
  }
}

function names(value: unknown, name: string): boolean {
  return Array.isArray(value) ? value.includes(name) : value === name
}

function rule(id: Check, when: Check, actions: string[], closed: string): Check {
  const fields = object({ id, if: when, then: oneOf(...actions) }, { required: ['id', 'then'] })
  return (value, path, errors) => {
    fields(value, path, errors)
    if (!isRecord(value) || !isRecord(value.if) || !Object.hasOwn(value, 'then')) return
    if ((names(value.if.tier, 'never') || names(value.if.class, 'secret')) && value.then !== closed) errors.add(`${path}.then`)
  }
}
