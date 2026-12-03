# KITE Memory Console for Claude Code

See which of your memories your agent took in a task, how sensitive each one is, and where it went.

## What it shows

- **A pane beside the chat.** Three numbers (sent elsewhere, high-risk, taken), a route map from each source to each place, then the lines that matter. `Show all` opens the full list, grouped by source.
- **A band above the prompt.** It appears when a high-risk memory is read, or when a memory is carried somewhere other than the model provider.
- **A live line.** While the agent works, it shows what the agent is reaching for right now.
- **In the terminal.** The same list, as text.

## How it decides

- **Source.** Mail, calendar, meetings, chat, files, keys, memory notes and more, read from the tool and its server.
- **Sensitivity.** Local rules flag keys, health, salary and identity as high-risk. Money, legal matters, family and other people's words can be private.
- **Destination.** The pane attributes memories in Claude's context to the model provider. It adds a destination when the contents, title or file reference of an earlier memory match a later outbound payload. A matching upload, for example, can add the host named in the request.

## What it can see

KITE uses Claude Code's tool events, the memory files reported in its context breakdown, and available local transcripts. A missing transcript limits what KITE can reconstruct after a restart. `/kite status` shows whether KITE found and read the current transcript. `/kite scan` summarizes the last 30 days of available local main and subagent transcripts.

The route map records evidence from the session. A destination's receipt is needed to confirm delivery. Truncated output, transformed content or a transfer inside an external service can leave a route unseen.

## Privacy

- **Local only.** No network calls and no model calls.
- **Observe only.** It never changes, delays or blocks a tool call, a prompt or a turn.
- **Local storage.** KITE keeps counts, IDs, timestamps, fixed labels and salted fingerprints under `~/.local/share/kite/console/`. It keeps memory titles, paths, hosts, message text, file contents and command output out of its own files. Claude Code manages its transcripts separately.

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
