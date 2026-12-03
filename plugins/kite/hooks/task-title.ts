import { maskSecrets } from './secrets'

/** The most a prompt title holds, in characters. */
export const TASK_TITLE_MAX = 80
const MAX_PROMPT_CHARS = 20_000
const MAX_LEADING_WRAPPERS = 64

/** Folders a plain `@/...` mention may start with to be a file (`@/components/x` is an import alias). */
const MENTION_ROOTS = /^\/(?:Users|home|private|tmp|var|Volumes|opt|mnt|Applications|Library)\/./
/** A Windows drive (`C:\`, `C:/`). */
const DRIVE = /^[A-Za-z]:[\\/]/
/** Punctuation that ends a sentence around a mention, never part of it. */
const MENTION_TAIL = /[),.;:!?，。；：！？）]+$/
/** A file's extension: up to 8 letters or digits, at least one a letter. */
const EXTENSION = /\.(?=[A-Za-z0-9]{0,7}[A-Za-z])[A-Za-z0-9]{1,8}$/

/** A `#L10` or `#L10-20` line range after a mentioned file. */
function withoutLineRange(path: string): string {
  return path.replace(/#L\d+(?:-L?\d+)?$/, '')
}

/** Whether a quoted mention (`@"..."`) names a file: its text is a path. */
function isQuotedFile(text: string): boolean {
  return text.startsWith('/') || text.startsWith('~/') || text.startsWith('./') || text.startsWith('../') || DRIVE.test(text)
}

/** Whether a plain mention (`@x`) names a file; `@/alias`, `@scope/pkg` and `@someone` do not. */
function isPlainFile(text: string): boolean {
  const path = withoutLineRange(text)
  if (MENTION_ROOTS.test(path) || DRIVE.test(path)) return true
  if (path.startsWith('~/') || path.startsWith('./') || path.startsWith('../')) return path.length > 2
  if (path.startsWith('/')) return false
  const base = path.slice(path.lastIndexOf('/') + 1)
  // `src/foo.ts`, `README.md`: a name with an extension, in a folder or not.
  return /^[^/@]/.test(path) && EXTENSION.test(base) && base.replace(EXTENSION, '') !== ''
}

/** Whether a text holds a letter or a digit (what is left of `(@/a.md)` holds neither). */
function hasWords(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text)
}

/** A line that is a tag alone (`<context kind="x">`, `</context>`): never the person's words. */
const TAG_LINE = /^\s*<\/?[a-z][a-z0-9_-]{0,40}(?:\s[^<>]*)?\/?>\s*$/i

/** Leading engine wrappers of any length (`<system-reminder>...</system-reminder>`) taken off the front. */
function withoutLeadingWrappers(text: string): string {
  let rest = text
  for (let i = 0; i < MAX_LEADING_WRAPPERS; i++) {
    const open = /^\s*<([a-z][a-z0-9_-]{0,40})(?:\s[^>\n]{0,400})?>/i.exec(rest)
    if (open === null) break
    // A closing tag may repeat the opening's attributes (`</context kind="x">`).
    const close = new RegExp(`</${open[1]}(?:\\s[^>]*)?>`, 'gi')
    close.lastIndex = open[0].length
    const found = close.exec(rest)
    if (found === null) break
    rest = rest.slice(found.index + found[0].length)
  }
  return rest
}

/** A URL as its host (`https://user@docs.example.com/a?b` is `docs.example.com`); trailing punctuation kept. */
function urlsAsHosts(text: string): string {
  return text.replace(/\bhttps?:\/\/[^\s<>"'`]+/gi, url => {
    const tail = /[),.;:!?]+$/.exec(url)?.[0] ?? ''
    const authority = url.slice(url.indexOf('//') + 2, url.length - tail.length).split(/[/?#]/)[0] ?? ''
    const host = authority.slice(authority.lastIndexOf('@') + 1)
    return host === '' ? tail : `${host}${tail}`
  })
}

/** Words a period follows without ending the sentence (`Dr. Patel`, `e.g. this`). */
const ABBREVIATION = /(?:^|\s)(?:Mr|Mrs|Ms|Dr|Prof|St|Jr|Sr|vs|etc|e\.g|i\.e|cf|approx|No|Fig)$/

/** The first sentence of a line: cut at 。！？；, or at . ! ? ; before a space; a question or exclamation keeps its mark. */
function firstSentence(line: string): string {
  const ends = /[。；！？]|[.;!?](?=\s)/g
  for (let m = ends.exec(line); m !== null; m = ends.exec(line)) {
    if (m[0] === '.' && ABBREVIATION.test(line.slice(0, m.index))) continue
    const head = line.slice(0, m.index + (/[！？!?]/.test(m[0]) ? 1 : 0))
    return hasWords(head) ? head : line
  }
  return line
}

/** One line of at most `max` characters by code point, `…` at a cut. */
function clipTitle(text: string, max: number): string {
  const chars = Array.from(text.replace(/\s+/g, ' ').trim())
  return chars.length > max ? `${chars.slice(0, max - 1).join('').trimEnd()}…` : chars.join('')
}

/**
 * The task's title from the person's first prompt: the engine's wrappers
 * (`<system-reminder>`, `<command-name>`) and attached files taken out, then
 * the first sentence of the first line, a link as its host, keys masked, at
 * most TASK_TITLE_MAX characters. Named after the first attached file when
 * nothing else was typed. Undefined when nothing of the person's is left.
 */
export function taskTitleOf(text: string | undefined): string | undefined {
  if (typeof text !== 'string') return undefined
  const bare = withoutLeadingWrappers(text)
    .slice(0, MAX_PROMPT_CHARS)
    .replace(/<([a-z][a-z0-9_-]{0,40})(\s[^>]*)?>[\s\S]*?<\/\1(?:\s[^>]*)?>/gi, ' ')
    .replace(/<[a-z][a-z0-9_-]{0,40}\s*\/>/gi, ' ')
    .trim()
  if (bare === '' || bare.startsWith('[Request interrupted') || /^Caveat:/.test(bare)) return undefined
  // An attached file (`@"/path/a b.md"`, `@/Users/me/x.md`, `@src/x.ts`) is not the task: drop it,
  // and when nothing else was typed, name the task after the file.
  const mentions: string[] = []
  const typed = bare.replace(/(?<![A-Za-z0-9_.+\-@/\\])@(?:"([^"\n]{1,1000})"|([^\s"]{1,1000}))/g, (whole: string, quoted: string | undefined, plain: string | undefined) => {
    if (quoted !== undefined) {
      if (!isQuotedFile(quoted)) return whole
      mentions.push(quoted)
      return ' '
    }
    const raw = plain ?? ''
    const tail = MENTION_TAIL.exec(raw)?.[0] ?? ''
    const path = raw.slice(0, raw.length - tail.length)
    if (!isPlainFile(path)) return whole
    mentions.push(path)
    return ` ${tail}`
  })
  // The first line with words, without the gaps and empty brackets a dropped file left.
  const line = (typed.split('\n').find(one => hasWords(one) && !TAG_LINE.test(one)) ?? '').replace(/[ \t]+(?=[),.;:!?，。；：！？）])/g, '').replace(/[(（[]\s*[)）\]]/g, '').replace(/^[\s),.;:，。；：）]+/, '')
  const first = mentions[0]
  const named = line !== '' ? firstSentence(urlsAsHosts(maskSecrets(line.trim()))) : first !== undefined ? maskSecrets(fileTitleOf(first)) : ''
  const one = clipTitle(named, TASK_TITLE_MAX)
  return one === '' ? undefined : one
}

/** A file's name without its folder, line range or extension, as a title (`.env` stays `.env`). */
function fileTitleOf(path: string): string {
  const base = withoutLineRange(path.trim()).replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? ''
  const stem = base.replace(/\.[A-Za-z0-9]{1,8}$/, '')
  return stem === '' ? base : stem
}
