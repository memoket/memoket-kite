# KITE Memory Policy 0.1

A policy says what KITE's shared agent memory accepts, what it hands out, and what the Memory Console points out. It is data: one JSON profile that ships with KITE, plus an optional file of your own changes. The Python memory server and the TypeScript Console use the same profile, recognition cases and policy validation cases.

| File | What it is |
| --- | --- |
| [`default-policy.json`](default-policy.json) | The profile `kite-default`, version `0.1`. The canonical copy. |
| [`policy.schema.json`](policy.schema.json) | JSON Schema (draft 2020-12) for a profile and for your override file. |
| [`cases/`](cases/) | Conformance cases both implementations run. |
| [`sync.mjs`](sync.mjs) | Writes the copies the Python package and the Claude plugin ship. `--check` fails when they drift. |
| `$KITE_HOME/policy.json` | Your changes. Optional. `KITE_HOME` defaults to `~/.local/share/kite` and must be an absolute path or start with `~/`. |

How agents use the shared memory is described in [Shared agent memory](../docs/agent-memory.md).

## What it governs

The memory server and CLI enforce the write and read rules. The Memory Console observes tool calls and uses classes, places and alerts to describe them. It cannot block a call or prompt.

The XML file is plaintext under your user account. Any process running as you, including an agent with shell access, can open it directly. Rules cover recognized words and formats at the memory tools. Copies already in a transcript, model context or backup remain accessible there.

## Tiers

Strict to loose. A note's tier is the strictest tier among its classes. A note with no class is `task` when it belongs to a project and `open` when its scope is `everywhere`.

| Tier | Meaning | Default read | Default write |
| --- | --- | --- | --- |
| `never` | never leaves or enters the memory | `withhold` | `refuse` |
| `ask` | a person would want to be asked | `summary` | `store` |
| `task` | work notes of one project | `share` | `store` |
| `open` | may go anywhere | `share` | `store` |

## Actions

| Action | Kind | The caller gets |
| --- | --- | --- |
| `share` | read | text, kind, topics, source, project, date, writer, and `speaker: other` for a note with speaker `other` |
| `summary` | read | a held note with kind, classes, project name when present, date, writer, and `speaker: other` for a note with speaker `other`. Text, topics and source stay private. |
| `ask` | read | In 0.1, the same as `summary`. Counted as an ask fallback, not as an interruption. |
| `withhold` | read | Nothing. A withheld note looks like no match and is not counted. |
| `store` | write | the id of the stored note. An agent's note whose text equals a live note the same agent wrote in the same project, scope and speaker is not stored again, whatever that note's read action; the existing id comes back with `"existing": true`. |
| `refuse` | write | `{index, field, code, rule}` only. The refused text is never echoed. `field` is the field that holds the class or the repeat of a forgotten note that decided the refusal, or `note` when the deciding rule is about something else, such as the agent. `code` is `secret`, `never`, `forgotten`, `policy`, or `invalid` (a field over a limit or of the wrong type, rule `kite.write.invalid`). |

Search, ranking, limits and counts use only visible fields. The text of a held note cannot affect which notes come back or their order. `overview` counts held notes by class and excludes withheld notes.

## Classes

| Class | Tier | `alert` | Console emphasis | Found by |
| --- | --- | --- | --- | --- |
| `secret` | `never` | true | High | key formats and assigned values ([Secret detection](#secret-detection)) |
| `identity` | `ask` | true | High | words |
| `health` | `ask` | true | High | words, plus a built-in title pattern |
| `salary` | `ask` | true | High | words |
| `money` | `ask` | false | Private | words |
| `legal` | `ask` | false | Private | words |
| `family` | `ask` | false | Private | words |
| `personal` | `ask` | false | in talk only | words, counted only in talk (`talkOnly`) |

| Field | Meaning |
| --- | --- |
| `tier` | the class's tier |
| `alert` | the Console shows the class as High and raises an alert when such an item is read into the model |
| `talkOnly` | the class counts only in talk: the lines of a 1:1 or a direct message. Notes in the shared memory are not talk. |
| `words` | words and phrases, English and Chinese in the default profile |
| `except` | phrases that hold a word of the class but are not it (`bank holiday`, `passport.js`), blanked out before matching |

Console emphasis: High when `alert` is true, else Private when the tier is `never` or `ask`, else Ordinary. A key the Console finds takes the emphasis of `secret`: High by default, Private with `"secret": {"alert": false}`. In talk, words of `personal`, `family` or `health` in the other person's own lines mark the item High as a colleague's private words.

### Why some everyday words are missing

The Console reads work all day: titles, transcripts, files and notes about code. A bare word that work says too would mark ordinary work, so the default lists leave it out or list it only in a qualified form:

| Left out | Listed instead |
| --- | --- |
| `checkup` | `annual checkup`, `medical checkup`, `health checkup`, `dental checkup` |
| `performance review` | `my performance review`, `your performance review`, `annual performance review` |
| `contract` | `contracts`, `employment contract`, `signed contract`, `rental contract`, `contract draft` |
| `family` | `my family`, `our family`, `family dinner`, `family trip` and other family occasions |
| 复查, 检查报告 | 复诊, 体检, 化验 |
| 绩效 | 绩效面谈, 绩效评级, 绩效奖金, 绩效结果, 我的绩效 |

A few listed words are taken back out where work uses them, through `except`: `bank holiday`, `memory bank`, `read receipt`, `passport.js`, `smart contracts`, `token vesting`, 孩子王.

## Rules

A rule has an `id`, optional `if` conditions and a `then` action. All conditions must hold. A list matches any of its values. Omitting `if` matches every note. For use in receipts, ids start with a letter or digit and contain up to 64 letters, digits, dots, underscores and hyphens.

### Evaluation order

The first matching rule decides and supplies the rule id. Invariants run first, then your rules in file order, then the remaining profile rules.

| Stage | Rule id | Condition | Action |
| --- | --- | --- | --- |
| Invariant | `kite.write.secret` | tier `never` | `refuse` |
| Invariant | `kite.write.forgotten` | forgotten and origin `agent` | `refuse` |
| Invariant | `kite.read.never` | tier `never` | `withhold` |
| Profile | `kite.write.default` | always | `store` |
| Profile | `kite.read.sensitive` | tier `ask` | `summary` |
| Profile | `kite.read.others-words` | speaker `other` | `summary` |
| Profile | `kite.read.default` | always | `share` |

### Request scope

The server binds one project at launch. By default, recall searches that project and `everywhere` notes. Set `all_projects` only when the person asks for something from another project. This sets the policy condition and receipt field `crossing` to true. The same read rules apply to all projects. A shared project note includes its project name, and a held note still omits its text. Without a bound project, only `everywhere` notes are in reach. `forget` and `replaces` reach only the bound project and `everywhere` notes.

### Conditions

| Condition | Values | Read | Write | Holds when |
| --- | --- | --- | --- | --- |
| `tier` | `never` `ask` `task` `open` | yes | yes | the note's tier is one of them |
| `class` | class names | yes | yes | the note has one of the classes |
| `place` | `same-project` `other-project` `everywhere` | yes | yes | the note belongs to the bound project, to another project, or to every project |
| `crossing` | true, false | yes | no | the request asked for all projects |
| `speaker` | `user` `agent` `other` | yes | yes | whose words the note records: the person (the `kite` command), an agent (the memory server), or someone else (a note written with `speaker: other`, or one with no recorded speaker) |
| `origin` | `user` `agent` | yes | yes | who asked for the write: the person (the `kite` command) or an agent (the memory server) |
| `trust` | `user` `external` | yes | yes | `user` when the person wrote the note, `external` when an agent or a tool supplied it |
| `agent` | agent names | yes | yes | the agent the memory server was started for (`kite mcp --agent`): the writer on a write, the reader on a read |
| `forgotten` | true, false | no | yes | the text matches a forgotten note ([Forget](#forget)) |

## Your changes

Put them in `$KITE_HOME/policy.json`. Every field is optional.

```json
{
  "extends": "kite-default@0.1",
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
| `extends` | Must be `kite-default@0.1` or absent. |
| `classes.<name>.tier` | Replaces. `secret` stays `never`. |
| `classes.<name>.alert`, `.talkOnly` | Replace. |
| `classes.<name>.words`, `.except` | Edit the list in order. An entry `"!x"` removes every entry exactly equal to `x`; any other entry is appended unless already present. A word cannot start with `!`. |
| `classes.<new name>` | Adds a class. Needs `tier` and at least one word. `alert` and `talkOnly` default to false. A name starts with a lowercase letter and holds lowercase letters, digits, `_` and `-`, at most 32 in all. |
| `classes.secret` | Only `alert` changes. Words and formats cannot be added in 0.1. |
| `rules.read`, `rules.write` | Your rules run before the profile's rules, after the invariants. Ids starting with `kite.` are reserved. |
| `places.trusted` | Appended. An exact host, or `*.` and a domain of two labels or more. No scheme, port or path. |
| `alerts.send` | Replaces. |

The Console merges in this order: the default profile, then the `itemLexicons` and `itemLexiconExceptions` lists of its older `console/rules.json` (with the same append and `!` removal), then `policy.json`.

### Errors

A file is valid when it passes `policy.schema.json` and these checks:

| Check | Example of an error |
| --- | --- |
| A rule that names tier `never` or class `secret` must `withhold` (read) or `refuse` (write) | `{"if": {"tier": "never"}, "then": "summary"}` |
| Rule ids are unique | two rules with id `codex-no-health` |
| Every class a rule names exists after the merge | `{"if": {"class": "helth"}}` |

Every error carries a JSON path. A file is applied whole or not at all.

| Reader | When `policy.json` has errors |
| --- | --- |
| Memory server | Fails closed: every recall and remember is refused with `policy file has errors; run kite policy check`. `overview` still answers and reports the number of errors with that notice; `kite policy check` lists them. `forget` still works, because removing a note neither discloses nor stores anything. |
| Console | Ignores the file and shows the current error count in `/kite status` (Claude Code) or the pane (Codex). It only observes, so the defaults are safe there. |

Only a path with nothing at all there, not even a link, means the default profile. A file that is there but cannot be opened or read (a link whose target is gone included), is not a regular file, is not UTF-8, or is not JSON (a leading byte order mark counts as not JSON) is one error at `$`. The memory server opens the file on every operation and reuses its earlier reading only when the file it opened has the same device, inode, size, modification time and change time, so a file that became unreadable is an error at once; it never keeps a failed read. The Claude Console reads the file on each check and reuses the parsed policy when the bytes match. The Codex Console checks file metadata for changes. `kite policy show` prints the merged policy, `kite policy check` lists the errors, and `kite policy explain` shows how a text is recognized and decided.

A relative `KITE_HOME` is refused: the `kite` command, `kite setup` and the memory server stop with a message, and the Console reads no `policy.json` and counts one error, so the two never follow different files.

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
| Needed to mark a class | one hit | one hit if the part read is 600 units or shorter, else two distinct strings or three hits | one hit |
| `secret` | the Console predicate | the Console predicate | the note predicate |

All lengths count UTF-16 code units, so a character outside the Basic Multilingual Plane counts as two. White space is the JavaScript `\s` set: tab, line feed, vertical tab, form feed, carriage return, space, U+00A0, U+1680, U+2000 to U+200A, U+2028, U+2029, U+202F, U+205F, U+3000 and U+FEFF. `secret` is looked for in the whole text in every mode, not only in the length read for words. The two `secret` predicates are described under [Secret detection](#secret-detection).

### Note fields

The memory server reads every string a caller sends with a note, the same way when the note is written and each time it is read:

| Field | Read |
| --- | --- |
| `text` | in note mode |
| `source` | in note mode |
| each topic | in label mode and in note mode; the topic keeps the classes of both readings (`tax_return` is `money` as a label, where `_` ends a word). Its `secret` comes from the note mode reading. |

One hit in any field marks the class, and the note's classes are the union of its fields' classes. Notes are never talk, so a `talkOnly` class never counts in a note.

### Terms

Each entry of `words` and `except` is trimmed of white space, lowercased (Unicode default case conversion), and its curly apostrophes become `'`. Empty entries are skipped.

| Term | Matched as |
| --- | --- |
| ASCII (every unit in U+0020 to U+007E) | A regular expression. A space matches as the input table says; letters compare case-insensitively within ASCII only; every other character matches itself. A term that starts with a letter or digit must not be preceded by a word-edge character, and one that ends with a letter or digit must not be followed by one. A side that is a mark (`dr.`, `legal@`) has no such check. |
| Other | A plain substring: the lowercased term, found in the text as written, case-sensitively. |

The ASCII terms of one list form one alternation in list order. The text is scanned left to right; at each position the earliest term in the list that matches wins, and the next search starts where that match ended.

### One class, step by step

1. Blank out the class's `except` terms, read as above in the same mode: each match of their ASCII alternation, then every occurrence of each non-ASCII term in list order, is replaced by the same number of spaces.
2. Count hits in the blanked text. Every hit adds one; its distinct key is the matched string lowercased, with each run of white space made one space. A non-ASCII term's key is the term.
   1. Built-in pattern hits (only `health` has one), in text order.
   2. ASCII term hits, in text order.
   3. Non-ASCII terms, in list order, each counted at every non-overlapping occurrence.
3. Apply the threshold from the input table. A `talkOnly` class counts only when `talk` is true.

`matched` holds each found class's distinct keys. Their order is not part of the policy: the conformance cases compare every list sorted by code point. The two regex scans share a hit count and stop early once the count exceeds 50. Matching non-ASCII terms still contribute their distinct keys.

### The health title pattern

Built in, not configurable in 0.1: `Dr` not preceded by an ASCII letter or digit, then one or more spaces or tabs, then an uppercase ASCII letter and one or more lowercase ASCII letters, case-sensitive. `Dr Chen` and `notes_Dr Chen` match; `XDr Chen` and `DR plan` do not; `Dr. Chen` is matched by the word `dr.`. As a regular expression, with a lookbehind for the first condition: `(?<![A-Za-z0-9])Dr[ \t]+[A-Z][a-z]+`.

## Secret detection

`secret` comes from formats, not words. Three kinds of finding count:

| Found | Examples of the shape |
| --- | --- |
| A key by its format | Anthropic, OpenAI and OpenRouter keys; GitHub tokens (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`); AWS access key ids; Slack tokens and webhook URLs; Google API keys; Stripe live keys; GitLab and npm tokens; private key blocks |
| A value in an authorization header or a URL | `Authorization: Bearer ...`, `Basic ...`, `Authorization: token ...`, `scheme://user:password@host` |
| A value assigned to a secret-like name | `API_KEY=...`, `password: '...'`, `"clientSecret": "..."`, a quoted `x-api-key: ...` header |

A key's random part must look random: at least 12 characters, no placeholder words (`example`, `your_`, `xxxx`, `changeme` and the like), no run of five equal or consecutive characters, enough distinct characters and enough entropy. A secret-like name is one that, in snake case, matches `secretNamePattern` in [`rules.ts`](../plugins/kite/hooks/rules.ts): `api_key`, `token`, `password`, `credentials`, `private_key`, `dsn` and their variants. Values that are types, booleans, variables or masks (`string`, `null`, `${VAR}`, `<value>`, `****`) do not count, and a plain word such as `password` never matches on its own. The format list is fixed in 0.1.

Two predicates read these findings:

| Predicate | Used for | A secret is |
| --- | --- | --- |
| Console | label and content mode | any of the three findings; a short value counts (`DB_PASSWORD=hunter2`) |
| Note | note mode: every field of a shared memory note | a key by its format; a value in an authorization header or a URL; a value assigned to a secret-like name, as below; a password said in prose, as below |

A note is prose an agent wrote, and some secret-like parts of a name also name ordinary things there: a primary or sort key, a DSN field, a test pass. The parts of a name are the matches of `secretNamePattern`, looked for wherever one can start. A part is weak when it is `key` or `dsn`, or when it is `pass` and the whole name is `pass`; every other part is strong (`api_key`, `private_key`, `password`, `token`, `secret`, `database_url`, and `pass` inside a longer name such as `DB_PASS` or `SMTP_PASS`). In a note, a value assigned to a secret-like name counts when:

- the name holds a strong part, whatever the value's length or shape; or
- its only parts are weak, the value looks random, by the same test as a key's random part above, and it holds at least two of uppercase letters, lowercase letters and digits.

Either way, three kinds of value never count:

- a template value: one that holds `example`, `sample`, `dummy`, `placeholder`, `your`, `xxxx`, `redacted`, `changeme`, `change_me`, `fake`, `insert`, `replaceme`, `replace_me`, `...`, `<`, `>` or `{{`, in any case, with `-` allowed for `_` (the `PLACEHOLDER` test in `secrets.ts`);
- a type, boolean, variable or mask, as above;
- a reference to an environment variable: `process.env.X`, `os.environ[...]`, `env.X`, `${X}` or `$X`.

So `Primary key: user_id`, `sort_key: created_at`, `sort_key: orders-by-customer`, `cache_key=user:42` and `OPENAI_API_KEY=your-api-key` are secrets to the Console and not in a note; `password: hunter2` and `DB_PASS=hunter2` are secrets to both, and so is `cache_key=` followed by a random-looking mix of letters and digits.

The reference is [`plugins/kite/hooks/secrets.ts`](../plugins/kite/hooks/secrets.ts): `findSecrets` and `hasAssignedValue` for the Console predicate, `holdsNoteSecret` for the note predicate. The Python implementation is a port of it (`holds_secret`, `holds_note_secret`). The Console also knows key files by path and commands that print keys; those are Console rules, not part of the policy.

### A password said in prose

A note also counts a password said in a sentence, such as `the wifi password is` followed by the value. Only the note predicate reads this shape; the Console predicate does not. The shape is:

1. A password word: `password`, `passcode` or `passphrase` in any case, or `PIN` in capitals. Lowercase `pin` is left out because notes about code use it for a version pin. No ASCII letter or digit may touch the word on either side, so a qualifier before it counts (`wifi password`, `admin passcode`, `db_password`, `root-password`) and `passwords` or `password_hash` does not.
2. Optionally, `for` and one to four words (`password for the staging box`). A word here is a run of characters other than white space, `:` and `=`.
3. A separator: `is`, `was`, `is:` or `was:` with spaces or tabs before and after it, or `:` or `=` with optional spaces or tabs around it. Matching is case-insensitive except for `PIN`.
4. The value, which counts when it is:
   - quoted in `"`, `'` or backticks and holds 4 to 400 characters after trimming white space, unless it is in backticks and is an environment variable's name: an uppercase ASCII letter followed only by uppercase letters, digits and `_` (`` `DB_PASSWORD` ``), which says where the password is kept rather than giving it; or
   - unquoted, ends its clause, and holds 4 to 400 characters with a digit, an ASCII punctuation mark other than `-` and `_`, or both uppercase and lowercase letters. An unquoted value runs to the next white space, quote, backtick, bracket, `;` or `,`, and a trailing `.`, `:`, `!` or `?` belongs to the sentence, not to the value.

An unquoted value ends its clause when what follows it is the end of the text or a line break, with nothing but spaces or tabs between, or one or more of `.`, `,`, `;`, `:`, `!`, `?`, `)`, `]` and closing quotes followed by the end of the text or white space, so a password inside quoted speech still counts. A value followed by more of the sentence (`SHA-256 hashed`, `Reset on Friday`, `self.pw2 in the fixture`) describes the password rather than giving it, and a value followed by `(`, `[` or `{` (`hashPassword(plain)`, `Annotated[str, ...]`) is code. Two unquoted values that end their clause are not values either:

- a member access with no digit, such as `config.password` in `password = config.password`, which is code;
- a hyphen compound whose last part, in any case, is `only`, `protected`, `compliant`, `managed`, `generated`, `encrypted`, `hashed`, `encoded`, `enabled`, `based`, `free`, `safe`, `length`, `digit`, `digits`, `char`, `chars`, `character`, `characters`, `bit`, `bits`, `byte` or `bytes` (`MFA-protected`, `HTTPS-only`, `4-digit`). These words say how a password is kept or how long it is, and a chosen password rarely ends in one, so the list stays short.

The three kinds of value listed above never count here either: a template value, a type, boolean, variable or mask, and a reference to an environment variable. Lengths count UTF-16 code units.

So `The admin password is stored in the team vault.`, `the password is auto-generated per user`, `The wifi password is <wifi-password>.`, `The password is SHA-256 hashed.`, `The password is MFA-protected.`, `password = hashPassword(plain)`, `` The password is `DB_PASSWORD` from the env file. `` and `The parser version pin is 2.31.0.` are stored, while the same password words followed by a quoted value, or by a value with a digit, a symbol or mixed case that ends its clause, are refused.

Known limits, on both sides. A password followed by more words, such as `the wifi password is` and the value and then `until Friday`, is not recognized, because only a value that ends its clause is read. A password that is one plain word, all lowercase or all uppercase (a dictionary word, say), is not recognized when it is written unquoted, because it cannot be told apart from the next word of an ordinary sentence; neither is an unquoted password that ends in one of the hyphen parts above, nor one in backticks that is written like an environment variable's name. In the other direction, a quoted value counts whatever it holds, so a quoted description such as `the password is "SHA-256 hashed"` is still refused. An unquoted value stops at white space, a quote, a backtick, a bracket, `;` or `,`, so a password that holds one of these is read only up to it and, with more text after, is not recognized. Only the value right after the separator is read, so a sentence such as `the password was reset to` followed by the value is not recognized, and neither are other phrasings or languages.

## Places and alerts

These fields only affect the Console. The memory server ignores them.

| Field | Values | Effect |
| --- | --- | --- |
| `places.trusted` | host names | A memory carried to one of these hosts, or to the model provider's own API host, still shows where it went but raises no send alert. `api.example.com` is an exact host, compared case-insensitively. `*.example.com` covers every host that ends in `.example.com`, not `example.com` itself. |
| `alerts.send` | `any`, `private`, `high` | The least emphasis a memory carried to another place needs to raise a send alert. `any` (the default) alerts on every carried memory. |

A High item read into the model raises a read alert; the class's `alert` decides which items are High. Two things from the shared memory stay quiet. A held note from `recall` or `overview` appears as an ordinary row tagged **Held**. Its kind and classes supply the title. Its text stays private, so the row raises no alert. A memory carried into the shared memory shows that place on the route map but raises no send alert, because it is a store on this machine that this policy governs.

## Receipts

Each completed tool call appends a single line to `<memory file>.kite/receipts.jsonl` under the writer lock and flushes it before returning. A failed receipt returns an error. If a mutation already committed, the error says so.

The line records time, agent, operation, project id, `crossing: true` for an all-projects read, disclosed ids with actions and rule ids, forgotten ids, and counts of withheld, refused and per-rule decisions. It omits note text, queries, sources, topics, names of projects, hosts and paths. `kite receipts` skips and reports an incomplete final line.

## Forget

Forget removes the selected notes, unused source lines and topic references, and empty sessions in one locked write. Each tombstone records the id, time, caller, reason and fingerprint version (`v="2"`). It retains separate salted HMAC-SHA256 digests and shingle prints for text and source. Prints cover successive triples of words or CJK characters. Source references are exempt if they contain no whitespace and are a `file:` reference, a URL with scheme, a path with a slash ending in a filename with an extension or in a trailing slash, or a 7 to 40 digit hex commit id.

An agent rewrite matches when either field matches either forgotten field by normalized digest, or at least three shared prints cover at least 80% of the smaller set. Paraphrases escape this check. Replaced notes leave no blocking prints. A person may store the words again. Writes fail closed on unknown fingerprint versions or a missing or mismatched salt for forgotten fingerprints.

## Conformance

| File | Pins | Run by |
| --- | --- | --- |
| [`cases/recognition.json`](cases/recognition.json) | a text, a mode (label, content or note) and talk: the classes and `matched` | both implementations (`kite policy test`, the Claude plugin's tests) |
| [`cases/decisions.json`](cases/decisions.json) | a note and a request: the action and the rule id | the Python implementation (`kite policy test`) |
| [`cases/policies.json`](cases/policies.json) | an override file: valid or not, and where its errors are | every implementation that reads `policy.json` (`kite policy test`, the Claude plugin's tests) |

Run `kite policy test` for the shipped profile, or supply case files with `--cases DIR`. Each decision case merges its own override. Use `kite policy check` to validate your installed policy. An empty or malformed case file fails before any case runs.

Passing requires exact agreement on recognition (including sorted `matched` strings), delivered actions and rule ids, and validity and error paths. Overreach, over-refusal and interruptions must be zero. An `ask` that returns a held note counts separately as an ask fallback. The [cases guide](cases/README.md) defines the formats, deterministic key placeholders and scoring.

## Versioning

The profile is named by `profile` and `version` (`kite-default`, `0.1`); an override names it with `"extends": "kite-default@0.1"`. The version covers the file shape, the meaning of every field, the tiers, actions and conditions, the profile's rule ids, and the recognition rules above. Changing any of them makes a new version, and an implementation refuses an `extends` it does not know. The default word lists are data of the profile: a KITE release can extend them within 0.1, and the conformance cases change with them.

Each implementation ships a copy of the profile. Edit only the files in this folder, then run:

```sh
node governance/sync.mjs          # write the copies
node governance/sync.mjs --check  # exit 1 and list the copies that drifted
```

| Copy | Used by |
| --- | --- |
| `src/memoket_kite/governance/data/` | the Python package: the profile, the schema and the cases, byte for byte |
| `plugins/kite/hooks/policy-data.ts` | the Console: `DEFAULT_POLICY` and its TypeScript types |
| `plugins/kite/hooks/fixtures/conformance.ts` | the Console's tests: every case file, under its base name |
