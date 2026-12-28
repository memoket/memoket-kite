<div align="center">

<a href="https://memoket.ai/"><img src="https://raw.githubusercontent.com/memoket/memoket-kite/main/assets/kite-banner-stack.png" width="100%" alt="KITE: The memory engine that governs itself"></a>

[日本語で試す（ターミナルで実行、API キー不要）](https://github.com/memoket/memoket-kite/blob/main/docs/quickstart-ja.md)

**Share project decisions across AI agents. Choose who can read sensitive notes.**

KITE turns conversations into **[interoperable context](https://interoperable-context.org/letter)** for agents on your machine. By default, an agent can read its own notes in the same project. Another agent sees a card for recognized health or salary details unless you approve access. For a merged note, KITE checks every contributor.

<img src="https://img.shields.io/github/stars/memoket/memoket-kite?style=for-the-badge&logo=github&logoColor=white&label=Star&labelColor=232B3A&color=620FF0" alt="Star KITE on GitHub">
<a href="https://memoket.ai/"><img src="https://raw.githubusercontent.com/memoket/memoket-kite/main/assets/memoket-website-badge-navy.svg" alt="Memoket website"></a>
<a href="https://discord.com/invite/tFh4nur4Vn"><img src="https://img.shields.io/badge/-Discord-232B3A?style=for-the-badge&logo=discord&logoColor=white" alt="Join Memoket on Discord"></a>
<a href="https://x.com/Memoket_AI"><img src="https://img.shields.io/badge/-X-232B3A?style=for-the-badge&logo=x&logoColor=white" alt="Follow Memoket on X"></a>
<a href="https://www.instagram.com/memoket_ai/"><img src="https://img.shields.io/badge/-Instagram-232B3A?style=for-the-badge&logo=instagram&logoColor=white" alt="Follow Memoket on Instagram"></a>
<a href="https://www.facebook.com/833979799808573/"><img src="https://img.shields.io/badge/-Facebook-232B3A?style=for-the-badge&logo=facebook&logoColor=white" alt="Follow Memoket on Facebook"></a>

</div>

<p align="center">
  <img src="https://raw.githubusercontent.com/memoket/memoket-kite/main/assets/kite-hero.png" width="100%" alt="KITE memory drawn as a round platform of note cards under a glass dome labelled Memory governance. AI agents sit around it: Claude, Codex, Muse, Grok and Antigravity, with one open slot for your own agent. Their reaches for ordinary notes pass through the glass. Their reaches for three private notes, your ID, your salary and your therapy, stop at the dome, and a dashed line shows the note each one was after.">
</p>

<a id="star"></a>

## ⭐ Stay up to date

Star KITE on GitHub to stay up to date.

<p align="center">
  <img src="https://raw.githubusercontent.com/memoket/memoket-kite/main/assets/kite-star.gif" width="100%" alt="Starring KITE: on the memoket/memoket-kite page, a click on Star turns the star yellow and the button reads Starred.">
</p>

<a id="memory-engine"></a>
<a id="symbolic"></a>

## 🧠 One memory for all your agents

You explain a decision to Claude Code. An hour later you open the same project in Codex
and find yourself explaining it again.

KITE turns your conversations into
**[interoperable context](https://interoperable-context.org/letter)** that connected
agents can share on your machine. When one agent saves a decision, another working in
the same project can look it up.

Sharing has a price. Somewhere in those conversations you also mentioned a salary, a
doctor's appointment, an API key. A memory that every agent can read would hand those to
every agent too.

KITE applies one set of rules to shared notes on your machine. It checks the content,
who is asking and the project they are working in, and keeps a receipt for completed
reads.

KITE can turn a transcript of a chat, meeting or call into facts grouped by session. A
fact can name its topics, who it concerns and the Lines behind it. Agents can also save
a note directly, with optional topics and a source.

<a id="how-it-works"></a>

## 🔍 An engine that shows its work

How did an answer get there? KITE can turn a question into a plan you can inspect. The
plan searches labelled facts and Lines. With `answer_with_evidence` you can see the
facts the model was given and the IDs it cited.

On a call, the landlord says "You can move in on October 1, 2026." Here is how that fact
and its source Line could look inside a session.

```xml
<fact id="call12F1" t="2026-10-01" kind="plan" who="user"
      topics="home" event="move_in" src="call12L7">
  The user can move into the new apartment on 1 October 2026.
</fact>
<line id="call12L7" who="landlord">You can move in on October 1, 2026.</line>
```

Here is one plan KITE can run for ‘When can we move in?’

```json
{
  "queries": [{
    "select": "facts",
    "where": {"event": ["move_in"]},
    "pipe": [
      {"op": "sort", "key": "t", "desc": true},
      {"op": "head", "n": 1}
    ]
  }]
}
```

The plan describes what to look for. KITE can relax filters as it searches. Here is one
possible answer with its source Line.

```text
Answer: October 1
Source: call12L7, "You can move in on October 1, 2026."
```

With the same memory and settings, a fixed plan follows the same retrieval rules. Our
paper calls this [retrieval as a decision procedure](https://arxiv.org/abs/2610.41521).
In [shared agent memory](#memory-governance), KITE applies the read rules before it
ranks or counts matches.

<a id="video"></a>

Watch the KITE walkthrough.

https://github.com/user-attachments/assets/a5c053fb-36de-4eeb-8d2d-d652792314f4

<a id="python"></a>

<details>
<summary><b>Use the engine from Python</b></summary>
<br>

```bash
python -m pip install memoket-kite
export OPENAI_API_KEY="sk-..."
mkdir -p artifacts
curl -fsSL \
  https://raw.githubusercontent.com/memoket/memoket-kite/main/examples/data/demo_codebook.xml \
  -o artifacts/quickstart.xml
```

```python
from memoket_kite import Memory

memory = Memory.load("artifacts/quickstart.xml")
memory.remember(
    [{"role": "user", "content": "I moved to Tokyo."}],
    session_id="session_1",
)

result = memory.answer_with_evidence("Where did the user move?")
print(result.text)  # Example answer: The user moved to Tokyo.
for fact in result.evidence:
    print(fact.content, fact.sources)
```

The Python `Memory.remember` example sends the conversation to your configured model
provider without this screening.

Using another OpenAI-compatible provider? Set `OPENAI_BASE_URL` as well. Full reference
in [docs/api.md](https://github.com/memoket/memoket-kite/blob/main/docs/api.md); more
runnable examples in [`examples/`](https://github.com/memoket/memoket-kite/tree/main/examples).

</details>

<a id="benchmarks"></a>

### Benchmarks

<div align="center">

| Benchmark | Overall accuracy |
|---|---:|
| **LoCoMo** | **93.51%** |
| **LongMemEval-S** | **85.60%** |

</div>

Both runs use `gpt-4.1-mini` in every stage, from building the memory to judging the
answer, under the [LoCoMo protocol](https://github.com/memoket/memoket-kite/blob/main/benchmarks/locomo/protocol.py)
and the [LongMemEval protocol](https://github.com/memoket/memoket-kite/blob/main/benchmarks/longmemeval/protocol.py).
The [benchmark guide](https://github.com/memoket/memoket-kite/blob/main/benchmarks/README.md)
and [reproducibility notes](https://github.com/memoket/memoket-kite/blob/main/docs/reproducibility.md)
explain how to rebuild a run locally; the corpora keep their own licences, listed in
[`LICENSE-DATA.md`](https://github.com/memoket/memoket-kite/blob/main/LICENSE-DATA.md).

<a id="why"></a>
<a id="our-view"></a>

## 🧭 How we think about Memory governance

Think of choosing which apps can see your photos. An agent may pass what it reads from
memory to its AI provider.

One shared memory makes this matter more: the more agents you hand the same memory to,
the more it matters who took what.

By Memory governance we mean three things, and only these:

1. what may go into memory,
2. what each agent may take out of it,
3. a record of both, so you can check the decisions and change a rule.

It is not AI safety, and it is not a pop-up on every read. Three choices shape how KITE
does it.

**One policy for connected agents.** A new agent meets the same policy as one you have
used for a year.

**Content matters.** The rules check what a note holds. They can also take account of
the agent, the writer, the project and access you have allowed.

**It happens on your machine.** KITE stores, searches and checks shared agent notes
locally, without a model call or a network connection. It decides what to return before
the agent receives the result.

<a id="memory-governance"></a>

## 📜 How KITE governs itself

By default, a note ends up one of four ways. Which one depends on what the note holds,
who wrote it, where it belongs and what access you allow.

| Outcome | For example | What an agent gets |
|---|---|---|
| Kept out | a recognized API key | nothing, or a named placeholder if KITE offers to keep the value in your system keychain and you agree |
| Held | "Salary review moved to Friday" | a card without the text. By default the writer can read its own unmerged note in that project. |
| This project | "Use pnpm in this repo" | the note in this project, or in an allowed search across projects marked on the receipt |
| Anywhere | "Prefers short replies" | the note across projects when saved as a preference with `scope: everywhere` |

The rules follow a note through its life: when it is written, while it is stored, and
each time it is read.

<a id="write"></a>

### Write: what goes in

`kite mcp` is the supported integration for agents. Host permissions and
sandbox settings control access outside KITE. Agents use `remember` for notes and
`remember_conversation` for chats and transcripts. KITE checks a note's text,
topics and source locally without a model. It considers who is writing, the
current policy and what you have forgotten.

- **KITE refuses secrets it recognizes.** These include API keys, private keys, seed
  phrases, labelled passwords and payment card numbers. If KITE offers to keep a value
  in your
  [system keychain](https://github.com/memoket/memoket-kite/blob/main/docs/agent-memory.md#keep-a-secret-in-the-system-keychain)
  and you agree, the note carries a named placeholder.
- **Writers can mark what a note implies.** Use `sensitive: ["health"]` or
  `kite remember --sensitive health` for ‘Move the demo, Dan’s scan is that
  morning’. By default other agents then see a card without the text.
- **Words, values and context all count.** KITE distinguishes a personal
  salary review from work on a salary bands page. It checks a card number's
  issuer and check digit. It treats `pin: 4831`
  as a secret and lets ‘Pin the numpy version’ through. It recognizes
  ‘Priya out for surgery until the deploy freeze ends’ as health and leaves
  ‘Priya is refactoring the medical records importer’ unmarked.
- **[`remember_conversation`](https://github.com/memoket/memoket-kite/blob/main/docs/mcp.md#privacy-before-extraction)
  screens conversations before extraction.** KITE masks recognized values, removes
  refused content and replaces held sentences with `[held]`. The marker gives no
  class name. KITE sends the screened dialogue and vocabulary to your configured
  model provider. It checks the extracted facts before appending them to the
  project's attached memory. It drops `never` facts and checks
  each reader's access to `ask` facts.

Screening can miss sensitive text. Only conversation writes need a provider key.
The Python `Memory` library is for developers writing their own code. Agents connect
through `kite setup` and `kite mcp`. Calling `Memory.remember` directly sends the
conversation to the provider without this screening.

<a id="storage"></a>

### Storage: what is kept

A local SQLite database holds your notes, their history, your grants and the names
of your secrets. Keep its companion folder with it for the salt, receipts and snapshots.

- **Conversations.** The attached XML codebook holds the screened conversation
  and accepted facts. `screened.private_sentences` counts private entries, including
  held dialogue and retained metadata such as titles and speaker names. KITE masks
  recognized values in `<file>.kite/private.sqlite3`. At an interactive terminal,
  use `kite memory private PATH` to list entries and `kite forget --private PATH SESSION_ID`
  to erase them for a session. The screened XML stays in place. For receipts and
  fingerprints, KITE uses `--memory FILE`, then `KITE_MEMORY`, then the registered
  attachment's database, then the default. After detaching, pass `--memory FILE`
  to both commands for a custom database.
- **History.** When a decision changes, link the new note to the old one with
  `supersedes`. Current searches then use the newer note.
  [`kite history ID`](https://github.com/memoket/memoket-kite/blob/main/docs/agent-memory.md#change-a-decision)
  shows the revisions the current rules allow you to read.
- **Expiry.** Give a note an end date. After that date, current searches count visible
  expired notes and leave them out of the results. You can still find them in history.
- **Merging.** When the words, speaker and scope match a current note in the same
  project and access allows it, KITE can keep one note with both sources. Changing a
  number, name, date or negation can keep two notes separate. A hold on any source still
  applies.
- **Forgetting.** Once `kite forget ID` finishes erasing a note, its text is gone from
  the database, the write log and KITE's own recovery copies. Use
  `kite forget ID --chain` to include its revision history. Your exports and agent
  transcripts can still contain the text. Salted fingerprints block agent retries of the
  same text and catch some close rewrites. KITE keeps the fingerprints for close matches
  for at least 365 days.
  [How KITE keeps fingerprints](https://github.com/memoket/memoket-kite/blob/main/docs/agent-memory.md#prune-fingerprints)
- **Snapshots and repair.** KITE checks each write before it commits and keeps up to
  three snapshots. `kite memory check` reports damage. `kite memory repair` can restore
  the newest good snapshot. Use `kite memory export PATH` and `kite memory import PATH`
  to move notes, history, receipts and any policy file in a private archive. Grants, the
  secret name index, keychain entries and private entries stay local.
- **Windows.** The same memory runs natively on Windows, macOS and Linux. On Windows the
  files are limited to your account and secrets go to Credential Manager.

These rules cover KITE's shared memory tools. Your system's file permissions and the
agent's sandbox determine what else the agent can open.

<a id="read"></a>

### Read: what comes out

KITE applies the current rules to notes and attached facts before searching their
visible fields. By default, an agent can read its own unmerged notes in the same
project. For a merged note, every source counts. Agent reads and grants never
return private conversation entries.

- **Cards.** A held card shows details such as the kind, class, date and writer without
  the text. The agent can ask for notes marked `requestable` in this project. In Claude
  Code, shared memory calls that return notes show them below the tool row. Ordinary
  reads use a dim line. On desktop, a held note shows a mask and its class. Hover to see
  the writer when available. The terminal uses one line. With its hook trusted, Codex can
  show up to three shared titles and counts of held notes by class for eligible
  local memory calls.
- **Asking for access.** On a client that supports questions, KITE can ask once for the
  eligible notes in a request. Expired and superseded notes are ineligible.
  A class request on a writable server normally offers
  three choices. When Claude Code can identify the question, it can show the agent's
  reason, the requested classes and previously disclosed writers above the prompt. Check
  the question itself for the access you are granting.
  - **Allow for this session** gives read-only access in this project to the approved
    classes or specific notes until disconnect. KITE saves a receipt but no lasting
    grant.
  - **Allow for six months** saves a grant when the request supports one.
  - **Don't allow** stops repeat prompts for overlapping requests until this memory
    server exits.
- **Grants.** A
  [grant](https://github.com/memoket/memoket-kite/blob/main/docs/agent-memory.md#grant-access-to-sensitive-notes)
  covers one agent and the approved classes in one project for 182 days. It can also let
  that agent change or forget another writer's held note when the other rules allow it.
  You can grant access in the question or at an interactive terminal with a command like
  `kite grants add --agent codex --class health`. Run `kite grants` to list grants and
  `kite grants revoke ID` to withdraw one.
- **Receipts.** A completed shared memory call leaves a [receipt](#receipts) naming the
  agent and the operation, without the note text. For notes returned or saved you can
  see the ID and the rule. Counts and lists of values leave rule totals without note
  IDs.
- **Plan queries.** An agent can write its own plan, a filter with a sort, a count or a
  list, and the `query` tool runs it on your computer without a model or an API key. The
  plan runs over what the policy lets that agent read. A held note matches only on what
  its card shows, so a guess at held text gets the same answer as a wrong guess.
- **Time limits.** A local read has a 10-second deadline by default. When KITE detects a
  timeout, it reports an error, returns no partial results and leaves a stopped receipt.
- **Your own memory.** Run `kite recall QUERY` in an interactive terminal to see
  matching held notes in full. Piping the input or redirecting the output keeps the text
  held.

<a id="receipts"></a>

<details>
<summary><b>See the receipts</b></summary>
<br>

A search normally covers the current project and preferences that apply everywhere. A
search across projects is marked on its receipt, as in the last row.

```text
$ kite receipts --last 3
TIME                  AGENT        CALL                   PROJECT       RESULT
2026-12-05T08:12:03Z  codex        recall                 a1b2c3d4e5f6  1 shared, 1 withheld
2026-12-05T08:14:40Z  cursor       remember               a1b2c3d4e5f6  1 stored, 1 already stored, 1 refused
2026-12-05T08:15:02Z  claude-code  recall (all projects)  a1b2c3d4e5f6  2 shared, 1 held
```

Here, `held` means the agent got a card and `withheld` means it got no row for that
note. `kite receipts --json` includes IDs and rules for returned cards, shared notes and
stored notes. Withheld and refused notes appear as counts. Rule totals cover the
decisions KITE made.

</details>

<a id="existing-memory"></a>

### Memory you already have

In an interactive terminal in your project, run
[`kite memory attach PATH`](https://github.com/memoket/memoket-kite/blob/main/docs/agent-memory.md#attach-existing-memory)
to preview an existing KITE codebook. KITE counts shared, held and withheld notes
before grants and lists grants that could release held notes. Confirm at the prompt
to let project agents search facts and append conversations through `kite mcp`.
If you attach several codebooks, the agent chooses one by name from `overview`.

Facts appear as read-only notes under the same rules, approvals and receipts.
Agents cannot edit or forget those facts through KITE. The source Lines stay
out of search results.

### The rules are data

**KITE Memory Policy 0.2** puts the read and write rules in a JSON profile. You can
change the profile and try a note's text against it before an agent asks. The full
specification is in
[governance/README.md](https://github.com/memoket/memoket-kite/blob/main/governance/README.md).

<details>
<summary><b>The four tiers and your own policy file</b></summary>
<br>

The profile sorts what it recognizes into four tiers. Your rules can restrict
access for an agent even when it wrote the note. The `never` tier takes priority.

| Tier | Meaning | Default read | Default write |
|---|---|---|---|
| `never` | blocks reads and new writes without erasing stored notes | `withhold` | `refuse` |
| `ask` | sensitive text | a card unless the same-project writer rule, a session approval or a grant covers the note and all its sources | `store` |
| `task` | work notes of one project | `share` | `store` |
| `open` | may go anywhere | `share` | `store` |

Put your changes in `$KITE_HOME/policy.json`. The default path is
`~/.local/share/kite/policy.json`.

```json
{
  "extends": "kite-default@0.2",
  "classes": { "codename": { "tier": "never", "words": ["bluebird"] } },
  "rules": {
    "read": [
      { "id": "codex-no-health", "if": { "agent": "codex", "class": "health" }, "then": "withhold" }
    ]
  }
}
```

KITE refuses new notes containing "bluebird" and withholds matching stored notes.
Codex sees no health notes in results or match counts. Attachment status still
reports the raw count, including withheld notes.

Try a note of up to 2,000 UTF-16 code units. `kite policy explain` simulates the
decision without grants.

```text
$ echo "Salary review moved to Friday" | kite policy explain -
classes: salary (salary) [personal event]
tier: ask
written by an agent: store (kite.write.default)
written by you: store (kite.write.default)
Simulating 'agent' without grants.
read own note in this project: share (kite.read.own)
read another agent's note in this project: summary (kite.read.sensitive)
read own note from another project: summary (kite.read.sensitive)
read another agent's note from another project: summary (kite.read.sensitive)
```

An invalid policy stops recall, query, history, access requests and both write
tools (`remember` and `remember_conversation`). Overview reports the error.
You can still forget reachable notes. Claude Code shows shared notes and held
cards. The Codex notice gives held counts by class without identifying held notes.

</details>

<a id="where-it-runs"></a>

## 🔗 Where it runs today

<a id="shared-memory"></a>

### Shared memory for your agents

`kite setup` looks for 14 supported agents and tries to connect the ones it finds. They
are Claude Code, Codex, Cursor, GitHub Copilot, OpenCode, Gemini CLI, Antigravity, Zed,
Kiro, Amp, Goose, Devin Desktop, Cline and Claude Desktop. KITE stores and searches
their shared notes locally. Another agent that can launch a local MCP server over stdio
can use `kite mcp --agent NAME`.

KITE uses MCP for the shared memory tools and an Agent Skill to explain when to use
them. It applies the [rules above](#memory-governance) and keeps a [receipt](#receipts)
for completed memory calls. Follow [one write and one read](https://github.com/memoket/memoket-kite/blob/main/docs/architecture.md)
through the service. The standalone XML server `kite-mcp` is for engine evaluation.

The [Claude Code plugin](https://github.com/memoket/memoket-kite/tree/main/plugins/kite#masking-tool-output)
masks recognized secrets in tool output before the model reads it. Masking is on
by default. Codex cannot mask tool output.

<a id="switch-agents"></a>

<details>
<summary><b>Switch between Claude Code and Codex</b></summary>
<br>

Type `/kite codex` in Claude Code to import the original conversation into Codex,
including any key values. Check the transcript before you switch. Before sending to
Codex, KITE waits for recent KITE reads as part of a 20-second snapshot check. Each
CLI process has 120 seconds. In either direction, an incomplete check stops the
handoff. If KITE flags items, it lists up to five and asks you to choose **Continue**
or **Cancel**. A topic mention alone does not trigger a question. If the thread
does not open, follow the command shown in Claude Code.

Use `/kite continue THREAD` to bring a copy back to Claude Code with recognized keys
masked and tool output left out. Earlier turns may be omitted. KITE tries to save a
receipt with counts and no conversation text. Claude Code tells you if the import
succeeded but the receipt could not be saved.

</details>

<a id="whats-inside"></a>

## 🧩 What's inside

| Part | What it is | Where |
|---|---|---|
| Memory engine | facts grouped by session, with optional source Lines and plans to search them | [`src/memoket_kite`](https://github.com/memoket/memoket-kite/tree/main/src/memoket_kite) |
| Memory Policy 0.2 | the rules as data, with a schema and conformance cases | [`governance/`](https://github.com/memoket/memoket-kite/tree/main/governance) |
| Shared memory | `kite mcp`, a local MCP memory server for 14 agents, and the `kite-memory` Agent Skill | [docs/agent-memory.md](https://github.com/memoket/memoket-kite/blob/main/docs/agent-memory.md) |
| Cards and notices | Claude Code cards for returned notes and Codex notices for local memory calls | [`plugins/kite`](https://github.com/memoket/memoket-kite/tree/main/plugins/kite), [`plugins/kite-codex`](https://github.com/memoket/memoket-kite/tree/main/plugins/kite-codex) |
| Switch agents | carry a conversation from Claude Code to Codex and back | [docs/handoff.md](https://github.com/memoket/memoket-kite/blob/main/docs/handoff.md) |
| Benchmarks | LoCoMo and LongMemEval runners and protocols | [`benchmarks/`](https://github.com/memoket/memoket-kite/tree/main/benchmarks) |

<a id="install"></a>
<a id="quick-start"></a>

## 🚀 Install

You need Python 3.10 or later, on macOS, Linux or Windows. The cards need Claude Code
2.1.331 or later, and the notices in Codex need Node.js 20 or later.

```bash
python -m pip install "memoket-kite[mcp]"
kite setup
```

`kite setup` looks for supported agents and sets up shared memory and the `kite-memory`
skill where it can. For Claude Code and Codex, setup tries to install `kite@memoket` if
it is missing. An installed plugin stays as it is, even if disabled. Running setup again
can refresh KITE's skill and the saved path to the `kite` command.

When it finishes:

1. Restart the agents it connected.
2. In Codex, review and trust KITE's hook in the hook settings. Review it again after
   plugin updates. Workspaces that allow only managed hooks cannot run these notices.
3. Ask one agent to save a decision, then open the same project in another and ask it to
   recall that decision. `kite receipts` shows the latest 20 receipts by default,
   without note text.

Using the engine from Python instead? See [Use the engine from Python](#python).

<details>
<summary><b>Choose agents, or install by hand</b></summary>
<br>

Connect only some agents by naming them:

```bash
kite setup cursor zed
```

The names are `claude`, `codex`, `cursor`, `copilot`, `opencode`, `gemini`,
`antigravity`, `zed`, `kiro`, `amp`, `goose`, `devin`, `cline` and `claude-desktop`.
They are also the values of `kite mcp --agent`, except Claude Code, which is
`claude-code`.

`kite setup --print` shows the steps for the agents it finds. Name agents to see just
their steps, as in `kite setup cursor zed --print`. See the
[Quick start](https://github.com/memoket/memoket-kite/blob/main/docs/agent-memory.md#quick-start)
for manual setup. KITE reports conflicting server entries and edited skills. The server
is called `kite_memory` in most agents and `kite-memory` in Gemini CLI. Use `--force`
only if you want to replace both a conflicting entry and an edited skill.

Depending on the agents you choose, setup puts `kite-memory` in
`~/.agents/skills/kite-memory`, an agent's own skills folder or both. For Claude
Desktop, upload `kite-memory.zip` under Customize > Skills. Setup prints the path under
`KITE_HOME`, which defaults to `~/.local/share/kite`. KITE normally uses the repository
root or, outside a repository, the project folder. Claude Desktop chats have no project,
so they can save only preferences that apply everywhere.

To remove KITE, see
[Remove it](https://github.com/memoket/memoket-kite/blob/main/docs/agent-memory.md#remove-it);
your memory stays on disk until you delete it.

</details>

<a id="memoket"></a>

## ✨ Experience KITE with Memoket

<p align="center">
  <a href="https://memoket.ai/"><img src="https://raw.githubusercontent.com/memoket/memoket-kite/main/assets/memoket-logo.png" width="100%" alt="Memoket"></a>
</p>

Explore Memoket and Gem. Imagine asking,
‘Didn't this client say their fiscal year ends in March?’ When a fact has a source Line,
KITE can show the words behind it, along with the speaker and date when available.

<p align="center">
  <a href="https://apps.apple.com/us/app/memoket/id6758686146"><img src="https://raw.githubusercontent.com/memoket/memoket-kite/main/assets/badge-appstore.png" height="50" alt="Download on the App Store"></a>
  &nbsp;&nbsp;
  <a href="https://play.google.com/store/apps/details?id=com.ssheng.memoket"><img src="https://raw.githubusercontent.com/memoket/memoket-kite/main/assets/badge-googleplay.png" height="50" alt="Get it on Google Play"></a>
</p>

Watch the Memoket film.

https://github.com/user-attachments/assets/287022b6-2034-4239-aaae-1c1b835629d3

<p align="center">
  <a href="https://memoket.ai/pages/use-cases"><strong>See more of Memoket in action</strong></a>
</p>

## 🤝 Community

- 💬 [Discord](https://discord.com/invite/tFh4nur4Vn) for questions, ideas, and integration requests
- 🐛 [Issues](https://github.com/memoket/memoket-kite/issues) for bugs and feature requests
- 🔧 [Contributing guide](https://github.com/memoket/memoket-kite/blob/main/CONTRIBUTING.md) for pull requests
- 🔒 [Security policy](https://github.com/memoket/memoket-kite/blob/main/SECURITY.md) for reporting a vulnerability

## 📖 Citation

If KITE helps your research, please cite our paper,
[KITE: Retrieval as a Decision Procedure for Long-Term Conversational Memory](https://arxiv.org/abs/2610.41521).

## 📄 License

KITE by Memoket is released under the
[Apache License 2.0](https://github.com/memoket/memoket-kite/blob/main/LICENSE).

<br>

<p align="center">
  <em>Like its name, KITE by Memoket stays light enough to fly, always on a line back to the truth.</em> 🪁
</p>
