// The $.state contract of the KITE mod: every value the capture layer, the
// backfill and the pane keep for the session. Metadata only: no file
// content, command output, message text, paths, hosts, connector names or
// secrets.
//
// Each key is Shaped<T>: its atom names a shape tag, so a reload whose code
// changed a value's idea declines what an older version stored.

// The contract must be self-contained (validate refuses an import), so the
// row types below are compatible with hooks/model.ts. Only the transient
// capture rows may also carry a transcript path.

export type Color = 'green' | 'yellow' | 'red'

export type Action = 'read' | 'search' | 'list' | 'command' | 'web' | 'connector' | 'write' | 'send' | 'agent' | 'other'

export type Category =
  | 'project'
  | 'other_project'
  | 'outside'
  | 'personal'
  | 'inbound'
  | 'secret'
  | 'web'
  | 'external_text'
  | 'connector_private'
  | 'connector_other'
  | 'instructions'
  | 'command_output'
  | 'outbound'
  | 'agent'
  | 'user'

export type Flags = { isPrivate: boolean; isExternal: boolean; isOutbound: boolean }

/** A stored access row uses fixed tool and rule names and opaque target IDs. */
export type Access = {
  action: Action
  target: string
  category: Category
  color: Color
  ruleId: string
  secretFingerprints: string[]
  inputSecretFingerprints?: string[]
  flags: Flags
  bytes?: number
  id: string
  sessionId: string
  agentId?: string
  at: number
  tool: string
  finalColor: Color
  completesCombo?: boolean
  source: 'live' | 'backfill'
}

/** Calls and bytes for one bucket. */
export type Tally = { calls: number; bytes: number }

/** Live counts for the current session. `user` rows are counted apart. */
export type Counts = {
  sessionId: string
  /** Tool calls seen (not the person's own messages). */
  calls: number
  /** The person's own messages seen. */
  messages: number
  /** Tool calls per final color. */
  byColor: Record<Color, number>
  /** Calls and bytes per category, messages included under `user`. */
  byCategory: Partial<Record<Category, Tally>>
  /** 0 or 1: the danger combo counts once per session. */
  combos: number
}

/** A pointer to one call of the session: its tool_use_id and when it ran. */
export type TrackRef = { id: string; at: number }

/**
 * One context's danger-combo state: the main conversation (`main`) or one
 * subagent (its agentId). A call that is both private and external fills
 * one step only, so `both` keeps up to two such calls.
 */
export type ContextTrack = {
  privateOnly?: TrackRef
  externalOnly?: TrackRef
  both?: TrackRef[]
  /** The outbound call that completed the combo in this context. */
  completed?: TrackRef
  /** Outbound calls seen in this context. */
  outbound: number
}

/** The session's danger-combo tracker, one ContextTrack per context. */
export type Tracker = {
  sessionId: string
  contexts: Record<string, ContextTrack>
  /** Where and when the combo first completed: it counts once per session. */
  completed?: { context: string; id: string; at: number }
}

/** Backfill progress. */
export type ScanState = {
  status: 'idle' | 'running' | 'done' | 'failed' | 'interrupted'
  startedAt?: number
  finishedAt?: number
  /** Transcript files in the window, and how many are done. */
  filesTotal: number
  filesDone: number
  /** Files answered from the index cache (unchanged since the last scan). */
  filesCached: number
  bytesTotal: number
  bytesDone: number
  /** Rows produced so far (cached ones included). */
  rows: number
  /** Rows per second over the files actually parsed. */
  rowsPerSec: number
}

/** A folder and how much was read from it. */
export type FolderTally = { folder: string; calls: number; bytes: number }

/** The 30-day aggregates the backfill builds. Metadata only. */
export type HistoryAgg = {
  since: number
  until: number
  sessions: number
  files: number
  /** Distinct Claude Code project folders with at least one call. */
  projects: number
  calls: number
  messages: number
  byColor: Record<Color, number>
  byCategory: Partial<Record<Category, Tally>>
  /** Calls outside the session's project: other_project, outside, personal, inbound. */
  outside: Tally & { byCategory: Partial<Record<Category, Tally>> }
  /** Distinct file paths read. */
  distinctFiles: number
  /** Folders read the most, by calls. */
  topFolders: FolderTally[]
  /** Calls that read a secret (category `secret`, red: a denied or failed try is not counted). */
  secretCalls: number
  /** Web requests whose URL carried a query string (`web.fetch.query`, `web.curl.query`): listed apart, not a send. */
  webQueries: number
  /** Distinct secret fingerprints seen. */
  distinctSecrets: number
  /** Calls whose input alone carried a key (written into a file, a header): listed apart, not a secret read. */
  inputSecretCalls?: number
  /** Rows with no timestamp in the transcript: counted apart, kept out of every other number. */
  undated?: number
  /** Sessions in which the danger combo completed. */
  comboSessions: number
  /** Red rows, newest first, capped: the ones worth opening. */
  notable: Access[]
}

/** Failures the mod caught, by stage; none ever reaches a tool call. */
export type Health = {
  errors: number
  byStage: Record<string, number>
}

/** An item's kind, as hooks/model.ts declares `ItemKind`. */
export type ItemKindName = 'event' | 'mail' | 'recording' | 'doc' | 'image' | 'note' | 'key' | 'chat' | 'contact' | 'screen' | 'folder'

/** An item's depth, as hooks/model.ts declares `ItemDepth`. */
export type ItemDepthName = 'name' | 'subject' | 'excerpt' | 'full' | 'unknown'

/** One memory a call took, as the chip under its row draws it: no title, person, time or path. */
export type ChipMark = {
  kind: ItemKindName
  level: ItemLevelName
  depth: ItemDepthName
  /** A stack item: how many names it folds. */
  count?: number
}

/** What a tool row's quiet line shows. */
export type Chip = {
  color: Color
  category: Category
  action: Action
  completesCombo?: boolean
  /** A send in a context whose combo already completed (yellow, `combo.after`). */
  isAfterCombo?: boolean
  /** The memories the call took, high first, at most 24. Absent on a chip an older version stored. */
  marks?: ChipMark[]
  /** How many items the call took (marks may hold fewer). */
  items?: number
  /** The red word of its first high item (`Health`, `Key`): a fixed word, never a matched one. */
  reason?: string
  /** Call-level outbound arrow for ToolUse. */
  isSent?: boolean
}

/** The row whose preview the pane shows. */
export type Selection = { id: string } | null

/** An item's level, as hooks/model.ts declares `ItemLevel`. */
export type ItemLevelName = 'ordinary' | 'private' | 'high'

/**
 * The current task's memory items, counted. Counts only: the items, their
 * titles, people, times and paths stay in the capture layer's module memory,
 * rebuilt from the session's transcript on load.
 */
export type TaskMeta = {
  sessionId: string
  /** Bumped whenever the held items change: a pane that read this draws again. */
  rev: number
  items: number
  byLevel: Record<ItemLevelName, number>
  /** Items per source and level. */
  bySource: Record<string, Record<ItemLevelName, number>>
  /** The session's own transcript was read back, so the whole task is held. */
  isLoaded: boolean
  hasTitle: boolean
}

/**
 * How full the session's context window is, as the last API response
 * reported it: three numbers, nothing else. Null until the first response.
 */
export type ContextFill = {
  /** Input tokens the last response was answered over. */
  tokens: number
  /** The model's context window, in tokens. */
  window: number
  /** `tokens` over `window`, a whole percentage. */
  percent: number
}

declare module 'claude-code' {
  interface PluginState {
    kite: {
      /** The current session's last 1000 rows, oldest first. */
      rows: Shaped<Access[]>
      counts: Shaped<Counts>
      tracker: Shaped<Tracker>
      scan: Shaped<ScanState>
      history: Shaped<HistoryAgg | null>
      health: Shaped<Health>
      /** One chip per tool_use_id. */
      chip: StateFamily<Shaped<Chip | null>>
      selected: Shaped<Selection>
      /** The current task's memory items, counted. */
      task: Shaped<TaskMeta>
      /** How full the context window is: three numbers, for the pane's last line. */
      context: Shaped<ContextFill | null>
      /**
       * The session whose one unasked open of the pane is spent: it opened on
       * the session's first message, the person opened it with /kite, or they
       * closed it. A session id, nothing else.
       */
      autoOpenSpent: Shaped<string | null>
      /**
       * The session whose main turn started, so its live line is drawn again
       * after a reload. A session id, nothing else.
       */
      liveStarted: Shaped<string | null>
      /**
       * The session whose desktop list has `Show all` open, the whole list
       * drawn under the lines that matter. A session id, nothing else.
       */
      showAll: Shaped<string | null>
    }
  }
}
