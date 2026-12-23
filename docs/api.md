# Memory API

`Memory` is the Python library for developers using KITE in their own code.
It extracts facts from conversations, searches XML and returns `Fact` and
`Answer` objects. Direct calls bypass agent policy checks and the attachment
registry. `Memory.remember` sends the supplied conversation to the configured
provider without screening it.

Connect agents through [`kite setup` and `kite mcp`](mcp.md). The local server
identifies the agent and applies the same rules to note and conversation writes
and to reads. Keep the Python library out of agent configurations.

```python
from memoket_kite import Memory

memory = Memory.load("memory.xml")
memory.remember(
    [
        {"role": "alice", "content": "I enjoy trail running."},
        {"role": "bob", "content": "Alice has a race in October."},
    ],
    session_id="july-chat",
    date="2026-07-29",
    title="July catch-up",
)

facts = memory.recall("What does Alice enjoy?")
for fact in facts:
    print(fact.content)
    print(fact.topics)
    for source in fact.sources:
        print(source["role"], source["content"])

result = memory.answer_with_evidence("What does Alice enjoy?")
print(result.text)
print(result.citations)
```

## Load

`Memory.load(source)` loads one XML file or a sequence of XML shards. Advanced
callers may override `model`, `answer_model`, and `reference_date` as
keyword-only parameters. Loading XML is offline; provider configuration is
checked when an operation needs an LLM. A shared agent memory, whose root is
marked governed by a KITE policy, raises `StorageError`; see
[Shared agent memory](#shared-agent-memory).

## Experimental remember

`remember(messages, *, session_id=None, date=None, title=None,
include_facets=True)` accepts a non-empty sequence of
`{ "role": ..., "content": ... }` mappings or `(role, content)` tuples. The
default extraction prompt returns each Fact together with its object, place,
event, and duration facets in the same model call. It returns the extracted
`list[Fact]` and atomically updates one XML artifact.

These facets are persisted in the existing XML facet attributes and are
available on returned Facts through `fact.metadata["objects"]`,
`fact.metadata["places"]`, `fact.metadata["events"]`, and
`fact.metadata["duration"]`.

Set `include_facets=False` to run facet-free extraction for ablation. In that
mode the prompt does not request facet fields and any unexpected facet fields
in the model response are discarded. `remember()` writes to a memory loaded
from exactly one XML file.

Each write takes an exclusive lock in a folder beside the file, named after
the full filename plus `.kite`, and reads the file again under it, so writers
in several processes, and threads that share one `Memory`, each add their
session. The new file is staged and flushed in that folder, loaded back, and
then atomically replaces the old one. On platforms other than Windows, the
folder holding the file is flushed too.

The new file keeps the permission bits of the old one and, when they give its
group other access than everyone else, its group. Both are set before the new
file is flushed and checked before it replaces the old one; if the writer
cannot read them from the old file or give them to the new one, nothing is
written and `StorageError` is raised. The file then
belongs to the account that wrote it, and access control lists and extended
attributes are not carried over. The folder and its lock take the group and other write
permission of the memory file, so each account that can write the file can
also take the lock. A folder open to its group keeps the set-group-ID bit it
inherited. When the writer owns the folder or the lock, it gives them the
file's group and those permissions, and stops before writing if it cannot. A
folder or lock is refused when it belongs to an account that could not change
the memory file anyway: one other than the writer, the owner of the file or of
the folder holding it, and the accounts the file's group or other write
permission lets write it. A folder that another account keeps is also refused
when it lets more accounts change it than the memory file does, or a group
other than the file's.

From that folder, a write removes only the staged copies KITE names
`staging-` plus eight letters, digits or underscores plus `.xml`, and then
flushes the folder; if the folder cannot be listed or flushed, the write stops
first. A folder or lock that is a symbolic link or junction is refused.
`Memory.load` resolves each path once, every symbolic link and `..` in it
included, and writes go to that file, so every name for the file shares one
lock. Hard links to a memory file are not supported: each name has its own
lock, and a write replaces only the name it was given. On Windows, a write
waits about a second for another program that has the file open and then
raises `StorageError` with the file unchanged, and a read-only memory file is
refused before anything is staged.

If another writer changed the topics or entities after this memory was
loaded, `remember()` writes nothing and raises `StorageError`. It reloads the
memory first, so calling it again retries against the current file.


## Recall

`recall(query, *, limit=10)` returns `list[Fact]`. A Fact exposes its structured
kind, subject, topics, entities, event/source times, confidence, and supporting
utterances. Sources are read-only mappings with `id`, `role`, `content`, and
`date`.

Only facts are returned. Retrieval may also surface raw conversation lines and
session records; those are not facts and are never dressed up as one; they
stay visible as each fact's `sources`. Query plans and execution traces remain
available only through the research API.

## Answer

`answer(question, *, limit=10)` returns a string.

`answer_with_evidence(question, *, limit=10)` returns an `Answer`: the same
text, plus `evidence` (the recalled `Fact`s the reader was shown) and
`citations` (the provenance IDs the reader cited). An ID can name a Fact, a raw
conversation line, or a deduplicated instance that was rendered in the bounded
evidence pack. Raw lines and instances do not appear in the Fact-only
`evidence` tuple. Evidence is the retrieved basis for the answer, not a proof
of it: the reader chose its words, and the evidence shows what it saw.

## Errors

Catch `KiteError` to handle any library error. To distinguish failures, catch
`ConfigurationError`, `StorageError`, `ProviderError` or `QueryError`.

## Shared agent memory

`memoket_kite.agent` implements the local memory used by the `kite` command
and its MCP server. Note operations run locally without a model. The
server's `remember_conversation` tool uses a provider to extract facts
from screened conversations. See [Shared agent memory](agent-memory.md)
for storage and access rules. This example uses the terminal user's identity.

```python
from memoket_kite.agent import PERSON, NoteInput, open_memory

memory = open_memory(PERSON)
memory.remember([NoteInput("Releases are cut from main on Thursdays.", kind="decision")])
memory.recall("release day")
```

`open_memory(caller, *, memory=None, home=None, project=None, project_env=None,
no_project=False, interactive=False)` returns an `AgentMemory` for one caller.
It selects the project folder from `project`, then the variable named by
`project_env`, then the current working directory. KITE skips empty or
unexpanded `${...}` values. With `no_project=True`, only preferences saved
for every project apply.

The database location defaults to `$KITE_MEMORY` or
`$KITE_HOME/memory/agents.sqlite3`. A relative `$KITE_HOME` raises `ConfigurationError`.
Use `path` and `receipts_path` on the returned memory to find the database
and receipt log. An existing `.xml` path selects the corresponding SQLite
database and [migrates the XML](agent-memory.md#migration-from-xml).
Grants and the index of secret names stay in local database tables.
Archives include placeholders and receipts but omit both tables. Salt and
policy files are optional. JSONL contains full note text, including held
notes, `primary_id` and each contributor's `sensitive` list, without read screening or receipts.

- `Caller.agent(name)` uses an agent identity. `PERSON` uses the identity of the terminal user.
  For `PERSON`, the CLI sets `interactive=True` when both input and output
  are terminals. This lets `recall`, `overview`, `history` and `review` show held notes
  under `kite.read.person`. Otherwise, reads use `cli` without grants.
  `AgentMemory` trusts this flag and ignores it for agent callers.
- Pass a sequence of 1 to 20 `NoteInput` objects to `remember(notes)`. Each stores one idea.
  Optional fields are `kind`, `topics`, `source`, `scope`, `speaker`, `valid_until`,
  `supersedes`, `replaces` and `sensitive`. Use `sensitive=["health"]` to mark
  [what a note implies](agent-memory.md#writing-notes). Use
  `supersedes=[note_id]` to keep an earlier decision in history.
  The `replaces` field requests permanent removal.
- `overview()`, `recall(query, *, all_projects=False, limit=20)`,
  `query(plan)`, `history(note_id, *, all_projects=False)`, `remember(notes)` and
  `forget(ids, *, reason="unspecified", chain=False)` return the dictionaries in the
  [tool guide](agent-memory.md#memory-tools). A note that exceeds its limits receives an
  individual refusal with code `invalid`. Secret refusals include a `notice` pointing
  the owner to [`kite secret add`](agent-memory.md#keep-a-secret-in-the-system-keychain).
  The memory stores only a screened placeholder for a keychain item.
- The `AgentMemory` constructor accepts `query_seconds` (default 10) for
  [local read deadlines](agent-memory.md#read-time-limits). Exceeding the limit
  raises `memoket_kite.agent.notes.QueryTimeout`, a subclass of `KiteError`.
- For `query(plan)`, pass the inner [plan dictionary](agent-memory.md#query-with-a-plan)
  directly, for example `memory.query({"where": {"classes": ["health"]}, "select": "count"})`.
- With `PERSON`, use `extend(note_id, valid_until)` to extend the last day a dated
  note applies. Use YYYY-MM-DD in UTC.
- `review(*, all_projects=False)` lists notes due for review, `projects()` lists the
  projects that have notes, and `move_project(project_id)` moves a project's notes to the
  bound project. See [Keep the memory healthy](agent-memory.md#keep-the-memory-healthy).
  `memoket_kite.agent.check_memory(memory=None, home=None)` returns the report
  of `kite memory check` without changing anything.
  `memoket_kite.agent.repair_memory(memory=None, home=None, *,
  drop_fingerprints=False)` runs `kite memory repair` and returns what it restored and
  tidied. See [Snapshots and repair](agent-memory.md#snapshots-and-repair).
  The CLI uses `memoket_kite.agent.operations.recovery` for
  [fingerprint pruning](agent-memory.md#prune-fingerprints) with
  `prune_fingerprints(memory=None, home=None, *, every_days=None)`.
  The same module handles exports and imports with
  `export_memory(target, memory=None, home=None)`, `export_notes(target, memory=None,
  home=None)` and `import_memory(source, memory=None, home=None, *, replace=False,
  accept_policy=False, warn=None)`. `warn`, when given, is called with the policy difference that
  `accept_policy` accepts. This flag covers only a policy mismatch. Local write
  checks still apply before installation. See
  [Back up and move](agent-memory.md#back-up-and-move).
- `NoteError` reports invalid call arguments or a missing project for a project write.
  `PolicyFileError` reports a policy that prevents recall, query, history, `remember`
  or a configured `remember_conversation` call. Both errors derive from `KiteError`.


`Memory.load` raises `StorageError` for governed XML. To apply the read
policy to these notes, use the shared memory API,
`kite recall` or the `kite_memory` MCP server. `Memory.governed` is therefore
false for every loaded memory.

## Memory policy

Use `memoket_kite.governance` to evaluate a policy without opening the shared memory.
The base module uses the Python standard library. Note recognition can also use the optional [local semantic classifier](semantic-recognition.md).

```python
from memoket_kite.governance import NoteFacts, Request, load_policy, recognize

policy, errors = load_policy()
if errors:
    raise ValueError("\n".join(map(str, errors)))
found = recognize("Salary review moved to Friday", policy, mode="note")
note = NoteFacts(
    found.classes, place="same-project", speaker="agent", origin="agent", trust="external"
)
decision = policy.decide_read(note, Request("codex"))
```

- `load_policy(home=None)` returns a `Policy` and a tuple of `PolicyError` objects.
  Each error has a JSON `path` and a `message`. A missing override selects the shipped
  `kite-default@0.2` profile. Overrides extending `kite-default@0.1` also use
  0.2. KITE checks invariants, then your rules, then defaults. An invalid
  override returns the shipped profile with errors. Check them before use.
- `recognize(text, policy, mode="content", talk=False)` returns a `Recognition` with
  `classes` and `matched` terms. Use `mode="note"` for note text, `"label"` for
  titles and `"content"` for longer text. Set `talk=True` for dialogue.
  In note mode, [context words](../governance/README.md#context-words-in-a-note)
  such as `invoice` can indicate sensitive data. KITE considers values,
  personal cues, names and nearby software terms.
  In note mode, `rule_classes` lists deterministic labels, `semantic.labels` lists
  additions, and `classes` is their union. `semantic.status` and `semantic.version`
  report availability and the pinned model version. Use `use_semantic=False` for deterministic evaluation.
- `Policy.decide_read(note, request)` and `Policy.decide_write(note, request)` take
  `NoteFacts` and a `Request`. Use `Request(agent, crossing=True)` for a read across
  all projects. The returned `Decision` names the `action` and `rule`. A held note
  has action `summary`. Its `asked` flag is true if an `ask` rule produced that action.
  Pass the writer as `NoteFacts(..., by="codex")`. The `own` condition requires
  origin `agent` and a writer matching the requester. By default an agent can
  read its own contribution in the same project regardless of `speaker`.
  `AgentMemory` checks each contributor. A `never` rule blocks reads and new
  writes without deleting stored notes.
- `Policy.decide_read` evaluates rules alone. For an `ask`, `AgentMemory` checks
  [access grants](agent-memory.md#grant-access-to-sensitive-notes). One live
  grant for the agent and project must cover every class in `Decision.decided_by`,
  including the deciding classes of all contributions to a merged note.
  KITE records the grant id and `kite.read.granted` on disclosure.
  An unresolved `ask` marks the card with `"held": "ask"`. An explicit `summary`
  leaves the card unmarked.
  Only cards with `"requestable": true` qualify for MCP access requests.
- **Allow for this session** (`kite.read.once`) gives the agent read-only access
  to the approved classes in this project until disconnect. With no deciding
  class, it covers only the requested notes. Session approval also covers
  similarity checks and [retries that match another writer's
  note](agent-memory.md#writing-notes). Merging, superseding, forgetting and
  replacing require separate authority.
  Session approval saves no grant.
  Grants last 182 days and stay on the local machine across exports and imports.
