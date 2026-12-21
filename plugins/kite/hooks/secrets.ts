/** `clientSecret` as `client_secret`: the form secret names are matched in. */
export function snake(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
}

export const SECRET_NAME = '(^|[_-])(api[_-]?key|access[_-]?key|secret|secret[_-]?key|token|auth[_-]?token|access[_-]?token|refresh[_-]?token|passw(or)?d|passwd|pass|credentials?|private[_-]?key|session[_-]?key|(gh|github|gitlab)[_-]?pat|dsn|key|database[_-]?url)($|[_-])'
export const secretName = new RegExp(SECRET_NAME, 'i')

export const MASK = '••••••••'

type Span = { start: number; end: number }

type Pattern = {
  /** Global regex. Group 1 is the secret. A leading boundary is matched by the regex itself. */
  re: RegExp
  check: (secret: string) => boolean
}

// Words that mark a value copied from documentation or a template.
export const PLACEHOLDER = /example|sample|dummy|placeholder|your[_-]?|xxxx|redacted|changeme|change[_-]me|fake|insert|replace[_-]?me|\.\.\.|<|>|\{\{/i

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
export function looksRandom(body: string, full: string = body, minimum = 12): boolean {
  if (body.length < minimum) return false
  if (PLACEHOLDER.test(full)) return false
  if (hasRun(body, 5)) return false
  const distinct = new Set(body).size
  if (distinct < Math.min(10, Math.ceil(body.length / 2))) return false
  const min = body.length <= 20 ? 3.0 : 3.5
  return entropy(body) >= min
}

export const classes = (s: string) => ({
  upper: /[A-Z]/.test(s),
  lower: /[a-z]/.test(s),
  digit: /[0-9]/.test(s),
})

// Leading and trailing boundaries: the text's edge or a character that cannot be part of a key.
const L = '(?:^|[^A-Za-z0-9_-])'
const T = '(?![A-Za-z0-9_-])'

export const PATTERNS: Pattern[] = [
  {
    re: new RegExp(L + '(sk-ant-[A-Za-z0-9_-]{32,})' + T, 'g'),
    check: s => {
      const body = s.slice(7)
      const c = classes(body)
      return body.length >= 32 && c.upper && c.lower && c.digit && looksRandom(body.replace(/^(api|admin|oat|sid)\d\d-/, ''), s)
    },
  },
  {
    re: new RegExp(L + '(sk-or-v1-[0-9a-f]{64})' + T, 'g'),
    check: s => looksRandom(s.slice(9), s),
  },
  {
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
    re: new RegExp(L + '((?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,})' + T, 'g'),
    check: s => looksRandom(s.slice(4), s),
  },
  {
    re: new RegExp(L + '(github_pat_[A-Za-z0-9_]{60,})' + T, 'g'),
    check: s => looksRandom(s.slice(11), s),
  },
  {
    re: new RegExp(L + '((?:AKIA|ASIA)[A-Z0-9]{16})' + T, 'g'),
    check: s => {
      const body = s.slice(4)
      return !PLACEHOLDER.test(s) && !hasRun(body, 5) && new Set(body).size >= 8 && entropy(body) >= 3.0
    },
  },
  {
    re: new RegExp(L + '(xox[abposr]-[A-Za-z0-9-]{10,})' + T, 'g'),
    check: s => {
      const body = s.slice(5)
      return body.length >= 20 && /[0-9]/.test(body) && looksRandom(body.replace(/-/g, ''), s)
    },
  },
  {
    re: new RegExp(L + '(AIza[0-9A-Za-z_-]{35})' + T, 'g'),
    check: s => looksRandom(s.slice(4), s),
  },
  {
    re: new RegExp(L + '((?:sk|rk)_live_[0-9A-Za-z]{24,})' + T, 'g'),
    check: s => looksRandom(s.slice(8), s),
  },
  {
    re: /(https:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9_/-]{20,})/g,
    check: s => {
      const last = s.slice(s.lastIndexOf('/') + 1)
      return last.length >= 16 && looksRandom(last, s)
    },
  },
  {
    re: new RegExp(L + '(glpat-[A-Za-z0-9_-]{20,})' + T, 'g'),
    check: s => looksRandom(s.slice(6), s),
  },
  {
    re: new RegExp(L + '(npm_[A-Za-z0-9]{36})' + T, 'g'),
    check: s => looksRandom(s.slice(4), s),
  },
]

const PEM_HEADER = /-----BEGIN ((?:[A-Z0-9]+ )*)PRIVATE KEY( BLOCK)?-----/g
const B64 = /[A-Za-z0-9+/=]/

/** Private key blocks: the body between the header and the footer (the header stays readable). */
export function pemSpans(text: string, out: Span[], whole = false): void {
  if (!text.includes('PRIVATE KEY')) return
  PEM_HEADER.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = PEM_HEADER.exec(text)) !== null) {
    const after = m.index + m[0].length
    // The body runs to the next marker (a footer, or the next header): one pass over the text in all.
    const marker = text.indexOf('-----', after)
    const closed = marker !== -1 && text.startsWith('-----END', marker)
    const limit = marker === -1 ? text.length : marker
    const stop = whole ? limit : Math.min(limit, after + 65536)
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
    if (first === -1) continue
    if (whole && closed) {
      if (text.slice(first - 1, last + 2) === '[secret]') continue
      out.push({ start: first, end: last + 1 })
      PEM_HEADER.lastIndex = marker
      continue
    }
    if (count < 64) continue
    if (/\.\.\.|xxxx|example/i.test(text.slice(first, last + 1))) continue
    if (entropy(chars) < 4.5) continue
    out.push({ start: first, end: last + 1 })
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
      if (p.check(secret)) spans.push({ start, end: start + secret.length })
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

export function hasKey(text: string): boolean {
  return scan(text).length > 0
}

export const NOT_A_VALUE = /^(true|false|null|none|undefined|nil|yes|no|string|number|boolean|bool|str|int|integer|float|any|unknown|object|bytes|optional|required|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|<[^>]*>|\*+|•+)[?;,]?$/i

type ValueSpan = { start: number; end: number; name?: string; json?: boolean }

/** Values given to names that hold keys: `API_KEY=...`, `password: ...`, `"clientSecret": "..."`. */
export function assignmentSpans(text: string): ValueSpan[] {
  const out: ValueSpan[] = []
  const push = (name: string, valueStart: number, value: string, json = false) => {
    const v = value.trim()
    if (v.length < 4 || NOT_A_VALUE.test(v)) return
    if (!secretName.test(snake(name))) return
    const lead = value.indexOf(v)
    out.push({ start: valueStart + lead, end: valueStart + lead + v.length, name, json })
  }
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

export function maskSecrets(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return typeof text === 'string' ? text : ''
  try {
    type Edit = { start: number; end: number; keep: number }
    const edits: Edit[] = []
    for (const s of scan(text)) edits.push({ start: s.start, end: s.end, keep: 4 })
    for (const s of assignmentSpans(text)) edits.push({ start: s.start, end: s.end, keep: 0 })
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
