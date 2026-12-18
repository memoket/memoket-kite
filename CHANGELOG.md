# Changelog

## Unreleased

- `Memory.load`, the research `Codebook.load` and the internal codebook loader refuse a shared agent memory, a file whose root is marked governed by a KITE policy, on the same read that loads it. The error names `kite recall` and the `kite_memory` MCP server, which apply the policy. Conversation memory files load as before. [Python API](docs/api.md#load)
- Query plans check their `grep` and `grep_all` patterns, and `SymbolicQuery.text_pattern`, before they run. A pattern whose matching time can grow exponentially, or as a high power, with the text, through repeats, lookaheads or alternatives that match alike, counted repeats of a part that matches nothing, counted repeats over groups that run more than 16 times at one place wherever they stand, lookarounds, anchors and repeats over groups tried at every place a variable-length part can end, repeats over groups nested in a repeat, alternatives tried each time a repeat runs, a backreference, a flag turned on or off inside the pattern, a group that switches between ASCII and Unicode matching, a pattern longer than 500 characters, or plan patterns totalling more than 2000 characters raise `InvalidQueryError`; the executor and the plan compiler treat such a pattern like one that does not compile. A chain of words such as `jolene.*plan.*teach` runs as an ordered search that matches the same texts as the regular expression in bounded time. A stage whose patterns would take the plan past 2000 characters once its references are filled in is skipped, and a pattern the retrieval pipeline adds to a query is checked the same way. A cached plan that fails the check raises `PlanCacheError` at every cache lookup, the retry after a refused answer included, and is kept rather than compiled again. [Research API](docs/research-api.md)
- `Memory.remember` takes a lock in the sidecar folder beside each conversation file, reloads the file and stages a verified replacement. It preserves permissions and group access, rejects unsafe locks and cleans up interrupted writes. If another writer changed topics or entities, retry after `StorageError`. `Memory.load` resolves symbolic links once. Hard links are unsupported. [Python API](docs/api.md#experimental-remember)
- Conversation codebooks carry a `format` version on the root. A file without one is format 1; a file with a newer format is refused on load and write, and appending a session records `format="1"`. [Codebook format](docs/codebook-format.md)

### Shared agent memory

- Local reads check a [10-second deadline](docs/agent-memory.md#read-time-limits). The standalone `kite-mcp` server waits up to 60 seconds for recall and answer by default. Set `--timeout` to change the wait.
- `remember` can suggest earlier notes a short update may replace. Check `may_supersede` before linking a revision.
- [Query with a plan](docs/agent-memory.md#query-with-a-plan) to filter, rank and count visible notes locally. Agents can list available values without reading held content.
- [Attach existing memory](docs/agent-memory.md#attach-existing-memory) with `kite memory attach PATH`. Agents read its notes under the same policy and class grants as agent notes. Notes from attached memory are read-only. The standalone `kite-mcp` server refuses attached files and screens new messages and titles for secrets before calling the provider.
- [Change a decision](docs/agent-memory.md#change-a-decision) with `kite remember --supersedes ID`. Recall and overview show the latest decision. `kite history ID` and MCP `history` apply the current read rules to each revision. Use `kite forget ID --chain` to remove linked notes you have permission to erase.
- Set the last valid day in UTC with `--valid-until YYYY-MM-DD`. Recall and overview count expired notes separately. Use `kite memory check` to find them and `kite memory extend` to change the end date.
- Agents can add sources to a shared note. KITE checks each source and the combined classes, so one sensitive source can hold the entire note. The prompt names all deciding classes. If any source requires approval for that revision, a class grant cannot release it. Agents can withdraw their own contributions. The person can remove all sources.
- [Memory Policy 0.2](governance/README.md#evaluation-order) lets agents read their own notes in the same project. The defaults ignore the speaker. Overrides extending `kite-default@0.1` keep their rules.
- [Recognition](governance/README.md#values-in-a-note) checks values, names and context to distinguish sensitive details from software terms. Python and TypeScript share the same lowercase table and support `context` in policy classes.
- Agents can [request access](governance/README.md#access-to-held-notes) to cards marked `"requestable": true`. **Allow for this session** covers reads, same-source retries and similarity checks until disconnect. It cannot authorize merging, superseding, replacing or forgetting.
- [Grants](docs/agent-memory.md#grant-access-to-sensitive-notes) last 182 days. One grant must cover every deciding class for the agent and project, including all contributions to a merged note. Receipts identify the grant used. Interrupted changes give no access.
- Interactive terminal reads show held notes in full. Redirected reads use the `cli` rules without grants. `kite policy explain` compares reads by the writer and another agent without grants.
- [Keychain storage](docs/agent-memory.md#keep-a-secret-in-the-system-keychain) keeps approved secret values on macOS, Linux and Windows. KITE screens a placeholder for each value and refuses the original text. Use `kite secret list` to find missing or unindexed placeholders.
- Each new keychain item has its own account. `kite memory check` reports interrupted writes and removals. Repair verifies the account and exact value fingerprint before deleting an item.
- [SQLite storage](docs/agent-memory.md#storage-and-access) keeps notes, history, projects, forgotten fingerprints, grants and secret names in `agents.sqlite3`. Readers see committed data during writes. Receipts have their own log and lock. [Code layout](docs/agent-memory.md#code-layout)
- KITE [migrates](docs/agent-memory.md#migration-from-xml) XML, grants and each memory's keychain names, records migration receipts and keeps private backups. Damaged or conflicting indexes block writes and leave notes readable. `--memory` and `KITE_MEMORY` accept both XML and SQLite paths.
- [Windows](docs/agent-memory.md#windows) uses owner-only file permissions for shared memory and exports. Setup finds `kite.exe`, supports Windows paths and quotes commands for PowerShell.
- Writes check SQLite integrity, references, grants, secret names and whether the generated codebook will load. KITE keeps up to three private [snapshots](docs/agent-memory.md#snapshots-and-repair). Repair restores the newest valid snapshot, fixes permissions and recreates a missing current snapshot. If only access rows are damaged, repair keeps the live notes and restores the affected tables.
- [Forget and replace](docs/agent-memory.md#forget-and-replace) clear old snapshots, the recorded XML backup, damaged copies and archives kept by imports. If a reader delays truncating the write-ahead log, the next write, import or repair retries.
- [Exports](docs/agent-memory.md#back-up-and-move) include revisions, end dates, sources, salt, receipts and policy. Grants and the secret name index stay local. Import accepts KITE 0.2 archives and checks policy, scope, history links and forgotten text. An interrupted replacement can resume from the same archive or restore the saved copy.
- Review flags unused notes only after a full interval of continuous receipts. Set `KITE_UNUSED_DAYS` to change the 90-day default.
- Repair and [pruning](docs/agent-memory.md#prune-fingerprints) can retire close-rewrite fingerprints after 365 days when erasure is complete and managed copies are safe. KITE keeps exact digests and forgotten ids. To schedule checks, use `kite memory prune --every-days N`.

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
