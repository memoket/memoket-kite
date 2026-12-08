import { lstat, readFile, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { loadPolicyBytes, type PolicyLoad } from '../../kite/hooks/policy'
import { DEFAULT_POLICY } from '../../kite/hooks/policy-data'
import { RULES, type Rules } from '../../kite/hooks/rules'

/** `$KITE_HOME` as KITE reads it; undefined when it is set to a relative path. */
/** `$KITE_HOME` the way `kite` reads it: absolute, or `~` and `~/...` under the home folder. */
export function kiteHome(env: NodeJS.ProcessEnv, home: string): string | undefined {
  const value = env.KITE_HOME
  const own = value === '~' ? home : value?.startsWith('~/') ? join(home, value.slice(2)) : value
  if (!own) return join(home, '.local', 'share', 'kite')
  return isAbsolute(own) ? own : undefined
}

export function policyPath(env: NodeJS.ProcessEnv, home: string): string | undefined {
  const folder = kiteHome(env, home)
  return folder === undefined ? undefined : join(folder, 'policy.json')
}

export function legacyRulesPath(home: string): string {
  return join(home, '.local', 'share', 'kite', 'console', 'rules.json')
}

export function policyNote({ policy, errors }: PolicyLoad): string | undefined {
  if (errors.length === 0) return undefined
  const fallback = policy === DEFAULT_POLICY ? 'Using the default profile.' : 'Using the default profile and words from rules.json.'
  if (errors[0] === '$KITE_HOME') return `Set KITE_HOME to an absolute path to load policy.json. ${fallback}`
  return `Policy file ignored (${errors.length} error${errors.length === 1 ? '' : 's'}). Run kite policy check. ${fallback}`
}

// The shared parser treats a missing file as optional and an unreadable one as an error.
// A dangling link exists even though opening it reports ENOENT.
async function fromFile<T>(path: string | undefined, read: (path: string) => Promise<T>): Promise<T | null | undefined> {
  if (path === undefined) return null
  try {
    return await read(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const missing = await lstat(path).then(() => false, error => error.code === 'ENOENT')
      if (missing) return undefined
    }
    return null
  }
}

export type PolicyInForce = PolicyLoad & { rules: Rules }
let cached: { key: string; result: PolicyInForce } | undefined

export async function readPolicy(path: string | undefined, legacyPath?: string): Promise<PolicyInForce> {
  const stamp = (file: string) => stat(file).then(info => info.isFile() ? `${info.mtimeMs}:${info.ctimeMs}:${info.size}` : null)
  const [current, legacyStamp] = await Promise.all([fromFile(path, stamp), fromFile(legacyPath, stamp)])
  const key = JSON.stringify({ path, current, legacyPath, legacyStamp })
  if (cached?.key === key) return cached.result

  const legacy = typeof legacyStamp === 'string' ? await fromFile(legacyPath, async file => JSON.parse(await readFile(file, 'utf8'))) : undefined
  const bytes = typeof current === 'string' ? await fromFile(path, file => readFile(file)) : current
  const { policy, errors } = loadPolicyBytes(DEFAULT_POLICY, legacy, bytes)
  const result = { policy, errors: path === undefined ? ['$KITE_HOME'] : errors, rules: policy === RULES.policy ? RULES : { ...RULES, policy } }
  // A file may become readable without changing its size or modification time.
  cached = bytes === null && path !== undefined ? undefined : { key, result }
  return result
}
