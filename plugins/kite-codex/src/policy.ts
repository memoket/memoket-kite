import { lstat, readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { kiteHomeFrom, loadPolicyBytes, type PolicyLoad } from '../../kite/hooks/policy'
import { DEFAULT_POLICY } from '../../kite/hooks/policy-data'
import { RULES, type Rules } from '../../kite/hooks/rules'

export function policyPath(env: NodeJS.ProcessEnv, home: string): string | undefined {
  const folder = kiteHomeFrom(env.KITE_HOME, home)
  return folder === undefined ? undefined : join(folder, 'policy.json')
}

// The shared parser treats a missing file as optional and an unreadable one as an error.
// A dangling link exists even though opening it reports ENOENT.
async function fromFile<T>(path: string | undefined, read: (path: string) => Promise<T>): Promise<T | null | undefined> {
  if (path === undefined) return null
  try {
    return (await stat(path)).isFile() ? await read(path) : null
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      const missing = await lstat(path).then(() => false, error => error.code === 'ENOENT')
      if (missing) return undefined
    }
    return null
  }
}

export async function readPolicy(path: string | undefined): Promise<PolicyLoad & { rules: Rules }> {
  const [bytes, legacy] = await Promise.all([
    fromFile(path, file => readFile(file)),
    fromFile(path && join(dirname(path), 'rules.json'), async file => JSON.parse(await readFile(file, 'utf8'))),
  ])
  const { policy, errors } = loadPolicyBytes(DEFAULT_POLICY, legacy, bytes)
  return { policy, errors: path === undefined ? ['$KITE_HOME'] : errors, rules: policy === RULES.policy ? RULES : { ...RULES, policy } }
}
