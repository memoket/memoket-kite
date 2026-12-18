# KITE Memory Policy 0.2

A policy sets the rules for saving and reading shared agent memory and for raising alerts. The Python memory server and TypeScript plugins use the same default JSON profile, recognition cases and policy validation cases. You can supply a file of your own changes.

| File | What it is |
| --- | --- |
| [`default-policy.json`](default-policy.json) | The profile `kite-default`, version `0.2`. The canonical copy. |
| [`policy.schema.json`](policy.schema.json) | JSON Schema (draft 2020-12) for a profile and for your override file. |
| [`values.json`](values.json) | BIP39 English words, published test cards with sources and dates, example IBANs, given names, spoken digits and contextual note terms. |
| [`cases/`](cases/) | Conformance cases both implementations run. |
| [`sync.mjs`](sync.mjs) | Writes the copies the Python package and the Claude plugin ship. `--check` fails when they drift. |
| `$KITE_HOME/policy.json` | Your changes. Optional. `KITE_HOME` defaults to `~/.local/share/kite` and must be an absolute path or start with `~/`. |

How agents use the shared memory is described in [Shared agent memory](../docs/agent-memory.md).

## What it governs

The memory server and CLI enforce the write and read rules. The plugins observe tool calls and use the same classes to raise alerts.

The rules guard against accidental disclosure through KITE. Any process running as you can read the SQLite database and attached memory files directly. Copies in transcripts, model context and backups remain accessible there.

## Tiers

Strict to loose. A note's tier is the strictest tier among its classes. A note with no class is `task` when it belongs to a project and `open` when its scope is `everywhere`.

| Tier | Meaning | Default read | Default write |
| --- | --- | --- | --- |
| `never` | blocks reads and new writes without erasing stored notes | `withhold` | `refuse` |
| `ask` | sensitive notes | a card unless the same-project writer rule, a session approval or a grant covers every contribution | `store` |
| `task` | work notes of one project | `share` | `store` |
| `open` | may go anywhere | `share` | `store` |

## Actions

| Action | Kind | The caller gets |
| --- | --- | --- |
| `share` | read | text, kind, topics, source, project, date, writer, and `speaker: other` for a note with speaker `other` |
| `summary` | read | a held note with kind, classes, project name when present, date, writer, and `speaker: other` for a note with speaker `other`. Text, topics and source stay private. |
| `ask` | read | A `summary` marked `"held": "ask"` unless a session approval or saved grant covers the read. |
| `withhold` | read | Nothing in visible rows or match counts. Attachment status includes withheld notes in its raw total. |
| `store` | write | the id of the stored note. An agent's note whose text equals a live note the same agent wrote in the same project, scope and speaker is not stored again, whatever that note's read action; the existing id comes back with `"existing": true`. |
| `refuse` | write | `{index, field, code, rule}` without the text. `field` identifies the deciding field, `replaces` or `supersedes` for an unavailable target, or `note` for a rule about the whole note. `code` is `secret`, `never`, `forgotten`, `policy`, `read_only` for an attached id in `replaces` or `supersedes`, or `invalid` (`kite.write.invalid` for type or length errors). Secret refusals include a notice about `kite secret add NAME`, format or length limits, or keychain availability. |

Only visible fields affect search, ranking, limits and match counts. Classes shown on the card remain searchable after approval. `overview` counts held notes by class. Its attachment status shows raw totals including withheld notes.

## Classes

| Class | Tier | `alert` | Plugin emphasis | Found by |
| --- | --- | --- | --- | --- |
| `secret` | `never` | true | High | key formats, assignments and [credentials in notes](#value-secrets) |
| `identity` | `ask` | true | High | words, labeled identity numbers and [Chinese resident IDs](#values-in-a-note) |
| `health` | `ask` | true | High | words, plus a built-in title pattern |
| `salary` | `ask` | true | High | words and [pay labels with amounts](#values-in-a-note) |
| `money` | `ask` | false | Private | words and [card, account and payment details](#values-in-a-note) |
| `legal` | `ask` | false | Private | words |
| `family` | `ask` | false | Private | words |
| `personal` | `ask` | false | in talk only | words, counted only in talk (`talkOnly`) |

| Field | Meaning |
| --- | --- |
| `tier` | the class's tier |
| `alert` | the plugin treats the class as High and raises an alert when such an item is read into the model |
| `talkOnly` | the class counts only when `talk=True`, including conversation screening, group transcripts and attached facts |
| `words` | words and phrases in English, Chinese and Japanese in the default profile |
| `context` | entries in `words` subject to [context checks](#context-words-in-a-note) in notes. A class at `never` ignores this list. |
| `except` | phrases that hold a word of the class but are not it (`bank holiday`, `passport.js`), blanked out before matching |

Plugin emphasis: High when `alert` is true, else Private when the tier is `never` or `ask`, else Ordinary. A key the plugin finds takes the emphasis of `secret`: High by default, Private with `"secret": {"alert": false}`. In talk, words of `personal`, `family` or `health` in the other person's own lines mark the item High as a colleague's private words.

### Why some everyday words are missing

The plugin reads work all day: titles, transcripts, files and notes about code. A bare word that work says too would mark ordinary work, so the default lists leave it out or list it only in a qualified form:

| Left out | Listed instead |
| --- | --- |
| `checkup` | `annual checkup`, `medical checkup`, `health checkup`, `dental checkup` |
| `performance review` | `my performance review`, `your performance review`, `annual performance review` |
| `contract` | `contracts`, `employment contract`, `signed contract`, `rental contract`, `contract draft` |
| `family` | `my family`, `our family`, `family dinner`, `family trip` and other family occasions |
| 复查, 检查报告 | 复诊, 体检, 化验 |
| 绩效 | 绩效面谈, 绩效评级, 绩效奖金, 绩效结果, 我的绩效 |
| 银行卡, 卡号, `bankcard`, `creditcard` | 银行卡号, `credit card`, `card number`. In notes, the omitted terms can also [label a value](#values-in-a-note). |

A few listed words are taken back out where work uses them, through `except`: `bank holiday`, `memory bank`, `read receipt`, `passport.js`, `smart contracts`, `token vesting`, 孩子王.

Words such as `invoice` and `tax` can describe software. In notes, KITE checks their [context](#context-words-in-a-note).

## Rules

A rule has an `id`, optional `if` conditions and a `then` action. All conditions must hold. A list matches any of its values. Omitting `if` matches every note. For use in receipts, ids start with a letter or digit and contain up to 64 letters, digits, dots, underscores and hyphens.

### Evaluation order

Evaluation stops at the earliest match and returns that rule's decision and id. KITE checks invariants, then your rules in file order, then the remaining profile rules.

| Stage | Rule id | Condition | Action |
| --- | --- | --- | --- |
| Invariant | `kite.write.secret` | tier `never` | `refuse` |
| Invariant | `kite.write.forgotten` | forgotten and origin `agent` | `refuse` |
| Invariant | `kite.read.never` | tier `never` | `withhold` |
| Profile | `kite.write.default` | always | `store` |
| Profile | `kite.read.own` | `own` is true and `place` is `same-project` | `share` |
| Profile | `kite.read.sensitive` | tier `ask` | `ask` |
| Profile | `kite.read.default` | always | `share` |

The defaults ignore `speaker` because recordings can misidentify speakers. Your rules can still use this field.

### Access to held notes

A saved grant can release a note held by `ask` only for the named agent in the bound project. It cannot release `everywhere` preferences, notes from other projects, explicit `summary` or `withhold` decisions, or notes at `never`.

One grant must cover all classes that caused the hold. A `class` condition selects matching classes. A `tier` condition selects all classes at that tier. By default, a note about health and salary needs both classes in one grant. A hold without a deciding class cannot use a grant.

Run `kite grants add --agent codex --class health` from the project to grant access for 182 days. Use [`kite grants`](../docs/agent-memory.md#grant-access-to-sensitive-notes) to list or revoke grants. KITE stores grants in the local memory database and drops expired entries on the next change. Damaged grants give no access. Archives include receipts but omit grants. JSONL contains full note text, including held notes, without read screening or receipts.

When both input and output are terminals, the owner can read held notes under `kite.read.person`. Redirecting either stream applies the `cli` rules without grants.

#### MCP requests

`recall` and `overview` never prompt. Their `held` summary counts each distinct ask card in the 16,384-byte reply once and lists the classes. Its hint reflects whether any returned card has `"requestable": true`. Requests require a project note held by `ask` under the local rules. Cards from other projects, `everywhere` preferences and holds that apply only to cross-project searches are ineligible.

`request_access` accepts 1 to 100 ids and a nonblank reason of up to 300 characters. KITE lists ineligible ids under `not_requestable` without explanations. It asks once for the notes that need permission, naming the agent, project, writers and classes and giving the held note count. The prompt labels the reason as the agent's words and removes control characters.

| Answer | Effect |
| --- | --- |
| Allow for this session (`once`) | `kite.read.once` gives this agent read-only access to notes held for the approved classes in this project, including future notes. Access ends on disconnect. KITE saves no grant. |
| Allow for six months (`always`) | `kite.read.granted` uses a saved grant. Read-only servers omit this choice. |
| Don't allow (`no`), decline or cancel | KITE returns `"granted": false` and no notes, even if part of the batch already had approval. Existing approvals still apply to later reads. |

A single approval must cover all deciding classes. The server remembers refusals until the process ends. It skips questions for the same agent and project when any deciding class overlaps a refusal. If any source has a hold without a deciding class, the question still lists the classes that caused other holds. Consent covers only that revision while all contributing decisions stay unchanged. Such a batch cannot create a saved grant.

Concurrent requests for the same classes share one question. KITE rechecks the notes before releasing them. A refusal applies to the original question even if the notes change. A token for resuming a question lasts up to five minutes after KITE issues it. It expires on use or disconnect. KITE evicts the oldest of 64 pending questions when a new one would exceed the limit. A direct question over a live connection has no five-minute timer. KITE records the interruption without inferring a decision.

If the client cannot ask, KITE returns no notes and suggests a terminal command when a grant could cover the request.

### Secrets

Use [`kite secret add NAME`](../docs/agent-memory.md#keep-a-secret-in-the-system-keychain) at a terminal to store a value in the system keychain on macOS, Linux or Windows. The placeholder has source `keychain:NAME`. KITE screens the placeholder and any `--note` text. The local database records names, memory and placeholder ids and timestamps. Exports include placeholders but omit this index. Forgetting a placeholder leaves the keychain item in place.

The write policy refuses the original text containing a secret. Over MCP, `remember` can ask once per batch. The prompt names the agent, project, classes, kinds of secrets and number of affected notes without displaying the values.

**Keep** preserves line breaks and assigns each value a name of the form `<agent>-<kind>-<4 hex>`. KITE replaces the value with `[secret NAME in the system keychain]` in the text or source. A redacted topic moves into the text because the placeholder contains spaces. In login prose the placeholder must end the field or precede whitespace, optionally after sentence punctuation.

KITE screens the resulting note and returns a stored placeholder on success, without a refusal. Each approval creates a separate item and placeholder. Secrets are refused on decline or cancellation, if the client cannot ask, if the keychain is unavailable, or if matches overlap or exceed three per batch. Repeated topics count separately. KITE refuses any note that would retain a detected value in its text, source, topics or replacement ids.

### Request scope

The server binds one project at launch. By default, recall searches that project and `everywhere` notes. Set `all_projects` only when the person asks for something from another project. This sets the policy condition and receipt field `crossing` to true. The same read rules apply to all projects. A shared project note includes its project name, and a held note still omits its text. Without a bound project, only `everywhere` notes are in reach. `forget` and `replaces` reach only the bound project and `everywhere` notes.

Session approval counts for duplicate and similarity checks. To forget or replace a note, the agent must have written it or be able to read it in full without session approval. Another writer's held note requires a saved grant. A replacement cannot target an id retried in the same batch. KITE lists unavailable ids in `not_found` and refuses the whole draft under `kite.write.replaces`, leaving its targets intact.

### Conditions

| Condition | Values | Read | Write | Holds when |
| --- | --- | --- | --- | --- |
| `tier` | `never` `ask` `task` `open` | yes | yes | the note's tier is one of them |
| `class` | class names | yes | yes | the note has one of the classes |
| `place` | `same-project` `other-project` `everywhere` | yes | yes | the note belongs to the bound project, to another project, or to every project |
| `crossing` | true, false | yes | no | the request asked for all projects |
| `own` | true, false | yes | no | the note has origin `agent` and its writer `by` matches the requesting agent |
| `speaker` | `user` `agent` `other` | yes | yes | whose words the note records: the person (the `kite` command), an agent (the memory server), or someone else (a note written with `speaker: other`, or one with no recorded speaker) |
| `origin` | `user` `agent` | yes | yes | who asked for the write: the person (the `kite` command) or an agent (the memory server) |
| `trust` | `user` `external` | yes | yes | `user` when the person wrote the note, `external` when an agent or a tool supplied it |
| `agent` | agent names | yes | yes | the agent the memory server was started for (`kite mcp --agent`): the writer on a write, the reader on a read |
| `forgotten` | true, false | no | yes | the text matches a forgotten note ([Forget](#forget)) |

## Your changes

Put them in `$KITE_HOME/policy.json`. Every field is optional.

```json
{
  "extends": "kite-default@0.2",
  "classes": {
    "money": { "words": ["escrow", "!rent"] },
    "codename": { "tier": "never", "words": ["bluebird"] }
  },
  "rules": {
    "read": [
      { "id": "codex-no-health", "if": { "agent": "codex", "class": "health" }, "then": "withhold" }
    ]
  },
  "places": { "trusted": ["*.example.com"] },
  "alerts": { "send": "private" }
}
```

### Keep projects apart

To exclude other projects even when searching all projects, add this entry to `rules.read`:

```json
{"id":"me.no-crossing","if":{"place":"other-project"},"then":"withhold"}
```

### Merge, field by field

| Field | Effect |
| --- | --- |
| `extends` | Use `kite-default@0.2` or leave it out. KITE also accepts `kite-default@0.1` and merges your rules over 0.2. |
| `classes.<name>.tier` | Replaces. `secret` stays `never`. |
| `classes.<name>.alert`, `.talkOnly` | Replace. |
| `classes.<name>.words`, `.context`, `.except` | Apply edits in order. `"!x"` removes every exact match for `x`. Other entries append once. A word cannot start with `!`. |
| `classes.<new name>` | Adds a class. Needs `tier` and at least one word. `alert` and `talkOnly` default to false. A name starts with a lowercase letter and holds lowercase letters, digits, `_` and `-`, at most 32 in all. |
| `classes.secret` | Only `alert` changes. The words and formats are built in. |
| `cues` | Only the profile defines cue lists. |
| `rules.read`, `rules.write` | Your rules run before the profile's rules, after the invariants. Ids starting with `kite.` are reserved. |
| `places.trusted` | Appended. An exact host, or `*.` and a domain of two labels or more. No scheme, port or path. |
| `alerts.send` | Replaces. |

The plugins start with the default profile, apply `itemLexicons` and `itemLexiconExceptions` from `$KITE_HOME/rules.json` with the same append and `!` removal rules, then apply `policy.json`.

### Errors

A file is valid when it passes `policy.schema.json` and these checks:

| Check | Example of an error |
| --- | --- |
| A rule that names tier `never` or class `secret` must `withhold` (read) or `refuse` (write) | `{"if": {"tier": "never"}, "then": "summary"}` |
| Rule ids are unique | two rules with id `codex-no-health` |
| Every class a rule names exists after the merge | `{"if": {"class": "helth"}}` |
| Strings contain no unpaired surrogates | `{"context": ["\ud800"]}` |
| Each entry in `words`, `context` or `except` fits in 200 UTF-16 code units. Each merged list has at most 1,000 entries. | a word of 201 letters |
| A word cannot start with `!` after trimming whitespace | `{"words": [" !bluebird"]}` |

When migrating a large 0.1 override, run `kite policy check`. Inherited terms count once, even if repeated. Removing a term frees a place. For example, `money.words` inherits 71 terms, leaving room for 929 new ones.

Every error carries a JSON path. A file is applied whole or not at all.

| Reader | When `policy.json` has errors |
| --- | --- |
| Memory server | Fails closed: every recall and remember is refused with `policy file has errors; run kite policy check`. `overview` still answers and reports the number of errors with that notice; `kite policy check` lists them. `forget` still works, because removing a note neither discloses nor stores anything. |
| Plugins | Use the defaults when the file is invalid. In Claude Code, `/kite status` shows the policy error count. |

Only a path with nothing at all there, not even a link, means the default profile. A file that is there but cannot be opened or read (a link whose target is gone included), is not a regular file, is not UTF-8, or is not JSON (a leading byte order mark counts as not JSON) is one error at `$`. The memory server opens the file on every operation and reuses its earlier reading only when the file it opened has the same device, inode, size, modification time and change time, so a file that became unreadable is an error at once; it never keeps a failed read. The Claude Code plugin reads the file on each check and reuses the parsed policy when the bytes match. The Codex plugin reads the file for each check. `kite policy show` prints the merged policy, `kite policy check` lists the errors, and `kite policy explain` shows how a text is recognized and decided.

With a relative `KITE_HOME`, the `kite` command, `kite setup` and the memory server stop with a message. Neither plugin reads `policy.json` from a relative path.

## Recognition

In Python, `recognize(text, policy, mode, talk)` returns the classes a text touches, read in one of three modes, and, for each class but `secret`, the strings that matched. The same rules apply in both implementations; [`cases/recognition.json`](cases/recognition.json) pins them.

### Input

| Rule | Label (a title, a name, a file name) | Content (a transcript, a message, a file body) | Note (a field of a shared memory note) |
| --- | --- | --- | --- |
| Length read | up to 2,000 UTF-16 code units from the start | up to 20,000 UTF-16 code units from the start | up to 2,000 UTF-16 code units from the start, the longest a field may be |
| Apostrophes | U+2018 and U+2019 become `'` | same | same |
| Underscore | every `_` becomes a space | kept | kept |
| Word edge | ASCII letters and digits | ASCII letters, digits, `_` and `-` | as content |
| A space in a phrase matches | one or more white space or `-` characters | one or more white space characters | as content |
| Code | read as written | read as written | [ignore](#code-in-a-note) cues and context words inside code unless the word labels a value |
| Needed to mark a class | one hit | one hit up to 600 units, otherwise two distinct strings or three hits | one applicable [word](#context-words-in-a-note), [title](#the-health-title-pattern) or [value](#values-in-a-note) |
| `secret` | the plugin predicate | the plugin predicate | the note predicate |

All lengths count UTF-16 code units, so a character outside the Basic Multilingual Plane counts as two. White space is the JavaScript `\s` set: tab, line feed, vertical tab, form feed, carriage return, space, U+00A0, U+1680, U+2000 to U+200A, U+2028, U+2029, U+202F, U+205F, U+3000 and U+FEFF. `secret` is looked for in the whole text in every mode, not only in the length read for words. The two `secret` predicates are described under [Secret detection](#secret-detection).

### Note fields

The memory server reads every string a caller sends with a note, the same way when the note is written and each time it is read:

| Field | Read |
| --- | --- |
| `text` | in note mode |
| `source` | in note mode |
| each topic | in label mode and in note mode; the topic keeps the classes of both readings (`tax_return` is `money` as a label, where `_` ends a word). Its `secret` comes from the note mode reading. |

Each note takes the union of the classes found in its fields. KITE sets `talk=True` when screening conversations, including group transcripts, and read-only notes from [attached memory](../docs/agent-memory.md#attach-existing-memory). These checks include cited lines and speaker names.

### Context words in a note

In notes and conversations, `health`, `salary`, `money`, `legal`, `family` and the talk-only `personal` class describe someone's own affairs. The [shared rules](values.json) apply to each occurrence. A work sentence and a disclosure can share a field.

1. **Values** identify credentials and account or identity numbers independently. A money or pay label can also identify an amount. A product noun such as `payroll job` does not label a number elsewhere in the field.
2. **Ownership and people** include a nearby personal pronoun, a name, a possessive or a relationship. `We` can describe individuals. Generic user capabilities, work roles, software compounds, administrative processes and policy statements do not establish ownership.
3. **Implicit subjects** occur in personal notes. An appointment, pay review, medical result, court hearing or school pickup can stand on its own. Short headings and personal documents can identify private records. A date alone does not establish a person.
4. **Explicit rules** take precedence. A class at `never` always checks its words. Added standalone words and words explicitly removed from `context` remain direct matches. The profile keeps its strong terms inside code. Context words in code need a qualifying value.

The note recognizer also checks `noteTerms` in [values.json](values.json) for medicines, specialists, procedures, income, credit, immigration, court proceedings and family events. They use the same person and product checks. Explicit policy words supply the explanation first. Conversation screening collects offsets for both sets of terms. The talk-only restriction still applies to `personal`.

When work and a disclosure share a clause, a conjunction can separate the work action from the person's experience. A software term that directly qualifies the topic still matters, as in `surgery scheduling service`. Earnings verbs such as `takes home` and 每月实发 need a nearby amount. Amounts can use scales such as `grand` or 万. Product revenue and usage counts do not establish personal pay.

A receipt needs ownership, a value or a purchase cue. Kinship terms can follow a possessive and up to two modifiers. Injury descriptions, rates of pay, debts and income also have phrase checks. Quoting or denying a personal fact can still disclose it. `kite policy explain` reports the matched words with their signals and identifies sensitive values by kind.

| Note | Result | Reason |
| --- | --- | --- |
| `Kids mode` | No class | `mode` describes software. |
| `Kids are 4 and 7. Keep this out of the repo.` | `family` | The first sentence gives the children's ages. |
| `I moved the invoice job to cron.` | No class | The action concerns a scheduled job. |
| `Priya out for surgery until the deploy freeze ends` | `health` | The sentence names a person. |
| `Priya is refactoring the medical records importer` | No class | `medical records importer` is a software term. |
| 张三做完手术，部署交给李四。 | `health` | The comma separates the two clauses. |
| `Salary: 180k for the backend role.` | `salary` | The sentence contains a pay amount. |

**Value scope.** Strong values include SSN formats, masked card numbers, passport numbers, amounts with a currency, long digit strings, numbers grouped by thousands and values in table rows. Other values include four to twelve digits, uppercase identifiers, and amounts with a scale, a rate or two decimal places. KITE reads `2000/mo` and `2025.50` as amounts before checking for a year. It ignores counts and references such as `3000 ms`, `10,000 rows`, `PR 4821`, `v20240101` and `localhost:8080`. A year or date from 1900 to 2099 counts only when the field mentions last digits, as in `card ending 2025`.

**Boundaries.** Sentence breaks include line breaks, semicolons and sentence punctuation. Commas, parentheses and dashes can also end a clause. Value checks use the original boundaries, including fullwidth commas. For matching, KITE maps fullwidth characters U+FF01 to U+FF5E to ASCII and dash variants to `-` without changing offsets.

**Cues.** The profile defines `cues.personal`, `cues.possessive` and `cues.software`. KITE masks `cues.except` before checking personal cues, possessives and names, so `I/O` does not match `I`. Times include `8pm`, `5:30`, `the 15th` and `15号`. Technical references such as `3rd retry` and `2号节点` are excluded. Names include capitalized given names from [`values.json`](values.json), titles such as `CTO`, possessive roles such as `the candidate's` and Chinese surnames with titles such as 李工. Label and content modes read all words directly. The conversation handoff check uses note boundaries but counts each word on its own.

<details>
<summary>Context and boundary patterns</summary>

**Strong value**

```
(?<![0-9A-Za-z])[0-9*\u2022\u25cf#xX._]{3}[-. ][0-9*\u2022\u25cf#xX._]{2}[-. ][0-9]{4}(?![0-9])|(?<![*\u2022\u25cf#xX0-9A-Za-z])[*\u2022\u25cf#xX]{4}(?:[ -]?[*\u2022\u25cf#xX]{4}){0,2}[ -]?[0-9]{4}(?![0-9])|(?<![0-9])(?:[0-9]{4}[ -]?){3}[0-9]{1,7}(?![0-9])|(?<![0-9A-Za-z_])[A-Za-z]{1,2}[0-9]{6,9}(?![0-9A-Za-z_])|(?:[$\u00a3\u00a5\u20a0-\u20bf\uffe5]|(?:usd|eur|gbp|chf|cny|rmb|jpy|cad|aud|hkd|sgd|inr|nzd|sek|nok|dkk|krw|brl|mxn)(?![A-Za-z]))[ \t]?(?:[0-9]{1,3}(?:[,.' _\u00a0][0-9]{2,3}){1,5}(?:[.,][0-9]{1,2})?|[0-9]{1,12}(?:[.,][0-9]{1,2})?)(?![0-9])|(?<![0-9A-Za-z_.,])(?:[0-9]{1,3}(?:[,.' _\u00a0][0-9]{2,3}){1,5}(?:[.,][0-9]{1,2})?|[0-9]{1,12}(?:[.,][0-9]{1,2})?)(?![0-9])[ \t]?(?:(?:(?:k|m|mm|bn|million|millions|thousand|l|lakhs?|lacs?|crores?|cr|lpa|w)(?![A-Za-z])|万|千|百万|亿|萬|百萬|億)[ \t]?)?(?:[$\u00a3\u00a5\u20a0-\u20bf\uffe5]|(?:usd|eur|gbp|chf|cny|rmb|jpy|cad|aud|hkd|sgd|inr|nzd|sek|nok|dkk|krw|brl|mxn)(?![A-Za-z])|(?:dollars?|bucks|euros?|pounds?|yuan|rupees?|yen)(?![A-Za-z])|元|块|美元|欧元|英镑|日元|港币|塊|歐元|英鎊|港幣|円)
```

**Long or grouped number**

```
(?<![0-9A-Za-z_])[0-9]{8,}[Xx]?(?![0-9A-Za-z_])|(?<![0-9A-Za-z_.,'])[0-9]{1,3}(?:[,'_][0-9]{3}){1,5}(?![0-9]|[.,][0-9])
```

**Other number**

```
(?<![A-Za-z0-9_.,])(?:[0-9]{1,3}(?:[,.' _\u00a0][0-9]{2,3}){1,5}(?:[.,][0-9]{1,2})?|[0-9]{1,12}(?:[.,][0-9]{1,2})?)(?![0-9])[ \t]?(?:(?:k|m|mm|bn|million|millions|thousand|l|lakhs?|lacs?|crores?|cr|lpa|w)(?![A-Za-z])|万|千|百万|亿|萬|百萬|億|(?:\/|per[ \t]+)(?:h|hr|hour|mo|month|yr|year|annum|wk|week|day)(?![A-Za-z]))|(?<![A-Za-z0-9_.,])[0-9]{3,12}[.,][0-9]{2}(?![0-9]|[.,][0-9])|(?<![A-Za-z0-9_.,/#-])(?:[A-Za-z]{1,3}-?)?[0-9](?:[ -]?[0-9]){3,11}(?![0-9])|(?<![A-Za-z0-9_.,])[0-9]{1,3}(?:[. \u00a0][0-9]{3}){1,5}(?![0-9]|[.,][0-9])
```

**Uppercase identifier**

```
(?<![A-Za-z0-9_])(?=[A-Z0-9]{6,20}(?![A-Za-z0-9_]))(?=[A-Z]{0,5}[0-9])(?=(?:[A-Z]*[0-9]){2})(?![A-Z]+[0-9]{1,4}(?![A-Za-z0-9_]))(?![0-9]+(?![A-Za-z0-9_]))[A-Z0-9]{6,20}
```

- **Year or date** `(?:19|20)[0-9]{2}|(?:19|20)[0-9]{2}-[0-9]{1,2}-[0-9]{1,2}`
- **Sentence end** `[\n\r\u2028\u2029;\uff1b\u3002\uff01\uff1f]|[.!?](?=[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]|$)`
- **Clause end** `[\n\r\u2028\u2029;\uff1b\u3002\uff01\uff1f\uff0c\u3001\u2013\u2014()\uff08\uff09]|[.!?,](?=[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]|$)|(?<=[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff])-(?=[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff])`
- **Time** `(?<![A-Za-z0-9])[0-9]{1,2}(?::[0-9]{2})?[ \t]?(?:am|pm)(?![A-Za-z0-9])|(?<![A-Za-z0-9:])[0-9]{1,2}:[0-9]{2}(?![0-9:])(?![ \t]?(?:utc|gmt|z)(?![A-Za-z0-9]))|(?<![A-Za-z0-9])[0-9]{1,2}(?:st|nd|rd|th)(?![A-Za-z0-9])(?![ \t]*-[ \t]*party)(?![ \t]+(?:attempts?|tries|try|retry|retries|pass|passes|runs?|calls?|requests?|times?|iterations?|pages?|rows?|columns?|items?|steps?|lines?|fields?|bytes?|characters?|digits?|batch|batches|levels?|layers?|nodes?|shards?|replicas?|workers?|versions?|releases?|builds?|tests?|cases?|records?|entry|entries|tokens?|rounds?|chunks?|frames?|slots?|tiers?|tabs?|queries|query|percentiles?|party|parties)(?![A-Za-z0-9]))|(?<![0-9])[0-9]{1,2}[号日](?!志|集群|节点|机|服务器|库|表|实例|分片|环境|版|端口|字段|进程|线程|队列)`
- **Given name candidate** `(?<![A-Za-z0-9_'])[A-Z][a-z]{1,14}(?![A-Za-z0-9_])`
- **Title or possessive role** `(?<![A-Za-z0-9_])(?:CEO|CTO|CFO|COO|CIO|CPO|CMO|CISO|VP|SVP|EVP|GM|PM)(?![A-Za-z0-9_])|(?<![A-Za-z0-9_])(?:ceo|cto|cfo|coo|cio|cpo|cmo|vp|candidate|owner|customer|client|patient|employee|colleague|coworker|co-worker|teammate|manager|intern|contractor|applicant|founder|co-?founder|boss|director|recruiter)'s(?![A-Za-z0-9])`
- **Chinese surname with title** `[王李张刘陈杨黄赵吴徐孙朱胡郭林罗郑梁谢宋唐韩冯邓曹彭曾肖田董袁潘蒋蔡杜叶苏魏吕丁沈姚卢姜崔谭陆汪廖贾夏韦邹孟熊秦邱尹薛闫雷侯陶黎贺郝龚邵覃戴莫孔汤張劉陳楊黃趙吳孫羅鄭謝韓馮鄧蕭葉蘇魏呂盧譚陸賈韋鄒閆陶賀龔湯](?:总|總|工|经理|經理|总监|總監|老师|老師|主管|主任|老板|老闆|律师|律師|医生|醫生|博士|教授|先生|女士|小姐|阿姨|姐|哥)`
- **Chinese name before a word** `[王李张刘陈杨黄赵吴徐孙朱胡郭林罗郑梁谢宋唐韩冯邓曹彭曾肖田董袁潘蒋蔡杜叶苏魏吕丁沈姚卢姜崔谭陆汪廖贾夏韦邹孟熊秦邱尹薛闫雷侯陶黎贺郝龚邵覃戴莫孔汤張劉陳楊黃趙吳孫羅鄭謝韓馮鄧蕭葉蘇魏呂盧譚陸賈韋鄒閆陶賀龔湯][\u4e00-\u9fff]{1,2}$`

</details>

### Values in a note

Note mode also checks built-in labels and values for `money`, `identity` and `salary`. Overrides cannot change these checks. For these classes, label and content modes use word lists alone.

The matched string identifies the label or type of value. It never includes the value itself. KITE lowercases labels and collapses whitespace. For example, `ＡＣＣＴ：１２３４５６７８` matches `acct`.

| Match | Class | Reported string |
| --- | --- | --- |
| A label with the expected type of value | `money`, `identity` or `salary` | label |
| IBAN of the correct country length passing the mod-97 check | `money` | `iban` |
| US routing number passing its checksum in a sentence about an account | `money` | `routing number` |
| UK sort code and eight-digit account number in a sentence about an account | `money` | `sort code` |
| Labeled UPI ID | `money` | `upi id` |
| 支付宝 or 微信 account given as an email address or WeChat ID | `money` | four leading characters of the label |
| Four trailing digits after a marker such as 尾号 or 下4桁 in a clause mentioning a card | `money` | two leading characters of the marker |
| Chinese resident ID with a recognized region, valid date and check digit | `identity` | `resident id` |

The value must follow the label in the same clause. Pay amounts can occur later in the same sentence. A header can label values in the next 20 table rows or in the values of an SQL insert.

- Card brands and `card` require a card number format, a masked number or last digits, as in `Mastercard ending 4242`. A number can indicate `money` even if it fails the [secret checks](#value-secrets).
- Account abbreviations such as `acct` generally require at least six digits. A masked card or four last digits can also qualify. `Moved Trello card #1234 to Done` and `account #1042 in staging` stay shared.
- Most identity labels require a value as defined [above](#context-words-in-a-note). An Indian PAN requires its specific format. A Japanese My Number requires a valid check digit.
- Pay labels such as `bonus`, `TC` and 年収 require a currency, scale or rate. `I make $120k a year` counts. `make 10k requests` does not.

In fields about tests, KITE ignores published test cards and registry example IBANs listed in [`values.json`](values.json). For example, `Braintree test Visa 4111111111111111` stays shared. The [value checks](../src/memoket_kite/governance/values.py) define the country lengths, regions and checksums.

<details>
<summary>Label and value patterns</summary>

**Card and account labels**

```
(?<![a-z0-9_-])(?:(?:bank|credit|debit|prepaid)[ \t_-]?cards?|iban|sort[ \t]+code|bsb|401\(?k\)?|403\(?b\)?|(?:roth[ \t]+)?ira)(?![a-z0-9_-])|银行卡|銀行卡|储蓄卡|儲蓄卡|借记卡|借記卡|卡号|卡號|(?<![创構构新重搭组組自修扩擴内內封其提递遞转轉外成社移初高选選命集当當空心手家打员員施加美分完开開务務进進发發运運流并並平可单單多每首本该該同换換整执執])(?:工|建|农|農|中|招|交)行卡|邮储卡|郵儲卡|银联|銀聯|支付宝(?:账号|账户|帐号|帐户)|支付寶(?:帳號|帳戶|賬號|賬戶)|微信(?:支付)?(?:账号|账户|帐号|帐户|帳號|帳戶|賬號|賬戶)|(?:证券|股票)账户|(?:證券|股票)帳戶|开户行|開戶行
```

**Card brands**

```
(?<![a-z0-9_-])(?:visa|master[ \t-]?card|amex|american[ \t]+express|discover[ \t]+card|jcb|maestro|diners(?:[ \t]+club)?|union[ \t-]?pay|cards?)(?![a-z0-9_-])|カード
```

**Account abbreviations**

```
(?<![a-z0-9_-])(?:a\/c|acct(?:[ \t_-]*(?:no\.?|number|num|#))?|account[ \t_-]*(?:no\.?|number|num|#)|card[ \t_-]*(?:no\.?|num(?:ber)?|#)|cc[ \t_-]*(?:#|no\.?|num(?:ber)?)|checking|savings)(?:(?<=[#.])|(?![a-z0-9_-]))|收款(?:账户|账号|帐户|帐号|帳戶|帳號)|对公(?:账户|账号)|對公(?:帳戶|帳號)|(?:汇款|匯款|邮局|郵局)(?:账号|账户|帳號|帳戶)|口座番号|口座|普通預金|当座預金|支店|記号
```

**Identity labels**

```
(?<![a-z0-9_-])(?:national[ \t]+insurance(?:[ \t]+(?:number|no\.?))?|ni[ \t]+number|nhs[ \t]+(?:number|no\.?)|aadhaa?r(?:[ \t]+(?:number|no\.?|card))?|social[ \t]+insurance[ \t]+number|tax[ \t]+file[ \t]+number|hkid|nino|itin|dl[ \t_-]*(?:#|no\.?|number)|medicare[ \t]+(?:number|no\.?|card)|personalausweis(?:[ \t_-]*(?:nr\.?|nummer))?|(?:my|his|her|your|their)[ \t]+social)(?:(?<=[#.])|(?![a-z0-9_-]))|マイナンバー|個人番号|パスポート(?:番号)?|運転免許証(?:番号)?|在留カード(?:番号)?|保険証(?:番号)?
```

**Identity abbreviations**

```
(?<![A-Za-z0-9_-])(?:SIN|NI|NHS|CPF|TFN|NRIC|BSN|PESEL|DNI|NIE|NIF|CURP|EIN)(?![A-Za-z0-9_-])
```

**PAN label**

```
(?<![a-z0-9_-])pan(?:[ \t]+(?:card|number|no\.?))?(?![a-z0-9_-])
```

**My Number label**

```
(?<![a-z0-9_-])my[ \t]+number(?![a-z0-9_-])
```

**Pay labels**

```
(?<![a-z0-9_-])(?:bonus(?:es)?|total[ \t]+comp(?:ensation)?|comp|tc|ctc|take[ \t-]?home(?:[ \t]+pay)?|base[ \t]+(?:pay|salary)|annual[ \t]+(?:pay|income)|(?:got|get|gets|getting|gave|a|my|pay)[ \t]+raise|(?:hourly|daily|day|consulting|billing)[ \t]+rate|(?:i|she|he|they)(?:[ \t]+(?:now|still|only|currently|probably))?[ \t]+(?:earn|earns|earned|earning|make|makes|made|making)|offer(?=[ \t]*:))(?![a-z0-9_-])|年収|月給|給料|給与|ボーナス|手取り|時給|年俸|賞与
```

**Account word**

```
(?<![A-Za-z0-9])(?:routing|aba|rtn|accounts?|acct|checking|savings|ach|wire|bank(?:ing)?|deposit)(?![A-Za-z0-9])|账户|账号|帐户|帐号|帳戶|帳號|賬戶|賬號|银行|銀行|汇款|匯款|电汇|電匯
```

- **Pay amount** `(?:[$\u00a3\u00a5\u20a0-\u20bf\uffe5]|(?:usd|eur|gbp|chf|cny|rmb|jpy|cad|aud|hkd|sgd|inr|nzd|sek|nok|dkk|krw|brl|mxn)(?![A-Za-z]))[ \t]?(?:[0-9]{1,3}(?:[,.' _\u00a0][0-9]{2,3}){1,5}(?:[.,][0-9]{1,2})?|[0-9]{1,12}(?:[.,][0-9]{1,2})?)(?![0-9])|(?<![0-9A-Za-z_.,])(?:[0-9]{1,3}(?:[,.' _\u00a0][0-9]{2,3}){1,5}(?:[.,][0-9]{1,2})?|[0-9]{1,12}(?:[.,][0-9]{1,2})?)(?![0-9])[ \t]?(?:(?:(?:k|m|mm|bn|million|millions|thousand|l|lakhs?|lacs?|crores?|cr|lpa|w)(?![A-Za-z])|万|千|百万|亿|萬|百萬|億)[ \t]?)?(?:[$\u00a3\u00a5\u20a0-\u20bf\uffe5]|(?:usd|eur|gbp|chf|cny|rmb|jpy|cad|aud|hkd|sgd|inr|nzd|sek|nok|dkk|krw|brl|mxn)(?![A-Za-z])|(?:dollars?|bucks|euros?|pounds?|yuan|rupees?|yen)(?![A-Za-z])|元|块|美元|欧元|英镑|日元|港币|塊|歐元|英鎊|港幣|円)|(?<![A-Za-z0-9_.,])(?:[0-9]{1,3}(?:[,.' _\u00a0][0-9]{2,3}){1,5}(?:[.,][0-9]{1,2})?|[0-9]{1,12}(?:[.,][0-9]{1,2})?)(?![0-9])[ \t]?(?:(?:k|m|mm|bn|million|millions|thousand|l|lakhs?|lacs?|crores?|cr|lpa|w)(?![A-Za-z])|万|千|百万|亿|萬|百萬|億|(?:\/|per[ \t]+)(?:h|hr|hour|mo|month|yr|year|annum|wk|week|day)(?![A-Za-z]))`
- **PAN** `(?<![A-Za-z0-9])[A-Z]{3}[PCHFATBLJG][A-Z][0-9]{4}[A-Z](?![A-Za-z0-9])`
- **Table row** `(?<![^\n\r])[^\n\r]*(?:\|[^\n\r]*\||\t|,)[^\n\r]*`
- **SQL insert** `\(([^()\n]{1,400})\)[ \t]*values[ \t]*\(([^()\n]{1,400})\)`
- **Test context** `(?<![A-Za-z0-9])(?:tests?|testing|sandbox|staging|fixtures?|mocks?|dummy|samples?|examples?|demo|e2e|qa|unit|validators?|validate|validation|asserts?|stripe|braintree|adyen)(?![A-Za-z0-9])|测试|測試|テスト|沙箱|校验|校驗|示例|样例|樣例`
- **IBAN prefix** `(?<![A-Za-z0-9])[A-Za-z]{2}[0-9]{2}`
- **Routing number** `(?<![0-9A-Za-z_.,-])(?:0[0-9]|1[0-2]|2[1-9]|3[0-2]|6[1-9]|7[0-2]|80)[0-9]{7}(?![0-9A-Za-z_])(?![.,][0-9])`
- **Sort code and account number** `(?<![0-9])[0-9]{2}-[0-9]{2}-[0-9]{2}[ ,]{1,2}[0-9]{8}(?![0-9])`
- **UPI ID** `(?<![A-Za-z0-9])upi(?:[ \t_-]?(?:id|handle|vpa|address))?[ \t]*(?:[:=][ \t]*)?[A-Za-z0-9._-]{2,64}@[A-Za-z]{2,32}(?![A-Za-z0-9.@])`
- **Payment account** `(?:支付宝|支付寶|微信(?:支付)?)(?:账号|账户|帐号|帐户|帳號|帳戶|賬號|賬戶)[ \t]*(?::[ \t]*)?(?:[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}|wxid_[A-Za-z0-9_-]{3,40})`
- **Last digits** `(?:尾号|尾號|尾数|尾數|下4桁|下四桁)[ \t]*[0-9]{4}(?![0-9])`
- **Card mention** `卡|カード|(?<![A-Za-z0-9])cards?(?![A-Za-z0-9])`
- **Resident ID** `(?<![0-9A-Za-z_])[1-9][0-9]{5} ?(?:18|19|20)[0-9]{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12][0-9]|3[01]) ?[0-9]{3}[0-9Xx](?![0-9A-Za-z_])`

</details>

### Code in a note

KITE blanks code with spaces of equal length before checking cues and context words. Each blanked span counts as a software term. A trailing period after a source path such as `src/report.py` ends the sentence. Direct matches, context words labeling values and the health title pattern use the original text.

- Fenced and inline code, route paths including Chinese segments, calls such as `invoice()`, source paths such as `src/invoice.py` and dotted names such as `self.tax_rate` count as code. Dates, `SSN(000-12-3456)` and descriptions such as `MRI(brain + contrast)` remain text.
- Source extensions indicate code. Code folders and data extensions also indicate code outside personal folders. A home directory and its immediate children never count as code folders.
- Personal folders and document extensions can identify personal documents. Files such as `scan.PDF` and `` `~/Downloads/labs.pdf` `` provide personal cues. Project files such as `README.md` do not. A document URL on a host other than GitHub, GitLab, Bitbucket or GitHub's content hosts counts as a personal document.
- Email addresses, host names and other documents remain text. KITE ignores document extensions and software terms within documents. It reads Markdown link text separately from the target.

<details>
<summary>Code, address and document patterns</summary>

- **Description** `\((?![^)]{0,40}[a-z][A-Z])[A-Za-z\u3400-\u9fff](?:[A-Za-z0-9\u3400-\u9fff '&/+.-]|, ){0,39}\)`
- **Email address** `(?:mailto:)?[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z][A-Za-z0-9-]{1,62}`
- **Host name** `(?:[A-Za-z0-9-]{1,63}\.){1,8}[A-Za-z]{2,63}(?::[0-9]{1,5})?`

| List | Entries |
| --- | --- |
| Personal folders | `personal`, `private`, `documents`, `desktop`, `downloads`, `pictures`, `photos`, `scans` |
| Folders of code | `src`, `lib`, `libs`, `test`, `tests`, `spec`, `specs`, `fixture`, `fixtures`, `testdata`, `mock`, `mocks`, `assets`, `static`, `public`, `dist`, `build`, `vendor`, `node_modules`, `packages`, `docs`, `templates`, `examples`, `scripts`, `migrations`, `seeds` |
| Source file extensions | `.py`, `.pyi`, `.pyx`, `.ipynb`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.ts`, `.tsx`, `.mts`, `.cts`, `.go`, `.rs`, `.java`, `.kt`, `.kts`, `.scala`, `.swift`, `.c`, `.h`, `.cc`, `.cpp`, `.cxx`, `.hpp`, `.cs`, `.fs`, `.rb`, `.php`, `.pl`, `.lua`, `.jl`, `.dart`, `.ex`, `.exs`, `.erl`, `.hs`, `.clj`, `.sql`, `.sh`, `.bash`, `.zsh`, `.ps1`, `.bat`, `.css`, `.scss`, `.sass`, `.less`, `.vue`, `.svelte`, `.proto`, `.graphql`, `.gql`, `.tf`, `.gradle`, `.wasm`, `.so`, `.dll`, `.dylib`, `.class`, `.jar`, `.prisma` or `.sol` |
| Data file extensions | `.json`, `.jsonl`, `.yaml`, `.yml`, `.toml`, `.ini`, `.cfg`, `.conf`, `.env`, `.lock`, `.xml`, `.htm`, `.html`, `.map`, `.snap`, `.tmpl`, `.j2`, `.hbs` or `.ejs` |
| Document extensions | `.pdf`, `.doc`, `.docx`, `.odt`, `.rtf`, `.pages`, `.txt`, `.text`, `.md`, `.markdown`, `.csv`, `.tsv`, `.xls`, `.xlsx`, `.ods`, `.numbers`, `.ppt`, `.pptx`, `.odp`, `.key`, `.jpg`, `.jpeg`, `.png`, `.gif`, `.heic`, `.heif`, `.tif`, `.tiff`, `.bmp`, `.webp`, `.eml`, `.msg`, `.mbox`, `.vcf`, `.ics`, `.zip`, `.gz`, `.tgz`, `.tar`, `.7z`, `.rar`, `.bz2`, `.xz`, `.dmg`, `.mp3`, `.m4a`, `.wav`, `.mp4`, `.mov`, `.epub`, `.ofx` or `.qfx` |
| Project files | `readme`, `changelog`, `changes`, `history`, `license`, `licence`, `copying`, `notice`, `authors`, `contributing`, `security`, `code_of_conduct` and `todo`, each with any extension of letters |

</details>

### Terms

KITE trims each entry in `words`, `context`, `except` and the cue lists, converts curly apostrophes to `'`, lowercases the entry and skips empty entries. A word is a context word if its normalized form appears in `context`.

Python and TypeScript share a fixed lowercase table for ASCII capitals and 592 Latin, Greek, Cyrillic, Armenian and fullwidth Latin letters. Mappings preserve UTF-16 length. Other letters keep their case. In the input text, KITE preserves ASCII case and uses the same table for other letters.

| Term | Matched as |
| --- | --- |
| ASCII (U+0020 to U+007E) | Match letters case-insensitively. A run of spaces matches at least that many separators from the input table. In label mode, include adjacent hyphens in the run. Each end that is a letter or digit requires a word boundary. Punctuation at either end needs no boundary. |
| Other | Match a literal substring after the normalization above. `Врач` matches `врачу` and `ВРАЧ`. `médical` matches `mÉdical` but misses `Médical` and `MÉDICAL` because the text keeps its ASCII case. |

The ASCII terms of one list form one alternation in list order. The text is scanned left to right; at each position the earliest term in the list that matches wins, and the next search starts where that match ended.

### One class, step by step

1. Blank out the class's `except` terms, read as above in the same mode: each match of their ASCII alternation, then every occurrence of each non-ASCII term in list order, is replaced by the same number of spaces.
2. Count hits in the blanked text. Every hit adds one; its distinct key is the matched string lowercased, with each run of white space made one space. A non-ASCII term's key is the term.
   1. Built-in health title hits, in text order.
   2. ASCII term hits, in text order.
   3. Non-ASCII terms, in list order, each counted at every non-overlapping occurrence.
3. Apply the threshold from the input table. A `talkOnly` class counts only when `talk` is true.

In note mode KITE scans the health title, standalone ASCII terms, ASCII context words labeling values, built-in labels, other ASCII context words, then standalone and contextual non-ASCII terms. Each group preserves list order. Context words count once per qualifying hit, even when both value and context checks pass.

Context, title and personal event checks blank code and document extensions before applying `except`. Software and personal cues use the same text before class exceptions. Other checks use the text from step 1.

`matched` contains distinct keys per class. Conformance cases sort them by code point. Regex scans stop early once the shared hit count exceeds 50. Non-ASCII terms and independent [value checks](#values-in-a-note) can still add keys.

### The health title pattern

The built-in title pattern matches `Dr Chen` and `notes_Dr Chen`, but excludes `XDr Chen` and `DR plan`. In notes it accepts an optional period with `(?<![A-Za-z0-9])Dr\.?[ \t]+[A-Z][a-z]+`. Label and content modes use `(?<![A-Za-z0-9])Dr[ \t]+[A-Z][a-z]+` and match `Dr. Chen` through the word `dr.`.

## Secret detection

KITE recognizes `secret` by formats and values. All three modes check the following patterns.

| Found | Examples of the shape |
| --- | --- |
| A key by its format | Anthropic, OpenAI and OpenRouter keys; GitHub tokens (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`); AWS access key ids; Slack tokens and webhook URLs; Google API keys; Stripe live keys; GitLab and npm tokens; private key blocks |
| A value in an authorization header or a URL | `Authorization: Bearer ...`, `Basic ...`, `Authorization: token ...`, `scheme://user:password@host` |
| A value assigned to a secret-like name | `API_KEY=...`, `password: '...'`, `"clientSecret": "..."`, a quoted `x-api-key: ...` header |

A key needs at least 12 characters in its random part, enough distinct characters and sufficient entropy. KITE excludes placeholder words such as `example` and `changeme` and runs of five equal or consecutive characters. For assignments, KITE converts names to snake case and checks `secretNamePattern` in [`rules.ts`](../plugins/kite/hooks/rules.ts). Types, booleans, variables and masks do not count as values. A word such as `password` alone never matches.

Two predicates read these findings:

| Predicate | Used for | A secret is |
| --- | --- | --- |
| Plugin | label and content mode | any of the three findings; a short value counts (`DB_PASSWORD=hunter2`) |
| Note | every field of a shared memory note | a key, an authorization header or URL containing a credential, a qualifying assignment, a [password in prose](#a-password-said-in-prose) or a [value secret](#value-secrets) |

A note is prose an agent wrote, and some secret-like parts of a name also name ordinary things there: a primary or sort key, a DSN field, a test pass. The parts of a name are the matches of `secretNamePattern`, looked for wherever one can start. A part is weak when it is `key` or `dsn`, or when it is `pass` and the whole name is `pass`; every other part is strong (`api_key`, `private_key`, `password`, `token`, `secret`, `database_url`, and `pass` inside a longer name such as `DB_PASS` or `SMTP_PASS`). In a note, a value assigned to a secret-like name counts when:

- the name holds a strong part, whatever the value's length or shape; or
- its only parts are weak, the value looks random, by the same test as a key's random part above, and it holds at least two of uppercase letters, lowercase letters and digits.

Either way, three kinds of value never count:

- a template value: one that holds `example`, `sample`, `dummy`, `placeholder`, `your`, `xxxx`, `redacted`, `changeme`, `change_me`, `fake`, `insert`, `replaceme`, `replace_me`, `...`, `<`, `>` or `{{`, in any case, with `-` allowed for `_` (the `PLACEHOLDER` test in `secrets.ts`);
- a type, boolean, variable or mask, as above;
- a reference to an environment variable: `process.env.X`, `os.environ[...]`, `env.X`, `${X}` or `$X`.

So `Primary key: user_id`, `sort_key: created_at`, `sort_key: orders-by-customer`, `cache_key=user:42` and `OPENAI_API_KEY=your-api-key` are secrets to the plugin and not in a note; `password: hunter2` and `DB_PASS=hunter2` are secrets to both, and so is `cache_key=` followed by a random-looking mix of letters and digits.

The reference is [`plugins/kite/hooks/secrets.ts`](../plugins/kite/hooks/secrets.ts): `findSecrets` and `hasAssignedValue` for the plugin predicate, `holdsNoteSecret` for the note predicate. The Python implementation is a port of it (`holds_secret`, `holds_note_secret`). The plugin also knows key files by path and commands that print keys; those are plugin rules, not part of the policy.

### A password said in prose

A note also counts a password said in a sentence, such as `the wifi password is` followed by the value. Only the note predicate reads this shape; the plugin predicate does not. The shape is:

1. A password word bounded by characters other than ASCII letters or digits. `password`, `passwd`, `passcode` and `passphrase` match in any case. `PIN` must be uppercase here because lowercase `pin` often refers to a version. [Numeric PINs](#value-secrets) match in any case.
2. Optionally, `for` and one to four words (`password for the staging box`). A word here is a run of characters other than white space, `:` and `=`.
3. A separator: `is`, `was`, `is:` or `was:` with spaces or tabs before and after it, or `:` or `=` with optional spaces or tabs around it. Matching is case-insensitive except for `PIN`.
4. The value, which counts when it is:
   - quoted in `"`, `'` or backticks and holds 4 to 400 characters after trimming white space, unless it is in backticks and is an environment variable's name: an uppercase ASCII letter followed only by uppercase letters, digits and `_` (`` `DB_PASSWORD` ``), which says where the password is kept rather than giving it; or
   - unquoted and 4 to 400 characters long with a digit, an ASCII punctuation mark other than `-` and `_`, or both uppercase and lowercase letters. An unquoted value runs to the next white space, quote, backtick, bracket, `;` or `,`, and a trailing `.`, `:`, `!` or `?` belongs to the sentence, not to the value.

An unquoted value ends its clause when what follows it is the end of the text or a line break, with nothing but spaces or tabs between, or one or more of `.`, `,`, `;`, `:`, `!`, `?`, `)`, `]` and closing quotes followed by the end of the text or white space, so a password inside quoted speech still counts. When more words follow, a value must contain both an ASCII letter and a digit. KITE excludes member access, known technical terms and versioned words in this position. For example, `My password is Hunter2!x9 and my card` counts as a secret. Descriptions such as `SHA-256 hashed`, `Reset on Friday` and `self.pw2 in the fixture` pass, as do calls and indexing expressions such as `hashPassword(plain)` and `Annotated[str, ...]`. Two unquoted values that end their clause are not values either:

- a member access with no digit, such as `config.password` in `password = config.password`, which is code;
- a hyphen compound whose last part, in any case, is `only`, `protected`, `compliant`, `managed`, `generated`, `encrypted`, `hashed`, `encoded`, `enabled`, `based`, `free`, `safe`, `length`, `digit`, `digits`, `char`, `chars`, `character`, `characters`, `bit`, `bits`, `byte` or `bytes` (`MFA-protected`, `HTTPS-only`, `4-digit`). These words say how a password is kept or how long it is, and a chosen password rarely ends in one, so the list stays short.

The three kinds of value listed above never count here either: a template value, a type, boolean, variable or mask, and a reference to an environment variable. Lengths count UTF-16 code units.

So `The admin password is stored in the team vault.`, `the password is auto-generated per user`, `The wifi password is <wifi-password>.`, `The password is SHA-256 hashed.`, `The password is MFA-protected.`, `password = hashPassword(plain)`, `` The password is `DB_PASSWORD` from the env file. `` and `The parser version pin is 2.31.0.` are stored, while the same password words followed by a quoted value, or by a value with a digit, a symbol or mixed case that ends its clause, are refused.

Known limits, on both sides. An unquoted password followed by more words can be missed if it looks like a version or lacks a letter or a digit. A password that is one plain word, all lowercase or all uppercase (a dictionary word, say), is not recognized when it is written unquoted, because it cannot be told apart from the next word of an ordinary sentence; neither is an unquoted password that ends in one of the hyphen parts above, nor one in backticks that is written like an environment variable's name. In the other direction, a quoted value counts whatever it holds, so a quoted description such as `the password is "SHA-256 hashed"` is still refused. An unquoted value stops at white space, a quote, a backtick, a bracket, `;` or `,`, so a password that holds one of these is read only up to it and, with more text after, is not recognized. Only the value right after the separator is read, so a sentence such as `the password was reset to` followed by the value is not recognized, and neither are other phrasings or languages.

### Value secrets

In note mode, KITE checks the whole field for credentials, including values inside code. It normalizes fullwidth characters and dashes as in [context checks](#context-words-in-a-note). The write policy refuses the original text containing a detected secret. The read policy withholds it. In MCP, [Keep](#secrets) can store a screened placeholder instead.

| Type | Examples |
| --- | --- |
| Passwords, PINs and codes | `pin: 4831`, `CVV 123`, `OTP: 482 913`, 支付密码 123456, パスワードは Hunter2024 |
| Login pairs and security answers | `login is sam / Tr0ub4dor&3`, `security question: favorite pet? answer: Fluffy` |
| Structured fields | `{"cardPin":"4831"}`, a `pin` column over `4831`, `INSERT INTO users (pin) VALUES ('4831')` |
| Passwords in connection settings | `PGPASSWORD=Xk9mP2q`, `redis://:Xk9mP2q@cache:6379`, `mysql -pXk9mP2q` |
| Authentication and recovery | TOTP seeds, `otpauth://` URLs with a secret, backup and recovery codes |
| Payment cards | Numbers that match an issuer's prefix and length and pass the Luhn check |
| Wallets | Seed phrases, WIF and extended private keys, labeled 64-digit hexadecimal keys and keypair arrays |

**Labels.** A label needs a matching value. `Pin the numpy version`, `password reset flow` and `Sign-in: OIDC / OAuth2` pass. Separators include punctuation, assignment signs and words such as `is`. Up to four words can identify the credential, as in `the PIN for the office printer is 4455`. A label can end a camelCase name. Tables support up to 22 cells across and 20 rows below a header. SQL inserts pair columns with their values.

**Codes and passwords.** KITE recognizes 4 to 12 digits for PINs and 3 to 12 for card security codes. A credential label also accepts English or Chinese digit words listed in `values.json`. The matcher reads up to 12 words, allowing spaces, tabs, commas, enumeration commas and hyphens between them. All-zero codes, counts and plain years without a separator are excluded. Nonnumeric passwords without a separator must mix letters with digits or punctuation other than hyphens and underscores. Login pairs exclude protocol and version names. A security answer must end its clause. An answer label following a security question must appear on the same line within 160 units.

**Unlabelled passwords.** In notes, KITE checks isolated tokens of 10 to 64 characters for mixed case, digits, a symbol outside the Base64 alphabets and sufficient character variety. It requires at least two digits or two such symbols. It skips email addresses, repeated or sequential runs and common template shapes. A password made only of letters and numbers needs another signal. `kite policy explain` reports the kind of credential without printing its value.

**Cards.** KITE checks 13 to 19 digits written together or in groups separated by spaces, slashes or hyphens. Lengths of 13, 14, 17 and 18 digits also require a card word in the field. Published test numbers and valid Chinese resident IDs are excluded. A security code beside `test card` or a published test number in a field about tests counts as test data. Masked cards can indicate `money` without revealing a full number.

**Seed phrases.** At least eight of twelve words must be distinct. Labeled phrases allow one word outside the BIP39 English list or a sequence of single CJK ideographs. An unlabeled phrase needs twelve BIP39 words with consistent casing and at most four common prose words. Lists, arrays and table cells can all contain phrases.

**Limits.** KITE can miss card groups separated by periods, plain-word passwords, answers under unfamiliar labels and unlabeled table data. Test exceptions can also hide real data that matches a published example. A label with an unrelated number can cause a refusal, as in `Pin 1234 in the GPIO map is unused`. See the [credential checks](../src/memoket_kite/governance/secrets.py) for the exact rules.

<details>
<summary>Credential labels and value patterns</summary>

**Password**

```
(?<![A-Za-z0-9])(?:pass(?:word|wd|code|phrase)|pass[ \t]phrase|pwd|pw|wi-?fi[ \t_-]?pass|passwort|kennwort|mot[ \t]de[ \t]passe|contrase[n\u00f1N\u00d1]a|senha|wachtwoord)(?![A-Za-z0-9])|密码|密碼|口令|パスワード
```

**PIN and other codes**

```
(?<![A-Za-z0-9])pin(?:码|碼|コード|番号)|(?<![A-Za-z0-9])(?:(?:card|atm|debit|bank)?pin(?:[ \t_-]?(?:code|number|no|num))?|otp|one[ \t-]time[ \t-](?:code|password|passcode|pin)|(?:verification|2fa|mfa|sms|d\x6for|gate|alarm|disarm|lock|garage|keypad|entry|access|unlock|lockbox|locker|safe|entrance|intercom|pass|login|log[ \t-]in|sign[ \t-]?in|auth|authentication|authenticator|confirmation)[ \t_-]code|(?:your|the|my)(?:[ \t]+[0-9]{1,2}[ \t-]?digit)?[ \t]+code|(?:safe|lock|locker|padlock)[ \t]+(?:combination|combo))(?![A-Za-z0-9])|验证码|驗證碼|校验码|校驗碼|动态码|動態碼|门禁码|門禁碼|解锁码|解鎖碼|开门码|開門碼|进门码|進門碼|通行码|通行碼|暗証番号|暗証コード|認証コード|確認コード|認証番号|確認番号|ワンタイムパスワード
```

**Code requiring a separator**

```
(?<![A-Za-z0-9])(?:2fa|mfa|2sv|two[ \t-]factor|two[ \t-]step)(?![A-Za-z0-9])
```

**Card security code**

```
(?<![A-Za-z0-9])(?:(?:card)?(?:cvv2?|cvc2?|cvn|csc)|(?:amex|card)[ \t_-]?cid|security[ \t_-]code|card[ \t-]verification[ \t-](?:value|code))(?![A-Za-z0-9])|安全码|安全碼|セキュリティコード
```

**Security answer**

```
(?<![A-Za-z0-9])(?:security[ \t_-]?(?:question[ \t_-]?)?answers?|secret[ \t_-]?answers?|challenge[ \t_-]answers?|answers?[ \t]to[ \t](?:my|the|your)[ \t]security[ \t]questions?|(?:mother|mom|mum)(?:[\x27\u2019]?s)?[ \t_-]maiden[ \t_-]name|first[ \t_-]pet(?:[\x27\u2019]?s)?(?:[ \t_-]name)?)(?![A-Za-z0-9])|密保答案|密保问题答案|密保問題答案|安全问题答案|安全問題答案|安全提示问题答案|安全提示問題答案|密码提示答案|密碼提示答案|秘密の質問の答え
```

**Seed phrase**

```
(?<![A-Za-z0-9])(?:seed(?:[ \t-]?(?:phrase|words?))?|(?:secret[ \t-])?recovery[ \t-](?:phrase|words|seed)|backup[ \t-](?:phrase|seed|words)|mnemonic(?:[ \t-](?:phrase|words|seed))?|(?:wallet|ledger|trezor)[ \t-](?:seed|words|phrase))(?![A-Za-z0-9])|助记词|助記詞|种子词|種子詞|恢复短语|恢復短語
```

**Private key**

```
(?<![A-Za-z0-9])(?:private[ \t_-]?key|priv(?:[ \t_-]?key)?|wallet[ \t_-]key|secret[ \t_-]key|(?:signer|signing|metamask|eth|ethereum|solana|account)[ \t_-]?key|key[ \t_-]?pair)(?![A-Za-z0-9])|私钥|私鑰|秘密鍵
```

**Login**

```
(?<![A-Za-z0-9])(?:log[ \t-]?in|sign[ \t-]?in|credentials?|creds|wi-?fi|wlan|user(?:name)?[ \t]*(?:\/|and|&)[ \t]*pass(?:word)?)(?![A-Za-z0-9])|账号密码|帳號密碼|賬號密碼|账户密码|帳戶密碼|用户名和密码|用戶名和密碼|账号和密码|帳號和密碼|用户名密码|用戶名密碼
```

**Password after username**

```
(?<![A-Za-z0-9])(?:user(?:name)?|login|e-?mail|account|uid)[ \t]*[:=][ \t]*[^\t\n\v\f\r ,;]{1,64}[ \t]*(?:[,;/][ \t]*)?pass(?![A-Za-z0-9])
```

**Backup and recovery codes**

```
(?<![A-Za-z0-9])(?:backup|recovery|2fa|mfa|one[ \t-]time|emergency)[ \t_-]codes?(?![A-Za-z0-9])
```

**TOTP seed**

```
(?<![A-Za-z0-9])(?:(?:2fa|mfa|totp|otp|authenticator)[ \t_-]?(?:seed|secret|key)|totp)(?![A-Za-z0-9])
```

- **Explicit separator** ``[\x22\x27*_`]{0,3}(?:[ \t]{0,8}(?:->|=>|\u2192|[:=|>#]|就?是|为|為|は)|[ \t]{1,8}(?:is|was|are)(?:[ \t]{0,8}:)?(?=[ \t])|[ \t]{1,8}-(?=[ \t]))(?:[ \t]{0,8}[\x22\x27*_`#(]{1,3}){0,2}[ \t]{0,8}``
- **Credential qualifier** `[ \t]+(?:for|to|of|on|at|in)(?:[ \t]+[A-Za-z0-9\x27\u2019-]{1,24}){1,4}?(?=[ \t]*(?:[:=]|(?:is|was)[ \t]))`
- **End of digits** `(?![0-9A-Za-z_])(?![.,][0-9])(?!-[A-Za-z])(?![ \t]{0,2}(?:(?:digits?|chars?|characters?|bits?|bytes?|times|attempts?|tries|retries|mins?|minutes?|secs?|seconds?|ms|hours?|hrs?|days?|weeks?|months?|years?|lines?|rows?|files?|tests?|users?|items?|requests?|records?|entries|steps?)(?![A-Za-z])|%|位|次|秒|分钟|分鐘|小时|小時|天|个|個|字|行|条|條|件|人))`
- **End of credential** ``[ \t]*(?:[\r\n]|$|\|)|[.,;:!?)\]}\x22\x27`*\u201d\u2019\u3001\u3002]+(?:[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]|$|[^\x00-\x7f])|(?=<\/|&[A-Za-z_]{1,40}=)``
- **Security question** `(?<![A-Za-z0-9])(?:(?:security|secret|challenge)[ \t_-]questions?|q(?=[ \t]*:[^\n]{0,80}(?:born|birth|pet|maiden|teacher|nickname|childhood|mascot)))(?![A-Za-z0-9])|密保问题|密保問題|安全问题|安全問題|安全提示问题|安全提示問題|秘密の質問`
- **Answer after a question** `(?<![A-Za-z0-9])(?:answers?|ans|a(?=[ \t]*:))(?![A-Za-z0-9])|答案|答え`
- **Login pair** `([A-Za-z0-9][A-Za-z0-9._%+@-]{0,63})(?:[ \t]{0,3}[/|][ \t]{0,3}|[ \t]{1,3}(?:and|&)[ \t]{1,3}|:)([A-Za-z0-9!#$%&()*+,./:;<=>?@\[\]^_{|}~-]{4,64})(?![!-~])`
- **Private key bytes** `\[(?:[ \t\r\n]{0,4}[0-9]{1,3}[ \t\r\n]{0,4},){31}(?:(?:[ \t\r\n]{0,4}[0-9]{1,3}[ \t\r\n]{0,4},){32})?[ \t\r\n]{0,4}[0-9]{1,3}[ \t\r\n]{0,4}\]`
- **Wallet key** `(?<![A-Za-z0-9])(?:5[HJK][1-9A-HJ-NP-Za-km-z]{49}|[KL][1-9A-HJ-NP-Za-km-z]{51}|[xyzt]prv[1-9A-HJ-NP-Za-km-z]{106,107})(?![A-Za-z0-9])`
- **Card number** `(?<![0-9A-Za-z_.])[0-9]{13,19}(?![0-9A-Za-z_])(?!\.[0-9])|(?<![0-9A-Za-z_.])(?<![0-9]{4}[ /-])(?<![0-9]{4}  )(?:[0-9]{4}(?:(?:[ /-]| {2})[0-9]{4}){3}(?:[ /-]| {2})[0-9]{3}|[0-9]{4}(?:(?:[ /-]| {2})[0-9]{4}){2}(?:[ /-]| {2})[0-9]{1,7}|[0-9]{4}(?:[ /-]| {2})[0-9]{6}(?:[ /-]| {2})[0-9]{4,5})(?![0-9A-Za-z_])(?!\.[0-9])(?!(?:[ /-]| {2})[0-9]{4}(?![0-9]))`
- **Card word** `(?<![A-Za-z0-9])(?:(?:bank|credit|debit|prepaid)?cards?|cc|visa|master[ \t-]?card|amex|american[ \t]express|discover|jcb|diners|maestro|union[ \t-]?pay|cvv2?|cvc2?|pan|exp(?:iry|ires|iration)?)(?![A-Za-z0-9])|卡|カード`
- **camelCase name** `(?<![A-Za-z0-9])[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)+(?![A-Za-z0-9])`
- **Authentication URI** `otpauth:\/\/[^\t\n\v\f\r ]{0,200}?[?&]secret=([A-Za-z2-7]{16,128})`
- **Password variable** ``(?<![A-Za-z0-9_])[A-Z0-9_]{0,40}(?:PASSWORD|PASSWD|PWD)[ \t]*=[ \t]*([^\t\n\v\f\r \x22\x27`;,]{4,128})``
- **URL with an empty username** `(?<![A-Za-z0-9+.-])[a-z][a-z0-9+.-]{0,15}:\/\/:([^\t\n\v\f\r @/]{3,256})@`
- **MySQL password flag** `(?<![A-Za-z0-9_-])(?:mysql|mysqldump|mysqladmin|mysqlsh|mariadb)(?:[ \t]+[^\t\n\v\f\r ]{1,80}){0,8}?[ \t]+-p([^\t\n\v\f\r \x22\x27-][^\t\n\v\f\r \x22\x27]{2,63})(?![^\t\n\v\f\r ])`

</details>

## Places and alerts

These fields only affect the plugin. The memory server ignores them.

| Field | Values | Effect |
| --- | --- | --- |
| `places.trusted` | host names | A memory carried to one of these hosts, or to the model provider's own API host, raises no send alert. `api.example.com` is an exact host, compared case-insensitively. `*.example.com` covers every host that ends in `.example.com`, not `example.com` itself. |
| `alerts.send` | `any`, `private`, `high` | The least emphasis a memory carried to another place needs to raise a send alert. `any` (the default) alerts on every carried memory. |

A read raises an alert when a High item enters the model context. A held note discloses only metadata and raises no read alert. Saving a note to local shared memory raises no send alert.

## Receipts

KITE appends receipts to `$KITE_HOME/memory/agents.xml.kite/receipts.jsonl` by default and flushes them under the log's lock before returning. Every `.sqlite3` database uses the corresponding `.xml.kite` folder. See [custom database paths](../docs/agent-memory.md#files-backups-and-limits). When a note write is known to have committed before a receipt failure, KITE reports that the memory changed. An interruption can leave an attachment change pending. Run `kite memory attached` to finish recovery before retrying. Access requests leave a receipt even if no notes are released. Attach and detach receipts record the name in `attached`, the project id and the operation id.

If a read stops while the receipt log lock is busy, KITE saves its receipt in `receipts.stopped/` beside the log. Readers include it there until the next writer appends it to the log.

Receipts record the time, agent, operation, project id, `crossing: true` for all-project reads, disclosed ids with actions and rule ids, forgotten ids and counts by decision and rule. They omit text, queries, access reasons, sources, topics, project names, hosts and paths. `kite receipts` skips and reports an incomplete final line.

Grant and revocation receipts identify the grantee (`agent`), project id (`project`), class names (`classes`), grant id (`grant`) and decision source (`how`). Terminal changes use `cli`. An individual disclosure under `kite.read.granted` records the grant id. Count and vocabulary queries record rule totals without grant ids. Importing a receipt never grants access. Prompt decisions use `ask` for six months and `once` for **Allow for this session**. Only lasting grants appear in the SQLite grants table.

## Forget

Forget removes the selected notes, unused source lines and topic references, and empty sessions in one locked write. Each tombstone records the id, time, caller, reason and fingerprint version (`v="2"`). It retains separate salted HMAC-SHA256 digests and shingle prints for text and source. Prints cover successive triples of words or CJK characters. Source references are exempt if they contain no whitespace and are a `file:` reference, a URL with scheme, a path with a slash ending in a filename with an extension or in a trailing slash, or a 7 to 40 digit hex commit id.

An agent rewrite matches when either field matches either forgotten field by normalized digest, or at least three shared prints cover at least 80% of the smaller set. Paraphrases escape this check. Replaced notes leave no blocking prints. A person may store the words again. Writes fail closed on unknown fingerprint versions or a missing or mismatched salt for forgotten fingerprints.

## Conformance

| File | Pins | Run by |
| --- | --- | --- |
| [`cases/recognition.json`](cases/recognition.json) | a text, a mode (label, content or note) and talk: the classes and `matched` | both implementations (`kite policy test`, the Claude plugin's tests) |
| [`cases/decisions.json`](cases/decisions.json) | the action, rule id and optional `asked` flag for a note and request | the Python implementation (`kite policy test`) |
| [`cases/policies.json`](cases/policies.json) | an override file: valid or not, and where its errors are | every implementation that reads `policy.json` (`kite policy test`, the Claude plugin's tests) |
| [`cases/variants.json`](cases/variants.json) | note classes for each form of a sensitive value and each developer note | the Python and Claude plugin tests, separately from `kite policy test` |

Run `kite policy test` for the shipped profile, or supply case files with `--cases DIR`. Each decision case merges its own override. Use `kite policy check` to validate your installed policy. An empty or malformed case file fails before any case runs.

Implementations must agree on classes, sorted `matched` strings, delivered actions, rule ids, expected `asked` flags, validity and error paths. Overreach, over-refusal and interruptions must all be zero. An `ask` returning a card counts separately as an ask fallback. See the [cases guide](cases/README.md) for formats and scoring.

## Versioning

The current profile is `kite-default@0.2`. The version covers the file shape, field meanings, tiers, actions, conditions, rule ids and recognition rules. The default word lists, context lists and cues can grow within a version. Conformance cases change with them.

`kite policy check` identifies the default your override extends. Both `kite-default@0.1` and `kite-default@0.2` use the current profile. Your rules keep their order and precede `kite.read.own` and `kite.read.sensitive`. An unknown `extends` value is an error.

Each implementation ships a copy of the profile. Edit only the files in this folder, then run:

```sh
node governance/sync.mjs          # write the copies
node governance/sync.mjs --check  # exit 1 and list the copies that drifted
```

| Copy | Used by |
| --- | --- |
| `src/memoket_kite/governance/data/` | the Python package: the profile, the schema, `values.json` and the cases, byte for byte |
| `plugins/kite/hooks/policy-data.ts` | the plugin: `DEFAULT_POLICY` and its TypeScript types |
| `plugins/kite/hooks/value-data.ts` | the plugin: the BIP39 list, the test card numbers, the example IBANs and the given names of `values.json` |
| `plugins/kite/hooks/fixtures/conformance.ts` | the plugin's tests: every case file, under its base name |
