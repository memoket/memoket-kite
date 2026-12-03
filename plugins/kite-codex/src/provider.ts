import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parse } from 'smol-toml'
import { findSecrets } from '../../kite/hooks/secrets'
import { record as table, type Fields } from './record'

function endpoint(base: unknown): string | undefined {
  if (typeof base !== 'string' || !base) return undefined
  try {
    const url = new URL(base)
    if (!['http:', 'https:'].includes(url.protocol)) return 'Model provider'
    const host = url.hostname.replace(/\.$/, '')
    if (findSecrets(base.split(/[/?#]/).slice(0, 3).join('/')).length || findSecrets(host).length) return 'Model provider'
    if (/^(?:localhost|.+\.localhost|127(?:\.\d+){3}|0\.0\.0\.0|\[::1\])$/i.test(host)) return 'On this machine'
    return host
  } catch {
    return 'Model provider'
  }
}

export function providerName(config: Fields = {}, providerId?: string, ossBase?: string): string {
  const profile = table(table(config.profiles)[String(config.profile ?? '')])
  const id = providerId || profile.model_provider || config.model_provider || 'openai'
  const provider = table(table(config.model_providers)[String(id)])
  const override = endpoint(provider.base_url)
  if (override) return override
  if (id === 'ollama' || id === 'lmstudio') return endpoint(ossBase) ?? 'On this machine'
  if (id === 'openai') {
    // ChatGPT login and API key login both route to OpenAI by default.
    return endpoint(config.openai_base_url) ?? 'OpenAI'
  }
  if (id === 'amazon-bedrock' || id === 'amazon-bedrock-runtime') return 'Amazon Bedrock'
  if (id === 'gcp') return 'Google Cloud'
  // A registered Responses provider without its own endpoint inherits the OpenAI address for its auth mode.
  if (Object.hasOwn(table(config.model_providers), String(id))) return 'OpenAI'
  return 'Model provider'
}

export async function readProvider(codexHome: string, providerId?: string): Promise<string> {
  try {
    const config = parse(await readFile(join(codexHome, 'config.toml'), 'utf8'))
    return providerName(config, providerId, process.env.CODEX_OSS_BASE_URL)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || providerId) return providerName({}, providerId, process.env.CODEX_OSS_BASE_URL)
    return 'Model provider'
  }
}

export function isProviderHost(host: string | undefined, provider: string): boolean {
  if (!host) return false
  if (host === provider) return true
  if (provider === 'On this machine') return endpoint('http://' + host) === provider
  if (provider === 'Google Cloud') return host === 'aiplatform.googleapis.com'
  if (provider === 'Amazon Bedrock') return /^(?:bedrock-mantle\.[a-z0-9-]+\.api\.aws|bedrock-runtime\.[a-z0-9-]+\.amazonaws\.com)$/.test(host)
  return provider === 'OpenAI' && (host === 'api.openai.com' || host === 'chatgpt.com')
}
