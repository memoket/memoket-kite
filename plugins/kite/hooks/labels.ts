import { DISPLAY_CLASSES } from './display-data'
import { isWindowsPath } from './paths'

export type DisplayClass = {
  tier: 'never' | 'ask' | 'task' | 'open'
  alert: boolean
  talkOnly?: boolean
  context?: readonly string[]
  words?: readonly string[]
  except?: readonly string[]
}
export type DisplayClasses = Readonly<Record<string, DisplayClass>>

export const CLASS_NAME = /^[a-z][a-z0-9_-]{0,31}$/

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function kiteHomeFrom(configured: string | undefined, home: string): string | undefined {
  if (!configured) return `${home}/.local/share/kite`
  const windows = isWindowsPath(home)
  const dir = configured === '~' ? home : configured.startsWith('~/') ? home + configured.slice(1) : configured
  if (windows ? !isWindowsPath(dir) : !dir.startsWith('/')) return undefined
  const trimmed = dir.replace(windows ? /[\\/]+$/ : /\/+$/, '')
  // A root keeps its separator: `C:` alone names a drive's working folder, not its root.
  return trimmed === '' || /^[A-Za-z]:$/.test(trimmed) ? dir : trimmed
}

function edited(list: readonly string[], edits: readonly string[]): string[] {
  const out = new Set(list)
  for (const edit of edits) {
    if (edit.startsWith('!')) out.delete(edit.slice(1))
    else out.add(edit)
  }
  return [...out]
}

type Check = (value: unknown) => boolean

const flag: Check = value => typeof value === 'boolean'
const text = (pattern: RegExp): Check => value => typeof value === 'string' && pattern.test(value)
const oneOf = (...values: string[]): Check => value => typeof value === 'string' && values.includes(value)
const tier = oneOf('never', 'ask', 'task', 'open')
const identifier = text(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
const domain = '[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?'
const host = text(new RegExp(`^(?:${domain}(?:\\.${domain})*|\\*\\.${domain}(?:\\.${domain})+)$`))

function fields(checks: Record<string, Check>): Check {
  return value => isRecord(value) && Object.entries(value).every(([key, field]) =>
    Object.hasOwn(checks, key) && checks[key]!(field))
}

function list(check: Check): Check {
  return value => Array.isArray(value) && new Set(value).size === value.length && value.every(check)
}

function oneOrMore(check: Check): Check {
  return value => Array.isArray(value) ? value.length > 0 && list(check)(value) : check(value)
}

function validRules(classes: DisplayClasses): Check {
  const ids = new Set<string>()
  const conditions = {
    tier: oneOrMore(tier),
    class: oneOrMore(name => typeof name === 'string' && Object.hasOwn(classes, name)),
    place: oneOrMore(oneOf('same-project', 'other-project', 'everywhere')),
    speaker: oneOrMore(oneOf('user', 'agent', 'other')),
    origin: oneOrMore(oneOf('user', 'agent')),
    trust: oneOrMore(oneOf('user', 'external')),
    agent: oneOrMore(identifier),
  }
  const rules = (read: boolean): Check => {
    const closed = read ? 'withhold' : 'refuse'
    const action = read ? oneOf('share', 'summary', 'ask', closed) : oneOf('store', closed)
    const condition = fields(read ? { ...conditions, crossing: flag, own: flag } : { ...conditions, forgotten: flag })
    const check = fields({ id: identifier, if: condition, then: action })
    return value => Array.isArray(value) && value.every(rule => {
      if (!check(rule) || !rule.id || !rule.then ||
        rule.id.startsWith('kite.') || ids.has(rule.id)) return false
      ids.add(rule.id)
      const when = rule.if
      if (!when) return true
      if (!Object.keys(when).length) return false
      return rule.then === closed || ![when.tier].flat().includes('never') && ![when.class].flat().includes('secret')
    })
  }
  return fields({ read: rules(true), write: rules(false) })
}

function validClass(base: DisplayClass | undefined, edit: Record<string, unknown>): boolean {
  const pattern = base ? /^!?\s*[^\s!]/ : /^\s*[^\s!]/
  const terms = (words: readonly string[] = []): Check => value =>
    list(term => typeof term === 'string' && term.length <= 200 && pattern.test(term) && !/[\ud800-\udfff]/u.test(term))(value)
    && edited(words, value as string[]).length <= 1000
  if (!base && (!edit.tier || !Array.isArray(edit.words) || !edit.words.length)) return false
  return fields({
    tier, alert: flag, talkOnly: flag, words: terms(base?.words), context: terms(base?.context), except: terms(base?.except),
  })(edit)
}

export function policyClasses(json: unknown): DisplayClasses | undefined {
  if (!isRecord(json)) return
  const { classes: changes = {} } = json
  if (!isRecord(changes)) return
  const classes = { ...DISPLAY_CLASSES }
  for (const [name, edit] of Object.entries(changes)) {
    if (!CLASS_NAME.test(name) || !isRecord(edit) || !Object.keys(edit).length) return
    const base = Object.hasOwn(classes, name) ? classes[name] : undefined
    const valid = name === 'secret' ? fields({ tier: oneOf('never'), alert: flag })(edit) : validClass(base, edit)
    if (!valid) return
    const change = edit as Partial<DisplayClass>
    classes[name] = {
      tier: change.tier ?? base!.tier,
      alert: change.alert ?? base?.alert ?? false,
      talkOnly: change.talkOnly ?? base?.talkOnly ?? false,
      context: edited(base?.context ?? [], change.context ?? []),
      words: edited(base?.words ?? [], change.words ?? []),
      except: edited(base?.except ?? [], change.except ?? []),
    }
  }
  const valid = fields({
    $schema: value => typeof value === 'string' && !/[\ud800-\udfff]/u.test(value),
    extends: oneOf('kite-default@0.2', 'kite-default@0.1'),
    classes: isRecord,
    rules: validRules(classes),
    places: fields({ trusted: list(host) }),
    alerts: fields({ send: oneOf('any', 'private', 'high') }),
  })
  return valid(json) ? classes : undefined
}

export function displayClasses(json: unknown): DisplayClasses {
  return policyClasses(json) ?? DISPLAY_CLASSES
}
