# Changelog

## Unreleased

- `Memory.load`, the research `Codebook.load` and the internal codebook loader refuse a shared agent memory, a file whose root is marked governed by a KITE policy, on the same read that loads it. The error names `kite recall` and the `kite_memory` MCP server, which apply the policy. Conversation memory files load as before. [Python API](docs/api.md#load)
- Query plans check their `grep` and `grep_all` patterns, and `SymbolicQuery.text_pattern`, before they run. A pattern whose matching time can grow exponentially, or as a high power, with the text, through repeats, lookaheads or alternatives that match alike, counted repeats of a part that matches nothing, counted repeats over groups that run more than 16 times at one place wherever they stand, lookarounds, anchors and repeats over groups tried at every place a variable-length part can end, repeats over groups nested in a repeat, alternatives tried each time a repeat runs, a backreference, a flag turned on or off inside the pattern, a group that switches between ASCII and Unicode matching, a pattern longer than 500 characters, or plan patterns totalling more than 2000 characters raise `InvalidQueryError`; the executor and the plan compiler treat such a pattern like one that does not compile. A chain of words such as `jolene.*plan.*teach` runs as an ordered search that matches the same texts as the regular expression in bounded time. A stage whose patterns would take the plan past 2000 characters once its references are filled in is skipped, and a pattern the retrieval pipeline adds to a query is checked the same way. A cached plan that fails the check raises `PlanCacheError` at every cache lookup, the retry after a refused answer included, and is kept rather than compiled again. [Research API](docs/research-api.md)
- `Memory.remember` takes an exclusive lock in the `<file name>.kite` folder beside the memory file and reads the file again under it, so writers in several processes, and threads sharing one `Memory`, each add their session. The new file is staged and flushed in that folder, loaded back and atomically replaces the old one, keeping its permission bits and, when they give its group other access than everyone else, its group; both are set before the new file is flushed and checked before the replace, and a write that cannot keep them changes nothing. On platforms other than Windows, the folder holding the file is then flushed. The next write removes a staged copy that a killed writer left, and nothing else in the folder, and flushes the folder before it commits. The folder and its lock take the group and other write permission of the memory file; one that is a symbolic link or junction, or that belongs to an account that could not change the memory file anyway, is refused, and so is a folder another account keeps that lets more accounts change it than the memory file does. `Memory.load` resolves the memory path once, every symbolic link and `..` in it included, and writes go to that file; hard links to a memory file are not supported. If another writer changed the topics or entities, nothing is written and `StorageError` is raised after the memory is reloaded, so calling `remember` again retries. The shared agent memory uses the same lock and replace code. [Python API](docs/api.md#experimental-remember)
- Conversation codebooks carry a `format` version on the root. A file without one is format 1; a file with a newer format is refused on load and write, and appending a session records `format="1"`. [Codebook format](docs/codebook-format.md)

### Shared agent memory

- [Memory Policy 0.2](governance/README.md#evaluation-order) lets agents read their own notes in the same project. Other agents get a card for sensitive notes unless you allow access. The defaults ignore the speaker. Overrides extending `kite-default@0.1` use 0.2 and keep their rules.
- [`kite grants`](docs/agent-memory.md#grant-access-to-sensitive-notes) lists local grants. You can grant access by agent, project and class for 182 days or revoke it at a terminal. Receipts identify the grant used. `kite memory check` reports interrupted changes, which grant no access.
- Interactive terminal reads show held notes in full. Redirected reads use the `cli` rules without grants. `kite policy explain` compares reads by the writer and another agent without grants.
- [`kite secret add`](docs/agent-memory.md#keep-a-secret-in-the-system-keychain) stores a value in the macOS or Linux system keychain and a placeholder in memory. Use `kite secret list` to find missing or unindexed placeholders. Only the owner can show or remove values through the CLI.
- Project and keychain account ids use the path spelling on disk. Imports recommend copying an override only if it reproduces the exported policy.
- `recall` and `overview` count distinct ask cards in `held`. Agents can [request access](governance/README.md#access-to-held-notes) to cards marked `"requestable": true`. **Allow for this session** covers the approved classes in this project until disconnect and saves no grant. For holds without a deciding class, approval or refusal covers only the requested notes. The server remembers refusals until it exits and records requests even if no text is released.
- Session approval allows duplicate and similarity checks. It gives no permission to [forget or replace](docs/agent-memory.md#forget-and-replace). A replacement requires permission to remove every target.

- Every write keeps a copy of the memory file in `snapshots/` in its sidecar folder, up to three. A forget or replace deletes every copy, every damaged copy and any memory kept by an import before the new file is written, so forgotten text stays nowhere in the folder. It removes only files whose names KITE gives its copies, and stops before it writes when a folder it clears is a symbolic link or junction or cannot be listed, or a copy cannot be removed. A write still succeeds when its snapshot cannot be kept. [Snapshots and repair](docs/agent-memory.md#snapshots-and-repair)
- A memory file must be UTF-8 and have the structure KITE writes, with one timeline, every source line the source of exactly one note in its session and no note also listed as forgotten, and a forget checks that no forgotten note is left in the file it writes. A forget removes every topic that no remaining note uses, apart from the root topic, whatever its parents. A note with a field longer than a write allows is withheld from every read and counted by `kite memory check`. Salt checks count a fingerprint of a forgotten note's source as well as of its text.
- `kite memory repair` restores a damaged or missing memory file from its newest good snapshot. It keeps the damaged file, removes staging files, completes interrupted receipt operations, restores private permissions and recovers a matching salt when available. Repair stops if a snapshot is unreadable or uses a newer format. It never replaces a file written by a newer KITE or governed by a newer policy version. Errors on damaged files include the repair command.
- `kite memory repair --drop-fingerprints` lets writes resume after the salt was lost, by removing the fingerprints of forgotten notes. Agents can then write those texts again.
- `kite memory check` also reports the file size of a damaged file, the number of snapshots, whether one holds the current file and an import that was cut short.
- `recall`, `overview` and `kite memory review` append their receipts under the receipt log's own lock and never wait for the writer lock.
- `kite memory export PATH` writes the memory file, its salt, its receipts and the KITE folder's `policy.json` to one private `.tar.gz` file with a manifest of versions, counts, the policy fingerprint and checksums. It refuses a memory an import would refuse, and creates the file only where none exists, so it never replaces one. `--jsonl` writes every note with its full text as JSON lines. On Windows, both warn that the file takes the access rules of its folder. [Back up and move](docs/agent-memory.md#back-up-and-move)
- `kite memory import PATH` checks an export, read to the end of its gzip stream, with every part, the whole and the tags and attributes of its memory file bounded, extended tar headers refused and its memory file in UTF-8, the structure, the field limits of every note before they are indexed and the salt, and installs it into a memory without notes. `--replace` replaces a memory that has notes: it first writes, flushes and reads back the current memory as an export in its sidecar folder and records the import there, and refuses when the file or any snapshot cannot be read or was written by a newer KITE, or when no copy that can be imported again can be kept. The one exception is a damaged file without any snapshot, which is replaced and kept only as a damaged copy with its salt. The record names the export by SHA-256: an import cut short stops writes and exports until importing the same export finishes it or importing the kept copy goes back, and any other export is refused meanwhile. An import over a memory whose file already is the export replaces nothing. An import never deletes the export it reads. Only receipts are merged, by time and from their fields alone; the merged logs are written in full, and each stays staged until it is in place and matches the size and SHA-256 it was written with. A receipt log that is a link, not a regular file or a file with a second name is refused.
- `kite memory import` refuses an export made under other policy rules than the KITE folder's, says how they differ and changes nothing. `--accept-policy` reads its notes under the folder's rules; the difference is printed before anything is installed and kept in the import record.
- The import receipt records how far back the export's receipts show the use of its notes, the same over several moves, before the notes are installed, and review counts the use of imported notes from then.
- Commands KITE prints for you to run are quoted for PowerShell on Windows.
- [Note recognition](governance/README.md#context-words-in-a-note) uses values, personal cues and names to distinguish sensitive details from software terms. For example, `Kids mode` stays shared and `Kids are 4 and 7.` counts as family. A trailing period after a source path ends the sentence. The current policy also applies to existing notes.
- [Value checks](governance/README.md#values-in-a-note) recognize identity numbers, account details and pay amounts. KITE refuses original text containing [detected secrets](governance/README.md#value-secrets), including labeled credentials, card numbers, seed phrases and wallet keys, and withholds it on read. In MCP, `remember` can offer [Keep](docs/agent-memory.md#keep-a-secret-in-the-system-keychain) once per batch. It stores approved values with their line breaks in the keychain and screens each placeholder note. A successful write returns the stored note without a refusal. Separate approvals create separate items and notes.
- `python tests/governance/test_variants.py` classifies 517 examples across 17 concepts and 163 developer notes. It reports recall and the proportion of work notes shared, including misses in the totals, and fails below the required minimums.
- Policy classes accept a `context` list alongside `words` and `except`. Python and TypeScript share a fixed lowercase table. Each entry can use up to 200 UTF-16 code units. Each merged list can contain up to 1,000 entries. Run `kite policy check` after migrating an override.

## 0.2.0

### Shared agent memory

- Claude Code, Codex and the new `kite` command can share local project notes without a model or API key. Install the `mcp` extra and run `kite setup claude` or `kite setup codex` to register `kite_memory` and install its skill. Use `--print` for manual setup. [Quick start](docs/agent-memory.md#quick-start)
- Use `overview`, `recall`, `remember` and `forget` from the terminal, MCP or Python. Each connection uses its launch project. Search all projects on request, or save an everywhere preference. Results identify the writer and source project. Retries by the same agent reuse an existing note id. Read replies fit in 16,384 bytes.
- KITE Memory Policy 0.1 screens text, sources and topics. The default profile refuses secrets and holds sensitive text on reads, along with the text of notes marked `speaker: other` (`kite remember --speaker other`) as someone else's words. Customize classes, rules and alerts in `$KITE_HOME/policy.json`. Use `kite policy show`, `check`, `explain` and `test` to inspect the rules and run the shipped cases. An invalid policy stops recall and remember. Overview reports the errors and forget remains available. [Policy specification](governance/README.md)
- `kite receipts` shows completed calls, note ids and deciding rules without storing note text. Use `--project` to filter by project or `--json` for JSON lines. Forget removes a note and blocks exact and close agent rewrites using salted fingerprints. Replacing a note allows a correction to reuse its wording.
- The shared memory XML is plaintext. The legacy `kite-mcp` server and `Memory.remember` refuse governed files. Python applications can use `memoket_kite.agent` for policy-checked reads and writes and `memoket_kite.governance` for policy evaluation. [Python API](docs/api.md#shared-agent-memory)

### Memory Console

- Both Consoles apply the same policy profile and support custom classes, trusted hosts and send-alert levels. Trusted and model-provider destinations remain visible on the route map. An invalid policy file leaves the default profile and existing Console word lists in effect. Claude Code reports errors in `/kite status`, and Codex reports them in the pane.
- Both Consoles show notes from the local `kite_memory` server under **Shared memory**. Held notes show metadata and the deciding rule. Only newly stored notes appear as sends to Shared memory. Held reads and local memory writes raise no alerts.

### Continue across agents

- `kite handoff to-codex --transcript PATH` continues a Claude Code session in Codex with Codex's own importer. `kite handoff codex-threads` lists this folder's Codex threads, and `kite handoff from-codex THREAD` prints one as a text packet for Claude Code. Before a conversation goes to the other provider, KITE shows its keys and the policy classes it touches, and you can stop. [Handoff guide](docs/handoff.md)
- The packet masks every secret, keeps each tool call as one line, leaves tool output out and keeps the newest turns within 40,000 characters. Each handoff appends ids, counts and an outcome, never text, to `$KITE_HOME/handoffs.jsonl`; `kite handoff receipts` prints them.
- `--check` on `to-codex` and `from-codex` prints only what would cross and keeps nothing. The provider for `to-codex` comes from your Codex config. `kite handoff open THREAD` opens a Codex thread again.
- `kite setup claude` and `kite setup codex` record the `kite` path in `$KITE_HOME/kite.json` so the plugins can run it. Running setup again with the same registration refreshes the skill and `kite.json`.
- The Claude Code Console adds `Continue in Codex` (pane header, transcript menu, `/kite codex`) and an `In Codex` list with `Continue here`. Each press checks the whole conversation first, what you typed included. A card lists what would cross only after a press, and only when the conversation carries a key or a high or private memory, other people's words included. Policy words such as health are listed on the card but never bring it up by themselves.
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
