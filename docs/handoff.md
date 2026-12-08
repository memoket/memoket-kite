# Continue a conversation in another agent

In Claude Code, press **Continue in Codex**, choose it from a transcript
row's desktop menu, or type `/kite codex` yourself. To bring a conversation
back, open **In Codex** and press **Continue here** beside its title, or press
**Continue in Claude Code** in the Codex pane.
The list shows up to 20 conversations of this project, newest first, with
their age. A conversation belongs to the project when Codex started it in the
same folder, a subfolder, a parent folder below your home folder, or another
folder or worktree of the same repository. Opening or refreshing the list reads the
newest 100 conversations Codex lists, and 100 more when fewer than 20 match.

Each press prepares one handoff. The card names the receiving provider, by the
host of its endpoint when Codex uses a custom one (an international host name
shows as **Model provider**), and shows the sensitive items that would go with
the conversation. Keys and
high or private items can bring up the card for any provider, including
**On this machine**. Policy words such as health or family appear as a
summary. Words alone do not require confirmation. Choose **Continue** to
use the prepared handoff or **Cancel** to discard it. A second press is
ignored while the first handoff is checking, waiting or running.

If the conversation or destination changes, KITE asks you to press again.
For Claude Code, it checks the transcript's size and modification time.
For Codex, it checks the turn count and last item ID. It also checks the
receiving Claude session before appending. A new press prepares a new card.

## Setup

With Claude Code and Codex installed, run these commands in a terminal.

```bash
python -m pip install "memoket-kite[mcp]"
kite setup claude
codex plugin marketplace add memoket/memoket-kite
codex plugin add kite@memoket
```

Restart Codex. In its hook settings, review and trust KITE's five command hooks.

In Claude Code, install the plugin and open its pane.

```text
/plugin marketplace add memoket/memoket-kite
/plugin install kite@memoket
/kite
```

Setup records the executable in `$KITE_HOME/kite.json`. KITE looks for Codex
in `$KITE_CODEX`, on `PATH`, then inside the macOS app. It communicates with
a local `codex app-server` over standard input and output.

## Claude Code to Codex

```bash
kite handoff to-codex --transcript PATH --check --json
kite handoff to-codex --transcript PATH
```

The check reads custom and AI titles, the first message, message text,
tool inputs and tool results. KITE identifies secrets across the full
fields, masks repeated values, then applies display and importer limits
before counting. The terminal summary includes the provider, distinct key
count, counts by policy class and masked labels. For a new thread, KITE
asks Codex for its effective project configuration. For an existing import
it also reads the thread's selected provider.

The check keeps no receipt. A terminal handoff asks for confirmation.
`--yes` accepts it and `--no-open` leaves the desktop closed. Codex imports
the original transcript from its Claude projects directory, including the
original values of any secrets. Masking protects KITE's display. Codex
represents tool calls as notes, shortens long tool results and omits thinking.

After import, Codex opens the thread with `Continue` in its composer.
`kite handoff open THREAD` retries opening it. Repeating a handoff appends
new source turns or reopens the existing thread. If you have continued the
thread in Codex, return to that thread to continue working there. Codex imports
nothing more into a thread that was archived or deleted; restore it in Codex,
or start a new Claude Code session.

## Codex to Claude Code

```bash
kite handoff codex-threads --json
kite handoff from-codex THREAD --check
kite handoff from-codex THREAD --json
```

The list contains `id`, `title` and `updatedAt` in Unix seconds. The packet's
`text` contains user and assistant speech. Its `tools` array holds tool
names and masked, clipped inputs. Tool output, including failed results
and results bundled with user text, stays behind. Unclear imported tool
blocks are omitted. The packet keeps the newest turns within a 40,000-character
budget. If the newest turn alone exceeds the budget, the packet keeps the
start of the instruction and the end of the reply. A line counts the speech
characters and tool entries left out of that turn. The `turns` and `omitted`
fields count turns kept and turns left out. The plugin supplies the receiving session's provider. A standalone
export defaults to Anthropic and accepts `--provider NAME`.

```json
{"thread":"ID","title":"Retry in fetch","text":"User: Add a retry.",
 "tools":[{"name":"shell","input":"npm test"}],"turns":1,"omitted":0,"masked":0,
 "crossing":{"to":"Anthropic","secrets":0,"classes":{},"items":[]}}
```

**Continue here** appends the approved packet as one message in the receiving
Claude session. Claude Code stores that message in its own transcript.
`/kite continue THREAD`, typed in a Claude session, does the same for one
Codex thread id. KITE runs it only when you send it from the prompt yourself.
The **From Codex** group uses the packet's typed tool records to identify
referenced files. A quoted command in conversation text cannot create a tool
record.

### Starting from Codex

**Continue in Claude Code** in the Codex pane runs
`kite handoff to-claude THREAD`. It opens Claude Code with
`/kite continue THREAD` waiting in the prompt, and nothing crosses until you
send it there. The check and the card then work as for **Continue here**.

```bash
kite handoff to-claude THREAD --no-open --json
```

With the Claude desktop app installed, KITE opens `claude://code/new` and you
choose the folder on its new-session page. When you send the prefilled line,
the Claude plugin checks the conversation. Your message becomes "Continue this
conversation from Codex" with the masked conversation attached, so Claude
picks it up right away. If something sensitive would go with it, Claude asks
first in its own dialog, and Cancel sends nothing. Without the plugin, the
model sees only the line; the `kite-memory` skill tells it not to read the
Codex conversation itself. Otherwise it opens the terminal
link `claude-cli://open` in the thread's folder. Claude Code registers that
link after its first interactive session. `--via desktop` or `--via cli`
picks one, and `--no-open` only prints the link. Opening Claude Code writes
no receipt; the export does.

## Imported history in the Codex pane

The pane labels recognized imported items **from Claude Code**. It reconstructs
calls from standalone importer notes in imported turns. A quoted example
inside a longer message does not create a call. Items initially show as
having come with the conversation. They count toward the provider route
once the model answers a turn of that thread's own. The title comes from a masked source
when available, with a neutral conversation title as fallback.

## Known limits

- The **In Codex** list shows your own conversation titles as Codex supplies them.
- The desktop link has no folder setting, so a session opened from Codex starts in the folder Claude chooses.
- If content is added between the final check and the move to Codex, Codex reads the conversation as it stands at import time.
- Behind an API gateway, the card names the vendor the receiving agent reports.
- A standalone message shaped exactly like an imported tool note can be read as one.
- The check reads the whole transcript, so a session of tens of megabytes can take longer to check than the Claude Code Console waits.

## Receipts

`kite handoff receipts` shows the last 20 records in
`$KITE_HOME/handoffs.jsonl`. Use `--last N` or `--json` to change the output.
Each record contains its time, direction, provider category, IDs, counts and
outcome. Built-in classes retain their IDs. Custom class counts are summed
under `custom`. Endpoint hostnames are recorded as `Model provider`.

| Outcome | What happened |
| --- | --- |
| `imported` | Codex created a thread or appended new turns. |
| `reopened` | The existing Codex thread had nothing new to import. |
| `exported` | KITE released the prepared packet. When using the plugin, Claude Code appends it afterward. |
| `cancelled` | The person declined the terminal confirmation. |
| `failed` | The approved import could not complete. |

The receipt file contains no conversation text, titles, tool inputs or custom
class names. A check by itself writes no receipt.

A handoff into Codex stops before importing when KITE cannot write to its
folder. If the receipt still fails after Codex has imported the conversation,
the command succeeds with the thread, says on standard error that the receipt
could not be written, and sets `recorded` to `false` in its JSON result.
