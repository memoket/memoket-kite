# Changelog

## 2.0.2

### Agent memory

- `remember` accepts [`sensitive`](docs/agent-memory.md#writing-notes) classes, such as `health`, for details a note only implies, and KITE adds them to those it detects. At the terminal, use `kite remember --sensitive health`. An agent can add classes to its own note by sending it again.
- `recall` and `query` return up to 20 notes by default, up from 8. `overview` adds up to 20 current preferences after the eight newest notes.
- `supersedes` can retire an `everywhere` preference saved from another project. A draft with an unavailable id now appears in `refused`.
- `may_supersede` lists up to three earlier notes with similar words and now includes their text.
- A merged note too large for one reply comes back with the newest sources that fit.
- Agents are asked to check memory before their first change or recommendation and to save what later sessions need before they finish.
- `kite setup muse --share .` keeps a file of the project notes your policy allows, for [Muse for Mac](docs/agent-memory.md#share-a-project-with-muse-on-mac) to read.
- `kite setup grok-bot` prints a read-only connector to add in [Grok Bot](docs/agent-memory.md#connect-grok-bot). Grok Bot runs it on your computer.

### Upgrading

- The next read or write upgrades the database to schema 4, which KITE 2.0.1 and earlier cannot open. Run `kite setup` again to update the agents' skill, then restart the agents.
- Archives with `sensitive` classes or history links between projects use memory format 2, which KITE 2.0.1 and earlier cannot import. Other archives keep format 1.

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
