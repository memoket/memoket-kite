# Contributing to the KITE Memory Console

The Claude Code and Codex plugins share the rules for identifying memories, judging sensitivity and matching later outbound payloads. Each host supplies its own tool events and displays the results.

| Area | Where to start |
| --- | --- |
| Shared engine | `kite/hooks/classify.ts` classifies each tool call. `items.ts` and `sensitivity.ts` identify memories and risk. `task.ts` keeps the session ledger and `carry.ts` matches outbound payloads. `ui/draw.ts` supplies the pane model and SVG builders. |
| Policy | `kite/hooks/policy.ts` validates and merges overrides. The default profile, schema and conformance cases live in [governance/](../governance/README.md). |
| Claude Code | `kite/hooks/register.tsx` connects Claude events and UI. `capture.ts`, `store.ts` and `backfill.ts` handle live calls, local state and transcript replay. See the [Claude Code install and test guide](kite/README.md). |
| Codex | `kite-codex/src/adapter.ts` maps Codex tool calls to the shared engine. Async command hooks report alerts. A local stdio MCP server reads active thread history for the side panel. See the [Codex install and test guide](kite-codex/README.md). |

Shared code lives inside the Claude plugin so Claude can load that directory directly. The Codex build bundles the shared modules it imports. When changing shared behavior, add deterministic coverage, rebuild the Codex distribution and run both host suites. Use fictional fixtures and assemble key-shaped test values at runtime. Keep private paths, transcripts and credentials out of fixtures and issue reports.

After editing a profile or case in `governance/`, run `node governance/sync.mjs` from the repository root. It updates the Python package data and the plugin's `policy-data.ts` and `fixtures/conformance.ts`. Run `kite policy test` to verify the cases. CI checks the generated files with `node governance/sync.mjs --check`.

Keep pull requests focused. Discuss public API changes in an issue and report vulnerabilities privately. See the [repository contribution guide](../CONTRIBUTING.md) and [security policy](../SECURITY.md).
