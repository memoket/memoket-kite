# Contributing to the KITE plugins

Both plugins display the results of local `kite_memory` calls. [The memory server](../docs/architecture.md) decides which notes a caller may read.

- [Claude Code](kite/README.md) registers events in `kite/hooks/register.tsx`. `cards.ts` matches `request_access` questions to held notes. `ui/card.ts` draws the inline and ask cards and the terminal fallback.
- [Codex](kite-codex/README.md) runs `kite-codex/src/hook.ts` after a memory call. `src/notices.ts` formats one line. Held notes contribute counts and class names only.

Both plugins use `kite/hooks/items.ts` to parse memory results. Accept only the `mcp__kite_memory__` prefix and an exact tool name from [the shared examples](kite/hooks/fixtures/agent.ts). Check both `notes` and `review.notes`, count each note once and keep held text and titles hidden.

In Claude Code, `commands.ts` accepts `/kite codex` and `/kite continue THREAD` from a person. `handoff.ts` runs the [handoff CLI](../docs/handoff.md). Before sending to Codex, the 20-second snapshot check waits for recent KITE memory reads. Each CLI process has a separate 120-second limit. In either direction the plugin asks about flagged items and stops if the check is incomplete.

Shared code lives inside the Claude plugin so Claude can load that directory directly. The Codex build bundles the shared modules it imports. When changing shared behavior, add deterministic coverage, rebuild the Codex distribution and run both host suites. Use fictional fixtures and assemble key-shaped test values at runtime. Keep private paths, transcripts and credentials out of fixtures and issue reports.

For the shared [policy cases](../governance/README.md#conformance), edit the sources in `governance/`, then run `node governance/sync.mjs` and `kite policy test` from the repository root. CI checks the generated files with `node governance/sync.mjs --check`.

Keep pull requests focused. Discuss public API changes in an issue and report vulnerabilities privately. See the [repository contribution guide](../CONTRIBUTING.md) and [security policy](../SECURITY.md).
