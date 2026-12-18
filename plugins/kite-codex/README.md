# KITE for Codex

With trusted hooks, Codex can show one line after a local `kite_memory` call.

```text
KITE: 3 notes read (Sprint goals, Standup time, Launch moved up). 2 held (1 Health, 1 Money).
```

The notice gives high-risk reads priority and shows up to three short titles from the returned text. Held notes contribute only counts and class names. A note with two classes counts once in the total and once under each class. The notice fits in 256 UTF-16 code units. It summarizes any remaining classes as `+N more classes`.

A write or a query that returns no notes reports zero reads. A failed call gets a short failure notice without the tool's diagnostics.

## Install

Make Node.js 20 or later available on Codex's PATH. In a terminal with the Codex CLI, run

```sh
codex plugin marketplace add memoket/memoket-kite
codex plugin add kite@memoket
```

Restart Codex. Review and trust KITE's five command hooks in the hook settings. Review them again after a plugin update. Workspaces that permit only managed hooks cannot run the plugin's hooks.

See the [shared agent memory guide](../../docs/agent-memory.md) to set up the local memory tools and the [handoff guide](../../docs/handoff.md) to continue a conversation across agents.

## Alerts and privacy

Codex waits for the `PostToolUse` hook to return its message. Other hooks run in the background. KITE also alerts on high-risk reads from other tools and on requests that carry a previous read to another destination. Writes to shared memory and sends to the configured provider's own host or a trusted host raise no send alert.

Set class words, alert levels and trusted hosts in [`$KITE_HOME/policy.json`](../../governance/README.md#your-changes). The default folder is `~/.local/share/kite`. KITE applies the default profile, words from `rules.json` in that folder, then the policy file. Run `kite policy check` to check the file.

Hooks run locally. They store bookkeeping and salted fingerprints in `PLUGIN_DATA`, without titles, paths, hosts or note text. Codex manages its own conversation history separately. Keep the plugin data directory private, especially on Windows where files inherit its permissions.

At most once a day, a hook removes other threads' data after 60 days of inactivity. The same pass removes call start times older than one hour.

KITE sees only the events Codex delivers. Hooks ignore input larger than 16 MiB. Truncation, missing exit status and session-only provider overrides can affect alerts. A send alert identifies a matching outbound request. Only a receipt can confirm delivery.

## Develop

The hook shares classification and policy code with the [Claude Code plugin](../kite/README.md). From this directory, run `node build.mjs` after changing either the hook or the shared code. Run `npm test` to check behavior and compare the shipped `dist/hook.mjs` with a fresh build.

## License

KITE. Copyright 2026 Memoket Inc. This product includes software developed at Memoket Inc. See the [Apache-2.0 license](LICENSE). The runtime bundle retains the BSD-3-Clause notice for `smol-toml`.
