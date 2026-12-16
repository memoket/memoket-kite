# Shared agent memory

Coding agents on one computer can share notes across sessions through KITE.
An agent can save a project decision in Claude Code and recall it later in
Codex, Cursor or any other connected agent. KITE screens the note before
storing it and applies your policy each time someone reads it. Storage and
search run locally without a model or network connection.

## Quick start

Install KITE with Python 3.10 or later, then connect your agents.

```bash
python -m pip install "memoket-kite[mcp]"
kite setup
```

`kite setup` finds the agents on this computer and connects each one to the
local MCP server `kite_memory`. Running it again changes nothing that is
already in place. To connect only some agents, name them:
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
upload that ZIP in Customize > Skills, as setup reminds you. An
unedited copy an earlier KITE put in `$CODEX_HOME/skills` is removed, so Codex
lists the skill once. A copy that is also Claude Code's skill stays. An edited
copy, a copy reached through a link, or a link to another skill also stays,
and setup says what to do with it.

Setup honors each agent's own location variables, such as
`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `COPILOT_HOME` and `XDG_CONFIG_HOME`. Like
the agents themselves, setup ignores a relative `XDG_CONFIG_HOME` or
`GOOSE_PATH_ROOT`, and a `KIRO_HOME` that is relative or at or above your home
folder. Any other relative location stops that agent. Restart an
agent that is open so it loads the server. In Codex, review and trust KITE's
hooks in the hook settings to get alerts.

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
serve another publisher's plugin under KITE's name, so remove it first. The
preview uses your installation's absolute `kite` path and includes `--home` or
`--memory` when you set `KITE_HOME` or `KITE_MEMORY`. When it cannot plan an
agent, such as when it cannot read that agent's settings file, it says why in
that agent's place, prints the others and exits 1.

An entry or skill that differs from KITE's is kept, and so is a
`kite-memory.zip` whose skill differs or that setup cannot read: setup names it
and goes on with the other agents. Use `kite setup NAME --force` to replace an
entry. To replace an edited skill, delete it and run `kite setup NAME` again;
`--force` replaces the skill too, along with the entry. A skill that an
earlier KITE installed is upgraded without `--force`. Each result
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

### Check the connection

Run `claude mcp get kite_memory` or `codex mcp get kite_memory`, then open
`/mcp` in that host. Other agents list MCP servers in their settings or with
their own `mcp list` command. Look for `kite_memory` (`kite-memory` in Gemini
CLI) with `overview`, `recall`, `remember` and `forget`. The host presents
tools to the agent under names like `mcp__kite_memory__recall`. For a
read-only connection, add `--read-only` to the printed server command. Only
`overview` and `recall` will be available.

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

Use `--json` on recall or overview to inspect the fields an agent receives.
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
name labels the project and its path determines the id.
A launch from your home, the filesystem root or an unreadable directory binds
no project. There you can read and write only `everywhere` preferences. Start
inside a project folder to save a project note.

Recall normally searches the bound project and `everywhere` notes. Ask for
something from another project to let the agent use `all_projects`, or run
`kite recall "release day" --all-projects`. The usual read rules still apply.
Each result carries its source project when it has one, and the receipt records
`"crossing": true`. To exclude project-scoped notes from other projects while
keeping `everywhere` preferences, add this read rule to `$KITE_HOME/policy.json`.

```json
{"rules":{"read":[{"id":"me.no-crossing","if":{"place":"other-project"},"then":"withhold"}]}}
```

## The four tools

| Tool | Input | Result |
| --- | --- | --- |
| `overview` | none | Up to eight newest visible notes, totals, policy status and, when any note is due, a review list. |
| `recall` | Nonempty `query` (up to 2,000 UTF-16 units), optional `all_projects` and `limit` (1 to 50, default 8). | The best matching visible notes. |
| `remember` | `notes`, a batch of 1 to 20. | Per-note results, similar earlier notes and the outcome of replacements. |
| `forget` | 1 to 100 `ids`, optional `reason` (`wrong`, `outdated`, `private`, or the default `unspecified`). | `forgot`, `not_found` and guidance about existing copies. |

### Writing notes

| Field | What to send |
| --- | --- |
| `text` | Required. One idea, up to 2,000 UTF-16 units. |
| `kind` | `decision`, `todo`, `preference`, `fact` (default) or `lesson`. |
| `topics` | Up to eight labels without spaces, each up to 64 UTF-16 units. |
| `source` | Optional quote, file reference or commit, up to 2,000 UTF-16 units. Blank means absent. |
| `scope` | `project` by default. Use `everywhere` only for a preference that applies to every project. |
| `speaker` | `self` (default) when the words are the writer's, `other` when the text quotes or closely paraphrases what someone else said. |
| `replaces` | Ids this note supersedes. Reachable notes are removed in the same write. |

Most emoji count as two UTF-16 units. KITE screens text and source in note
mode, and topics in both label and note mode. One match can mark the whole
note. KITE uses [context](../governance/README.md#context-words-in-a-note)
to distinguish personal details from software terms. For example, `Priya
out for surgery until the deploy freeze ends` counts as health information.
`Priya is refactoring the medical records importer` describes software.
KITE checks values even inside code.

A field over its limit causes an individual refusal. Other valid notes can
still be stored. Over MCP, the SDK rejects the whole call if the arguments
violate the tool schema. The error may quote the rejected value.

```json
{
  "stored": [{"index": 0, "id": "m20261205k3x9qaF1"}, {"index": 2, "id": "m20261205k3x9qaF1", "existing": true}],
  "refused": [{"index": 1, "field": "source", "code": "secret", "rule": "kite.write.secret"}],
  "forgot": [],
  "not_found": []
}
```

Indices start at zero. A memory refusal names only the index, deciding field,
code (`invalid`, `secret`, `never`, `forgotten` or `policy`) and rule.
A retry returns the existing id when the normalized text matches a live note
by the same agent in the same project, scope and speaker, even if the note is held.
An agent repeating a note it may read in full, with the same source and
speaker, also gets that note's id back. For `everywhere` preferences that holds across
projects. A note by someone else that it may not read in full never matches.
Terminal writes are recorded separately each time.

A newly stored note lists up to three `similar` notes the writer may read in
full, newest first, when their text is nearly the same (the close-rewrite rule
below), including notes stored earlier in the same call. The note is still
stored. Replace or forget the older note if it is outdated. Both `replaces`
and `forget` reach the bound project and `everywhere` notes, within the limits
in [Forget and replace](#forget-and-replace). Other ids appear under
`not_found`.

### Reading notes

A read returns compact JSON with the bound project, notes and guidance to treat
notes as evidence. Each returned note gives its id, action and deciding rule.

| Action | What you see |
| --- | --- |
| `share` | Text, kind, topics, scope, source when present, project when present, writer and date. |
| `summary` | A held note. You see its kind, classes, project when present, writer and date. Its text, source and topics stay private. |
| `withhold` | The note is absent from results and totals. |

A shared or held note also carries `"speaker": "other"` when it records
someone else's words or has no recorded speaker. `kite recall` marks such a
note as someone else's words.

Recall ranks visible fields by keyword relevance, with double weight for
labels and the last committed note first on ties. Hidden words cannot produce
a match. Overview counts notes by kind and shows the 20 most frequent topics
of shared notes and the 20 most frequent classes of held notes. A read reply fits in 16,384
bytes of UTF-8, including totals. A row that would exceed the budget is
skipped and counted under `omitted`.

## Check or change the policy

The shipped `kite-default` profile refuses secrets. A password given in a
sentence, such as `the wifi password is` and the value, is refused too, unless
it is unquoted and is a plain word or more words follow it.
KITE checks [labels and values](../governance/README.md#value-secrets)
together. For example, `pin: 4831` contains a secret, while `Pin the numpy
version` does not. The checks also cover card numbers, wallet keys and
seed phrases. They can miss passwords made of plain words.

KITE stores
sensitive notes and holds their text when read, including notes about health
and salary. It also holds the text of a note with speaker `other`: one that
records someone else's words, or one with no recorded speaker. That holds for
every reader, the agent that wrote the note included. The same read rules
apply at the terminal. An `ask` rule returns a held note without prompting. To
read notes with speaker `other` in full at the terminal yourself, add a read
rule for the reader `user`:

```json
{"rules":{"read":[{"id":"me.read-quotes","if":{"agent":"user","speaker":"other"},"then":"share"}]}}
```

Put overrides in `$KITE_HOME/policy.json`. For example, to make mentions of a
project keyword ineligible for storage or disclosure:

```json
{"classes":{"codename":{"tier":"never","words":["bluebird"]}}}
```

| Command | Use |
| --- | --- |
| `kite policy check` | Validate your file and list errors by JSON path. |
| `kite policy show` | Inspect the merged profile. |
| `kite policy explain TEXT` | See the classes and rules for a note. Use `--agent NAME` to simulate that agent. |
| `kite policy test` | Run the conformance cases against the shipped profile. Use `--cases DIR` for another case set. |

```text
$ echo "Salary review moved to Friday" | kite policy explain -
classes: salary (salary)
tier: ask
written by an agent: store (kite.write.default)
written by you: store (kite.write.default)
read in its project: summary (kite.read.sensitive)
read from another project: summary (kite.read.sensitive)
```

Both `kite policy explain -` and `kite remember -` accept standard input.
An unreadable or invalid policy stops recall and remember. Run `kite policy
check`, fix the file and retry. The server checks it on every operation.
Overview still reports the error count and forget still works. Rule order,
recognition and overrides are described in the [policy specification](../governance/README.md).

## Forget and replace

Run `kite forget ID --reason private` to remove a note and its unused sources
and topics. You can forget any note of the bound project and any `everywhere`
note. An agent can forget or replace only notes it wrote itself or may read in
full, so a held note is yours to remove. KITE keeps a tombstone with the id,
time, writer, reason and salted fingerprints of text and source. Agents cannot
write the same text back in either field. Close rewrites are also blocked when
at least three three-word runs (three-character runs in CJK text) match and
cover at least 80% of the smaller fingerprint set. KITE does not detect
paraphrases. A refusal with code `forgotten` does tell the writer that a
forgotten note said nearly the same. A retry of a note that is still stored
returns its id even when a forgotten note resembles it.

Sources that simply point somewhere can be reused. Examples include
`file:src/app.py`, `https://example.com/runbook`, `src/app.py`, `src/beacon/`
and a 7 to 40 digit hex commit id such as `3f2a9c1`. Other sources, including
quotes without spaces, are fingerprinted. Replacing a note leaves no
fingerprints, so a correction can reuse its wording. You can also re-enter
a forgotten note yourself with `kite remember`.

A forget or replace also deletes every [snapshot](#snapshots-and-repair),
every kept damaged file and any memory kept by an import before the new file is
written, so the forgotten text stays nowhere in the memory's folder. Copies
outside it, such as operating system backups, synced folders and exports you
made, are out of KITE's reach.

## Keep the memory healthy

KITE points out notes that may be stale and never removes one on its own.
A note is due for review when it is:

| Reason | Rule |
| --- | --- |
| `similar` | The older of two near-identical notes in the same project and scope. Only notes the reader may see in full are compared, each with at most 2,000 notes that share its wording. |
| `old-todo` | A todo older than 30 days. |
| `unused` | Older than 90 days and not returned by any recall in 90 days. Listed only when the receipts reach back 90 days; after an import, they count from how far back the export's receipts recorded the use of its notes. |

`overview` adds a `review` object with the count and up to five due notes.
The skill asks agents to mention it and to forget a note only when you agree
or when they have confirmed it is done or wrong.

| Command | Use |
| --- | --- |
| `kite memory review` | List every due note with its reason and print `kite forget` commands, at most 100 ids each, for the due notes reachable from this folder. `--all-projects` widens the list. |
| `kite memory check` | Check the file, its format, the salt, permissions and the receipt logs, and print the note count, file size and number of snapshots. Exit 1 when something needs action. Changes nothing. |
| `kite memory repair` | Restore a damaged or missing file from its newest good snapshot, and tidy the memory's folder. See [Snapshots and repair](#snapshots-and-repair). |
| `kite memory export PATH` | Write the memory, its salt, its receipts and the policy file to one private file. `--jsonl` writes every note with its full text instead. See [Back up and move](#back-up-and-move). |
| `kite memory import PATH` | Install an export. `--replace` replaces a memory that has notes and keeps it to go back to. `--accept-policy` installs an export made under other policy rules. |
| `kite memory projects` | List the projects that have notes, with ids, note counts and the newest note. |
| `kite memory move ID` | Run inside a project's new folder to move the notes of its old id there. |

A project's id comes from its folder path, so moving or renaming the folder
starts a new project. Use `kite memory projects` and `kite memory move` to
bring the notes along.

## Receipts and the Memory Console

`kite receipts` shows the last 20 calls. Use `--last N` to change the count,
`--project DIR` to filter by project, or `--json` for the stored JSON lines.

```text
$ kite receipts --last 3
TIME                  AGENT        CALL                   PROJECT       RESULT
2026-12-05T08:12:03Z  codex        recall                 a1b2c3d4e5f6  1 shared, 1 withheld
2026-12-05T08:14:40Z  claude-code  remember               a1b2c3d4e5f6  1 stored, 1 already stored, 1 refused
2026-12-05T08:15:02Z  claude-code  recall (all projects)  a1b2c3d4e5f6  2 shared, 1 held
```

Receipts record ids, actions, rules and counts. Text, topics, sources, queries
and paths stay out of the log. KITE flushes the receipt before returning data.
If a write committed first and its receipt fails, the error says the memory
was changed. The receipts command skips an incomplete final line and reports it.
A receipt log that is a symbolic link, not a regular file or a file with a
second name is refused: KITE does not append to it, move it or export it.

The [Claude Code Console](../plugins/kite/README.md) and [Codex Console](../plugins/kite-codex/README.md)
show returned notes under **Shared memory**. A held note is tagged **Held**,
with its rule in the detail view and no read alert. Newly stored notes show
Shared memory as their destination without a send alert.

## Files, backups and limits

`KITE_HOME` defaults to `~/.local/share/kite`. Use an absolute path or a path
starting with `~/`. The memory commands and `kite mcp` accept `--home DIR`,
`--memory FILE` and `--project DIR`.

| Default path under `$KITE_HOME` | Contents |
| --- | --- |
| `policy.json` | Optional policy changes. |
| `memory/agents.xml` | Notes, sources, topics and tombstones. |
| `memory/agents.xml.kite/` | Writer lock, fingerprint salt, `receipts.jsonl` with up to three rotated logs and their lock file, `snapshots/`, any damaged file kept by a repair, any memory replaced by an import and, while an import is cut short, its record `import.json`. |
| `kite.json` | The path of the `kite` command, written by `kite setup` for the Console plugins. |
| `kite-memory.zip` | The skill packed for upload in Claude Desktop, written by `kite setup claude-desktop`. |
| `handoffs.jsonl` | [Handoff](handoff.md) receipts, rotated the same way, beside `handoffs.1.jsonl` to `handoffs.3.jsonl` and `handoffs.jsonl.lock`. |

Receipt logs rotate at 4 MiB and keep three older logs, so together they stay
near 16 MiB. `kite receipts` reads them all. The XML carries a format version.
A file written by a newer KITE is refused until you upgrade.

`KITE_MEMORY` or `--memory` selects another XML file. `$KITE_MEMORY` must be
an absolute path; a relative `--memory` is read from the current folder. Its sidecar directory is
the full filename plus `.kite`, beside the file. KITE creates private
directories (0700) and data files (0600). Writers lock, verify the staged XML
with KITE, then atomically replace the file. Before each write, KITE removes
the staged copies a killed writer left, and only those, and flushes the
sidecar; a sidecar it cannot list or flush stops the write, so a forget never
commits beside a staged copy of the note. A sidecar or lock that is a symbolic
link or junction, or that belongs to another account, stops writes. So does a
memory file that is a symbolic link, not a regular file or not a shared agent
memory, before anything in the sidecar changes and on a write that would
change nothing: point `KITE_MEMORY` at the file itself. Reads take no lock on
the file and never wait for the writer lock.
Their receipts take only the receipt log's own lock, which receipt writes,
an export and the receipt merge of an import hold briefly. A missing or
mismatched salt for forgotten fingerprints, or an unknown tombstone version,
stops writes.

The memory file must be UTF-8 and have the structure KITE writes: one
vocabulary of topics, one timeline of sessions holding sources and notes, and
one list of forgotten notes. Every source line in a session is the source of
exactly one note there, so a forget removes it with its note. A forget also
removes every topic that no remaining note uses, apart from the root topic
`notes`, whatever its parents. Any other element, such as a
second timeline, a line that no note or two notes cite, or a note that is also
listed as forgotten, makes the file damaged.
Every note must stay within the limits a write enforces, such as 2,000 UTF-16
units of text. A note with a longer field, as from a file edited by hand, is
withheld from every read, since recognition reads only that much of a field,
and `kite memory check` counts it.

### Snapshots and repair

Every write keeps a copy of the file it wrote in `snapshots/` inside the
sidecar folder. The three newest copies are kept, so the extra disk use stays
within three times the file, and a damaged newest copy still leaves two. Each
copy is written to a staging file and moved into place in one step, with the
same private modes as the rest of the folder. A forget or replace deletes
every copy first and then keeps the new file, which holds no forgotten text.
It removes only files whose names KITE gives its copies, and it stops before
writing anything when a folder it clears is a symbolic link or junction or
cannot be listed, or when a copy cannot be removed. On Windows, a copy another
program holds open, as backup and indexing tools briefly do, is retried for
about a second first.
A write still succeeds when its snapshot cannot be kept, as on a full disk.
`kite memory check` then says that no snapshot holds the current file, and the
next write keeps one.

A memory file that cannot be read as a shared memory, such as one cut short
or edited into invalid XML, stops `overview`, `recall`, `remember` and `forget`
for every agent. So does a missing file while snapshots of it remain. KITE
never repairs it on its own. The error names the command:

```text
$ kite recall "release day"
kite: the memory file /home/you/.local/share/kite/memory/agents.xml is not valid XML: unclosed token: line N, column M. To restore its newest good snapshot, run: kite memory repair --memory /home/you/.local/share/kite/memory/agents.xml --home /home/you/.local/share/kite
```

The command names the KITE folder when the memory lives in one, so repair
makes that folder private again too. To start an empty memory instead of
restoring a missing file, remove its `.kite` folder as well, which deletes
the salt, the receipts and the snapshots.

`kite memory repair` restores the newest snapshot that loads and whose
forgotten notes match the salt. A snapshot that cannot be read, or that a
newer KITE wrote, may hold the newest notes, so repair then stops and replaces
nothing; only a damaged snapshot is passed over. It keeps the damaged file as
`damaged-TIME.xml` (0600) in the sidecar folder and reports the snapshot, its
note count and the note entries found in the damaged file. It also removes
leftover staging files, finishes a receipt rotation or merge that was cut short
and makes the memory's files private again. It changes the mode only of files
whose names KITE uses and refuses one that is a symbolic link. A whole file is
left as it is. When no
snapshot passes the checks, repair says so and replaces nothing. Restore the
file from a backup instead. A file written by a newer KITE is never replaced;
upgrade KITE to read it. A file that reads but fails KITE's validation still
serves reads while every write fails; the write error and `kite memory check`
name the repair command, and repair restores it the same way. The next forget
or replace deletes the damaged copy, so copy out anything you want from it
first.

Forgotten notes keep fingerprints of their text and source that only the salt
can match. A note replaced by a newer one keeps none. If the salt is lost
while a forgotten note keeps a fingerprint, every write stops. When there is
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

`kite memory export PATH` writes one gzip-compressed tar file, a single file
that is easy to copy to another computer, written and read with Python's
standard library. It holds the memory file, the salt, the receipt logs, the
`policy.json` of the KITE folder when there is one, and a `manifest.json` with
the export and memory format versions, the fingerprint version, the counts of
notes and forgotten notes, the SHA-256 of the policy in effect, the size and
SHA-256 of each file, the time of the export and the KITE version. It holds the
salt and the full text of every note, so keep it as private as the memory
itself. Export refuses a memory that an import would refuse: one that fails
KITE's checks, or whose salt cannot match its forgotten notes. The error names
`kite memory repair`.

The export is created only if its path is free, so it never replaces an
existing file, also one another export creates at the same moment. It is
written there with mode 0600 and flushed, and removed if it cannot be written
whole; no other copy of it is made. An export cut short by a crash stays at its
path, where import refuses it as incomplete: import reads every export to its
end and checks the gzip checksum and length there. An export holds at most 64 MiB of
memory file, 8 MiB per receipt log and 128 MiB in all. Parsing the memory file
takes memory for every tag and attribute, so it may hold at most 4,194,304 `<`
and `=` characters, and at most eight for every byte of the export, far more
than the notes KITE writes need. Export and import refuse anything larger, a
memory file in another encoding than UTF-8, and one with a document type
declaration, comment or CDATA section, none of which KITE writes. Import
checks the field limits of every note before KITE indexes them, and refuses
an entry that is not a plain file, such as
an extended tar header, before it reads the entry.

`kite memory export notes.jsonl --jsonl` writes every note with its full text
as JSON lines instead: one object per note with `id`, `kind`, `text`, `topics`,
`source`, `scope`, `project`, `project_name`, `by`, `at`, `origin`, `speaker`
and `trust`. This is your view of the file, so read rules do not apply and held
notes are included. Recall returns at most 50 notes and overview eight; the
export has no limit.

`kite memory import PATH` checks the manifest, the size of every part before
it reads it, every checksum, that the memory file has KITE's structure, loads
and keeps every note within the limits of a write, that its forgotten notes
match its salt, and that it was made under the policy rules in effect here
(see below). A memory without notes or forgotten notes takes the export
directly, and the import is recorded in `import.json` in the sidecar folder
until it finishes, with the SHA-256 of the export file. Over a memory with
notes, import refuses unless you add
`--replace`. It then first writes the current memory as one export,
`replaced-TIME.tar.gz` in the sidecar folder, with its salt beside it as
`replaced-TIME.salt`, flushes both and reads the export back. Next it records
the import in `import.json` there. Only then does it delete the current
memory's snapshots, damaged copies and older kept exports, and install the
export. It never deletes the export it reads, so importing a kept copy keeps
that copy until the memory is back. When the
current file is damaged, missing or fails KITE's checks, the kept export holds
its newest snapshot that is not damaged, with a salt KITE keeps that matches
it, and a damaged file is also kept as `damaged-TIME.xml`. Import replaces
nothing while the file or any snapshot cannot be read or was written by a
newer KITE, since that copy may hold the newest notes. When no copy that can
be imported again can be kept, as when the newest snapshot holds fingerprints
that only a lost salt matches, import replaces nothing and names `kite memory
repair`, with `--drop-fingerprints` if the salt is gone.

One case is replaced although no export of it can be kept: a damaged file
without any snapshot, since importing an export is how such a file is
restored. Import keeps that file as
`damaged-TIME.xml` and its salt as `replaced-TIME.salt`, and prints no
command to go back. Copy the damaged file out of the sidecar folder before the
next forget or replace deletes it.

To go back, run the `kite memory import --replace` command that import prints.
Ordinary writes leave the kept export in place. It holds the replaced memory's
full text, including any note the export lists as forgotten, so the next forget
or replace deletes it like every snapshot. Copy it elsewhere first to keep it
longer.

If an import is cut short, writes and exports stop until it is finished or
undone, and their error names both commands. Running an import of the same
export again, also from another path, finishes it with the copy it kept the
first time; importing that copy with `--replace` goes back to the memory it
replaced. Import compares the SHA-256 of the file it reads with the one in
`import.json` and refuses any other export until then. `kite memory check` and
`kite memory repair` print the same commands. An import over a memory whose
file already is that export, as when one finished just before it was stopped,
replaces nothing and keeps every copy, with or without `--replace`. When the
salt in use cannot match the file, it puts the export's salt in place and keeps
a whole salt it replaces as `damaged-TIME.salt`. It merges the receipts and
prints the command to go back to the newest kept export.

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
merge gives its files. Each run of an import is a receipt that `kite receipts`
shows. It records how far back the export's receipts show the use of its
notes: their oldest receipt, or what the newest import among them recorded, so
the date stays the same over several moves. It is written before the notes are
installed. Review counts the use of imported notes from that date, so they are
not called unused before 90 days of their history exist.

Policy rules live in `policy.json` in the KITE folder, not in the memory, and
import leaves the rules of the new folder as they are. Import compares the
policy fingerprint in the manifest with the policy in effect in the new
folder. When they differ, a note the old rules held could be shared under the
new ones, so import says how the rules differ, such as other read rules or
classes, and refuses before it changes anything. Add `--accept-policy` to read
the notes under the new folder's rules: import then prints the difference
before it installs anything, and `import.json` keeps that choice, so finishing
an import cut short needs no second confirmation. To carry the old rules
instead, extract them into an empty folder with `tar -xzf PATH policy.json`,
check them with `kite policy check --home FOLDER`, read them with
`kite policy show --home FOLDER`, copy the file into the new KITE folder and
import again.

To move to another computer, export on the old one, copy the file, install
KITE and run `kite setup` on the new one, carry or review the policy as above,
then run `kite memory import PATH`. A project's id comes from its folder path.
If a project lives at another path on the new computer, run
`kite memory projects` and `kite memory move ID` from its folder.

A backup tool that copies files instead must copy the XML file together with
its whole `.kite` folder. The salt in that folder is the only key to the
fingerprints of forgotten notes. A memory file restored without it stops
writes as soon as a forgotten note keeps a fingerprint; a note replaced by a
newer one keeps none. `kite memory repair` lets writes resume when a salt an
import kept matches the file. Otherwise only `kite memory repair
--drop-fingerprints` does.

On Windows, KITE sets no access rules. The memory, its folder and every export
take the rules of the folder they are in, and export says so; keep them in a
folder only you can open. `kite memory check` and repair check file modes only
on other systems.

The commands that KITE prints for you to run are quoted for PowerShell on
Windows and for a POSIX shell elsewhere.

The memory file is plaintext under your user account. Any process running as you,
including an agent with shell access, can read or change it. KITE governs
access through the memory tools. The host controls filesystem sandboxing.
Recognition covers listed terms and formats.
Forgetting reaches the memory file and its folder only. Existing transcripts,
model contexts, exports and other backups can still contain the original text.

Use [the shared memory Python API](api.md#shared-agent-memory) for the same policy checks as the CLI.
`Memory.load`, `memoket_kite.research.Codebook.load` and the [legacy server](mcp.md)
refuse a governed file, checking the `governed` marker in the same read that
loads it. Its notes reach a reader only through paths that apply the policy:
`kite recall`, `kite overview` and `kite memory review`, the `kite_memory` MCP
server, and the `recall`, `overview` and `review` methods of the shared memory
Python API.

## Remove it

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

Disconnecting an agent keeps the data. To erase the shared memory for all hosts,
remove its XML file and its matching `.kite` directory, including the salt and
receipts. Remove `policy.json`, `kite.json`, `kite-memory.zip` and every
`handoffs*.jsonl` file with `handoffs.jsonl.lock` separately if you also want
to discard your rules, the plugins' link to `kite`, the packed skill and the
handoff receipts.

## Code layout

`memoket_kite.agent` exposes the Python API. `memory.py` defines `AgentMemory`
and `mcp.py` serves it over MCP.

- `storage/` stores notes and receipts, checks integrity and repairs memory.
- `hosts/` resolves projects, configures agents and includes the skill that `kite setup` installs.
