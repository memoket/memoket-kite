# Continue a conversation in another agent

Type `/kite codex` in Claude Code to continue the current conversation in
Codex. To bring a Codex conversation into Claude Code, run
`kite handoff codex-threads` in a terminal, then type `/kite continue THREAD`
in Claude Code. Replace `THREAD` with the conversation ID.

The plugin checks what the conversation would carry. If it finds keys or
sensitive personal items, Claude Code asks you to **Continue** or **Cancel**.
The question names the receiving provider, shows up to five items with
masked labels and summarizes other policy classes. A mention of a topic
such as health or family alone does not require confirmation. The same
checks apply to local providers, shown as **On this machine**. For custom
Codex endpoints, KITE shows the host when possible and uses **Model provider**
for international hostnames.

Only one handoff runs at a time. Before sending to Codex, the plugin has
20 seconds to check the transcript snapshot, including waiting for recent
KITE memory reads. Each CLI process has its own 120-second limit. In either
direction, an incomplete check stops the transfer. Retry the command once
the results are available.
Before importing into Codex, KITE checks
the transcript's size and modification time, the destination thread and
the provider. If a confirmed import fails because something changed,
`/kite codex` checks once more. It asks again if the destination or
sensitive summary changes. In the other direction, KITE checks the Codex
turn count, last item ID, receiving Claude session and provider.

## Setup

With Claude Code and Codex installed, run these commands in a terminal.

```bash
python -m pip install "memoket-kite[mcp]"
kite setup claude
```

Setup registers the memory tools and installs the Claude Code plugin if
needed. If automatic installation fails, use these commands in Claude Code.

```text
/plugin marketplace add memoket/memoket-kite
/plugin install kite@memoket
```

Setup records the executable in `$KITE_HOME/kite.json`. KITE looks for Codex
in `$KITE_CODEX`, on `PATH`, then inside the macOS app. It communicates with
a local `codex app-server` over standard input and output.

## Claude Code to Codex

After `/kite codex`, Claude Code reports the result in the conversation.
If Codex imported the thread but failed to open it, the result includes
the command to open it again.

To check or import a specific transcript from a terminal, use these commands.

```bash
kite handoff to-codex --transcript PATH --check --json
kite handoff to-codex --transcript PATH
```

The check reads custom and AI titles, the opening message, message text,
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
nothing more into a thread that was archived or deleted. Restore it in Codex
or start a new Claude Code session.

## Codex to Claude Code

`/kite continue THREAD` appends the approved conversation as one message.
Claude Code stores it in the session transcript. KITE accepts the command
only when you send it yourself. The check uses typed tool records to identify
sensitive file names. Quoting a command in a message does not create a tool
record.

To list recent threads, preview the check or export a packet in the terminal,
use these commands. A standalone export needs no confirmation.

```bash
kite handoff codex-threads --json
kite handoff from-codex THREAD --check
kite handoff from-codex THREAD --json
```

The list includes up to 20 matching threads, from newest to oldest, with `id`, `title`
and `updatedAt` in Unix seconds. From a project folder, KITE includes
subfolders, parent folders below your home and other folders or worktrees
of the same project. It checks the newest 100 threads, then up to 100 more
if fewer than 20 match.

The packet's `text` contains user and assistant speech. Its `tools` array holds tool
names and masked, clipped inputs. Tool output, including failed results
and results bundled with user text, stays behind. Unclear imported tool
blocks are omitted. The packet keeps the newest turns within a 40,000-character
budget. If the newest turn alone exceeds the budget, the packet keeps the
start of the instruction and the end of the reply. A line counts the speech
characters and tool entries left out of that turn. The `turns` and `omitted`
fields count turns kept and turns left out. The plugin supplies the receiving
session's provider. A standalone export defaults to Anthropic and accepts
`--provider NAME`.

```json
{"thread":"ID","title":"Retry in fetch","text":"User: Add a retry.",
 "tools":[{"name":"shell","input":"npm test"}],"turns":1,"omitted":0,"masked":0,
 "crossing":{"to":"Anthropic","secrets":0,"classes":{},"items":[]}}
```

### Open Claude Code from a terminal

`kite handoff to-claude THREAD` opens Claude Code with `/kite continue THREAD`
waiting in the prompt. The conversation stays in Codex until you send the
command. To print the link without opening Claude Code, run

```bash
kite handoff to-claude THREAD --no-open --json
```

KITE tries the installed desktop app using `claude://code/new`.
Choose the folder on the new-session page. When you send the prefilled
line, the plugin checks the conversation and asks for confirmation if needed.
Your message becomes "Continue this conversation from Codex" with the
masked conversation attached.

If the desktop app is unavailable, KITE uses `claude-cli://open` in the
thread's folder. Claude Code registers that link after an interactive
session. Use `--via desktop` or `--via cli` to choose a specific app.
Opening Claude Code writes no receipt. Exporting the packet does.

## Known limits

- The desktop link has no folder setting.
- If content changes after the final check, Codex reads the transcript as it stands at import time.
- Behind an API gateway, KITE names the vendor the receiving agent reports.
- A standalone message shaped exactly like an imported tool note can be read as one.
- Large transcripts may exceed the 20-second outbound snapshot limit or the 120-second limit for an individual CLI process.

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
| `exported` | KITE released the prepared packet. Claude Code may still need to accept it. |
| `cancelled` | The person declined the terminal confirmation. |
| `failed` | The approved import could not complete. |

The receipt file contains no conversation text, titles, tool inputs or custom
class names. A check by itself writes no receipt.

A handoff into Codex stops before importing when KITE cannot write to its
folder. If the receipt still fails after Codex has imported the conversation,
the command succeeds with the thread, says on standard error that the receipt
could not be written, and sets `recorded` to `false` in its JSON result.
