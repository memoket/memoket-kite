import { classes, hasKey, looksRandom, NOT_A_VALUE, PATTERNS, pemSpans, PLACEHOLDER, SECRET_NAME, secretName, snake } from './secrets'
import { matchAt, testCardNumbers, valueSpans } from './secret-values'

export const ENV_REFERENCE = /^(?:process\.env\.[A-Za-z_$][A-Za-z0-9_$]*|os\.environ\[[^\]]+\]|env\.[A-Za-z_][A-Za-z0-9_]*|\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*)$/

// Ignore only complete references. Attached text can contain a secret.
const KEYCHAIN_MARKER = /\[secret ([A-Za-z0-9][A-Za-z0-9._-]{0,63})-(?:anthropic|aws|card|card-code|github|gitlab|google|npm|openai|openrouter|password|pin|private-key|security-answer|seed-phrase|slack|slack-webhook|stripe|token)-[0-9a-f]{4} in the system keychain\]/y

export function isKeychainName(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 96) return false
  const marker = `[secret ${value} in the system keychain]`
  const match = matchAt(KEYCHAIN_MARKER, marker, 0)
  const agent = match?.[1]
  return match?.[0] === marker && !!agent && !hasKey(value) && !hasKey(agent) && !valueSpans(agent).length
}

export function isReference(value: string): boolean {
  return PLACEHOLDER.test(value) || ENV_REFERENCE.test(value) || matchAt(KEYCHAIN_MARKER, value, 0)?.[0] === value
}

const MARKER_END = /[.,;:!?)\]}"'\u201d\u2019\u3001\u3002]*(?:\s|$)/y

export function isUnquotedMarker(view: string, at: number): boolean {
  const marker = matchAt(KEYCHAIN_MARKER, view, at)
  return marker !== null && matchAt(MARKER_END, view, at + marker[0].length) !== null
}

// Try overlapping parts: "key_secret" still has a strong name after its weak first part.
function hasStrongPart(name: string): boolean {
  const part = new RegExp(SECRET_NAME, 'iy')
  for (let start = 0; start < name.length; start++) {
    part.lastIndex = start
    const found = part.exec(name)?.[0].replace(/^[_-]|[_-]$/g, '')
    if (found === undefined || found === 'key' || found === 'dsn' || (found === 'pass' && name === 'pass')) continue
    return true
  }
  return false
}

export function credentialValue(name: string, value: string): boolean {
  if (isReference(value)) return false
  return hasStrongPart(snake(name)) || (looksRandom(value) && Object.values(classes(value)).filter(Boolean).length >= 2)
}

export type SecretSpan = { start: number; end: number; name?: string; nameStart?: number }

export const COLOUR = /(?:\x1b\[|\x9b)[0-9;:]*[mK]/g
const LABEL = /(?<![A-Za-z0-9_.-])(["']?)([A-Za-z_][A-Za-z0-9_.-]{1,80})\1[ \t]*[:=][ \t]*/g
const QUOTED = /"((?:[^"\\\r\n]|\\.)*)"|'((?:[^'\\\r\n]|\\.)*)'/y
const DOUBLE_HEADER = /(?:[^"\\\r\n]|\\.)+/y
const SINGLE_HEADER = /(?:[^'\\\r\n]|\\.)+/y
const BARE = /[^\s"'\x60(){}\[\];,]+/y
const PARAMETER = /[^\s&#"'\x60(){}\[\];,]+/y
const AUTH = /\bAuthorization["']?[ \t]*:[ \t]*["']?(?:Bearer|Basic|token)[ \t]+([^\s"'\x60,;)\[\]}]{4,})/gi
const AUTH_VALUE = /^[ \t]*(?:Bearer|Basic|token)[ \t]+([^\s"'\x60,;)\[\]}]{4,})/gi
const SCHEME = /\b(?:Bearer|Basic)[ \t]+([A-Za-z0-9._~+/=-]{12,})/gi
const JWT = /(?<![a-zA-Z0-9_-])(eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/g
const TEST_KEY = /^(?:sk|rk|pk)_test_[a-zA-Z0-9_-]+$/
const MASKED = /^\[secret(?: [^\]]*)?\]$/
const METADATA = /(?:^|[_-])token[_-](?:count|type|length|limit|usage|budget|index|offset|expires_in)$/i
const CONNECTION = /^[a-z][a-z0-9+.-]{0,15}:\/\//i
const USERINFO = /(?<![a-z0-9+.-])[a-z][a-z0-9+.-]{0,15}:\/\/[^\s:@/]{0,256}:([^\s@/]{3,256})@/gi
const NAME = /^[A-Za-z_][A-Za-z0-9_.-]{1,80}$/
const DIGEST = /^(?:[a-f0-9]{32}|[a-f0-9]{40}|[a-f0-9]{64}|[a-f0-9]{96}|[a-f0-9]{128}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|sha(?:1|256|384|512)[-:][a-z0-9+/]+=*)$/i

function connection(name: string, value: string): boolean {
  return /(?:database[_-]?url|dsn)$/i.test(name) && CONNECTION.test(value)
}

function assigned(name: string, value: string): boolean {
  if (value.length < 4 || NOT_A_VALUE.test(value) || MASKED.test(value)) return false
  if (!NAME.test(name)) return false
  const normalized = snake(name)
  if (!secretName.test(normalized) || METADATA.test(normalized)) return false
  if (TEST_KEY.test(value) || connection(name, value)) return false
  if (DIGEST.test(value) && (!hasStrongPart(normalized) || /(?:hash|digest|integrity|sha|id)$/i.test(name))) return false
  if (testCardNumbers().has(value.replace(/[ /-]/g, ''))) return false
  if (name === 'KEY' && /[0-9]/.test(value) && /[a-z]/i.test(value)) return !isReference(value)
  return credentialValue(name, value)
}

export function credentialSpans(text: string, field?: string): SecretSpan[] {
  if (field && assigned(field, text)) return [{ start: 0, end: text.length, name: field }]
  const spans: SecretSpan[] = []
  pemSpans(text, spans, true)
  for (const { re, check } of PATTERNS) {
    for (const hit of text.matchAll(re)) {
      const key = hit[1]!
      const end = hit.index + hit[0].length
      if (check(key)) spans.push({ start: end - key.length, end })
    }
  }
  const header = field?.toLowerCase() === 'authorization' ? AUTH_VALUE : AUTH
  for (const pattern of [header, SCHEME, USERINFO, JWT]) {
    for (const hit of text.matchAll(pattern)) {
      const value = hit[1]!
      if (pattern === SCHEME && /^[A-Z]?[a-z]+$/.test(value)) continue
      if (pattern !== JWT && (NOT_A_VALUE.test(value) || isReference(value) || TEST_KEY.test(value) || MASKED.test(value))) continue
      const end = hit.index + hit[0].length - (pattern === USERINFO ? 1 : 0)
      spans.push({ start: end - value.length, end })
    }
  }
  const labels = new RegExp(LABEL)
  let label: RegExpExecArray | null
  while ((label = labels.exec(text))) {
    const name = label[2]!
    if (!secretName.test(snake(name))) continue
    let start = labels.lastIndex
    const quoted = matchAt(QUOTED, text, start)
    const before = label[1] ? undefined : text[label.index - 1]
    const parameter = before === '?' || before === '&'
    const bare = parameter ? PARAMETER : before === '"' ? DOUBLE_HEADER : before === "'" ? SINGLE_HEADER : BARE
    const value = quoted ? quoted[1] ?? quoted[2] : matchAt(bare, text, start)?.[0]
    if (!value || connection(name, value)) continue
    if (quoted) start++
    labels.lastIndex = start + value.length
    if (!quoted && bare === BARE && /^[A-Za-z_$][A-Za-z0-9_$]*\.[A-Za-z_$]/.test(value) && !/[0-9]/.test(value)) continue
    if (assigned(name, value)) spans.push({ start, end: labels.lastIndex, name, nameStart: label.index + label[1]!.length })
  }
  return spans
}
