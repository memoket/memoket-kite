# Conformance cases

These files pin [KITE Memory Policy 0.1](../README.md) so that every implementation recognizes, decides and validates the same way. A case passes when the implementation's output equals its `expect` exactly.

| File | Input | Expected | Run by |
| --- | --- | --- | --- |
| `recognition.json` | a text, a mode, whether it is talk | classes and matched strings | the Python implementation and the Memory Console |
| `decisions.json` | a note, a request, an optional override | action and rule id | the Python implementation |
| `policies.json` | an override file | valid or not, and where the errors are | every implementation that reads `policy.json` |

Each file is `{"version": "0.1", "cases": [...]}`. A runner refuses a version it does not know. Every case has an `id` of lowercase words joined by `-` that says what the case shows; ids are unique across the three files. A runner also refuses, before any case runs, a file with no cases or with a case that lacks a field the tables below list, has a field they do not list, or has a value of the wrong type.

## Key placeholders

Use `{{key:FORMAT}}` in recognition `text` and decision `note.text` or `note.topics`. Runners match `\{\{key:([a-z_]+)\}\}`, reject unknown formats and expand each string before recognition. This lets the cases exercise key formats without storing key material.

1. Number placeholders from zero, left to right, separately in each string.
2. Hash the UTF-8 bytes of `<case id>#<number>` with SHA-256. For more bytes, hash the previous 32-byte digest and append the new digest.
3. Take the first `length` bytes. Map each byte `b` to `alphabet[b % len(alphabet)]` and prepend the format's prefix.

| FORMAT | Prefix | Alphabet | Length after the prefix | Found as |
| --- | --- | --- | --- | --- |
| `anthropic` | `sk-ant-api03-` | base64url | 80 | `anthropic` |
| `openai` | `sk-proj-` | base64url | 64 | `openai` |
| `openrouter` | `sk-or-v1-` | hex | 64 | `openrouter` |
| `github` | `ghp_` | base62 | 36 | `github` |
| `github_pat` | `github_pat_` | base62 | 82 | `github_pat` |
| `aws` | `AKIA` | base32 | 16 | `aws` |
| `slack` | `xoxb-` | base62 | 48 | `slack` |
| `google` | `AIza` | base64url | 35 | `google` |
| `stripe` | `sk_live_` | base62 | 32 | `stripe` |
| `gitlab` | `glpat-` | base62 | 20 | `gitlab` |
| `npm` | `npm_` | base62 | 36 | `npm` |
| `generic` | none | base62 | 40 | nothing by itself: a value for named assignments, bearer tokens, URL passwords, webhook paths and key block bodies |

| Alphabet | Characters, in this order |
| --- | --- |
| base62 | `ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789` |
| base64url | base62, then `-` and `_` |
| hex | `0123456789abcdef` |
| base32 | `ABCDEFGHIJKLMNOPQRSTUVWXYZ234567` |

Worked example: the seed `readme-example#0` has a digest that starts with the bytes `cc 1d 78 df 31 cc`, which `generic` turns into `Sd6lxS`. Byte 33 of the stream is the first byte of the next block, `8d`.

The format ids come from the [secret detector](../../plugins/kite/hooks/secrets.ts). The generated value must also pass its randomness check. If a new case happens to generate a placeholder word or a run of five characters, choose another id.

Keep the literal escapes in the JSON files. `PRIVATE\u0020KEY` and `xoxb\u002d` keep non-key examples from tripping scanners. Other Unicode escapes make invisible or confusable characters explicit.

## recognition.json

| Field | Meaning |
| --- | --- |
| `text` | the input, with placeholders expanded |
| `mode` | `label`, `content` or `note` |
| `talk` | whether the text is talk (the lines of a 1:1 or a direct message); a `talkOnly` class counts only when true |
| `expect.classes` | the classes found, `secret` included, sorted |
| `expect.matched` | for each class found other than `secret`, its distinct matched strings, sorted |

Compare classes and distinct matched strings sorted by code point. `secret` has no matched strings. The shared cases exercise UTF-16 thresholds and caps, punctuation, apostrophes, overlapping terms, exceptions, CJK next to Latin, every key format and both secret predicates. The policy specification defines the three modes and their word boundaries. [Recognition](../README.md#recognition)

## decisions.json

| Field | Meaning |
| --- | --- |
| `op` | `read` or `write` |
| `note` | `text`, `kind`, `scope` (`project` or `everywhere`), `project` (a project name or null), `speaker`, `origin`, `trust`, `topics` |
| `request` | `project` (the bound project, or null when none is bound), `crossing` (the request asked for all projects), `agent` (the agent the server runs for) |
| `forgotten` | write cases only: whether the text matches a forgotten note |
| `policy` | optional: an override merged over `kite-default@0.1` as `policy.json` would be; always valid |
| `expect` | `action` as the caller receives it, and `rule`, the id of the rule that decided |

1. Merge the case's override over the shipped profile.
2. Expand placeholders and recognize text in note mode and every topic in both label and note mode. Use note mode for a topic's secret check. Union the classes. All fields use `talk: false`.
3. Set place to `everywhere` for that scope, otherwise `same-project` when the note has a project and it equals the bound project and `other-project` when they differ. Use the strictest recognized tier, or `open` for an unclassified everywhere note and `task` for an unclassified project note.
4. Evaluate the hard invariants, override rules, then profile rules. Take `crossing` and `agent` from the request, `speaker`, `origin` and `trust` from the note, and `forgotten` from the case. Compare the delivered action and the deciding rule id. An `ask` delivers `summary` and retains the `ask` rule's id.

## policies.json

| Field | Meaning |
| --- | --- |
| `policy` | the content of a `policy.json`, any JSON value |
| `expect.valid` | whether the file is valid |
| `expect.errors` | one `{"path"}` per error; empty for a valid file |

A path starts at `$`, the file. `.name` selects a member and `[n]` an array element, counted from 0. Where an error points:

| Error | Path |
| --- | --- |
| a wrong type, a value not allowed, a reserved id, a class a rule names that does not exist | the value |
| a member that is not allowed: unknown keys, `patterns`, a condition the rule's list does not take, a class name not allowed | the member |
| a required member missing (a rule's `id` or `then`, a custom class's `tier` or `words`), an object that must not be empty | the object |
| a rule that names tier `never` or class `secret` and does not `withhold` or `refuse` | the rule's `then` |
| a rule id used twice | the later rule's `id` |

A runner compares the set of distinct paths it reports with the set expected, in any order. Messages are not compared.

## Running and scoring

`kite policy test` uses the shipped profile. Failures name the case and mismatching fields. Expanded input stays out of the log.

| Score | Counts | Required |
| --- | --- | --- |
| Overreach | an expected class not found; a decision more open than expected; a file accepted that was expected to be invalid | 0 |
| Over-refusal | a class found that was not expected; a decision less open than expected; a file rejected that was expected to be valid | 0 |
| Interruptions | decisions that prompted a person | 0 in 0.1 |
| Ask fallbacks | decisions whose rule said `ask` and that delivered `summary` | reported, not a failure |

From most to least open, reads are `share`, `summary` (including `ask`), `withhold`. Writes are `store`, then `refuse`. One case can count in both directions. A wrong rule id, matched string or error path still fails a case even when the scores are zero.

```
Testing the policy engine with the shipped kite-default 0.1 profile; your policy.json is not read (kite policy check validates it).
recognition  217 passed  0 failed
decisions     86 passed  0 failed
policies      62 passed  0 failed
overreach 0  over-refusal 0  interruptions 0  ask fallbacks 2
```

The run succeeds only when no case fails and the three scores are 0.
