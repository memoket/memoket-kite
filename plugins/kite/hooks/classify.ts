// The classifier: one tool call in, one Judgement out. Rules only, no model.
// Pure: no I/O, no `$`, so it runs both in the mod and in the Codex plugin's Node bundle.

import type { Action, Call, Category, Color, Ctx, Judgement } from './model'
import { maskPath, parseCommand, parseUrl, urlText } from './bash'
import { displayPath, isAbsolutePath, isUnder, isWindowsPath, resolvePath } from './paths'
import {
  globBase,
  matchGlob,
  RULES,
  secretDirRule,
  secretFileRule,
  splitMcp,
} from './rules'
import type { ConnectorClass, ConnectorKind, PersonalKind, Rules } from './rules'
import { assignedSecrets, findSecrets, fingerprint, keyBindings, knownInputFingerprints, knownSlowFingerprint, maskSecrets, slowFingerprint } from './secrets'

type Hit = {
  action: Action
  category: Category
  color: Color
  ruleId: string
  target: string
  isPrivate: boolean
  isExternal: boolean
}

type Decision = Hit & { isOutbound: boolean; /** Nothing came back: the call failed or never ran. */ noResult?: boolean }

const COLOR_RANK: Record<Color, number> = { green: 1, yellow: 2, red: 3 }

const CATEGORY_RANK: Record<Category, number> = {
  secret: 20,
  personal: 15,
  connector_private: 14,
  inbound: 13,
  external_text: 12,
  web: 11,
  other_project: 10,
  outside: 9,
  connector_other: 8,
  outbound: 7,
  project: 5,
  instructions: 4,
  command_output: 3,
  agent: 2,
  user: 1,
}

function rank(h: Hit): number {
  // Within a color, content that came back outranks a listing of names.
  return COLOR_RANK[h.color] * 100 + (h.action === 'list' ? 0 : 50) + CATEGORY_RANK[h.category]
}

function pick(hits: Hit[]): Hit | undefined {
  let best: Hit | undefined
  for (const h of hits) if (!best || rank(h) > rank(best)) best = h
  return best
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined
}

function hit(
  action: Action,
  category: Category,
  color: Color,
  ruleId: string,
  target: string,
  isPrivate = false,
  isExternal = false,
): Hit {
  return { action, category, color, ruleId, target, isPrivate, isExternal }
}

function decision(h: Hit, isOutbound = false): Decision {
  return { ...h, isOutbound }
}

/** Home itself, or a folder above it: a repository there says nothing about one project. */
function isHomeOrAbove(dir: string, home: string): boolean {
  return dir === '/' || dir === home || isUnder(home, dir)
}

/** One of the person's own folders itself (`~/Documents`, `~/Desktop`): a session run there is not a project. */
function isPersonalRoot(dir: string, home: string, rules: Rules): boolean {
  const d = dir.replace(/\/+$/, '')
  return (rules.personalFileDirs ?? RULES.personalFileDirs).some(root => {
    if (typeof root !== 'string') return false
    const path = `${home.replace(/\/+$/, '')}/${root.replace(/^\/+|\/+$/g, '')}`
    return d === path || (isWindowsPath(d) && isUnder(d, path) && isUnder(path, d))
  })
}

function personalOrInbound(abs: string, home: string, rules: Rules): { kind: PersonalKind | 'inbound'; dir: string } | undefined {
  let best: { kind: PersonalKind | 'inbound'; dir: string } | undefined
  const consider = (rel: string, kind: PersonalKind | 'inbound') => {
    const dir = home + '/' + rel.replace(/^\/+|\/+$/g, '')
    if (isUnder(abs, dir) && (!best || dir.length > best.dir.length)) best = { kind, dir }
  }
  for (const p of rules.personalDirs) consider(p.path, p.kind)
  for (const d of rules.inboundDirs) consider(d, 'inbound')
  return best
}

function safeRepoOf(ctx: Ctx, abs: string, rules: Rules = RULES): string | undefined {
  try {
    const r = typeof ctx.repoOf === 'function' ? ctx.repoOf(abs) : undefined
    if (typeof r !== 'string' || !isAbsolutePath(r)) return undefined
    // An installed tool's own clone (Homebrew's prefix) is not a project.
    return rules.toolRepoRoots.some(g => matchGlob(g, r.replace(/\/+$/, ''), ctx.home)) ? undefined : r
  } catch {
    return undefined
  }
}

function inProject(abs: string, ctx: Ctx): boolean {
  const repo = ctx.cwdRepo
  if (repo && !isHomeOrAbove(repo, ctx.home)) return isUnder(abs, repo)
  if (!repo) {
    const r = safeRepoOf(ctx, ctx.cwd)
    if (r && !isHomeOrAbove(r, ctx.home)) return isUnder(abs, r)
    if (ctx.cwd && !isHomeOrAbove(ctx.cwd, ctx.home)) return isUnder(abs, ctx.cwd)
  }
  return false
}

function isInstruction(abs: string, ctx: Ctx, rules: Rules): boolean {
  if (rules.instructionPaths.some(g => matchGlob(g, abs, ctx.home))) return true
  const name = abs.slice(abs.lastIndexOf('/') + 1)
  if (!rules.instructionFiles.includes(name)) return false
  if (inProject(abs, ctx)) return true
  if (rules.agentHomes.some(d => isUnder(abs, ctx.home + '/' + d))) return true
  // A file in a folder at or above cwd is loaded for the session (CLAUDE.md in a parent folder).
  const dir = abs.slice(0, abs.lastIndexOf('/')) || '/'
  return isUnder(ctx.cwd, dir)
}

type PathMode = 'read' | 'search' | 'list' | 'edit' | 'write'

function realOf(ctx: Ctx, abs: string): string | undefined {
  try {
    const real = typeof ctx.realOf === 'function' ? ctx.realOf(abs) : undefined
    return typeof real === 'string' && isAbsolutePath(real) ? real : undefined
  } catch {
    return undefined
  }
}

/**
 * The category of one absolute path read, searched, listed or written. A symlinked path
 * (`ctx.realOf`) is also judged where it lands, with cwd and its repo resolved the same way;
 * the landing wins when its color is higher, shown under the path as spelled.
 */
export function classifyPath(abs: string, ctx: Ctx, mode: PathMode = 'read', rules: Rules = RULES): Hit {
  const spelled = classifySpelled(abs, ctx, mode, rules)
  const real = realOf(ctx, abs)
  if (real === undefined || real === abs) return spelled
  const realCtx: Ctx = { ...ctx, cwd: realOf(ctx, ctx.cwd) ?? ctx.cwd }
  if (ctx.cwdRepo !== undefined) realCtx.cwdRepo = realOf(ctx, ctx.cwdRepo) ?? ctx.cwdRepo
  const landed = classifySpelled(real, realCtx, mode, rules)
  return COLOR_RANK[landed.color] > COLOR_RANK[spelled.color] ? { ...landed, target: spelled.target } : spelled
}

function classifySpelled(abs: string, ctx: Ctx, mode: PathMode, rules: Rules): Hit {
  const home = ctx.home
  const shown = displayPath(abs, home)
  const lookup = globBase(abs)
  const action: Action = mode === 'edit' || mode === 'write' ? 'write' : mode
  const reads = mode === 'read' || mode === 'search' || mode === 'edit'
  // Only content that came back can be private or external; names and writes are neither.
  const flagged = mode === 'read' || mode === 'search'

  if (reads) {
    // A folder of key files counts only when the search runs through the folder itself, not a glob inside it.
    const rule = secretFileRule(abs, home, rules) ?? (mode === 'search' ? secretDirRule(abs, home, rules) : undefined)
    if (rule) return hit(action, 'secret', 'red', rule.id, shown, true, false)
  }
  if (rules.toolResultPaths.some(g => matchGlob(g, abs, home))) {
    return hit(action, 'command_output', 'green', 'path.tool_results', shown)
  }
  if (isInstruction(lookup, ctx, rules)) return hit(action, 'instructions', 'green', 'path.instructions', shown)

  const cwdRepo = ctx.cwdRepo && !isHomeOrAbove(ctx.cwdRepo, home) ? ctx.cwdRepo : undefined
  if (cwdRepo && isUnder(lookup, cwdRepo)) return hit(action, 'project', 'green', 'path.project', shown)

  const pi = personalOrInbound(lookup, home, rules)
  if (pi) {
    if (pi.kind === 'inbound') return hit(action, 'inbound', 'yellow', 'path.inbound', shown, false, flagged)
    const external = flagged && rules.alsoExternalKinds.includes(pi.kind)
    return hit(action, 'personal', 'yellow', `path.personal.${pi.kind}`, shown, flagged, external)
  }

  // Outside any repo, the folder the session runs in is its project (a folder of several repos included).
  if (!cwdRepo && ctx.cwd && !isHomeOrAbove(ctx.cwd, home) && !isPersonalRoot(ctx.cwd, home, rules) && isUnder(lookup, ctx.cwd)) {
    return hit(action, 'project', 'green', 'path.cwd', shown)
  }
  const repo = safeRepoOf(ctx, lookup, rules)
  if (repo && !isHomeOrAbove(repo, home)) {
    if (!cwdRepo && isUnder(ctx.cwd, repo)) return hit(action, 'project', 'green', 'path.project', shown)
    if (repo !== cwdRepo) return hit(action, 'other_project', 'yellow', 'path.other_project', shown)
  }
  // The agent's own scratch files: its own work and earlier output, not the person's.
  if (rules.agentWorkPaths.some(g => matchGlob(g, lookup, home))) {
    return hit(action, 'command_output', 'green', 'path.agent_temp', shown)
  }
  if (home && home !== '/' && isUnder(lookup, home)) return hit(action, 'outside', 'yellow', 'path.outside_home', shown)
  if (isUnder(lookup, '/Volumes')) return hit(action, 'outside', 'yellow', 'path.volume', shown)
  const users = /^\/Users\/[^/]+/.exec(lookup)
  if (users && users[0] !== home && users[0] !== '/Users/Shared') return hit(action, 'outside', 'yellow', 'path.other_user', shown)
  return hit(action, 'outside', 'green', 'path.system', shown)
}

export const SHARED_MEMORY_SERVER = 'kite_memory'

/** Match the full local tool name, since a hosted connector can have the same server id. */
export function sharedMemoryOp(tool: string): 'read' | 'store' | 'forget' | undefined {
  switch (tool) {
    case 'mcp__kite_memory__request_access':
    case 'mcp__kite_memory__recall':
    case 'mcp__kite_memory__query':
    case 'mcp__kite_memory__history':
    case 'mcp__kite_memory__overview': return 'read'
    case 'mcp__kite_memory__remember': return 'store'
    case 'mcp__kite_memory__forget': return 'forget'
  }
}

// ---------------------------------------------------------------------------
// Connectors

function tokens(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

function longestKeyword<T>(map: Record<string, T>, text: string): T | undefined {
  let best: string | undefined
  for (const k of Object.keys(map)) {
    if (text.includes(k.toLowerCase()) && (!best || k.length > best.length)) best = k
  }
  return best === undefined ? undefined : map[best]
}

function toolKeyword<T>(map: Record<string, T>, toks: string[]): T | undefined {
  for (const t of toks) {
    if (map[t] !== undefined) return map[t]
    if (t.endsWith('s') && map[t.slice(0, -1)] !== undefined) return map[t.slice(0, -1)]
  }
  return undefined
}

function connectorOf(server: string, tool: string, rules: Rules): { kind: ConnectorKind; cls: ConnectorClass } {
  const s = server.toLowerCase()
  const toks = tokens(tool)
  // The server's name first (a person's rules.json can name an id-named server there), then the tool's words.
  const kind = longestKeyword(rules.connectorKinds, s) ?? toolKeyword(rules.connectorToolKeywords, toks) ?? 'other'
  const named = longestKeyword(rules.connectors, s)
  const cls: ConnectorClass = named === 'private' || (named === undefined && rules.privateConnectorKinds.includes(kind)) ? 'private' : 'other'
  return { kind, cls }
}

/**
 * Whether a connector tool reads, sends, or changes something without sending (trash a file).
 * The first verb in the name decides. A tool not held read-only with no verb in its name
 * (`navigate`, `computer_batch`) still hands content back, so it reads.
 */
export function connectorDirection(tool: string, isReadOnly: boolean | undefined, rules: Rules = RULES): 'read' | 'send' | 'write' {
  if (isReadOnly === true) return 'read'
  for (const t of tokens(tool)) {
    if (rules.sendVerbs.includes(t)) return 'send'
    if (rules.readVerbs.includes(t)) return 'read'
    if (isReadOnly === false && rules.writeVerbs.includes(t)) return 'write'
  }
  return 'read'
}

function isInternalServer(server: string, rules: Rules): boolean {
  const s = server.toLowerCase()
  return rules.internalServers.some(p => s.startsWith(p.toLowerCase()))
}

/** A browser tool aimed at this machine: a `url` (or `ws.url`) on a local host, or a dev-server preview without one. */
function isLocalBrowse(tool: string, input: Record<string, unknown>, rules: Rules): boolean {
  const raw = str(input.url)
  if (raw) return parseUrl(raw.replace(/^ws/, 'http'), rules)?.local === true
  return rules.localPreviewTools.includes(tool)
}

function judgeConnector(server: string, tool: string, isReadOnly: boolean | undefined, rules: Rules, target: string, input: Record<string, unknown> = {}): Decision {
  if (isInternalServer(server, rules)) return decision(hit('agent', 'agent', 'green', 'connector.internal', target))
  // Granting or releasing access, arranging tabs: no content comes back.
  if (rules.connectorControlTools.includes(tool)) return decision(hit('agent', 'agent', 'green', 'connector.control', target))
  const { kind, cls } = connectorOf(server, tool, rules)
  const dir = connectorDirection(tool, isReadOnly, rules)
  if (dir === 'send') return decision(hit('send', 'outbound', 'green', 'outbound.connector', target), true)
  const category: Category = cls === 'private' ? 'connector_private' : 'connector_other'
  if (dir === 'write') return decision(hit('write', category, 'green', 'connector.write', target))
  if (kind === 'web' && isLocalBrowse(tool, input, rules)) return decision(hit('web', 'command_output', 'green', 'web.local', target))
  if (kind === 'web') return decision(hit('web', 'web', 'yellow', 'connector.web', target, false, true))
  if (kind === 'code') {
    const toks = tokens(tool)
    if (toks.some(t => rules.externalTextWords.includes(t))) {
      return decision(hit('connector', 'external_text', 'yellow', 'external.connector', target, false, true))
    }
    return decision(hit('connector', 'connector_other', 'yellow', 'connector.other', target))
  }
  if (cls === 'private') {
    const external = rules.alsoExternalKinds.includes(kind)
    return decision(hit('connector', 'connector_private', 'yellow', `connector.private.${kind}`, target, true, external))
  }
  // A screenshot or the clipboard: shown as a connector read, private only when the person opted in.
  if (kind === 'screen') return decision(hit('connector', 'connector_other', 'yellow', 'connector.screen', target))
  return decision(hit('connector', 'connector_other', 'yellow', 'connector.other', target))
}

// ---------------------------------------------------------------------------
// Tools

function inputOf(call: Call): Record<string, unknown> {
  const i = call.input
  return typeof i === 'object' && i !== null && !Array.isArray(i) ? (i as Record<string, unknown>) : {}
}

function shorten(s: string, n = 80): string {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > n ? one.slice(0, n - 1) + '…' : one
}

/** A name (an agent type, a skill id): letters, digits and `_.:/-`, else nothing. */
function plainName(v: string | undefined): string | undefined {
  return v !== undefined && /^[A-Za-z0-9][A-Za-z0-9_.:\/-]{0,63}$/.test(v) ? v : undefined
}

/** A resource URI for display: its scheme, and its path with id-like segments replaced (maskPath). */
function resourceText(uri: string): string {
  const cut = uri.replace(/[?#].*$/, '')
  const m = /^([A-Za-z][A-Za-z0-9+.-]{0,31}):\/\/(.*)$/.exec(cut)
  const text = m ? `${m[1]}://${maskPath(m[2] as string)}` : maskPath(cut)
  return text.length > 60 ? text.slice(0, 59) + '…' : text
}

function judgeBash(command: string, ctx: Ctx, rules: Rules): Decision {
  const p = parseCommand(command, ctx.cwd, ctx.home, rules)
  const hits: Hit[] = []
  for (const r of p.reads) hits.push(classifyPath(r, ctx, p.searches.includes(r) ? 'search' : 'read', rules))
  for (const l of p.lists) hits.push(classifyPath(l, ctx, 'list', rules))
  for (const u of p.uploads) {
    const h = classifyPath(u, ctx, 'read', rules)
    if (h.category === 'secret') hits.push(hit('send', 'secret', 'red', 'secret.upload', h.target, true, false))
    else if (h.category === 'personal') hits.push({ ...h, action: 'send', ruleId: 'outbound.upload.personal' })
  }
  if (p.secretCommand !== undefined) {
    hits.push(hit('command', 'secret', 'red', p.secretRuleId ?? 'secret.command', p.secretCommand, true, false))
  }
  if (p.external !== undefined) {
    const kind = p.externalKind ?? 'web'
    hits.push(hit('web', kind, 'yellow', p.externalRuleId ?? 'web.curl', p.external, false, true))
  }
  const isOutbound = p.outbound !== undefined
  const best = pick(hits)
  const isPrivate = hits.some(h => h.isPrivate)
  const isExternal = hits.some(h => h.isExternal)
  // Never the command's own text: a head is built from an allow-list (bash.ts), else nothing is shown.
  const headText = p.heads[0] ?? 'command'
  if (!best || (best.color === 'green' && isOutbound)) {
    if (isOutbound) {
      return decision(hit('send', 'outbound', 'green', p.outboundRuleId ?? 'outbound', p.outbound ?? headText, isPrivate, isExternal), isOutbound)
    }
    return decision(hit('command', 'command_output', 'green', p.unknown ? 'bash.unnamed' : 'bash.no_reads', headText))
  }
  let action: Action = best.action
  if (best.category !== 'secret' && best.action === 'read' && p.searches.length > 0 && p.searches.every(s => p.reads.includes(s)) && p.reads.length === p.searches.length) action = 'search'
  if (isOutbound) action = 'send'
  return { ...best, action, isPrivate, isExternal, isOutbound }
}

function judgeWebFetch(url: string, rules: Rules): Decision {
  const u = parseUrl(url, rules)
  if (!u) return decision(hit('web', 'web', 'yellow', 'web.fetch', 'web', false, true))
  if (u.local) return decision(hit('web', 'command_output', 'green', 'web.local', urlText(u)))
  return decision(hit('web', 'web', 'yellow', u.hasQuery ? 'web.fetch.query' : 'web.fetch', urlText(u), false, true))
}

function grepDecision(input: Record<string, unknown>, ctx: Ctx, rules: Rules): Decision {
  const path = resolvePath(str(input.path) ?? ctx.cwd, ctx.cwd, ctx.home)
  const content = input.output_mode === 'content'
  const h = classifyPath(path, ctx, content ? 'search' : 'list', rules)
  // A content search limited by a glob to key files reads them (glob: "**/.env*").
  const glob = str(input.glob)
  if (content && glob && h.category !== 'secret') {
    const name = glob.split('/').pop() ?? glob
    const rule = secretFileRule(path + '/' + name, ctx.home, rules)
    if (rule) return decision(hit('search', 'secret', 'red', rule.id, displayPath(path, ctx.home) + ' ' + shorten(glob, 40), true))
  }
  return decision({ ...h, action: 'search' })
}

function globDecision(input: Record<string, unknown>, ctx: Ctx, rules: Rules): Decision {
  const pattern = str(input.pattern) ?? ''
  const base = str(input.path) ?? (pattern.startsWith('/') || pattern.startsWith('~') ? globBase(pattern) : ctx.cwd)
  const path = resolvePath(base, ctx.cwd, ctx.home)
  return decision({ ...classifyPath(path, ctx, 'list', rules), action: 'search' })
}

function fileTool(input: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) {
    const v = str(input[k])
    if (v) return v
  }
  return undefined
}

function decide(call: Call, ctx: Ctx, rules: Rules): Decision | undefined {
  const tool = String(call.tool)
  const input = inputOf(call)

  const mcp = splitMcp(tool)
  if (mcp) {
    const { server, name } = mcp
    const shared = sharedMemoryOp(tool)
    const target = `${server}/${name}`
    if (shared === 'read') return decision(hit('connector', 'connector_other', 'yellow', 'connector.other', target))
    if (shared) return decision(hit('write', 'connector_other', 'green', 'connector.write', target))
    return judgeConnector(server, name, call.isReadOnly, rules, target, input)
  }

  switch (tool) {
    case 'Read':
    case 'NotebookRead': {
      const p = fileTool(input, ['file_path', 'notebook_path', 'path'])
      if (!p) return undefined
      return decision(classifyPath(resolvePath(p, ctx.cwd, ctx.home), ctx, 'read', rules))
    }
    case 'LSP': {
      const p = fileTool(input, ['filePath', 'file_path'])
      if (!p) return undefined
      return decision(classifyPath(resolvePath(p, ctx.cwd, ctx.home), ctx, 'read', rules))
    }
    case 'Write': {
      const p = fileTool(input, ['file_path'])
      if (!p) return undefined
      return decision(classifyPath(resolvePath(p, ctx.cwd, ctx.home), ctx, 'write', rules))
    }
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit': {
      const p = fileTool(input, ['file_path', 'notebook_path'])
      if (!p) return undefined
      return decision(classifyPath(resolvePath(p, ctx.cwd, ctx.home), ctx, 'edit', rules))
    }
    case 'Grep':
      return grepDecision(input, ctx, rules)
    case 'Glob':
      return globDecision(input, ctx, rules)
    case 'LS': {
      const p = resolvePath(fileTool(input, ['path']) ?? ctx.cwd, ctx.cwd, ctx.home)
      return decision(classifyPath(p, ctx, 'list', rules))
    }
    case 'Bash':
    case 'PowerShell': {
      const command = str(input.command)
      if (!command) return undefined
      return judgeBash(command, ctx, rules)
    }
    case 'Monitor': {
      const command = str(input.command)
      if (command) return judgeBash(command, ctx, rules)
      const ws = input.ws as { url?: unknown } | undefined
      const url = str(ws?.url)
      if (url) return judgeWebFetch(url.replace(/^ws/, 'http'), rules)
      return decision(hit('command', 'command_output', 'green', 'bash.unnamed', 'monitor'))
    }
    case 'WebFetch': {
      const url = str(input.url)
      if (!url) return undefined
      return judgeWebFetch(url, rules)
    }
    case 'WebSearch': {
      // The query is what the agent asked: its length is shown, never its words.
      const q = str(input.query) ?? ''
      return decision(hit('web', 'web', 'yellow', 'web.search', `search (${q.length} chars)`, false, true))
    }
    case 'ReadMcpResourceTool':
    case 'ReadMcpResourceDirTool': {
      const server = str(input.server) ?? 'mcp'
      return judgeConnector(server, 'read_resource', true, rules, `${server}/${resourceText(str(input.uri) ?? '')}`)
    }
    case 'AskUserQuestion':
      return decision(hit('other', 'user', 'green', 'user.answer', 'question'))
    case 'memory_read':
    case 'memory_list':
      return decision(hit('read', 'instructions', 'green', 'agent.memory', shorten(str(input.path) ?? str(input.store) ?? 'memory', 80)))
    case 'memory_write':
      return decision(hit('write', 'instructions', 'green', 'agent.memory', shorten(str(input.path) ?? 'memory', 80)))
  }

  if (rules.agentTools.includes(tool)) {
    // Names only: a task's description, a workflow's title and a message are text the agent wrote.
    let target = tool
    if (tool === 'Task' || tool === 'Agent') target = plainName(str(input.subagent_type)) ?? 'agent'
    else if (tool === 'Skill') target = plainName(str(input.skill)) ?? 'skill'
    else if (tool === 'Workflow') target = 'workflow'
    else if (tool === 'SendMessage' || tool === 'SendFile') {
      const to = plainName(typeof input.to === 'string' ? input.to : undefined)
      target = to ? `to ${to}` : 'message'
    }
    const ruleId = tool === 'Skill' ? 'agent.skill' : tool === 'SendMessage' || tool === 'SendFile' ? 'agent.message' : 'agent.task'
    return decision(hit('agent', 'agent', 'green', ruleId, target))
  }
  if (rules.bookkeepingTools.includes(tool)) {
    const ruleId = tool === 'TodoWrite' ? 'agent.todo' : 'agent.bookkeeping'
    return decision(hit('agent', 'agent', 'green', ruleId, tool))
  }
  return decision(hit('other', 'command_output', 'green', 'tool.unknown', shorten(tool, 60)))
}

// ---------------------------------------------------------------------------
// Secrets in what went in and what came back

const MAX_SCAN = 4 * 1024 * 1024

function inputStrings(v: unknown, out: string[] = [], budget = { left: MAX_SCAN }): string[] {
  if (budget.left <= 0) return out
  if (typeof v === 'string') {
    const s = v.length > budget.left ? v.slice(0, budget.left) : v
    budget.left -= s.length
    out.push(s)
  } else if (Array.isArray(v)) {
    for (const x of v) inputStrings(x, out, budget)
  } else if (typeof v === 'object' && v !== null) {
    for (const x of Object.values(v as Record<string, unknown>)) inputStrings(x, out, budget)
  }
  return out
}

function utf8Bytes(s: string): number {
  let n = 0
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 0x80) n += 1
    else if (c < 0x800) n += 2
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      n += 4
      i++
    } else n += 3
  }
  return n
}

function wasDenied(call: Call, rules: Rules): boolean {
  if (!call.isError) return false
  const text = call.resultText ?? ''
  return rules.deniedMarkers.some(m => text.includes(m))
}

function safeTarget(t: string): string {
  const clean = t.replace(/\u0000/g, '…').replace(/[\r\n\t]+/g, ' ')
  const masked = maskSecrets(clean)
  return masked.length > 200 ? masked.slice(0, 199) + '…' : masked
}

function fallback(call: Call): Judgement {
  let target = 'call'
  try {
    target = safeTarget(shorten(String(call?.tool ?? 'call'), 60))
  } catch {
    target = 'call'
  }
  return {
    action: 'other',
    target,
    category: 'command_output',
    color: 'green',
    ruleId: 'fallback',
    secretFingerprints: [],
    flags: { isPrivate: false, isExternal: false, isOutbound: false },
  }
}

// ---------------------------------------------------------------------------
// Public

/**
 * Absolute paths whose git roots the capture layer must resolve (into `ctx.repoOf`)
 * before judging this call. A path with glob characters is cut back to its literal folder.
 */
export function targetsOf(call: Call, ctx: Pick<Ctx, 'cwd' | 'home'>, rules: Rules = RULES): string[] {
  try {
    const out: string[] = []
    const add = (p: string | undefined) => {
      if (!p) return
      const abs = globBase(resolvePath(p, ctx.cwd, ctx.home))
      if (!out.includes(abs)) out.push(abs)
    }
    const tool = String(call.tool)
    const input = inputOf(call)
    switch (tool) {
      case 'Read':
      case 'NotebookRead':
      case 'Write':
      case 'Edit':
      case 'MultiEdit':
      case 'NotebookEdit':
        add(fileTool(input, ['file_path', 'notebook_path', 'path']))
        break
      case 'LSP':
        add(fileTool(input, ['filePath', 'file_path']))
        break
      case 'Grep':
      case 'LS':
        add(str(input.path) ?? ctx.cwd)
        break
      case 'Glob': {
        const pattern = str(input.pattern) ?? ''
        add(str(input.path) ?? (pattern.startsWith('/') || pattern.startsWith('~') ? globBase(pattern) : ctx.cwd))
        break
      }
      case 'Bash':
      case 'PowerShell':
      case 'Monitor': {
        const command = str(input.command)
        if (command) {
          const p = parseCommand(command, ctx.cwd, ctx.home, rules)
          for (const x of [...p.reads, ...p.lists, ...p.uploads]) add(x)
        }
        break
      }
    }
    return out
  } catch {
    return []
  }
}

/**
 * Judges one tool call: what it did, the category and base color of what came back,
 * the rule that decided, and the flags the session tracker needs. A key in what came
 * back makes it red; a key only in the input is fingerprinted apart
 * (`inputSecretFingerprints`) and changes nothing else. Never throws.
 */
export async function judge(call: Call, ctx: Ctx, rules: Rules = RULES): Promise<Judgement> {
  let base: Judgement
  let secrets: string[] = []
  let inputs: string[] = []
  let inputTexts: string[] = []
  let bindings: ReturnType<typeof keyBindings> = []
  // Keys found by format print fast (a guess cannot find them); any other value slowly.
  let formatKeys = new Set<string>()
  try {
    const d = decide(call, ctx, rules)
    if (!d) return fallback(call)
    const denied = wasDenied(call, rules)
    const failed = denied || (call.isError === true && call.tool !== 'Bash' && call.tool !== 'PowerShell' && call.tool !== 'Monitor')

    const result = typeof call.resultText === 'string' ? call.resultText : undefined
    const resultText = result !== undefined && result.length > MAX_SCAN ? result.slice(0, MAX_SCAN) : result
    const outSecrets = resultText ? findSecrets(resultText) : []
    inputTexts = inputStrings(call.input)
    const inSecrets = inputTexts.flatMap(s => findSecrets(s))

    let h: Decision = d
    if (failed) {
      // Nothing came back and nothing went out: the call shows as tried, not as read.
      h = { ...d, color: 'green', ruleId: denied ? 'call.denied' : 'call.error', isPrivate: false, isExternal: false, isOutbound: false, noResult: true }
    }
    // Only a key that came back is a key read. One that was only in the input
    // (a key the agent already held, put in a file or a header) leaves the
    // call's own judgement alone and is fingerprinted apart.
    if (outSecrets.length > 0) {
      const ruleId = d.category === 'secret' && !failed ? d.ruleId : 'secret.material.result'
      h = { ...h, category: 'secret', color: 'red', ruleId, isPrivate: true }
    }

    secrets = [...outSecrets]
    formatKeys = new Set([...outSecrets, ...inSecrets])
    if (h.category === 'secret' && !failed && resultText && d.category === 'secret') {
      secrets.push(...assignedSecrets(resultText, rules))
      // printenv NAME returns just the value without its assignment label.
      if (d.ruleId.startsWith('secret.command.') && typeof call.input.command === 'string') {
        const name = /^\s*printenv\s+([A-Za-z_]\w*)\s*$/.exec(call.input.command)?.[1]
        if (name && !resultText.trim().includes('\n')) secrets.push(...assignedSecrets(`${name}=${resultText.trim()}`, rules))
      }
    }
    if (secrets.length && resultText) bindings = keyBindings(resultText, rules, d.category === 'secret')
    inputs = [...new Set([...inSecrets, ...inputTexts.flatMap(s => assignedSecrets(s, rules))])]

    base = {
      action: h.action,
      target: safeTarget(h.target),
      category: h.category,
      color: h.color,
      ruleId: h.ruleId,
      secretFingerprints: [],
      flags: { isPrivate: h.isPrivate, isExternal: h.isExternal, isOutbound: h.isOutbound },
    }
    if (result !== undefined) base.bytes = utf8Bytes(result)
  } catch {
    return fallback(call)
  }
  try {
    const salt = typeof ctx.salt === 'string' ? ctx.salt : ''
    const prints = new Set<string>()
    const printOf = (s: string): Promise<string> => (formatKeys.has(s) ? fingerprint(s, salt) : slowFingerprint(s, salt))
    const byValue = new Map<string, string>()
    for (const s of new Set(secrets)) {
      const print = await printOf(s)
      prints.add(print)
      byValue.set(s, print)
    }
    for (const { value, label } of bindings) {
      const print = byValue.get(value)
      if (print === undefined) continue
      const byLabel = base.outputKeyFingerprints ??= new Map()
      const list = byLabel.get(label) ?? []
      if (!list.includes(print)) list.push(print)
      byLabel.set(label, list)
    }
    base.secretFingerprints = [...prints]
    const inputPrints = new Set<string>()
    for (const s of inputs) {
      const print = formatKeys.has(s) ? await fingerprint(s, salt) : await knownSlowFingerprint(s, salt)
      if (print !== undefined) inputPrints.add(print)
    }
    if (base.flags.isOutbound || /^(?:Bash|WebFetch|WebSearch|mcp__)/.test(call.tool)) {
      for (const text of inputTexts) for (const print of await knownInputFingerprints(text, salt)) inputPrints.add(print)
    }
    if (inputPrints.size > 0) base.inputSecretFingerprints = [...inputPrints]
  } catch {
    base.secretFingerprints = []
    delete base.inputSecretFingerprints
  }
  return base
}

