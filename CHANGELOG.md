# Changelog

## 2.0.0

### Shared agent memory

- [Memory Policy 0.2](governance/README.md#evaluation-order) lets agents read their own notes in the same project. Python and TypeScript use the same recognition cases. Policy overrides extending `kite-default@0.1` keep their rules.
- Agents can [ask for access](governance/README.md#access-to-held-notes) to held notes. A session approval expires on disconnect. [Grants](docs/agent-memory.md#grant-access-to-sensitive-notes) last 182 days and must cover every deciding class, including those of other contributors. Receipts identify the grant used.
- Approved secret values stay in the [system keychain](docs/agent-memory.md#keep-a-secret-in-the-system-keychain). Notes contain placeholders. `kite memory check` reports interrupted changes and `kite secret list` identifies missing entries.
- [SQLite storage](docs/agent-memory.md#storage-and-access) keeps notes, revisions, sources, projects, forgotten fingerprints, grants and secret names in `agents.sqlite3`. KITE [migrates existing memory](docs/agent-memory.md#migration-from-xml) with private backups and receipts. Windows setup and storage support owner-only access.
- Writes check integrity and keep up to three [snapshots](docs/agent-memory.md#snapshots-and-repair). Repair can restore a snapshot or recover damaged access tables. [Exports](docs/agent-memory.md#back-up-and-move) keep history, sources, receipts and policy. Grants and keychain entries stay local. Interrupted imports can resume or roll back.
- [Forget and replace](docs/agent-memory.md#forget-and-replace) clear managed copies. [Pruning](docs/agent-memory.md#prune-fingerprints) can retire close-rewrite fingerprints after 365 days while preserving exact digests and forgotten ids. Review flags unused notes only after a full interval of continuous receipts.
- [Link a revision](docs/agent-memory.md#change-a-decision) with `kite remember --supersedes ID`. Short updates can suggest earlier notes to replace. `kite history ID` applies the current policy to each revision. Use `--valid-until` to set an end date or `kite memory extend` to change it.
- [Attach existing memory](docs/agent-memory.md#attach-existing-memory) with `kite memory attach PATH`. Attached notes are read-only and follow the same policy and grants. Use [query plans](docs/agent-memory.md#query-with-a-plan) to filter, rank and count visible notes locally. Local reads have a [10-second deadline](docs/agent-memory.md#read-time-limits).

### In the conversation

- [Claude Code](plugins/kite/README.md) shows returned notes under the tool call. Held notes show a mask and class. Hover to see the writer or attachment name. When the plugin can identify an access question, it can show the reason, the classes still awaiting approval and previously disclosed writers. The terminal uses one line.
- [Codex](plugins/kite-codex/README.md) can show a one-line notice for local memory calls with trusted hooks. It gives high-risk titles priority and counts held notes by class, even without hook storage. Long lists show how many classes were omitted.
- Type `/kite codex` in Claude Code to [continue in Codex](docs/handoff.md). Use `/kite continue THREAD` to bring a conversation back. KITE waits for recent reads, asks about flagged items and stops if the check is incomplete. Codex imports the original transcript, including any key values.

### Conversation memory

- Conversation loaders refuse governed files and point to policy-checked reads. `Memory.remember` locks the file, checks for conflicting changes and stages a verified replacement. Codebooks record their format and refuse newer versions. [Python API](docs/api.md#load)
- [Query plans](docs/research-api.md) check regular expressions and size limits before execution, including cached plans. The standalone `kite-mcp` server screens new messages and titles for secrets, refuses attached memory and defaults to a 60-second wait for recall and answer.

### Upgrading plugin word lists

Copy `~/.local/share/kite/console/rules.json` to `$KITE_HOME/rules.json` (default `~/.local/share/kite/rules.json`). If the destination exists, merge `itemLexicons` and `itemLexiconExceptions` by class. Restart Claude Code.

To check a custom Health word, run this from the repository root with Node.js 20 or later. Replace `orchidspring` with your word. Look for `Health:` in the notice.

```sh
PLUGIN_DATA= node plugins/kite-codex/dist/hook.mjs <<'JSON'
{"hook_event_name":"PostToolUse","session_id":"check","cwd":".","tool_use_id":"check",
 "tool_name":"mcp__kite_memory__recall","tool_input":{},
 "tool_response":{"notes":[{"text":"orchidspring next week"}]}}
JSON
```

## 0.2.0

### Shared agent memory

- Claude Code, Codex and the new `kite` command can share local project notes without a model or API key. Install the `mcp` extra and run `kite setup claude` or `kite setup codex` to register `kite_memory` and install its skill. Use `--print` for manual setup. [Quick start](docs/agent-memory.md#quick-start)
- Use `overview`, `recall`, `remember` and `forget` from the terminal, MCP or Python. Each connection uses its launch project. Search all projects on request, or save an everywhere preference. Results identify the writer and source project. Retries by the same agent reuse an existing note id. Read replies fit in 16,384 bytes.
- KITE Memory Policy 0.1 screens text, sources and topics. The default profile refuses secrets and holds sensitive text on reads, along with the text of notes marked `speaker: other` (`kite remember --speaker other`) as someone else's words. Customize classes, rules and alerts in `$KITE_HOME/policy.json`. Use `kite policy show`, `check`, `explain` and `test` to inspect the rules and run the shipped cases. An invalid policy stops recall and remember. Overview reports the errors and forget remains available. [Policy specification](governance/README.md)
- `kite receipts` shows completed calls, note ids and deciding rules without storing note text. Use `--project` to filter by project or `--json` for JSON lines. Forget removes a note and blocks exact and close agent rewrites using salted fingerprints. Replacing a note allows a correction to reuse its wording.
- The shared memory XML is plaintext. The legacy `kite-mcp` server and `Memory.remember` refuse governed files. Python applications can use `memoket_kite.agent` for policy-checked reads and writes and `memoket_kite.governance` for policy evaluation. [Python API](docs/api.md#shared-agent-memory)

### Plugin alerts

- The Claude Code and Codex plugins support custom classes, trusted hosts and send-alert levels. Held reads and local memory writes raise no alerts.

### Continue across agents

- `kite handoff to-codex --transcript PATH` continues a Claude Code session in Codex with Codex's own importer. `kite handoff codex-threads` lists this folder's Codex threads, and `kite handoff from-codex THREAD` prints one as a text packet for Claude Code. Before a conversation goes to the other provider, KITE shows its keys and the policy classes it touches, and you can stop. [Handoff guide](docs/handoff.md)
- The packet masks every secret, keeps each tool call as one line, leaves tool output out and keeps the newest turns within 40,000 characters. Each handoff appends ids, counts and an outcome, never text, to `$KITE_HOME/handoffs.jsonl`; `kite handoff receipts` prints them.
- `--check` on `to-codex` and `from-codex` prints only what would cross and keeps nothing. The provider for `to-codex` comes from your Codex config. `kite handoff open THREAD` opens a Codex thread again.
- `kite setup claude` and `kite setup codex` record the `kite` path in `$KITE_HOME/kite.json` so Claude Code can run it. Running setup again with the same registration refreshes the skill and `kite.json`.
- You can cancel a handoff before import. If you continue, Codex imports the original transcript in full.

### Conversation memory and benchmarks

- The optional `kite-mcp --memory PATH` server exposes `kite_remember`, `kite_recall` and `kite_answer` for a single conversation XML file, with source ids and supporting text. [MCP guide](docs/mcp.md)
- Benchmark records include per-question token costs for the answer prompt and reader calls. Evidence selection respects row and token limits and presents admitted rows in chronological order. LongMemEval can label speakers and distinguish event dates from session dates.
- The LongMemEval profile enables the deterministic `premise` and `hedge` rules. Post-processing is off by default in the LoCoMo profile. Questions declared answerable skip refusal rules. Set `KITE_POSTPROC` to an empty value to disable post-processing.
- The benchmark bindings support `ANSWERABLE_BY_CONSTRUCTION`, `SPEAKER_LABEL` and `DUAL_DATE`. The retrieval and build paths drop soft grep matching, span widening, render deduplication, the support gate, relative-date resolution and build-time coverage repair.
- Reproduction manifests fingerprint library and benchmark prompts. Runs reject untracked files, and the corpus-leak check supports `--require-corpus` for release verification.

## 0.1.0

- Simplified the application API to `Memory.load`, `remember`, `recall`, and
  `answer`; its top-level error is `KiteError`.
- Added atomic single-file session persistence and marked `Memory.remember()`
  as experimental.
- Unified `remember()` and `recall()` on `list[Fact]`; `answer()` returns text.
- Moved Codebook, query, profile, and trace APIs under `memoket_kite.research`.
- Reorganized the symbolic memory core as the installable `memoket-kite`
  distribution with the `memoket_kite` import package.
- Separated benchmark harnesses, documentation, tests, and generated artifacts.
- Added pinned-dataset reproduction, offline score verification, and GitHub
  Release packaging commands for LoCoMo and cleaned LongMemEval.
- Standardized provider configuration on `OPENAI_API_KEY` and optional
  `OPENAI_BASE_URL` without import-time environment loading.
- Added pytest regression coverage, examples, packaging metadata, and CI.
- Preserved the existing symbolic algorithms and benchmark protocols.
- Preserved live facet and typed-entity constraints while pruning dead symbolic
  values, and made equal-score evidence selection deterministic.
- Added a lazy corpus-relative specificity tiebreaker for truncating query pipes,
  so equally relevant rows prefer concrete evidence before `head` or `tail`.
- Lazily cached topic closures and candidate scores within each query execution
  to avoid repeated taxonomy traversal during ranking.
- Fingerprinted the complete compile prompt and compilation settings for plan
  caches so changed Codebook context cannot reuse a stale plan, including
  provider endpoints and entity-to-object bridges used by plan scoring; cache
  files are now published atomically.
- Counted aligned-instance mention units in LongMemEval evidence recall.
- Preserved full LongMemEval unit IDs that contain the Fact separator character.
