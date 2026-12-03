// Reads a shell command the way a shell would split it, and names what it reads,
// whether it fetches a key, whether it sends something out, and whether it pulls in
// text other people wrote. Pure: no I/O, no `$`. Never runs anything.

import { displayPath, isSecretName, resolvePath, RULES, secretDirRule, secretFileRule } from './rules'
import type { ReadSpec, Rules } from './rules'

export type ParsedCommand = {
  /** Absolute paths whose content (or matching lines) came back. */
  reads: string[]
  /** Absolute paths only listed or counted (ls, find, wc): names, not content. */
  lists: string[]
  /** The subset of `reads` that a search command (grep, rg) looked through. */
  searches: string[]
  /**
   * The subset of `reads` a whole reader (cat, less) printed to the output
   * itself, not down a pipe: what came back holds each of them whole.
   */
  wholes: string[]
  /**
   * Absolute paths the command wrote or made (a redirect's target, `tee`,
   * `touch`, the destination of cp, mv, rsync or an encoder, an `--output`).
   * Names only: what the agent made in this session is not the person's.
   */
  writes: string[]
  /** Folders the command made (`mkdir`): everything under them is the agent's own. */
  madeDirs: string[]
  /** Absolute local paths a send step carries out (curl -d @file, scp file host:). */
  uploads: string[]
  /** Display form of the first key command (`gh auth token`, `cat ~/.aws/credentials`). */
  secretCommand?: string
  /** Rule id that named it (`secret.command.gh_token`, `secret.file.aws`). */
  secretRuleId?: string
  /** Display form of the first send step (`git push`, `curl -d api.example.com/v1`). */
  outbound?: string
  outboundRuleId?: string
  /** Display form of the first external read (`api.github.com/repos/x/y`, `gh issue view 12`). */
  external?: string
  externalKind?: 'web' | 'external_text'
  externalRuleId?: string
  /** The external read is a web request carrying a query string. */
  externalHasQuery?: boolean
  /** Display heads of the commands, in order (at most 8). */
  heads: string[]
  /**
   * Commands that wrote words of their own to the output, one per run
   * (`echo`, `printf`, `pwd`, `date`), unless their output went to a file:
   * a listing's lines beside theirs are not all names.
   */
  printers: string[]
  /**
   * Searches asked only for the files that matched (`grep -l`, `rg --files`),
   * one per run: their output lines are paths, a listing of names.
   */
  nameSearches: string[]
  /** Some part of the command could not be named (a script, a variable path, an unknown tool). */
  unknown: boolean
}

// ---------------------------------------------------------------------------
// Lexer

/** Marks a part of a word that only the running shell could know. */
const DYN = '\u0000'
/** `$NAME` / `${NAME}` before expansion: VAR_OPEN NAME VAR_CLOSE, filled in when the command runs. */
const VAR_OPEN = '\u0001'
const VAR_CLOSE = '\u0002'
const VAR_RE = /\u0001([A-Za-z_][A-Za-z0-9_]*)\u0002/g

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
type Word = ShellWord

/** A single executable command, passed only to an in-memory observer. */
export type ShellStep = {
  cwd: string
  name: string
  args: ShellWord[]
  stdin: string[]
  ghHost?: string
  outboundRule?: string
}

type Tok =
  | { t: 'w'; w: Word }
  | { t: 'op'; v: string }
  | { t: 'r'; v: string; target?: Word }

type Lexed = { toks: Tok[]; subs: string[]; broken: boolean }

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
function skipHeredocs(s: string, i: number, pending: Array<{ delim: string; strip: boolean; word?: Word }>): number {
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

function lex(s: string, home: string, observe = false): Lexed {
  const toks: Tok[] = []
  const subs: string[] = []
  let broken = false
  let i = 0
  const pending: Array<{ delim: string; strip: boolean; word?: Word }> = []

  const readWord = (): Word | undefined => {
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

// ---------------------------------------------------------------------------
// Commands

type Simple = {
  words: Word[]
  redirs: Array<{ v: string; target?: Word }>
  /** Its output goes down a pipe (`|`, `|&`) into the next command. */
  piped?: boolean
}

type Unit = { kind: 'cmd'; cmd: Simple } | { kind: 'open' } | { kind: 'close' }

function split(toks: Tok[]): Unit[] {
  const out: Unit[] = []
  let cur: Simple = { words: [], redirs: [] }
  const flush = () => {
    if (cur.words.length > 0 || cur.redirs.length > 0) out.push({ kind: 'cmd', cmd: cur })
    cur = { words: [], redirs: [] }
  }
  for (const t of toks) {
    if (t.t === 'w') cur.words.push(t.w)
    else if (t.t === 'r') cur.redirs.push({ v: t.v, target: t.target })
    else if (t.v === '(') {
      flush()
      out.push({ kind: 'open' })
    } else if (t.v === ')') {
      flush()
      out.push({ kind: 'close' })
    } else {
      if ((t.v === '|' || t.v === '|&') && cur.words.length > 0) cur.piped = true
      flush()
    }
  }
  flush()
  return out
}

/**
 * For each unit, whether a later stage of its pipeline drops the values
 * (`env | cut -d= -f1`, `cat .env | wc -l`, `printenv | grep -c KEY`): what comes back
 * is names or counts, never a value. One pass from the end.
 */
function droppedStages(units: Unit[]): boolean[] {
  const out = new Array<boolean>(units.length).fill(false)
  for (let k = units.length - 2; k >= 0; k--) {
    const u = units[k] as Unit
    const next = units[k + 1] as Unit
    if (u.kind !== 'cmd' || !u.cmd.piped || next.kind !== 'cmd') continue
    out[k] = isValueDropper(next.cmd.words.map(w => w.v)) || (out[k + 1] as boolean)
  }
  return out
}

function isValueDropper(argv: string[]): boolean {
  const name = baseName(argv[0] ?? '')
  const args = argv.slice(1)
  if (name === 'wc') return true
  if (name === 'cut') {
    const delim = args.some((a, k) => a === '-d=' || a === '--delimiter==' || (a === '-d' && args[k + 1] === '='))
    const first = args.some((a, k) => a === '-f1' || a === '--fields=1' || (a === '-f' && args[k + 1] === '1'))
    return delim && first
  }
  if (name === 'grep' || name === 'egrep' || name === 'fgrep' || name === 'rg') {
    return args.some(a => a === '--count' || a === '--quiet' || a === '--silent' || a === '--files-with-matches' || /^-[A-Za-z]*[cqlL][A-Za-z]*$/.test(a))
  }
  if (name === 'awk') {
    const sep = args.some((a, k) => a === '-F=' || (a === '-F' && args[k + 1] === '='))
    return sep && args.some(a => /^\{\s*print \$1;?\s*\}$/.test(a.trim()))
  }
  if (name === 'sed') return args.some(a => /^s(.)=\.\*\$?\1\1g?$/.test(a))
  return false
}

/** Commands whose output is a file whole; any other read (head, grep, sed) is a part. */
export const WHOLE_READERS = new Set(['cat', 'bat', 'batcat', 'less', 'more', 'tac', 'nl', 'textutil', 'pdftotext', 'zcat', 'gzcat', 'plutil', 'xmllint', 'iconv'])

type State = {
  visit?: (step: ShellStep) => void
  step?: ShellStep
  stdin?: string[]
  ghHost?: string
  cwd: string
  home: string
  rules: Rules
  out: ParsedCommand
  depth: number
  /** Words of this command come from stdin or a loop (xargs, for): paths are not known. */
  dynamicArgs: boolean
  /** Shell variables the command set earlier (`S=/tmp/x; cat $S/a`). */
  vars: Map<string, string>
  /** A later pipe stage drops the values: reads come back as names or counts only. */
  dropValues?: boolean
  /** This command's output goes down a pipe or into the outer command's words, not to the output itself. */
  piped?: boolean
  /** This command's output goes to a file (`> x`), not to the output. */
  toFile?: boolean
}

const MAX_DEPTH = 6

function addUnique(list: string[], v: string): void {
  if (!list.includes(v)) list.push(v)
}

function head(state: State, text: string): void {
  if (state.out.heads.length < 8 && text) addUnique(state.out.heads, text.length > 120 ? text.slice(0, 117) + '...' : text)
}

// --- display text
//
// What a target may show is built from an allow-list, never cut from the
// command: a command's own name, a known subcommand word, a path, a host
// with its path's long or id-like segments replaced. A positional word
// (inline code, a message, a password, a query) never reaches a target.

const NAME_WORD = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/
const SUB_WORD = /^[a-z][a-z0-9:_-]{0,23}$/
const ENTRY_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/
const HOST_TEXT = /^(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9-]{0,62})(?:\.[A-Za-z0-9-]{1,63})*)$/
const SCRIPT_PATH = /^[A-Za-z0-9_./~@+-]{1,200}\.(?:py|js|mjs|cjs|ts|mts|cts|tsx|jsx|sh|bash|zsh|rb|pl|php|swift|lua|r|jl|go|ps1)$/i
/** Shown as `node x.js`: the script path is a path. */
const SCRIPT_RUNNERS = new Set(['node', 'deno', 'bun', 'python', 'python3', 'ruby', 'perl', 'php', 'swift', 'lua', 'Rscript', 'julia', 'tsx', 'ts-node', 'osascript', 'pwsh', 'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish'])
/** Shown as `npm test`: the first word is a subcommand of the tool, not data. */
const SUBCOMMAND_TOOLS = new Set([
  'git', 'gh', 'npm', 'pnpm', 'yarn', 'bun', 'deno', 'npx', 'pnpx', 'bunx', 'docker', 'podman', 'kubectl', 'helm', 'cargo', 'rustup',
  'go', 'uv', 'uvx', 'pip', 'pip3', 'pipx', 'poetry', 'conda', 'brew', 'port', 'apt', 'apt-get', 'make', 'just', 'terraform',
  'gradle', 'mvn', 'dotnet', 'swift', 'xcrun', 'xcodebuild', 'aws', 'gcloud', 'az', 'firebase', 'vercel', 'netlify', 'wrangler',
  'supabase', 'fly', 'flyctl', 'heroku', 'claude', 'codex', 'flutter', 'dart', 'pod', 'bundle', 'rails', 'rake', 'mix', 'zig',
  'nix', 'systemctl', 'launchctl', 'tmux', 'rclone', 'gsutil', 'ollama', 'pytest', 'jest', 'vitest', 'tsc', 'eslint', 'prettier',
  'turbo', 'nx', 'lerna', 'composer', 'ansible', 'vagrant', 'pulumi', 'gem', 'cmake', 'ninja', 'meson', 'bazel',
])

/** A command's own name, shown only when it reads as one. */
export function commandName(v: string): string {
  const name = v.slice(v.lastIndexOf('/') + 1)
  return NAME_WORD.test(name) ? name : 'command'
}

/** A subcommand word (`push`, `run`, `get`): lowercase, short, not a path or text. */
export function subcommandWord(v: string | undefined): string | undefined {
  return v !== undefined && SUB_WORD.test(v) ? v : undefined
}

/** A host shown as a destination: a domain or an address, nothing else. */
export function hostText(v: string): string | undefined {
  const host = v.trim().toLowerCase()
  return host.length <= 253 && HOST_TEXT.test(host) ? host : undefined
}

/** A version segment (`v1`, `v2beta1`): kept, though it mixes digits and letters. */
const VERSION_SEGMENT = /^v\d+(?:\.\d+)*(?:[a-z]+\d*)?$/i

/** Whether a URL path segment may carry an id, a token or someone's data. */
function isTokenLike(seg: string): boolean {
  if (seg.length >= 16) return true
  if (/[:@=%~+,;!$&'*]/.test(seg)) return true
  if (/^\d{10,}$/.test(seg)) return true
  const hasDigit = /[0-9]/.test(seg)
  const hasLetter = /[A-Za-z]/.test(seg)
  return hasDigit && hasLetter && seg.length >= 4 && !VERSION_SEGMENT.test(seg)
}

/**
 * A URL path for display: every segment that is long (16 or more characters),
 * mixes digits and letters, or holds a separator a token or an address
 * carries, becomes `…`; the rest are kept. `/services/T0A/B0B/xyz…` shows
 * as `/services/…/…/…`, `/repos/o/r/issues/12` as is.
 */
export function maskPath(path: string): string {
  if (path === '') return ''
  return path
    .split('/')
    .map(seg => (seg === '' || !isTokenLike(seg) ? seg : '…'))
    .join('/')
}

/** `name sub` for a tool with subcommands, `runner script.py` for a script, else the name alone. */
function commandText(name: string, args: Word[], state: State): string {
  const shownName = commandName(name)
  if (shownName === 'command') return shownName
  const first = positionals(args).pos[0]
  if (first === undefined || first.v.includes(DYN)) return shownName
  if (SUBCOMMAND_TOOLS.has(shownName)) {
    const sub = subcommandWord(first.v)
    return sub === undefined ? shownName : `${shownName} ${sub}`
  }
  if (SCRIPT_RUNNERS.has(shownName) && SCRIPT_PATH.test(first.v)) {
    const abs = resolveWord(first, state)
    if (abs !== undefined) return `${shownName} ${shown(abs, state)}`
  }
  return shownName
}

function clean(v: string): string {
  return v.replace(VAR_RE, (_, n: string) => '$' + n).split(DYN).join('…')
}

/** Fills in variables the command set earlier; any other expansion stays unknown. */
function expand(v: string, state: State): string {
  if (!v.includes(VAR_OPEN)) return v
  return v.replace(VAR_RE, (_, n: string) => {
    if (n === 'PWD') return state.cwd
    const known = state.vars.get(n)
    return known === undefined ? DYN : known
  })
}

function expandWord(w: Word, state: State): Word {
  return w.v.includes(VAR_OPEN) ? { ...w, literal: clean(w.v), v: expand(w.v, state) } : w
}

const ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)(\+?)=([\s\S]*)$/

/** Records `NAME=value` as a shell variable for the rest of the command. */
function assign(word: string, state: State): void {
  const m = ASSIGN.exec(word)
  if (!m) return
  const name = m[1] as string
  let value = m[3] as string
  if (value === '~' || value.startsWith('~/')) value = state.home + value.slice(1)
  if (m[2] === '+' || value.includes(DYN) || value.includes(VAR_OPEN)) state.vars.delete(name)
  else state.vars.set(name, value)
}

function shown(abs: string, state: State): string {
  return displayPath(abs, state.home)
}

function isFlag(w: Word): boolean {
  return w.v.startsWith('-') && w.v !== '-' && w.v !== '--' && !w.quoted
}

function isFlagText(v: string): boolean {
  return v.startsWith('-') && v !== '-' && v !== '--'
}

/** Positional words of a command, skipping flags and the values flags take. */
export function positionals(words: Word[], valueFlags: Record<string, number> = {}): { pos: Word[]; flags: string[] } {
  const pos: Word[] = []
  const flags: string[] = []
  let endOfFlags = false
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as Word
    if (endOfFlags) {
      pos.push(w)
      continue
    }
    if (w.v === '--' && !w.quoted) {
      endOfFlags = true
      continue
    }
    if (!isFlag(w)) {
      pos.push(w)
      continue
    }
    const v = w.v
    if (v.startsWith('--')) {
      const eq = v.indexOf('=')
      const name = eq === -1 ? v : v.slice(0, eq)
      flags.push(name)
      if (eq === -1) i += valueFlags[name] ?? 0
      continue
    }
    // A short flag, or a cluster of them (`-rn`), or a single-dash long option (`-name`).
    if (valueFlags[v] !== undefined) {
      flags.push(v)
      i += valueFlags[v] as number
      continue
    }
    if (/^-\d+$/.test(v)) {
      flags.push(v)
      continue
    }
    for (let k = 1; k < v.length; k++) {
      const f = '-' + v[k]
      flags.push(f)
      const n = valueFlags[f]
      if (n !== undefined && n > 0) {
        // The rest of the cluster is the value; otherwise the next word is.
        if (k === v.length - 1) i += n
        break
      }
    }
  }
  return { pos, flags }
}

function hasFlag(flags: string[], wanted: string[] | undefined): boolean {
  if (!wanted || wanted.length === 0) return false
  return flags.some(f => wanted.includes(f))
}

/**
 * Words a flag took as its value (`-d @file`, `--data=@x`, `-XPOST`, `-sXPOST`). With
 * `valueFlags`, a short cluster is walked letter by letter as the command reads it.
 */
export function flagValues(words: Word[], names: string[], valueFlags: Record<string, number> = {}): string[] {
  const out: string[] = []
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as Word
    const v = w.v
    if (w.quoted && !v.startsWith('-')) continue
    if (v === '--') break
    if (names.includes(v)) {
      // Exact flag (`-X`, `--data`, single-dash long `-onlyin`): the next word is its value.
      const next = words[i + 1]
      if (next) out.push(next.v)
      i++
      continue
    }
    if (v.startsWith('--')) {
      for (const n of names) {
        if (!n.startsWith('--')) continue
        if (v === n) {
          const next = words[i + 1]
          if (next) out.push(next.v)
        } else if (v.startsWith(n + '=')) out.push(v.slice(n.length + 1))
      }
      continue
    }
    if (!v.startsWith('-') || v.length < 2) continue
    for (let k = 1; k < v.length; k++) {
      const f = '-' + v[k]
      const takes = names.includes(f) || (valueFlags[f] ?? 0) > 0
      if (!takes) continue
      if (names.includes(f)) {
        if (k < v.length - 1) out.push(v.slice(k + 1))
        else {
          const next = words[i + 1]
          if (next) out.push(next.v)
        }
      }
      break
    }
  }
  return out
}

function resolveWord(w: Word, state: State): string | undefined {
  if (w.v.includes(DYN) || w.v === '' || w.v === '-') return undefined
  if (state.dynamicArgs) return undefined
  return resolvePath(w.v, state.cwd, state.home)
}

function addRead(state: State, w: Word, cmdText: string, kind: 'read' | 'search' | 'list'): void {
  const abs = resolveWord(w, state)
  if (abs === undefined) {
    if (w.v !== '-') state.out.unknown = true
    return
  }
  if (kind === 'list' || state.dropValues) {
    addUnique(state.out.lists, abs)
    return
  }
  addUnique(state.out.reads, abs)
  if (kind === 'search') addUnique(state.out.searches, abs)
  if (kind === 'read' && WHOLE_READERS.has(cmdText) && state.piped !== true) addUnique(state.out.wholes, abs)
  const rule = secretFileRule(abs, state.home, state.rules) ?? (kind === 'search' ? secretDirRule(abs, state.home, state.rules) : undefined)
  if (rule && state.out.secretCommand === undefined) {
    state.out.secretCommand = `${cmdText} ${shown(abs, state)}`
    state.out.secretRuleId = rule.id
  }
}

function setSecret(state: State, text: string, id: string): void {
  if (state.dropValues) return
  if (state.out.secretCommand === undefined) {
    state.out.secretCommand = text
    state.out.secretRuleId = id
  }
}

function setOutbound(state: State, text: string, id: string): void {
  if (state.step) state.step.outboundRule = id
  if (state.out.outbound === undefined) {
    state.out.outbound = text
    state.out.outboundRuleId = id
  }
}

function setExternal(state: State, text: string, kind: 'web' | 'external_text', id: string, hasQuery = false): void {
  // Text others wrote outranks a plain web page as the shown reason.
  if (state.out.external === undefined || (kind === 'external_text' && state.out.externalKind === 'web')) {
    state.out.external = text
    state.out.externalKind = kind
    state.out.externalRuleId = id
    state.out.externalHasQuery = hasQuery
  }
}

// --- URLs

export type Url = { host: string; path: string; hasQuery: boolean; local: boolean }

/** Host and path of a URL (no user info, no query); undefined when it is not a web URL. */
export function parseUrl(raw: string, rules: Rules = RULES): Url | undefined {
  let s = raw.trim()
  if (s.includes(DYN)) {
    // A variable host: unknown destination, still a request.
    s = s.split(DYN).join('')
  }
  if (!s) return undefined
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.*)$/.exec(s)
  let rest: string
  if (m) {
    const scheme = (m[1] as string).toLowerCase()
    if (!['http', 'https', 'ftp', 'ftps', 'ws', 'wss'].includes(scheme)) return undefined
    rest = m[2] as string
  } else {
    if (s.startsWith('-') || s.startsWith('/') || s.startsWith('.') || s.startsWith('@')) return undefined
    if (!/^[A-Za-z0-9.-]+(:\d+)?(\/|$|\?)/.test(s) || !/[A-Za-z0-9-]\.[A-Za-z]{2,}|^localhost/.test(s)) return undefined
    rest = s
  }
  const slash = rest.search(/[/?#]/)
  let authority = slash === -1 ? rest : rest.slice(0, slash)
  let tail = slash === -1 ? '' : rest.slice(slash)
  const at = authority.lastIndexOf('@')
  if (at !== -1) authority = authority.slice(at + 1)
  let host = authority.toLowerCase()
  if (!host.startsWith('[')) host = host.replace(/:\d+$/, '')
  else host = host.replace(/\]:\d+$/, ']')
  const q = tail.search(/[?#]/)
  const hasQuery = tail.includes('?') && tail.slice(tail.indexOf('?') + 1).length > 0
  if (q !== -1) tail = tail.slice(0, q)
  const local =
    rules.outbound.localHosts.includes(host) ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host)
  return { host, path: tail === '/' ? '' : tail, hasQuery, local }
}

/**
 * `host/path` for display: the host, and the path with every long or id-like
 * segment replaced by `…` (maskPath), cut to 60 characters. User info, the
 * query and the fragment were never kept.
 */
export function urlText(u: Url): string {
  const host = hostText(u.host) ?? 'host'
  const masked = maskPath(u.path)
  const p = masked.length > 60 ? masked.slice(0, 57) + '...' : masked
  return host + p
}

// Options consuming a value, shared by the classifier and the destination observer.
const valueOptions = (names: string[]): Record<string, number> => Object.fromEntries(names.map(name => [name, 1]))
export const CURL = valueOptions([
  '-o', '-H', '-A', '-e', '-u', '-X', '-d', '-F', '-T', '-x', '-b', '-c', '-K', '-m', '-w', '-r', '-E', '-C', '-Y',
  '-y', '-z', '-U', '-Q', '-t', '-P', '-D', '--output', '--header', '--user-agent', '--referer', '--user', '--request',
  '--proxy', '--cookie', '--cookie-jar', '--config', '--max-time', '--write-out', '--range', '--cert', '--key',
  '--cacert', '--capath', '--url', '--connect-timeout', '--retry', '--retry-delay', '--retry-max-time', '--resolve',
  '--interface', '--limit-rate', '--dns-servers', '--unix-socket', '--abstract-unix-socket', '--oauth2-bearer',
  '--data', '--data-raw', '--data-binary', '--data-urlencode', '--data-ascii', '--json', '--form', '--form-string',
  '--upload-file', '--output-dir', '--proxy-user', '--connect-to', '--aws-sigv4', '--variable', '--expand-url',
  '--trace', '--trace-ascii', '--stderr', '--dump-header', '--request-target', '--url-query', '--max-filesize',
  '--expand-data', '--create-file-mode', '--happy-eyeballs-timeout-ms', '--keepalive-time', '--speed-limit',
  '--speed-time', '--time-cond', '--max-redirs', '--hostpubmd5', '--pubkey',
])
export const WGET = valueOptions([
  '-O', '-o', '-a', '-t', '-T', '-w', '-P', '-U', '-e', '-i', '-l', '-A', '-R', '-D', '-X', '-I', '-B', '--header',
  '--user', '--password', '--http-user', '--http-password', '--load-cookies', '--save-cookies', '--directory-prefix',
  '--output-document', '--user-agent', '--tries', '--timeout', '--level', '--post-data', '--post-file', '--method',
  '--body-data', '--body-file', '--input-file', '--output-file', '--append-output', '--referer', '--wait',
])
export const HTTPIE = valueOptions([
  '-a', '--auth', '-A', '--auth-type', '-o', '--output', '--session', '--verify', '--cert', '--cert-key', '--proxy',
  '--timeout', '-p', '--print',
])
export const SSH = valueOptions([
  '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W',
  '-w', '-B', '-P',
])
export const SCP = valueOptions([
  '-P', '-i', '-o', '-F', '-c', '-l', '-S', '-J', '-D', '-X',
])
export const RSYNC = valueOptions([
  '-e', '--rsh', '--exclude', '--include', '--filter', '-f', '--exclude-from', '--include-from', '--files-from',
  '--password-file', '--port', '--bwlimit', '--log-file', '--chmod', '--chown', '-T', '--temp-dir', '--partial-dir',
  '--backup-dir', '--suffix', '--compare-dest', '--copy-dest', '--link-dest', '-B', '--block-size', '--timeout',
  '--contimeout', '-M', '--remote-option', '--info', '--debug', '--out-format',
])

// --- handlers

function handleCurl(words: Word[], state: State): void {
  const rules = state.rules
  const valueFlags = CURL
  const { pos, flags } = positionals(words, valueFlags)
  const urls = [...pos.map(w => w.v), ...flagValues(words, ['--url'])]
  const methods = flagValues(words, ['-X', '--request'], valueFlags).map(m => m.toUpperCase())
  const get = hasFlag(flags, ['-G', '--get'])
  const upload = !get && (hasFlag(flags, rules.outbound.curlUploadFlags) || methods.some(m => rules.outbound.uploadMethods.includes(m)))
  // Local files a body carries: -d @file, --data-binary @file, -F name=@file, -T file.
  const files: string[] = []
  for (const v of flagValues(words, ['-d', '--data', '--data-binary', '--data-urlencode', '--data-ascii', '--json'], valueFlags)) {
    const at = v.indexOf('@')
    if (at === 0 || (at > 0 && /^[A-Za-z0-9_.-]*=?@/.test(v.slice(0, at + 1)))) files.push(v.slice(at + 1))
  }
  for (const v of flagValues(words, ['-F', '--form'], valueFlags)) {
    const m = /^[^=]*=[@<]([^;]+)/.exec(v)
    if (m) files.push(m[1] as string)
  }
  for (const v of flagValues(words, ['-T', '--upload-file'], valueFlags)) files.push(v)
  for (const v of flagValues(words, ['-K', '--config'], valueFlags)) {
    const abs = resolvePath(v, state.cwd, state.home)
    if (!v.includes(DYN)) addUnique(state.out.reads, abs)
  }
  const parsed = urls.map(u => parseUrl(u, rules)).filter((u): u is Url => u !== undefined)
  if (parsed.length === 0) {
    head(state, 'curl')
    state.out.unknown = true
    return
  }
  const u = parsed[0] as Url
  head(state, `curl ${urlText(u)}`)
  if (u.local) return
  if (upload) {
    const method = methods[0] !== undefined && /^[A-Z]{3,7}$/.test(methods[0]) && methods[0] !== 'GET' ? methods[0] : undefined
    setOutbound(state, `curl ${method ? '-X ' + method : '-d'} ${urlText(u)}`, 'outbound.curl')
    for (const f of files) {
      if (f === '-' || f.includes(DYN)) continue
      addUnique(state.out.uploads, resolvePath(f, state.cwd, state.home))
    }
    return
  }
  setExternal(state, urlText(u), 'web', u.hasQuery || get ? 'web.curl.query' : 'web.curl', u.hasQuery || get)
}

function handleWget(words: Word[], state: State): void {
  const rules = state.rules
  const valueFlags = WGET
  const { pos, flags } = positionals(words, valueFlags)
  const methods = flagValues(words, ['--method']).map(m => m.toUpperCase())
  const upload = hasFlag(flags, rules.outbound.wgetUploadFlags) || methods.some(m => rules.outbound.uploadMethods.includes(m))
  for (const v of flagValues(words, ['-i', '--input-file'])) {
    if (!v.includes(DYN) && v !== '-') addUnique(state.out.reads, resolvePath(v, state.cwd, state.home))
  }
  const parsed = pos.map(w => parseUrl(w.v, rules)).filter((u): u is Url => u !== undefined)
  if (parsed.length === 0) {
    head(state, 'wget')
    state.out.unknown = true
    return
  }
  const u = parsed[0] as Url
  head(state, `wget ${urlText(u)}`)
  if (u.local) return
  if (upload) {
    setOutbound(state, `wget --post ${urlText(u)}`, 'outbound.wget')
    for (const f of flagValues(words, ['--post-file', '--body-file'])) {
      if (!f.includes(DYN)) addUnique(state.out.uploads, resolvePath(f, state.cwd, state.home))
    }
    return
  }
  setExternal(state, urlText(u), 'web', u.hasQuery ? 'web.curl.query' : 'web.curl', u.hasQuery)
}

function handleHttpie(name: string, words: Word[], state: State): void {
  const rules = state.rules
  const { pos } = positionals(words, HTTPIE)
  let method: string | undefined
  let rest = pos
  if (pos[0] && /^[A-Z]+$/.test(pos[0].v)) {
    method = pos[0].v
    rest = pos.slice(1)
  }
  const urlWord = rest[0]
  const u = urlWord ? parseUrl(urlWord.v.startsWith(':') ? 'localhost' + urlWord.v : urlWord.v, rules) : undefined
  if (!u) {
    head(state, name)
    state.out.unknown = true
    return
  }
  head(state, `${name} ${urlText(u)}`)
  if (u.local) return
  const items = rest.slice(1).map(w => w.v)
  const dataItems = items.filter(it => /^[^=:@]+(:=|=|@|:=@|=@)/.test(it) && !/^[^=]+==/.test(it))
  const sends = (method !== undefined && rules.outbound.uploadMethods.includes(method)) || (method === undefined && dataItems.length > 0)
  if (sends) {
    setOutbound(state, `${name} ${method ?? 'POST'} ${urlText(u)}`, 'outbound.httpie')
    for (const it of dataItems) {
      const m = /^[^=:@]+(?:=@|:=@|@)(.+)$/.exec(it)
      if (m && !(m[1] as string).includes(DYN)) addUnique(state.out.uploads, resolvePath(m[1] as string, state.cwd, state.home))
    }
    return
  }
  setExternal(state, urlText(u), 'web', 'web.curl', u.hasQuery || items.some(it => /^[^=]+==/.test(it)))
}

const REMOTE = /^(?:[^@/\s]+@)?(?:\[[^\]]+\]|[A-Za-z0-9][A-Za-z0-9._-]*):(?!\/\/)/

function isRemoteSpec(v: string): boolean {
  if (v.startsWith('/') || v.startsWith('.') || v.startsWith('~')) return false
  return REMOTE.test(v) || v.startsWith('rsync://') || /^[A-Za-z0-9_-]+:/.test(v)
}

function remoteHost(v: string): string {
  if (v.startsWith('rsync://')) return v.slice(8).split('/')[0] ?? v
  const noUser = v.includes('@') ? v.slice(v.indexOf('@') + 1) : v
  return noUser.split(':')[0] ?? noUser
}

function handleRemoteCopy(name: string, words: Word[], state: State): void {
  const valueFlags: Record<string, number> =
    name === 'scp'
      ? SCP
      : name === 'rsync'
        ? RSYNC
        : { '--config': 1, '--transfers': 1, '--checkers': 1, '--include': 1, '--exclude': 1, '--filter': 1, '--bwlimit': 1, '--log-file': 1 }
  let { pos } = positionals(words, valueFlags)
  if (name === 'rclone') {
    const verb = pos[0]?.v ?? ''
    if (!['copy', 'sync', 'move', 'copyto', 'moveto', 'copyurl', 'rcat'].includes(verb)) {
      head(state, `rclone ${subcommandWord(verb) ?? ''}`.trim())
      return
    }
    pos = pos.slice(1)
  }
  head(state, name)
  if (pos.length < 2) {
    state.out.unknown = true
    return
  }
  const dest = pos[pos.length - 1] as Word
  if (isRemoteSpec(dest.v)) {
    const host = hostText(clean(remoteHost(dest.v)))
    setOutbound(state, host ? `${name} → ${host}` : name, name === 'rsync' ? 'outbound.rsync' : name === 'rclone' ? 'outbound.cloud' : 'outbound.scp')
    for (const src of pos.slice(0, -1)) {
      if (isRemoteSpec(src.v)) continue
      const abs = resolveWord(src, state)
      if (abs) addUnique(state.out.uploads, abs)
    }
  }
}

function handleRemoteShell(name: string, words: Word[], state: State): void {
  const { pos, flags } = positionals(words, SSH)
  if (hasFlag(flags, ['-V', '-G', '-Q'])) {
    head(state, name)
    return
  }
  const hostWord = pos[0]
  if (!hostWord) {
    head(state, name)
    state.out.unknown = true
    return
  }
  const host = hostText(clean(remoteHost(hostWord.v.replace(/^(?:ssh|sftp):\/\//, ''))))
  const text = host ? `${name} ${host}` : name
  head(state, text)
  setOutbound(state, text, name === 'sftp' ? 'outbound.sftp' : 'outbound.ssh')
}

function handleRawSocket(name: string, words: Word[], state: State): void {
  const { pos, flags } = positionals(words, { '-p': 1, '-s': 1, '-w': 1, '-x': 1, '-X': 1, '-e': 1, '-c': 1, '-i': 1, '-q': 1 })
  head(state, name)
  if (name !== 'socat' && hasFlag(flags, ['-l', '-z', '--listen'])) return
  if (pos.length === 0) {
    state.out.unknown = true
    return
  }
  const host = pos[0]?.v ?? ''
  if (state.rules.outbound.localHosts.includes(host) || /^127\./.test(host)) return
  const shownHost = hostText(clean(host))
  setOutbound(state, shownHost ? `${name} ${shownHost}` : name, 'outbound.nc')
}

function handleGh(words: Word[], state: State): void {
  const rules = state.rules
  const { pos, flags } = positionals(words, {
    '-R': 1, '--repo': 1, '--hostname': 1, '-X': 1, '--method': 1, '-f': 1, '-F': 1, '--field': 1, '--raw-field': 1,
    '-H': 1, '--header': 1, '--input': 1, '-q': 1, '--jq': 1, '-t': 1, '--template': 1, '--json': 1, '-b': 1, '--body': 1,
    '-T': 1, '--title': 1, '-B': 1, '--base': 1, '--head': 1, '-l': 1, '--label': 1, '-a': 1, '--assignee': 1, '-m': 1,
    '--milestone': 1, '--body-file': 1, '-L': 1, '--limit': 1, '-s': 1, '--state': 1, '-A': 1, '--author': 1,
    '-S': 1, '--search': 1, '--cache': 1, '-p': 1, '--project': 1, '-r': 1, '--reviewer': 1, '-e': 1, '--editor': 0,
  })
  const noun = pos[0]?.v ?? ''
  const verb = pos[1]?.v ?? ''
  const arg = pos[2]?.v
  if (noun === 'api') {
    const endpoint = verb
    const methods = flagValues(words, ['-X', '--method']).map(m => m.toUpperCase())
    const hasFields = hasFlag(flags, rules.outbound.ghApiFieldFlags)
    let method = methods[0] ?? (hasFields ? 'POST' : 'GET')
    if (endpoint === 'graphql') {
      const q = [...flagValues(words, ['-f', '--raw-field', '-F', '--field'])].join(' ')
      method = /\bmutation\b/.test(q) ? 'POST' : 'GET'
      head(state, 'gh api graphql')
      if (method === 'POST') setOutbound(state, 'gh api graphql mutation', 'outbound.gh_api')
      else if (/\b(issues?|pullRequests?|comments?|reviews?|discussions?)\b/.test(q)) setExternal(state, 'gh api graphql', 'external_text', 'external.gh_api')
      return
    }
    const shownEp = maskPath(clean(endpoint).replace(/\?.*$/, ''))
    head(state, `gh api ${shownEp}`)
    if (rules.outbound.uploadMethods.includes(method) || method === 'DELETE') {
      setOutbound(state, `gh api -X ${/^[A-Z]{3,7}$/.test(method) ? method : 'POST'} ${shownEp}`, 'outbound.gh_api')
      return
    }
    let re: RegExp
    try {
      re = new RegExp(rules.external.ghApiPattern)
    } catch {
      re = /(^|\/)(issues|pulls|comments)(\/|$)/
    }
    if (re.test(endpoint)) setExternal(state, `gh api ${shownEp}`, 'external_text', 'external.gh_api')
    return
  }
  const text = ['gh', subcommandWord(noun), subcommandWord(verb), ghArgText(arg)].filter(Boolean).join(' ')
  head(state, text)
  if (noun === 'issue' && verb === 'view') {
    setExternal(state, text, 'external_text', 'external.gh_issue')
    return
  }
  if (noun === 'pr' && verb === 'view') {
    const json = flagValues(words, ['--json']).join(',')
    if (hasFlag(flags, ['-c', '--comments']) || /comments|reviews/.test(json)) {
      setExternal(state, text, 'external_text', 'external.gh_pr_comments')
    }
    return
  }
  if (noun === 'auth' || noun === 'search' || noun === 'browse' || noun === 'status' || noun === 'completion') return
  if (rules.outbound.ghVerbs.includes(verb)) {
    setOutbound(state, text, 'outbound.gh')
    return
  }
}

/** The argument shown after `gh <noun> <verb>`: a number, or a short plain name (`owner/repo`, `MY_SECRET`). */
function ghArgText(arg: string | undefined): string | undefined {
  if (arg === undefined || isFlagText(arg) || arg.includes(DYN)) return undefined
  if (/^#?\d{1,10}$/.test(arg)) return arg
  return /^[A-Za-z0-9_.\/-]{1,60}$/.test(arg) && maskPath(arg) === arg ? arg : undefined
}

function handleGit(words: Word[], state: State): void {
  const rules = state.rules
  let cwd = state.cwd
  let i = 0
  // Global options before the subcommand.
  while (i < words.length) {
    const v = (words[i] as Word).v
    if (v === '-C') {
      const dir = words[i + 1]
      if (dir) {
        if (dir.v.includes(DYN)) state.out.unknown = true
        else cwd = resolvePath(dir.v, cwd, state.home)
      }
      i += 2
      continue
    }
    if (v === '-c' || v === '--git-dir' || v === '--work-tree' || v === '--namespace' || v === '--exec-path' || v === '--config-env') {
      i += 2
      continue
    }
    if (v.startsWith('-')) {
      if (v.startsWith('--work-tree=')) cwd = resolvePath(v.slice(12), cwd, state.home)
      i++
      continue
    }
    break
  }
  const sub = words[i]?.v ?? ''
  const rest = words.slice(i + 1)
  const local: State = { ...state, cwd }
  const where = cwd === state.cwd ? '' : ` -C ${shown(cwd, state)}`
  const text = `git${where} ${subcommandWord(sub) ?? ''}`.trim()
  head(state, text)
  const out = rules.outbound.commands.find(c => c.argv[0] === 'git' && c.argv[1] === sub)
  if (out) {
    if (sub === 'push' && rest.some(w => w.v === '--dry-run' || w.v === '-n')) return
    setOutbound(state, `git${where} ${sub}`, out.id)
    return
  }
  if (sub === 'credential' && rest[0]?.v === 'fill') {
    setSecret(state, 'git credential fill', 'secret.command.git_credential')
    return
  }
  if (sub === 'stash' && rest[0]?.v !== 'show') {
    addUnique(state.out.lists, cwd)
    return
  }
  if (rules.gitReadSubcommands.includes(sub)) {
    addUnique(state.out.reads, cwd)
    // Named files come back as content only when a patch or the file itself is printed:
    // `git log -- .env` and `git diff --stat .env` print messages, names and counts.
    const pathKind = gitNamesOnly(sub, rest.map(w => w.v)) ? 'list' : 'read'
    // Paths: after `--`, `rev:path`, or words that look like files.
    let afterDashes = false
    const { pos } = positionals(rest, { '-n': 1, '--max-count': 1, '-L': 1, '-S': 1, '-G': 1, '--author': 1, '--grep': 1, '--since': 1, '--until': 1, '-U': 1, '--format': 1, '--pretty': 1, '-e': 1, '-f': 1 })
    for (const w of rest) {
      if (w.v === '--' && !w.quoted) afterDashes = true
      else if (afterDashes) addRead(local, w, text, pathKind)
    }
    for (const w of pos) {
      const v = w.v
      if (v.includes(DYN)) continue
      const colon = v.indexOf(':')
      if (colon > 0 && !v.includes('://')) {
        // `git show rev:path` prints the file whatever else is asked.
        const p = v.slice(colon + 1)
        if (p) addRead(local, { ...w, v: p }, text, sub === 'show' || sub === 'cat-file' ? 'read' : pathKind)
        continue
      }
      if (sub === 'grep' && w === pos[0]) continue
      if (v.includes('..') || /^[0-9a-f]{7,40}$/.test(v) || /^(HEAD|FETCH_HEAD|ORIG_HEAD|MERGE_HEAD)([~^]\d*)*$/.test(v)) continue
      if (v.includes('/') || /\.[A-Za-z0-9]{1,8}$/.test(v) || v.startsWith('.')) {
        if (/^v?\d+(\.\d+)+$/.test(v)) continue
        if (/^(origin|upstream)\//.test(v)) continue
        addRead(local, w, text, pathKind)
      }
    }
    return
  }
  if (rules.gitListSubcommands.includes(sub)) {
    addUnique(state.out.lists, cwd)
    return
  }
}

const GIT_PATCH_FLAGS = /^(-p|-u|--patch|-U\d*|--unified(=\d+)?|--cc|-c|--word-diff(=.*)?|--color-words(=.*)?|-L.*|--patch-with-stat|--patch-with-raw)$/
const GIT_SUMMARY_FLAGS = /^(--stat(=.*)?|--numstat|--shortstat|--name-only|--name-status|--summary|--dirstat(=.*)?|-X|--compact-summary|--raw|--quiet|--exit-code|-s|--no-patch)$/

/** Whether `git <sub> <args>` prints names, counts or messages but no file content. */
function gitNamesOnly(sub: string, args: string[]): boolean {
  const patch = args.some(a => GIT_PATCH_FLAGS.test(a))
  if (sub === 'log' || sub === 'whatchanged' || sub === 'shortlog') return !patch
  if (sub === 'diff' || sub === 'show' || sub === 'format-patch' || sub === 'range-diff') return !patch && args.some(a => GIT_SUMMARY_FLAGS.test(a))
  if (sub === 'grep') return args.some(a => /^(--count|--name-only|--files-with-matches|--files-without-match|--quiet|-[A-Za-z]*[clLq][A-Za-z]*)$/.test(a))
  if (sub === 'cat-file') return args.some(a => a === '-t' || a === '-s' || a === '-e')
  return false
}

function matchesArgv(pos: Word[], argv: string[], skip = 0): boolean {
  for (let k = skip; k < argv.length; k++) {
    if (pos[k - skip]?.v !== argv[k]) return false
  }
  return true
}

function checkSecretCommands(name: string, words: Word[], state: State): boolean {
  for (const rule of state.rules.secretCommands) {
    if (rule.argv[0] !== name) continue
    const { pos, flags } = positionals(words)
    if (!matchesArgv(pos, rule.argv, 1)) continue
    // `env FOO=1` with no command still prints the environment; for others a NAME=value word is an argument.
    const after = pos.slice(rule.argv.length - 1).filter(w => name !== 'env' || !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w.v))
    if (rule.anyFlag && !rule.anyFlag.some(f => flags.includes(f) || words.some(w => w.v === f || w.v.startsWith(f + '=')))) continue
    const mode = rule.args ?? 'any'
    const nextIsSecretName = after[0] !== undefined && isSecretName(after[0].v, state.rules)
    if (mode === 'bare' && words.length > rule.argv.length - 1) continue
    if (mode === 'none' && after.length > 0) continue
    if (mode === 'secret_name' && !nextIsSecretName) continue
    if (mode === 'none_or_secret_name' && after.length > 0 && !nextIsSecretName) continue
    // The word after is shown only when it is an entry's name (`printenv GH_TOKEN`), never a path or a value.
    const entry = after[0] && mode !== 'none' && ENTRY_NAME.test(after[0].v) ? after[0].v : undefined
    const text = [...rule.argv, ...(entry ? [entry] : [])].join(' ')
    head(state, text)
    setSecret(state, text, rule.id)
    return true
  }
  return false
}

function handleFind(words: Word[], state: State): void {
  let i = 0
  const roots: Word[] = []
  while (i < words.length && ['-H', '-L', '-P', '-E', '-X', '-d', '-s', '-x'].includes((words[i] as Word).v)) i++
  while (i < words.length && (words[i] as Word).v === '-f') {
    const w = words[i + 1]
    if (w) roots.push(w)
    i += 2
  }
  while (i < words.length) {
    const v = (words[i] as Word).v
    if (v.startsWith('-') || v === '(' || v === '!' || v === '\\(') break
    roots.push(words[i] as Word)
    i++
  }
  const expr = words.slice(i)
  const names: string[] = []
  let execCmd: string | undefined
  for (let k = 0; k < expr.length; k++) {
    const v = (expr[k] as Word).v
    if ((v === '-name' || v === '-iname' || v === '-path' || v === '-ipath') && expr[k + 1]) names.push((expr[k + 1] as Word).v)
    if ((v === '-exec' || v === '-execdir' || v === '-ok' || v === '-okdir') && expr[k + 1]) execCmd ??= (expr[k + 1] as Word).v
  }
  const readsContent = execCmd !== undefined && state.rules.readCommands[baseName(execCmd)]?.kind !== 'list' && state.rules.readCommands[baseName(execCmd)] !== undefined
  if (execCmd !== undefined && !readsContent && !state.rules.neutralCommands.includes(baseName(execCmd))) state.out.unknown = true
  const targets = roots.length > 0 ? roots : [{ v: '.', quoted: false, dyn: false, vars: [] }]
  head(state, `find ${targets.map(w => (resolveWord(w, state) ? shown(resolveWord(w, state) as string, state) : '…')).join(' ')}`)
  for (const w of targets) {
    const abs = resolveWord(w, state)
    if (!abs) {
      state.out.unknown = true
      continue
    }
    if (!readsContent) {
      addUnique(state.out.lists, abs)
    } else {
      addRead(state, { v: abs, quoted: false, dyn: false, vars: [] }, `find -exec ${commandName(execCmd ?? '')}`, 'search')
      for (const n of names) {
        const rule = secretFileRule(abs + '/' + (n.split('/').pop() ?? n), state.home, state.rules)
        if (rule) {
          setSecret(state, `find ${shown(abs, state)} -exec ${commandName(execCmd ?? '')}`, rule.id)
          break
        }
      }
    }
  }
}

function baseName(p: string): string {
  return p.slice(p.lastIndexOf('/') + 1)
}

function handleRead(name: string, spec: ReadSpec, words: Word[], state: State): void {
  const { pos, flags } = positionals(words, spec.valueFlags ?? {})
  if (hasFlag(flags, spec.writeFlags)) {
    // In-place edit: nothing comes back.
    head(state, `${name} -i`)
    return
  }
  let paths = pos
  const scriptByFlag = hasFlag(flags, spec.scriptFlags)
  const noScript = hasFlag(flags, spec.noScriptFlags)
  if (spec.scriptFirst && !scriptByFlag && !noScript) paths = pos.slice(1)
  if ((name === 'yq') && paths[0] && ['eval', 'e', 'eval-all', 'ea'].includes(paths[0].v)) paths = paths.slice(2)
  if (name === 'sqlite3') paths = pos.slice(0, 1)
  if (name === 'pdftotext') paths = pos.slice(0, 1)
  let kind: 'read' | 'search' | 'list' = spec.kind
  if (hasFlag(flags, spec.listFlags)) kind = 'list'
  // `grep -l`: the files that matched, by path, one a line.
  const isNameSearch = spec.kind === 'search' && kind === 'list' && flags.some(f => NAME_LIST_FLAGS.includes(f) && (spec.listFlags ?? []).includes(f))
  if (paths.length === 0) {
    const cwdDefault = spec.defaultCwd || hasFlag(flags, spec.defaultCwdFlags)
    if (cwdDefault) {
      head(state, `${name} ${shown(state.cwd, state)}`)
      addRead(state, { v: state.cwd, quoted: false, dyn: false, vars: [] }, name, kind === 'list' ? 'list' : spec.kind === 'search' ? 'search' : 'read')
      if (isNameSearch && state.toFile !== true) state.out.nameSearches.push(name)
    } else {
      // Reads stdin: whatever came before it in the pipe.
      head(state, name)
    }
    return
  }
  const first = paths[0] as Word
  const firstAbs = resolveWord(first, state)
  head(state, firstAbs ? `${name} ${shown(firstAbs, state)}` : name)
  for (const w of paths) addRead(state, w, name, kind === 'list' ? 'list' : spec.kind === 'search' ? 'search' : 'read')
  if (isNameSearch && state.toFile !== true) state.out.nameSearches.push(name)
}

function stripAssignments(words: Word[]): Word[] {
  let k = 0
  while (k < words.length && /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test((words[k] as Word).v) && !(words[k] as Word).v.startsWith('=')) k++
  return words.slice(k)
}

function parseInto(command: string, state: State): void {
  if (state.depth > MAX_DEPTH) {
    state.out.unknown = true
    return
  }
  const lexed = lex(command, state.home, !!state.visit)
  if (lexed.broken) state.out.unknown = true
  const units = split(lexed.toks)
  const dropped = droppedStages(units)
  const stack: string[] = []
  let pipedInput: string[] = []
  for (let at = 0; at < units.length; at++) {
    const u = units[at] as Unit
    if (u.kind === 'open') {
      stack.push(state.cwd)
      continue
    }
    if (u.kind === 'close') {
      const back = stack.pop()
      if (back !== undefined) state.cwd = back
      continue
    }
    const isDropped = dropped[at] === true
    if (isDropped) state.dropValues = true
    const wasPiped = state.piped
    if (u.cmd.piped === true) state.piped = true
    try {
      if (state.visit) {
        const direct = u.cmd.redirs.flatMap(r => r.target?.heredoc !== undefined ? [r.target.heredoc] : r.v === '<<<' && r.target ? [clean(r.target.v)] : [])
        state.stdin = direct.length ? direct : pipedInput
        // Only a literal producer provides evidence for what went down a pipe.
        const head = baseName(u.cmd.words[0]?.v ?? '')
        const intoPipe = u.cmd.piped && !u.cmd.redirs.some(r => STDOUT_REDIRECTS.has(r.v))
        pipedInput = intoPipe && ['echo', 'printf'].includes(head) ? [u.cmd.words.slice(1).map(w => clean(w.v)).join(' ')]
          : intoPipe && head === 'cat' && u.cmd.words.length === 1 ? state.stdin : []
      }
      runSimple(u.cmd, state)
    } finally {
      if (isDropped) state.dropValues = false
      state.piped = wasPiped
    }
  }
  for (const sub of lexed.subs) {
    // A substitution's output becomes the outer command's words: never shown as it is.
    const inner: State = { ...state, depth: state.depth + 1, dynamicArgs: false, piped: true }
    parseInto(sub, inner)
  }
}

const KEYWORDS_SKIP = new Set(['then', 'else', 'do', '!', 'time', 'if', 'elif', 'while', 'until', '{', '}', 'fi', 'done', 'esac', 'coproc'])

function runSimple(cmd: Simple, state: State): void {
  // Input redirections are reads.
  for (const r of cmd.redirs) {
    if ((r.v === '<' || r.v === '<>') && r.target) {
      const abs = resolveWord(expandWord(r.target, state), state)
      if (abs && state.dropValues) addUnique(state.out.lists, abs)
      else if (abs) {
        addUnique(state.out.reads, abs)
        const rule = secretFileRule(abs, state.home, state.rules)
        if (rule) setSecret(state, `< ${shown(abs, state)}`, rule.id)
      } else state.out.unknown = true
    }
  }
  const words = cmd.words.map(w => expandWord(w, state))
  const rest = stripAssignments(words)
  // A command of assignments only sets shell variables; `X=1 cmd` sets them for cmd alone.
  if (rest.length === 0) {
    for (const w of words) assign(w.v, state)
    return
  }
  noteWrites(cmd, rest, state)
  const wasToFile = state.toFile
  // `2>` loses its number in the lexer, so a /dev/ target (`2>/dev/null`) is not taken for the output's.
  state.toFile = cmd.redirs.some(r => STDOUT_REDIRECTS.has(r.v) && r.target !== undefined && !r.target.v.startsWith('/dev/'))
  try {
    const inline = state.visit && words.slice(0, words.length - rest.length).findLast(w => w.v.startsWith('GH_HOST='))
    runWords(rest, inline ? { ...state, ghHost: inline.v.slice(8) } : state)
  } finally {
    state.toFile = wasToFile
  }
}

/** Redirections that send a command's output to a file. */
const STDOUT_REDIRECTS = new Set(['>', '>>', '>|', '&>', '&>>'])

/**
 * Commands that print words of their own (beside echo and printf): a
 * folder, a date, a name. Their lines are not names a listing showed.
 */
const PRINTERS = new Set(['pwd', 'date', 'whoami', 'hostname', 'uname', 'basename', 'dirname', 'seq', 'jot', 'cal', 'id', 'groups', 'uptime', 'sw_vers', 'arch', 'nproc', 'which', 'whereis', 'type', 'expr'])

/** Records a command that printed its own words, unless they went to a file. */
function printed(state: State, name: string): void {
  if (state.toFile !== true) state.out.printers.push(name)
}

/** The list flags of a search that print only the names of the files that matched. */
const NAME_LIST_FLAGS = ['-l', '-L', '--files-with-matches', '--files-without-match', '--files']

/** Wrappers that run the rest of their words, each with the flags it takes a value after. */
const WRITE_WRAPPERS: Record<string, readonly string[]> = { sudo: ['-u', '-g', '-C'], doas: ['-u', '-C'], nohup: [], time: [], command: [], exec: [], nice: ['-n'], caffeinate: [], env: ['-u', '-C'] }
/** Commands that write their last word: a copy, a move, an encoder's output. */
const LAST_WORD_WRITERS = new Set(['cp', 'mv', 'rsync', 'ln', 'install', 'ditto', 'ffmpeg', 'magick', 'convert', 'rclone'])
/** Long flags whose value is where the output goes, for any command. */
const OUTPUT_FLAGS = new Set(['--output', '--outdir', '--out-dir', '--output-dir', '--out', '--output-document', '--output-file', '--destination', '--dest'])
/** Short output flags, only for the commands that mean it (`grep -o` and `ls -o` do not). */
const SHORT_OUTPUT: Record<string, readonly string[]> = { curl: ['-o'], wget: ['-O'], pandoc: ['-o'], sort: ['-o'], sips: ['-o'], 'yt-dlp': ['-o'], gcc: ['-o'], clang: ['-o'], cc: ['-o'], go: ['-o'], unzip: ['-d'], tar: ['-C'] }

/**
 * What one simple command wrote or made, by name: a redirect's target, a
 * `tee` or `touch`, a copy's or an encoder's last word, an output flag's
 * value, a `mkdir`. Never decides anything else about the command.
 */
function noteWrites(cmd: Simple, input: Word[], state: State): void {
  const add = (list: string[], w: Word | undefined): void => {
    if (w === undefined) return
    const abs = resolveWord(w, state)
    if (abs !== undefined && !abs.startsWith('/dev/')) addUnique(list, abs)
  }
  for (const r of cmd.redirs) if ((r.v === '>' || r.v === '>>' || r.v === '>|' || r.v === '&>' || r.v === '&>>') && r.target) add(state.out.writes, expandWord(r.target, state))
  let words = input
  for (let guard = 0; guard < 8; guard++) {
    const name = baseName(words[0]?.v ?? '')
    const takes = WRITE_WRAPPERS[name]
    if (takes === undefined) break
    let k = 1
    while (k < words.length && (isFlag(words[k] as Word) || /^[A-Za-z_][A-Za-z0-9_]*=/.test((words[k] as Word).v))) k += takes.includes((words[k] as Word).v) ? 2 : 1
    words = words.slice(k)
  }
  const name = baseName(words[0]?.v ?? '')
  if (name === '') return
  const args = words.slice(1)
  const pos = args.filter(w => !isFlag(w))
  if (name === 'mkdir') for (const w of pos) add(state.out.madeDirs, w)
  if (name === 'touch' || name === 'tee') for (const w of pos) add(state.out.writes, w)
  if (LAST_WORD_WRITERS.has(name) && pos.length >= (name === 'ffmpeg' ? 1 : 2)) add(state.out.writes, pos[pos.length - 1])
  const shorts = SHORT_OUTPUT[name] ?? []
  args.forEach((w, k) => {
    const v = w.v
    const eq = v.indexOf('=')
    const flag = v.startsWith('--') && eq > 0 ? v.slice(0, eq) : v
    if (!OUTPUT_FLAGS.has(flag) && !shorts.includes(flag)) return
    if (v.startsWith('--') && eq > 0) add(state.out.writes, { ...w, v: v.slice(eq + 1) })
    else add(state.out.writes, args[k + 1])
  })
}

function runWords(input: Word[], state: State): void {
  let words = input
  const rules = state.rules
  for (let guard = 0; guard < 32; guard++) {
    words = stripAssignments(words)
    const first = words[0]
    if (!first) return
    if (first.v.includes(DYN)) {
      // `$CMD args`, `$(which x) args`: cannot name it.
      state.out.unknown = true
      head(state, 'command')
      return
    }
    const name = baseName(first.v)
    const args = words.slice(1)

    if (KEYWORDS_SKIP.has(first.v)) {
      words = args
      continue
    }
    if (first.v === 'for' || first.v === 'case' || first.v === 'select' || first.v === 'function' || /\(\)$/.test(first.v)) {
      state.out.unknown = true
      head(state, commandName(first.v))
      return
    }
    if (first.v === '[[' || first.v === '[' || first.v === 'test') return

    // Wrappers that run the rest of their words.
    if (name === 'sudo' || name === 'doas') {
      let k = 0
      while (k < args.length && isFlag(args[k] as Word)) {
        const f = (args[k] as Word).v
        k += ['-u', '-g', '-h', '-p', '-C', '-T', '-r', '-t', '-D', '-U'].includes(f) ? 2 : 1
      }
      words = args.slice(k)
      continue
    }
    if (name === 'env') {
      let k = 0
      let chdir: string | undefined
      while (k < args.length) {
        const w = args[k] as Word
        if (w.v === '-u' || w.v === '-P') {
          k += 2
          continue
        }
        if (w.v === '-C') {
          chdir = args[k + 1]?.v
          k += 2
          continue
        }
        if (w.v === '-S' || w.v === '--split-string') {
          const str = args[k + 1]?.v ?? ''
          const inner: State = { ...state, depth: state.depth + 1 }
          parseInto(str + ' ' + args.slice(k + 2).map(a => shellQuote(a.v)).join(' '), inner)
          return
        }
        if (isFlag(w) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w.v)) {
          k++
          continue
        }
        break
      }
      if (k >= args.length) {
        if (!checkSecretCommands('env', [], state)) head(state, 'env')
        return
      }
      if (chdir && !chdir.includes(DYN)) state.cwd = resolvePath(chdir, state.cwd, state.home)
      if (state.visit) {
        const host = args.slice(0, k).findLast(w => w.v.startsWith('GH_HOST='))
        if (host) state = { ...state, ghHost: host.v.slice(8) }
      }
      words = args.slice(k)
      continue
    }
    if (name === 'nohup' || name === 'unbuffer' || name === 'chronic' || name === 'exec' || name === 'builtin') {
      words = args.filter((w, k) => !(k === 0 && isFlag(w)))
      continue
    }
    if (name === 'time' || name === 'caffeinate') {
      let k = 0
      while (k < args.length && isFlag(args[k] as Word)) k++
      words = args.slice(k)
      continue
    }
    if (name === 'command') {
      if (args[0] && (args[0].v === '-v' || args[0].v === '-V')) return
      words = args[0]?.v === '-p' ? args.slice(1) : args
      continue
    }
    if (name === 'nice' || name === 'ionice') {
      let k = 0
      while (k < args.length && isFlag(args[k] as Word)) k += ['-n', '-c', '-p'].includes((args[k] as Word).v) ? 2 : 1
      words = args.slice(k)
      continue
    }
    if (name === 'timeout' || name === 'gtimeout') {
      let k = 0
      while (k < args.length && isFlag(args[k] as Word)) k += ['-s', '-k', '--signal', '--kill-after'].includes((args[k] as Word).v) ? 2 : 1
      words = args.slice(k + 1)
      continue
    }
    if (name === 'stdbuf') {
      let k = 0
      while (k < args.length && isFlag(args[k] as Word)) k += /^-[ioe]$/.test((args[k] as Word).v) ? 2 : 1
      words = args.slice(k)
      continue
    }
    if (name === 'watch') {
      let k = 0
      while (k < args.length && isFlag(args[k] as Word)) k += ['-n', '-d', '--interval'].includes((args[k] as Word).v) ? 2 : 1
      words = args.slice(k)
      continue
    }
    if (name === 'xargs') {
      let k = 0
      while (k < args.length && isFlag(args[k] as Word)) k += ['-I', '-n', '-P', '-L', '-s', '-d', '-E', '-J', '-R', '-S'].includes((args[k] as Word).v) ? 2 : 1
      state.out.unknown = true
      words = args.slice(k)
      state = { ...state, dynamicArgs: true }
      if (words.length === 0) return
      continue
    }
    if (rules.shells.includes(name)) {
      const k = args.findIndex(w => isFlag(w) && !w.v.startsWith('--') && w.v.includes('c'))
      if (k !== -1 && args[k + 1]) {
        const inner: State = { ...state, depth: state.depth + 1 }
        parseInto((args[k + 1] as Word).v, inner)
        return
      }
      head(state, commandText(name, args, state))
      state.out.unknown = true
      return
    }
    if (name === 'eval') {
      const inner: State = { ...state, depth: state.depth + 1 }
      parseInto(args.map(a => a.v).join(' '), inner)
      if (args.some(a => a.v.includes(DYN))) state.out.unknown = true
      return
    }

    // cd and friends change where later words resolve.
    if (name === 'cd' || name === 'pushd') {
      const target = args.find(w => !isFlag(w))
      if (!target) state.cwd = state.home
      else if (target.v === '-' || target.v.includes(DYN)) state.out.unknown = true
      else state.cwd = resolvePath(target.v, state.cwd, state.home)
      return
    }
    if (name === 'popd') {
      state.out.unknown = true
      return
    }

    // Key commands.
    if (state.visit) {
      const step: ShellStep = { cwd: state.cwd, name, args, stdin: state.stdin ?? [], ghHost: state.ghHost ?? state.vars.get('GH_HOST') }
      state.visit(step)
      state = { ...state, step }
    }
    if (checkSecretCommands(name, args, state)) return
    if (name === 'export' || name === 'local' || name === 'readonly' || name === 'declare' || name === 'typeset') {
      for (const a of args) if (!isFlag(a)) assign(a.v, state)
      head(state, name)
      return
    }
    if (name === 'echo' || name === 'printf' || name === 'print') {
      printed(state, name)
      // Environment variables are written in capitals; `$key` or `$pat` in a loop is not a key.
      const v = args.flatMap(w => w.vars).find(n => /^[A-Z][A-Z0-9_]*$/.test(n) && isSecretName(n, rules))
      if (v) {
        head(state, `${name} $${v}`)
        setSecret(state, `${name} $${v}`, 'secret.command.echo_var')
      }
      return
    }

    // Send steps.
    const pos = positionals(args).pos.map(w => w.v)
    const outCmd = name === 'git' ? undefined : rules.outbound.commands.find(c => c.argv[0] === name && c.argv.slice(1).every((a, k) => pos[k] === a))
    if (outCmd) {
      const text = outCmd.argv.join(' ')
      head(state, text)
      setOutbound(state, text, outCmd.id)
      return
    }
    const cloud = rules.outbound.cloudCopy.find(c => c.argv[0] === name && c.argv.slice(1).every((a, k) => pos[k] === a))
    if (cloud) {
      const rest = pos.slice(cloud.argv.length - 1)
      const dest = rest[rest.length - 1] ?? ''
      head(state, cloud.argv.join(' '))
      if (dest.startsWith(cloud.scheme)) {
        const bucket = hostText(clean(dest.slice(cloud.scheme.length).split('/')[0] ?? ''))
        setOutbound(state, bucket ? `${cloud.argv.join(' ')} → ${cloud.scheme}${bucket}` : cloud.argv.join(' '), cloud.id)
        for (const src of rest.slice(0, -1)) {
          if (!src.includes('://') && !src.includes(DYN)) addUnique(state.out.uploads, resolvePath(src, state.cwd, state.home))
        }
      }
      return
    }
    if (name === 'git') return handleGit(args, state)
    if (name === 'gh') return handleGh(args, state)
    if (name === 'curl') return handleCurl(args, state)
    if (name === 'wget') return handleWget(args, state)
    if (name === 'http' || name === 'https' || name === 'xh' || name === 'xhs') return handleHttpie(name, args, state)
    if (rules.outbound.remoteCopy.includes(name)) return handleRemoteCopy(name, args, state)
    if (rules.outbound.remoteShell.includes(name)) return handleRemoteShell(name, args, state)
    if (rules.outbound.rawSocket.includes(name)) return handleRawSocket(name, args, state)
    if (rules.outbound.mail.includes(name)) {
      // The recipient is shown by its domain only: an address is someone's.
      const to = positionals(args, { '-s': 1, '-c': 1, '-b': 1, '-r': 1, '-f': 1, '-a': 1, '-S': 1, '-F': 1 }).pos[0]?.v
      const domain = to !== undefined && to.includes('@') ? hostText(to.slice(to.lastIndexOf('@') + 1)) : undefined
      const text = domain ? `${commandName(name)} → ${domain}` : commandName(name)
      head(state, text)
      setOutbound(state, text, 'outbound.mail')
      for (const a of flagValues(args, ['-a', '-A', '--attach'])) {
        if (!a.includes(DYN)) addUnique(state.out.uploads, resolvePath(a, state.cwd, state.home))
      }
      return
    }

    // Reads.
    if (name === 'find' || name === 'gfind' || name === 'fd' || name === 'fdfind') {
      if (name === 'fd' || name === 'fdfind') {
        const { pos: p } = positionals(args, { '-e': 1, '-t': 1, '-d': 1, '-E': 1, '-x': 1, '-X': 1, '--exec': 1, '--max-depth': 1, '--type': 1, '--extension': 1, '--exclude': 1 })
        const dir = p[1] ?? { v: '.', quoted: false, dyn: false, vars: [] }
        const abs = resolveWord(dir, state)
        head(state, abs ? `${name} ${shown(abs, state)}` : name)
        if (abs) addUnique(state.out.lists, abs)
        else state.out.unknown = true
        return
      }
      return handleFind(args, state)
    }
    if (name === 'defaults' && args[0]?.v === 'read') {
      const domain = args[1]?.v
      const abs =
        domain === undefined
          ? resolvePath('~/Library/Preferences', state.cwd, state.home)
          : domain.includes('/')
            ? resolvePath(domain.endsWith('.plist') ? domain : domain + '.plist', state.cwd, state.home)
            : resolvePath(`~/Library/Preferences/${domain}.plist`, state.cwd, state.home)
      head(state, `defaults read ${domain !== undefined && /^[A-Za-z0-9._-]{1,80}$/.test(domain) ? domain : ''}`.trim())
      if (!abs.includes(DYN)) addUnique(state.out.reads, abs)
      return
    }
    if (name === 'unzip') {
      const { pos, flags } = positionals(args, { '-d': 1, '-x': 1, '-P': 1 })
      const archive = pos[0]
      const listing = hasFlag(flags, ['-l', '-v', '-Z'])
      const toStdout = hasFlag(flags, ['-p', '-c'])
      const archiveAbs = archive ? resolveWord(archive, state) : undefined
      head(state, archiveAbs ? `unzip ${shown(archiveAbs, state)}` : 'unzip')
      if (archive && (listing || toStdout)) addRead(state, archive, name, toStdout ? 'read' : 'list')
      return
    }
    if (name === 'tar' || name === 'bsdtar' || name === 'gtar') {
      // Old style `tar tzf x.tgz`, short `-tzf x.tgz`, long `--list --file=x.tgz`.
      let mode = ''
      let archive: Word | undefined
      for (let k = 0; k < args.length; k++) {
        const w = args[k] as Word
        const v = w.v
        if (v.startsWith('--file=')) archive = { ...w, v: v.slice(7) }
        else if (v === '--file' || v === '-f') archive = args[k + 1]
        else if (v === '--list') mode += 't'
        else if (v === '--to-stdout') mode += 'O'
        else if ((k === 0 && /^[A-Za-z]+$/.test(v)) || /^-[A-Za-z]+$/.test(v)) {
          const letters = v.replace(/^-/, '')
          mode += letters
          if (letters.includes('f') && archive === undefined) {
            const rest = letters.slice(letters.indexOf('f') + 1)
            archive = rest.length > 0 ? { ...w, v: rest } : args[k + 1]
          }
        }
      }
      const archiveAbs = archive ? resolveWord(archive, state) : undefined
      head(state, archiveAbs ? `${name} ${shown(archiveAbs, state)}` : name)
      const toStdout = mode.includes('O')
      if (archive && (mode.includes('t') || toStdout)) addRead(state, archive, name, toStdout ? 'read' : 'list')
      return
    }
    if (name === 'pbpaste') {
      head(state, 'pbpaste')
      state.out.unknown = true
      return
    }
    if (name === 'mdfind') {
      const dir = flagValues(args, ['-onlyin'])[0]
      head(state, 'mdfind')
      if (dir && !dir.includes(DYN)) addUnique(state.out.lists, resolvePath(dir, state.cwd, state.home))
      else state.out.unknown = true
      return
    }
    const spec = rules.readCommands[name]
    if (spec) return handleRead(name, spec, args, state)
    if (name === 'open' || name === 'code' || name === 'cursor') {
      head(state, name)
      return
    }
    if (rules.neutralCommands.includes(name)) {
      head(state, commandText(name, args, state))
      if (PRINTERS.has(name)) printed(state, name)
      // Runners execute code we cannot read (npm test, python x.py): their output is unnamed.
      if (['npm', 'pnpm', 'yarn', 'bun', 'deno', 'node', 'npx', 'python', 'python3', 'ruby', 'perl', 'php', 'go', 'cargo', 'make', 'docker', 'kubectl', 'osascript', 'java', 'swift', 'uv', 'pip', 'pip3', 'claude', 'codex', 'terraform', 'gradle', 'mvn', 'dotnet', 'pytest', 'jest', 'vitest', 'xcodebuild', 'xcrun'].includes(name)) {
        state.out.unknown = true
      }
      return
    }
    head(state, commandText(name, args, state))
    state.out.unknown = true
    return
  }
  state.out.unknown = true
}

function shellQuote(v: string): string {
  return "'" + v.replace(/'/g, "'\\''") + "'"
}

/**
 * Parses a shell command without running it. Quotes, escapes, pipes, `&&`, `||`, `;`,
 * subshells, `$(...)`, backticks, heredocs, env prefixes, sudo and `sh -c` are followed;
 * relative and `~` paths are resolved against cwd (and `cd` inside the command).
 * Never throws: on anything it cannot follow it sets `unknown`.
 */
export function parseCommand(command: string, cwd: string, home: string, rules: Rules = RULES, visit?: (step: ShellStep) => void): ParsedCommand {
  const out: ParsedCommand = { reads: [], lists: [], searches: [], wholes: [], writes: [], madeDirs: [], uploads: [], heads: [], printers: [], nameSearches: [], unknown: false }
  try {
    if (typeof command !== 'string' || command.trim() === '') return out
    const state: State = { cwd: cwd || '/', home: home || '/', rules, out, depth: 0, dynamicArgs: false, vars: new Map(), visit }
    parseInto(command.length > 200_000 ? command.slice(0, 200_000) : command, state)
    if (command.length > 200_000) out.unknown = true
  } catch {
    out.unknown = true
  }
  // A path that is listed and read counts as read; one read in part anywhere in the command is not whole.
  out.lists = out.lists.filter(p => !out.reads.includes(p))
  out.wholes = out.wholes.filter(p => out.reads.includes(p))
  return out
}
