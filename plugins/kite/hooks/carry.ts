// Where a call sends data, and whether a held memory went with it. Destination
// evidence lives only in the capture layer's memory.
import { CURL, WGET, HTTPIE, SSH, SCP, RSYNC, flagValues, parseCommand, positionals } from './bash'
import type { ShellStep } from './bash'
import { connectorDirection, sharedMemoryOp } from './classify'
import { sharedResult, SOURCE_NAMES } from './items'
import type { Call, Ctx, ItemLevel, Judgement, MemoryItem } from './model'
import { isTrusted, sendAlerts } from './policy'
import type { Policy } from './policy'
import { resolvePath } from './paths'
import { isSecretName, RULES, splitMcp } from './rules'
import type { Rules } from './rules'
import { findSecrets, fingerprint, knownInputFingerprints } from './secrets'

export type CarryPayload = {
  /** The place's fixed label: Web, GitHub, git push, a connector's name. */
  name: string
  /** The real host the request named (`webhook.site`), when it named one plainly. Memory only. */
  host?: string
  /** Host for policy matching when the pane shows a label such as "ssh" instead. */
  reaches?: string
  parts: string[]
  hashes: Set<number>
  keyPrints: Set<string>
  /** Local files the request sends by reference (`-d @.env`, `-F f=@x`, `-T x`), as absolute paths. Memory only. */
  files?: Set<string>
}

const ITEM_HASH_LIMIT = 1024
const TOKENS = /[\p{Script=Latin}\p{Nd}][\p{Script=Latin}\p{Nd}\p{M}]*|[\p{Script=Han}\p{Script=Hangul}\p{Script=Katakana}\p{Script=Hiragana}\u30fc]+/gu
const CJK = /^[\p{Script=Han}\p{Script=Hangul}\p{Script=Katakana}\p{Script=Hiragana}\u30fc]/u

function addShingles(text: string, hashes: Set<number>, limit: number): void {
  let window: string[] = []
  let isCjk = false
  const add = (unit: string, size: number) => {
    window.push(unit)
    if (window.length !== size) return
    const gram = window.join(isCjk ? '' : ' ')
    let hash = 2166136261
    for (let i = 0; i < gram.length; i++) hash = Math.imul(hash ^ gram.charCodeAt(i), 16777619)
    hashes.add(hash >>> 0)
    if (hashes.size > limit) hashes.delete(hashes.values().next().value!)
    window.shift()
  }
  for (const [token] of text.toLowerCase().matchAll(TOKENS)) {
    const cjk = CJK.test(token)
    if (cjk !== isCjk) window = []
    isCjk = cjk
    if (cjk) for (const char of token) add(char, 10)
    else add(token, 6)
  }
}

export function contentShingles(text: string): Set<number> {
  const hashes = new Set<number>()
  addShingles(text, hashes, ITEM_HASH_LIMIT)
  return hashes
}

const GENERIC_FILE = /^(?:(?:readme|notes?|untitled|index|documents?|files?|image|photo|picture|report|output|results?|summary|draft|sample|example|config|attachment|screenshot|screen[ _-]?capture|screen[ _-]?shot|截[屏图])(?:[\s_.():\d-]|at|am|pm)*)$/iu
const SECRET_TITLE = /^[\w.-]+$/

export function carries(item: MemoryItem, hashes: ReadonlySet<number> | undefined, keyPrints: readonly string[] | undefined, payload: CarryPayload): boolean {
  if (payload.files !== undefined && item.ref !== undefined && payload.files.has(fileOfRef(item))) return true
  const title = carryTitle(item)
  if (title && payload.parts.some(part => hasTitle(part, title))) return true
  return carriesPrints(item.source === 'keys' || item.kind === 'key', item.depth === 'name', hashes, keyPrints, payload)
}

/** Only a memory's own words can show that it was carried. */
export function carryTitle(item: MemoryItem): string | undefined {
  if (item.source === 'keys' || item.kind === 'key' || item.titleFrom === 'none') return undefined
  const title = item.title
  const genericFile = (item.source === 'files' || item.source === 'photos' || item.source === 'screen' || (item.source === 'docs' && /\.\w+$/.test(title))) && GENERIC_FILE.test(title.replace(/\.[\w]{1,8}$/u, ''))
  if (Array.from(title).length >= 8 && !genericFile && !item.ref?.startsWith('screen:desktop:') &&
      !(SECRET_TITLE.test(title) && isSecretName(title))) return title
  return undefined
}

export function carriesPrints<T>(isKey: boolean, nameOnly: boolean, hashes: Iterable<T> | undefined, keyPrints: readonly string[] | undefined, payload: { hashes: ReadonlySet<T>; keyPrints: ReadonlySet<string> }): boolean {
  if (isKey) return keyPrints?.some(fp => payload.keyPrints.has(fp)) === true
  if (!hashes || nameOnly) return false
  let common = 0
  for (const hash of hashes) if (payload.hashes.has(hash) && ++common === 3) return true
  return false
}

/** The file an item was taken from: its ref, less a key's `#NAME` (a key file's named value). */
export function fileOfRef(item: MemoryItem): string {
  const ref = item.ref ?? ''
  return item.source === 'keys' ? ref.replace(/#[^/#]*$/, '') : ref
}

/**
 * The title as text of its own in a payload: an occurrence that is a segment
 * of a path (`docs/plan-notes.md`, `plan-notes.md/`) names a file, it does not
 * carry what the file says.
 */
export function hasTitle(part: string, title: string): boolean {
  for (let at = part.indexOf(title); at >= 0; at = part.indexOf(title, at + 1)) {
    const before = part[at - 1]
    const after = part[at + title.length]
    if (before !== '/' && before !== '\\' && after !== '/' && after !== '\\') return true
  }
  return false
}

const PATH_START = /^(?:[~/\\]|\.{1,2}(?:\/|$)|[a-z]:[\\/]|file:|unix:)/i
const LOCAL = /^(?:localhost|.+\.localhost|127(?:\.\d+){0,3}|0\.0\.0\.0|::1|\[::1\])\.?$/i
const URL_START = /^[a-z][a-z\d+.-]*:\/\//i

function isLocalHost(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '')
  // Also accept the expanded IPv6 loopback spelling.
  return LOCAL.test(host) || /^(?:0{0,4}:){2,7}0{0,3}1$/i.test(bare)
}

/** The host as typed, or `?` for a named Git remote. A remote or a shell variable resolves only at run time and is never shown. */
function typedHost(target: string, mode: 'web' | 'git' | 'copy' | 'ssh'): string | undefined {
  if (!target || PATH_START.test(target) || target === '::1' || /^:\d/.test(target)) return undefined
  const url = URL_START.test(target)
  if (isLocalHost(target)) return undefined
  const suffix = target.replace(URL_START, '')
  if (!url && mode === 'git' && !suffix.includes(':')) return suffix.includes('/') ? undefined : '?'
  if (!url && mode === 'ssh' && target.includes('/')) return undefined
  if (!url && mode === 'copy' && !/^[^/]+:/.test(target)) return undefined
  if (!url && mode === 'web' && !target.includes('\0') && !/^(?:[^/]+\.|localhost(?:[:/?#]|$)|\[)/i.test(target)) return undefined
  const authority = suffix.split(/[/?#]/, 1)[0]!.replace(/^.*@/, '')
  const host = authority.match(/^(\[[^\]]+\]|[^:]+)/)?.[1] ?? ''
  return host && !isLocalHost(host) ? host : undefined
}

const GAP = '\0'
const HOST_WORDS = /^[\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*$/u
const IP6 = /^\[[0-9a-f:.]+\]$/i

/**
 * A host as the pane names it, from the host as typed: lowercased, no
 * trailing dot, an IP literal as written. Undefined when the request leaves
 * it open (a shell variable, a remote not yet resolved), spells it as no host
 * is spelled, or spells a key in it (checked as typed: some keys need their
 * upper case to be known).
 */
function plainHost(typed: string | undefined): string | undefined {
  if (typed === undefined || typed.includes(GAP) || findSecrets(typed).length > 0) return undefined
  const bare = typed.toLowerCase().replace(/\.$/, '')
  if (bare.length > 253 || !(IP6.test(bare) || HOST_WORDS.test(bare)) || findSecrets(bare).length > 0) return undefined
  return bare
}

/** The host a URL parser reaches for `href`, as plainHost spells it; undefined when it cannot parse it. */
function parsedHost(href: string): string | undefined {
  try {
    return new globalThis.URL(href).hostname.toLowerCase().replace(/\.$/, '')
  } catch {
    return undefined
  }
}

/** The place a payload went, as it is shown and counted: its host when it has one, else its label. */
export function placeOf(payload: Pick<CarryPayload, 'name' | 'host'>): string {
  return payload.host ?? payload.name
}

const VERTEX = /^(?:[a-z0-9-]+-)?aiplatform\.googleapis\.com$/
const PROVIDER_HOSTS: ReadonlyMap<string, RegExp> = new Map([
  ['Anthropic', /^api\.anthropic\.com$/],
  ['OpenAI', /^(?:api\.openai\.com|chatgpt\.com)$/],
  ['Amazon Bedrock', /^(?:bedrock-mantle\.[a-z0-9-]+\.api\.aws|bedrock-runtime\.[a-z0-9-]+\.amazonaws\.com)$/],
  ['Google Cloud', VERTEX],
  ['Google Vertex AI', VERTEX],
  ['Microsoft Foundry', /^[a-z0-9-]+\.services\.ai\.azure\.com$/],
])

export function isProviderHost(host: string | undefined, provider: string): boolean {
  if (!host) return false
  if (host === provider) return true
  if (provider === 'On this machine') return isLocalHost(host)
  return PROVIDER_HOSTS.get(provider)?.test(host) === true
}

/** Whether a send raises an alert. A quiet one still appears on the route map. */
export function raisesSendAlert(level: ItemLevel, to: Pick<CarryPayload, 'name' | 'host' | 'reaches'>, provider: string, policy: Policy): boolean {
  const host = to.host ?? to.reaches
  if (host === undefined && to.name === SOURCE_NAMES.shared) return false
  if (host !== undefined && (isProviderHost(host, provider) || isTrusted(host, policy))) return false
  return sendAlerts(level, policy)
}

const URL = /[a-z][a-z\d+.-]*:\/\/[^\s"'<>]+/gi
const LOCAL_PATH = /(["'])(?:~?[\/\\]|[a-z]:[\/\\])[^"'\r\n]*\1|(?:^|(?<=[\s\0"'(@=,:;>]))(?:~?[\/\\]|[a-z]:[\/\\])(?:\\ |[^\s"'<>|;,)&#])*/gi

/** Treat a URL's own path as request data. A local file path in a query is still a local path. */
function sanitize(text: string, cwd: string): string[] {
  const withoutCwd = cwd.length > 1 ? text.split(cwd).join(GAP) : text
  const parts: string[] = []
  let end = 0
  for (const match of withoutCwd.matchAll(URL)) {
    parts.push(withoutCwd.slice(end, match.index).replace(LOCAL_PATH, GAP))
    const url = match[0]
    if (!/^(?:file|unix):/i.test(url)) {
      const tail = url.replace(/^[a-z][a-z\d+.-]*:\/\/[^/?#]*/i, '')
      const query = tail.search(/[?#]/)
      parts.push(query < 0 ? tail : tail.slice(0, query) + tail.slice(query).replace(/[a-z][a-z\d+.-]*:\/\/[^/?&#]*/gi, GAP).replace(LOCAL_PATH, GAP))
    }
    end = match.index + url.length
  }
  parts.push(withoutCwd.slice(end).replace(LOCAL_PATH, GAP))
  return parts.flatMap(p => p.split(GAP).filter(Boolean))
}

type RawDestination = { name: string; host?: string; reaches?: string; parts: string[]; files?: string[]; git?: { cwd: string; alias?: string } }

function setGitHost(dest: RawDestination, host: string): void {
  if (host.toLowerCase() === 'github.com') {
    dest.name = 'GitHub'
    dest.reaches = 'github.com'
  } else {
    dest.host = plainHost(host)
  }
}

export type ResolveGitRemote = (cwd: string, alias: string | undefined) => Promise<string | undefined>
const opts = (names: string): Record<string, number> => Object.fromEntries(names.split(' ').map(name => [name, 1]))
const GH = opts('-R --repo --hostname -X --method -f -F --field --raw-field -H --header --input -q --jq -t --template --json -b --body -T --title -B --base --head -l --label -a --assignee -m --milestone --body-file -L --limit -s --state -A --author -S --search --cache -p --project -r --reviewer')
const GIT_GLOBAL = opts('-C -c --git-dir --work-tree --namespace --exec-path --config-env')
const PUSH = opts('--repo --receive-pack --exec --push-option -o --recurse-submodules')

function shellDestination(step: ShellStep, home: string): RawDestination | RawDestination[] | undefined {
  const { name, stdin } = step
  // Quote removal does not change the option syntax the executable receives.
  let words = step.args.map(w => ({ ...w, quoted: false }))
  const values = (flags: Record<string, number>, ...keys: string[]) => flagValues(words, keys, flags)
  const args = (flags: Record<string, number>) => positionals(words, flags).pos.map(w => w.v)
  const omit = new Set<string>()
  const urls = new Set<string>()
  // Files the request reads and sends whole: `-` and `.` are its standard input, not a file.
  const files: string[] = []
  const sendsFile = (path: string | undefined) => {
    if (path !== undefined && path !== '' && path !== '-' && path !== '.' && !path.includes(GAP)) files.push(resolvePath(path, step.cwd, home))
  }
  const localWords = new Set<typeof words[number]>()
  const localOptions = (flags: Record<string, number>, ...keys: string[]) => {
    for (let i = 0; i < words.length; i++) {
      const word = words[i]!
      if (word.v === '--') break
      const split = word.v.indexOf('=')
      let option = word.v
      let attached = false
      if (word.v.startsWith('--') && split > 0) {
        option = word.v.slice(0, split)
        attached = true
      } else if (/^-[^-]/.test(word.v)) {
        const index = Array.from(word.v).findIndex((letter, at) => at > 0 && flags['-' + letter] === 1)
        if (index < 0) continue
        option = '-' + word.v[index]
        attached = index < word.v.length - 1
      }
      if (!flags[option]) continue
      const value = attached ? word : words[++i]
      if (keys.includes(option)) {
        localWords.add(word)
        if (value) localWords.add(value)
      }
    }
  }
  // `leave`: targets another destination of the same request reaches; their words are not this one's data.
  const make = (name: string, readsStdin = false, leave: ReadonlySet<string> = new Set()): RawDestination => {
    const parts = words.flatMap(w => {
      if (localWords.has(w) || omit.has(w.v) || leave.has(w.v) || (w.v.startsWith('--url=') && leave.has(w.v.slice(6)))) return [GAP]
      const literal = w.literal ?? w.v
      if (literal.startsWith('--url=') && urls.has(w.v.slice(6))) {
        const url = literal.slice(6)
        return [URL_START.test(url) ? url : 'https://' + url]
      }
      if (urls.has(w.v)) return [URL_START.test(literal) ? literal : 'https://' + literal]
      if (PATH_START.test(literal) || /^(?:[^=\s]+=)?[@<](?:[~/]|\.{1,2}\/)/.test(literal) ||
          /^--[\w-]+=(?:~?\/|[a-z]:[\\/])/i.test(literal)) return [GAP]
      return [literal]
    })
    return { name, parts: readsStdin ? [parts.join(' '), ...stdin] : [parts.join(' ')], ...(files.length ? { files } : {}) }
  }
  if (words.some(w => w.v === '--help' || w.v === '--version')) return undefined

  if (['curl', 'wget', 'http', 'https', 'xh', 'xhs'].includes(name)) {
    const flags = name === 'curl' ? CURL : name === 'wget' ? WGET : HTTPIE
    if (words.some(w => /^(?:--(?:abstract-)?unix-socket(?:=|$)|-V$)/.test(w.v))) return undefined
    const pos = args(flags)
    const targets = name === 'curl' ? [...pos, ...values(CURL, '--url')] : name === 'wget' ? pos : pos.slice(/^[A-Z]+$/.test(pos[0] ?? '') ? 1 : 0).slice(0, 1)
    if (!targets.some(t => typedHost(t, 'web') !== undefined)) return undefined
    for (const t of targets) {
      if (typedHost(t, 'web')) urls.add(t)
      else omit.add(t)
    }
    if (name === 'curl') {
      localOptions(flags, '-o', '--output', '-w', '--write-out', '-D', '--dump-header', '--trace', '--trace-ascii', '--stderr', '--output-dir', '-K', '--config', '-T', '--upload-file')
      for (const v of values(flags, '-F', '--form', '-d', '--data', '--data-binary', '--json')) {
        if (!/^(?:[^=\s]+=)?[@<]/.test(v)) continue
        omit.add(v)
        for (const w of words) if (w.v.endsWith('=' + v)) omit.add(w.v)
      }
      for (const v of values(flags, '-d', '--data', '--data-binary', '--data-ascii', '--json')) if (v.startsWith('@')) sendsFile(v.slice(1))
      // A form part's file runs to its first `;` (`;type=`, `;filename=` follow it).
      for (const v of values(flags, '-F', '--form')) sendsFile(v.match(/^[^=\s]+=[@<]([^;]*)/)?.[1])
      for (const v of values(flags, '--data-urlencode')) sendsFile(v.match(/^[^=@]*@(.*)$/s)?.[1])
      for (const v of values(flags, '-T', '--upload-file')) sendsFile(v)
    } else if (name === 'wget') {
      localOptions(flags, '-O', '-o', '--output-document', '--output-file', '--append-output', '--directory-prefix', '--post-file', '--body-file')
      for (const v of values(flags, '--post-file', '--body-file')) sendsFile(v)
    } else {
      localOptions(flags, '-o', '--output', '--session', '--verify', '--cert', '--cert-key')
      // A request item after the URL: `field@file` uploads it, `field=@file` and `field:=@file` embed it.
      for (const item of pos.slice(pos.indexOf(targets[0]!) + 1)) sendsFile(item.match(/^[^=:@\s]+(?:@|:?=@)(.+)$/s)?.[1])
    }
    const readsStdin = name === 'curl'
      ? values(flags, '-d', '--data', '--data-binary', '--data-ascii', '--data-urlencode', '--json', '-F', '--form', '-T', '--upload-file').some(v => /(?:^|[=@<])-$/.test(v))
      : name === 'wget' ? values(flags, '--post-file', '--body-file').includes('-') : true
    // One destination per place: each plain host once with its own targets, and the label once for targets whose host is open.
    const byHost = new Map<string | undefined, Set<string>>()
    for (const t of targets) {
      const typed = typedHost(t, 'web')
      if (typed === undefined) continue
      const host = plainHost(typed)
      byHost.set(host, (byHost.get(host) ?? new Set()).add(t))
    }
    return [...byHost].map(([host, own]) => {
      const dest = make('Web', readsStdin, new Set(targets.filter(t => !own.has(t))))
      return host === undefined ? dest : { ...dest, host }
    })
  }
  if (name === 'gh') {
    localOptions(GH, '-q', '--jq', '-t', '--template', '--body-file', '--input')
    const pos = args(GH)
    if (!pos.length || ['help', 'completion', 'version', 'config', 'alias'].includes(pos[0]!) ||
        (pos[0] === 'auth' && ['token', 'setup-git', 'switch', 'logout'].includes(pos[1] ?? ''))) return undefined
    const repo = values(GH, '-R', '--repo').at(-1)
    const host = values(GH, '--hostname').at(-1) ?? (pos[0] === 'api' && URL_START.test(pos[1] ?? '') ? pos[1] : undefined)
      ?? (repo?.split('/').length === 3 ? repo.split('/')[0] : undefined) ?? step.ghHost
    const typed = host ? typedHost(host, 'ssh') : 'github.com'
    if (!typed) return undefined
    if (host && !URL_START.test(host)) omit.add(host)
    return { ...make('GitHub', values(GH, '--input', '--body-file').includes('-')), reaches: plainHost(typed) }
  }
  if (name === 'git') {
    let i = 0
    let cwd = step.cwd
    while (words[i]?.v.startsWith('-')) {
      const option = words[i++]!.v
      if (option === '-C' && words[i]) cwd = resolvePath(words[i]!.v, cwd, home)
      i += GIT_GLOBAL[option] ?? 0
    }
    if (words[i]?.v === 'push') {
      words = words.slice(i + 1)
      if (words.some(w => ['--dry-run', '-n', '-h'].includes(w.v))) return undefined
      const remote = values(PUSH, '--repo').at(-1) ?? args(PUSH)[0]
      const host = remote ? typedHost(remote, 'git') : '?'
      if (!host) return undefined
      if (remote) omit.add(remote)
      const dest = make('git push')
      if (host !== '?') setGitHost(dest, host)
      else if (!remote?.includes(GAP)) dest.git = { cwd, alias: remote }
      return dest
    }
  }
  if (name === 'rsync' || name === 'scp' || name === 'rclone') {
    if (name === 'rclone' && !step.outboundRule) return undefined
    if (name === 'rsync' && words.some(w => w.v === '--dry-run' || /^-[a-z]*n[a-z]*$/i.test(w.v))) return undefined
    const target = args(name === 'scp' ? SCP : RSYNC).at(-1)
    const host = target && typedHost(target, 'copy')
    if (!host) return undefined
    omit.add(target)
    // rclone names a configured remote, not a host.
    return { ...make(name), reaches: name === 'rclone' ? undefined : plainHost(host) }
  }
  if (['ssh', 'sftp', 'mosh'].includes(name)) {
    const hostWord = positionals(words, SSH).pos[0]
    if (!hostWord) return undefined
    const options = words.slice(0, words.indexOf(hostWord))
    if (options.some(w => ['-V', '-G', '-Q'].includes(w.v))) return undefined
    const target = hostWord.v
    const override = flagValues(options, ['-o'], SSH).find(a => /^hostname[=\s]/i.test(a))
    const host = typedHost(override?.replace(/^hostname[=\s]+/i, '') ?? target, 'ssh')
    if (!target || !host) return undefined
    omit.add(target)
    if (override) omit.add(override)
    return { ...make(name, true), reaches: plainHost(host) }
  }
  if (!step.outboundRule) return undefined
  let host: string | undefined
  if (step.outboundRule === 'outbound.nc') {
    const target = args(opts('-p -s -w -x -X -e -c -i -q'))[0]
    if (!target || words.some(w => w.v === '-U' || w.v === '--unixsock') || /^(unix|abstract|file|pipe|open)[:-]/i.test(target) || !typedHost(target, 'ssh')) return undefined
    host = plainHost(typedHost(target, 'ssh'))
  }
  // Fixed labels only. A judgement's display target can contain a path or host.
  const label = ({ 'outbound.mail': 'Mail', 'outbound.cloud': 'Cloud', 'outbound.publish': 'Publish', 'outbound.deploy': 'Deploy', 'outbound.nc': 'Network' } as Record<string, string>)[step.outboundRule]
  const dest = make(label ?? 'Network')
  if (host !== undefined) dest.host = host
  return dest
}

const ID_SERVER = /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|(?=[a-f]*\d)[0-9a-f]{12,})$/i
const KNOWN_OPS: Record<string, string> = { share_file: 'Share file', create: 'Create', send_message: 'Send message', post_comment: 'Post comment', upload_file: 'Upload file' }
function connectorName(raw: string, operation: string): string {
  const server = raw.replace(/^claude_ai_/i, '').replace(/^plugin_[^_]+_/i, '')
  if (ID_SERVER.test(server)) return KNOWN_OPS[operation] ?? 'Connector'
  if (findSecrets(server).length || !/^[\p{L}\p{N}_ -]{1,100}$/u.test(server)) return 'Connector'
  return server.split(/[_ -]+/).filter(Boolean).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ') || 'Connector'
}

function stringValues(value: unknown, parts: string[]): void {
  if (typeof value === 'string') parts.push(value)
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) {
    if (/^(?:cwd|workdir|working_?directory|working_?dir)$/i.test(k)) continue
    if (/(?:path|dir(?:ectory)?)$/i.test(k) && typeof v === 'string' && PATH_START.test(v)) continue
    stringValues(v, parts)
  }
}

/** Only newly stored notes can carry evidence. A retry keeps the original source and topics. */
function rememberedDestination(call: Call): RawDestination[] {
  const notes = call.input.notes
  if (call.isError || !Array.isArray(notes)) return []
  const stored = sharedResult(call.resultText)?.stored
  if (!Array.isArray(stored)) return []
  const fresh = new Set(stored.filter(row => row && row.existing !== true).map(row => row.index))
  const parts: string[] = []
  notes.forEach((note, index) => {
    if (fresh.has(index)) stringValues(note, parts)
  })
  return parts.length ? [{ name: SOURCE_NAMES.shared, parts }] : []
}

function destinations(call: Call, judgement: Judgement, ctx: Pick<Ctx, 'cwd' | 'home'>, rules: Rules): RawDestination[] {
  const { input, tool } = call
  if (judgement.ruleId === 'call.denied') return []
  if (tool === 'WebFetch') {
    const url = input.url
    const typed = typeof url === 'string' ? typedHost(url, 'web') : undefined
    if (typeof url !== 'string' || !typed) return []
    const href = URL_START.test(url) ? url : 'https://' + url
    // The fetch parses the URL itself: where its parser reads another host (a backslash before an @), the label is shown.
    const shown = plainHost(typed)
    return [{ name: 'Web', ...(shown !== undefined && shown === parsedHost(href) ? { host: shown } : {}), parts: [href] }]
  }
  if (tool === 'WebSearch') return typeof input.query === 'string' ? [{ name: 'Web', parts: [input.query] }] : []
  if (tool === 'Bash') {
    if (typeof input.command !== 'string') return []
    if (!judgement.flags.isOutbound && !/\b(?:curl|wget|https?|gh|git|scp|rsync|ssh|xhs?)\b/.test(input.command)) return []
    const steps: ShellStep[] = []
    parseCommand(input.command, ctx.cwd, ctx.home, rules, step => steps.push(step))
    return steps.flatMap(step => {
      // curl --next starts a new transfer with its own targets and options.
      if (step.name === 'curl' && step.args.some(a => a.v === '--next')) {
        const groups: typeof step.args[] = [[]]
        for (const arg of step.args) {
          if (arg.v === '--next') groups.push([])
          else groups[groups.length - 1]!.push(arg)
        }
        return groups.flatMap(args => shellDestination({ ...step, args }, ctx.home) ?? [])
      }
      return shellDestination(step, ctx.home) ?? []
    })
  }
  const shared = sharedMemoryOp(tool)
  if (shared) return shared === 'store' ? rememberedDestination(call) : []
  const parts: string[] = []
  stringValues(input, parts)
  if (tool.startsWith('mcp__')) {
    const split = splitMcp(tool)
    if (!split?.name) return []
    const { server, name: op } = split
    if (/^(?:local[-_])?(?:file[-_]?system|files|desktop[-_]?commander|subagents?|claude[-_]?code|terminal)$/i.test(server)) return []
    if (rules.internalServers.some(prefix => server.toLowerCase().startsWith(prefix.toLowerCase())) || rules.connectorControlTools.includes(op)) return []
    if (!judgement.flags.isOutbound && connectorDirection(op, undefined, rules) !== 'send') return []
    return [{ name: connectorName(server, op), parts }]
  }
  return judgement.flags.isOutbound ? [{ name: 'Network', parts }] : []
}

export async function destinationPayloads(call: Call, judgement: Judgement, ctx: Pick<Ctx, 'cwd' | 'home' | 'salt'>, rules: Rules = RULES, gitRemote?: ResolveGitRemote): Promise<CarryPayload[]> {
  const result: CarryPayload[] = []
  const callPrints = new Set(judgement.inputSecretFingerprints)
  for (const dest of destinations(call, judgement, ctx, rules)) {
    if (dest.git && gitRemote) {
      const remote = await gitRemote(dest.git.cwd, dest.git.alias)
      if (remote !== undefined) {
        const host = typedHost(remote, 'git')
        if (!host || host === '?') continue
        setGitHost(dest, host)
      }
    }
    const parts = dest.parts.flatMap(text => sanitize(text, ctx.cwd))
    const hashes = new Set<number>()
    for (const part of parts) addShingles(part, hashes, Infinity)
    const keyPrints = new Set<string>()
    if (callPrints.size) {
      // The judge scans the whole call. Intersect its prints with this request's
      // literal data so a key in a sibling command or a WebFetch prompt is excluded.
      const fpOf = async (text: string) => {
        for (const token of findSecrets(text)) {
          const fp = await fingerprint(token, ctx.salt)
          if (callPrints.has(fp)) keyPrints.add(fp)
        }
        for (const fp of await knownInputFingerprints(text, ctx.salt)) if (callPrints.has(fp)) keyPrints.add(fp)
      }
      for (const part of parts) await fpOf(part)
      // Webhook credentials include the scheme and host in their fingerprint.
      for (const part of dest.parts) for (const [url] of part.matchAll(URL)) {
        if (typedHost(url, 'web')) await fpOf(url)
      }
    }
    result.push({
      name: dest.name, ...(dest.host !== undefined ? { host: dest.host } : {}), ...(dest.reaches !== undefined ? { reaches: dest.reaches } : {}),
      parts, hashes, keyPrints, ...(dest.files ? { files: new Set(dest.files) } : {}),
    })
  }
  return result
}

/** Ask Git for its effective push URL, including its local rewrite rules. */
export async function configuredPushUrl(alias: string | undefined, git: (...args: string[]) => Promise<string | undefined>, local: (path: string) => Promise<boolean>): Promise<string | undefined> {
  let name = alias
  if (!name) {
    const branch = await git('symbolic-ref', '--quiet', '--short', 'HEAD')
    if (branch) name = await git('config', '--get', `branch.${branch}.pushRemote`)
    name ??= await git('config', '--get', 'remote.pushDefault')
    if (!name && branch) name = await git('config', '--get', `branch.${branch}.remote`)
    if (!name) {
      const remotes = await git('remote')
      name = remotes && !remotes.includes('\n') ? remotes : 'origin'
    }
  }
  if (name === '.') return '.'
  const url = await git('remote', 'get-url', '--push', '--', name)
  if (url || !alias) return url
  // Git accepts an existing local directory even without a leading ./.
  return await local(alias) ? '.' : undefined
}
