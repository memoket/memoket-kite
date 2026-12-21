# Contributing to the KITE plugins

Both plugins display the results of local `kite_memory` calls. [The memory server](../docs/architecture.md) decides which notes a caller may read.

- [Claude Code](kite/README.md) registers events in `kite/hooks/register.tsx`. `cards.ts` matches `request_access` questions to held notes. `ui/card.ts` draws the inline and ask cards and the terminal fallback.
- [Codex](kite-codex/README.md) runs `kite-codex/src/hook.ts` after a memory call. `src/notices.ts` formats one line. Held notes contribute counts and class names only.

The Claude Code plugin masks recognized secrets in tool output before the model reads it. The `tool.call` hook in [`mask.ts`](kite/hooks/mask.ts) returns the original response on a clean scan and a replacement result on a match. [Plugin settings and limits](kite/README.md#masking-tool-output) describe the default-on `maskSecrets` option and when the hook withholds output. Codex cannot rewrite tool results.

Both plugins use [the same tool names](kite/hooks/fixtures/agent.ts) with the exact `mcp__kite_memory__` prefix. [The read parser](kite/hooks/items.ts) checks both `notes` and `review.notes`, counts each note once and keeps held text and titles hidden.

[The write parser](kite/hooks/writes.ts) uses only the returned result. For `remember`, Claude Code shows each stored note's short title and a muted status under the call. Red marks identify refusals and withheld items. Codex summarizes the call in one notice. `remember` distinguishes new notes, retries, merges and superseded notes. Only refusal reasons and generated keychain names appear for refused drafts and secrets. `remember_conversation` shows counts of accepted facts, replaced values and sentences kept locally. `forget` distinguishes removed notes from the agent's own withdrawn sources. [Shared test cases](kite/hooks/fixtures/writes.ts) check that refused text, private sentences and secret values stay out of both displays.

In Claude Code, `commands.ts` accepts `/kite codex` and `/kite continue THREAD` from a person. `handoff.ts` runs the [handoff CLI](../docs/handoff.md). Before sending to Codex, the 20-second snapshot check waits for recent KITE memory reads. Each CLI process has a separate 120-second limit. In either direction the plugin asks about flagged items and stops if the check is incomplete.

Shared code lives inside the Claude plugin so Claude can load that directory directly. The Codex build bundles the shared modules it imports. When changing shared behavior, add deterministic coverage, rebuild the Codex distribution and run both host suites. Use fictional fixtures and assemble key-shaped test values at runtime. Keep private paths, transcripts and credentials out of fixtures and issue reports.

For the shared [policy cases](../governance/README.md#conformance), edit the sources in `governance/`, then run `node governance/sync.mjs` and `kite policy test` from the repository root. CI checks the generated files with `node governance/sync.mjs --check`.

Keep pull requests focused. Discuss public API changes in an issue and report vulnerabilities privately. See the [repository contribution guide](../CONTRIBUTING.md) and [security policy](../SECURITY.md).
