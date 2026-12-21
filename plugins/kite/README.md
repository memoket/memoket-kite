# KITE for Claude Code

## Masking tool output

The Claude Code plugin masks recognized secrets in tool output before the model reads it. This is on by default for `Read`, `Bash`, `Grep`, `Glob`, `WebFetch`, `NotebookRead` and MCP tools. For example, a line from an environment file reaches the model as `VOICEPRINT_MODEL_API_KEY=[secret VOICEPRINT_MODEL_API_KEY]`. A value without a name becomes `[secret]`.

KITE looks for credentials with labels, bearer tokens, JWTs, URL passwords and query parameters, provider keys, private keys, seed phrases and card numbers. Health and salary details alone do not trigger masking. Recognition can miss unfamiliar formats. The tool has already run, so its side effects and the original file stay unchanged. Masking does not cover prompts, tool inputs or earlier conversation turns.

KITE scans complete text fields so a long private key stays together. The result and attached context can contain up to 8,388,608 UTF-16 code units across string values, 16,384 values and 64 levels of nesting. The text Claude Code prepares for the model has the same length limit when checked separately.

KITE withholds a result if it cannot check or safely replace it. This includes errors containing recognized secrets, sensitive context that another hook requires Claude Code to keep, and results that exceed the scan or duplicate detection limits. Request a smaller range of lines or narrow the command if you hit a limit.

To turn masking off, disable **Mask secrets in tool output** in the plugin settings. For a marketplace install, you can also set `pluginConfigs["kite@memoket"].options.maskSecrets` to `false` in Claude Code settings. Set it to `true` to turn masking back on.

## Reading shared notes

KITE shows the notes returned by a [shared memory](../../docs/agent-memory.md) call below Claude Code's tool row. Ordinary reads use a dim line. When a note is held, its row shows a red mark, a grey bar and its class. Hover to see the writer. For an attached memory, the writer is the attachment name. Reads that return no notes add nothing.

In the terminal, each read fits on one line.

```text
□ Sprint goals  □ Standup time  □ Launch moved up  ■ Health  ■ Money
```

When Claude Code asks for access through `request_access`, KITE matches the question to earlier held notes. A card above the choices shows the reason, the classes awaiting approval and any writers already disclosed. It omits held text and titles. If the question cannot be matched, KITE omits the card. Check the question itself before granting access.

## Writing shared memory

Each write shows its result below the tool call. The terminal uses a single line.

- `remember` shows one line per note. Each stored note shows its short title followed by a muted status label (`new`, `already stored`, `merged` or `superseded`). A keychain save shows the generated placeholder name. Older results without titles show just the outcome. A refused draft shows only the reason in red.
- `remember_conversation` shows counts of extracted facts that passed screening, values replaced by placeholders and private sentences kept on this machine. The private count includes retained metadata such as a title. Replaced values and local sentences have red marks. The card omits the conversation and the values.
- `forget` counts notes removed and the agent's own sources withdrawn from shared notes. Read-only and missing targets appear as counts.

## Continue in Codex

Type `/kite codex` in Claude Code. Check the transcript before you switch. Codex imports the original transcript, including any key values. Before sending to Codex, the plugin waits for recent KITE memory reads during a 20-second snapshot check. Each CLI process has 120 seconds. An incomplete check stops the handoff in either direction. If KITE flags items, it lists up to five and asks for confirmation. Topic mentions alone do not trigger a question.

To bring a conversation back, run `kite handoff codex-threads` in a terminal and type `/kite continue THREAD` in Claude Code with the thread ID. Claude Code receives a copy with recognized keys masked and tool output omitted. Earlier turns may be omitted. Later turns stay in their own conversations. See the [handoff guide](../../docs/handoff.md) for setup, checks and receipts.

## Install

With Claude Code 2.1.331 or later, run these commands in a terminal.

```sh
python -m pip install "memoket-kite[mcp]"
kite setup claude
```

Setup registers the memory tools, saves the executable path for handoff and installs the plugin if needed. If automatic installation fails, use these commands in Claude Code.

```text
/plugin marketplace add memoket/memoket-kite
/plugin install kite@memoket
```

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

Start at `hooks/register.tsx` for Claude events, `hooks/cards.ts` for access questions and `hooks/ui/card.ts` for the desktop and terminal views. The handoff commands live in `hooks/commands.ts` and `hooks/handoff.ts`. Tests sit beside the source as `*.test.ts` or `*.test.tsx`. Changes to shared note parsing need a Codex rebuild and both test suites. See the [plugin contributor guide](../README.md).

## License

KITE. Copyright 2026 Memoket Inc. This product includes software developed at Memoket Inc. See the [Apache-2.0 license](LICENSE).
