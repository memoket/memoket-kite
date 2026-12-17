# Local MCP memory with Claude Code

`kite-mcp` serves one existing KITE XML artifact over stdio. Use `--read-only` to
expose recall and answer without granting write access.

```text
Claude Code → stdio MCP → local KITE server → Memory public API → local XML
```

The adapter uses `Memory.load`, `remember`, `recall`, and `answer_with_evidence`.
It preserves KITE's retrieval and answer behavior. XML storage is local; the
extraction, query planner, and answer reader still call your configured LLM
provider. Loading memory and listing tools do not require a provider or network.

## Install and configure

Requires Python 3.10+ and Claude Code. In a checkout containing this integration:

```bash
python -m venv .venv
source .venv/bin/activate
python -m pip install -e ".[mcp]"
mkdir -p artifacts
cp examples/data/mcp_memory.xml artifacts/claude-memory.xml
export OPENAI_API_KEY="your-provider-key"
# Optional, for another OpenAI-compatible provider:
# export OPENAI_BASE_URL="https://your-provider.example/v1"
```

For releases that include MCP support, install `python -m pip install "memoket-kite[mcp]"`.
The base package has no mandatory runtime dependencies. The optional extra uses the
[official Python MCP SDK](https://github.com/modelcontextprotocol/python-sdk),
`mcp>=2.3,<3`, which supports Python 3.10+, without its CLI extra.

The synthetic seed has an empty timeline and root topics to support extraction.
Copy it once into `artifacts/`; existing memory must not be overwritten when
restarting the server. You can also use an existing KITE XML file. Both modes
require a readable, valid XML file. The default read-write mode also requires
write access to the file and its parent directory, which holds the
`.kite` folder with the writer lock and staged updates.

For [shared agent memory](agent-memory.md), use `kite mcp --agent NAME`.
Agents read attached memory through this server under the same policy
as agent notes.
`kite-mcp` refuses the configured agent memory location, SQLite files,
XML with a `governed` root attribute and files attached to agent memory.
These checks apply in read-only mode too.

At startup, during `--check` and before every tool call, `kite-mcp` checks
`$KITE_HOME/attached.json` and the file's `<file>.kite/attached` marker.
An `attachment-<id>` marker also blocks access during a pending change. The
sidecar's `attachment.lock`, when present, serializes these marker checks
and updates. When a registry or pending attachment change exists, readers take
`$KITE_HOME/attached.json.lock`. Both modes need write access to
`KITE_HOME` for this lock. An existing marker lock normally requires
write access. On Windows, a read-only marker lock needs only read access
and permission to manage its access control list. KITE sets the home
directory to private permissions. If the registry cannot be locked or
read, the server refuses all files. Use the same `KITE_HOME` for both
servers. To detach a file, run `kite memory detach NAME` with the home
used to attach it.
If the registry is gone, delete the marker only after confirming the file
is no longer attached in any home.

The Python `Memory` API is for your own code. It can read and write an
attached XML file directly, without checking the registry or applying the
agent memory policy. Calling `Memory.remember` directly sends the dialogue
to the model provider as given, without the screening described below.

Start directly with:

```bash
kite-mcp --memory ./artifacts/claude-memory.xml
# Equivalent:
python -m memoket_kite.mcp.server --memory ./artifacts/claude-memory.xml
```

It waits for MCP input on stdin. Use Ctrl-C to stop a directly started process.
Configuration errors go to stderr; stdout carries MCP messages.

## Register in Claude Code

Run from the checkout root, in the shell where you configured the provider:

```bash
claude mcp add --transport stdio --scope local kite \
  -- "$PWD/.venv/bin/kite-mcp" --memory "$PWD/artifacts/claude-memory.xml"
claude mcp get kite
claude mcp list
claude
```

Claude Code starts the server itself. Absolute executable and memory paths
allow it to start from another working directory. The server inherits provider
environment variables from the Claude Code process; launch Claude Code from
that configured shell. KITE does not load `.env` files automatically or store
provider keys in XML. Restart Claude Code after changing the environment.

Inside Claude Code, run `/mcp` and confirm `kite` is connected with
`kite_remember`, `kite_recall`, and `kite_answer` available. Approve tool use
when Claude Code requests it. The registration and status commands follow the
[Claude Code MCP documentation](https://code.claude.com/docs/en/mcp).

## Read-only memory

To expose an existing memory for retrieval and evidence-backed answers:

```bash
kite-mcp --memory ./artifacts/claude-memory.xml --read-only
# Offline configuration check:
kite-mcp --memory ./artifacts/claude-memory.xml --read-only --check
```

In read-only mode, `tools/list` shows `kite_recall` and `kite_answer`. Both
use the configured LLM provider and need only read access to the XML file.
The separate write requirement for the registry lock still applies.
The default mode also registers `kite_remember`. The offline `--check` reports
the mode, the selected models, whether the provider key is present and whether
the installed MCP SDK is a supported version. It judges the SDK by its version
number without importing it, and checks that the XML file parses, not the
memory inside it. Startup imports the SDK and loads the memory. Spaces around
the base URL are ignored, and a blank base URL uses the default provider
endpoint.

To register this mode in Claude Code:

```bash
claude mcp add --transport stdio --scope local kite-readonly \
  -- "$PWD/.venv/bin/kite-mcp" --memory "$PWD/artifacts/claude-memory.xml" --read-only
```

## Privacy before extraction

`kite_remember` screens the message text, speaker names and title locally
before extraction. The screen is heuristic. It reduces what reaches the
model provider and the XML file, but it can miss sensitive material. It
does not screen recall queries, answer questions or existing XML.

KITE replaces recognized values with placeholders such as `[secret]`,
`[card number]`, `[IBAN]` and `[private key]`. It then checks each sentence
or clause against the classes in `$KITE_HOME/policy.json`, using the
default policy if the file is missing or invalid. The provider and the
XML file get a placeholder such as `[held: health]` or `[held: family, health]`
for text at the `ask` tier. For example, setting the `health` class to
`{"tier":"open"}` allows health sentences through unless another class
holds them. KITE discards recognized secrets. A clause that matches a
`never` class by its wording becomes `[removed]` and has no private row.

KITE checks for sentences that wrap across lines, so a private passage
can include nearby public text. If the dialogue already contains a
placeholder such as `[secret]`, KITE adds a prefix to its own placeholders,
for example `[KITE: secret]` and `[KITE: held: health]`. It uses a numbered
prefix such as `KITE 2` if needed. Recall and answer show the screened
source lines.

KITE saves held sentences locally in `<file>.kite/private.sqlite3`, with
recognized values replaced. File permissions restrict access to your
account. Programs running as you can read the file. No MCP tool or
attached memory view reads these sentences. To list them by session and
line, run `kite memory private PATH` with the XML path. This person-only
command requires terminal input and output. It prints `no private sentences`
for a missing or empty store and reports an error if it cannot read the store.

```bash
kite memory private ./artifacts/claude-memory.xml
```

If the private write fails, KITE stops before calling the provider or
changing the XML. If extraction or the XML write fails, KITE removes only
that call's rows. The two files have separate transactions. A process crash
or a failure during cleanup can leave private rows on disk.

To erase the local sentences, stop the server and remove
`<file>.kite/private.sqlite3` and any `-journal`, `-wal` and `-shm` files
for it.

## Two conversations: Tokyo, then Berlin

Use the fresh memory above. Paste these prompts into Claude Code in order.
Each JSON block gives the tool arguments Claude should send. Ask it to show
the returned source IDs and dates rather than answering from chat history.

1. **Store the July conversation.** Tell Claude:

   > Call kite_remember with exactly these arguments and show the result:

   ```json
   {
     "messages": [{"role": "user", "content": "I moved to Tokyo."}],
     "session_id": "move-1",
     "date": "2026-07-26",
     "title": "First move"
   }
   ```

2. **Recall and answer.** Tell Claude:

   > Call kite_recall with the first JSON, then kite_answer with the second.
   > Show the tool answer and its original source ID, date, and content.

   ```json
   {"query": "Where does the user live now?", "limit": 1}
   ```

   ```json
   {"question": "Where does the user live now?", "limit": 1}
   ```

   Expected answer: Tokyo, supported by `move-1L1`, dated `2026-07-26`.

3. **Store the October update.** Tell Claude:

   > Call kite_remember with exactly these arguments and show the result:

   ```json
   {
     "messages": [{"role": "user", "content": "I moved from Tokyo to Berlin."}],
     "session_id": "move-2",
     "date": "2026-10-20",
     "title": "Later move"
   }
   ```

4. **Repeat both calls from step 2.** The answer should now be Berlin, with
   the newer source `move-2L1`, dated `2026-10-20`. Look for that ID and date
   in the returned evidence.

`limit: 1` makes the selected fact easy to inspect. The adapter forwards the
limit; it never sorts facts or applies city-specific logic. Both conversations
remain in the XML. With larger limits KITE may return historical context too.
Model extraction, plan generation, and wording can vary in a live run.

The deterministic regression runs this same flow through MCP with scripted
model responses and real KITE extraction, persistence, query execution, and
evidence packing. It also reloads a new server from the written artifact:

```bash
python -m pip install -e ".[dev,benchmark,mcp]"
pytest tests/public_api/test_mcp.py -q
pytest tests/public_api/test_mcp.py -k temporal_update -s -q
```

Its answer excerpts are:

```text
After move-1: answer = Tokyo; citation = move-1L1; source date = 2026-07-26
After move-2: answer = Berlin; citation = move-2L1; source date = 2026-10-20
```

## Tool contracts and evidence

| Tool | Required arguments | Optional arguments | Structured result |
|---|---|---|---|
| `kite_remember` | `messages`: nonempty array of `{role: string, content: string}` | `session_id`, `date`, `title`: string or null | `status`, `session_id`, `screened` |
| `kite_recall` | `query`: nonblank string | `limit`: positive integer, default 10 | `query`, `facts` |
| `kite_answer` | `question`: nonblank string | `limit`: positive integer, default 10 | `answer`, `citations`, `evidence` |

Roles are nonblank speaker names, not a fixed chat-role enum. Content must be
nonblank. A supplied session ID must start with a letter or digit and contain
only letters, digits, dots, underscores, or hyphens. Dates are valid ISO dates
(`YYYY-MM-DD`). An omitted date uses the current date. KITE generates a
session ID if you omit it or the screen flags it as sensitive. Reuse the
returned `session_id` on a retry so KITE can detect an already stored session.
The `screened` field reports counts only. For example, a write that screened
one value and two private sentences returns a result like this.

```json
{"status":"remembered","session_id":"team-1","screened":{"values":1,"private_sentences":2}}
```

Each fact has `id`, `content`, `kind`, `subject`, `topics`, `entities`,
`event_time`, `source_time`, `confidence`, and `sources`. Both recall's `facts`
and answer's `evidence` use this shape. For example, the newer source appears as:

```json
{
  "id": "move-2F1",
  "content": "The user moved from Tokyo to Berlin.",
  "topics": ["places"],
  "sources": [
    {
      "id": "move-2L1",
      "date": "2026-10-20",
      "role": "user",
      "content": "I moved from Tokyo to Berlin."
    }
  ]
}
```

This is an excerpt of the scripted regression output; live fact wording and
topics may vary. Fact IDs, source IDs, and dates come from KITE. Unknown dates
remain null. Empty recall returns `{"query": "...", "facts": []}`. Public
KITE failures become MCP tool errors retaining the exception class name and
message, including provider, query, configuration, and storage errors.

`kite_answer` exposes `Answer.text` as `answer`, preserves `citations`, and
serializes `Answer.evidence`. Evidence lists the facts the reader saw. Citations
can also refer to raw lines or instances outside that list. See [the public API](api.md).

## Concurrent access and query timeouts

`kite-mcp` waits up to 60 seconds for `kite_recall` or `kite_answer`, including
provider calls. Set `--timeout SECONDS` to a value from 1 to 3600 to change
the wait. If the wait expires, the query continues in the background and the
server returns an error.

Each server process loads one memory file at startup and serializes access
to its `Memory` instance. While one read is waiting or running, a second
recall or answer call gets a busy error immediately. Writes queue and have
no time limit. A file lock coordinates writes across server processes.
Each server reloads the file after its own writes. Stop the server before
editing the file externally, then restart it to load the changes.
