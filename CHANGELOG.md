# Changelog

## 2.0.1

### Agent memory

- [`kite mcp`](docs/mcp.md) supports `remember_conversation` for attached project memory. Appending requires terminal approval for that attachment and a writable codebook and directory. To enable appends on a read-only attachment, detach it and confirm a new attachment.
- [Conversation screening](docs/mcp.md#privacy-before-extraction) masks recognized values, replaces held text and filters the vocabulary before extraction. KITE checks extracted facts before saving them. Speaker aliases survive XML reloads. The person can list or erase private dialogue and metadata at a terminal. KITE recovers interrupted appends and deletions.
- [Note recognition](governance/README.md) uses personal and work context. Python and TypeScript check shared recognition cases. Access checks cover contributors, attached facts and their source lines. Agents cannot request access to expired or superseded notes.
- [Import](docs/agent-memory.md#back-up-and-move) checks revisions and contributors against local write rules even when you accept a policy mismatch. Archives include receipts and any salt and policy files. JSONL includes full text, including held notes, without read screening or receipts.
- [`kite-mcp`](docs/mcp.md#engine-evaluation) serves separate XML files for engine evaluation. Read-only startup preserves clean snapshots and reports pending recovery.

### Plugins and handoff

- The [Claude Code plugin](plugins/kite/README.md#masking-tool-output) masks recognized secrets in tool output before the model reads it. Masking is on by default. You can turn it off in plugin settings. If KITE cannot safely check a result, it withholds it. Codex cannot mask tool output.
- [Claude Code write cards](plugins/kite/README.md#writing-shared-memory) show a short title for each stored note followed by its status (`new`, `already stored`, `merged` or `superseded`). Refused drafts show only a reason. [Codex](plugins/kite-codex/README.md) summarizes each write in one notice. Conversation writes and removals show counts only.
- Both plugins retire general read and send alerts. They share a parser for memory results and no longer load custom word lists from `rules.json`. Codex uses one `PostToolUse` hook. Review and trust it after upgrading.
- Before [handoff to Codex](docs/handoff.md), the plugin waits for recent KITE memory reads during a 20-second transcript check. Each CLI process has a separate 120-second limit. An incomplete check stops the transfer in either direction.

### Development

- The [architecture guide](docs/architecture.md) traces reads and writes from agent calls to storage and receipts. Separate modules now handle consent, read deadlines, attachment rows, memory checks and recovery. The agent and plugin test suites each reuse common fixtures and helpers.

## 2.0.0

- Memory Policy 0.2 introduced same-project reads of an agent's own notes, requests for access to held notes, session approvals and saved grants. Approved secret values stay in the system keychain.
- Shared agent memory moved to SQLite with XML migration, snapshots, repair and portable archives. KITE added revision history, expiry, fingerprint pruning, read-only attachments and local query plans.
- Claude Code showed returned notes under the tool call and explained matching access requests. Codex summarized local memory reads in a single line. Handoff commands let users continue conversations in either direction.
- Conversation writes gained file locking and conflict checks. The standalone `kite-mcp` server added screening for recognized secrets and a default timeout for recall and answer.

## Archived release notes

[2.0.0](https://github.com/memoket/memoket-kite/blob/v2.0.0/CHANGELOG.md#200) · [0.2.0](https://github.com/memoket/memoket-kite/blob/v0.2.0/CHANGELOG.md#020) · [0.1.0](https://github.com/memoket/memoket-kite/blob/v2.0.0/CHANGELOG.md#010)
