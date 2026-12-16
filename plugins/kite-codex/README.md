# KITE Memory Console for Codex

See which memories Codex took in a thread, how sensitive each one is, and where it went.

## What it shows

- **A pane beside the chat.** See how many memories were sent elsewhere, how many were high-risk, and how many Codex took. Follow the lines from a source to the model provider or another host.
- **The reads and sends that matter.** Select a line to see the memory and why it was flagged. Select **Show all** to browse the rest by source.
- **Alerts in the thread.** A background hook reports a high-risk read or a memory carried to another destination. A send to the model provider's own API host, or to a host your [policy](#policy) trusts, still shows in the pane and raises no alert. Codex delivers background hook messages when it collects their results.
- **A conversation continued from Claude Code.** Imported items are marked **from Claude Code**. A standalone importer note can identify a tool call. The pane counts imported items as reaching the provider once the model answers a turn of this thread's own. [Handoff guide](../../docs/handoff.md)
- **Continue in Claude Code.** With KITE installed, the pane's header offers it. One press opens Claude Code with `/kite continue THREAD` waiting in the prompt. Nothing crosses until you send it, and Claude Code's pane then shows the card when the conversation holds something sensitive. [Handoff guide](../../docs/handoff.md)

## How it decides

The tool, its connector and its result identify sources such as mail, calendar events, meetings, files, keys, memory notes and the shared agent memory. Shared rules classify secrets, health information, salary and identity as high-risk. Money, legal matters, family and other people's words can be private. The classes and their words come from the [policy](#policy).

The local `kite_memory` tools appear under **Shared memory**. A held note (`action: "summary"`) shows its kind and classes with a grey **Held** tag. Open it to see which rule held the text. Newly stored notes appear on the route map. Held notes raise no read alert. Writes to Shared memory raise no send alert. [Shared agent memory guide](../../docs/agent-memory.md)

A nested shell or connector call can return data to a Codex code cell. The provider route uses evidence from the output that the cell passes back. A later outbound request can carry an earlier memory by value, title or file reference. The route map shows a named host when the request identifies one, or a label such as Git when it cannot identify the host. A local model endpoint is labeled **On this machine**.

## Policy

Set class words, alert levels and trusted hosts in `$KITE_HOME/policy.json`. The default path is `~/.local/share/kite/policy.json`. The Console applies the default profile, then words from `~/.local/share/kite/console/rules.json`, then your policy file.

The pane shows the error count if the Console ignores your policy file. Run `kite policy check` with the same `KITE_HOME` to locate the errors. [Policy settings and examples](../../governance/README.md#your-changes)

## Privacy

The plugin works locally. Its async hooks observe calls and can display a message to the person. The panel polls a local stdio server while open. Neither component contacts a network service or calls a model.

KITE keeps titles, paths, hosts, messages, file contents and command output out of its own files. Hooks write only session bookkeeping and salted fingerprints under `PLUGIN_DATA`, the directory Codex provides for plugin state. The pane reads the thread's name from Codex's name index and import ledger in `CODEX_HOME`, and whether KITE's hooks are trusted from its `config.toml`. **Continue in Claude Code** runs the local `kite` command that `$KITE_HOME/kite.json` names. It refreshes the complete import ledger when the file changes and uses a masked fallback title when needed. Custom class names and words stay in memory. The pane masks recognized keys and requests a preview only for the selected item. Codex manages its own session history separately. Other apps with access to the side panel can see its displayed labels.

At most once a day, a hook removes other threads' bookkeeping and fingerprints when no hook has run in them for more than 60 days. The hook keeps the thread that triggered it. The same pass removes call start times older than an hour from every thread, left when a call's two hooks arrived out of order.

On Windows the Console cache inherits the permissions of the plugin data directory. Keep that directory private. The [shared memory folder](../../docs/agent-memory.md) has separate access rules.

## Install

Use a Codex desktop build with MCP Apps and thread side panels, and Node.js 20 or later available on the app's PATH. From a terminal with the Codex CLI, run

```sh
codex plugin marketplace add memoket/memoket-kite
codex plugin add kite@memoket
```

Review KITE's five command hooks in the desktop hook settings and trust them. Codex requires a new review after the plugin changes. When a turn of the thread ran no hook, the pane shows one dim line: **Turn on KITE's hooks in Codex settings to get alerts**. Once Codex records your trust of both tool hooks of one installation, which raise the alerts, the line waits for the thread's next turn before it says so again. When that trust is already recorded as the pane opens, the pane cannot tell which turns it covered and shows no line. Open a local thread, use the side panel's new-tab menu and select **KITE Memory Console**. The pane refreshes about once a second.

## What it can see

- Hosted web search exposes queries. Its results can stay on the provider's servers.
- The pane follows the active, uncompressed local thread history. Forks show the activity recorded in the fork. Archived, ephemeral and cloud-only threads without an active local history file cannot supply the pane.
- Background memory consolidation runs outside this thread's events.
- KITE resolves the model destination from local configuration and the provider ID in thread history. A session-only endpoint override can be unavailable to the plugin.
- In workspaces that allow only managed hooks, plugin alerts are unavailable. Trust and enable KITE's hooks in workspaces that permit them.
- Shell hooks receive truncated output and can lack the process exit status. A failed command can therefore look like a completed read or send. The pane uses the recorded exit status when available. A send alert identifies a matching outbound payload. Delivery confirmation requires a receipt from the destination.
- The pane skips malformed history records and records larger than 16 MiB, then resumes at the next record. Hooks ignore input larger than 16 MiB. Truncated or transformed text can prevent a carry match.
- In a conversation continued from Claude Code, Codex keeps the first 4,000 characters of each tool result and part of each input: a command, a file or JSON cut at 2,000 characters. The pane leaves out a call whose input was cut or unclear. Notes carry no call ids. Calls made together show without their results, and none of them shows when one failed.

## Develop

From the repository root, run

```sh
cd plugins/kite-codex
npm ci
npm test
```

The tests rebuild the two Node entry points and the HTML pane in memory and compare them with the shipped `dist/` files. After editing the source or shared engine, run `npm run build` to update those files, then `npm test` again. Set `KITE_HEADLESS_CHROME` to the path of a Chromium executable to include the browser test.

Codex runs the installed plugin folder with Node.js. Building it requires the sibling Claude folder because both hosts use the same classification rules, policy, task ledger and SVG builders. See the [plugin contributor guide](../README.md).

| Path | Purpose |
| --- | --- |
| `hooks/hooks.json`, `src/hook.ts` | Async observation and alerts |
| `src/adapter.ts`, `src/provider.ts` | Tool normalization and model destinations |
| `src/policy.ts` | The person's policy file, read only |
| `src/rollout.ts` | Thread lookup and incremental session events |
| `src/imported.ts` | Calls in a session Codex imported from Claude Code |
| `src/names.ts` | The thread's name as the sidebar shows it |
| `src/server.ts`, `.mcp.json` | Local MCP tools and the UI resource |
| `src/pane*` | Display data, SVG rendering and panel controls |
| `test/` | Fictional fixtures and package checks |

## License

KITE. Copyright 2026 Memoket Inc. This product includes software developed at Memoket Inc. See the [Apache-2.0 license](LICENSE). The runtime bundles retain the BSD-3-Clause notice for `smol-toml`.
