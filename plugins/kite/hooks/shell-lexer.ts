// Shell words retain their quoting and dynamic parts for the classifier and its carry observer.

/** Marks a part of a word that only the running shell could know. */
export const DYN = '\u0000'
/** `$NAME` / `${NAME}` before expansion: VAR_OPEN NAME VAR_CLOSE, filled in later from variables the command set. */
export const VAR_OPEN = '\u0001'
const VAR_CLOSE = '\u0002'
export const VAR_RE = /\u0001([A-Za-z_][A-Za-z0-9_]*)\u0002/g

export type ShellWord = {
  /** Text after quote removal; dynamic parts are DYN. */
  v: string
  /** Any part was quoted. */
  quoted: boolean
  /** Holds a variable, a substitution or an unquoted glob. */
  dyn: boolean
  /** Variable names it expands. */
  vars: string[]
  /** Literal spelling before a known shell variable was expanded, for carry attribution. */
  literal?: string
  /** Only set on an observed heredoc delimiter. */
  heredoc?: string
}

export type ShellToken =
  | { t: 'w'; w: ShellWord }
  | { t: 'op'; v: string }
  | { t: 'r'; v: string; target?: ShellWord }

type Lexed = { toks: ShellToken[]; subs: string[]; broken: boolean }

const OP_CHARS = new Set([';', '&', '|', '<', '>', '(', ')', '\n'])

function isSpace(c: string | undefined): boolean {
  return c === ' ' || c === '\t' || c === '\r'
}

/** Index just past the `)` that closes a `$(` or `(` opened right before `i`. Heredoc- and quote-aware. */
function findClose(s: string, i: number, open = '(', close = ')'): number {
  let depth = 1
  const pending: Array<{ delim: string; strip: boolean }> = []
  while (i < s.length) {
    const c = s[i] as string
    if (c === '\\') {
      i += 2
      continue
    }
    if (c === "'") {
      const j = s.indexOf("'", i + 1)
      if (j === -1) return -1
      i = j + 1
      continue
    }
    if (c === '"') {
      i++
      while (i < s.length && s[i] !== '"') {
        if (s[i] === '\\') i++
        else if (s[i] === '$' && s[i + 1] === '(') {
          const j = findClose(s, i + 2)
          if (j === -1) return -1
          i = j - 1
        } else if (s[i] === '`') {
          const j = s.indexOf('`', i + 1)
          if (j === -1) return -1
          i = j
        }
        i++
      }
      i++
      continue
    }
    if (c === '`') {
      const j = s.indexOf('`', i + 1)
      if (j === -1) return -1
      i = j + 1
      continue
    }
    if (c === '<' && s[i + 1] === '<' && s[i + 2] !== '<') {
      let j = i + 2
      let strip = false
      if (s[j] === '-') {
        strip = true
        j++
      }
      while (isSpace(s[j])) j++
      let delim = ''
      while (j < s.length && !isSpace(s[j]) && !OP_CHARS.has(s[j] as string)) {
        const d = s[j] as string
        if (d !== '"' && d !== "'" && d !== '\\') delim += d
        j++
      }
      if (delim) pending.push({ delim, strip })
      i = j
      continue
    }
    if (c === '\n' && pending.length > 0) {
      i = skipHeredocs(s, i + 1, pending)
      pending.length = 0
      continue
    }
    if (c === '#' && (i === 0 || isSpace(s[i - 1]) || s[i - 1] === '\n')) {
      while (i < s.length && s[i] !== '\n') i++
      continue
    }
    if (c === open) depth++
    else if (c === close) {
      depth--
      if (depth === 0) return i + 1
    }
    i++
  }
  return -1
}

/** Skips heredoc bodies starting at `i` (the line after the operator); returns the index after the last delimiter line. */
function skipHeredocs(s: string, i: number, pending: Array<{ delim: string; strip: boolean; word?: ShellWord }>): number {
  for (const h of pending) {
    const start = i
    while (i <= s.length) {
      const lineStart = i
      const nl = s.indexOf('\n', i)
      const lineEnd = nl === -1 ? s.length : nl
      let line = s.slice(i, lineEnd)
      if (h.strip) line = line.replace(/^\t+/, '')
      i = nl === -1 ? s.length : nl + 1
      if (line === h.delim) {
        if (h.word) h.word.heredoc = s.slice(start, lineStart).replace(/\n$/, '')
        break
      }
      if (nl === -1) break
    }
  }
  return i
}

export function lex(s: string, home: string, observe = false): Lexed {
  const toks: ShellToken[] = []
  const subs: string[] = []
  let broken = false
  let i = 0
  const pending: Array<{ delim: string; strip: boolean; word?: ShellWord }> = []

  const readWord = (): ShellWord | undefined => {
    let v = ''
    let quoted = false
    let dyn = false
    const vars: string[] = []
    let started = false
    const atStart = () => !started && v === ''

    const dollar = () => {
      // at s[i] === '$'
      const n = s[i + 1]
      if (n === '(' && s[i + 2] === '(') {
        const j = findClose(s, i + 3)
        if (j === -1) {
          broken = true
          i = s.length
        } else i = j + (s[j] === ')' ? 1 : 0)
        v += DYN
        dyn = true
        return
      }
      if (n === '(') {
        const j = findClose(s, i + 2)
        if (j === -1) {
          broken = true
          subs.push(s.slice(i + 2))
          i = s.length
        } else {
          subs.push(s.slice(i + 2, j - 1))
          i = j
        }
        v += DYN
        dyn = true
        return
      }
      if (n === '{') {
        const j = findClose(s, i + 2, '{', '}')
        const inner = j === -1 ? s.slice(i + 2) : s.slice(i + 2, j - 1)
        i = j === -1 ? s.length : j
        const name = /^[#!]?([A-Za-z_][A-Za-z0-9_]*)/.exec(inner)?.[1]
        if (name === 'HOME' && inner === 'HOME') {
          v += home
          return
        }
        if (name) vars.push(name)
        if (name && inner === name) {
          v += VAR_OPEN + name + VAR_CLOSE
          dyn = true
          return
        }
        const inner$ = inner.indexOf('$(')
        if (inner$ !== -1) {
          const k = findClose(inner, inner$ + 2)
          if (k !== -1) subs.push(inner.slice(inner$ + 2, k - 1))
        }
        v += DYN
        dyn = true
        return
      }
      if (n !== undefined && /[A-Za-z_]/.test(n)) {
        let j = i + 1
        while (j < s.length && /[A-Za-z0-9_]/.test(s[j] as string)) j++
        const name = s.slice(i + 1, j)
        i = j
        if (name === 'HOME') {
          v += home
          return
        }
        vars.push(name)
        v += VAR_OPEN + name + VAR_CLOSE
        dyn = true
        return
      }
      if (n !== undefined && /[@*#?$!0-9-]/.test(n)) {
        i += 2
        v += DYN
        dyn = true
        return
      }
      if (n === "'") {
        // ANSI-C quoting
        i += 2
        quoted = true
        while (i < s.length && s[i] !== "'") {
          if (s[i] === '\\' && i + 1 < s.length) {
            const e = s[i + 1] as string
            v += e === 'n' ? '\n' : e === 't' ? '\t' : e === 'r' ? '\r' : e
            i += 2
          } else {
            v += s[i]
            i++
          }
        }
        i++
        return
      }
      v += '$'
      i++
    }

    while (i < s.length) {
      const c = s[i] as string
      if (isSpace(c) || OP_CHARS.has(c)) {
        // `<(` / `>(` inside a word is a process substitution only at word start; elsewhere it ends the word.
        break
      }
      if (c === '\\') {
        if (s[i + 1] === '\n') {
          i += 2
          continue
        }
        if (i + 1 < s.length) v += s[i + 1]
        i += 2
        started = true
        quoted = true
        continue
      }
      if (c === "'") {
        const j = s.indexOf("'", i + 1)
        quoted = true
        started = true
        if (j === -1) {
          broken = true
          v += s.slice(i + 1)
          i = s.length
        } else {
          v += s.slice(i + 1, j)
          i = j + 1
        }
        continue
      }
      if (c === '"') {
        quoted = true
        started = true
        i++
        while (i < s.length && s[i] !== '"') {
          const d = s[i] as string
          if (d === '\\' && i + 1 < s.length) {
            const e = s[i + 1] as string
            if (e === '\n') {
              i += 2
              continue
            }
            v += '$`"\\'.includes(e) ? e : '\\' + e
            i += 2
            continue
          }
          if (d === '$') {
            dollar()
            continue
          }
          if (d === '`') {
            const j = s.indexOf('`', i + 1)
            if (j === -1) {
              broken = true
              subs.push(s.slice(i + 1))
              i = s.length
            } else {
              subs.push(s.slice(i + 1, j).replace(/\\`/g, '`'))
              i = j + 1
            }
            v += DYN
            dyn = true
            continue
          }
          v += d
          i++
        }
        if (i >= s.length) broken = true
        i++
        continue
      }
      if (c === '$') {
        started = true
        dollar()
        continue
      }
      if (c === '`') {
        started = true
        const j = s.indexOf('`', i + 1)
        if (j === -1) {
          broken = true
          subs.push(s.slice(i + 1))
          i = s.length
        } else {
          subs.push(s.slice(i + 1, j).replace(/\\`/g, '`'))
          i = j + 1
        }
        v += DYN
        dyn = true
        continue
      }
      if (c === '~' && atStart()) {
        const n = s[i + 1]
        if (n === undefined || n === '/' || isSpace(n) || OP_CHARS.has(n)) {
          v += home
          i++
          started = true
          continue
        }
      }
      v += c
      i++
      started = true
    }
    if (!started && v === '') return undefined
    return { v, quoted, dyn: dyn || /[*?]/.test(v), vars }
  }

  const skipSpaces = () => {
    while (i < s.length && (isSpace(s[i]) || (s[i] === '\\' && s[i + 1] === '\n'))) i += isSpace(s[i]) ? 1 : 2
  }

  while (i < s.length) {
    skipSpaces()
    if (i >= s.length) break
    const c = s[i] as string
    const n = s[i + 1]
    if (c === '#') {
      while (i < s.length && s[i] !== '\n') i++
      continue
    }
    if (c === '\n') {
      toks.push({ t: 'op', v: ';' })
      i++
      if (pending.length > 0) {
        i = skipHeredocs(s, i, pending)
        pending.length = 0
      }
      continue
    }
    if ((c === '<' || c === '>') && n === '(') {
      const j = findClose(s, i + 2)
      if (j === -1) {
        broken = true
        subs.push(s.slice(i + 2))
        i = s.length
      } else {
        subs.push(s.slice(i + 2, j - 1))
        i = j
      }
      toks.push({ t: 'w', w: { v: DYN, quoted: false, dyn: true, vars: [] } })
      continue
    }
    if (c === '&' && n === '>') {
      const op = s[i + 2] === '>' ? '&>>' : '&>'
      i += op.length
      skipSpaces()
      const target = readWord()
      toks.push({ t: 'r', v: op, target })
      continue
    }
    if (c === '<' || c === '>') {
      let op: string
      if (c === '<') {
        if (n === '<' && s[i + 2] === '<') op = '<<<'
        else if (n === '<' && s[i + 2] === '-') op = '<<-'
        else if (n === '<') op = '<<'
        else if (n === '&') op = '<&'
        else if (n === '>') op = '<>'
        else op = '<'
      } else {
        if (n === '>') op = '>>'
        else if (n === '&') op = '>&'
        else if (n === '|') op = '>|'
        else op = '>'
      }
      i += op.length
      skipSpaces()
      const target = readWord()
      if ((op === '<<' || op === '<<-') && target) {
        pending.push({ delim: target.v.replace(new RegExp(DYN, 'g'), ''), strip: op === '<<-', word: observe ? target : undefined })
      }
      toks.push({ t: 'r', v: op, target })
      continue
    }
    if (c === '|') {
      const op = n === '|' ? '||' : n === '&' ? '|&' : '|'
      toks.push({ t: 'op', v: op })
      i += op.length
      continue
    }
    if (c === '&') {
      const op = n === '&' ? '&&' : '&'
      toks.push({ t: 'op', v: op })
      i += op.length
      continue
    }
    if (c === ';') {
      const op = n === ';' ? ';;' : n === '&' ? ';&' : ';'
      toks.push({ t: 'op', v: op })
      i += op.length
      continue
    }
    if (c === '(' || c === ')') {
      toks.push({ t: 'op', v: c })
      i++
      continue
    }
    const start = i
    const w = readWord()
    if (w === undefined) {
      i = Math.max(i, start + 1)
      continue
    }
    // `2>`, `2>>`, `0<`: a file descriptor number glued to a redirection.
    if (/^\d+$/.test(w.v) && !w.quoted && (s[i] === '<' || s[i] === '>')) continue
    toks.push({ t: 'w', w })
  }
  return { toks, subs, broken }
}
