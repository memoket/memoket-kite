# Shared agent memory

Coding agents on one computer can share notes across sessions through KITE.
An agent can save a project decision in Claude Code and recall it later in
Codex, Cursor or any other connected agent. KITE screens the note before
storing it and applies your policy each time someone reads it. Agents use
`kite mcp` for both notes and conversations. Note writes and searches run
locally. Only conversation extraction needs a model provider.

## Quick start

Install KITE with Python 3.10 or later, then connect your agents.

```bash
python -m pip install "memoket-kite[mcp]"
kite setup
```

`kite setup` finds the agents on this computer and connects each one to the
local MCP server `kite_memory` (`kite-memory` in Gemini CLI). Running setup
again can refresh the skill and `$KITE_HOME/kite.json` or remove an unedited
duplicate Codex skill even if the registration matches. To select agents, run
`kite setup cursor zed`. Without the `mcp` extra, setup stops before it
changes anything and says what to install.

| Agent | `kite setup` name | What setup changes |
| --- | --- | --- |
| Claude Code | `claude` | `claude mcp add`, the skill, the `kite@memoket` plugin |
| Codex | `codex` | `codex mcp add`, the skill, the `kite@memoket` plugin |
| Cursor | `cursor` | `~/.cursor/mcp.json` |
| GitHub Copilot in VS Code and the Copilot CLI | `copilot` | `~/.copilot/mcp-config.json` |
| OpenCode | `opencode` | `~/.config/opencode/opencode.json` or `.jsonc` |
| Gemini CLI | `gemini` | `~/.gemini/settings.json` |
| Antigravity | `antigravity` | `~/.gemini/config/mcp_config.json` |
| Zed | `zed` | `~/.config/zed/settings.json` |
| Kiro | `kiro` | `~/.kiro/settings/mcp.json` |
| Amp | `amp` | `~/.config/amp/settings.json` |
| Goose | `goose` | `~/.config/goose/config.yaml` |
| Devin Desktop (Windsurf) | `devin` | `~/.config/devin/mcp_config.json` |
| Cline | `cline` | `~/.cline/data/settings/cline_mcp_settings.json` |
| Claude Desktop | `claude-desktop` | `claude_desktop_config.json` |

Setup adds one entry to each settings file and leaves the rest of the file as
it was, including comments outside the KITE entry. Replacing an entry with
`--force` rewrites that entry, comments inside it included. For OpenCode 2
settings that keep servers under `mcp.servers`, the entry goes there.

Setup installs the `kite-memory` skill in `~/.agents/skills`, which Codex and
most other agents read, and in an agent's own skill folder where the agent
does not read that one. Claude Desktop chat takes skills from your account
instead: setup packs the skill as `kite-memory.zip` in `$KITE_HOME`, and you
upload that ZIP in Customize > Skills, as setup reminds you. Setup
removes an unedited copy of the KITE skill in `$CODEX_HOME/skills` so Codex
lists the skill once. A copy that is also Claude Code's skill stays. An edited
copy, a copy reached through a link, or a link to another skill also stays,
and setup says what to do with it.

Setup honors each agent's own location variables, such as
`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `COPILOT_HOME` and `XDG_CONFIG_HOME`. Like
the agents themselves, setup ignores a relative `XDG_CONFIG_HOME` or
`GOOSE_PATH_ROOT`, and a `KIRO_HOME` that is relative or at or above your home
folder. Any other relative location stops that agent. Restart an
agent that is open so it loads the server. In Codex, review and trust KITE's
hook in the hook settings to see memory notices.

To preview the changes or make them by hand, use `--print`. For example,
with the default directories:

```text
$ kite setup claude --print
claude mcp add --scope user kite_memory -- /path/to/kite mcp --agent claude-code --project-env CLAUDE_PROJECT_DIR
# then copy the kite-memory skill to /home/you/.claude/skills/kite-memory/SKILL.md
# then write {"kite": "/path/to/kite"} to /home/you/.local/share/kite/kite.json
claude plugin marketplace add memoket/memoket-kite  # unless the listed memoket marketplace comes from memoket/memoket-kite
claude plugin install kite@memoket  # unless kite@memoket is already installed
$ kite setup codex --print
codex mcp add kite_memory -- /path/to/kite mcp --agent codex
# then copy the kite-memory skill to /home/you/.agents/skills/kite-memory/SKILL.md
# then write {"kite": "/path/to/kite"} to /home/you/.local/share/kite/kite.json
codex plugin marketplace add memoket/memoket-kite  # unless the listed memoket marketplace comes from memoket/memoket-kite
codex plugin add kite@memoket  # unless kite@memoket is already installed
$ kite setup cursor --print
# Cursor: in ~/.cursor/mcp.json, under mcpServers
"kite_memory": {"type": "stdio", "command": "/path/to/kite", "args": ["mcp", "--agent", "cursor", "--project", "${workspaceFolder}"]}
# then copy the kite-memory skill to /home/you/.agents/skills/kite-memory/SKILL.md
```

For a manual setup, make the printed changes and copy
`memoket_kite/agent/hosts/skill/SKILL.md` from the installed package to the printed
path. Skip adding the marketplace only when `claude plugin marketplace list`
or `codex plugin marketplace list` shows a `memoket` marketplace that comes
from `memoket/memoket-kite`. A `memoket` marketplace from anywhere else would
serve another publisher's plugin under KITE's name, so remove it before installing KITE. The
preview uses your installation's absolute `kite` path and includes `--home` or
`--memory` when you set `KITE_HOME` or `KITE_MEMORY`. When it cannot plan an
agent, such as when it cannot read that agent's settings file, it says why in
that agent's place, prints the others and exits 1.

An entry or skill that differs from KITE's is kept, and so is a
`kite-memory.zip` whose skill differs or that setup cannot read: setup names it
and goes on with the other agents. Use `kite setup NAME --force` to replace an
entry. To replace an edited skill, delete it and run `kite setup NAME` again;
`--force` replaces the skill too, along with the entry. Setup updates unedited
KITE skills without `--force`. Each result
lists what setup did for that agent; after a failure it also gives the command
that finishes the agent. For Claude Code and Codex, setup checks the effective
server command and arguments before reporting success. Codex commands run from
your home folder, so a project's own Codex settings do not count as yours. If
a local or project Claude registration shadows the user scope, setup prints
the command to remove it. After a partial installation, run the printed
recovery command from the same project with the same environment.

An installed `kite@memoket` plugin is left as it is, enabled or not. A
`memoket` marketplace that comes from the `memoket/memoket-kite` repository is
kept and the plugin is installed from it. If the `memoket` marketplace comes
from anywhere else, setup installs nothing from it and prints the commands
that replace it.

Each agent learns the project from its launch folder. Cursor passes
`${workspaceFolder}` and Copilot passes `COPILOT_SESSION_CWD`; a value the
agent leaves unexpanded falls back to the launch folder. Claude Desktop chat
has no project folder, so setup gives it `--no-project` and its notes belong
to no project.

Any other MCP agent connects by registering the stdio server
`kite mcp --agent NAME` in its MCP settings. NAME, which cannot be `user`,
identifies the agent in receipts and in policy rules. The server binds its
launch folder unless you add `--project DIR`, `--project-env VARIABLE` for a
variable the agent sets to its project folder, or `--no-project`. The
`kite setup` names in the table above are also the `--agent` values setup
registers, except Claude Code, which setup registers as `claude-code`.

### Connect Grok Bot

Grok Bot runs in its vendor's cloud, but its desktop app can start a connector
on your computer. Grok Bot keeps connectors in your account, so `kite setup`
cannot add one for you. In the project folder, run:

```bash
kite setup grok-bot
```

Paste the message it prints into a chat with your personal Bot. If the card it
shows offers **This computer**, choose that and add the connector. If not, open
**Connect apps > Add a custom connector**, set **Type** to **Command** and
**Run on** to **This computer**, and enter the values there. If **This
computer** is missing there too, your account does not have local connectors
yet. When the Bot first uses KITE, choose **Connect**, then **Allow once** for
each read it asks about.

The desktop app must be running when the Bot uses KITE. Use an installed copy
of KITE: one that runs through `uvx` can disappear when you clear its cache.

KITE applies your [policy](#check-or-change-the-policy) at each read, held
notes come back as cards, and receipts name `grok-bot`.

- By default, the Bot searches this project and your `everywhere` preferences.
  For another project, run the command there and add another connector. Like the
  other agents, the Bot can also search other projects. See
  [Projects and scopes](#projects-and-scopes) to restrict that.
- It is read-only, because a web page or an email that the Bot reads could tell
  it what to save. Without `--read-only`, the Bot can save and delete notes and
  append conversations to attached memory that allows it.
- The connector follows Grok Bot's permission setting for your computer. To
  approve each call, set its own **Execution permission** to **Ask every time**.

The notes it reads go to its provider, as with any cloud agent.

### Share a project with Muse on Mac

Muse runs in Meta's cloud and cannot start a local MCP server, but Muse for
Mac can read a file on your computer. KITE can keep one project's shareable
notes in such a file. This is off until you turn it on, for one project at a
time. It needs macOS.

1. In the project folder, run `kite setup muse --share .`
2. Paste the sentence it prints into Muse.

Then restart all open agents before using Muse. One that started before you
updated KITE can forget a note and leave it in Muse's file until a newer
`kite` command or agent runs.

**Muse may send the whole file to its provider whenever you ask about the
project.** Forgetting a note in KITE cannot remove what Muse already read.

The file is `~/KITE for Muse/PROJECT-HASH.md`, readable only by your account.
It holds up to 100 notes or 32 KiB, newest first: this project's notes and
your `everywhere` preferences, as KITE would share them with an agent named
`muse` without asking. Only notes in the `open` and `task` tiers go in, even
if a rule or a grant lets agents read more. To leave more out, write a
[policy rule](#check-or-change-the-policy) with `"agent": "muse"`. Held notes
stay out and leave no mark. Attached memory and notes that
an agent saved under the name `muse` stay out too. A note with an end date
shows that date, and another person's words start with "Someone else said".

KITE removes the file before each change to the memory and writes it again
afterwards. If it cannot remove the file, the change stops and KITE says so.
Each `kite` command, server start and memory tool call also checks whether the
notes, the rules or the KITE version changed since KITE wrote the file, or a
note in it expired. If so, KITE replaces it. KITE does not look for edits made
to the file itself. There is no file while `policy.json` has errors or the
project folder is missing. If you move the KITE home or the memory folder,
share the project again.

Muse differs from the connected agents:

- KITE applies the rules when it writes the file, not when Muse reads it.
- A held note gives Muse no card, and you cannot approve one for Muse.
- When Muse reads the file, KITE writes no receipt.
- Muse cannot save notes to KITE.
- After you edit `policy.json` by hand, run any `kite` command, such as
  `kite policy check`. Until then Muse can read the old file.
- Muse can still read an expired note until KITE next runs.

`kite setup muse` brings the file up to date and prints the sentence again.
Sharing another project removes the first project's file. `kite setup muse
--off` stops sharing and removes every file KITE wrote for Muse. Add `--print`
to see what a command would do. The file keeps its name when you turn sharing
off and on, so Muse can go on using the sentence it remembers. If two memory
files share projects, `--off` removes every file but turns off only the memory
you run it for. A copy of the memory folder, such as a backup, shares nothing.

### Check the connection

Run `claude mcp get kite_memory` or `codex mcp get kite_memory`, then open
`/mcp` in that host. Other agents list MCP servers in their settings or with
their own `mcp list` command. Look for `kite_memory` (`kite-memory` in Gemini
CLI) with `overview`, `recall`, `query`, `history`, `request_access`, `remember`,
`remember_conversation` and `forget`. The host may prefix names, as in `mcp__kite_memory__recall`.
Add `--read-only` to the server command to offer only `overview`, `recall`, `query`,
`history` and `request_access`. This limits approvals to the current session.
In Grok Bot, look for the connector's name, such as `kite-harbor`, and those
five tools.

From your project folder, try the same memory from the terminal:

```bash
kite overview
kite remember "Cut releases from main on Thursdays." --kind decision --topic release --source file:docs/release.md
kite recall "release day"
kite receipts --last 2
```

`overview` shows the bound project and policy error count. In either host,
ask the agent to recall the release decision. A shared note includes its id,
source (when supplied) and writer. Notes you write at the terminal list
`user` as the writer. Each server uses its registered `--agent` identity.

Use `--json` on recall, history or overview to see your results as JSON.
`kite remember --topic` is repeatable. To write a preference that applies
across projects, add `--kind preference --everywhere`. Add `--speaker other`
when the note records what someone else said. The memory commands
exit 1 on a refused note, an id outside reach or an operational error, and 2
for incorrect command usage. Use `kite COMMAND --help` for its flags.

## Projects and scopes

Each connection binds one project at launch. An explicit `--project DIR` takes
precedence over the variable named by `--project-env`, then the current
directory. Claude setup selects `CLAUDE_PROJECT_DIR`. Codex and the terminal
use the current directory. `--no-project` binds no project, for a host that
starts servers outside any project. Tools take no project argument.

KITE uses the nearest Git root. Linked worktrees share the primary checkout's
project, and each submodule has its own project. For a separate Git directory,
KITE uses the common Git directory unless Git configures a checkout path.
Outside Git it uses the resolved launch directory. The selected directory's
name labels the project and its path determines the id. If the filesystem
treats two spellings as the same path, KITE uses the capitalization and
Unicode form on disk. This also applies to memory paths for keychain
accounts. To include notes or grants saved under another spelling, pass
that spelling to `--project`.
A launch from your home, the filesystem root or an unreadable directory binds
no project. There you can read and write only `everywhere` preferences. Start
inside a project folder to save a project note.

Overview and recall cover the bound project and all `everywhere` preferences. Ask for
something from another project to let the agent use `all_projects`, or run
`kite recall "release day" --all-projects`. The usual read rules still apply.
Each result carries its source project when it has one, and the receipt records
`"crossing": true`. To exclude project-scoped notes from other projects while
keeping `everywhere` preferences, add this read rule to `$KITE_HOME/policy.json`.

```json
{"rules":{"read":[{"id":"me.no-crossing","if":{"place":"other-project"},"then":"withhold"}]}}
```

<a id="the-four-tools"></a>
<a id="mcp-tools"></a>

## Memory tools

| Tool | Input | Result |
| --- | --- | --- |
| `overview` | none | Up to eight visible notes, newest stored notes followed by read-only notes from attached memory in reverse source order. Then up to 20 other current preferences, newest first within each scope, `everywhere` before project. For date order use `query` with `"sort": "newest"`. Includes totals, policy status and up to five examples of notes due for review. |
| `recall` | Nonempty `query` (up to 2,000 UTF-16 units), optional `all_projects` and `limit` (1 to 50, default 20). | The best matching visible notes. |
| `query` | A local [filter plan](#query-with-a-plan). | Matching notes, counts or a list of values. |
| `history` | One `note_id` and optional `all_projects`. | Visible revisions of the note, with each decision before its successor. |
| `request_access` | 1 to 100 `ids` and a nonblank `reason` up to 300 characters. | Approved notes or `"granted": false`. |
| `remember` | `notes`, a batch of 1 to 20. | Per-note results, similar notes, earlier notes they may supersede and the ids of any superseded or removed notes. |
| `remember_conversation` | A nonempty `messages` array. Each message has a nonblank `role` and `content` and an optional `time`, all strings. Optional `title` and `memory` strings. | A session id and counts of masked values and private entries, including retained metadata. |
| `forget` | 1 to 100 `ids`, optional `chain` (default false) and `reason` (`wrong`, `outdated`, `private`, or the default `unspecified`). | `forgot`, `not_found` and `guidance`. Source withdrawals add `withdrawn`. Dotted ids add a `read_only` list and instructions for the person to detach the memory. |

### Attach existing memory

Attach a KITE XML codebook to let project agents read its facts and append
conversations through `kite mcp`. Each fact appears as a read-only note.
Agents cannot change or forget existing facts through the server.

From the project folder, run `kite memory attach PATH`. Use `--name NAME`
to choose a name and `--project DIR` to choose a different project.

```bash
kite memory attach ./team.xml --name team
kite memory attached
kite memory detach team
```

The preview counts shared, held and withheld notes under the CLI rules.
It groups held notes by class and lists live grants that would release
them. Review the preview and enter `y` or `yes` to attach. Pressing Enter,
closing input or giving any other answer cancels the change. An attachment
without append consent stays read-only. To enable appends, detach it and
confirm a new attachment at a terminal. The file and directory must be writable.

**Class grants and session approvals cover all matching held notes
in the project**, including those added later. Detaching leaves the file
and grants intact. Only a person with terminal input and output can attach
or detach. The list includes local paths even when redirected.

KITE keeps up to 16 names in `$KITE_HOME/attached.json`. Choose up to
24 lowercase letters, digits or hyphens, starting with a letter or digit.
The names `notes` and `user` are reserved. Without a name KITE uses the
normalized file stem. The limits are 16 MiB per codebook and 20,000
read-only notes in total. The registry stays local and is excluded from exports.

The `attached` field in `overview` lists the project's attachments by name,
raw note count (including withheld notes) and status. A missing,
unreadable or oversized file contributes
no notes. Run `kite memory attached` for details. An unreadable registry
disables reads from all attached memory. KITE checks for file changes on
each read.

A read-only note from attached memory `team` has `"by": "team"` and an id
like `team.~0123456789abcdef`. The name and opaque suffix stay stable while
attached. The `.~` separator identifies a read-only note even when the file
is unavailable. History returns the single visible note. Forget lists dotted
ids under `read_only`, and using them in `replaces` or `supersedes` refuses
the draft. This applies even to unknown ids. When KITE opens a database or
imports XML, it gives stored notes with dotted ids new writable ids without
dots, preserving their revision links and history. Use the new ids from
recall or overview.

Review excludes read-only notes. When shared, a read-only note includes
its session and date and may include its subject, event time and entities.
The subject is who the note is about. The policy checks the text, subject,
cited lines and their speakers, provenance, topic codes, entities and
aliases together, including `talkOnly` classes. A sensitive label can hold
the whole note. Source lines stay private even after approval. To target
notes from attached memory in a rule, match both `"origin": "user"` and
`"trust": "external"`. A rule that holds quotes by `"speaker": "other"`
also applies to these notes.

### Write a conversation

Use `remember_conversation` to append a chat or transcript. With one
attachment, omit `memory` to use it. With several, pass a name from
`overview`. Only attachments in the bound project are eligible.

```json
{
  "memory": "team",
  "title": "Release planning",
  "messages": [
    {"role": "Alex", "content": "Ship on Thursday.", "time": "09:30"},
    {"role": "Sam", "content": "I'll update the checklist."}
  ]
}
```

Set `OPENAI_API_KEY` in the server environment for extraction. Set
`OPENAI_BASE_URL` for another OpenAI-compatible provider. Without a key
the call stops before opening memory. Other tools work without a key.

KITE checks each complete message locally with the context cues and
policy used for notes. It replaces speaker names with session aliases and
keeps titles private. Standard role labels such as `user` can stay. In a
titled transcript, KITE keeps speaker names with the private metadata.
It masks recognized values such as passwords, drops refused content
and replaces each held sentence with `[held]`. A prefix such as `[KITE: held]`
distinguishes generated markers from literal text. This screening
reduces what reaches the model provider, but can miss sensitive text.
The provider receives the screened dialogue and vocabulary for extraction.
The same write rules check each extracted fact before KITE appends
the session. KITE drops refused facts, including those in the `never` tier.
It stores `ask` facts and checks access on each read.

### Private entries outside the codebook

`screened.private_sentences` counts held dialogue and retained metadata.
The example above has three private entries, the title and both names,
even though neither message is held.

KITE keeps private entries with recognized values masked, their
classes and their session and line ids in `<file>.kite/private.sqlite3`.
Only the person can list them with `kite memory private PATH` at an
interactive terminal. Both input and output must be terminals. An empty
or missing store prints `no private entries`. MCP reads and grants never
return these entries. Like keychain values, they stay out of exports.

To erase private entries from a session, use the session id from the
listing and the same XML path.

```bash
kite forget --private PATH SESSION_ID
```

This leaves the screened conversation and facts in the XML file. KITE keeps
salted fingerprints in the notes database and beside the codebook. The
codebook check applies even when a writer selects a different notes database
or uses the evaluation server after detachment.
Conversation writes, private reads and private deletions leave receipts with
counts, without the private text or its classes. For receipts and fingerprints,
both commands use `--memory FILE` first, then `KITE_MEMORY`, then the database
recorded for a registered attachment, then the default database. After detaching,
pass `--memory FILE` to both private commands for a custom database.

The codebook lock covers screening, extraction, private storage, append
and receipt publication. A pending operation and a rollback copy in the
codebook's sidecar folder let KITE restore the previous generation after
an interruption. The database commit determines whether the new data and
receipt are visible. If append or reload fails, KITE restores the previous
XML and removes only that call's rows.

The evaluation server `kite-mcp` refuses attached files. It checks both the
registry and `<file>.kite/attached`. An `attachment-<id>` marker protects the
file while a change is pending. A separate `attachment.lock` in the same folder
serializes marker changes and checks across homes. The agent reader takes the
codebook writer's lock while copying the bytes. Use the same `KITE_HOME` for both servers.

In your own Python code, `Memory.remember` sends the dialogue to the model
provider as given, without screening. The library reads the underlying
file directly without checking attachments or enforcing agent read rules.

### Query with a plan

Use `query` on the `kite_memory` server to filter visible notes locally
without a model. For example, this finds health cards from attached memory
`team` even when shared notes fill the opening page of keyword results.

```json
{"plan":{"where":{"part":["team"],"classes":["health"]},"sort":"newest","limit":8}}
```

All plan fields are optional. Combine conditions in `where` with AND.
A list accepts any listed value except for `grep_all` and the time range.
Unknown codes that meet the field limits match nothing. Topic codes are
exact. KITE rejects invalid dates and accepts only `decision`, `todo`,
`preference`, `fact` or `lesson` for `kind`. Filters use visible fields only.

| Filter | Meaning |
| --- | --- |
| `part` | A list of sources. Use `notes` for agent notes and the attachment name for read-only notes. |
| `by` | A list of writers. Matches the writer for stored notes and the attachment name for read-only notes. |
| `kind`, `classes` | Lists of note kinds and card or released classes. |
| `time` | One period or two inclusive endpoints in YYYY, YYYY-MM or YYYY-MM-DD form with ASCII digits. Uses the event time for a shared note when present and the visible date otherwise. |
| `topics`, `entities`, `who`, `units` | Shared rows only. Up to four topic codes, 20 entity codes, three subjects or 20 session ids. |
| `grep`, `grep_all` | One case-insensitive pattern or up to four required patterns over shared text or source. Each passes the regex safety check. Maximum 500 characters each and 2,000 combined. |
| `words` | Up to 2,000 UTF-16 units of keywords. Uses recall ranking on the filtered rows, including visible card labels. |

For a merged note, `by` matches the original writer. `grep` and `grep_all`
search the shared text and the original source. `words` also searches all
visible contributors' names and sources.

`select` defaults to `notes`, with `matched` before the row limit (1 to 50,
default 20). Sort by `relevance` (default), `newest` or `oldest`. Without
keywords, relevance sorts from newest to oldest. Set `all_projects` only when the
person asks to search across projects.

Use `select: "count"` for total (`count`), shared (`shared`) and held
(`summarized`) note counts. Select `topics`, `entities`, `who`, `units` or
`classes` for up to 200 values ordered by count, then value.
Each session id appears once, with the combined count across matching
attachments. Units include the session `date` or a sorted list of `dates`
when the same id spans several days.
Use `part` to narrow the search to one attachment. Only shared rows supply
content labels. Class lists also include card labels. The `omitted` count
includes values too long to filter (200 characters for units, 32 for
classes and 64 for other lists) and any cut by the value or byte limit.
Count and list receipts record only the rule tally and call details.
Only note results record disclosed ids.

### Writing notes

| Field | What to send |
| --- | --- |
| `text` | Required. One idea, up to 2,000 UTF-16 units. |
| `kind` | `decision`, `todo`, `preference`, `fact` (default) or `lesson`. |
| `topics` | Up to eight labels without spaces, each up to 64 UTF-16 units. |
| `sensitive` | Up to eight [class names](../governance/README.md#classes) for what the note implies. Defaults to an empty list. |
| `source` | Optional quote, file reference or commit, up to 2,000 UTF-16 units. Blank means absent. |
| `scope` | `project` by default. Use `everywhere` only for a preference that applies to every project. Leave private details out. By default every agent sees only a card for a private `everywhere` preference, and no request can release its text. |
| `speaker` | `self` (default) when the words are the writer's, `other` when the text quotes or closely paraphrases what someone else said. |
| `supersedes` | Up to 100 earlier note ids to keep as history when a decision changes. |
| `valid_until` | Last day to include the note in recall and overview, in UTC. Use YYYY-MM-DD. |
| `replaces` | Up to 100 earlier note ids to erase permanently when correcting a mistake. |

For example, use `"sensitive": ["health"]` for “Move the demo, Dan’s scan is
that morning.” Leave the list empty for ordinary work. KITE adds these
classes to those it detects and applies your policy to both. The decision
is never looser than for the detected classes alone. At the terminal, use
`--sensitive health` and repeat the option for each additional class.

KITE refuses a note with an unknown class and lists the valid names in
`notice`. It refuses a note that declares a `never` class, such as `secret`,
without a keychain offer. If you remove a class from the policy, KITE treats
existing declarations of it as `ask`.

Choose either `supersedes` or `replaces` for each note. KITE refuses a note
that gives ids for both. If different notes in a batch try to supersede and
erase the same id, KITE refuses both requests and processes unrelated notes.

Most emoji count as two UTF-16 units. KITE screens text and source in note
mode, and topics in both label and note mode. One match can mark the whole
note. KITE uses [context](../governance/README.md#context-words-in-a-note)
to distinguish personal details from software terms. For example, `Priya
out for surgery until the deploy freeze ends` counts as health information.
`Priya is refactoring the medical records importer` describes software.
KITE checks values even inside code.

A field over its limit causes an individual refusal. Other valid notes can
still be stored. Over MCP, the SDK rejects the whole call if the arguments
have the wrong shape. Errors identify fields and list positions without
repeating the values.

If KITE detects a secret, it can offer to store the value in the
[system keychain](#keep-a-secret-in-the-system-keychain). In this example,
the second note contains a secret in its source and the person declines.

```json
{
  "stored": [{"index": 0, "id": "m20261205k3x9qaF1"}, {"index": 2, "id": "m20261205k3x9qaF1", "existing": true}],
  "refused": [{"index": 1, "field": "source", "code": "secret", "rule": "kite.write.secret", "notice": "KITE did not store a secret. The person can keep it in the system keychain with: kite secret add NAME"}],
  "forgot": [],
  "not_found": []
}
```

Indices start at zero. The MCP server also includes a short `title` in
each stored row. It uses up to 80 characters from the first line of the
screened draft. A keychain save replaces the value with `[secret]` and
lists the generated names in `placeholders`. The title comes from the
current submission, even on a retry or a merge.

A memory refusal names the index, deciding field,
code (`invalid`, `secret`, `never`, `forgotten`, `policy`, `not_found` or `read_only`) and rule.
The `read_only` code applies to [ids of read-only notes](#attach-existing-memory).
For a secret, the notice suggests `kite secret add NAME` or reports a
format, length or keychain problem. It never repeats the value.

A retry returns the existing id when the text matches a current note by
the same agent in the same project, scope and speaker, even if the note is
held. Superseded and expired notes cannot supply a match or a suggestion.
This also applies to expired notes written earlier in the same batch.

For plain sentences, KITE allows differences such as repeated spaces, a
final period or exclamation point, and some changes in capitalization.
Numbers, operators and punctuation inside names or dates stay significant.
For example, `Set offset to -5.` and `Set offset to +5.` are separate
statements. A close rewrite can still appear under `similar`.

When another agent remembers the same text in that project, scope and
speaker, KITE can add its name, date and source to the same note. This
requires full read access without session approval and a successful write
check on the new contribution. The existing note keeps its end date.
KITE returns its id with `existing: true`. An agent's retry can add
`sensitive` classes to its own contribution if the current write rules still
allow it. It cannot remove any. Without a bound project, agents cannot merge
or supersede one another's `everywhere` preferences.

Other writers' notes must be fully readable to match. With session approval,
a retry of another writer's note with matching text and source returns
the existing id if `sensitive`, `supersedes` and `replaces` are empty.
Any listed source on a merged note can supply that match. The writer can
also see similar notes. Session approval cannot authorize merging,
replacing, superseding or forgetting a note.
Terminal writes and separately approved [keychain offers](#keep-a-secret-in-the-system-keychain)
each create their own notes.

A newly stored note lists up to three `similar` notes the writer may read in
full, from newest to oldest, when their text is nearly the same (the close-rewrite rule
below), including notes stored earlier in the same call. The note is still
stored. Use `supersedes` when a decision changes. Both `replaces` and
`forget` reach the bound project and `everywhere` notes, within the limits
in [Forget and replace](#forget-and-replace).

For a new agent note, `may_supersede` lists up to three earlier notes with
similar words, each with its `id` and up to 160 characters of `text`. They
are often unrelated. If the new note makes one untrue, resend the same draft
with that id in `supersedes`. Ignore the rest.

KITE ranks candidates as in `recall`, by the draft's text and topics. They
are current agent notes in the same scope that the writer can read in full
without session approval, except those stored or retired in this batch.
KITE makes no suggestions without a bound project or for a draft that has
expired, sets `supersedes` or `replaces`, or saves a value in the keychain.

The writer must be able to remove every replacement target. An id retried
in the same batch is unavailable. KITE lists unavailable ids under `not_found`
and refuses that draft under `kite.write.replaces` with field `replaces`.
It leaves the targets in place and checks other drafts independently.

### Change a decision

Find the decision id with `kite recall` or `kite overview`. To move releases
to Friday and keep the earlier decision in history, run

```bash
kite remember "Cut releases on Fridays." --kind decision --supersedes m20261205k3x9qaF1
kite history m20261205k3x9qaF1
```

Repeat `--supersedes ID` as needed. Scopes must match. Only `everywhere`
preferences can be updated from another bound project.
An agent can supersede a note it wrote or can read in full without session
approval. Saved grants apply only to project notes.
If any id is out of reach or already superseded, KITE reports it
under `not_found` and refuses the draft under `kite.write.supersedes` with
field `supersedes` and code `not_found`. The terminal prints each unavailable
id. A successful change lists the earlier ids under `superseded`.

Recall and overview show only the latest decision. Use `kite history ID`
with any id in the chain to see the earlier decisions, including expired ones.
History checks the current policy, grants and session approval separately
for each revision. Held revisions show cards. A withheld starting id returns
no notes. When both ends of a link are visible, history lists the
successor id in `superseded_by`, the writer in `superseded_by_agent` and the time
in `superseded_at`. Use `--all-projects` and `--json` as for recall.
When a chain exceeds the read limit, KITE gives priority to the requested
revision and its neighbors. Run history on another visible id to see more.

### Give a note an end date

Run `kite remember "Freeze releases for the audit." --valid-until 2027-03-31`
to show the note through March 31 UTC. At midnight on April 1 it leaves
recall, overview and review. Recall reports the number of expired notes in
`expired` and overview uses `totals.expired`. Both omit zero counts and
exclude withheld notes.

Run `kite memory check` to find expired ids. To extend a note, run
`kite memory extend ID --valid-until 2027-04-30` in its project. The new date
must be later than the old date and no earlier than today. Only the person
can extend a note. A superseded decision stays in history.

### Reading notes

When a read returns notes, its compact JSON includes the bound project,
the notes and guidance to treat them as evidence. Each returned note gives
its id, action and deciding rule.

| Action | What you see |
| --- | --- |
| `share` | Text, kind, topics, scope, source when present, project when present, writer and date. |
| `summary` | A held note. You see its kind, classes, project when present, writer and date. Its text, source and topics stay private. |
| `withhold` | The note is absent from visible results and match counts. Attachment status includes it in the raw total. |

A shared or held note also carries `"speaker": "other"` when it records
someone else's words or has no recorded speaker. `kite recall` marks such a
note as someone else's words. The default policy ignores `speaker` because
recordings can misidentify speakers. Your rules can still use it.

An unresolved `ask` returns a card marked `"held": "ask"`. Only cards marked
`"requestable": true` support [access requests](#grant-access-to-sensitive-notes).
Cards from other projects and `everywhere` preferences always have
`"requestable": false`. The `held` summary counts distinct ask cards in the
reply, including those the agent cannot request. For two health cards,
the summary can look like this.

```json
{"held":{"count":2,"classes":["health"],"how":"If needed, call request_access with only the ids marked requestable and a reason."}}
```

These reads never prompt you. If none of the cards can be requested here,
the hint says so. A `summary` rule returns a card without the marker.
A grant or request cannot override `summary` or `withhold`.

When standard input and standard output are both terminals, `kite recall`,
`kite history`, `kite overview` and `kite memory review` show held notes in full under
`kite.read.person`. A withheld note stays hidden. If either stream is
redirected, KITE applies the read rules for an agent named `cli` without
using grants. These rules apply to JSON output too.

A merged note appears once. When the policy shares it, `sources` lists every
contributor's `by`, `at` and optional `source`. The original contribution also
supplies the usual top-level fields. KITE checks each writer's original
wording, source and topics under the current policy. It also applies the
policy to the union of their classes. The most restrictive result governs
the entire note, including which words can match a search. A held note
shows no sources. Even the original writer can see a card if another
contributor adds sensitive information. To release the note, one grant or
session approval must cover every class that caused a hold across all
contributions. Separate permissions do not combine.

Recall ranks visible fields by keyword relevance, with double weight for
labels and ties favoring the last committed note. Hidden words cannot produce
a match. After approval you can still search by a class shown on the card,
such as `health`. Overview counts notes by kind and shows the 20 most frequent
topics of shared notes and the 20 most frequent classes of held notes.
When a limit hides ask cards, `recall` reports their total number among
all matches in `held_matches`.

For `overview`, `recall`, `query`, `history` and successful `request_access`
replies, KITE measures the compact JSON against a budget of 16,384 bytes
of UTF-8, including totals. In `overview`, the eight newest notes get space
first, then the review examples, then the extra preferences. When a merged
note alone exceeds the budget, KITE returns its text with the newest sources
that fit. The row carries `"truncated": true` and has no top-level `source`.
For `query` with `select: "notes"`, `matched`
counts all visible matches before the row limit. Only rows within that
limit skipped for lack of space are counted under `omitted`. Vocabulary
lists have a separate cap of 200 values. Their `omitted` count includes
values excluded by the length, count or byte limits.

### Read time limits

Local reads through `overview`, `recall`, `history`, `review` and `query`
share a 10-second deadline across the server queue, lock waits and query
work. A file load or a single search
can finish before the next check. If time runs out, KITE returns an error,
records `stopped: 1` without any results and keeps completed classifications
in memory. Try a narrower search or a shorter pattern. Writes and access
requests have no query deadline. Writers wait for file locks until they
are released. If the receipt lock is busy when time runs out on a read,
KITE saves the stopped receipt in `receipts.stopped/` beside the log.
Receipt readers include it there until the next writer appends it to the log.

## Check or change the policy

The `kite-default@0.2` profile keeps detected secrets out of notes.
KITE checks [labels and values](../governance/README.md#value-secrets)
together. For example, `pin: 4831` contains a secret, while `Pin the numpy
version` does not. The checks also cover card numbers, wallet keys and
seed phrases. They can miss passwords made of plain words.

By default, agents can read their own sensitive notes in the same project
under `kite.read.own`. This requires origin `agent` and a matching writer.
KITE checks each contribution to a merged note. An unresolved `ask` gives
the reader a card unless a session approval or grant covers the hold.
Changing a class to `never` blocks reads and new writes without erasing
existing notes.

Overrides extending `kite-default@0.1` use 0.2. Your rules run after the
`never` and forgotten-note checks and before the defaults. The defaults
allow agents to read other people's words unless another rule limits
access. To hold quotes, add this rule.

```json
{"rules":{"read":[{"id":"me.hold-quotes","if":{"speaker":"other"},"then":"summary"}]}}
```

Put overrides in `$KITE_HOME/policy.json`. For example, to make mentions of a
project keyword ineligible for storage or disclosure:

```json
{"classes":{"codename":{"tier":"never","words":["bluebird"]}}}
```

| Command | Use |
| --- | --- |
| `kite policy check` | See which default your file extends or list errors by JSON path. |
| `kite policy show` | Inspect the merged profile. |
| `kite policy explain TEXT` | See the classes and rules for a note. Use `--agent NAME` to simulate that agent. |
| `kite policy test` | Run the conformance cases against the shipped profile. Use `--cases DIR` for another case set. |

```text
$ echo "Salary review moved to Friday" | kite policy explain -
classes: salary (salary) [personal event]
tier: ask
written by an agent: store (kite.write.default)
written by you: store (kite.write.default)
Simulating 'agent' without grants.
read own note in this project: share (kite.read.own)
read another agent's note in this project: summary (kite.read.sensitive)
read own note from another project: summary (kite.read.sensitive)
read another agent's note from another project: summary (kite.read.sensitive)
```

`kite policy explain` shows how the rules apply when the agent reads its own
note or another agent's note. It ignores grants. Both `kite policy explain -`
and `kite remember -` accept standard input.
An unreadable or invalid policy stops `recall`, `query`, `history`, `request_access`,
`remember` and `remember_conversation`. Run `kite policy check`, fix the file and retry. The server checks
the policy on every operation.
Overview still reports the error count and forget still works. Rule order,
recognition and overrides are described in the [policy specification](../governance/README.md).

## Grant access to sensitive notes

An agent can send eligible ids together in `request_access`. KITE checks
each id against the current rules. Expired and superseded notes are
ineligible even when a grant covers their class. KITE lists ineligible ids under
`not_requestable` and asks once about the notes that need permission.
The question names the agent, project, writers and classes and gives the
number of held notes. It labels the reason as the agent's words after
removing control characters.

| Your choice | What the agent gets |
| --- | --- |
| Allow for this session (`once`) | Read-only access under `kite.read.once` to all held notes in the approved classes in this project, including future notes. Access ends on disconnect. KITE saves no grant. |
| Allow for six months (`always`) | A saved grant for the same scope under `kite.read.granted`. A read-only server omits this choice. |
| Don't allow | No text. Until the server process ends, KITE skips questions for this agent and project if any deciding class overlaps the refusal. Declining or cancelling has the same effect. |

For a merged note, the question lists the deciding classes from every
source. If any source needs approval without a deciding class, you can
allow only that revision. The approval expires if the revision or any
contributing decision changes. A refusal also covers every deciding class.
KITE offers no six-month grant for a batch containing such a hold.

KITE returns already approved notes without asking. If a batch also needs
new permission and you decline, the entire request returns `"granted": false`
with no notes. Earlier approvals still apply on the next read.

Concurrent requests for the same classes share one question. KITE checks
the notes and attached sources again before releasing them. A token for
resuming a question lasts up to five minutes after KITE issues it. Using
the token or disconnecting ends it sooner. KITE keeps up to 64 pending
questions. Adding another evicts the oldest and invalidates its token.
KITE logs unanswered requests and lets the agent ask again. Direct
questions over a live connection have no such timer.

If the client cannot ask, KITE returns no text. For holds with deciding
classes it supplies a `kite grants add` command for you to run at a terminal.

To manage grants from a project folder, use the commands below. Add
`--project PATH` to `add` to select another project.

```bash
kite grants add --agent codex --class health --class salary
kite grants
kite grants revoke ID
kite grants revoke --all
```

`kite grants` lists active grants and expiry dates. Adding or revoking
requires a terminal for input and output. Use the printed id to revoke one
grant. `--all` revokes grants across every project in this memory for the current KITE home.

Each grant lasts 182 days. One grant for this agent and project must cover
every class that caused the hold. For example, a note held for health and
salary needs both in the same grant. Grants cannot release `everywhere`
preferences, notes from another project or holds without a deciding class.
KITE ignores expired grants and drops them on the next grant change.

The local database stores grants. Damaged or unreadable grants give no
access. Use `kite grants` or `kite memory check` to diagnose a problem.

If `kite memory check` reports an interrupted change, retry with the same
memory. Affected grants give no access. Before the next change, KITE
cancels an unfinished grant or completes the revocation and writes missing
receipts. Bulk revocation stays in effect while receipts are pending.

## Keep a secret in the system keychain

KITE refuses the original text containing a secret. Over MCP, `remember`
can ask once per batch whether to keep the values. The prompt shows the
agent, project, classes, kinds of secrets and number of affected notes.
It leaves out the values.

With **Keep**, KITE stores each value in the system keychain, preserving
line breaks. It generates a name from the agent, secret type and four
hexadecimal digits. It substitutes `[secret NAME in the system keychain]`
in the text or source. Redacted topics move into the text because topic
labels cannot contain spaces.

KITE screens the resulting note. On success it returns the placeholder
under `stored` without a refusal for the original. Approving the same offer
twice creates two keychain items and two notes with distinct ids.

KITE refuses secrets if you decline or cancel, the client cannot ask, or
the keychain is unavailable. Overlapping matches or more than three matches
in a batch also prevent storage. Each repeated topic counts. KITE refuses
any note that would retain a plain copy in its text, source, topics,
`replaces` or `supersedes` ids. Unrelated notes can still be stored.

To keep a value out of the agent's conversation, enter it at a terminal.

In a project folder, use a non-sensitive name. Start it with a letter or
digit and use up to 96 ASCII letters, digits, dots, underscores or hyphens.

```bash
kite secret add staging --note "Used for release builds."
kite secret list
kite secret show staging
kite secret remove staging
```

All four commands require a terminal for input and output. Enter the value
at the hidden prompt. KITE uses `/usr/bin/security` on macOS and `secret-tool`
on Linux. On Windows it uses Credential Manager. Credentials stay on this
computer and can hold up to 2,560 UTF-8 bytes. Secret names are case-sensitive
on all three platforms. The keychain service is `memoket-kite`.
Each new item has a unique account tied to the memory and name. The `.xml` and
`.sqlite3` paths for the same memory share a keychain account, so migration
preserves existing accounts. To find an item indexed with different
capitalization, pass the original spelling to `--memory`.

The project note reads “A secret named staging is kept in the system keychain.”
Its source is `keychain:staging`. KITE appends the optional note and screens
the placeholder like any other note. Keep secrets out of the name and the
optional note. Agents can see the placeholder under the usual policy.
Forgetting it leaves the keychain item in place. The list marks a missing
placeholder. Use `show` to display a value and `remove` to delete the keychain
item and any remaining placeholder. When several names share a note,
removing one deletes the note and leaves the other keychain items in place.
The database records the name, memory id, placeholder id and creation time.
Remove a name before reusing it.

KITE confirms that each new account is unused. It records the account
identifiers and salted fingerprints of the exact values before writing the
batch. These private records stay beside the receipt log, outside portable
exports. Keep this folder with the database.
If there is no recorded account identifier, KITE uses the memory prefix and name.

SQLite commits each batch of names and placeholders together. Removal
records the request when it erases the placeholder, even if the note is
already gone. `kite memory check` reports interrupted changes. Run
`kite memory repair` with the same memory and home. Repair keeps committed
items and finishes pending removals or cleanup of incomplete writes.
It verifies the account and exact fingerprint before deletion. A changed
item or an uncertain lookup leaves the name reserved for another attempt.

If the keychain confirms that the item is absent, removal clears the local
records. If the result is uncertain, the name stays on the list even if
the placeholder is gone. Check the keychain and retry removal. If you
verify that the item is absent, run `kite secret remove staging --confirm-missing`
to clear the name and any remaining placeholder without changing the keychain.

## Forget and replace

Run `kite forget ID --reason private` to remove a note and its unused sources
and topics. You can forget any note of the bound project and any `everywhere`
note. Add `--chain` to erase all linked decisions, including earlier ones.
Forgetting one decision keeps the remaining links connected where possible.
Forgetting the newest decision leaves the older ones in history.

An agent can forget or replace a note it wrote or may read in full
without session approval. For another writer's held note, it needs a saved
grant. On a merged note it can remove only its own contribution. If others
remain, the note keeps its id and the result lists it under `withdrawn`.
If the original writer leaves, the next writer's wording and source become
the main entry. The last contributor removes the note.

An agent must start a chain forget at a note it can erase or withdraw from.
KITE follows links in both directions and checks each note separately.
A readable note shared by other writers can connect two decisions the
agent can erase. That shared note stays in place.
At the terminal, `kite forget` removes the note and all its sources.

KITE keeps a tombstone with the id, time, writer, reason and salted
fingerprints of text and source. A source withdrawal has its own tombstone.
Agents cannot write the same text back in either field. KITE also blocks
close rewrites until it [prunes their fingerprints](#prune-fingerprints).
At least three three-word runs (three-character runs in CJK text) must
match and cover at least 80% of the smaller fingerprint set. KITE does not
detect paraphrases. A refusal with code `forgotten` tells the writer that a
forgotten note said nearly the same. A retry of a note that is still stored
returns its id even when a forgotten note resembles it.

Sources that simply point somewhere can be reused. Examples include
`file:src/app.py`, `https://example.com/runbook`, `src/app.py`, `src/beacon/`
and a 7 to 40 digit hex commit id such as `3f2a9c1`. Other sources, including
quotes without spaces, are fingerprinted. Erasing a note with `replaces` leaves no
fingerprints, so a correction can reuse its wording. You can also re-enter
a forgotten note yourself with `kite remember`.

KITE validates a forget, source withdrawal or permanent replacement and records a pending erase in the
same transaction. If clearing the record could affect notes, KITE tests
that step before discarding any copies. A failed check leaves the database
and [snapshots](#snapshots-and-repair) unchanged.

Before committing, KITE removes snapshots, the recorded XML migration
backup, damaged copies and backups kept by imports. If any removal fails,
the database stays unchanged. Copies already removed stay deleted. Retry
the operation after resolving the error.

SQLite clears deleted content. KITE checkpoints the database and truncates
the write-ahead log before clearing the erase record. If clearing it could
change the memory, KITE validates the result again. The next snapshot
contains the remaining notes. Transcripts, external backups, synced copies
and exports you made may still contain the original text.

An open query can delay the checkpoint. After five seconds, KITE reports
that the change committed and the receipt was written, but erasure is
incomplete. An interruption after commit can also leave an erase pending.
Use `kite memory check` to see the repair command. Close the other query
and run repair, or let the next write or import finish the erase.

## Keep the memory healthy

KITE points out notes that may be stale and never removes one on its own.
A note is due for review when it is:

| Reason | Rule |
| --- | --- |
| `similar` | The older of two near-identical notes in the same project and scope. Only notes the reader may see in full are compared, each with at most 2,000 notes that share its wording. |
| `old-todo` | A todo older than 30 days. |
| `unused` | Older than the review interval with no recall, query or history result in that interval. The default is 90 days. |

`overview` adds a `review` object with the count and up to five due notes.
It compares only the newest 500 shared notes per project and scope for
near-duplicates. Use `kite memory review` for the full comparison.

Set `KITE_UNUSED_DAYS` to a whole number from 1 to 365000 to change the
interval. KITE requires continuous receipt history for the full interval.
After a missing log, a damaged receipt or an incomplete line, KITE counts
known reads but waits for a full interval of intact records before calling a
note unused. Opening overview or review does not count as a read. Unused
notes remain available. In `kite memory review --json`, `usage_since` is
the start of the continuous history used for that review, or `null` if
there was none. The review's own receipt counts toward later reviews.

| Command | Use |
| --- | --- |
| `kite memory review` | List every due note with its reason and print `kite forget` commands, at most 100 ids each, for the due notes reachable from this folder. `--all-projects` widens the list. |
| `kite memory check` | Check the database, grants, secret names, salt, permissions and receipt logs. List expired and unused ids, note count, file size and number of snapshots. Expiry and inactivity alone leave the exit status at zero. |
| `kite memory extend ID --valid-until YYYY-MM-DD` | Extend a dated note, including one that expired. |
| `kite memory prune` | Retire eligible fingerprints for close rewrites. Add `--every-days N` to skip runs that are not due. |
| `kite memory repair` | Restore a damaged or missing file from its newest good snapshot, and tidy the memory's folder. See [Snapshots and repair](#snapshots-and-repair). |
| `kite memory export PATH` | Archive notes, receipts and any salt and policy files. `--jsonl` writes full note text, including held notes, without read screening or receipts. See [Back up and move](#back-up-and-move). |
| `kite memory import PATH` | Install an export. `--replace` replaces a memory that has notes and keeps it to go back to. `--accept-policy` accepts only a policy mismatch. Local write checks still apply. |
| `kite memory projects` | List the projects that have notes, with ids, note counts and the newest note. |
| `kite memory move ID` | Run inside a project's new folder to move the notes of its old id there. |

A project's id comes from its folder path, so moving or renaming the folder
starts a new project. Use `kite memory projects` and `kite memory move` to
bring the notes along.

### Prune fingerprints

KITE keeps forgotten ids and salted digests for exact matches. After 365
days, it can discard the larger sets of fingerprints used to detect close
rewrites. A close rewrite may then pass the write check. Exact matches
remain blocked. KITE checks snapshots and defers pruning if a copy could
restore the text or cannot be checked. Kept archives, migration backups,
damaged copies and unfinished erasures also delay pruning.

Run `kite memory prune` once or let `kite memory repair` check for eligible
fingerprints. For a scheduled check, have your scheduler call
`kite memory prune --every-days 30` daily. KITE uses the last pruning receipt
to skip calls until 30 days have passed. If that receipt rotates out of the
log, KITE checks again. Each run has a unique id and records the number
of tombstones it pruned or deferred. Use `--json` for the result, including
whether KITE skipped the run. If receipt delivery is interrupted after
pruning, the next pruning run or repair uses that id to finish delivery once.

## Receipts and conversation notices

`kite receipts` shows the last 20 calls. Use `--last N` to change the count,
`--project DIR` to filter by project, or `--json` for the stored JSON lines.

```text
$ kite receipts --last 3
TIME                  AGENT        CALL                   PROJECT       RESULT
2026-12-05T08:12:03Z  codex        recall                 a1b2c3d4e5f6  1 shared, 1 withheld
2026-12-05T08:14:40Z  claude-code  remember               a1b2c3d4e5f6  1 stored, 1 already stored, 1 refused
2026-12-05T08:15:02Z  claude-code  recall (all projects)  a1b2c3d4e5f6  2 shared, 1 held
```

Receipts record ids, actions, rules and counts, including requests that
release no text. A `remember` receipt lists the ids it superseded or merged.
A `forget` receipt distinguishes source withdrawals from full erasures.
Attach, detach and successful conversation write receipts identify the
memory by name in `attached`.
Each individual disclosure under `kite.read.granted` identifies the grant.
Receipts for count and vocabulary queries list rule totals without grant ids.
Grant and revocation receipts include the agent, classes, project id,
decision method and grant id when applicable. The `how` field distinguishes
session approval (`once`), a saved grant from a prompt (`ask`) and a terminal
grant (`cli`). Receipts omit text, topics, sources, queries, the agent's
reason and paths. KITE flushes the receipt before returning data.
If KITE knows a note write committed before its receipt failed, the error
says the memory was changed. An interrupted attachment change can have an
uncertain outcome. Run `kite memory attached` before retrying. Under the
registry lock, KITE accepts an already published registry change. For an
unpublished change, KITE checks the pending operation id against the receipt
log. A matching receipt commits the change. Otherwise KITE rolls it back.
KITE updates the markers to match the result.
The receipts command skips an incomplete final line and reports it.
KITE accepts only regular, single-link receipt logs. The same check applies
to reads, appends, rotation, merges and exports.

The [Claude Code plugin](../plugins/kite/README.md) shows each note below
the tool row. Held notes have a mask and a class label. Hover to see the
writer or attachment name. The terminal uses one line. When the plugin
matches a `request_access` question to held notes, a card above the choices
shows the reason, the classes awaiting approval and any writers already
disclosed. Held text and titles stay hidden.

After you trust its hook, the [Codex plugin](../plugins/kite-codex/README.md)
can show one line for eligible local `kite_memory` calls. It lists up to three
shared titles and counts held notes by class. Duplicate or oversized events
can be skipped. Long lists show how many classes were omitted.

## Files, backups and limits

`KITE_HOME` defaults to `~/.local/share/kite`. Use an absolute path or a path
starting with `~/`. The memory commands and `kite mcp` accept `--home DIR`,
`--memory FILE` and `--project DIR`.

| Default path under `$KITE_HOME` | Contents |
| --- | --- |
| `policy.json` | Optional policy changes. |
| `attached.json` | Attachment names, paths, projects, notes database paths and keys for note ids. |
| `attached.json.lock` | Readers and writers need write access to the KITE home to lock an existing registry or pending change. |
| `attached.pending.json` | Local operation id, attachment details and receipt log path needed to finish an interrupted change. |
| `grants.json.lock` and `secrets.json.lock` | Locks for updates to local grants and keychain entries. |
| `grants.json.kite/pending.json` | Details of a grant change while its receipts are pending. |
| `memory/agents.xml.kite/pending-secrets.json` | Pending keychain accounts during a write or recovery. |
| `memory/agents.xml.kite/account-*.json` | Local account identifiers and salted fingerprints for committed items. |
| `memory/agents.xml.kite/muse.json` | The project shared with [Muse](#share-a-project-with-muse-on-mac), its file and what KITE last wrote there. |
| `memory/agents.sqlite3` | Notes, revision history, sources, topics, projects, tombstones, memory metadata, access grants and the index of secret names. Secret values stay in the system keychain. |
| `memory/agents.sqlite3-wal` and `memory/agents.sqlite3-shm` | SQLite's write-ahead log and shared memory index while in use. |
| `memory/agents.xml.kite/` | Writer lock, fingerprint salt, `receipts.jsonl` with up to three rotated logs and their lock file, `snapshots/`, any damaged file kept by a repair, any memory replaced by an import and, while an import is cut short, its record `import.json`. |
| `kite.json` | The path of the `kite` command, written by `kite setup` for handoff in Claude Code. |
| `kite-memory.zip` | The skill packed for upload in Claude Desktop, written by `kite setup claude-desktop`. |
| `handoffs.jsonl` | [Handoff](handoff.md) receipts, rotated the same way, beside `handoffs.1.jsonl` to `handoffs.3.jsonl` and `handoffs.jsonl.lock`. |

Use `--memory FILE` to choose a database or set `KITE_MEMORY` to an absolute
path. A relative `--memory` path starts in the current folder. Both
`--memory shared.xml` and `--memory shared.sqlite3` use `shared.sqlite3`
and the same `shared.xml.kite/` folder for the salt, receipts, lock and
snapshots. Other filenames select the database directly and use the full
filename plus `.kite` for the folder beside it. On Unix the folder that holds the
memory may be a symbolic link to a folder, as `~/Dropbox` is on macOS. KITE
opens the folder it leads to and keeps its files there.

On a case-insensitive filesystem, `shared.SQLITE3`, `shared.XML` and
`shared.sqlite3` share a database, lock, salt, receipt log and snapshots.
On a case-sensitive filesystem, `shared.SQLITE3` is a separate database.

SQLite reserves the suffixes `-wal`, `-shm` and `-journal` beside the
database. If you have a database named `research`, avoid naming another
memory `research-journal`. KITE refuses to use those paths for another
memory and reports any unrelated nonempty file in those locations.
These checks follow the filesystem's case rules.

### Migration from XML

When KITE finds `agents.xml` and no database, the process that opens the
memory takes the writer lock, validates the XML and imports it in one
transaction. KITE checks each revision and contributor against the current
write rules. An invalid policy or a refused note stops the entire migration
and leaves the original XML in place. Other processes wait for that migration. KITE records a
`migrate` receipt and keeps the original as a private backup beside the
database, for example `agents.xml.migrated-20261206T093000Z`, and records
its name in the database. Subsequent opens use the database. The next
forget or note replacement removes the recorded XML backup.
`kite memory check` reports a backup that other users can read, and
`kite memory repair` makes it private.

KITE looks for `grants.json` and `secrets.json` in `$KITE_HOME` and beside
the database. It records a migration receipt and keeps a private, timestamped
backup. Each memory imports only its own keychain names. KITE leaves the
other entries in a private `secrets.json` for their memories to import.
The database keeps grants and secret names separate for each KITE home.
It retains the original XML filename for keychain lookups, including the
case of the extension. Secret values stay in the keychain.

If an index is damaged or conflicts with a previous migration, `kite memory
check` names the file. Move it aside and review it before writing again.
KITE leaves existing notes readable. Repair stops at the conflict and
preserves the live database. If the database itself has damaged access
rows, repair restores just the affected tables from a valid snapshot
and keeps the live notes.

You can keep using an existing `--memory` or `KITE_MEMORY` path ending in
`.xml`. KITE migrates the file at that path. If the XML is damaged, KITE
leaves it in place and reports the [repair command](#snapshots-and-repair).
KITE also imports notes outside the write limits. Reads withhold them,
`kite memory check` counts them and you can forget them.

KITE recognizes `.xml` paths for migration, including `.XML` on file systems
that ignore case. Other names select the database directly. If a KITE 0.2
XML memory has another extension, KITE leaves the file in place and suggests
a new name. Rename the file and its `.kite` folder together, for example
`team-memory.xml` and `team-memory.xml.kite`, then use the new path.

If a database and an unrelated XML memory share the same base name,
`kite memory check` reports the conflict. Move the XML file aside before
using the database.

### Storage and access

KITE uses SQLite in write-ahead logging mode with full synchronization.
Writers take the sidecar lock to coordinate database transactions, snapshots
and imports. Readers see a consistent committed version without taking that
lock. Receipt appends use a separate lock. The JSON lines log rotates at
4 MiB and retains up to three older logs, about 16 MiB in all.
`kite receipts` reads the current log and its archives.

On systems with Unix permissions, KITE creates private folders (0700) and
files (0600), including the database, SQLite's auxiliary files and snapshots.
Databases and logs must be regular files with a single hard link. Point
`KITE_MEMORY` at the file itself.
KITE rejects sidecars and locks that are symbolic links, junctions or owned
by another account. It checks the path, file format and any neighboring XML
memory before creating the sidecar folder or changing permissions.

KITE uses schema version 4. The next read or write upgrades a version 1, 2
or 3 database in one transaction. KITE 2.0.1 and earlier cannot open it
afterwards, so restart agents that were running before the upgrade. Existing
notes keep their contributors, end dates and history and start with no
declared classes. A damaged grant or secret name does not block the upgrade or
ordinary reads. Run `kite memory repair` to restore the damaged table from
a snapshot. A memory check reads the existing schema without upgrading it.
KITE can restore snapshots from every earlier version.
Upgrade KITE if it reports a newer schema.

A missing or mismatched salt for forgotten fingerprints or
an unknown tombstone version stops writes. A note with a field longer than
the write limit is withheld from every read and counted by `kite memory check`.
Missing or non-text values in required text fields stop reads and writes.
The error includes a repair command.

### Snapshots and repair

Before a write commits, KITE runs SQLite's `PRAGMA integrity_check` and
`PRAGMA foreign_key_check`. It validates the grants and secret names and
checks that KITE can load the codebook generated from the database.
If validation fails, KITE rolls back the write and keeps the snapshots.
The error includes the repair command.

At the start of an edit, KITE checks every note against the loader's rules.
For a UTF-8 database with KITE's own schema, KITE can load just the added
notes and the entire forgotten list when it can account for every change.
KITE reads back the exact rows it inserted and checks for matching note
or source line IDs in the original rows. If any check is inconclusive,
the full loader decides whether the write can proceed. Changing history,
source contributions or an existing end date, moving notes to another
project or using the edit's SQLite connection directly also
requires a full load. Migration, import, export, repair and
`kite memory check` always load the whole memory.

After each committed change, KITE uses SQLite's backup API to create a
private snapshot in `snapshots/` inside the sidecar folder. It checks the
copy for database integrity and broken references, moves it into place
under a name such as `000001.sqlite3` and keeps up to three snapshots.
A copy that fails the check never replaces an older snapshot. If the disk
fills up and a snapshot cannot be saved, the committed change stands.
`kite memory check` compares the newest snapshot with the database,
including the access tables and migration records for every KITE home.
The next write or `kite memory repair` creates a missing current snapshot.

`kite memory check` reports symbolic links and extra hard links to
snapshots. Repair and ordinary snapshot rotation remove only the managed
name. An extra hard link blocks a forget, source withdrawal or permanent replacement because the other
name would retain the forgotten text.

Before writing, KITE removes staged copies left by an interrupted writer.
Cleanup touches only names KITE assigns to its files and the migration
backup the database records. On systems with directory descriptors, KITE
checks and opens the folder once and removes files relative to that
descriptor. A forget or note replacement stops before commit if KITE cannot
list a folder, an old copy has a second name or KITE cannot remove one. On
Windows, KITE retries for about a second if another program holds a copy
open.

When creating or restoring a database, KITE removes stale SQLite files so
the new database cannot replay an old journal or write-ahead log. If the
target appears or disappears while KITE prepares the replacement, KITE
stops without replacing it.

A damaged database or a missing database with snapshots blocks normal use.
Run the repair command printed in the error. These commands check and
repair the default memory.

```bash
kite memory check
kite memory repair
```

Repair looks for the newest usable snapshot. SQLite snapshots must pass
`PRAGMA integrity_check` and KITE's checks on notes, projects, forgotten
fingerprints, grants and secret names. Repair also accepts older XML
snapshots. It skips damaged snapshots and stops if a snapshot is inaccessible
or requires a newer version of KITE. If none passes, the database stays as
it is. Restore an export with `kite memory import` in that case.

When repair restores a snapshot, it reports the snapshot and note count and
keeps a private copy of the damaged file as `damaged-TIME.sqlite3` or
`damaged-TIME.xml` in the sidecar folder. The next forget or note
replacement removes that copy. Repair also removes abandoned staging
files, completes interrupted receipt rotations and merges, finishes an erase
that another program's open read held up, and restores private permissions
on KITE's files. It also [prunes eligible fingerprints](#prune-fingerprints)
in a healthy database.

Forgotten notes keep fingerprints of their text and source that only the salt
can match. If the salt is lost while a forgotten note keeps a fingerprint,
every write stops. When there is
no backup of the salt, and no salt an import kept matches, `kite memory
repair --drop-fingerprints` removes the fingerprints and keeps each tombstone's
id, time, writer and reason, so writes work again. Agents can then write the
text of those forgotten notes back, so forget such a note again if it returns.
The option does nothing while the fingerprints still match the salt.

An import keeps the salt of the memory it replaces as `replaced-TIME.salt`.
If that memory's file comes back later without its salt, as from a backup of
the file alone, writes stop and their error names `kite memory repair`, which
puts the matching kept salt back, keeps the one it replaces as
`damaged-TIME.salt` and leaves every fingerprint in place. While an import is
cut short, repair tidies the folder, prints the commands that finish or undo
the import and changes nothing else. An import that kept nothing to go back
to is ended instead, and the memory stays as it is.

### Back up and move

After restoring a copy of the memory folder, run `kite setup muse --off`. To
go on sharing with Muse, share the project again.

Archives include receipts and placeholder notes. Grants, the index of secret
names and keychain values stay on this computer. Import preserves the
destination's local permissions and keychain items. On another computer,
grant access again.

Use `kite secret list` to find placeholders without a local entry. If a
different KITE home manages the item, use that home. On another computer,
move the notes with `kite memory move` if the project path changed. In the
placeholder's project, run `kite forget ID --reason private`, then
`kite secret add NAME` and enter the value at the prompt.

`kite memory export PATH` writes a private gzip-compressed tar archive.
KITE generates `agents.xml` from the database in KITE's governed XML
format. It includes every revision, including expired notes. Optional
attributes on each fact carry the end date, successor, time and writer of
the change, additional sources and each writer's declared classes.
The XML and the manifest's `memory_format` use version 2 if any contribution
declares a class or a history link crosses projects. KITE 2.0.1 refuses
these archives. Other archives keep format 1. The archive also contains the
fingerprint salt when present, receipt logs, the KITE folder's `policy.json`
when present and `manifest.json`.
The manifest lists the format versions, note and tombstone counts, policy
fingerprint, file sizes and SHA-256 checksums, export time and KITE version.
Keep the archive private because it contains the full text of every note.
Export checks the memory, salt and each revision against the local import
rules. If a revision matches a forgotten note or another write rule refuses
it, KITE reports the rule and writes no archive. A different policy at the
destination can still block an import. If the local policy changes during
validation, run the import again.

Export creates an archive with mode 0600 on Unix or owner-only access on
Windows. It refuses to overwrite existing files. KITE flushes the archive
and removes it if writing fails.
A crash can leave a partial archive behind. Import reads the entire gzip
stream and checks the final checksum and length to detect incomplete files.

An archive can contain up to 64 MiB of XML, 8 MiB per receipt log and
128 MiB in total. Export and import limit the combined number of `<` and
`=` characters in the XML to 4,194,304 and at most eight per byte of
the compressed archive. KITE requires UTF-8 XML without document type
declarations, comments or CDATA sections. Import accepts only plain file
entries, rejects extended tar headers and checks every note's field limits
before indexing it.

`kite memory export notes.jsonl --jsonl` writes every note with its full text
as JSON lines instead: one object per note with `id`, `kind`, `text`, `topics`,
`source`, `scope`, `project`, `project_name`, `by`, `at`, `origin`, `speaker`,
`trust`, `valid_until`, `superseded_by`, `superseded_at`,
`superseded_by_agent`, `sources`, `primary_id` and `sensitive`. The main fields describe
the original contribution and `sources` holds any additional ones, each with
its own `sensitive` list. JSONL has no format version. It bypasses read
screening and includes held text. It contains no receipts and has no limit
on the number of notes.

`kite memory import PATH` accepts current archives and archives from KITE
0.2 with `memory.xml`. Import checks the manifest, sizes, checksums, XML
structure, field limits, fingerprint salt and policy. The XML must contain
one timeline. It can also include one topic vocabulary and one list of
forgotten notes. Each
source line belongs to exactly one note in its session. A note cannot also
be listed as forgotten. KITE validates the scope, project id and UTC
timestamps in the archive. Older notes without a scope or timestamp
default to project scope and the session date. History links cannot cross
scopes or form cycles. Linked project notes must share a project id.
Each additional spelling must match the shared statement.

Before replacing a memory, KITE checks every incoming revision and source
against the local forgotten ids and fingerprints. It refuses an archive
that would restore them. An archive using the same salt must also preserve
the local protection against rewrites. Replacing the memory with an independent
one that has its own salt selects that memory's forget history after the
check.

KITE installs the notes and tombstones in one database transaction. It
records the archive's SHA-256 in the sidecar's `import.json` until the
import finishes. If the memory contains notes or tombstones, add `--replace`.
KITE saves the current memory as `replaced-TIME.tar.gz` in the
sidecar folder, saves its salt as `replaced-TIME.salt` when present, flushes
the files and reads back the archive to verify it. After recording the
import, KITE removes old snapshots, damaged copies and older kept exports.
It preserves the archive it reads.

If the database is missing or damaged, KITE uses its newest valid snapshot
and a matching salt to create the backup. It also saves any damaged database
as `damaged-TIME.sqlite3` or damaged legacy file as `damaged-TIME.xml`.
If KITE cannot read a file or snapshot, finds a newer format or cannot
match forgotten fingerprints to a salt, it stops before replacing anything.

If a damaged database has no snapshots, import can restore an export but
cannot offer an undo command. It keeps the damaged file and any salt. Copy
them elsewhere before the next forget or replacement removes them.

To go back, run the `kite memory import --replace` command that import prints.
Once the import finishes, KITE checks that kept copy like any other archive.
It refuses to restore a note or source that the current memory records as
forgotten. Ordinary writes leave the kept export in place. It holds the
old memory's full text, so the next forget, source withdrawal or
permanent replacement deletes it like every snapshot. To keep it longer, copy it elsewhere
before replacing the memory.

An interrupted import blocks writes and exports. Run the same import again
to finish it, or import the kept copy with `--replace` to go back. KITE
checks the SHA-256 recorded in `import.json`, so a copy of the same archive
at a different path works. It refuses unrelated archives until the import
finishes. `kite memory check` and `kite memory repair` print the available
commands.

If the exported notes and tombstones match the local memory, KITE keeps the
database and backups, even with `--replace`, and skips the import receipt.
The comparison uses stored content, so it also works for KITE 0.2 archives.
KITE merges receipts, finishes pending erasures and restores the exported
salt if needed. It saves any intact salt it replaces as `damaged-TIME.salt`.
Merging older receipts can document earlier reads. It cannot extend the
period of continuous local receipt history.

Two memories are never merged: import one and add notes from the other with
`kite remember`. The export's receipts are merged with the memory's own by
time, and a receipt found in both is kept once. Only receipts are merged, each
written again from its fields alone: a time, names, ids, policy outcomes and
counts. Other lines, and an incomplete last line, are skipped and counted. The
merged logs are written in full to `receipts.merging/` in the sidecar folder
before they replace the logs, and the next receipt write finishes a merge that
was cut short. A merged log stays in that folder until it is in place, and the
merge counts as done only when every log matches the size and SHA-256 it was
written with. Cleaning up a merge that was not whole removes only the names a
merge gives its files.

Before installing notes, KITE writes one import receipt. Resuming a
partially completed import reuses that receipt. The receipt records how far
back the export's history of note use reaches. This date carries through
successive imports. When imports share a timestamp, KITE uses the latest
start date among them. Review waits for a full interval of recorded history
before calling an imported note unused.

Policy rules live in `policy.json` in the KITE folder, not in the memory, and
import leaves the rules of the new folder as they are. Import compares the
policy fingerprint in the manifest with the policy in effect in the new
folder. When they differ, a note the old rules held could be shared under the
new ones, so import says how the rules differ, such as other read rules or
classes, and refuses before it changes anything. Review the new folder's rules
with `kite policy show --home FOLDER`. If you want agents to read the notes
under those rules, add `--accept-policy`. Import prints the difference before
it installs anything. `import.json` keeps that choice, so finishing an import
cut short needs no second confirmation.

KITE still checks every revision and contributor against the destination's
write rules, even with `--accept-policy`. An invalid policy or a refused note
stops the whole import so that revision links and sources stay together.

Import suggests copying the exported `policy.json` only when applying it to
the installed defaults reproduces the exported policy. In that case, extract
it into an empty folder with `tar -xzf PATH policy.json`, check it with
`kite policy check --home FOLDER` and review `kite policy show --home FOLDER`
before copying it into the new KITE folder and importing again. When the
defaults differ, copying the override alone cannot restore the old rules.

To move to another computer, export on the old one, copy the file, install
KITE and run `kite setup` on the new one, carry or review the policy as above,
then run `kite memory import PATH`. A project's id comes from its folder path.
If a project lives at another path on the new computer, run
`kite memory projects` and `kite memory move ID` from its folder.

For a backup while agents are running, use `kite memory export`. To make
a file-level backup, stop all processes using the memory and copy the
whole memory folder, including the database, any SQLite auxiliary files and
the sidecar folder. A committed change may still be in the write-ahead log.
A file-level backup includes the grants and secret name index. Keep the
salt with the database so KITE can check forgotten fingerprints.

### Windows

Use a local drive with Windows access controls, such as NTFS. KITE grants
only your account access to its memory folder, database, receipts, snapshots,
migration backup and exports. New files and subfolders inherit that rule,
including SQLite's write-ahead log and shared memory index. `kite memory check`
reports broader access and `kite memory repair` restores the rule on managed
files and folders. For a custom database in an existing folder, give only
your account full access to that folder and its children. KITE leaves that
folder's permissions to you.

KITE takes separate exclusive locks for writes and receipts. It retries
blocked file moves and removals for about a second. Close other readers
before retrying a blocked operation. KITE clears the read-only attribute
just before removing or replacing a file it owns. It flushes files and
skips directory fsync, which Windows does not provide.

Before replacing a database, repair lists the original files in
`recovery-*.json` in the sidecar folder and moves them to `displaced-*.bak`.
After installing the replacement, repair renames the record to
`published-*.json` and removes the copies and the record. If an interruption
leaves either record, KITE blocks writes and reports the files.
Keep the whole folder together. The record lists the replacement's volume
and file ID and maps each copy to its original path. Check which database
is in place before restoring any files. Never put an old WAL beside a new
database. Move the recovery files aside only after verifying the database.

KITE refuses reparse points, including junctions, at managed file and folder
names. It holds the folder open during cleanup and checks its identity.
Windows lacks descriptor-relative removal, and SQLite opens files by path.
Keep parent folders under your control and avoid moving them during use.

`kite setup` finds `kite.exe` and prints commands for PowerShell. The hooks
and server use separate arguments or environment variables to pass paths.
On Unix, printed commands use POSIX shell quoting.

### Access limits

The database stores note text without encryption. Any process running as you,
including an agent with shell access, can read or change it. Governance
guards against accidental disclosure through KITE's tools. The host
controls filesystem sandboxing.
Recognition covers listed terms and formats.
Forgetting reaches the memory file, its folder and the file for Muse. Existing transcripts,
model contexts, exports and other backups can still contain the original text.

Use [the shared memory Python API](api.md#shared-agent-memory) for the same policy checks as the CLI.
`Memory.load`, `memoket_kite.research.Codebook.load` and the [evaluation server](mcp.md#engine-evaluation)
refuse a governed XML file, checking the `governed` marker in the same read that
loads it. The following interfaces apply the read policy:
`kite recall`, `kite overview`, `kite history` and `kite memory review`, the `kite_memory` MCP
server, and the `recall`, `query`, `overview`, `history` and `review` methods of the shared memory
Python API. Full-text exports can include held notes without read screening.

## Remove it

If you shared a project with Muse on Mac, remove its file first:

```bash
kite setup muse --off
```

To stop Muse asking for the file, tell it to forget the sentence you pasted.
If you connected Grok Bot, delete each KITE connector in its app.

Run the commands for each host you connected:

```bash
claude mcp remove --scope user kite_memory
```

```bash
codex mcp remove kite_memory
```

For the other agents, delete the `kite_memory` entry (`kite-memory` in Gemini
CLI) from the file that `kite setup NAME --print` names.

The same preview names the `kite-memory` skill folders the agent reads, such
as `~/.claude/skills/kite-memory` for Claude Code (under `$CLAUDE_CONFIG_DIR`
when you set `CLAUDE_CONFIG_DIR`), `~/.copilot/skills/kite-memory` for Copilot
and the shared `~/.agents/skills/kite-memory`, which Codex and most other
agents read. Delete a skill folder only when no connected agent reads the same
folder. A link or a shared profile folder makes two agents read one folder:
when `~/.claude/skills` links to `~/.agents/skills`, or when
`CLAUDE_CONFIG_DIR` or `COPILOT_HOME` is `~/.agents`, that agent's skill
folder is the shared one. For Claude Desktop, remove the skill in Customize >
Skills. The plugins are removed with `claude plugin uninstall kite@memoket`
and `codex plugin remove kite@memoket`.

Disconnecting an agent keeps the data. To discard grants and keychain
items, run `kite grants revoke --all` and `kite secret remove NAME` for each
name before deleting the database.

To erase the shared memory for all hosts, stop all agents using it. In the
same KITE home, run `kite memory attached` and then `kite memory detach NAME`
for each listed name. Detaching removes the `<file>.kite/attached` marker
and leaves the original codebook intact. Once the list is empty, remove
`attached.json` and `attached.json.lock` if present.

Detaching leaves private entries in place. Use `kite memory private PATH`
and `kite forget --private PATH SESSION_ID` to erase individual sessions.
After detaching, pass `--memory FILE` to both commands for a custom
database so receipts and fingerprints go to the intended location.
For a full erase, stop all servers using the codebook and remove
`<file>.kite/private.sqlite3` and its `-journal`, `-wal` and `-shm` files if
present. Remove `conversation.pending` and `conversation.previous` in that
folder along with any interrupted staging files. Remove the XML file
separately to discard the screened text and facts. Repeat for each codebook you want to clear.

Remove the database, its `-wal` and `-shm` files if present, any legacy XML or JSON
files and migration backups, and the matching `.kite` folder with its
snapshots, salt and receipts. Remove `grants.json.kite/`, `grants.json.lock`
and `secrets.json.lock` if no other memory uses them. Remove `policy.json`,
`kite.json`, `kite-memory.zip` and every `handoffs*.jsonl` file with
`handoffs.jsonl.lock` separately if you also want
to discard your rules, the Claude Code plugin's link to `kite`, the packed
skill and the handoff receipts.

## Code layout

Start in `src/memoket_kite/agent/`. The package exports the public Python
API. Follow a call from `commands.py` (CLI) or `mcp.py` (MCP) to
`AgentMemory` in `memory.py`. Public inputs and limits live in `notes.py`.

- **Read or write a note.** In `operations/`, `screening.py` checks drafts,
  `writes.py` applies a batch and `recall.py` ranks results and selects
  notes for review.
- **Check access.** In `access/`, `reader.py` applies read rules,
  `grants.py` manages permissions and `secret_names.py` tracks which
  notes refer to keychain items. `secrets.py` coordinates keychain changes.
  `wincred.py` connects to Windows Credential Manager.
- **Set up a host.** In `hosts/`, `catalog.py` lists supported agents and
  `agents.py` plans setup. `setup.py` installs the skill from `skill/SKILL.md`.
  `diagnostics.py` in the agent package quotes commands for PowerShell and POSIX shells.
- **Share with Muse on Mac.** `muse.py` writes the notes file and keeps it current.

For persistence, start at `storage/store.py`.
`store.MemoryFile` coordinates transactions, XML migration and erasure.
`files.py` manages paths, snapshots and interrupted imports. `database.py`
opens and checks SQLite files, and `schema.py` defines the tables and migrations.

- `storage/notes/` holds stored records and field checks in `records.py`.
  `rows.py` reads SQLite rows, `edit.py` writes them and `write_check.py`
  decides when to load a full codebook. `codebook.py` validates portable XML.
  `revisions.py` validates sources and follows links between revisions.
- `storage/accounts/` keeps grants and secret names local. `location.py`
  connects a home, memory or edit to the tables. `index.py` resolves account
  IDs and manages the indexes. `rows.py` decodes their entries.
- `storage/receipts.py` defines receipts and measures history coverage.
  `storage/receipt_log.py` reads, writes, rotates and merges logs.
  `storage/dates.py` parses and formats the UTC dates used across memory.
- `storage/private.py` stores private entries and erasure fingerprints.
  `storage/publication.py` recovers interrupted conversation writes and deletions.
- `operations/health.py` checks memory and `operations/recovery.py` coordinates
  repair, import and export. In `storage/maintenance/`, `backups.py` manages
  local copies and `archive.py` handles portable archives.
- `storage/erasure/` uses `fingerprint.py` and `salt.py` to recognize
  forgotten text. `retention.py` checks imports and prunes fingerprints.
