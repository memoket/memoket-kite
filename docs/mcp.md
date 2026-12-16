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

It also refuses the shared agent memory, a file whose root carries
`governed="kite-policy/0.1"`, because it would hand out those notes without
applying their policy. That memory is served by `kite mcp`; see
[Shared agent memory](agent-memory.md).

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
| `kite_remember` | `messages`: nonempty array of `{role: string, content: string}` | `session_id`, `date`, `title`: string or null | `status`, `session_id`, `facts` |
| `kite_recall` | `query`: nonblank string | `limit`: positive integer, default 10 | `query`, `facts` |
| `kite_answer` | `question`: nonblank string | `limit`: positive integer, default 10 | `answer`, `citations`, `evidence` |

Roles are nonblank speaker names, not a fixed chat-role enum. Content must be
nonblank. A supplied session ID must start with a letter or digit and contain
only letters, digits, dots, underscores, or hyphens. Dates are valid ISO dates
(`YYYY-MM-DD`). An omitted date uses the current date. The response includes the
supplied or generated `session_id`, even when extraction returns no facts. Reuse
that ID on a retry so KITE can detect an already stored session.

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

## Concurrent access

Each server process loads one memory file at startup and handles tool calls
one at a time. Writes lock the file, so several servers can write to it, and
each server reloads the file after its own writes. Stop the server before
editing the file externally, then restart it to load the changes.
