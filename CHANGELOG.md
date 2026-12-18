# Changelog

## Unreleased

### Agent memory

- [`kite mcp`](docs/mcp.md) supports `remember_conversation` for attached project memory. Appending requires terminal approval for that attachment and a writable codebook and directory. To enable appends on a read-only attachment, detach it and confirm a new attachment.
- [Conversation screening](docs/mcp.md#privacy-before-extraction) masks recognized values, replaces held text and filters the vocabulary before extraction. Speaker aliases survive XML reloads. Private entries include held dialogue and retained metadata. The person can list or erase them at a terminal.
- [Note recognition](governance/README.md) uses person and work context. Python and TypeScript check shared note cases. Access checks cover contributors, attached facts and their source lines.
- [Import](docs/agent-memory.md#back-up-and-move) checks revisions and contributors against local write rules even when you accept a policy mismatch. Archives include receipts and any salt and policy files. JSONL includes full text, including held notes, without read screening or receipts.
- [`kite-mcp`](docs/mcp.md#engine-evaluation) serves separate XML files for engine evaluation. Read-only startup preserves clean snapshots and reports pending recovery.

## Release notes

[2.0.0](https://github.com/memoket/memoket-kite/blob/v2.0.0/CHANGELOG.md#200) · [0.2.0](https://github.com/memoket/memoket-kite/blob/v0.2.0/CHANGELOG.md#020) · [0.1.0](https://github.com/memoket/memoket-kite/blob/v2.0.0/CHANGELOG.md#010)
