# KITE Memory Console for Claude Code

See which of your memories your agent took in a task, how sensitive each one is, and where it went.

## What it shows

- **A pane beside the chat.** Three numbers (sent elsewhere, high-risk, taken), a route map from each source to each place, then the lines that matter. `Show all` opens the full list, grouped by source.
- **A band above the prompt.** It appears when a high-risk memory is read, or when a memory is carried somewhere other than the model provider.
- **A live line.** While the agent works, it shows what the agent is reaching for right now.
- **In the terminal.** The same list, as text.

## How it decides

- **Source.** Mail, calendar, meetings, chat, files, keys, memory notes and more, read from the tool and its server.
- **Sensitivity.** Rules, not a model. Keys, health, salary and identity are high. Money, legal, family and other people's words are private. Everything else is ordinary.
- **Destination.** Everything the agent reads goes to the model provider. A memory also counts as sent to a place when a later outbound payload, such as a web request or a git push, carries it.

## Privacy

- **Local only.** No network calls and no model calls.
- **Observe only.** It never changes, delays or blocks a tool call, a prompt or a turn.
- **Counts and ids only on disk.** Names, file contents and command output stay in memory for the session.

## Install

```
/plugin marketplace add memoket/memoket-kite
/plugin install kite@memoket
```

Then open the pane:

```
/kite          open the pane
/kite scan     read back the last 30 days of sessions
/kite status   counts for this session
```

Requires Claude Code 2.1.331 or later.

## Develop

```
claude --plugin-dir plugins/kite      # load from source; writes the API types to .claude-plugin/types/
claude plugin test plugins/kite       # run the tests
claude plugin validate plugins/kite
npx -p typescript tsc -p plugins/kite # type-check, after one load
```

| Path | What it holds |
| --- | --- |
| `hooks/register.tsx` | Event wiring |
| `hooks/capture.ts`, `items.ts`, `classify.ts`, `bash.ts`, `rules.ts` | What each call took |
| `hooks/sensitivity.ts`, `secrets.ts` | How sensitive each memory is |
| `hooks/carry.ts` | Where each memory went |
| `hooks/view.ts`, `live.ts`, `alert.ts`, `store.ts` | View models and state |
| `hooks/transcript.ts`, `backfill.ts` | Reading past sessions back |
| `hooks/ui/` | The pane, the band, the live line and the terminal tree |
| `types/index.d.ts` | The state contract |

Tests sit next to the code as `*.test.ts`. Every fixture is fictional.

## License

Apache-2.0. See [LICENSE](LICENSE).
