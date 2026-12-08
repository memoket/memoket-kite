// Finds key material by format, masks it for previews, fingerprints it.
// Pure: no I/O, no `$`. Matches live only in memory; only fingerprints leave this file.

import { isSecretName, RULES } from './rules'
import type { Rules } from './rules'

/** What a masked secret's tail becomes. */
export const MASK = '••••••••'

type Span = { start: number; end: number; id: string }

type Pattern = {
  id: string
  /** Global regex. Group 1 is the secret. A leading boundary is matched by the regex itself. */
  re: RegExp
  check: (secret: string) => boolean
}

// Words that mark a value copied from documentation or a template.
const PLACEHOLDER = /example|sample|dummy|placeholder|your[_-]?|xxxx|redacted|changeme|change[_-]me|fake|insert|replace[_-]?me|\.\.\.|<|>|\{\{/i

function entropy(s: string): number {
  if (s.length === 0) return 0
  const counts = new Map<string, number>()
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1)
  let h = 0
  for (const n of counts.values()) {
    const p = n / s.length
    h -= p * Math.log2(p)
  }
  return h
}

function hasRun(s: string, len: number): boolean {
  let same = 1
  let up = 1
  let down = 1
  for (let i = 1; i < s.length; i++) {
    const a = s.charCodeAt(i - 1)
    const b = s.charCodeAt(i)
    same = b === a ? same + 1 : 1
    up = b === a + 1 ? up + 1 : 1
    down = b === a - 1 ? down + 1 : 1
    if (same >= len || up >= len || down >= len) return true
  }
  return false
}

/** True when a key's random part looks random: not a template, not a run, enough spread. */
function looksRandom(body: string, full: string = body): boolean {
  if (body.length < 12) return false
  if (PLACEHOLDER.test(full)) return false
  if (hasRun(body, 5)) return false
  const distinct = new Set(body).size
  if (distinct < Math.min(10, Math.ceil(body.length / 2))) return false
  const min = body.length <= 20 ? 3.0 : 3.5
  return entropy(body) >= min
}

const classes = (s: string) => ({
  upper: /[A-Z]/.test(s),
  lower: /[a-z]/.test(s),
  digit: /[0-9]/.test(s),
})

// Leading and trailing boundaries: the text's edge or a character that cannot be part of a key.
const L = '(?:^|[^A-Za-z0-9_-])'
const T = '(?![A-Za-z0-9_-])'

const PATTERNS: Pattern[] = [
  {
    id: 'anthropic',
    re: new RegExp(L + '(sk-ant-[A-Za-z0-9_-]{32,})' + T, 'g'),
    check: s => {
      const body = s.slice(7)
      const c = classes(body)
      return body.length >= 32 && c.upper && c.lower && c.digit && looksRandom(body.replace(/^(api|admin|oat|sid)\d\d-/, ''), s)
    },
  },
  {
    id: 'openrouter',
    re: new RegExp(L + '(sk-or-v1-[0-9a-f]{64})' + T, 'g'),
    check: s => looksRandom(s.slice(9), s),
  },
  {
    id: 'openai',
    re: new RegExp(L + '(sk-(?!ant-)(?:proj-|svcacct-|admin-|None-)?[A-Za-z0-9_-]{20,})' + T, 'g'),
    check: s => {
      // A vendor's versioned prefix (`sk-or-v1-`, `sk-xx-v2-`) comes before the random part.
      const body = s.replace(/^sk-(?:proj-|svcacct-|admin-|None-|[a-z]{2,12}-v\d{1,2}-)?/, '')
      if (body.length < 32) return false
      const c = classes(body)
      const mixed = c.upper && c.lower && c.digit
      const hex = /^[a-f0-9]+$/.test(body) && c.digit && c.lower
      return (mixed || hex) && looksRandom(body, s)
    },
  },
  {
    id: 'github',
    re: new RegExp(L + '((?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,})' + T, 'g'),
    check: s => looksRandom(s.slice(4), s),
  },
  {
    id: 'github_pat',
    re: new RegExp(L + '(github_pat_[A-Za-z0-9_]{60,})' + T, 'g'),
    check: s => looksRandom(s.slice(11), s),
  },
  {
    id: 'aws',
    re: new RegExp(L + '((?:AKIA|ASIA)[A-Z0-9]{16})' + T, 'g'),
    check: s => {
      const body = s.slice(4)
      return !PLACEHOLDER.test(s) && !hasRun(body, 5) && new Set(body).size >= 8 && entropy(body) >= 3.0
    },
  },
  {
    id: 'slack',
    re: new RegExp(L + '(xox[abposr]-[A-Za-z0-9-]{10,})' + T, 'g'),
    check: s => {
      const body = s.slice(5)
      return body.length >= 20 && /[0-9]/.test(body) && looksRandom(body.replace(/-/g, ''), s)
    },
  },
  {
    id: 'google',
    re: new RegExp(L + '(AIza[0-9A-Za-z_-]{35})' + T, 'g'),
    check: s => looksRandom(s.slice(4), s),
  },
  {
    id: 'stripe',
    re: new RegExp(L + '((?:sk|rk)_live_[0-9A-Za-z]{24,})' + T, 'g'),
    check: s => looksRandom(s.slice(8), s),
  },
  {
    id: 'slack_webhook',
    re: /(https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9_/-]{20,})/g,
    check: s => {
      const last = s.slice(s.lastIndexOf('/') + 1)
      return last.length >= 16 && looksRandom(last, s)
    },
  },
  {
    id: 'gitlab',
    re: new RegExp(L + '(glpat-[A-Za-z0-9_-]{20,})' + T, 'g'),
    check: s => looksRandom(s.slice(6), s),
  },
  {
    id: 'npm',
    re: new RegExp(L + '(npm_[A-Za-z0-9]{36})' + T, 'g'),
    check: s => looksRandom(s.slice(4), s),
  },
]

const PEM_HEADER = /-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY( BLOCK)?-----/g
const B64 = /[A-Za-z0-9+/=]/

/** Private key blocks: the body between the header and the footer (the header stays readable). */
function pemSpans(text: string, out: Span[]): void {
  if (!text.includes('PRIVATE KEY')) return
  PEM_HEADER.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = PEM_HEADER.exec(text)) !== null) {
    const after = m.index + m[0].length
    // The body runs to the next marker (a footer, or the next header): one pass over the text in all.
    const marker = text.indexOf('-----', after)
    const closed = marker !== -1 && text.startsWith('-----END', marker)
    const stop = Math.min(marker === -1 ? text.length : marker, after + 65536)
    let first = -1
    let last = -1
    let count = 0
    let chars = ''
    for (let i = after; i < stop; i++) {
      const c = text[i] as string
      if (c === '\\' && (text[i + 1] === 'n' || text[i + 1] === 'r')) {
        i++
        continue
      }
      if (B64.test(c)) {
        if (first === -1) first = i
        last = i
        count++
        if (chars.length < 4096) chars += c
      } else if (c !== '\n' && c !== '\r' && c !== ' ' && c !== '\t' && c !== ':' && c !== ',' && c !== '-') {
        // A quote or other character ends a body that was not closed by a footer.
        if (!closed && count > 0) break
      }
    }
    if (first === -1 || count < 64) continue
    if (/\.\.\.|xxxx|example/i.test(text.slice(first, last + 1))) continue
    if (entropy(chars) < 4.5) continue
    out.push({ start: first, end: last + 1, id: 'private_key' })
    PEM_HEADER.lastIndex = Math.max(PEM_HEADER.lastIndex, last + 1)
  }
}

function scan(text: string): Span[] {
  const spans: Span[] = []
  if (typeof text !== 'string' || text.length === 0) return spans
  pemSpans(text, spans)
  for (const p of PATTERNS) {
    p.re.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = p.re.exec(text)) !== null) {
      const secret = m[1]
      if (secret === undefined) continue
      const start = m.index + m[0].length - secret.length
      if (p.check(secret)) spans.push({ start, end: start + secret.length, id: p.id })
      if (m[0].length === 0) p.re.lastIndex++
    }
  }
  spans.sort((a, b) => a.start - b.start || b.end - a.end)
  // Drop spans inside an earlier one (a key inside a webhook URL, say).
  const out: Span[] = []
  for (const s of spans) {
    const prev = out[out.length - 1]
    if (prev && s.start < prev.end) continue
    out.push(s)
  }
  return out
}

/**
 * The key material in a text, by format: private key blocks, Anthropic and OpenAI style
 * keys, GitHub, AWS, Slack, Google, Stripe live keys, Slack webhooks (plus GitLab and npm
 * tokens). Values copied from docs and low-randomness strings are left out; plain words
 * such as `password` or `token` never match. Distinct raw values, in order of appearance.
 */
export function findSecrets(text: string): string[] {
  try {
    const seen = new Set<string>()
    const out: string[] = []
    for (const s of scan(text)) {
      const v = text.slice(s.start, s.end)
      if (!seen.has(v)) {
        seen.add(v)
        out.push(v)
      }
    }
    return out
  } catch {
    return []
  }
}

/** Which formats matched, for a rule id (`anthropic`, `aws`, `private_key` ...). */
export function secretKinds(text: string): string[] {
  try {
    return [...new Set(scan(text).map(s => s.id))]
  } catch {
    return []
  }
}

function snake(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
}

const NOT_A_VALUE = /^(true|false|null|none|undefined|nil|yes|no|string|number|boolean|bool|str|int|integer|float|any|unknown|object|bytes|optional|required|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|<[^>]*>|\*+|•+)[?;,]?$/i

type ValueSpan = { start: number; end: number; name?: string; json?: boolean }

/** Values given to names that hold keys: `API_KEY=...`, `password: ...`, `"clientSecret": "..."`. */
function assignmentSpans(text: string, rules: Rules): ValueSpan[] {
  const out: ValueSpan[] = []
  const push = (name: string, valueStart: number, value: string, json = false) => {
    const v = value.trim()
    if (v.length < 4 || NOT_A_VALUE.test(v)) return
    if (!isSecretName(snake(name), rules)) return
    const lead = value.indexOf(v)
    out.push({ start: valueStart + lead, end: valueStart + lead + v.length, name, json })
  }
  // NAME="value", NAME: 'value' (quoted, one line). A name may follow a grep prefix
  // (`12:`, `.env:3:`), a diff marker (`+`, `-`) or a Read line number (`1→`) as well
  // as a line start or a space.
  const quoted = /(^|[\n;{,(:+\-→]|\s)(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]{1,80})\s*(?:=|:)\s*(["'])([^"'\r\n]{1,400})\3/g
  let m: RegExpExecArray | null
  while ((m = quoted.exec(text)) !== null) {
    const name = m[2] as string
    const value = m[4] as string
    push(name, m.index + m[0].length - value.length - 1, value)
  }
  // NAME=value, NAME: value (bare: one word, not a call or an expression).
  const bare = /(^|[\n;{,(:+\-→]|\s)(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]{1,80})[ \t]*(?:=|:)[ \t]*([^\s"'`(){}\[\];,]{4,400})(?=$|[\s;,])/g
  while ((m = bare.exec(text)) !== null) {
    const name = m[2] as string
    const value = m[3] as string
    if (/^[A-Za-z_$][A-Za-z0-9_$]*\.[A-Za-z_$]/.test(value) && !/[0-9]/.test(value)) continue
    push(name, m.index + m[0].length - value.length, value)
  }
  // "name": "value" (JSON).
  const json = /"([A-Za-z_][A-Za-z0-9_.-]{1,80})"\s*:\s*"((?:[^"\\\n]|\\.){1,2000})"/g
  while ((m = json.exec(text)) !== null) {
    const name = m[1] as string
    const value = m[2] as string
    const valueStart = m.index + m[0].length - value.length - 1
    push(name, valueStart, value, true)
  }
  // "Name: value" inside quotes, a header as curl's `-H "x-api-key: K"` or a fetch's line gives it.
  const header = /(["'])[ \t]*([A-Za-z][A-Za-z0-9_.-]{1,80})[ \t]*:[ \t]*([^"'\r\n]{4,400}?)[ \t]*\1/g
  while ((m = header.exec(text)) !== null) {
    const name = m[2] as string
    const value = m[3] as string
    const colon = m[0].indexOf(':', m[1]!.length + name.length)
    push(name, m.index + m[0].indexOf(value, colon + 1), value)
  }
  // Authorization: Bearer <token>, token <token>, Basic <b64>.
  const bearer = /(?:\b(?:Bearer|Basic)|Authorization:\s*token)\s+([A-Za-z0-9._~+/=-]{12,})/g
  while ((m = bearer.exec(text)) !== null) {
    const value = m[1] as string
    const start = m.index + m[0].length - value.length
    if (!NOT_A_VALUE.test(value)) out.push({ start, end: start + value.length })
  }
  // scheme://user:password@host
  const userinfo = /(?:^|[^a-z0-9+.-])[a-z][a-z0-9+.-]{0,15}:\/\/[^\s:@/]{1,256}:([^\s@/]{3,256})@/gi
  while ((m = userinfo.exec(text)) !== null) {
    const value = m[1] as string
    const start = m.index + m[0].length - value.length - 1
    out.push({ start, end: start + value.length })
  }
  return out
}

/**
 * The values a key file assigns to key names (`DB_PASSWORD=...` in a `.env`). Used only to
 * fingerprint what a key-file read touched; never stored.
 */
export function assignedSecrets(text: string, rules: Rules = RULES): string[] {
  try {
    const seen = new Set<string>()
    for (const s of assignmentSpans(text, rules)) {
      const v = text.slice(s.start, s.end)
      if (v.length >= 8) seen.add(v)
    }
    return [...seen]
  } catch {
    return []
  }
}

/**
 * Whether the text gives a value to a key name, as maskSecrets would mask it
 * (`DB_PASSWORD=hunter2` too: a short value is still a value). Unlike
 * assignedSecrets, no length cut. Never throws; a failure counts as a value.
 */
export function hasAssignedValue(text: string, rules: Rules = RULES): boolean {
  try {
    return assignmentSpans(text, rules).length > 0
  } catch {
    return true
  }
}

const ENV_REFERENCE = /^(?:process\.env\.[A-Za-z_$][A-Za-z0-9_$]*|os\.environ\[[^\]]+\]|env\.[A-Za-z_][A-Za-z0-9_]*|\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*)$/

// Try overlapping parts: "key_secret" still has a strong name after its weak first part.
function hasStrongPart(name: string, rules: Rules): boolean {
  const part = new RegExp(rules.secretNamePattern, 'iy')
  for (let start = 0; start < name.length; start++) {
    part.lastIndex = start
    const found = part.exec(name)?.[0].replace(/^[_-]|[_-]$/g, '')
    if (found === undefined || found === 'key' || found === 'dsn' || (found === 'pass' && name === 'pass')) continue
    return true
  }
  return false
}

// People say a password in a sentence instead of assigning it: "the wifi password is X",
// "the PIN for the lab door: X". The word list is short on purpose; `pass` alone is a test pass.
const PROSE_PASSWORD = /(?<![A-Za-z0-9])(pass(?:word|code|phrase)|pin)(?![A-Za-z0-9])(?:[ \t]+for(?:[ \t]+[^\s:=]+){1,4}?)?(?:[ \t]+(?:is|was)(?:[ \t]*:)?[ \t]+|[ \t]*[:=][ \t]*)(?:(["'`])([^"'`\r\n]*)\2|([^\s"'`(){}\[\];,]+))/gi
// Every ASCII punctuation mark but `-` and `_`, which join plain words (auto-generated, per_user).
const SYMBOL = /[!"#$%&'()*+,./:;<=>?@[\\\]^`{|}~]/
const MEMBER_ACCESS = /^[A-Za-z_$][A-Za-z0-9_$]*\.[A-Za-z_$]/
// A password someone gives ends its clause. When more of the sentence follows ("SHA-256
// hashed", "self.pw2 in the fixture") or a call or index does, the words describe it or are code.
// Closing quotes and brackets end a clause too, as when a note quotes what someone said.
const CLAUSE_END = /[ \t]*(?:[\r\n]|$)|[.,;:!?)\]"'\u201d\u2019]+(?:\s|$)/y
// Hyphen compounds that say how a password is kept or sized ("MFA-protected", "4-digit");
// chosen passwords rarely end in these words, so a short list costs little recall.
const DESCRIBED = /-(?:only|protected|compliant|managed|generated|encrypted|hashed|encoded|enabled|based|free|safe|length|digits?|chars?|characters?|bits?|bytes?)$/i
// Backticks around an environment variable's name point to where the password lives.
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/

/** The value after a password word in prose counts unless it reads like an ordinary word. */
function provesPassword(value: string, quoted: boolean): boolean {
  if (value.length < 4 || value.length > 400) return false
  if (NOT_A_VALUE.test(value) || PLACEHOLDER.test(value) || ENV_REFERENCE.test(value)) return false
  if (quoted) return true
  // `bcrypt.hash` in `password = bcrypt.hash(raw)` is code, not a value.
  if (MEMBER_ACCESS.test(value) && !/[0-9]/.test(value)) return false
  if (DESCRIBED.test(value)) return false
  const c = classes(value)
  return c.digit || SYMBOL.test(value) || (c.upper && c.lower)
}

function holdsProsePassword(text: string): boolean {
  PROSE_PASSWORD.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = PROSE_PASSWORD.exec(text)) !== null) {
    const word = m[1] as string
    // Lowercase pin is the version pin of code notes; the personal number is written PIN.
    if (word.toLowerCase() === 'pin' && word !== 'PIN') continue
    if (m[3] !== undefined) {
      const value = m[3].trim()
      if (m[2] === '`' && ENV_NAME.test(value)) continue
      if (provesPassword(value, true)) return true
      continue
    }
    const raw = m[4] as string
    // A sentence's own full stop is not part of the value: "is stored." stays a plain word.
    const value = raw.replace(/[.:!?]+$/, '')
    CLAUSE_END.lastIndex = m.index + m[0].length - raw.length + value.length
    if (!CLAUSE_END.test(text)) continue
    if (provesPassword(value, false)) return true
  }
  return false
}

/**
 * Notes often mention keys in prose. Weak names need a random value with mixed character types;
 * a password word followed by `is`, `was`, `:` or `=` needs a value that is quoted, or that ends
 * its clause and is not a plain word.
 */
export function holdsNoteSecret(text: string, rules: Rules = RULES): boolean {
  try {
    if (findSecrets(text).length > 0) return true
    if (holdsProsePassword(text)) return true
    return assignmentSpans(text, rules).some(span => {
      if (span.name === undefined) return true
      const value = text.slice(span.start, span.end)
      if (PLACEHOLDER.test(value) || ENV_REFERENCE.test(value)) return false
      if (hasStrongPart(snake(span.name), rules)) return true
      return looksRandom(value) && Object.values(classes(value)).filter(Boolean).length >= 2
    })
  } catch {
    return true
  }
}

/** Bind each value to the one named assignment or key format that supplied it. */
export function keyBindings(text: string, rules: Rules, includeAssignments: boolean): { value: string; label: string }[] {
  const bindings: { value: string; label: string }[] = []
  for (const span of scan(text)) {
    const value = text.slice(span.start, span.end)
    bindings.push({ value, label: `kind:${span.id}` })
    const name = /(?:^|[^A-Za-z0-9_.-])["']?([A-Za-z_][A-Za-z0-9_.-]{0,80})["']?\s*[=:]\s*["']?$/.exec(text.slice(Math.max(0, span.start - 128), span.start))?.[1]
    if (name) bindings.push({ value, label: `name:${name}` })
  }
  if (includeAssignments) {
    for (const span of assignmentSpans(text, rules)) {
      const value = text.slice(span.start, span.end)
      if (span.name && value.length >= 8) bindings.push({ value, label: `name:${span.name}` })
    }
  }
  return bindings
}

/**
 * A text safe to preview: each key found by findSecrets keeps its first 4 characters and
 * the rest becomes MASK; values given to key names (`password=...`, `"apiKey": "..."`,
 * `Bearer ...`, `user:pass@`) become MASK whole.
 */
export function maskSecrets(text: string, rules: Rules = RULES): string {
  if (typeof text !== 'string' || text.length === 0) return typeof text === 'string' ? text : ''
  try {
    type Edit = { start: number; end: number; keep: number }
    const edits: Edit[] = []
    for (const s of scan(text)) edits.push({ start: s.start, end: s.end, keep: 4 })
    for (const s of assignmentSpans(text, rules)) edits.push({ start: s.start, end: s.end, keep: 0 })
    if (edits.length === 0) return text
    edits.sort((a, b) => a.start - b.start || b.end - a.end)
    let out = ''
    let at = 0
    for (const e of edits) {
      if (e.end <= at) continue
      const start = Math.max(e.start, at)
      out += text.slice(at, start)
      const keep = start === e.start ? Math.min(e.keep, e.end - e.start) : 0
      out += text.slice(start, start + keep) + MASK
      at = e.end
    }
    return out + text.slice(at)
  } catch {
    // Never hand back unmasked text when masking failed.
    return MASK
  }
}

/** Remember values found in complete fields, including text nested in serialized tool results. */
export function collectLabelValues(fields: readonly string[], rules: Rules, values: Map<string, string>): void {
  function collect(field: string): void {
    for (const span of scan(field)) {
      const value = field.slice(span.start, span.end)
      if (!values.has(value)) values.set(value, value.slice(0, 4) + MASK)
    }
    for (const span of assignmentSpans(field, rules)) {
      const value = field.slice(span.start, span.end)
      values.set(value, MASK)
      // A tool can return JSON while the conversation repeats the decoded password.
      if (span.json && value.includes('\\')) {
        try { values.set(JSON.parse('"' + value + '"'), MASK) } catch { /* Invalid escapes keep the raw mask. */ }
      }
    }
  }
  for (const field of fields) {
    collect(field)
    if (/^\s*[\[{]/.test(field)) {
      try {
        JSON.parse(field, (_key, value) => { if (typeof value === 'string') collect(value); return value })
      } catch { /* Plain text may also start with a bracket. */ }
    }
  }
}

/** Mask a label even when the value was identified in another field or a later turn. */
export function labelMasker(fields: readonly string[], rules: Rules = RULES, values = new Map<string, string>()): (text: string) => string {
  collectLabelValues(fields, rules, values)
  const byLength = [...values.keys()].sort((a, b) => b.length - a.length)
  return text => {
    let masked = text
    const cut = /(?:…|\.{3})$/.exec(masked)
    if (cut) {
      // A previous reader may have clipped a title before a later field identified its value.
      const prefix = masked.slice(0, cut.index)
      let longest = 0
      for (const value of byLength) {
        for (let n = Math.min(value.length - 1, prefix.length); n > longest; n--) {
          if (prefix.endsWith(value.slice(0, n))) { longest = n; break }
        }
      }
      if (longest) masked = prefix.slice(0, -longest) + MASK + cut[0]
    }
    for (const value of byLength) masked = masked.split(value).join(values.get(value)!)
    return maskSecrets(masked, rules)
  }
}

// ------------------------------------------------------------ key files, whole

/** A line's lead a value may sit behind: `path:12:`, `12:` (grep), `+` or `-` (a diff), `  12→` or `12<tab>` (Read). */
const LINE_LEAD = /^(\s*(?:[^\s:]+:\d+[:-]|\d+[:-]|\d+[\t→]|[+-](?![+-]))?\s*(?:export\s+)?)/
/** A name, then `=`, `:` or a run of spaces, then the value: the rest of the line. */
const LINE_VALUE = /^("(?:[^"\\\n]|\\.){1,200}"|'[^'\n]{1,200}'|[A-Za-z_][A-Za-z0-9_.\-\[\]]{0,120})(\s*[=:]\s*|\s+)(\S.*)$/
/** A JSON string that is not a key: a value, masked when 16 characters or more. */
const JSON_VALUE = /"((?:[^"\\\n]|\\.){16,})"(?!\s*:)/g

function maskLine(line: string): string {
  const lead = LINE_LEAD.exec(line)?.[1] ?? ''
  const rest = line.slice(lead.length)
  const m = LINE_VALUE.exec(rest)
  if (m) {
    const value = m[3] as string
    // A JSON or YAML object opening (`"auths": {`) holds no value of its own.
    if (/^[\[{]\s*$/.test(value)) return line
    // Keep a trailing comma of a JSON or YAML list item readable.
    const tail = /,\s*$/.test(value) ? ',' : ''
    return `${lead}${m[1]}${m[2]}${MASK}${tail}`
  }
  // JSON on one line (docker's config.json): its string values, never cut at an `=` inside one.
  if (/^[\[{]/.test(rest.trimStart())) return lead + rest.replace(JSON_VALUE, `"${MASK}"`)
  // A token alone on its line (a token file, a base64 line): the whole word.
  if (/^[^\s\[\]{}"'=]{12,}={0,2}$/.test(rest.trim())) return `${lead}${MASK}`
  // No name at the start (`//registry/:_authToken=...`, a JSON object on one line).
  const eq = rest.indexOf('=')
  if (eq !== -1 && eq < rest.length - 1) return `${lead}${rest.slice(0, eq + 1)}${MASK}`
  return lead + rest.replace(JSON_VALUE, `"${MASK}"`)
}

/**
 * A key file's text safe to preview: on every line, whatever follows a name and its
 * `=`, `:` or spaces is MASK (behind a grep or diff prefix too), so `.netrc`'s
 * `password`, `.pgpass`'s fields, an `.npmrc` token and values under names no list
 * knows are hidden; JSON string values of 16 characters or more are MASK as well.
 * Section headers, comments and blank lines stay; keys found by format are masked
 * first. For rows whose category is `secret`.
 */
export function maskKeyFile(text: string, rules: Rules = RULES): string {
  if (typeof text !== 'string' || text.length === 0) return typeof text === 'string' ? text : ''
  try {
    return maskSecrets(text, rules)
      .split('\n')
      .map(line => (line.trimStart().startsWith('#') || line.includes('PRIVATE KEY-----') ? line : maskLine(line)))
      .join('\n')
  } catch {
    return MASK
  }
}

// ------------------------------------------------------------ fingerprints

const HEX = '0123456789abcdef'

function hex8(bytes: Uint8Array): string {
  let hex = ''
  for (let i = 0; i < 8; i++) {
    const b = bytes[i] as number
    hex += (HEX[b >> 4] as string) + (HEX[b & 15] as string)
  }
  return hex
}

/** SHA-256 of salt + secret, first 16 hex characters. The same key gives the same print on one install. */
export async function fingerprint(secret: string, salt: string): Promise<string> {
  const data = new TextEncoder().encode(salt + secret)
  return hex8(new Uint8Array(await crypto.subtle.digest('SHA-256', data)))
}

/** Rounds of SHA-256 for a value a guess could find (`DB_PASSWORD=Summer2024!`). */
const SLOW_ROUNDS = 100_000

// Slow prints by the fast print of the value, never by the value: memory only, for the load.
const slowHeld = new Map<string, string>()
const SLOW_HELD = 4096

/** One fixed-width rolling window finds candidate lengths in a single pass over an input. */
const WINDOW = 8
const WINDOW_POWER = 31 ** (WINDOW - 1) >>> 0
const weakPrefixes = new Map<number, Set<number>>()

function indexWeakValue(value: string): void {
  if (value.length < WINDOW) return
  let prefix = 0
  for (let i = 0; i < WINDOW; i++) prefix = (Math.imul(prefix, 31) + value.charCodeAt(i)) >>> 0
  const lengths = weakPrefixes.get(prefix) ?? new Set<number>()
  lengths.add(value.length)
  weakPrefixes.set(prefix, lengths)
}

/** The held slow prints of earlier key values that appear in `text`. */
export async function knownInputFingerprints(text: string, salt: string): Promise<string[]> {
  if (!weakPrefixes.size || text.length < WINDOW) return []
  const found = new Set<string>()
  let prefix = 0
  for (let i = 0; i < text.length; i++) {
    if (i >= WINDOW) prefix -= Math.imul(text.charCodeAt(i - WINDOW), WINDOW_POWER)
    prefix = (Math.imul(prefix, 31) + text.charCodeAt(i)) >>> 0
    const start = i + 1 - WINDOW
    const lengths = start >= 0 ? weakPrefixes.get(prefix) : undefined
    if (!lengths) continue
    for (const length of lengths) {
      if (start + length > text.length) continue
      const print = await knownSlowFingerprint(text.slice(start, start + length), salt)
      if (print) found.add(print)
    }
  }
  return [...found]
}

/** Reuse an earlier key read's expensive print when the value is later supplied as input. */
export async function knownSlowFingerprint(secret: string, salt: string): Promise<string | undefined> {
  return slowHeld.get(await fingerprint(secret, `slow:${salt}:`))
}

/**
 * The print of a value a person may have chosen (a password in a key file):
 * salted SHA-256 iterated SLOW_ROUNDS times, first 16 hex characters, so a
 * dictionary guess costs SLOW_ROUNDS hashes, not one. Only `digest` exists in
 * the mod's environment (no PBKDF2), hence the plain iteration. Cached for the
 * load under the value's fast print, never under the value.
 */
export async function slowFingerprint(secret: string, salt: string): Promise<string> {
  const key = await fingerprint(secret, `slow:${salt}:`)
  const held = slowHeld.get(key)
  if (held !== undefined) return held
  let digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`kite-slow:${salt}:${secret}`)))
  for (let i = 1; i < SLOW_ROUNDS; i++) digest = new Uint8Array(await crypto.subtle.digest('SHA-256', digest))
  const print = hex8(digest)
  if (slowHeld.size >= SLOW_HELD) {
    slowHeld.clear()
    weakPrefixes.clear()
  }
  indexWeakValue(secret)
  slowHeld.set(key, print)
  return print
}
