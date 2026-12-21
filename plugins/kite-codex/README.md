# KITE for Codex

When you trust KITE's hook, Codex can show one line for eligible local `kite_memory` calls.

```text
KITE: 3 notes read (Sprint goals, Standup time, Launch moved up). 2 held (1 Health, 1 Money).
```

Read notices show up to three short titles from shared notes. They give high-risk reads priority based on your [class settings](../../governance/README.md#classes). Held notes contribute only counts and class names. A note with two classes counts once in the total and once under each class. A query that returns no notes reports zero reads.

Each write gets one notice.

- `remember` counts new notes, retries already stored, merges with another writer's note and older notes superseded. It shows refusal reasons and keychain placeholder names without quoting drafts or values.
- `remember_conversation` reports only counts of extracted facts that passed screening, values replaced by placeholders and sentences kept locally. The local count includes retained metadata such as a title.
- `forget` counts removed notes, the agent's own sources withdrawn from shared notes and any missing or read-only targets.

Notices fit in 256 UTF-16 code units. Long lists of classes or placeholder names use a count for the remaining items. A failed call gets a short failure notice without the tool's diagnostics.

Codex cannot mask tool output. Its plugin hook can display a notice, but the API does not let it rewrite the result before the model reads it.

## Install

Make Node.js 20 or later available on Codex's PATH. In a terminal with the Codex CLI, run

```sh
codex plugin marketplace add memoket/memoket-kite
codex plugin add kite@memoket
```

Restart Codex. Review and trust KITE's `PostToolUse` hook in the hook settings. Review it again after a plugin update. Workspaces that permit only managed hooks cannot run this hook.

See the [shared agent memory guide](../../docs/agent-memory.md) to set up the local memory tools and the [handoff guide](../../docs/handoff.md) to continue a conversation across agents.

## How the notice works

Codex waits for the local hook to return its message. The hook can skip duplicate events and skips events larger than 16 MiB. To avoid showing a notice twice, it can save an empty file in `PLUGIN_DATA` named with a hash of the session and call IDs. The file contains no note text or titles.

## Develop

The hook shares its note parser with the [Claude Code plugin](../kite/README.md). From this directory, run `node build.mjs` after changing either the hook or the shared code. Run `npm test` to check behavior and compare the shipped `dist/hook.mjs` with a fresh build.

## License

KITE. Copyright 2026 Memoket Inc. This product includes software developed at Memoket Inc. See the [Apache-2.0 license](LICENSE).
