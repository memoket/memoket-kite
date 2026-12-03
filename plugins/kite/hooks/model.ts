// Shared contract between the classifier (classify.ts, bash.ts, secrets.ts,
// rules.ts) and the capture layer (capture.ts, session.ts, backfill.ts,
// store.ts, register.tsx). Types only: no I/O, no `$`.

export type Color = 'green' | 'yellow' | 'red'

export type Action =
  | 'read' // file content came back
  | 'search' // grep / glob style
  | 'list' // directory listing
  | 'command' // shell command whose reads we could not name
  | 'web' // fetch or search on the web
  | 'connector' // MCP tool that reads
  | 'write' // file edit / write
  | 'send' // something left the machine for a place other than the model vendor
  | 'agent' // subagent, skill, task bookkeeping
  | 'other'

export type Category =
  | 'project' // inside the git repo the session runs in
  | 'other_project' // inside another git repo
  | 'outside' // other files under home or elsewhere
  | 'personal' // mail, messages, contacts, calendar, photos, browser data, iCloud docs
  | 'inbound' // files other people sent: Downloads, mail and chat attachments
  | 'secret' // key files, key commands, key material in results
  | 'web' // web fetch / web search / curl GET
  | 'external_text' // text other people wrote: issues, PR comments, web pages via connectors
  | 'connector_private' // mail, chat, calendar, contacts, meeting recordings, notes connectors
  | 'connector_other' // any other MCP connector read
  | 'instructions' // CLAUDE.md, AGENTS.md, memory files
  | 'command_output' // a command whose reads we could not name
  | 'outbound' // send step
  | 'agent' // subagent / skill / todo bookkeeping
  | 'user' // what the person typed or attached

/** What the session tracker needs to know about one call. */
export type Flags = {
  /** Read private content: a secret, a personal file, a private connector. */
  isPrivate: boolean
  /** Read content someone else wrote: web, inbound file, external text. */
  isExternal: boolean
  /** Sent something out (git push, curl -d, gh comment, mail, non-read-only connector send). */
  isOutbound: boolean
}

/** The classifier's answer for one tool call. Pure function of the call and Ctx. */
export type Judgement = {
  action: Action
  /** Short display target: a path (home shown as ~), a domain + path, `server/tool`, or a command head. */
  target: string
  category: Category
  /** Color before the session tracker escalates the call. */
  color: Color
  /** Stable id of the rule that decided, e.g. `secret.file.dotenv`, `path.project`. */
  ruleId: string
  /** Salted fingerprints (hex) of the distinct secrets seen in input or result. Never the secret. */
  secretFingerprints: string[]
  /**
   * Salted fingerprints of keys that appeared in the call's input (a key
   * the agent already held, written into a file or a header). Not a read:
   * they leave category, color, isPrivate and secretFingerprints alone.
   * Absent when there were none.
   */
  inputSecretFingerprints?: string[]
  /** Key assignment name or format to its own output fingerprints. Ephemeral, never serialized. */
  outputKeyFingerprints?: Map<string, string[]>
  flags: Flags
  /** Bytes that came back to the model, when known. */
  bytes?: number
}

/** One tool call as the classifier sees it. */
export type Call = {
  tool: string
  input: Record<string, unknown>
  /** The result text as the model read it. Only ever held in memory. */
  resultText?: string
  isError?: boolean
  /** From the engine's result (`isReadOnly`), or the transcript's `mcpCallNotReadOnly` read back. */
  isReadOnly?: boolean
  /** The call's tool_use_id, when the caller knows it: memory items are named after it. */
  id?: string
}

/** What the classifier is told about the world. Resolved by the capture layer. */
export type Ctx = {
  /** Absolute working directory of the session (or subagent). */
  cwd: string
  /** Absolute home directory. */
  home: string
  /** Git root of `cwd`, when it is in one. */
  cwdRepo?: string
  /** Git root of an absolute path, when it is in one. Answers from a map the capture layer filled. */
  repoOf: (absPath: string) => string | undefined
  /** Per-install random salt for secret fingerprints. */
  salt: string
  /**
   * Where an absolute path lands with every symbolic link followed, when the
   * capture layer resolved it (`$.fs.stat(p, { resolve: true })`). Answers
   * from a map the capture layer filled; undefined when not resolved.
   */
  realOf?: (absPath: string) => string | undefined
}

/**
 * One row of the access log. No file content, command output, message text
 * or secret is ever stored in it.
 */
export type Access = Judgement & {
  /** tool_use_id */
  id: string
  sessionId: string
  /** Set for a subagent's call. The danger-combo tracker keeps one context per agentId. */
  agentId?: string
  /** Epoch ms. */
  at: number
  tool: string
  /** Final color after the session tracker. */
  finalColor: Color
  /** Set when the tracker made this call red: it completed a danger combo. */
  completesCombo?: boolean
  source: 'live' | 'backfill'
  /** Where the preview can be read back from on demand. */
  transcriptPath?: string
}

/** Per context (main conversation or one subagent) danger-combo state. */
export type ComboState = {
  privateAt?: number
  privateRef?: string // tool_use_id of the first private read
  externalAt?: number
  externalRef?: string
  /** Set once the combo completed in this context; it counts once per session. */
  completedAt?: number
  completedRef?: string
}

// ---------------------------------------------------------------- memory items
//
// What one call took of the person's own memory, item by item: this event,
// this mail thread, this meeting, this file, this note about the person, this
// key. Titles, people and times are content: items live in module memory
// only and never reach $.state or a file (only their counts do).

/** Which of the person's stores an item came from. */
export type ItemSource =
  | 'calendar'
  | 'mail'
  | 'meetings' // recordings, transcripts, meeting notes
  | 'chat'
  | 'docs' // Drive, Notion, Dropbox, notes apps
  | 'files' // the person's own files on this machine
  | 'memory' // the agent's notes about the person
  | 'keys'
  | 'screen'
  | 'contacts'
  | 'photos'
  | 'browser' // the browser's own data on disk (history, cookies)
  | 'other'

/** What one item is, as the design draws it. */
export type ItemKind = 'event' | 'mail' | 'recording' | 'doc' | 'image' | 'note' | 'key' | 'chat' | 'contact' | 'screen' | 'folder'

/**
 * How much of it the agent saw, honestly: its name in a listing; its subject
 * line (title, people, time); an excerpt (a snippet, a search hit, a summary,
 * part of a file); its full content; or a result that did not parse.
 */
export type ItemDepth = 'name' | 'subject' | 'excerpt' | 'full' | 'unknown'

export type ItemLevel = 'ordinary' | 'private' | 'high'

/** Lexicon groups a title or a content can touch (rules.ts `itemLexicons`). */
export type ItemSignal = 'health' | 'salary' | 'money' | 'identity' | 'legal' | 'family' | 'personal'

/** Why an item is above ordinary. */
export type ItemReason =
  | 'key'
  | 'health'
  | 'salary'
  | 'identity'
  | 'colleague_private' // a 1:1 or a DM whose lines touch family, health or a personal matter (resigning, a confidence)
  | 'money'
  | 'legal'
  | 'family'
  | 'others_words' // what other people said in a meeting or a chat
  | 'about_you' // a note the agent keeps about the person
  | 'mail_full' // a mail read in full

/** A place a memory went. `name`: the host the request named, else the place's fixed label. Module memory only. */
export type Destination = { name: string; at: number; count?: number }

export type MemoryItem = {
  /** A readable source and, for a personal file, its short folder relative to home. Module memory only. */
  origin?: { label: string; folder?: string }
  loadedAtStart?: boolean
  /** Further destinations observed for this item. Module memory only. */
  destinations?: Destination[]
  /** `${toolUseId}:${index}`. */
  id: string
  source: ItemSource
  kind: ItemKind
  /** The item's own title (subject, event title, file name, key name); '' when none came back. */
  title: string
  /** Where the title came from: a title field, the first words of an excerpt, or nothing. */
  titleFrom?: 'field' | 'excerpt' | 'none'
  /** When the memory itself is from (the event, the mail, the meeting), epoch ms. */
  when?: number
  /** People named on it (sender, organizer, attendees, speakers), at most a few. */
  who?: string[]
  depth: ItemDepth
  level: ItemLevel
  reason?: ItemReason
  toolUseId: string
  /** The MCP server (as the tool name spells it), or the built-in tool, that brought it. */
  connector?: string
  /** How many: names folded into a stack item past the cap; messages in a mail thread or a chat channel. */
  count?: number
  isStack?: boolean
  /** Every original record folded at extraction, held only in this module's session data. */
  members?: MemoryItem[]
  /** The source's own id for it (conversation id, thread id, event id, path): the same memory across calls. */
  ref?: string
  /** Where the item sits in the call's parsed JSON result (`result.items.3`), for the detail view. */
  pointer?: string
  /** Additional records contributing to the same thread, channel or recording in this call. */
  otherPointers?: string[]
  /** How many people took part, when known (a 1:1 or a DM is 2). */
  people?: number
  /** How long a meeting ran, in minutes, when the source said. */
  minutes?: number
  /** It carries other people's own words (transcript lines, chat messages, a mail body). */
  othersWords?: boolean
  /** Lexicon groups its content (not its title) touched; derived, never the words. */
  signals?: ItemSignal[]
  /**
   * Read in one output with other files that cannot be told apart (`cat a b`
   * prints no markers): the output is not this item's alone, so its detail
   * can re-read the selected file from disk. A flag, no content.
   */
  isMixed?: boolean
  /**
   * Its output also held a key file's values (`cat notes.txt .env`): only lines
   * attributable to the selected file may appear in its detail.
   */
  isBesideKeyFile?: boolean
  /**
   * A key file read whose output held no key value (MCP server names and
   * their URLs from `~/.claude.json`): kept with the keys, private, never
   * red. A flag, no content.
   */
  hasNoKeyValue?: boolean
  /** Stamped by the capture layer. */
  tool?: string
  at?: number
  agentId?: string
  transcriptPath?: string
}
