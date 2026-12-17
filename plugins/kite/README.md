# KITE Memory Console for Claude Code

See which of your memories your agent took in a task, how sensitive each one is, and where it went.

## What it shows

- **A pane beside the chat.** Three numbers (sent elsewhere, high-risk, taken), a route map from each source to the model provider and to each place a memory went, then the lines that matter. Places the agent sent to with none of your memories fold into one dim line, `+N places, nothing carried`, which opens them on the map. `Show all` opens the full list, grouped by source.
- **A band above the prompt.** It appears when a high-risk memory is read, or when a memory is carried to another place. A send to the model provider's own API host, or to a host your [policy](#policy) trusts, still shows where it went and raises no alert.
- **A live line.** While the agent works, it shows what the agent is reaching for right now.
- **In the terminal.** The same list, as text.

## How it decides

- **Source.** Mail, calendar, meetings, chat, files, keys, memory notes, the shared agent memory and more, read from the tool and its server.
- **Sensitivity.** Local rules flag keys, health, salary and identity as high-risk. Money, legal matters, family and other people's words can be private. The classes and their words come from the [policy](#policy).
- **Destination.** The pane attributes memories in Claude's context to the model provider. It adds a destination when the contents, title or file reference of an earlier memory match a later outbound payload. A matching upload, for example, can add the host named in the request.

### Shared memory

The local `kite_memory` tools appear under **Shared memory**. A held note (`action: "summary"`) shows its kind and classes with a grey **Held** tag. Open it to see which rule held the text. Newly stored notes appear on the route map. Held notes raise no read alert. Writes to Shared memory raise no send alert. [Shared agent memory guide](../../docs/agent-memory.md)

## Continue in Codex

- **Continue in Codex.** Press the pane button, choose the desktop menu item on a transcript row, or type `/kite codex` yourself. KITE checks the titles, messages and tool fields and names the receiving provider. A card with sensitive items asks you to Continue or Cancel, including for a provider on this machine. Words from policy classes alone do not open the card.
- **In Codex.** This project's threads appear by title and age, including those started in a parent folder, a subfolder or another worktree. `Continue here` prepares one masked packet for this Claude session. `/kite continue THREAD`, which the Codex pane's **Continue in Claude Code** leaves in the prompt, does the same once you send it: your message becomes the continuation with the masked conversation attached, and anything sensitive is asked about first in Claude's own dialog. If the source or destination changes before execution, press again. The card takes precedence over an open detail, and additional presses are ignored until the handoff ends.
- **From Codex.** Claude Code stores the appended message in its own transcript. The pane identifies referenced files from the packet's typed tool names and inputs. Tool output stays in Codex.
- **Receipts.** Open the result line for its detail, or use `kite handoff receipts`. A successful receipt records `imported`, `reopened` or `exported`. It keeps identifiers and counts, with one total for custom policy classes. [Handoff guide](../../docs/handoff.md)
- **Setup.** These need the `kite` command: `python -m pip install "memoket-kite[mcp]"`, then `kite setup claude` (safe to run again; `--force` replaces a different `kite_memory` registration or an edited skill), which records its path in `$KITE_HOME/kite.json`. Without that file the button says how, and the menu row and `In Codex` are absent.
- **Limits.** Codex's importer reads the original transcript, so KITE can stop a move but cannot strip items from it. Tool calls arrive as notes, long tool output is cut and thinking is dropped. Turns after a move do not sync in either direction.

## Policy

Set class words, alert levels and trusted hosts in `$KITE_HOME/policy.json`. The default path is `~/.local/share/kite/policy.json`. The Console applies the default profile, then words from `~/.local/share/kite/console/rules.json`, then your policy file.

`/kite status` shows the error count if the Console ignores your policy file. Run `kite policy check` with the same `KITE_HOME` to locate the errors. [Policy settings and examples](../../governance/README.md#your-changes)

## What it can see

KITE uses Claude Code's tool events, the memory files reported in its context breakdown, and available local transcripts. A missing transcript limits what KITE can reconstruct after a restart. `/kite status` shows whether KITE found and read the current transcript. `/kite scan` summarizes the last 30 days of available local main and subagent transcripts.

The route map records evidence from the session. A destination's receipt is needed to confirm delivery. Truncated output, transformed content or a transfer inside an external service can leave a route unseen.

## Privacy

- **Local only.** No network calls and no model calls.
- **Observe only.** It never changes, delays or blocks a tool call, a prompt or a turn, with one exception you start yourself: a message that is only `/kite continue THREAD` is replaced by the continuation it asks for. Opening the pane lists this project's Codex conversations with the local `kite handoff codex-threads`. `Continue in Codex`, `Continue here` and `/kite continue` move a conversation only when you press or send them.
- **Local storage.** KITE keeps counts, IDs, timestamps, fixed labels and salted fingerprints under `~/.local/share/kite/console/`. It keeps memory titles, paths, hosts, message text, file contents and command output out of its own files. Custom class names and words stay in memory. Claude Code manages its transcripts separately.
- **Retention.** The history view counts activity from the last 30 days. Live activity stays in Claude Code's memory and is not written to disk. A full scan runs only when you type `/kite scan`. At most once a day, it removes the index entries it no longer used, such as those of transcripts older than 30 days, and any session files an earlier version wrote.

On Windows the Console cache inherits access rules from the user profile. Keep that profile private. A scan uses Windows PowerShell to remove expired cache entries. It leaves files that are in use or read-only for a later scan. The [shared memory folder](../../docs/agent-memory.md) has separate access rules.

## Install

```
/plugin marketplace add memoket/memoket-kite
/plugin install kite@memoket
```

In Claude Code, use any of these commands.

```
/kite          open the pane
/kite scan     read back the last 30 days of sessions
/kite status   counts for this session
/kite codex    continue this conversation in Codex
/kite continue THREAD   continue a Codex conversation here
```

Requires Claude Code 2.1.331 or later.

## Develop

From the repository root, install the locked development tools with Node.js 22 or later. The test command runs the Claude Code plugin tests and validates the manifest. It works on a clean checkout without a Claude login.

```sh
npm ci --prefix .github/ci/claude-plugin
npm test --prefix .github/ci/claude-plugin
```

To load the plugin for development, start the pinned Claude CLI from the repository root. It writes the host API declarations to `plugins/kite/.claude-plugin/types/`. Exit Claude Code, then run the type check.

```sh
.github/ci/claude-plugin/node_modules/.bin/claude --plugin-dir plugins/kite
npm run typecheck --prefix .github/ci/claude-plugin
```

Start at `hooks/register.tsx` for Claude events and UI registration, `hooks/capture.ts` for live observations, and `hooks/backfill.ts` for the 30-day scan. Host tests sit beside their source as `*.test.ts` or `*.test.tsx`. Changes to the shared rules, task ledger or rendering also need a Codex rebuild and both test suites. See the [plugin contributor guide](../README.md).

## License

KITE. Copyright 2026 Memoket Inc. This product includes software developed at Memoket Inc. See the [Apache-2.0 license](LICENSE).
