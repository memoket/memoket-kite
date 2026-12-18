import { atom, memberOf, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { Chip, Health, TaskMeta } from '../types'
import { isWindowsPath } from './paths'
import { kiteHomeFrom, loadPolicyBytes } from './policy'
import { RULES, mergeRules } from './rules'
import type { Rules } from './rules'
import { decodeBase64 } from './transcript'
import { emptyTaskMeta } from './view'

type Dollar = EngineInterface

const healthAtom = atom({ plugin: 'kite', key: 'health' } as const, { errors: 0, byStage: {} } as Health, { shape: 'health-1' })
const chipFamily = atom({ plugin: 'kite', key: 'chip' } as const, null as Chip | null, { shape: 'chip-2' })
const taskAtom = atom({ plugin: 'kite', key: 'task' } as const, emptyTaskMeta(''), { shape: 'task-3' })

/** Reading a member subscribes only the row for that call. */
export function readChip($: Dollar, requestId: string): Promise<Chip | null> {
  return read($, memberOf(chipFamily, { requestId }))
}

export function setChip($: Dollar, requestId: string, chip: Chip): Promise<Chip | null> {
  return update($, memberOf(chipFamily, { requestId }), () => chip)
}

export function readHealth($: Dollar): Promise<Health> {
  return read($, healthAtom)
}

export function readTaskMeta($: Dollar): Promise<TaskMeta> {
  return read($, taskAtom)
}

export function setTaskMeta($: Dollar, meta: TaskMeta): Promise<TaskMeta> {
  return update($, taskAtom, () => meta)
}

async function setPolicyErrors($: Dollar, count: number): Promise<void> {
  try {
    if (((await read($, healthAtom)).byStage.policy ?? 0) === count) return
    await update($, healthAtom, health => {
      const before = health.byStage.policy ?? 0
      if (before === count) return health
      const { policy: _, ...rest } = health.byStage
      return { errors: health.errors - before + count, byStage: count > 0 ? { ...rest, policy: count } : rest }
    })
  } catch {
    // Nothing left to tell.
  }
}

/** Counts caught failures (one by default). Never throws: a failure here is dropped. */
export async function countError($: Dollar, stage: string, count = 1): Promise<void> {
  try {
    await update($, healthAtom, health => ({
      errors: health.errors + count,
      byStage: { ...health.byStage, [stage]: (health.byStage[stage] ?? 0) + count },
    }))
  } catch {}
}

let homeHeld: Promise<string> | undefined
let rulesHeld: Promise<Rules> | undefined
let kiteHomeHeld: Promise<string | undefined> | undefined
let policyHeld: { base64: string; rules: Rules; errors: number } | undefined

export async function windowsHost($: Pick<EngineInterface, 'session' | 'env'>): Promise<boolean> {
  const info = await $.session.info().catch(() => undefined)
  if (info?.platform) return ['win32', 'windows'].includes(info.platform)
  return isWindowsPath(await $.env.get('USERPROFILE').catch(() => undefined) ?? '')
}

/** A Windows shell can set HOME to a Unix alias. Python uses the Windows profile. */
export function homeOf($: Dollar): Promise<string> {
  if (homeHeld === undefined) {
    const asked = $.env.get('HOME').then(async value => {
      const windows = await windowsHost($)
      if (!windows && value && !isWindowsPath(value)) return value
      const profile = await $.env.get('USERPROFILE').catch(() => undefined)
      if (profile && isWindowsPath(profile)) return profile
      if (windows && !isWindowsPath(value ?? '')) throw new Error('Windows profile unavailable')
      if (!value) throw new Error('HOME unset')
      return value
    })
    homeHeld = asked
    asked.catch(() => {
      if (homeHeld === asked) homeHeld = undefined
    })
  }
  return homeHeld
}

async function loadUserRules($: Dollar): Promise<Rules> {
  const home = await kiteHomeOf($)
  if (home === undefined) return RULES
  const path = home + '/rules.json'
  if (!(await $.fs.exists(path))) return RULES
  return mergeRules(RULES, JSON.parse(await $.fs.read(path)))
}

/** Whether a failed file call says the path is not there: the host rejects with `ENOENT`. */
function isMissing(error: unknown): boolean {
  return /\bENOENT\b/.test(`${String((error as { code?: unknown } | null)?.code ?? '')} ${String(error)}`)
}

/** A short stable hash of a text (FNV-1a). */
export function hashText(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

export async function userRulesOf($: Dollar): Promise<{ rules: Rules }> {
  rulesHeld ??= loadUserRules($).catch(async () => {
    await countError($, 'rules')
    return RULES
  })
  const rules = await rulesHeld
  return { rules: await policyRules($, rules).catch(() => rules) }
}

/** KITE's own folder, where policy.json and kite.json live (see kiteHomeFrom); undefined when no file may be read for it. */
export async function kiteHomeOf($: Dollar): Promise<string | undefined> {
  const home = await homeOf($)
  kiteHomeHeld ??= $.env.get('KITE_HOME').catch(() => undefined)
  return kiteHomeFrom(await kiteHomeHeld, home)
}

async function policyRules($: Dollar, base: Rules): Promise<Rules> {
  const folder = await kiteHomeOf($)
  if (folder === undefined) {
    await setPolicyErrors($, 1)
    return base
  }
  const path = `${folder}/policy.json`
  let result = { rules: base, errors: 0 }
  try {
    if ((await $.fs.stat(path)).kind !== 'file') throw new Error('policy.json must be a regular file')
    const { base64 } = await $.fs.read(path, { as: 'bytes', offset: 0 })
    if (policyHeld?.base64 !== base64) {
      const { policy, errors } = loadPolicyBytes(base.policy, undefined, decodeBase64(base64))
      policyHeld = { base64, rules: policy === base.policy ? base : { ...base, policy }, errors: errors.length }
    }
    result = policyHeld
  } catch (error) {
    policyHeld = undefined
    // A dangling symlink gives ENOENT too, but still appears in its directory.
    const absent = isMissing(error) && await $.fs.list(folder || '/').then(
      entries => !entries.some(entry => entry.name === 'policy.json'),
      isMissing,
    )
    result.errors = absent ? 0 : 1
  }
  await setPolicyErrors($, result.errors)
  return result.rules
}
