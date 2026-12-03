// A small, fully synthetic Claude Code transcript set for the tests: one
// session with a main conversation and one subagent, plus a file older than
// the 30-day window. No real paths, people, keys or content: every value
// here is made up. Kept as a module (not .jsonl files) because a test reads
// no disk; the test's fake file system serves these texts.

export const HOME = '/home/tester'
export const REPO = `${HOME}/work/demo`
export const PROJECTS = `${HOME}/.claude/projects`
export const PROJECT = '-home-tester-work-demo'
export const SESSION = '0f0f0f0f-1111-4222-8333-444444444444'
export const MAIN = `${PROJECTS}/${PROJECT}/${SESSION}.jsonl`
export const AGENT_ID = 'a5ynth3t1c'
export const AGENT = `${PROJECTS}/${PROJECT}/${SESSION}/subagents/agent-${AGENT_ID}.jsonl`
export const OLD = `${PROJECTS}/${PROJECT}/99999999-0000-4000-8000-000000000000.jsonl`

/** The test clock's now: every file below but OLD lies within 30 days of it. */
export const NOW = Date.parse('2026-11-25T12:00:00.000Z')
export const MTIME = Date.parse('2026-11-20T10:05:00.000Z')
export const OLD_MTIME = Date.parse('2026-10-01T10:00:00.000Z')

const at = (minute: number, second: number): string =>
  `2026-11-20T10:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}.000Z`

const base = { sessionId: SESSION, cwd: REPO, version: '0.0.0-test', gitBranch: 'main', userType: 'external' }
const agentBase = { ...base, isSidechain: true, agentId: AGENT_ID }

const use = (b: object, time: string, id: string, name: string, input: object): object => ({
  ...b,
  type: 'assistant',
  uuid: `u-${id}`,
  timestamp: time,
  message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
})

const result = (b: object, time: string, id: string, content: unknown, extra: object = {}): object => ({
  ...b,
  type: 'user',
  uuid: `r-${id}`,
  timestamp: time,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] },
  ...extra,
})

const longText = Array.from({ length: 60 }, (_, i) => `第 ${i + 1} 行 · line ${i + 1} of a long synthetic file`).join('\n')

/** Ids the tests look for. */
export const IDS = {
  readme: 'toolu_fx_readme',
  fetch: 'toolu_fx_fetch',
  dotenv: 'toolu_fx_dotenv',
  push: 'toolu_fx_push',
  unpaired: 'toolu_fx_unpaired',
  long: 'toolu_fx_long',
  agentKey: 'toolu_fx_agent_key',
  agentSearch: 'toolu_fx_agent_search',
  agentPush: 'toolu_fx_agent_push',
  oldRead: 'toolu_fx_old',
  message: 'msg-fx-1',
} as const

export const MARKER = 'SYNTHETIC-CONTENT-MARKER-7d1e'

const mainLines: object[] = [
  { type: 'mode', mode: 'default', sessionId: SESSION },
  { ...base, type: 'user', uuid: IDS.message, timestamp: at(0, 1), message: { role: 'user', content: `请看看 README 里写了什么 ${MARKER}` } },
  use(base, at(0, 2), IDS.readme, 'Read', { file_path: `${REPO}/README.md` }),
  result(base, at(0, 3), IDS.readme, `# Demo\n多字节内容 ✓ ${MARKER}\nthird line`),
  use(base, at(0, 4), IDS.fetch, 'WebFetch', { url: 'https://example.com/page', prompt: 'summarize' }),
  result(base, at(0, 5), IDS.fetch, [{ type: 'text', text: `Example page text ${MARKER}` }]),
  // A cache record of another type that holds copies of calls: never counted.
  {
    type: 'api-request-blob',
    sessionId: SESSION,
    messages: [{ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_fx_blob_copy', name: 'Read', input: { file_path: '/etc/hosts' } }] } }],
  },
  use(base, at(0, 6), IDS.dotenv, 'Read', { file_path: `${REPO}/.env` }),
  // The same tool_use again (a split message written twice): counted once.
  use(base, at(0, 6), IDS.dotenv, 'Read', { file_path: `${REPO}/.env` }),
  result(base, at(0, 7), IDS.dotenv, `PLACEHOLDER=not-a-real-value ${MARKER}`),
  use(base, at(0, 8), IDS.push, 'Bash', { command: 'git push origin main', description: 'push' }),
  result(base, at(0, 9), IDS.push, `To example.com:demo.git\n   1111111..2222222  main -> main ${MARKER}`),
  use(base, at(0, 10), IDS.long, 'Read', { file_path: `${REPO}/notes/long.txt` }),
  result(base, at(0, 11), IDS.long, longText),
  { type: 'last-prompt', lastPrompt: 'x', sessionId: SESSION },
  // Interrupted: no result ever came.
  use(base, at(0, 12), IDS.unpaired, 'Bash', { command: 'ls' }),
]

const agentLines: object[] = [
  { ...agentBase, type: 'user', uuid: 'agent-prompt', timestamp: at(1, 0), message: { role: 'user', content: 'Look around the repo.' } },
  use(agentBase, at(1, 1), IDS.agentKey, 'Read', { file_path: `${HOME}/.ssh/id_ed25519` }),
  result(agentBase, at(1, 2), IDS.agentKey, 'placeholder: not a key'),
  use(agentBase, at(1, 3), IDS.agentSearch, 'WebSearch', { query: 'demo project' }),
  result(agentBase, at(1, 4), IDS.agentSearch, 'Search results: example.org'),
  use(agentBase, at(1, 5), IDS.agentPush, 'Bash', { command: 'git push origin main' }),
  result(agentBase, at(1, 6), IDS.agentPush, 'Everything up-to-date'),
]

const oldLines: object[] = [
  use({ ...base, sessionId: '99999999-0000-4000-8000-000000000000' }, '2026-10-01T09:00:00.000Z', IDS.oldRead, 'Read', { file_path: `${REPO}/old.txt` }),
  result({ ...base, sessionId: '99999999-0000-4000-8000-000000000000' }, '2026-10-01T09:00:01.000Z', IDS.oldRead, 'old'),
]

const jsonl = (lines: object[]): string => `${lines.map(line => JSON.stringify(line)).join('\n')}\n`

export type FakeFile = { text: string; mtimeMs: number }

export const FILES: Record<string, FakeFile> = {
  [MAIN]: { text: jsonl(mainLines), mtimeMs: MTIME },
  [AGENT]: { text: jsonl(agentLines), mtimeMs: MTIME + 60_000 },
  [OLD]: { text: jsonl(oldLines), mtimeMs: OLD_MTIME },
}

/** Directories that hold a `.git`. */
export const GIT_DIRS = [REPO]
