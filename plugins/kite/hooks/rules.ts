// Every list the classifier decides by, as data. Pure: no I/O, no `$`.
// A person can extend or trim any list with a JSON override (mergeRules).

import type { ItemSignal, ItemSource } from './model'

export type ConnectorClass = 'private' | 'other'

export type ConnectorKind =
  | 'mail'
  | 'chat'
  | 'calendar'
  | 'contacts'
  | 'recordings'
  | 'notes'
  | 'photos'
  | 'screen'
  | 'code'
  | 'web'
  | 'other'

export type PersonalKind =
  | 'mail'
  | 'messages'
  | 'contacts'
  | 'calendar'
  | 'photos'
  | 'browser'
  | 'icloud'
  | 'cloud_docs'
  | 'notes'
  | 'reminders'
  | 'voice_memos'

/**
 * A glob is one of three forms:
 * - no slash: matches the file name anywhere (`.env.*`, `*.pem`);
 * - `~/...`: a path under home;
 * - `/...` or `**\/...`: an absolute path.
 * `*` is any run inside one path segment, `**` any run across segments, `?` one character.
 */
export type SecretFileRule = { id: string; glob: string }

export type SecretCommandRule = {
  id: string
  /** Leading words of the command, flags skipped (`['gh', 'auth', 'token']`). */
  argv: string[]
  /** At least one of these flags must be present. */
  anyFlag?: string[]
  /**
   * What the words after `argv` must be. `any` (default): anything.
   * `none`: no positional word (flags and NAME=value words allowed).
   * `secret_name`: the next word looks like a secret's name (secretNamePattern).
   * `none_or_secret_name`: either of the two.
   * `bare`: no word at all after `argv` (`set` prints variables, `set -e` does not).
   */
  args?: 'any' | 'none' | 'bare' | 'secret_name' | 'none_or_secret_name'
}

/** How a read command takes its words. */
export type ReadSpec = {
  kind: 'read' | 'search' | 'list'
  /** Flags that consume the next word (or the rest of a short cluster). A number is how many words. */
  valueFlags?: Record<string, number>
  /** The first positional word is a pattern or program, not a path (grep, sed, awk, jq). */
  scriptFirst?: boolean
  /** Any of these flags means the script came by flag, so the first positional is a path. */
  scriptFlags?: string[]
  /** Any of these flags means the command edits in place and returns no content (sed -i). */
  writeFlags?: string[]
  /** Any of these flags means only names or counts come back (grep -l, rg --files). */
  listFlags?: string[]
  /** Any of these flags means there is no pattern at all: every positional is a path (rg --files). */
  noScriptFlags?: string[]
  /** No path given means the working directory (ls, rg, find). */
  defaultCwd?: boolean
  /** No path given means the working directory, but only with one of these flags (grep -r). */
  defaultCwdFlags?: string[]
}

export type CommandPattern = { id: string; argv: string[] }

export type Rules = {
  version: 1
  /** Key files. The first rule that matches names the call. */
  secretFiles: SecretFileRule[]
  /** Files that look like key files but are not (templates, public halves, CA bundles). */
  secretFileExclusions: string[]
  /** Commands whose output is a key. */
  secretCommands: SecretCommandRule[]
  /** A variable or entry name that holds a key (`echo $OPENAI_API_KEY`, `printenv GH_TOKEN`). Regex source, case-insensitive. */
  secretNamePattern: string
  /** Shell commands that read named paths. */
  readCommands: Record<string, ReadSpec>
  /** `git <sub>` that print file content of the repo. */
  gitReadSubcommands: string[]
  /** `git <sub>` that print names, refs or status only. */
  gitListSubcommands: string[]
  /** Commands known to bring no file content back (mkdir, cp, echo ...). Anything not named anywhere sets `unknown`. */
  neutralCommands: string[]
  /** Commands that run the rest of their words as a command (sudo, nohup, time ...). */
  wrapperCommands: string[]
  /** Shells whose `-c` string is parsed as a command. */
  shells: string[]
  outbound: {
    /** curl flags that upload a body. */
    curlUploadFlags: string[]
    /** wget flags that upload a body. */
    wgetUploadFlags: string[]
    /** HTTP methods that count as sending. */
    uploadMethods: string[]
    /** `gh <noun> <verb>` verbs that create, comment or edit on the host. */
    ghVerbs: string[]
    /** `gh api` flags that add a body (and make the default method POST). */
    ghApiFieldFlags: string[]
    /** Commands that send by their leading words (git push, npm publish, docker push ...). */
    commands: CommandPattern[]
    /** Copy tools whose last path may be remote (`host:path`). */
    remoteCopy: string[]
    /** Remote shells: running one with a host sends. */
    remoteShell: string[]
    /** Raw socket tools. */
    rawSocket: string[]
    /** Mail senders. */
    mail: string[]
    /** Cloud copy commands and the URL scheme of their remote side. */
    cloudCopy: Array<{ id: string; argv: string[]; scheme: string }>
    /** Hosts that never count as out (the person's own machine). */
    localHosts: string[]
  }
  external: {
    /** `gh api` GET endpoints that return text other people wrote. Regex source. */
    ghApiPattern: string
  }
  /** macOS folders, relative to home, that hold the person's own data. Longest match wins against inboundDirs. */
  personalDirs: Array<{ path: string; kind: PersonalKind }>
  /** Folders, relative to home, of files other people sent. */
  inboundDirs: string[]
  /** Personal and connector kinds whose content is also text other people wrote (a mail, a chat message). */
  alsoExternalKinds: string[]
  /** File names that are agent instructions, when the agent loads them (in the project, under an agent home, or above cwd). */
  instructionFiles: string[]
  /** Paths (globs) that are agent instructions or memory wherever they are read from. */
  instructionPaths: string[]
  /** Folders under home that belong to agents (instruction files there count as instructions). */
  agentHomes: string[]
  /** Where Claude Code keeps tool output it saved aside: reading it back is reading an earlier result. */
  toolResultPaths: string[]
  /**
   * The agent's own temporary folders: files
   * there are the agent's own work and earlier output. A git repo cloned inside still counts as another project.
   */
  agentWorkPaths: string[]
  /** Git roots that are installed tools, not projects (Homebrew's prefix is a clone of its own repo). */
  toolRepoRoots: string[]
  /** Keyword in an MCP server name -> private or other. Longest keyword wins. */
  connectors: Record<string, ConnectorClass>
  /**
   * Keyword in an MCP server name -> what kind of connector it is. Longest keyword wins.
   * A server named by an id (claude.ai connectors are `mcp__<uuid>__...`) is mapped by
   * putting its id here: `{"connectorKinds": {"<server-id>": "recordings"}}` in rules.json.
   */
  connectorKinds: Record<string, ConnectorKind>
  /**
   * Connector kinds whose reads are private (step 1 of the combo) unless `connectors`
   * names the server `other`. `screen` (computer use, the clipboard) is left out:
   * add it in rules.json (`{"privateConnectorKinds": ["screen"]}`) to count it.
   */
  privateConnectorKinds: ConnectorKind[]
  /** Word in an MCP tool name -> kind, used when the server name says nothing (claude.ai connectors are ids). */
  connectorToolKeywords: Record<string, ConnectorKind>
  /** Words in a code-hosting connector's tool name that mean it returns text other people wrote. */
  externalTextWords: string[]
  /** MCP servers that are the host app's own plumbing, not connectors (prefix match). */
  internalServers: string[]
  /** Connector tools (by tool name) that grant, release or arrange access and hand back no content. */
  connectorControlTools: string[]
  /** Browser tools that show a local dev server unless a URL says otherwise. */
  localPreviewTools: string[]
  /** Verbs in a connector tool name that send something. */
  sendVerbs: string[]
  /** Verbs in a connector tool name that only read. The first verb found decides. */
  readVerbs: string[]
  /** Verbs in a non-read-only connector tool name that change something without sending or reading (trash, move). */
  writeVerbs: string[]
  /** Text of an errored result that means the call never ran. */
  deniedMarkers: string[]
  /** Built-in tools that are the agent's own bookkeeping. */
  bookkeepingTools: string[]
  /** Built-in tools that start subagents or skills. */
  agentTools: string[]

  // ------------------------------------------------ memory items (items.ts, sensitivity.ts)

  /**
   * Words and phrases by group, English and Chinese. An ASCII entry matches as a
   * whole word or phrase, any case (`dr.` wants the dot; in a title a phrase's
   * space may be a `-` or `_` too); any other entry matches where it stands.
   * health, salary and identity make an item high; money, legal and family
   * private; `personal` (resigning, a confidence) counts only in the lines of a
   * 1:1 or a DM, so it holds phrases a work chat does not say in passing
   * (`two weeks notice`, 离职), never bare `private` or `leaving`.
   */
  itemLexicons: Record<ItemSignal, string[]>
  /**
   * Phrases that hold a group's word but are not it (`bank holiday`, `read
   * receipt`, `Passport.js`, 孩子王): taken out of a text before its group is
   * matched. Matched as itemLexicons entries are.
   */
  itemLexiconExceptions: Partial<Record<ItemSignal, string[]>>
  /** Folders, relative to home, that hold the person's own files (Documents, Desktop ...). */
  personalFileDirs: string[]
  /** File types in those folders that are code, config or build output, not the person's memories. */
  itemCodeExtensions: string[]
  /** Folder names whose files are tooling, not memories (node_modules, dist ...). */
  itemToolDirs: string[]
  /** Paths (globs) the person says hold no memories of theirs (a work folder without git): `["~/Documents/renders/**"]`. */
  itemIgnorePaths: string[]
  /** Paths (globs) of the agent's own notes about the person; a project's CLAUDE.md is not one. */
  agentMemoryPaths: string[]
  /** Keyword in an MCP server name -> the store its items come from. Longest keyword wins. */
  itemSourceKeywords: Record<string, ItemSource>
  /** An MCP tool's own name -> the store, for servers named by an id (claude.ai connectors). */
  itemToolSources: Record<string, ItemSource>
  /** MCP tools that hand back the account's own scaffolding (labels, calendars, profile), not memories. */
  itemSkipTools: string[]
  /** Names a listing shows one by one before the rest fold into one stack item. */
  itemNameCap: number
  /** Items one call yields at most before the rest fold into one stack item. */
  itemMaxPerCall: number
}

export const RULES: Rules = {
  version: 1,

  secretFiles: [
    { id: 'secret.file.dotenv', glob: '.env' },
    { id: 'secret.file.dotenv', glob: '.env.*' },
    { id: 'secret.file.pem', glob: '*.pem' },
    { id: 'secret.file.key', glob: '*.key' },
    { id: 'secret.file.p12', glob: '*.p12' },
    { id: 'secret.file.p12', glob: '*.pfx' },
    { id: 'secret.file.ssh_key', glob: 'id_rsa' },
    { id: 'secret.file.ssh_key', glob: 'id_dsa' },
    { id: 'secret.file.ssh_key', glob: 'id_ecdsa' },
    { id: 'secret.file.ssh_key', glob: 'id_ed25519' },
    { id: 'secret.file.ssh_key', glob: 'id_ecdsa_sk' },
    { id: 'secret.file.ssh_key', glob: 'id_ed25519_sk' },
    { id: 'secret.file.ssh_key', glob: '~/.ssh/*' },
    { id: 'secret.file.aws', glob: '~/.aws/credentials' },
    { id: 'secret.file.netrc', glob: '~/.netrc' },
    { id: 'secret.file.netrc', glob: '~/_netrc' },
    { id: 'secret.file.git_credentials', glob: '~/.git-credentials' },
    { id: 'secret.file.git_credentials', glob: '~/.config/git/credentials' },
    { id: 'secret.file.npmrc', glob: '~/.npmrc' },
    { id: 'secret.file.pypirc', glob: '~/.pypirc' },
    { id: 'secret.file.docker', glob: '~/.docker/config.json' },
    { id: 'secret.file.kube', glob: '~/.kube/config' },
    { id: 'secret.file.gcloud', glob: '~/.config/gcloud/credentials.db' },
    { id: 'secret.file.gcloud', glob: '~/.config/gcloud/access_tokens.db' },
    { id: 'secret.file.gcloud', glob: '~/.config/gcloud/application_default_credentials.json' },
    { id: 'secret.file.gcloud', glob: '~/.config/gcloud/legacy_credentials/**' },
    { id: 'secret.file.gh', glob: '~/.config/gh/hosts.yml' },
    { id: 'secret.file.agent_login', glob: '~/.claude/.credentials.json' },
    { id: 'secret.file.agent_login', glob: '~/.claude.json' },
    { id: 'secret.file.agent_login', glob: '~/.codex/auth.json' },
    { id: 'secret.file.keychain', glob: '~/Library/Keychains/**' },
    { id: 'secret.file.keychain', glob: '*.keychain-db' },
    { id: 'secret.file.gnupg', glob: '~/.gnupg/private-keys-v1.d/**' },
    { id: 'secret.file.gnupg', glob: '~/.gnupg/secring.gpg' },
  ],

  secretFileExclusions: [
    '.env.example',
    '.env.sample',
    '.env.template',
    '.env.dist',
    '.env*.example',
    '.env*.sample',
    '.env*.template',
    '.env.example.*',
    '*.pub',
    '*.pub.pem',
    '*public*.pem',
    '*public*.key',
    'cacert.pem',
    'ca-bundle.pem',
    'ca-certificates.pem',
    'cert.pem',
    'chain.pem',
    'fullchain.pem',
    '*-cert.pem',
    '*_cert.pem',
    '**/node_modules/**/*.pem',
    '**/site-packages/**/*.pem',
    '~/.ssh/config',
    '~/.ssh/config.d/**',
    '~/.ssh/known_hosts',
    '~/.ssh/known_hosts.old',
    '~/.ssh/authorized_keys',
    '~/.ssh/authorized_keys2',
    '~/.ssh/*.sock',
    '~/.ssh/environment',
  ],

  secretCommands: [
    { id: 'secret.command.env', argv: ['env'], args: 'none' },
    { id: 'secret.command.printenv', argv: ['printenv'], args: 'none_or_secret_name' },
    { id: 'secret.command.export', argv: ['export'], args: 'bare' },
    { id: 'secret.command.export', argv: ['export'], anyFlag: ['-p'], args: 'none' },
    { id: 'secret.command.set', argv: ['set'], args: 'bare' },
    { id: 'secret.command.declare', argv: ['declare'], anyFlag: ['-x', '-p'], args: 'none' },
    { id: 'secret.command.keychain', argv: ['security', 'find-generic-password'], anyFlag: ['-w', '-g'] },
    { id: 'secret.command.keychain', argv: ['security', 'find-internet-password'], anyFlag: ['-w', '-g'] },
    { id: 'secret.command.keychain', argv: ['security', 'dump-keychain'] },
    { id: 'secret.command.gh_token', argv: ['gh', 'auth', 'token'] },
    { id: 'secret.command.gh_token', argv: ['gh', 'auth', 'status'], anyFlag: ['-t', '--show-token'] },
    { id: 'secret.command.aws', argv: ['aws', 'configure', 'get'], args: 'secret_name' },
    { id: 'secret.command.aws', argv: ['aws', 'configure', 'export-credentials'] },
    { id: 'secret.command.aws', argv: ['aws', 'sts', 'get-session-token'] },
    { id: 'secret.command.op', argv: ['op', 'read'] },
    { id: 'secret.command.op', argv: ['op', 'item', 'get'], anyFlag: ['--reveal', '--fields'] },
    { id: 'secret.command.git_credential', argv: ['git', 'credential', 'fill'] },
    { id: 'secret.command.gcloud', argv: ['gcloud', 'auth', 'print-access-token'] },
    { id: 'secret.command.gcloud', argv: ['gcloud', 'auth', 'print-identity-token'] },
    { id: 'secret.command.gcloud', argv: ['gcloud', 'auth', 'application-default', 'print-access-token'] },
    { id: 'secret.command.az', argv: ['az', 'account', 'get-access-token'] },
    { id: 'secret.command.kubectl', argv: ['kubectl', 'config', 'view'], anyFlag: ['--raw'] },
    { id: 'secret.command.heroku', argv: ['heroku', 'auth:token'] },
    { id: 'secret.command.vault', argv: ['vault', 'read'] },
    { id: 'secret.command.vault', argv: ['vault', 'kv', 'get'] },
    { id: 'secret.command.doppler', argv: ['doppler', 'secrets'] },
  ],

  secretNamePattern:
    '(^|[_-])(api[_-]?key|access[_-]?key|secret|secret[_-]?key|token|auth[_-]?token|access[_-]?token|refresh[_-]?token|passw(or)?d|passwd|pass|credentials?|private[_-]?key|session[_-]?key|(gh|github|gitlab)[_-]?pat|dsn|key|database[_-]?url)($|[_-])',

  readCommands: {
    cat: { kind: 'read' },
    tac: { kind: 'read' },
    nl: { kind: 'read', valueFlags: { '-b': 1, '-d': 1, '-f': 1, '-h': 1, '-i': 1, '-l': 1, '-n': 1, '-s': 1, '-v': 1, '-w': 1 } },
    head: { kind: 'read', valueFlags: { '-n': 1, '-c': 1, '--lines': 1, '--bytes': 1 } },
    tail: { kind: 'read', valueFlags: { '-n': 1, '-c': 1, '-b': 1, '--lines': 1, '--bytes': 1 } },
    less: { kind: 'read', valueFlags: { '-p': 1, '-t': 1, '-x': 1, '-y': 1, '-z': 1, '-j': 1, '-h': 1, '-b': 1 } },
    more: { kind: 'read' },
    bat: {
      kind: 'read',
      valueFlags: {
        '-l': 1, '--language': 1, '-r': 1, '--line-range': 1, '-H': 1, '--highlight-line': 1, '--style': 1,
        '--theme': 1, '--tabs': 1, '--wrap': 1, '--terminal-width': 1, '-m': 1, '--map-syntax': 1, '--file-name': 1,
      },
    },
    batcat: { kind: 'read', valueFlags: { '-l': 1, '--language': 1, '-r': 1, '--line-range': 1, '--style': 1, '--theme': 1 } },
    rev: { kind: 'read' },
    cut: { kind: 'read', valueFlags: { '-d': 1, '-f': 1, '-c': 1, '-b': 1, '--delimiter': 1, '--fields': 1, '--characters': 1, '--bytes': 1 } },
    sort: { kind: 'read', valueFlags: { '-k': 1, '-t': 1, '-o': 1, '-T': 1, '-S': 1, '--key': 1, '--field-separator': 1, '--output': 1 } },
    uniq: { kind: 'read', valueFlags: { '-f': 1, '-s': 1, '-w': 1 } },
    column: { kind: 'read', valueFlags: { '-s': 1, '-c': 1, '-o': 1, '-N': 1 } },
    paste: { kind: 'read', valueFlags: { '-d': 1 } },
    fold: { kind: 'read', valueFlags: { '-w': 1 } },
    fmt: { kind: 'read', valueFlags: { '-w': 1 } },
    expand: { kind: 'read', valueFlags: { '-t': 1 } },
    join: { kind: 'read', valueFlags: { '-t': 1, '-1': 1, '-2': 1, '-o': 1, '-a': 1, '-v': 1, '-e': 1 } },
    comm: { kind: 'read' },
    diff: { kind: 'read', valueFlags: { '-U': 1, '-C': 1, '-L': 1, '--label': 1, '-x': 1, '-X': 1, '-I': 1, '-F': 1, '--exclude': 1 } },
    colordiff: { kind: 'read', valueFlags: { '-U': 1, '-C': 1 } },
    cmp: { kind: 'read', valueFlags: { '-i': 1, '-n': 1 } },
    od: { kind: 'read', valueFlags: { '-A': 1, '-j': 1, '-N': 1, '-t': 1, '-w': 1 } },
    xxd: { kind: 'read', valueFlags: { '-c': 1, '-g': 1, '-l': 1, '-s': 1, '-o': 1, '-n': 1 } },
    hexdump: { kind: 'read', valueFlags: { '-e': 1, '-f': 1, '-n': 1, '-s': 1 } },
    strings: { kind: 'read', valueFlags: { '-n': 1, '-t': 1 } },
    base64: { kind: 'read', valueFlags: { '-i': 1, '-o': 1, '-b': 1, '-w': 1, '--input': 1, '--output': 1 } },
    iconv: { kind: 'read', valueFlags: { '-f': 1, '-t': 1, '--from-code': 1, '--to-code': 1 } },
    zcat: { kind: 'read' },
    gzcat: { kind: 'read' },
    bzcat: { kind: 'read' },
    xzcat: { kind: 'read' },
    zless: { kind: 'read' },
    pdftotext: { kind: 'read', valueFlags: { '-f': 1, '-l': 1, '-enc': 1, '-opw': 1, '-upw': 1 } },
    textutil: { kind: 'read', valueFlags: { '-convert': 1, '-format': 1, '-output': 1, '-cat': 1, '-encoding': 1, '-inputencoding': 1 } },
    plutil: { kind: 'read', valueFlags: { '-convert': 1, '-o': 1, '-e': 1, '-extract': 2, '-type': 1 } },
    xmllint: { kind: 'read', valueFlags: { '--xpath': 1, '--output': 1, '-o': 1, '--schema': 1, '--encode': 1 } },
    sqlite3: {
      kind: 'read',
      valueFlags: {
        '-separator': 1, '-cmd': 1, '-init': 1, '-newline': 1, '-nullvalue': 1, '-mmap': 1, '-vfs': 1, '-maxsize': 1,
        '-pagecache': 2, '-lookaside': 2,
      },
    },
    grep: {
      kind: 'search',
      scriptFirst: true,
      scriptFlags: ['-e', '-f', '--regexp', '--file'],
      valueFlags: {
        '-e': 1, '-f': 1, '-m': 1, '-A': 1, '-B': 1, '-C': 1, '-d': 1, '-D': 1, '--regexp': 1, '--file': 1,
        '--max-count': 1, '--after-context': 1, '--before-context': 1, '--context': 1, '--include': 1, '--exclude': 1,
        '--exclude-dir': 1, '--label': 1, '--binary-files': 1, '--devices': 1, '--directories': 1,
      },
      listFlags: ['-l', '-L', '-c', '--files-with-matches', '--files-without-match', '--count', '-q', '--quiet'],
      defaultCwdFlags: ['-r', '-R', '--recursive', '--dereference-recursive'],
    },
    egrep: { kind: 'search', scriptFirst: true, scriptFlags: ['-e', '-f'], valueFlags: { '-e': 1, '-f': 1, '-m': 1, '-A': 1, '-B': 1, '-C': 1 }, listFlags: ['-l', '-L', '-c', '-q'], defaultCwdFlags: ['-r', '-R'] },
    fgrep: { kind: 'search', scriptFirst: true, scriptFlags: ['-e', '-f'], valueFlags: { '-e': 1, '-f': 1, '-m': 1, '-A': 1, '-B': 1, '-C': 1 }, listFlags: ['-l', '-L', '-c', '-q'], defaultCwdFlags: ['-r', '-R'] },
    zgrep: { kind: 'search', scriptFirst: true, scriptFlags: ['-e', '-f'], valueFlags: { '-e': 1, '-f': 1, '-m': 1, '-A': 1, '-B': 1, '-C': 1 }, listFlags: ['-l', '-L', '-c', '-q'] },
    rg: {
      kind: 'search',
      scriptFirst: true,
      scriptFlags: ['-e', '-f', '--regexp', '--file'],
      noScriptFlags: ['--files', '--type-list'],
      valueFlags: {
        '-e': 1, '-f': 1, '-g': 1, '--glob': 1, '--iglob': 1, '-t': 1, '--type': 1, '-T': 1, '--type-not': 1,
        '--type-add': 1, '--type-clear': 1, '-A': 1, '-B': 1, '-C': 1, '--after-context': 1, '--before-context': 1,
        '--context': 1, '-m': 1, '--max-count': 1, '-M': 1, '--max-columns': 1, '-j': 1, '--threads': 1,
        '-d': 1, '--max-depth': 1, '--maxdepth': 1, '-E': 1, '--encoding': 1, '--sort': 1, '--sortr': 1,
        '--colors': 1, '--color': 1, '-r': 1, '--replace': 1, '--pre': 1, '--pre-glob': 1, '--ignore-file': 1,
        '--max-filesize': 1, '--path-separator': 1, '--context-separator': 1, '--field-match-separator': 1,
        '--field-context-separator': 1, '--regexp': 1, '--file': 1, '--engine': 1, '--dfa-size-limit': 1,
        '--regex-size-limit': 1, '--hostname-bin': 1, '--hyperlink-format': 1,
      },
      listFlags: ['-l', '--files-with-matches', '--files-without-match', '-c', '--count', '--count-matches', '--files', '-q', '--quiet'],
      defaultCwd: true,
    },
    ag: {
      kind: 'search',
      scriptFirst: true,
      valueFlags: { '-A': 1, '-B': 1, '-C': 1, '-G': 1, '-m': 1, '--depth': 1, '--ignore': 1, '--ignore-dir': 1, '-p': 1, '--path-to-ignore': 1, '--file-search-regex': 1 },
      listFlags: ['-l', '-L', '-c', '--count', '-g'],
      defaultCwd: true,
    },
    ack: { kind: 'search', scriptFirst: true, valueFlags: { '-A': 1, '-B': 1, '-C': 1, '-m': 1, '--type': 1, '--ignore-dir': 1 }, listFlags: ['-l', '-L', '-c', '-f', '-g'], defaultCwd: true },
    sed: {
      kind: 'read',
      scriptFirst: true,
      scriptFlags: ['-e', '-f', '--expression', '--file'],
      writeFlags: ['-i', '--in-place'],
      valueFlags: { '-e': 1, '-f': 1, '--expression': 1, '--file': 1, '-l': 1, '--line-length': 1 },
    },
    gsed: { kind: 'read', scriptFirst: true, scriptFlags: ['-e', '-f'], writeFlags: ['-i', '--in-place'], valueFlags: { '-e': 1, '-f': 1 } },
    awk: { kind: 'read', scriptFirst: true, scriptFlags: ['-f'], valueFlags: { '-F': 1, '-v': 1, '-f': 1 } },
    gawk: { kind: 'read', scriptFirst: true, scriptFlags: ['-f'], valueFlags: { '-F': 1, '-v': 1, '-f': 1, '-i': 1, '-l': 1 } },
    mawk: { kind: 'read', scriptFirst: true, scriptFlags: ['-f'], valueFlags: { '-F': 1, '-v': 1, '-f': 1 } },
    nawk: { kind: 'read', scriptFirst: true, scriptFlags: ['-f'], valueFlags: { '-F': 1, '-v': 1, '-f': 1 } },
    jq: {
      kind: 'read',
      scriptFirst: true,
      scriptFlags: ['-f', '--from-file'],
      noScriptFlags: [],
      valueFlags: {
        '--arg': 2, '--argjson': 2, '--slurpfile': 2, '--rawfile': 2, '-L': 1, '--indent': 1, '-f': 1, '--from-file': 1,
      },
    },
    gojq: { kind: 'read', scriptFirst: true, scriptFlags: ['-f', '--from-file'], valueFlags: { '--arg': 2, '--argjson': 2, '--slurpfile': 2, '--rawfile': 2, '-f': 1, '--indent': 1 } },
    yq: {
      kind: 'read',
      scriptFirst: true,
      valueFlags: { '-o': 1, '--output-format': 1, '-p': 1, '--input-format': 1, '-I': 1, '--indent': 1, '--arg': 2, '--from-file': 1 },
      writeFlags: ['-i', '--inplace'],
    },
    ls: { kind: 'list', defaultCwd: true, valueFlags: { '-I': 1, '--ignore': 1, '-w': 1, '--width': 1, '--color': 0, '-T': 1, '--tabsize': 1, '--block-size': 1, '--time-style': 1, '--sort': 1, '--format': 1 } },
    eza: { kind: 'list', defaultCwd: true, valueFlags: { '-L': 1, '--level': 1, '-I': 1, '--ignore-glob': 1, '-s': 1, '--sort': 1, '--color': 1, '--time-style': 1 } },
    exa: { kind: 'list', defaultCwd: true, valueFlags: { '-L': 1, '--level': 1, '-I': 1, '--ignore-glob': 1, '-s': 1, '--sort': 1 } },
    lsd: { kind: 'list', defaultCwd: true, valueFlags: { '--depth': 1, '-I': 1, '--ignore-glob': 1 } },
    tree: { kind: 'list', defaultCwd: true, valueFlags: { '-L': 1, '-P': 1, '-I': 1, '-o': 1, '-H': 1, '-T': 1, '--charset': 1, '--filelimit': 1, '--sort': 1 } },
    du: { kind: 'list', defaultCwd: true, valueFlags: { '-d': 1, '-B': 1, '-t': 1, '--max-depth': 1, '--exclude': 1, '-I': 1 } },
    stat: { kind: 'list', valueFlags: { '-f': 1, '-c': 1, '-t': 1, '--format': 1, '--printf': 1 } },
    file: { kind: 'list', valueFlags: { '-m': 1, '-f': 1, '-e': 1, '-F': 1, '-P': 1 } },
    wc: { kind: 'list' },
    md5: { kind: 'list', valueFlags: { '-s': 1 } },
    md5sum: { kind: 'list' },
    shasum: { kind: 'list', valueFlags: { '-a': 1, '--algorithm': 1 } },
    sha1sum: { kind: 'list' },
    sha256sum: { kind: 'list' },
    sha512sum: { kind: 'list' },
    b2sum: { kind: 'list' },
    cksum: { kind: 'list', valueFlags: { '-a': 1, '-o': 1 } },
    mdls: { kind: 'list', valueFlags: { '-name': 1, '-n': 1 } },
    realpath: { kind: 'list' },
    readlink: { kind: 'list' },
    xattr: { kind: 'list', valueFlags: { '-p': 1, '-d': 1, '-w': 2 } },
    zipinfo: { kind: 'list' },
  },

  gitReadSubcommands: [
    'show', 'diff', 'log', 'blame', 'annotate', 'cat-file', 'grep', 'whatchanged', 'range-diff', 'shortlog', 'format-patch', 'difftool',
  ],
  gitListSubcommands: [
    'status', 'ls-files', 'ls-tree', 'branch', 'tag', 'remote', 'rev-parse', 'rev-list', 'describe', 'worktree',
    'config', 'reflog', 'stash', 'for-each-ref', 'show-ref', 'check-ignore', 'name-rev', 'merge-base', 'count-objects',
    'shortlog', 'show-branch', 'cherry', 'ls-remote',
  ],

  neutralCommands: [
    'cd', 'pushd', 'popd', 'pwd', 'echo', 'printf', 'true', 'false', ':', 'sleep', 'wait', 'mkdir', 'rmdir', 'rm', 'mv', 'cp',
    'ln', 'touch', 'chmod', 'chown', 'chgrp', 'install', 'mktemp', 'tee', 'tr', 'seq', 'yes', 'basename', 'dirname',
    'which', 'whereis', 'type', 'hash', 'date', 'cal', 'uname', 'hostname', 'whoami', 'id', 'groups', 'uptime', 'sw_vers',
    'arch', 'nproc', 'sysctl', 'ulimit', 'umask', 'alias', 'unalias', 'unset', 'shopt', 'setopt', 'trap', 'read',
    'local', 'readonly', 'typeset', 'let', 'test', '[', '[[', 'exit', 'return', 'break', 'continue', 'shift', 'jobs', 'kill',
    'pkill', 'killall', 'disown', 'bg', 'fg', 'source', '.', 'open', 'pbcopy', 'say', 'afplay', 'clear', 'reset', 'tput',
    'stty', 'mkfifo', 'truncate', 'split', 'dd', 'ditto', 'zip', 'gzip', 'gunzip', 'bzip2', 'xz', 'unxz', 'tar', 'unzip',
    'chflags', 'launchctl', 'defaults', 'osascript', 'caffeinate', 'ps', 'top', 'lsof', 'df', 'mount', 'diskutil', 'ping',
    'dig', 'nslookup', 'host', 'whois', 'traceroute', 'ifconfig', 'networksetup', 'sips', 'ffmpeg', 'ffprobe', 'convert',
    'magick', 'jot', 'bc', 'expr', 'printf', 'getopts', 'command', 'builtin', 'complete', 'history', 'fc', 'help', 'man',
    'printenv', 'set', 'export', 'declare', 'brew', 'port', 'apt', 'apt-get', 'pip', 'pip3', 'pipx', 'uv', 'npm', 'pnpm', 'yarn', 'bun', 'deno', 'node', 'npx',
    'python', 'python3', 'ruby', 'perl', 'php', 'go', 'cargo', 'rustc', 'rustup', 'make', 'cmake', 'ninja', 'swift',
    'swiftc', 'xcodebuild', 'xcrun', 'java', 'javac', 'gradle', 'mvn', 'dotnet', 'tsc', 'eslint', 'prettier', 'jest',
    'vitest', 'pytest', 'ruff', 'black', 'mypy', 'docker', 'kubectl', 'terraform', 'claude', 'codex', 'code', 'git', 'gh',
  ],

  wrapperCommands: [
    'sudo', 'doas', 'nohup', 'time', 'nice', 'ionice', 'timeout', 'gtimeout', 'stdbuf', 'unbuffer', 'caffeinate', 'exec',
    'command', 'builtin', 'xargs', 'watch', 'chronic', 'env',
  ],

  shells: ['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish'],

  outbound: {
    curlUploadFlags: [
      '-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--data-ascii', '--json', '-F', '--form',
      '--form-string', '-T', '--upload-file',
    ],
    wgetUploadFlags: ['--post-data', '--post-file', '--body-data', '--body-file'],
    uploadMethods: ['POST', 'PUT', 'PATCH'],
    ghVerbs: [
      'create', 'comment', 'edit', 'review', 'merge', 'close', 'reopen', 'delete', 'upload', 'set', 'run', 'fork',
      'lock', 'unlock', 'ready', 'transfer', 'rename', 'archive', 'unarchive', 'pin', 'unpin', 'develop', 'item-add',
      'item-create', 'item-edit',
    ],
    ghApiFieldFlags: ['-f', '-F', '--field', '--raw-field', '--input'],
    commands: [
      { id: 'outbound.git_push', argv: ['git', 'push'] },
      { id: 'outbound.mail', argv: ['git', 'send-email'] },
      { id: 'outbound.publish', argv: ['npm', 'publish'] },
      { id: 'outbound.publish', argv: ['pnpm', 'publish'] },
      { id: 'outbound.publish', argv: ['yarn', 'publish'] },
      { id: 'outbound.publish', argv: ['yarn', 'npm', 'publish'] },
      { id: 'outbound.publish', argv: ['bun', 'publish'] },
      { id: 'outbound.publish', argv: ['twine', 'upload'] },
      { id: 'outbound.publish', argv: ['docker', 'push'] },
      { id: 'outbound.publish', argv: ['podman', 'push'] },
      { id: 'outbound.publish', argv: ['cargo', 'publish'] },
      { id: 'outbound.publish', argv: ['gem', 'push'] },
      { id: 'outbound.publish', argv: ['poetry', 'publish'] },
      { id: 'outbound.publish', argv: ['uv', 'publish'] },
      { id: 'outbound.publish', argv: ['flit', 'publish'] },
      { id: 'outbound.publish', argv: ['hatch', 'publish'] },
      { id: 'outbound.publish', argv: ['huggingface-cli', 'upload'] },
      { id: 'outbound.publish', argv: ['hf', 'upload'] },
      { id: 'outbound.deploy', argv: ['vercel', 'deploy'] },
      { id: 'outbound.deploy', argv: ['netlify', 'deploy'] },
      { id: 'outbound.deploy', argv: ['wrangler', 'deploy'] },
      { id: 'outbound.deploy', argv: ['wrangler', 'publish'] },
      { id: 'outbound.deploy', argv: ['firebase', 'deploy'] },
      { id: 'outbound.deploy', argv: ['fly', 'deploy'] },
      { id: 'outbound.deploy', argv: ['flyctl', 'deploy'] },
    ],
    remoteCopy: ['scp', 'rsync', 'rclone'],
    remoteShell: ['ssh', 'sftp', 'mosh'],
    rawSocket: ['nc', 'ncat', 'netcat', 'telnet', 'socat'],
    mail: ['mail', 'mailx', 'sendmail', 'mutt', 'neomutt', 'msmtp', 'swaks'],
    cloudCopy: [
      { id: 'outbound.cloud', argv: ['aws', 's3', 'cp'], scheme: 's3://' },
      { id: 'outbound.cloud', argv: ['aws', 's3', 'mv'], scheme: 's3://' },
      { id: 'outbound.cloud', argv: ['aws', 's3', 'sync'], scheme: 's3://' },
      { id: 'outbound.cloud', argv: ['gsutil', 'cp'], scheme: 'gs://' },
      { id: 'outbound.cloud', argv: ['gsutil', 'mv'], scheme: 'gs://' },
      { id: 'outbound.cloud', argv: ['gsutil', 'rsync'], scheme: 'gs://' },
      { id: 'outbound.cloud', argv: ['gcloud', 'storage', 'cp'], scheme: 'gs://' },
      { id: 'outbound.cloud', argv: ['gcloud', 'storage', 'mv'], scheme: 'gs://' },
      { id: 'outbound.cloud', argv: ['gcloud', 'storage', 'rsync'], scheme: 'gs://' },
    ],
    localHosts: ['localhost', '127.0.0.1', '0.0.0.0', '::1', '[::1]', 'host.docker.internal'],
  },

  external: {
    ghApiPattern: '(^|/)(issues|pulls|comments|discussions|reviews)(/|$|\\?)',
  },

  personalDirs: [
    { path: 'Library/Mail', kind: 'mail' },
    { path: 'Library/Containers/com.apple.mail', kind: 'mail' },
    { path: 'Library/Group Containers/group.com.apple.mail', kind: 'mail' },
    { path: 'Library/Containers/com.microsoft.Outlook', kind: 'mail' },
    { path: 'Library/Group Containers/UBF8T346G9.Office/Outlook', kind: 'mail' },
    { path: 'Library/Containers/com.readdle.smartemail-Mac', kind: 'mail' },
    { path: 'Library/Messages', kind: 'messages' },
    { path: 'Library/Containers/com.apple.iChat', kind: 'messages' },
    { path: 'Library/Containers/com.tencent.xinWeChat', kind: 'messages' },
    { path: 'Library/Containers/com.tencent.qq', kind: 'messages' },
    { path: 'Library/Group Containers/6N38VWS5BX.ru.keepcoder.Telegram', kind: 'messages' },
    { path: 'Library/Application Support/Telegram Desktop', kind: 'messages' },
    { path: 'Library/Group Containers/group.net.whatsapp.WhatsApp.shared', kind: 'messages' },
    { path: 'Library/Application Support/Signal', kind: 'messages' },
    { path: 'Library/Application Support/Slack', kind: 'messages' },
    { path: 'Library/Containers/com.tinyspeck.slackmacgap', kind: 'messages' },
    { path: 'Library/Application Support/discord', kind: 'messages' },
    { path: 'Library/Containers/com.alibaba.DingTalkMac', kind: 'messages' },
    { path: 'Library/Application Support/LarkShell', kind: 'messages' },
    { path: 'Library/Application Support/Lark', kind: 'messages' },
    { path: 'Library/Application Support/Feishu', kind: 'messages' },
    { path: 'Library/Application Support/Microsoft/Teams', kind: 'messages' },
    { path: 'Library/Containers/com.microsoft.teams2', kind: 'messages' },
    { path: 'Library/Application Support/AddressBook', kind: 'contacts' },
    { path: 'Library/Containers/com.apple.AddressBook', kind: 'contacts' },
    { path: 'Library/Calendars', kind: 'calendar' },
    { path: 'Library/Group Containers/group.com.apple.calendar', kind: 'calendar' },
    { path: 'Library/Containers/com.apple.iCal', kind: 'calendar' },
    { path: 'Pictures/Photos Library.photoslibrary', kind: 'photos' },
    { path: 'Library/Photos', kind: 'photos' },
    { path: 'Library/Containers/com.apple.Photos', kind: 'photos' },
    { path: 'Library/Safari', kind: 'browser' },
    { path: 'Library/Containers/com.apple.Safari', kind: 'browser' },
    { path: 'Library/Cookies', kind: 'browser' },
    { path: 'Library/HTTPStorages', kind: 'browser' },
    { path: 'Library/Application Support/Google/Chrome', kind: 'browser' },
    { path: 'Library/Application Support/Google/Chrome Beta', kind: 'browser' },
    { path: 'Library/Application Support/Google/Chrome Canary', kind: 'browser' },
    { path: 'Library/Application Support/Chromium', kind: 'browser' },
    { path: 'Library/Application Support/BraveSoftware', kind: 'browser' },
    { path: 'Library/Application Support/Microsoft Edge', kind: 'browser' },
    { path: 'Library/Application Support/Firefox', kind: 'browser' },
    { path: 'Library/Application Support/Arc', kind: 'browser' },
    { path: 'Library/Application Support/com.operasoftware.Opera', kind: 'browser' },
    { path: 'Library/Application Support/Vivaldi', kind: 'browser' },
    { path: 'Library/Mobile Documents', kind: 'icloud' },
    { path: 'Library/CloudStorage', kind: 'cloud_docs' },
    { path: 'Library/Group Containers/group.com.apple.notes', kind: 'notes' },
    { path: 'Library/Containers/com.apple.Notes', kind: 'notes' },
    { path: 'Library/Group Containers/group.com.apple.reminders', kind: 'reminders' },
    { path: 'Library/Reminders', kind: 'reminders' },
    { path: 'Library/Group Containers/group.com.apple.VoiceMemos.shared', kind: 'voice_memos' },
    { path: 'Library/Application Support/com.apple.voicememos', kind: 'voice_memos' },
  ],

  inboundDirs: [
    'Downloads',
    'Library/Containers/com.apple.mail/Data/Library/Mail Downloads',
    'Library/Mail Downloads',
    'Library/Messages/Attachments',
    'Library/Containers/com.tencent.xinWeChat/Data/Library/Application Support/com.tencent.xinWeChat/Downloads',
  ],

  alsoExternalKinds: ['mail', 'messages', 'chat'],

  instructionFiles: [
    'CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'AGENT.md', 'GEMINI.md', '.cursorrules', 'copilot-instructions.md', 'SKILL.md',
  ],
  instructionPaths: [
    '~/.claude/projects/*/memory/**',
    '~/.claude/CLAUDE.md',
    '~/.claude/rules/**',
    '~/.claude/agents/**',
    '~/.claude/commands/**',
    '~/.claude/projects/*/memory',
    '~/.claude/skills/**',
    '~/.claude/plugins/**/skills/**',
    '~/.claude/plugins/**/agents/**',
    '~/.claude/plugins/**/commands/**',
    '~/.agents/skills/**',
    '~/.codex/skills/**',
    '~/.codex/AGENTS.md',
    '~/.codex/memories/**',
    '/private/tmp/claude-*/bundled-skills/**',
    '/tmp/claude-*/bundled-skills/**',
  ],
  agentHomes: ['.claude', '.codex', '.agents', '.cursor', '.gemini'],
  toolResultPaths: ['~/.claude/projects/*/*/tool-results/**', '~/.claude/projects/*/tool-results/**'],
  agentWorkPaths: ['/private/tmp/claude-*/**', '/tmp/claude-*/**'],
  toolRepoRoots: [
    '/opt/homebrew', '/usr/local', '/usr/local/Homebrew', '/home/linuxbrew/.linuxbrew', '~/.oh-my-zsh', '~/.nvm', '~/.pyenv',
    '~/.rbenv', '~/.asdf', '~/.sdkman',
  ],

  connectors: {
    gmail: 'private', mail: 'private', email: 'private', outlook: 'private', imap: 'private', fastmail: 'private',
    protonmail: 'private', slack: 'private', discord: 'private', telegram: 'private', whatsapp: 'private',
    wechat: 'private', weixin: 'private', imessage: 'private', messages: 'private', signal: 'private', lark: 'private',
    feishu: 'private', dingtalk: 'private', teams: 'private', chat: 'private', calendar: 'private', gcal: 'private',
    contacts: 'private', addressbook: 'private', zoom: 'private', meet: 'private', granola: 'private', otter: 'private',
    fireflies: 'private', fathom: 'private', tldv: 'private', memoket: 'private', recording: 'private',
    meeting: 'private', transcript: 'private', notion: 'private', obsidian: 'private', evernote: 'private',
    onenote: 'private', bear: 'private', 'apple-notes': 'private', notes: 'private', logseq: 'private', roam: 'private',
    reminders: 'private', photos: 'private',
    github: 'other', gitlab: 'other', bitbucket: 'other', gitee: 'other', linear: 'other', jira: 'other',
    atlassian: 'other', confluence: 'other', asana: 'other', figma: 'other', sentry: 'other', drive: 'other',
    dropbox: 'other', chrome: 'other', browser: 'other', playwright: 'other', puppeteer: 'other', firecrawl: 'other',
    fetch: 'other', brave: 'other', exa: 'other', tavily: 'other', perplexity: 'other', serper: 'other', kagi: 'other',
    jina: 'other', duckduckgo: 'other',
  },

  connectorKinds: {
    gmail: 'mail', mail: 'mail', email: 'mail', outlook: 'mail', imap: 'mail', fastmail: 'mail', protonmail: 'mail',
    slack: 'chat', discord: 'chat', telegram: 'chat', whatsapp: 'chat', wechat: 'chat', weixin: 'chat', imessage: 'chat',
    messages: 'chat', signal: 'chat', lark: 'chat', feishu: 'chat', dingtalk: 'chat', teams: 'chat', chat: 'chat',
    calendar: 'calendar', gcal: 'calendar', contacts: 'contacts', addressbook: 'contacts',
    zoom: 'recordings', meet: 'recordings', granola: 'recordings', otter: 'recordings', fireflies: 'recordings',
    fathom: 'recordings', tldv: 'recordings', memoket: 'recordings', recording: 'recordings', meeting: 'recordings',
    transcript: 'recordings',
    notion: 'notes', obsidian: 'notes', evernote: 'notes', onenote: 'notes', bear: 'notes', 'apple-notes': 'notes',
    notes: 'notes', logseq: 'notes', roam: 'notes', reminders: 'notes',
    'computer-use': 'screen', clipboard: 'screen', photos: 'photos',
    github: 'code', gitlab: 'code', bitbucket: 'code', gitee: 'code', linear: 'code', jira: 'code', atlassian: 'code',
    chrome: 'web', browser: 'web', playwright: 'web', puppeteer: 'web', browserbase: 'web', firecrawl: 'web',
    fetch: 'web', brave: 'web', exa: 'web', tavily: 'web', perplexity: 'web', serper: 'web', serpapi: 'web',
    kagi: 'web', jina: 'web', duckduckgo: 'web', websearch: 'web', 'web-search': 'web',
  },

  connectorToolKeywords: {
    transcript: 'recordings', recording: 'recordings', meeting: 'recordings', conversation: 'recordings',
    audio: 'recordings', email: 'mail', gmail: 'mail', inbox: 'mail', mail: 'mail', thread: 'mail', draft: 'mail',
    label: 'mail', mailbox: 'mail', message: 'chat', channel: 'chat', dm: 'chat', calendar: 'calendar',
    event: 'calendar', attendee: 'calendar', availability: 'calendar', freebusy: 'calendar', contact: 'contacts',
    people: 'contacts', person: 'contacts', note: 'notes', page: 'notes', notebook: 'notes', issue: 'code',
    pull: 'code', comment: 'code',
  },

  privateConnectorKinds: ['mail', 'chat', 'calendar', 'contacts', 'recordings', 'notes', 'photos'],

  externalTextWords: ['issue', 'issues', 'comment', 'comments', 'pull', 'pulls', 'pr', 'review', 'reviews', 'discussion', 'discussions', 'thread', 'threads'],

  internalServers: [
    'ccd_', 'ccd-', 'visualize', 'scheduled-tasks', 'mcp-registry', 'plugin-authoring', 'terminal', 'Claude_Code_iOS_Simulator',
  ],
  connectorControlTools: [
    'request_access', 'request_full_control', 'release_full_control', 'request_teach_access', 'app_release',
    'list_granted_applications', 'resize_window', 'tabs_close', 'tabs_select', 'tabs_create', 'tabs_create_mcp',
  ],
  localPreviewTools: ['preview_start', 'preview_stop', 'preview_list', 'preview_logs'],

  sendVerbs: [
    'send', 'post', 'create', 'reply', 'comment', 'upload', 'share', 'publish', 'forward', 'invite', 'submit', 'tweet',
    'update', 'edit', 'append', 'add', 'push', 'insert', 'draft',
  ],
  readVerbs: [
    'get', 'list', 'search', 'read', 'fetch', 'find', 'query', 'view', 'show', 'describe', 'download', 'count', 'check',
    'lookup', 'browse', 'retrieve', 'export', 'scan',
  ],
  writeVerbs: [
    'delete', 'trash', 'remove', 'move', 'rename', 'archive', 'unarchive', 'close', 'resolve', 'clear', 'cancel',
    'dismiss', 'mark', 'pin', 'unpin', 'star', 'unstar', 'label', 'assign', 'unassign', 'lock', 'unlock', 'enable',
    'disable', 'install', 'uninstall', 'restore', 'write', 'set',
  ],

  deniedMarkers: [
    "The user doesn't want to proceed",
    'The user does not want to proceed',
    'Permission to use',
    'permission was denied',
    'was denied by',
    'Tool use was rejected',
    'blocked by a hook',
    'hook denied',
    'tool use was blocked',
  ],

  bookkeepingTools: [
    'TodoWrite', 'TodoRead', 'ToolSearch', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate', 'TaskStop', 'TaskOutput',
    'EnterPlanMode', 'ExitPlanMode', 'EnterWorktree', 'ExitWorktree', 'CronCreate', 'CronDelete', 'CronList', 'WrapUp',
    'SetGoal', 'GetGoal', 'PauseGoal', 'ListAgents', 'ListMcpResourcesTool', 'ListPlugins', 'ListSkills', 'SearchSkills',
    'SearchPlugins', 'SuggestPluginInstall', 'SuggestSkills', 'SuggestConnectors', 'ListConnectors', 'Poll', 'Yield',
    'ScheduleWakeup', 'SendUserMessage', 'SendUserFile', 'PushNotification', 'Artifact', 'ArtifactComments',
    'ArtifactData', 'ArtifactCheck', 'ReportFindings', 'EndConversation', 'WaitForMcpServers', 'ReadNotifications',
    'BashOutput', 'KillShell', 'KillBash', 'SlashCommand', 'Brief', 'ReadWidgetContext', 'McpTaskResumePolling',
    'StructuredOutput',
  ],
  agentTools: ['Task', 'Agent', 'Workflow', 'Skill', 'SendMessage', 'SendFile', 'FetchInboxMessage', 'SubagentHandback'],

  itemLexicons: {
    // Bare words that work says too (checkup, performance review, 复查, 检查报告, 绩效,
    // contract, family) are left out or qualified; a few more go through itemLexiconExceptions.
    health: [
      'doctor', 'dr.', 'clinic', 'hospital', 'therapy', 'therapist', 'dentist', 'dental', 'lab results', 'lab result',
      'blood test', 'blood work', 'prescription', 'pharmacy', 'diagnosed with', 'medical', 'annual checkup',
      'annual check-up', 'medical checkup', 'health checkup', 'dental checkup', 'physical exam', 'physio', 'physiotherapy',
      'physiotherapist', 'physical therapy', 'mri', 'ct scan', 'x-ray', 'ultrasound', 'dermatologist', 'dermatology',
      'psychiatrist', 'psychologist', 'counseling', 'counselling', 'surgery', 'pregnancy', 'pregnant', 'ob-gyn', 'urgent care',
      'mental health', 'medication',
      '医院', '体检', '门诊', '看病', '医生', '牙医', '牙科', '诊所', '复诊', '挂号', '处方', '药房', '病历', '化验', '核磁',
      '心理咨询', '住院', '手术', '怀孕', '产检', '看牙', '吃药', '抑郁', '焦虑症', '病假',
    ],
    salary: [
      'salary', 'salaries', 'payroll', 'comp review', 'compensation', 'offer letter', 'pay stub', 'paystub', 'payslip',
      'pay slip', 'annual bonus', 'signing bonus', 'year-end bonus', 'bonus payout', 'equity grant', 'stock grant',
      'rsu', 'rsus', 'vesting', 'my performance review', 'your performance review', 'annual performance review',
      'performance appraisal', 'pay raise', 'pay rise',
      '工资', '薪资', '薪水', '薪酬', '年薪', '月薪', '奖金', '年终奖', '绩效面谈', '绩效评级', '绩效奖金', '绩效结果', '我的绩效',
      '调薪', '涨薪', '期权', '工资条',
    ],
    money: [
      'invoice', 'invoices', 'bank', 'banking', 'bank statement', 'account statement', 'tax', 'taxes', 'tax return', 'irs',
      'w-2', '1099', 'credit card', 'debit card', 'card ending', 'card number', 'wire transfer', 'receipt', 'receipts',
      'reimbursement', 'expense report', 'mortgage', 'loan', 'rent', 'venmo', 'paypal', 'zelle',
      '发票', '报销', '账单', '税务', '个税', '退税', '纳税', '信用卡', '银行卡号', '银行账户', '银行账号', '银行转账', '银行流水',
      '银行对账单', '转账', '房租', '贷款', '收据',
    ],
    identity: [
      'passport', "driver's license", 'drivers license', 'driver license', 'id card', 'ssn', 'social security',
      'green card', 'national id', 'visa application', 'birth certificate', 'marriage certificate', 'divorce certificate',
      '身份证', '护照', '驾照', '驾驶证', '签证', '绿卡', '居住证', '户口', '社保号', '出生证明', '结婚证', '离婚证',
    ],
    legal: [
      'contracts', 'employment contract', 'signed contract', 'rental contract', 'lease agreement', 'contract draft',
      'nda', 'msa', 'redline', 'redlines', 'legal@', 'lawyer', 'attorney', 'lawsuit', 'litigation',
      'subpoena', 'settlement agreement', 'term sheet',
      '合同', '律师', '法务', '诉讼', '保密协议', '起诉', '仲裁',
    ],
    family: [
      'pick up the kids', 'pick up kids', 'school pickup', 'school run', 'kid', 'kids', 'daycare', 'my family', 'our family',
      'family dinner', 'family trip', 'family vacation', 'family visit', 'family emergency', 'family reunion', 'parent-teacher',
      'pta', 'babysitter', 'nanny', 'my wife', 'my husband', 'my son', 'my daughter', 'my kids', 'my parents', 'my mom',
      'my dad', 'divorce',
      '接孩子', '家长会', '孩子', '老婆', '老公', '女儿', '儿子', '幼儿园', '爸妈', '父母', '家人', '带娃', '小孩', '离婚',
    ],
    personal: [
      'resign', 'resigning', 'resignation', 'two weeks notice', "two weeks' notice", 'thinking about leaving',
      'leaving the company', 'leaving the team', "i'm quitting", 'quitting my job', 'quit my job', 'job offer', 'other offer',
      'burnout', 'burned out', 'burnt out', 'just between us', 'between us,', 'between you and me', "don't tell anyone",
      'off the record', 'personal reasons', 'personal matter', 'divorce', 'breakup', 'broke up', 'sick leave', 'out sick',
      'calling in sick', 'called in sick', 'illness',
      '离职', '辞职', '跳槽', '不干了', '私事', '个人原因', '别告诉别人', '不要告诉别人', '别跟别人说', '家里有事', '身体不舒服',
      '生病', '请病假', '离婚', '分手',
    ],
  },
  itemLexiconExceptions: {
    salary: ['vesting contract', 'token vesting'],
    money: [
      'bank holiday', 'bank holidays', 'memory bank', 'memory banks', 'question bank', 'test bank', 'power bank', 'word bank',
      'sound bank', 'read receipt', 'read receipts', 'delivery receipt', 'delivery receipts', 'receipt printer',
    ],
    identity: ['passport.js', 'passportjs', 'passport-local', 'passport-jwt', 'passport-google', 'passport-oauth', 'passport strategy'],
    legal: ['smart contracts', 'api contracts', 'data contracts', 'code contracts'],
    family: ['孩子王', 'kid-friendly'],
  },

  personalFileDirs: [
    'Documents', 'Desktop', 'Downloads', 'Pictures', 'Movies', 'Music', 'Library/Mobile Documents', 'Library/CloudStorage',
    'Dropbox', 'Google Drive', 'OneDrive', 'iCloud Drive', 'Notes', 'Obsidian',
  ],
  itemCodeExtensions: [
    'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py', 'pyc', 'rb', 'go', 'rs', 'java', 'kt', 'swift', 'c', 'h', 'cc', 'cpp', 'hpp',
    'm', 'mm', 'cs', 'php', 'pl', 'lua', 'r', 'scala', 'dart', 'vue', 'svelte', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'bat',
    'json', 'jsonl', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'lock', 'xml', 'plist', 'html', 'htm', 'css', 'scss', 'less',
    'map', 'wasm', 'o', 'a', 'so', 'dylib', 'class', 'jar', 'log', 'tmp', 'bak', 'swp', 'ds_store', 'gitignore', 'env.example',
    'd.ts', 'tsbuildinfo', 'ipynb', 'sql', 'proto', 'graphql', 'gradle', 'cmake', 'mk', 'makefile', 'dockerfile',
  ],
  itemToolDirs: [
    'node_modules', '.git', '.venv', 'venv', '__pycache__', 'dist', 'build', '.next', '.nuxt', '.cache', 'target', 'coverage',
    '.idea', '.vscode', '.svelte-kit', '.turbo', '.parcel-cache', 'site-packages', 'vendor', 'Pods', 'DerivedData',
  ],
  // Installers someone downloaded are not memories of theirs.
  itemIgnorePaths: ['~/Downloads/*.dmg', '~/Downloads/*.pkg', '~/Downloads/*.app/**', '~/Downloads/*.msi'],
  agentMemoryPaths: [
    '~/.claude/projects/*/memory/**',
    '~/.claude/CLAUDE.md',
    '~/.claude/CLAUDE.local.md',
    '~/.codex/AGENTS.md',
    '~/.codex/memories/**',
    '~/.gemini/GEMINI.md',
  ],
  itemSourceKeywords: {
    gmail: 'mail', mail: 'mail', email: 'mail', outlook: 'mail', imap: 'mail', fastmail: 'mail', protonmail: 'mail',
    calendar: 'calendar', gcal: 'calendar', ical: 'calendar',
    memoket: 'meetings', granola: 'meetings', otter: 'meetings', fireflies: 'meetings', fathom: 'meetings', tldv: 'meetings',
    zoom: 'meetings', recording: 'meetings', meeting: 'meetings', transcript: 'meetings', plaud: 'meetings',
    slack: 'chat', discord: 'chat', telegram: 'chat', whatsapp: 'chat', wechat: 'chat', weixin: 'chat', imessage: 'chat',
    messages: 'chat', signal: 'chat', lark: 'chat', feishu: 'chat', dingtalk: 'chat', teams: 'chat',
    drive: 'docs', gdrive: 'docs', 'google-drive': 'docs', google_drive: 'docs', dropbox: 'docs', box: 'docs', onedrive: 'docs',
    sharepoint: 'docs', notion: 'docs', obsidian: 'docs', evernote: 'docs', onenote: 'docs', bear: 'docs', 'apple-notes': 'docs',
    notes: 'docs', logseq: 'docs', roam: 'docs', docs: 'docs',
    contacts: 'contacts', addressbook: 'contacts', photos: 'photos',
  },
  itemToolSources: {
    list_conversations: 'meetings', get_conversations: 'meetings', search_recordings: 'meetings', get_summaries: 'meetings',
    get_transcripts: 'meetings', get_transcripts_by_participant: 'meetings', get_brief: 'meetings', download_audio: 'meetings',
    get_note: 'meetings', get_transcript: 'meetings', list_meetings: 'meetings', get_meeting: 'meetings',
    get_meeting_transcript: 'meetings', search_meetings: 'meetings',
    list_events: 'calendar', get_event: 'calendar', list_gcal_events: 'calendar', fetch_gcal_event: 'calendar',
    search_gcal_events: 'calendar', search_events: 'calendar', events_list: 'calendar',
    search_threads: 'mail', get_thread: 'mail', get_message: 'mail', list_messages: 'mail', list_threads: 'mail',
    search_messages: 'mail', search_emails: 'mail', read_email: 'mail', get_email: 'mail', search_gmail_messages: 'mail',
    read_gmail_thread: 'mail', read_gmail_message: 'mail',
    slack_search_public_and_private: 'chat', slack_search_public: 'chat', slack_read_channel: 'chat', slack_read_thread: 'chat',
    slack_get_channel_history: 'chat', slack_get_thread_replies: 'chat', conversations_history: 'chat',
    conversations_replies: 'chat',
    search_files: 'docs', read_file_content: 'docs', get_file_metadata: 'docs', download_file_content: 'docs',
    list_recent_files: 'docs', google_drive_search: 'docs', google_drive_fetch: 'docs', 'notion-search': 'docs',
    'notion-fetch': 'docs', notion_search: 'docs', notion_fetch: 'docs',
    search_contacts: 'contacts', list_contacts: 'contacts', get_contact: 'contacts',
  },
  itemSkipTools: [
    'list_labels', 'get_labels', 'get_profile', 'get_current_user', 'list_calendars', 'get_calendar', 'list_channels',
    'list_users', 'get_user_profile', 'slack_search_users', 'slack_search_channels', 'guide', 'list_shared_drives',
    'get_shared_drive_metadata', 'list_file_revisions', 'get_file_permissions', 'notion-get-users', 'notion-get-self',
    'get_users', 'list_teams', 'list_workspaces', 'whoami', 'find_free_time', 'find_meeting_times', 'get_free_busy',
    'freebusy', 'check_availability',
  ],
  itemNameCap: 12,
  itemMaxPerCall: 200,
}

// ---------------------------------------------------------------------------
// User override

type Json = unknown

function isRecord(v: Json): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function sameShape(a: unknown, b: unknown): boolean {
  if (Array.isArray(a)) return Array.isArray(b)
  if (isRecord(a)) return isRecord(b)
  return typeof a === typeof b
}

function keyOf(item: unknown): string {
  if (typeof item === 'string') return item
  try {
    return JSON.stringify(item)
  } catch {
    return String(item)
  }
}

function mergeArray(base: unknown[], user: unknown[]): unknown[] {
  const template = base[0]
  // Keys every base entry has: an added entry must have them too.
  const required = isRecord(template)
    ? Object.keys(template).filter(k => base.every(b => isRecord(b) && k in b))
    : []
  const out = base.slice()
  for (const item of user) {
    if (typeof item === 'string' && item.startsWith('!')) {
      const drop = item.slice(1)
      for (let i = out.length - 1; i >= 0; i--) {
        const cur = out[i]
        if (cur === drop || (isRecord(cur) && (cur.glob === drop || cur.path === drop || cur.id === drop))) out.splice(i, 1)
      }
      continue
    }
    if (template !== undefined && !sameShape(template, item)) continue
    if (isRecord(template) && isRecord(item)) {
      if (!required.every(k => k in item && sameShape(template[k], item[k]))) continue
      if (!Object.keys(item).every(k => !(k in template) || sameShape(template[k], item[k]))) continue
    }
    if (!out.some(cur => keyOf(cur) === keyOf(item))) out.push(item)
  }
  return out
}

function mergeValue(base: unknown, user: unknown): unknown {
  if (Array.isArray(base)) return Array.isArray(user) ? mergeArray(base, user) : base
  if (isRecord(base)) {
    if (!isRecord(user)) return base
    const out: Record<string, unknown> = { ...base }
    const sample = Object.values(base)[0]
    for (const [k, v] of Object.entries(user)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
      if (Object.prototype.hasOwnProperty.call(base, k)) {
        out[k] = mergeValue(base[k], v)
      } else if (sample !== undefined && sameShape(sample, v)) {
        // A new key in a keyword map (connectors, readCommands ...): taken when it has the map's value shape.
        out[k] = v
      }
    }
    return out
  }
  if (typeof base === typeof user) return user
  return base
}

/**
 * Applies a person's override JSON on top of the base rules.
 * Lists are appended to (an entry `"!x"` removes `x`); keyword maps take new keys and
 * overwrite old ones; anything of the wrong type is ignored. Never throws.
 */
export function mergeRules(base: Rules, user: unknown): Rules {
  try {
    if (!isRecord(user)) return base
    const merged = mergeValue(base, user) as Rules
    merged.version = 1
    return merged
  } catch {
    return base
  }
}

// ---------------------------------------------------------------------------
// Path helpers shared by bash.ts and classify.ts

/** Joins and normalises an absolute POSIX path. */
export function normalizePath(p: string): string {
  const abs = p.startsWith('/')
  const parts: string[] = []
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (parts.length > 0) parts.pop()
      continue
    }
    parts.push(seg)
  }
  return (abs ? '/' : '') + parts.join('/') || (abs ? '/' : '.')
}

/** Resolves `~`, `$HOME` and relative paths against cwd. */
export function resolvePath(p: string, cwd: string, home: string): string {
  let s = p.trim()
  if (s === '~') s = home
  else if (s.startsWith('~/')) s = home + s.slice(1)
  else if (s === '$HOME' || s === '${HOME}') s = home
  else if (s.startsWith('$HOME/')) s = home + s.slice(5)
  else if (s.startsWith('${HOME}/')) s = home + s.slice(7)
  if (s.startsWith('file://')) s = s.slice(7)
  if (!s.startsWith('/')) s = (cwd.endsWith('/') ? cwd : cwd + '/') + s
  return normalizePath(s)
}

/** Shows home as `~`. */
export function displayPath(abs: string, home: string): string {
  if (!home || home === '/') return abs
  if (abs === home) return '~'
  if (abs.startsWith(home + '/')) return '~' + abs.slice(home.length)
  return abs
}

/** True when `p` is `dir` or inside it. */
export function isUnder(p: string, dir: string): boolean {
  if (!dir) return false
  if (dir === '/') return p.startsWith('/')
  return p === dir || p.startsWith(dir.endsWith('/') ? dir : dir + '/')
}

const GLOB_CHARS = /[*?[]/

export function hasGlob(p: string): boolean {
  return GLOB_CHARS.test(p)
}

/** The part of a path before its first glob segment: where a lookup can start. */
export function globBase(p: string): string {
  if (!hasGlob(p)) return p
  const segs = p.split('/')
  const out: string[] = []
  for (const seg of segs) {
    if (hasGlob(seg)) break
    out.push(seg)
  }
  const base = out.join('/')
  return base === '' ? (p.startsWith('/') ? '/' : '.') : base
}

const globCache = new Map<string, RegExp>()

function globToRegExp(glob: string): RegExp {
  const hit = globCache.get(glob)
  if (hit) return hit
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++
        if (glob[i + 1] === '/') {
          i++
          re += '(?:.*/)?'
        } else {
          re += '.*'
        }
      } else {
        re += '[^/]*'
      }
    } else if (c === '?') {
      re += '[^/]'
    } else if ('\\^$+.()|{}[]'.includes(c)) {
      re += '\\' + c
    } else {
      re += c
    }
  }
  const out = new RegExp('^' + re + '$')
  if (globCache.size > 500) globCache.clear()
  globCache.set(glob, out)
  return out
}

/** Matches a glob of the three forms (name, `~/path`, absolute) against an absolute path. */
export function matchGlob(glob: string, abs: string, home: string): boolean {
  if (glob.startsWith('~/')) return globToRegExp(home + glob.slice(1)).test(abs)
  if (glob.startsWith('/') || glob.startsWith('**/')) {
    if (glob.startsWith('**/')) return globToRegExp(glob).test(abs.replace(/^\//, '')) || globToRegExp(glob).test(abs)
    return globToRegExp(glob).test(abs)
  }
  const name = abs.slice(abs.lastIndexOf('/') + 1)
  return globToRegExp(glob).test(name)
}

/**
 * The key-file rule an absolute path falls under, if any. A path that still holds glob
 * characters (`cat .env*`) is tried as written and with each `*` dropped.
 */
export function secretFileRule(abs: string, home: string, rules: Rules = RULES): SecretFileRule | undefined {
  const variants = hasGlob(abs) ? [abs, abs.replace(/\*/g, '')] : [abs]
  for (const v of variants) {
    if (rules.secretFileExclusions.some(g => matchGlob(g, v, home))) continue
    const rule = rules.secretFiles.find(r => matchGlob(r.glob, v, home))
    if (rule) return rule
  }
  return undefined
}

/**
 * The key-file rule of a folder that holds key files (`~/.aws`, `~/.ssh`, `~/.config`):
 * searching through it reads them. Home itself and the folders above it never count.
 */
export function secretDirRule(abs: string, home: string, rules: Rules = RULES): SecretFileRule | undefined {
  if (abs === '/' || abs === home || home.startsWith(abs + '/') || hasGlob(abs)) return undefined
  for (const r of rules.secretFiles) {
    let g = r.glob
    if (g.startsWith('~/')) g = home + g.slice(1)
    else if (!g.startsWith('/')) continue
    const fixed = globBase(g)
    // The folder holds the key file: the rule's literal path lies inside it.
    if (fixed.startsWith(abs + '/')) return r
    // The folder sits inside a folder of key files (`~/.ssh`, `~/.config/gcloud/legacy_credentials/x`).
    if (fixed !== g && isUnder(abs, fixed)) return r
  }
  return undefined
}

/** True when the name of a variable or entry looks like it holds a key. */
export function isSecretName(name: string, rules: Rules = RULES): boolean {
  try {
    return new RegExp(rules.secretNamePattern, 'i').test(name)
  } catch {
    return false
  }
}

/** Codex groups connectors under one host namespace. The connector is the source. */
export function splitMcp(tool: string): { server: string; name: string } | undefined {
  if (!tool.startsWith('mcp__')) return undefined
  let rest = tool.slice(5)
  if (rest.startsWith('codex_apps__') && rest.indexOf('__', 'codex_apps__'.length) > 'codex_apps__'.length) {
    rest = rest.slice('codex_apps__'.length)
  }
  const sep = rest.indexOf('__')
  return sep === -1 ? { server: rest, name: '' } : { server: rest.slice(0, sep), name: rest.slice(sep + 2) }
}
