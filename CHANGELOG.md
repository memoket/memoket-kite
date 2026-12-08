# Changelog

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
