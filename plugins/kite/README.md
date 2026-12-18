# KITE for Claude Code

## Reading shared notes

KITE shows the notes returned by a [shared memory](../../docs/agent-memory.md) call below Claude Code's tool row. Ordinary reads use a dim line. When a note is held, its row shows a red mark, a grey bar and its class. Hover to see the writer. For an attached memory, the writer is the attachment name. Calls that return no notes add nothing.

In the terminal, each read fits on one line.

```text
□ Sprint goals  □ Standup time  □ Launch moved up  ■ Health  ■ Money
```

When Claude Code identifies an access question, the card can show the reason, the classes still awaiting approval and any writers disclosed on earlier cards. Held text and titles stay hidden. If KITE cannot match the question, it omits the card. Check the question itself before granting access.

## Alerts and privacy

The line above the prompt flags high-risk reads and outbound requests matching a previous read, including reads from mail, files and other tools. It clears on your next message. Held notes raise no read alert. Writes to shared memory and sends to trusted hosts or the model provider's own API host raise no send alert.

KITE checks events and available transcripts locally. Titles and writers stay in memory. The plugin stores counts in Claude Code's state. Claude Code manages the transcript. Missing events, truncated results or transformed content can hide a match. A send alert identifies a request. Confirm delivery with the destination.

Set class words, alert levels and trusted hosts in [`$KITE_HOME/policy.json`](../../governance/README.md#your-changes). The default folder is `~/.local/share/kite`. KITE applies the default profile, optional word lists in `rules.json`, then your policy file. Use `/kite status` to check transcript availability, memory counts and policy errors. Run `kite policy check` to locate errors.

## Continue in Codex

Type `/kite codex` in Claude Code. Check the transcript before you switch. Codex imports the original transcript, including any key values. KITE waits for recent reads to be checked. It asks you to retry if the check is incomplete. If KITE flags items, it lists up to five and asks for confirmation. Topic mentions alone do not trigger a question.

To bring a conversation back, run `kite handoff codex-threads` in a terminal and type `/kite continue THREAD` in Claude Code with the thread ID. Claude Code receives a copy with recognized keys masked and tool output omitted. Earlier turns may be omitted. Later turns stay in their own conversations. See the [handoff guide](../../docs/handoff.md) for setup, checks and receipts.

## Install

```text
/plugin marketplace add memoket/memoket-kite
/plugin install kite@memoket
```

Requires Claude Code 2.1.331 or later. To register the memory tools and enable handoff, install the Python package with `python -m pip install "memoket-kite[mcp]"` and run `kite setup claude`.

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

Start at `hooks/register.tsx` for Claude events and UI registration, `hooks/capture.ts` for live observations, and `hooks/ui/card.ts` for the desktop and terminal views. Host tests sit beside their source as `*.test.ts` or `*.test.tsx`. Changes to the shared rules, task ledger or rendering also need a Codex rebuild and both test suites. See the [plugin contributor guide](../README.md).

## License

KITE. Copyright 2026 Memoket Inc. This product includes software developed at Memoket Inc. See the [Apache-2.0 license](LICENSE).
