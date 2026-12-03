# KITE Memory Console for Codex

See which memories Codex took in a thread, how sensitive each one is, and where it went.

## What it shows

- **A pane beside the chat.** See how many memories were sent elsewhere, how many were high-risk, and how many Codex took. Follow the lines from a source to the model provider or another host.
- **The reads and sends that matter.** Select a line to see the memory and why it was flagged. Select **Show all** to browse the rest by source.
- **Alerts in the thread.** A background hook reports a high-risk read or a memory carried to another destination. Codex delivers background hook messages when it collects their results.

## How it decides

The tool, its connector and its result identify sources such as mail, calendar events, meetings, files, keys and memory notes. Shared rules classify secrets, health information, salary and identity as high-risk. Money, legal matters, family and other people's words can be private.

A nested shell or connector call can return data to a Codex code cell. The provider route uses evidence from the output that the cell passes back. A later outbound request can carry an earlier memory by value, title or file reference. The route map shows a named host when the request identifies one, or a label such as Git when it cannot identify the host. A local model endpoint is labeled **On this machine**.

## Privacy

The plugin works locally. Its async hooks observe calls and can display a message to the person. The panel polls a local stdio server while open. Neither component contacts a network service or calls a model.

KITE keeps titles, paths, hosts, messages, file contents and command output out of its own files. Hooks write only session bookkeeping and salted fingerprints under `PLUGIN_DATA`, the directory Codex provides for plugin state. The pane masks recognized keys and requests a preview only for the selected item. Codex manages its own session history separately. Other apps with access to the side panel can see its displayed labels.

## Install

Use a Codex desktop build with MCP Apps and thread side panels, and Node.js 20 or later available on the app's PATH. From a terminal with the Codex CLI, run

```sh
codex plugin marketplace add memoket/memoket-kite
codex plugin add kite@memoket
```

Review KITE's five command hooks in the desktop hook settings and trust them. Codex requires a new review after the plugin changes. Open a local thread, use the side panel's new-tab menu and select **KITE Memory Console**. The pane refreshes about once a second.

## What it can see

- Hosted web search exposes queries. Its results can stay on the provider's servers.
- The pane follows the active, uncompressed local thread history. Forks show the activity recorded in the fork. Archived, ephemeral and cloud-only threads without an active local history file cannot supply the pane.
- Background memory consolidation runs outside this thread's events.
- KITE resolves the model destination from local configuration and the provider ID in thread history. A session-only endpoint override can be unavailable to the plugin.
- In workspaces that allow only managed hooks, plugin alerts are unavailable. Trust and enable KITE's hooks in workspaces that permit them.
- Shell hooks receive truncated output and can lack the process exit status. A failed command can therefore look like a completed read or send. The pane uses the recorded exit status when available. A send alert identifies a matching outbound payload. Delivery confirmation requires a receipt from the destination.
- The pane skips malformed history records and records larger than 16 MiB, then resumes at the next record. Hooks ignore input larger than 16 MiB. Truncated or transformed text can prevent a carry match.

## Develop

From the repository root, run

```sh
cd plugins/kite-codex
npm ci
npm test
```

The tests rebuild the two Node entry points and the HTML pane in memory and compare them with the shipped `dist/` files. After editing the source or shared engine, run `npm run build` to update those files, then `npm test` again. Set `KITE_HEADLESS_CHROME` to the path of a Chromium executable to include the browser test.

Codex runs the installed plugin folder with Node.js. Building it requires the sibling Claude folder because both hosts use the same classification rules, task ledger and SVG builders. See the [plugin contributor guide](../README.md).

| Path | Purpose |
| --- | --- |
| `hooks/hooks.json`, `src/hook.ts` | Async observation and alerts |
| `src/adapter.ts`, `src/provider.ts` | Tool normalization and model destinations |
| `src/rollout.ts` | Thread lookup and incremental session events |
| `src/server.ts`, `.mcp.json` | Local MCP tools and the UI resource |
| `src/pane*` | Display data, SVG rendering and panel controls |
| `test/` | Fictional fixtures and package checks |

## License

KITE. Copyright 2026 Memoket Inc. This product includes software developed at Memoket Inc. See the [Apache-2.0 license](LICENSE). The runtime bundles retain the BSD-3-Clause notice for `smol-toml`.
