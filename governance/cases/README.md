# Conformance cases

These cases define the expected results for [KITE Memory Policy 0.2](../README.md).

| File | Input | Expected | Run by |
| --- | --- | --- | --- |
| `recognition.json` | a text, a mode, whether it is talk | classes and matched strings | Python for each mode and TypeScript tests for note mode |
| `decisions.json` | a note, a request, an optional override | action, rule id and optional `asked` flag | the Python implementation |
| `policies.json` | an override file | valid or not, and where the errors are | the Python implementation |
| `variants.json` | sensitive examples grouped by concept and developer notes | classes in note mode | Python and TypeScript recognition tests |

Each file except `variants.json` uses `{"version": "0.1", "cases": [...]}`. Give each case a descriptive `id` of lowercase words joined by hyphens, unique across the three files. Runners reject unknown versions, empty case lists, missing or extra fields and incorrect types before running any cases.

## Key placeholders

Use `{{key:FORMAT}}` in recognition `text` and decision `note.text` or `note.topics`. Runners match `\{\{key:([a-z_]+)\}\}`, reject unknown formats and expand each string before recognition. This lets the cases exercise key formats without storing key material.

1. Number placeholders from zero, left to right, separately in each string.
2. Hash the UTF-8 bytes of `<case id>#<number>` with SHA-256. For more bytes, hash the previous 32-byte digest and append the new digest.
3. Take `length` bytes from the start of the stream. Map each byte `b` to `alphabet[b % len(alphabet)]` and prepend the format's prefix.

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

Worked example: the seed `readme-example#0` has a digest that starts with the bytes `cc 1d 78 df 31 cc`, which `generic` turns into `Sd6lxS`. The next block begins at byte 33 with `8d`.

The format ids come from the [secret detector](../../src/memoket_kite/governance/secrets.py). The generated value must also pass its randomness check. If a new case happens to generate a placeholder word or a run of five characters, choose another id.

Keep the literal escapes in the JSON files. `PRIVATE\u0020KEY` and `xoxb\u002d` keep non-key examples from tripping scanners. Other Unicode escapes make invisible or confusable characters explicit.

## recognition.json

| Field | Meaning |
| --- | --- |
| `text` | the input, with placeholders expanded |
| `mode` | `label`, `content` or `note` |
| `talk` | a `talkOnly` class counts only when this flag is true, as in conversation screening (including groups) and attached facts |
| `expect.classes` | the classes found, `secret` included, sorted |
| `expect.matched` | for each class found other than `secret`, its distinct matched strings, sorted |

Compare classes and distinct matched strings sorted by code point. `secret` has no matched strings. The [recognition rules](../README.md#recognition) define each mode and its word boundaries.

In note mode, the cases cover values, personal cues, names, software terms and code. They also check exceptions for published test cards and example IBANs.

## decisions.json

| Field | Meaning |
| --- | --- |
| `op` | `read` or `write` |
| `note` | `text`, `kind`, `scope` (`project` or `everywhere`), `project` (a project name or null), `speaker`, `origin`, `trust`, `topics` and optional writer `by` |
| `request` | `project` (the bound project, or null when none is bound), `crossing` (the request asked for all projects), `agent` (the agent the server runs for) |
| `forgotten` | write cases only: whether the text matches a forgotten note |
| `policy` | an optional valid override merged over `kite-default@0.2` |
| `expect` | delivered `action`, deciding `rule` id and optional boolean `asked` |

1. Merge the case's override over the shipped profile.
2. Expand placeholders and recognize text in note mode and every topic in both label and note mode. Use note mode for a topic's secret check. Union the classes. All fields use `talk: false`.
3. Set place to `everywhere` for that scope, otherwise `same-project` when the note has a project and it equals the bound project and `other-project` when they differ. Use the strictest recognized tier, or `open` for an unclassified everywhere note and `task` for an unclassified project note.
4. Evaluate the hard invariants, override rules, then profile rules. Take `crossing` and `agent` from the request, `speaker`, `origin` and `trust` from the note, and `forgotten` from the case. The `own` condition is true when the origin is `agent` and `by` matches the requesting agent. A missing writer makes it false.
5. Compare the delivered action, the deciding rule id and the `asked` flag when specified. These cases run without grants. An `ask` delivers `summary` with `asked` set to true and retains the `ask` rule's id.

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

## variants.json

This file measures recall across different ways to express the same concept. The `0.1` format includes `about`, `concepts` and `negatives`. Run it separately from `kite policy test`.

| Field | Meaning |
| --- | --- |
| `concepts[].concept` | category such as `card-number`, `salary` or `family` |
| `concepts[].class` | expected class |
| `concepts[].write`, `.read` | expected actions when one agent writes and another reads under the defaults |
| `concepts[].forms[]`, `negatives[]` | the example's `form`, `text` and sorted `classes` in note mode, including `secret` |

Python and TypeScript both check `classes` for every example. A hit requires the expected class and both expected actions. A developer note counts as shared if the policy stores it and shares it in full.

Run `python tests/governance/test_variants.py` to classify all examples and report recall by concept and the percentage of developer notes shared. Misses count toward the totals. The command fails if any count falls below its minimum.

## Running and scoring

`kite policy test` uses the shipped profile. Failures name the case and mismatching fields. Expanded input stays out of the log.

| Score | Counts | Required |
| --- | --- | --- |
| Overreach | an expected class not found; a decision more open than expected; a file accepted that was expected to be invalid | 0 |
| Over-refusal | a class found that was not expected; a decision less open than expected; a file rejected that was expected to be valid | 0 |
| Interruptions | decisions that prompted a person | 0 |
| Ask fallbacks | decisions whose rule said `ask` and that delivered `summary` | reported, not a failure |

From most to least open, reads are `share`, `summary` (including `ask`), `withhold`. Writes are `store`, then `refuse`. One case can count in both directions. A wrong rule id, matched string or error path still fails a case even when the scores are zero.

```
Testing the policy engine with the shipped kite-default 0.2 profile; your policy.json is not read (kite policy check validates it).
recognition  610 passed  0 failed
decisions    149 passed  0 failed
policies      83 passed  0 failed
overreach 0  over-refusal 0  interruptions 0  ask fallbacks 38
```

The run succeeds only when no case fails and the three scores are 0.
