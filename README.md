<div align="center">

<a href="https://memoket.ai/"><img src="https://raw.githubusercontent.com/memoket/memoket-kite/kite-2.0-readme/assets/kite-banner.png" width="830" alt="Memoket × KITE: the memory inside Memoket"></a>

### The memory engine that governs itself.

Today an AI agent takes whatever it wants from memory. KITE turns your conversations into **[interoperable context](https://interoperable-context.org/letter)**, one memory every agent can share, and wraps it in Memory governance, so **each agent gets only the context its task needs, and private notes stay private.**

<a href="https://memoket.ai/"><img src="https://raw.githubusercontent.com/memoket/memoket-kite/kite-2.0-readme/assets/memoket-website-badge-navy.svg" alt="Memoket website"></a>
<a href="https://discord.com/invite/tFh4nur4Vn"><img src="https://img.shields.io/badge/-Discord-232B3A?style=for-the-badge&logo=discord&logoColor=white" alt="Join Memoket on Discord"></a>
<a href="https://x.com/Memoket_AI"><img src="https://img.shields.io/badge/-X-232B3A?style=for-the-badge&logo=x&logoColor=white" alt="Follow Memoket on X"></a>
<a href="https://www.instagram.com/memoket_ai/"><img src="https://img.shields.io/badge/-Instagram-232B3A?style=for-the-badge&logo=instagram&logoColor=white" alt="Follow Memoket on Instagram"></a>
<a href="https://www.facebook.com/833979799808573/"><img src="https://img.shields.io/badge/-Facebook-232B3A?style=for-the-badge&logo=facebook&logoColor=white" alt="Follow Memoket on Facebook"></a>

</div>

<p align="center">
  <img src="https://raw.githubusercontent.com/memoket/memoket-kite/kite-2.0-readme/assets/kite-governance-hero.png" width="100%" alt="Two panels. On the left, without KITE: the agent, Claude Code or Codex, reaches into the whole memory, and what it sends to the AI provider mixes private notes with notes that are fine to share. On the right, KITE: the kite string comes up from below and wraps the same memory in one loop, the Memory governance layer; the same notes that are fine to share go out, and the words of private notes never reach the AI provider.">
</p>

<a id="why"></a>

## 🎙️ Why KITE governs its own memory first

Memoket's [Gem](#memoket) records the most private kind of memory: **what people say
out loud.** Agents already know the digital world of their own work and your files. The
physical world of meetings and calls never passes through a chat, so no agent's memory
holds it.

KITE is the memory engine inside Memoket. Through MCP, an open standard that connects
agents to other apps, it now brings the memory of those meetings and calls to
Claude Code, Codex and whatever agent a person connects next.

A recording holds other people's words as well as yours. A memory that personal should
not go out on trust alone. So before KITE governs any other memory, it governs its own,
first for the people who use Memoket.

Memoket captures the conversation. KITE turns it into memory and decides what each
agent may take from it. The Memory Console, a panel beside the chat, shows where it
went.

<a id="news"></a>

## 📢 News

- **[2026-12-11]**: 🪁 For the first time, **KITE governs its own memory**, and it brings **[interoperable context](https://interoperable-context.org/letter)** to your agents: one [shared memory](#shared-memory) over MCP and Agent Skills for Claude Code, Codex, Cursor and 11 more agents, with [built-in rules](#memory-governance) for what each agent may take. [v0.2.0](https://github.com/memoket/memoket-kite/releases/tag/v0.2.0) also adds the [Memory Console](#memory-console) and [switching agents](#switch-agents) mid-conversation, all set up with [one command](#install).
- **[2026-11-02]**: 📄 Our paper **[KITE: Retrieval as a Decision Procedure for Long-Term Conversational Memory](https://arxiv.org/abs/2610.41521)** is now on arXiv.
- **[2026-10-26]**: 🎬 Released an **[explainer video](#video)** of how KITE works, from a message to a cited answer.
- **[2026-08-13]**: 🎉 First public release: **[KITE v0.1.0](https://github.com/memoket/memoket-kite/releases/tag/v0.1.0)** is open source under Apache-2.0 and on **[PyPI](https://pypi.org/project/memoket-kite/)** as `memoket-kite`.

<img src="https://raw.githubusercontent.com/memoket/memoket-kite/kite-2.0-readme/assets/string-b.svg" width="100%" alt="">

<a id="memory-governance"></a>

## 📜 Memory governance

<p align="center">
  <img src="https://raw.githubusercontent.com/memoket/memoket-kite/kite-2.0-readme/assets/memory-protection.png" width="100%" alt="Two panels. Without memory protection, programs A, B and C are each wired into all of a computer's memory. With memory protection, each program reaches memory through the operating system and only its own block; program C reaching into the block of program B is stopped.">
</p>

The idea comes from operating systems. With memory protection, each program sees only
the memory it is given, and a reach past it is stopped. Memory governance applies the
same idea to what agents remember.

Whatever an agent reads from memory goes on to its AI provider. So Memory governance
runs inside the memory, at the tools every agent uses to read and write it. No agent
has to remember to follow the rules, and no one has to approve every read. Four rules
come built in:

- **Keys stay out.** A note holding an API key, a token or a password is refused, and
  the refusal never repeats the key.
- **Private stays sealed.** Notes about health, salary, identity, money, legal matters
  or family stay sealed, and so do notes that record someone else's words. The agent
  learns that the note exists, what kind it is and when it was written, never what it says.
- **Forgotten stays forgotten.** Once a note is forgotten, no agent can write the same
  words, or a close copy of them, back in.
- **A receipt every time.** Every read, write and forget adds one line: which notes,
  which action, which rule. Never the text. You can see what each agent was given and
  what was held back.

Each project keeps its own notes. An agent searches the project it is working in, and
a search across projects is marked on its receipt.

### The rules are data

What may go in and what may go out is one JSON profile, **KITE Memory Policy 0.1**.
You can read it, change it with a file of your own, and ask KITE how it would decide
any sentence. The full specification is in
[governance/README.md](https://github.com/memoket/memoket-kite/blob/main/governance/README.md).

<details>
<summary><b>The four tiers and your own policy file</b></summary>
<br>

The profile sorts what it recognizes into four tiers:

| Tier | Meaning | Read | Write |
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
goes in or out under a broken policy. The Python memory server and the TypeScript
Console share one profile and one set of conformance cases (`kite policy test`).

</details>

<img src="https://raw.githubusercontent.com/memoket/memoket-kite/kite-2.0-readme/assets/string-a.svg" width="100%" alt="">

<a id="symbolic"></a>
<a id="how-it-works"></a>

## 🧠 Symbolic memory

<p align="center">
  <img src="https://raw.githubusercontent.com/memoket/memoket-kite/kite-2.0-readme/assets/symbolic-memory.png" width="100%" alt="Readable at every step, and every answer keeps a line back to what was said. Said: line L1, I moved to Tokyo on July 26. Filed as a fact: topic home, event move, time 2026-07-26, source L1. Asked: where does the user live now? Planned: select facts, where event is move, sort by time, newest first, take 1. The plan reads the facts, and the answer, Tokyo, comes back with its source, L1, on a line back to what was said.">
</p>

KITE keeps memory as symbols you can read. **What people say settles into facts under
topics, each fact keeps the line it came from, and a question becomes a plan you can
read before it runs.** The same plan always takes the same steps over the same memory,
and every answer comes back with its source. No embeddings and no vector database.

The symbols are also what make the rules possible. Every note has a kind, a date and a
source, so a rule can decide about it and a receipt can point to it without repeating
its words.

<a id="video"></a>

https://github.com/user-attachments/assets/a5c053fb-36de-4eeb-8d2d-d652792314f4

<details>
<summary><b>One question, end to end</b></summary>
<br>

A user says **"I moved to Tokyo on July 26."** KITE files what happened under its topics
and keeps the original line as evidence:

```xml
<fact t="2026-07-26" kind="event" who="user"
      place="tokyo" event="move" src="chat1L1">
  The user moved to Tokyo on 26 July 2026.
</fact>
<line id="chat1L1" who="user">I moved to Tokyo on July 26.</line>
```

Asked **"Where does the user live now?"**, KITE compiles the question into a plan you can
read, validate and cache:

```json
{
  "select": "facts",
  "where": {"who": ["user"], "event": ["move"]},
  "pipe": [
    {"op": "sort", "key": "t", "desc": true},
    {"op": "head", "n": 1}
  ]
}
```

The executor runs the plan over the topic index, and the answer comes back with its source:

```text
Answer: Tokyo
Source: chat1L1, "I moved to Tokyo on July 26."
```

The same validated plan always walks the same steps over the same memory.

</details>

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

<img src="https://raw.githubusercontent.com/memoket/memoket-kite/kite-2.0-readme/assets/string-b.svg" width="100%" alt="">

<a id="where-it-runs"></a>

## 🔗 Where it runs today

<a id="shared-memory"></a>

### Shared memory for your agents

<p align="center">
  <img src="https://raw.githubusercontent.com/memoket/memoket-kite/kite-2.0-readme/assets/where-it-runs.png" width="100%" alt="Two panels. On the left, without KITE: you use Claude Code and Codex, each keeps its own memory, you copy and paste between them, and physical world memory, meetings and calls, is in no agent's memory. On the right, KITE: one memory under both holds the digital world, agent work and files, and the physical world, meetings and calls, and each agent reads it through Memory governance: the kite string, coming up from Memoket below, wraps that memory in one loop.">
</p>

With KITE, one memory holds both worlds: the digital world of your agents' work and
your files, and the physical world of the meetings and calls Memoket records. Every
agent reads it through the same Memory governance, so the rules have one place to run.

`kite setup` connects that memory to every agent it finds on your computer: Claude
Code, Codex, Cursor, GitHub Copilot, OpenCode, Gemini CLI, Antigravity, Zed, Kiro, Amp,
Goose, Devin Desktop, Cline and Claude Desktop. Decide something in Claude Code, open
the same project in Cursor or Codex, and the decision is there, with nothing to copy and
paste. Notes are stored and searched on your computer, with no model calls and no
network. Any other MCP agent can connect the same way with `kite mcp --agent NAME`.

This is [interoperable context](https://interoperable-context.org/letter) for memory. KITE uses open standards agents
already share, MCP and Agent Skills, so any agent that speaks MCP can read the same
memory, and that memory stays on your computer. The letter that calls for it lets each
platform keep its memories private and does not cover consent or audit. KITE shares
memory across your agents and adds both: your rules decide what each agent may store or read, every read
and write leaves a receipt, and a forgotten note cannot be written back.

<details>
<summary><b>See the receipts</b></summary>
<br>

Every call leaves a receipt, whichever agent made it:

```text
$ kite receipts --last 3
TIME                  AGENT        CALL                   PROJECT       RESULT
2026-12-05T08:12:03Z  codex        recall                 a1b2c3d4e5f6  1 shared, 1 withheld
2026-12-05T08:14:40Z  claude-code  remember               a1b2c3d4e5f6  1 stored, 1 already stored, 1 refused
2026-12-05T08:15:02Z  claude-code  recall (all projects)  a1b2c3d4e5f6  2 shared, 1 held
```

In a receipt, held means a note was sealed, and withheld means the agent never saw it.

</details>

<a id="memory-console"></a>

### Memory Console

A panel beside the chat shows which of your memories a task took, how sensitive each
one is, and where it went: to the AI provider or anywhere else. In KITE's memory,
meetings and calls included, the rules above decide what an agent gets. For anything
a task reads from elsewhere, such as mail or a calendar, the Console shows where it
went and points out what looks sensitive. It never blocks a call, and it runs on your
computer, with no network and no model calls.

<a id="switch-agents"></a>

### Switch agents mid-conversation

Start a conversation in Claude Code and carry it on in Codex. Press
**Continue in Codex** in the Memory Console, or type `/kite codex`, and the
conversation opens in Codex with its history. Before it goes to the other AI provider,
KITE checks what it carries. If that includes a key or something private, a card lists
them and you choose **Continue** or **Cancel**.

Coming back works too: **In Codex** lists this project's Codex conversations, and
**Continue here** brings one into Claude Code with its keys masked. Every move leaves
a receipt with counts, never text.

<img src="https://raw.githubusercontent.com/memoket/memoket-kite/kite-2.0-readme/assets/string-a.svg" width="100%" alt="">

<a id="whats-inside"></a>

## 🧩 What's inside

| Part | What it is | Where |
|---|---|---|
| Memory engine | symbolic memory: facts under topics, each tied to its source, read by plans | [`src/memoket_kite`](https://github.com/memoket/memoket-kite/tree/main/src/memoket_kite) |
| Memory Policy 0.1 | the rules as data, with a schema and conformance cases | [`governance/`](https://github.com/memoket/memoket-kite/tree/main/governance) |
| Shared memory | `kite mcp`, a local MCP memory server for 14 agents, and the `kite-memory` Agent Skill | [docs/agent-memory.md](https://github.com/memoket/memoket-kite/blob/main/docs/agent-memory.md) |
| Switch agents | continue a conversation in the other agent | [docs/handoff.md](https://github.com/memoket/memoket-kite/blob/main/docs/handoff.md) |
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
They are also the values of `kite mcp --agent`.

`kite setup --print` prints the steps for each agent instead of running them, so you can
install by hand; the full manual steps are in the
[Quick start](https://github.com/memoket/memoket-kite/blob/main/docs/agent-memory.md#quick-start).
If an agent already has a different `kite_memory` entry, or you changed the skill file,
`kite setup` keeps yours and tells you. Add `--force` to replace it.

The skill goes to `~/.agents/skills/kite-memory`, which most agents read, and to an
agent's own skills folder where it has one. In Claude Desktop, upload it under
Customize > Skills. Most agents keep memory per project, by the folder they start in;
Claude Desktop chats have no project folder, so they keep only memory that applies
everywhere.

To remove KITE, see
[Remove it](https://github.com/memoket/memoket-kite/blob/main/docs/agent-memory.md#remove-it);
your memory stays on disk until you delete it.

</details>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/memoket/memoket-kite/kite-2.0-readme/assets/memoket-anchor.png">
    <img src="https://raw.githubusercontent.com/memoket/memoket-kite/kite-2.0-readme/assets/memoket-anchor-light.png" width="100%" alt="the string ties into Memoket">
  </picture>
</p>

<p align="center">
  <a href="https://apps.apple.com/us/app/memoket/id6758686146"><img src="https://raw.githubusercontent.com/memoket/memoket-kite/kite-2.0-readme/assets/badge-appstore.png" height="50" alt="Download on the App Store"></a>
  &nbsp;&nbsp;
  <a href="https://play.google.com/store/apps/details?id=com.ssheng.memoket"><img src="https://raw.githubusercontent.com/memoket/memoket-kite/kite-2.0-readme/assets/badge-googleplay.png" height="50" alt="Get it on Google Play"></a>
</p>

<a id="memoket"></a>

## ✨ Experience KITE with Memoket

**The engine you just read about runs inside Memoket.** Gem records the conversation,
KITE keeps it as memory with a line back to the moment it was said, and Memory
governance decides what any agent you connect may take from it. Ask *"didn't this
client say their fiscal year ends in March?"* months later, and it surfaces the exact
moment: who said it, when, and in their words.

https://github.com/user-attachments/assets/685ac90d-95ab-4114-a7d3-c22ec3db94a0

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
