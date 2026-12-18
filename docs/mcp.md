# Local MCP for agents

`kite mcp` is the supported agent integration. Each local server process
binds an agent name and a project.
The name attributes calls for policy and receipts. It does not authenticate
a process. File permissions and host isolation protect the underlying files.
See [the write and read paths](architecture.md) for the service boundaries.

## Connect an agent

Install the MCP extra with Python 3.10 or later. Run `kite setup` to connect
detected agents, or name the ones you want. For Claude Code alone, run

```bash
python -m pip install "memoket-kite[mcp]"
kite setup claude
```

Restart Claude Code and look for `kite_memory` in its MCP settings. Gemini CLI
uses `kite-memory`. Setup can refresh the skill and `kite.json` and remove an
unmodified duplicate Codex skill even when the registration matches. Run
`kite setup claude --print` to preview the registration. See the
[setup guide](agent-memory.md#quick-start) for other supported hosts.

For a custom host, configure its local stdio command as
`kite mcp --agent NAME`. Give each agent its own name. The server uses its
launch folder as the project unless you supply `--project DIR` or
`--project-env VARIABLE`. For example, a host that launches outside the
project can run

```bash
kite mcp --agent editor --project /path/to/project
```

Use `overview` to check the project and its attachments. Use `recall`,
`query` and `history` to read notes and attached facts. KITE records note classes at write time and evaluates
the current policy before search. A held note can appear as a card. With `request_access`,
the agent can ask the person for eligible current notes in this project.
Expired and superseded notes are ineligible.

The writable server also offers `remember` for notes, `forget` for eligible
note ids and `remember_conversation` for conversations. Add `--read-only` to
omit all three and limit approvals to the session. See the
[tool reference](agent-memory.md#memory-tools) for arguments and results.

## Write a conversation

From an interactive terminal in the project, attach an existing KITE XML
codebook. Choose a writable file for conversation writes.

```bash
kite memory attach ./team.xml --name team
```

Review the counts of shared, held and withheld notes and the grants that
could release held notes. Enter `yes` to confirm. This lets project agents
append conversations. The facts appear as read-only notes. Agents cannot
edit or forget those facts through MCP. A read-only attachment stays readable.
To enable appends, detach it and confirm a new attachment at a terminal.
Both the XML file and its parent directory must be writable.

Give the server process an `OPENAI_API_KEY` for extraction. Optionally set
`OPENAI_BASE_URL` for an OpenAI-compatible provider. Without a key,
`remember_conversation` returns a configuration error before opening memory.
All other agent memory tools work locally without a key.

Call `remember_conversation` with a nonempty array of messages. Each needs
nonblank `role` and `content` strings. The `time` and `title` strings are
optional. If the project has several attachments, specify the `memory`
name from `overview`. With one attachment, KITE selects it automatically.

```json
{
  "memory": "team",
  "title": "Release meeting",
  "messages": [
    {"role": "Sam", "content": "We ship on Thursday.", "time": "09:30"},
    {"role": "Alex", "content": "I will notify support."}
  ]
}
```

The result includes the session id and counts of masked values and private
entries. `screened.private_sentences` counts held dialogue and retained
metadata. This example has three private entries, the title and two names,
even though both messages are shared. A receipt identifies the agent,
project and attachment.

## Privacy before extraction

KITE checks each complete message with the note recognizer's context cues
and the current write rules. Speaker names become session aliases and
titles stay private. Standard role labels such as `user` can stay.
A policy error stops the write. KITE masks recognized values, removes
refused content and replaces held sentences with a neutral `[held]`
marker. If the input contains a marker, KITE distinguishes its own markers
with a prefix such as `[KITE: held]`. The marker carries no class name.

The provider receives the screened conversation and vocabulary for fact
extraction. Screening reduces what reaches the model provider and can miss
sensitive information. KITE checks each extracted fact before appending
the session to XML. It drops refused facts, including those in the `never`
tier, and stores `ask` facts for access checks at read time.

KITE stores private entries with recognized values masked, their classes
and their session and line ids in `<file>.kite/private.sqlite3`. Only the
person can read them through KITE, at a terminal with interactive input
and output. Use the XML path for both commands.

```bash
kite memory private PATH
kite forget --private PATH SESSION_ID
```

A missing or empty store prints `no private entries`. Forget erases the
session's private entries and saves salted fingerprints to block agent
retries, including writes through a different notes database or the evaluation
server. It leaves the screened XML in place. Writes, reads and removals
leave receipts without private text. Grants never release private rows.
Private entries stay out of exports. If append or
reload fails, KITE restores the previous XML and removes only that call's rows.
Detaching leaves the files in place. For receipts and fingerprints, the
private commands use `--memory FILE`, then `KITE_MEMORY`, then the database
recorded for a registered attachment, then the default database. After
detaching, pass `--memory FILE` to both commands for a custom database.
Follow the
[erase instructions](agent-memory.md#remove-it) to remove all local copies
managed by KITE.

KITE governs access through its tools. File permissions and the host's
sandbox determine what other programs can open. The Python
[`Memory` library](api.md) is for developers using the engine in their own
code. A direct `Memory.remember` call sends the supplied conversation to the
provider without the agent server's screening.

## Engine evaluation

`kite-mcp` is the standalone XML evaluation server for benchmarks and research.
`kite setup` registers only `kite mcp`. When a client starts `kite-mcp` over
stdio, a one-line notice on stderr points agent users to `kite mcp`.
Stdout carries MCP messages.

Use a separate evaluation file. To check an existing file and local
configuration without calling the provider, run

```bash
kite-mcp --memory ./evaluation.xml --check
```

The server accepts these flags.

| Flag | Effect |
| --- | --- |
| `--memory PATH` | Required. Load one existing XML file. Writes require a writable file and parent directory. |
| `--read-only` | Offer only `kite_recall` and `kite_answer`. |
| `--model NAME` | Select the extraction and planning model. |
| `--answer-model NAME` | Select the answer model. Defaults to the selected model. |
| `--timeout SECONDS` | Wait 1 to 3600 seconds for a read. The default is 60. |
| `--check` | Check file access, XML syntax, SDK and provider configuration, then exit. |

The evaluation server refuses agent databases, governed XML and attached
files, including in read-only mode. It checks the attachment registry and
file markers on startup and before tool calls. Use the same `KITE_HOME`
as the agent server.

`kite_remember` screens a dialogue and checks extracted facts before
writing. It accepts `messages` with `role` and `content`, plus optional
`session_id`, `date` (YYYY-MM-DD) and `title`. Evaluation reads bypass the
agent read policy. `kite_recall` returns facts and source details.
`kite_answer` returns an answer with evidence. Extraction, planning and
answering use the configured provider.

A timed-out read continues in the background. Another read gets a busy
error while a read is running. Writes wait for earlier work and have no
query timeout. Restart the server to load changes made by another process.
