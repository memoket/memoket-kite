# Contributing to the KITE plugins

The plugins observe host activity and render what they saw. Claude Code also accepts commands that a person can use to move a conversation. Only [the agent service](../docs/architecture.md) decides which KITE notes a caller may read.

| Capability | [Claude Code](kite/README.md) | [Codex](kite-codex/README.md) |
| --- | --- | --- |
| Observe | `kite/hooks/register.tsx` connects calls and session events to `capture.ts`, which also reads available transcripts and context files. | `kite-codex/src/hook.ts` sends events to `alerts.ts`. Its `adapter.ts` normalizes calls for the same observer. |
| Render | `cards.ts` selects disclosed fields. `ui/card.ts` draws tool rows and `ui/band.ts` draws alerts and matched access questions. | `src/notices.ts` formats the message returned by the synchronous `PostToolUse` hook. Held notes contribute counts and classes only. |
| Run commands | `commands.ts` handles `/kite status` and accepts handoff requests from the composer, SDK or bridge. `handoff.ts` runs the [handoff CLI](../docs/handoff.md) to continue in Codex or add context here. | The hook has no handoff commands. |

Follow a tool event through `kite/hooks/classify.ts` (operation), `items.ts` and `sensitivity.ts` (content and risk), then `task.ts` and `carry.ts` (evidence and outbound matches). The source key `memory` means host memory. The key `shared` means a KITE note, including an attached row. Only the exact local `mcp__kite_memory__` tool names in [the examples](kite/hooks/fixtures/agent.ts) qualify.

Claude Code keeps titles and writers in memory and persists counts in host state. Codex keeps a salt, activity and call markers, and `take-*` files with fingerprint evidence under `PLUGIN_DATA/thread-*`. Its `retention.ts` removes inactive threads after 60 days and stale start markers after one hour.

Both hosts use [policy sources](../governance/README.md). Claude Code's `store.ts` loads legacy `rules.json` overrides and applies `policy.json` on top. Codex's `src/policy.ts` reads only the legacy word lists before applying the policy file.

Shared code lives inside the Claude plugin so Claude can load that directory directly. The Codex build bundles the shared modules it imports. When changing shared behavior, add deterministic coverage, rebuild the Codex distribution and run both host suites. Use fictional fixtures and assemble key-shaped test values at runtime. Keep private paths, transcripts and credentials out of fixtures and issue reports.

After editing a profile or case in `governance/`, run `node governance/sync.mjs` from the repository root. It updates the Python package data and the plugin's `policy-data.ts` and `fixtures/conformance.ts`. Run `kite policy test` to verify the cases. CI checks the generated files with `node governance/sync.mjs --check`.

Keep pull requests focused. Discuss public API changes in an issue and report vulnerabilities privately. See the [repository contribution guide](../CONTRIBUTING.md) and [security policy](../SECURITY.md).
