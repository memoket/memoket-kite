<div align="center">

<a href="https://memoket.ai/"><img src="https://raw.githubusercontent.com/memoket/memoket-kite/refs/heads/claude/readme-hero-governance/assets/kite-banner-stack.png" width="100%" alt="KITE: The memory engine that governs itself"></a>

Today an AI agent takes whatever it wants from memory. KITE turns your conversations into **[interoperable context](https://interoperable-context.org/letter)**, one memory every agent can share, and wraps it in Memory governance, so each agent gets only the context its task needs, and **private notes stay private.**

<a href="https://github.com/memoket/memoket-kite/stargazers"><img src="https://img.shields.io/github/stars/memoket/memoket-kite?style=for-the-badge&logo=github&logoColor=white&label=Star&labelColor=232B3A&color=620FF0" alt="Star KITE on GitHub"></a>
<a href="https://memoket.ai/"><img src="https://raw.githubusercontent.com/memoket/memoket-kite/main/assets/memoket-website-badge-navy.svg" alt="Memoket website"></a>
<a href="https://discord.com/invite/tFh4nur4Vn"><img src="https://img.shields.io/badge/-Discord-232B3A?style=for-the-badge&logo=discord&logoColor=white" alt="Join Memoket on Discord"></a>
<a href="https://x.com/Memoket_AI"><img src="https://img.shields.io/badge/-X-232B3A?style=for-the-badge&logo=x&logoColor=white" alt="Follow Memoket on X"></a>
<a href="https://www.instagram.com/memoket_ai/"><img src="https://img.shields.io/badge/-Instagram-232B3A?style=for-the-badge&logo=instagram&logoColor=white" alt="Follow Memoket on Instagram"></a>
<a href="https://www.facebook.com/833979799808573/"><img src="https://img.shields.io/badge/-Facebook-232B3A?style=for-the-badge&logo=facebook&logoColor=white" alt="Follow Memoket on Facebook"></a>

</div>

<p align="center">
  <img src="https://raw.githubusercontent.com/memoket/memoket-kite/refs/heads/claude/readme-hero-governance/assets/kite-hero.png" width="100%" alt="KITE memory drawn as a round platform of note cards under a glass dome labelled Memory governance. AI agents sit around it: Claude, Codex, Muse, Grok and Antigravity, with one open slot for your own agent. Their reaches for ordinary notes pass through the glass. Their reaches for three private notes, your ID, your salary and your therapy, stop at the dome, and a dashed line shows the note each one was after.">
</p>

<a id="news"></a>

## 📢 News

- **[2026-12-11]**: 🪁 For the first time, **KITE governs its own memory**, and it brings **[interoperable context](https://interoperable-context.org/letter)** to your agents: one [shared memory](#shared-memory) over MCP and Agent Skills for Claude Code, Codex, Cursor and 11 more agents, with [built-in rules](#memory-governance) for what each agent may take. [v0.2.0](https://github.com/memoket/memoket-kite/releases/tag/v0.2.0) also adds the [Memory Console](#memory-console) and [switching between Claude Code and Codex](#switch-agents) mid-conversation, all set up with [one command](#install).
- **[2026-11-02]**: 📄 Our paper **[KITE: Retrieval as a Decision Procedure for Long-Term Conversational Memory](https://arxiv.org/abs/2610.41521)** is now on arXiv.
- **[2026-10-26]**: 🎬 Released an **[explainer video](#video)** of how KITE works, from a message to a cited answer.
- **[2026-08-13]**: 🎉 First public release: **[KITE v0.1.0](https://github.com/memoket/memoket-kite/releases/tag/v0.1.0)** is open source under Apache-2.0 and on **[PyPI](https://pypi.org/project/memoket-kite/)** as `memoket-kite`.

<a id="star"></a>

## ⭐ Stay up to date

Star KITE on GitHub to follow along. To hear about every new version, choose Watch,
then Custom, then Releases.

<p align="center">
  <a href="https://github.com/memoket/memoket-kite/stargazers"><img src="https://raw.githubusercontent.com/memoket/memoket-kite/refs/heads/claude/readme-hero-governance/assets/kite-star.gif" width="100%" alt="Starring KITE: on the memoket/memoket-kite page, a click on Star turns the star yellow and the button reads Starred."></a>
</p>

<a id="memory-engine"></a>
<a id="symbolic"></a>

## 🧠 One memory for all your agents

You explain a decision to Claude Code. An hour later you open the same project in Codex,
and you explain it again. Every agent keeps its own memory, so you repeat yourself to
each one.

KITE turns your conversations into
[interoperable context](https://interoperable-context.org/letter): one memory that every
agent can share. Decide something once, and it is there in the next agent you open.

Some of what you know never passed through a chat. Memoket's [Gem](#memoket), a small voice recorder, captures it:
meetings and lectures, calls and coffee chats, doctor visits. KITE is the memory engine
inside Memoket, so that memory can reach your agents too.

KITE keeps that memory as symbols: text you can read, in five levels, each finer than
the one above. Topic, Series, Event, Memory Atom and Line, the words someone actually
said. **Every note carries labels:** its kind, who said it and the Line it came from.
The labels matter later, because they are what the rules read.

<a id="how-it-works"></a>

## 🔍 An engine that shows its work

Most memory systems search by similarity: they hand back whatever sounds close to your
question. Nobody can say beforehand which notes a search will touch, so nobody can
promise what an agent will or will not be handed.

KITE does not search that way. It is symbolic from end to end: **a question becomes a
plan you can read before it runs**, the plan runs step by step over labelled text, and
the answer comes back with the sentence it rests on. Here is one question, start to
finish.

On a call, the landlord says "You can move in on October first." KITE files what
happened as a Memory Atom (a `fact`) and keeps the Line as evidence:

```xml
<fact t="2026-10-01" kind="plan" who="user"
      topics="home" event="move_in" src="call12L7">
  The user can move into the new apartment on 1 October 2026.
</fact>
<line id="call12L7" who="landlord">You can move in on October first.</line>
```

Asked "When can we move in?", KITE compiles the question into a plan:

```json
{
  "select": "facts",
  "where": {"event": ["move_in"]},
  "pipe": [
    {"op": "sort", "key": "t", "desc": true},
    {"op": "head", "n": 1}
  ]
}
```

The plan says which notes it will read, so you know what an answer can touch before
anything runs. Then it runs, and the answer points back to its Line:

```text
Answer: October 1
Source: call12L7, "You can move in on October first."
```

The same plan always takes the same steps over the same memory. Our paper calls this
[retrieval as a decision procedure](https://arxiv.org/abs/2610.41521), and it is why
KITE can [govern itself](#memory-governance): a rule needs a known step to act at, and
a plan you can read has one.

<a id="video"></a>

The video follows one message from the moment it is said to a cited answer:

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
print(result.text)  # "The user moved to Tokyo."
for fact in result.evidence:
    print(fact.content, fact.sources)
```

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

On your phone, you decide once which apps may see your photos, and every app is held to
it. Nothing like that stands between an AI agent and your memory, and whatever an agent
reads goes on to its AI provider.

One shared memory makes this matter more: the more agents you hand the same memory to,
the more it matters who took what. It matters most for the memory Memoket keeps. Gem
records **what people say out loud**, and a recording holds other people's words as well
as yours. That is why KITE governs its own memory first.

By Memory governance we mean three things, and only these:

1. what may go into memory,
2. what each agent may take out of it,
3. a record of both, so when something goes out that should not have, you can see which
   rule let it and change that rule.

It is not AI safety, and it is not a pop-up asking you to approve every read. Two
choices shape how KITE does it.

**The rules belong to the memory, not to each agent.** Agents come and go, and your
memory stays. If every agent kept its own rules, your memory would be only as safe as
the least careful one.

**The defaults protect you without asking.** Most reads are fine. The defaults catch the
few that are not: keys, private matters and other people's words. You change them in one
file when you disagree.

<a id="memory-governance"></a>

## 📜 How KITE governs itself

The plan decides what to fetch. Governance is one more step in the same plan, and it
decides who may have it: before a note the plan named reaches an agent, a rule reads
the note's labels and answers. A rule is as readable as the plan. This is the one that
protects other people's words:

```json
{"id": "kite.read.others-words", "if": {"speaker": "other"}, "then": "summary"}
```

If the speaker is someone else, the agent gets a summary: that a note exists, what kind
it is and when it was written, never what it says. KITE calls that note sealed. The rule
reads each note's own speaker label, nothing else. Say Claude asks about your move. The
fact about your move-in date is labelled `who="user"`, so it passes. The landlord's own
sentences are labelled `who="landlord"`, so they are sealed.

Because the plan and the labels are both text you can read, three things hold:

- **The rule reads labels, not raw text.** Each note's kind and speaker are written down
  once, when it is stored, where you can read and correct them, so the rule does not
  guess from wording.
- **The rule acts at one known step, before a note leaves.** A private note is sealed on
  the way out, not found in a log afterwards. The same question takes the same steps, so
  you can check a rule once, with `kite policy explain`, and rely on it.
- **The receipt names the rule.** It answers "what did Claude take, and under which
  rule?", so a wrong rule can be found and changed. It records notes and rules, never
  their text, so the record itself leaks nothing.

The rules live in the memory itself, at the tools every agent uses to read and write it,
so no agent has to remember to follow them. That is what "governs itself" means. Four
rules come built in:

- **Keys never get in.** A note holding an API key, a token or a password is refused.
  A key kept in memory could be handed to any agent that asks, so it is not kept at
  all. The refusal never repeats the key, so the key is not copied into the
  conversation a second time.
- **Private matters go out sealed.** For notes about health, salary, identity, money,
  legal matters or family, the agent learns that a note exists, what kind it is and when
  it was written, never what it says.
- **Other people's words go out sealed.** The same holds for a note that records what
  someone else said, whatever it is about: they never agreed to share it with your agents.
- **A forgotten note cannot come back.** Once you forget a note, no agent can write the
  same words, or a close copy of them, back in. An agent that read the note earlier
  would otherwise write it back the next day and undo your choice.

By default, a note ends up one of four ways. Which one depends on what the note holds,
who said it and where it belongs:

| Outcome | For example | What an agent gets |
|---|---|---|
| Kept out | an API key | nothing: it is never stored |
| Sealed | "Salary review moved to Friday", or anything someone else said | that a note of that kind exists, never what it says |
| This project | "Use pnpm in this repo" | the note, when it works in that project; a search across all projects can reach it too, and is marked on its receipt |
| Anywhere | "Prefers short replies" | the note, in every project |

Your own rules can change the outcome for one agent, for example so that Codex is never
told your health notes exist.

<a id="receipts"></a>

<details>
<summary><b>See the receipts</b></summary>
<br>

Every completed call leaves a receipt, whichever agent made it. Each project keeps its own notes:
an agent searches the project it is working in, and a search across projects is marked
on its receipt, as in the last row.

```text
$ kite receipts --last 3
TIME                  AGENT        CALL                   PROJECT       RESULT
2026-12-05T08:12:03Z  codex        recall                 a1b2c3d4e5f6  1 shared, 1 withheld
2026-12-05T08:14:40Z  cursor       remember               a1b2c3d4e5f6  1 stored, 1 already stored, 1 refused
2026-12-05T08:15:02Z  claude-code  recall (all projects)  a1b2c3d4e5f6  2 shared, 1 held
```

In this output, `held` is a sealed note, and `withheld` is a note the agent was never
told about.
`kite receipts --json` adds the id and the rule for each note that was shared or stored;
withheld and refused notes appear as counts, with totals per rule.

</details>

### The rules are data

What may go in and what may go out is one JSON profile, **KITE Memory Policy 0.1**.
You can read it, change it with a file of your own, and ask KITE how it would decide
any sentence, so a decision can be checked before any agent asks. The full
specification is in
[governance/README.md](https://github.com/memoket/memoket-kite/blob/main/governance/README.md).

<details>
<summary><b>The four tiers and your own policy file</b></summary>
<br>

The profile sorts what it recognizes into four tiers. A tier sets the default. Later
rules can still change it: a `task` note that records someone else's words is sealed,
and a rule of your own can decide differently for one agent.

| Tier | Meaning | Default read | Default write |
|---|---|---|---|
| `never` | never enters or leaves the memory | `withhold` | `refuse` |
| `ask` | a person would want to be asked | `summary`, sealed | `store` |
| `task` | work notes of one project | `share` | `store` |
| `open` | may go anywhere | `share` | `store` |

Change it with a file of your own, `~/.local/share/kite/policy.json`:

```json
{
  "extends": "kite-default@0.1",
  "classes": { "codename": { "tier": "never", "words": ["bluebird"] } },
  "rules": {
    "read": [
      { "id": "codex-no-health", "if": { "agent": "codex", "class": "health" }, "then": "withhold" }
    ]
  }
}
```

With this file, a note that says "bluebird" is never stored, and Codex is not told that
your health notes exist, while other agents still get them sealed.

Ask KITE how it would decide any sentence:

```text
$ echo "Salary review moved to Friday" | kite policy explain -
classes: salary (salary)
tier: ask
written by an agent: store (kite.write.default)
written by you: store (kite.write.default)
read in its project: summary (kite.read.sensitive)
read from another project: summary (kite.read.sensitive)
```

If your policy file has an error, recall and remember stop until you fix it, so nothing
goes in or out under a broken policy. The Python memory server and the
[Memory Console](#memory-console) read the same profile and run the same recognition
cases, so both recognize a key or a private matter the same way.

</details>

<a id="where-it-runs"></a>

## 🔗 Where it runs today

<a id="shared-memory"></a>

### Shared memory for your agents

`kite setup` connects one memory to every agent it finds on your computer: Claude Code,
Codex, Cursor, GitHub Copilot, OpenCode, Gemini CLI, Antigravity, Zed, Kiro, Amp, Goose,
Devin Desktop, Cline and Claude Desktop. Every agent writes to it and reads from it
through the same rules, so the rules have one place to run. Notes are stored and
searched on your computer, with no network. Any other MCP agent can
connect the same way with `kite mcp --agent NAME`.

This is [interoperable context](https://interoperable-context.org/letter) for memory,
over two open standards: MCP and Agent Skills. The open letter that
calls for it does not cover rules or receipts. KITE adds both: the
[rules above](#memory-governance), and a [receipt](#receipts) for every read and write.

<a id="memory-console"></a>

<details>
<summary><b>Memory Console: see what a task took</b></summary>
<br>

In Claude Code and Codex, a panel beside the chat shows which of your memories a task
took, how sensitive each one is, and where it went: to the AI provider or anywhere else.
In KITE's memory, recorded conversations included, the rules above decide what an
agent gets. For anything a task reads from elsewhere, such as mail or a calendar, the Console
shows where it went and points out what looks sensitive. It never blocks a call, and it
runs on your computer, with no network and no model calls.

</details>

<a id="switch-agents"></a>

<details>
<summary><b>Switch between Claude Code and Codex</b></summary>
<br>

Start a conversation in Claude Code and carry it on in Codex. Press
**Continue in Codex** in the Memory Console, or type `/kite codex`, and the
conversation opens in Codex with its history. Before it goes to the other AI provider,
KITE checks what it carries. If that includes a key or something private, a card lists
them and you choose **Continue** or **Cancel**.

Coming back works too: **In Codex** lists this project's Codex conversations, and
**Continue here** brings one into Claude Code with its keys masked. Every move leaves
a receipt with counts, never text.

</details>

<a id="whats-inside"></a>

## 🧩 What's inside

| Part | What it is | Where |
|---|---|---|
| Memory engine | symbolic memory in five levels, from Topic down to the Line it came from, read by plans | [`src/memoket_kite`](https://github.com/memoket/memoket-kite/tree/main/src/memoket_kite) |
| Memory Policy 0.1 | the rules as data, with a schema and conformance cases | [`governance/`](https://github.com/memoket/memoket-kite/tree/main/governance) |
| Shared memory | `kite mcp`, a local MCP memory server for 14 agents, and the `kite-memory` Agent Skill | [docs/agent-memory.md](https://github.com/memoket/memoket-kite/blob/main/docs/agent-memory.md) |
| Switch agents | carry a conversation from Claude Code to Codex and back | [docs/handoff.md](https://github.com/memoket/memoket-kite/blob/main/docs/handoff.md) |
| Memory Console | panels for Claude Code and Codex | [`plugins/kite`](https://github.com/memoket/memoket-kite/tree/main/plugins/kite), [`plugins/kite-codex`](https://github.com/memoket/memoket-kite/tree/main/plugins/kite-codex) |
| Benchmarks | LoCoMo and LongMemEval runners and protocols | [`benchmarks/`](https://github.com/memoket/memoket-kite/tree/main/benchmarks) |

<a id="install"></a>
<a id="quick-start"></a>

## 🚀 Install

You need Python 3.10 or later. For the Memory Console you also need Claude Code 2.1.331
or later, or a Codex desktop build with side panels and Node.js 20 or later.

```bash
python -m pip install "memoket-kite[mcp]"
kite setup
```

`kite setup` finds the agents installed on this computer and connects each one to the
shared memory, with the `kite-memory` skill. It knows 14 agents: Claude Code, Codex,
Cursor, GitHub Copilot, OpenCode, Gemini CLI, Antigravity, Zed, Kiro, Amp, Goose,
Devin Desktop, Cline and Claude Desktop. Claude Code and Codex also get the Memory
Console plugin, `kite@memoket`. Run it again at any time: it leaves what is already in
place alone.

When it finishes:

1. Restart the agents it connected.
2. In Codex, trust KITE's hooks in the hook settings, so its reminders can show. Codex
   asks again after each plugin update.
3. In Claude Code, type `/kite` to open the Console. In Codex, open a thread's side
   panel and choose **KITE Memory Console**.
4. Tell one agent a decision, then open the same project in another and ask about it.
   `kite receipts` lists each call, with counts and never the text.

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

`kite setup --print` prints the steps for each agent instead of running them, so you can
install by hand; the full manual steps are in the
[Quick start](https://github.com/memoket/memoket-kite/blob/main/docs/agent-memory.md#quick-start).
If an agent already has a different `kite_memory` entry, or you changed the skill file,
`kite setup` keeps yours and tells you. Add `--force` to replace it.

The skill goes to `~/.agents/skills/kite-memory`, which most agents read, and to an
agent's own skills folder where it has one. In Claude Desktop, upload `kite-memory.zip`
under Customize > Skills; `kite setup` writes it to `~/.local/share/kite/` (or your
`KITE_HOME`) and prints the path. Most agents keep memory per project, by the folder they
start in; Claude Desktop chats have no project folder, so they keep only memory that applies
everywhere.

To remove KITE, see
[Remove it](https://github.com/memoket/memoket-kite/blob/main/docs/agent-memory.md#remove-it);
your memory stays on disk until you delete it.

</details>

<a id="memoket"></a>

## ✨ Experience KITE with Memoket

<p align="center">
  <a href="https://memoket.ai/"><img src="https://raw.githubusercontent.com/memoket/memoket-kite/refs/heads/claude/readme-hero-governance/assets/memoket-logo.png" width="100%" alt="Memoket"></a>
</p>

**The engine you just read about runs inside Memoket.** Gem records the conversation,
KITE keeps it as memory with a line back to the moment it was said, and Memory
governance decides what any agent you connect may take from it. Ask *"didn't this
client say their fiscal year ends in March?"* months later, and it surfaces the exact
moment: who said it, when, and in their words. Sealing is for agents; you can always
open your own memory.

<p align="center">
  <a href="https://apps.apple.com/us/app/memoket/id6758686146"><img src="https://raw.githubusercontent.com/memoket/memoket-kite/main/assets/badge-appstore.png" height="50" alt="Download on the App Store"></a>
  &nbsp;&nbsp;
  <a href="https://play.google.com/store/apps/details?id=com.ssheng.memoket"><img src="https://raw.githubusercontent.com/memoket/memoket-kite/main/assets/badge-googleplay.png" height="50" alt="Get it on Google Play"></a>
</p>

The film shows KITE at work inside the Memoket app:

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
