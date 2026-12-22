# Architecture

The supported agent integration starts at `kite mcp --agent NAME`.
In `cli.py`, `_mcp` binds a caller and project, then starts the stdio server
in `agent/mcp.py`. Follow a tool into `AgentMemory` in `agent/memory.py` to
see which data it can change or disclose and what goes into the receipt.

```text
host → kite mcp → arguments and consent → AgentMemory
person → kite CLI → terminal checks    → AgentMemory
  write     remember → screening → policy → SQLite edit → receipt
  read      recall   → attached XML + SQLite → policy and grants → rank visible rows → receipt
```

The caller name attributes requests. It does not authenticate a process.
`user` is reserved for the person. An agent's writes carry external trust.
`agent/hosts/project.py` tries `--project`, the variable named by `--project-env`,
then the launch folder, skipping empty or unexpanded values. Git worktrees
share the main project's identity. With `--no-project`, only preferences saved
for every project apply.

| Mode | Tools | Approvals |
| --- | --- | --- |
| `--read-only` | `overview`, `recall`, `query`, `history`, `request_access` | Session only, until disconnect. Reads still leave receipts. |
| Writable (default) | All five plus `remember`, `forget`, `remember_conversation` | Also offers saved grants for eligible class holds. |

## Follow a write

1. **Decode and ask.** Follow `remember` through tool `Note` → `NoteInput` →
   `ScreenedNote` → stored `Note`. An optional keychain offer screens the inputs
   separately. `agent/questions.py` ties a pending answer to the session, inputs
   and expiry. On approval the server rechecks the offer and screens the
   substituted placeholders under the current policy.
2. **Screen the batch.** `AgentMemory._remember` creates the receipt and a
   `Batch`. `agent/operations/screening.py` normalizes fields, checks links,
   validates declarations and recognizes classes in text, topics and sources.
   Even a rejected draft can identify a secret copied elsewhere. If no draft
   passes validation, the service records the result without opening an edit.
3. **Resolve and commit.** Under the writer lock, `Batch.apply` in
   `agent/operations/writes.py` checks current notes, contributors, retries,
   replacements and prior erasure. A matching retry can reuse an existing ID
   despite a forgotten-write refusal. Adding declarations requires the stored
   contribution to pass all write rules with the merged classes.
   In the same module, `commit_batch` commits
   the edit and calls `_account` before releasing the lock. Ordinary batches also
   call `access/secret_offers.py` through `secret_offers.detect`. Only approved
   values go to `secret_offers.commit`. A receipt failure after a change raises
   `CommittedError` so the server avoids a second refusal record.
4. **Locate the data.** `agent/storage/store.py` validates and commits SQLite
   changes, publishes staged files and attempts backup. A legacy `--memory`
   path ending in `.xml` can select a sibling database for migration. Governed
   XML represents SQLite rows for validation and interchange. Its format marker
   has its own version, independent of the policy profile.

**Conversation writes** append a session to a project's attached engine XML.
`AgentMemory.remember_conversation` holds the notes edit and locks the registry,
attachment and codebook while it computes visibility and publishes the session.
`mcp/conversation.py` screens the dialogue and vocabulary before extraction,
checks the facts and capacity, then rechecks the attachment and policy before
commit. The private SQLite transaction starts before screening. Its commit
determines which XML generation and receipt survive an interruption.
`agent/storage/publication.py` handles recovery under the codebook lock. See the
[screening and rollback contract](mcp.md#privacy-before-extraction).
Individual attached rows remain read-only for `remember` and `forget`.

## Follow a read

1. **Budget the call.** `agent/mcp.py` starts the deadline before waiting for
   the service. Queue time, file locks, SQL waits and search share the budget
   from `agent/deadline.py`.
2. **Combine the stores.** `AgentMemory._view` takes attachments first, then
   SQLite, and restricts project reach. `agent/attached.py` owns the registry,
   recovery markers, stable keys and capacity. `agent/attached_rows.py` maps
   engine records to notes and time metadata. Each ID is the attachment name,
   `.~` and 16 keyed hex digits. The attachment is the writer, with user origin,
   other speaker and external trust.
3. **Decide before search.** SQLite stores each writer's declarations.
   `agent/access/reader.py` combines them with classes recognized under the
   current policy. It checks each contributor's trust and permissions, expiry
   and project crossing.
   `agent/read_cache.py` invalidates recognition on policy change and evicts
   changed rows. Eligible same-project holds can be released by a grant or
   session approval. The service rechecks the request before releasing text.
4. **Search visible fields.** `agent/operations/recall.py` ranks shared rows
   and limited summaries locally. `plan.py` runs structured queries on that
   view. History includes expired revisions and links only visible rows.
5. **Account for disclosure.** `AgentMemory._read` records completion or a
   single stopped receipt instead of partial results. Aggregates record rules
   without individual note IDs. Early validation can precede accounting. The
   transport explicitly receipts selected refusals.

## Choose the boundary

| Caller | Store | Policy | Receipt |
| --- | --- | --- | --- |
| Agent via [local MCP](mcp.md) | SQLite and project attachments | Bound caller | Memory log |
| `kite recall release` with terminal input and output | Same | Person can see summaries in full | Memory log |
| `kite recall release \| cat` | Same | Read rules for `cli` | Memory log |
| Python [`open_memory`](api.md#shared-agent-memory) | Same | Supplied caller and interactivity | Memory log |
| Python `Memory` | Engine XML | Direct provider input, no agent checks | No agent receipt |
| Standalone XML [`kite-mcp`](mcp.md#engine-evaluation) for evaluation | Separate engine XML | Screened writes, independent reads | Memory log for writes by `kite-mcp` |

The evaluation server refuses agent databases, governed XML and attachments.
File permissions and the host sandbox control access outside KITE.

### When policy.json is invalid

| Operation | Result and CLI status where applicable | Accounting |
| --- | --- | --- |
| Recall, history, remember | Policy error, CLI exits 1 | No CLI receipt. MCP records a remember refusal. |
| Query, eligible access request, configured conversation write | Tool error | Access and conversation refusals are recorded. |
| Overview | Empty notes with notice, CLI exits 0 and warns in text mode | Overview receipt |
| Forget | Reachable removal or contributor withdrawal can proceed. CLI exits 0 on success. | Forget receipt |
| Policy check | Errors and count, exit 1 | None |
| Policy show or explain | Warn and use defaults, exit 0 | None |
| Handoff screening | Python warns and uses defaults. The Claude plugin uses the default labels for an invalid override. | Separate handoff log for transfers |

### Vocabulary and ownership

- A **host definition** in `agent/hosts/catalog.py` describes installation.
  `kite setup` preflights a command or configuration edit and installs host
  instructions where supported. A **caller** is the principal at runtime.
- A **note kind** such as `fact` describes a KITE note. **Policy inputs**
  (`NoteFacts`) describe a decision. The immutable public **Fact** belongs
  to the engine. The repository's `governance/` holds policy sources and
  generates copies. Python `governance/policy.py` evaluates access.
- `agent/operations/health.py` and `recovery.py` coordinate storage checks,
  access state and recovery. A **restore archive** includes receipts and any
  salt and policy files. A JSONL **note export** includes held text without
  read screening or receipts. Grants and secret names have local indexes
  and recovery locks. Secret values stay in the OS keychain.
- [Plugins](../plugins/README.md) display `kite_memory` results as cards in
  Claude Code and one-line notices for eligible calls in Codex. The memory server decides
  access. Only a person can start a [handoff](handoff.md) in Claude Code.
  `handoff/server.py` is a Codex app-server client. `handoffs.jsonl` is
  separate from memory receipts.
- `_platform.py`, `_durable.py`, `_process.py` and `_terminal.py` provide shared
  file, process and terminal support.

## Engine walkthrough

The [engine example](../examples/remember_and_recall.py) uses the Python
`Memory` facade. Its extraction and answer path is

```text
conversation episode
→ structured Facts
→ XML symbolic memory representation
→ symbolic retrieval
→ Facts
→ evidence-backed answer
```

### Engine modules

- `memoket_kite.memory`: stable `Memory` facade for loading, remembering,
  recalling, and answering.
- `memoket_kite.remember`: message validation and session-to-Fact extraction.
- `memoket_kite.defaults`: the built-in profile for the standard Memory workflow.
- `memoket_kite.prompts`: internal prompt templates grouped by extraction,
  recall, answer, and build-time instance-alignment responsibilities.
- `memoket_kite.storage`: XML loading and locked, atomic session persistence.
- `memoket_kite.fact`: the single read-only public Fact returned by Memory.
- `memoket_kite.research`: Codebook/query/profile/trace APIs for experiments.
- `memoket_kite.core.vocab`: controlled topic DAG, entity registry,
  aliases, and vocabulary maintenance.
- `memoket_kite.core.algebra`: codebook store, posting indexes, query plans,
  deterministic execution, ranking, relaxation, and traces. Its mutable
  `FactRecord` is an internal storage representation, distinct from public
  `Fact`.
- `memoket_kite.pipeline.extract`: Fact extraction, controlled-vocabulary
  normalization, XML writing, vocabulary consolidation, and optional
  completed-Codebook instance alignment.
- `memoket_kite.pipeline.compile_plan`: natural-language question to symbolic
  retrieval plan.
- `memoket_kite.pipeline.retrieve`: plan normalization, symbolic execution,
  lexical retrieval, and evidence-row selection.
- `memoket_kite.pipeline.answer`: evidence packing, answer generation, support
  checking, and bounded recovery.
- `memoket_kite.pipeline.patterns`: question and answer predicates shared by
  retrieval, answering, and post-processing.
- `memoket_kite.pipeline.verdicts`: the premise gate, a deterministic judgement
  about whether a question names anything memory has seen.
- `memoket_kite.pipeline.render`: how a stored line becomes a line of evidence
  a reader can attribute to a speaker.
- `memoket_kite.pipeline.postproc`: deterministic answer rewrites, declared by
  the caller and applied with no model calls. None are enabled by default.
- `memoket_kite.pipeline.ledger`: per-question accounting of every contributor
  to the answer prompt; observation-only.
- `memoket_kite.providers.llm`: OpenAI-compatible HTTP model boundary.

Complex dataclasses remain next to the algorithms that own their invariants.

## Benchmark boundary

Each benchmark owns a dataset adapter and a frozen profile. Adapters normalize
source data into the session dictionary consumed by `extract_facts`; profiles
carry domain vocabulary, prompts, and explicit pipeline settings.

Generated state never belongs beside source code. Paths are centralized in
`benchmarks.common.paths` and default to `artifacts/`. Each benchmark exposes
direct `build`, `evaluate`, and `score` modules; `protocol.py` contains judging
prompts and deterministic metrics.

## Prompt boundary

The standard `Memory` workflow draws reusable prompt templates from
`memoket_kite.prompts`. Extraction (including topic/entity consolidation),
recall-plan compilation, answer generation, and instance-alignment templates
are separate from their execution code. Frozen
benchmark prompts remain in benchmark profiles because they are part of each
benchmark's reproducibility contract.

## Optional Codebook finalization

LongMemEval opts into two completed-Codebook stages after all conversation
episodes have been extracted and topic/entity consolidation is complete.
Instance alignment groups repeated Fact mentions that identify the same
real-world item or event and stores an `<instances>` registry. Topic refinement
then assigns Facts against the completed taxonomy while preserving root
ancestors. Both run uniformly during an atomic build, not after retrieval.
LoCoMo enables neither stage.

## Stability

`memoket_kite.__init__` exports `Memory`, `Fact`, `Answer`, `KiteError`, its
four public error subclasses, and the package version. Users instantiate
`Memory`; `Fact` and `Answer` are its read-only returned values.
`memoket_kite.research`, `core`, `pipeline`, and `providers` may evolve
independently of the public facade.
