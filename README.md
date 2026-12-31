<div align="center">

<a href="https://memoket.ai/"><img src="https://raw.githubusercontent.com/memoket/memoket-kite/main/assets/kite-banner-stack.png" width="100%" alt="KITE: The memory engine that governs itself"></a>

**One memory for Claude Code, Codex, Cursor and 11 more agents. You decide who sees what.**

<img src="https://img.shields.io/github/stars/memoket/memoket-kite?style=for-the-badge&logo=github&logoColor=white&label=Star&labelColor=232B3A&color=620FF0" alt="Star KITE on GitHub">
<a href="https://memoket.ai/"><img src="https://raw.githubusercontent.com/memoket/memoket-kite/main/assets/memoket-website-badge-navy.svg" alt="Memoket website"></a>
<a href="https://discord.com/invite/tFh4nur4Vn"><img src="https://img.shields.io/badge/-Discord-232B3A?style=for-the-badge&logo=discord&logoColor=white" alt="Join Memoket on Discord"></a>
<a href="https://x.com/Memoket_AI"><img src="https://img.shields.io/badge/-X-232B3A?style=for-the-badge&logo=x&logoColor=white" alt="Follow Memoket on X"></a>
<a href="https://www.instagram.com/memoket_ai/"><img src="https://img.shields.io/badge/-Instagram-232B3A?style=for-the-badge&logo=instagram&logoColor=white" alt="Follow Memoket on Instagram"></a>
<a href="https://www.facebook.com/833979799808573/"><img src="https://img.shields.io/badge/-Facebook-232B3A?style=for-the-badge&logo=facebook&logoColor=white" alt="Follow Memoket on Facebook"></a>

</div>

<p align="center">
  <img src="https://raw.githubusercontent.com/memoket/memoket-kite/readme-refresh/assets/kite-hero.gif" width="100%" alt="Four sheets of paper labeled Chats, Meetings, Calls and Notes fold into one that reads One memory. It unfolds to show Codex, Claude, Grok and Muse around the words For all your agents.">
</p>

<a id="memory-engine"></a>
<a id="symbolic"></a>

## 🧠 What is KITE?

You explain a decision to Claude Code. An hour later you open the same project in Codex
and have to explain it again.

KITE is an open-source memory engine for AI agents. It gives the agents on your machine a
shared memory for the notes they save. You can also add facts from transcripts of your chats,
meetings and calls.

- **Say it once.** When one agent saves a decision, the others in that project can look it
  up.
- **Trace every fact.** Each fact extracted from a conversation keeps a link to the lines it
  came from.
- **Keep private things private.** When KITE detects a note about your salary or health,
  other agents can't read it until you approve. Notes with an API key it detects aren't
  saved.

<a id="install"></a>
<a id="quick-start"></a>

## 🚀 Install

Requires Python 3.10 or later on macOS, Linux or Windows.

```bash
uv tool install "memoket-kite[mcp]"
kite setup
```

If you don't use [uv](https://docs.astral.sh/uv/getting-started/installation/), run
`pipx install "memoket-kite[mcp]"` instead.

`kite setup` finds the agents on your machine and connects them. Add `--print` to preview the
changes. To try it out:

1. Restart your agents. To see memory notices in Codex, trust KITE's hook in the hook
   settings.
2. Tell one agent, "Remember that we use SQLite for local storage."
3. Open the same project in another agent and ask, "What did we decide about storage?"

<a id="where-it-runs"></a>
<a id="shared-memory"></a>

<details>
<summary><b>Supported agents</b></summary>
<br>

Claude Code, Codex, Cursor, GitHub Copilot, OpenCode, Gemini CLI, Antigravity, Zed, Kiro,
Amp, Goose, Devin Desktop, Cline and Claude Desktop. Any other agent that supports local
MCP servers can use `kite mcp --agent NAME`.

To connect only some, list them by name:

```bash
kite setup cursor zed
```

**Muse for Mac** reads project notes from a file KITE keeps on your Mac. In your project
folder, run `kite setup muse --share .`, then paste the sentence it prints into Muse. Muse may
send the file to its provider. See [the details](https://github.com/memoket/memoket-kite/blob/main/docs/agent-memory.md#share-a-project-with-muse-on-mac).

**Grok Bot** can read project notes if your account lets connectors run on your computer. In
your project folder, run `kite setup grok-bot` and follow the steps it prints. See
[the details](https://github.com/memoket/memoket-kite/blob/main/docs/agent-memory.md#connect-grok-bot).

Claude Desktop chats don't belong to a project, so they only share preferences that apply
everywhere. See [Shared agent memory](https://github.com/memoket/memoket-kite/blob/main/docs/agent-memory.md#quick-start) for agent names,
the changes setup makes and how to [remove KITE](https://github.com/memoket/memoket-kite/blob/main/docs/agent-memory.md#remove-it).

</details>

<a id="switch-agents"></a>

<details>
<summary><b>Move a conversation from Claude Code to Codex</b></summary>
<br>

Type `/kite codex` in Claude Code to continue the conversation in Codex. Codex gets the
original transcript, including any keys, so review it first. The
[handoff guide](https://github.com/memoket/memoket-kite/blob/main/docs/handoff.md) explains how to bring the conversation back.

</details>

<a id="video"></a>

## 🎬 See it in action

https://github.com/user-attachments/assets/a5c053fb-36de-4eeb-8d2d-d652792314f4

<a id="why"></a>
<a id="our-view"></a>
<a id="memory-governance"></a>

## 📜 How KITE governs itself

<p align="center">
  <img src="https://raw.githubusercontent.com/memoket/memoket-kite/readme-refresh/assets/kite-governance.png" width="100%" alt="Two lists side by side. What you see: Decisions, Preferences, Salary. What agents see: Decisions, Preferences and a black bar in place of Salary.">
</p>

KITE checks every note when it's saved and again whenever an agent asks for it. By default,
one of four things happens:

| | Example | What other agents get |
|---|---|---|
| **Refused** | an API key | Nothing. The note isn't saved. KITE may offer to keep the key in your system keychain. |
| **Held** | "Salary review moved to Friday" | A card saying there's a salary note, without the text |
| **Shared project-wide** | "Use SQLite for local storage" | The note |
| **Shared everywhere** | "Prefers short replies" | The note, in any project, if it was saved as a preference for all projects |

Agents can also search across projects, and the receipt records it. The agent that wrote a
held note can still read it in the same project.

**It runs on your machine.** Agents can save and search notes offline, without a model. In
shared memory, the only step that calls your model provider is turning a transcript into
facts.

**You approve access.** When an agent asks for a held note, you can let it read all notes of
that kind in this project, including later ones, for the current session or six months. You
can [revoke a six-month grant](https://github.com/memoket/memoket-kite/blob/main/docs/agent-memory.md#grant-access-to-sensitive-notes) at any
time.

<a id="receipts"></a>

**You can see what happened.** Every completed call leaves a receipt that never includes note
text:

```text
$ kite receipts --last 3
TIME                  AGENT        CALL                   PROJECT       RESULT
2026-12-05T08:12:03Z  codex        recall                 a1b2c3d4e5f6  1 shared, 1 withheld
2026-12-05T08:14:40Z  cursor       remember               a1b2c3d4e5f6  1 stored, 1 already stored, 1 refused
2026-12-05T08:15:02Z  claude-code  recall (all projects)  a1b2c3d4e5f6  2 shared, 1 held
```

`held` means the agent got a card. `withheld` means it was told nothing about the note.

**You can change the rules.** They're [plain JSON](https://github.com/memoket/memoket-kite/blob/main/governance/README.md), and
`kite policy explain` shows how a note would be handled.

<details>
<summary><b>Write your own rule</b></summary>
<br>

Put your changes in `~/.local/share/kite/policy.json`:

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

KITE now refuses any note containing the word "bluebird", and Codex no longer sees health
notes, not even as cards.

</details>

<a id="limits"></a>

<details>
<summary><b>Limitations</b></summary>
<br>

- **It can miss sensitive details.** Agents can mark a note as sensitive when the wording
  doesn't give it away.
- **It only controls its own tools.** Any program running as you, including an agent with
  shell access, can open KITE's files, which aren't encrypted.
- **It can't track a note once an agent has it.** The agent may send what it reads to its own
  AI provider, and copies can stay in transcripts after `kite forget ID` erases a note.

[Shared agent memory](https://github.com/memoket/memoket-kite/blob/main/docs/agent-memory.md) covers all of this in detail.

</details>

<a id="how-it-works"></a>

## 🔍 How KITE finds answers

KITE doesn't need a vector database. Agents search shared notes by keyword or with a small
query plan. In the Python library, a model writes a plan from your question. KITE runs it
against labeled facts and adds a keyword search. You can
[inspect the plan](https://github.com/memoket/memoket-kite/blob/main/docs/research-api.md), and rerunning it on the same memory returns the
same facts. Our paper calls this
[retrieval as a decision procedure](https://arxiv.org/abs/2610.41521).

<details>
<summary><b>See an example</b></summary>
<br>

Your landlord says on a call, "You can move in on October 1, 2026." KITE can store that as a
fact linked to the line it came from:

```xml
<fact id="call12F1" t="2026-10-01" kind="plan" who="user"
      topics="home" event="move" src="call12L7">
  The user can move into the new apartment on 1 October 2026.
</fact>
<line id="call12L7" who="landlord">You can move in on October 1, 2026.</line>
```

Ask "When can we move in?" and you might get this plan:

```json
{
  "queries": [{
    "select": "facts",
    "where": {"event": ["move"]},
    "pipe": [
      {"op": "sort", "key": "t", "desc": true},
      {"op": "head", "n": 1}
    ]
  }]
}
```

The answer, with its source:

```text
Answer: October 1
Source: call12L7, "You can move in on October 1, 2026."
```

</details>

<a id="python"></a>

<details>
<summary><b>Use KITE from Python</b></summary>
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

This example sends the conversation to your model provider as is. KITE doesn't remove keys or
private details first.

For another OpenAI-compatible provider, also set `OPENAI_BASE_URL`. See
[docs/api.md](https://github.com/memoket/memoket-kite/blob/main/docs/api.md) for the full reference and
[`examples/`](https://github.com/memoket/memoket-kite/tree/main/examples) for more examples.

</details>

<a id="benchmarks"></a>

### Benchmarks

Both benchmarks test how well a system answers questions about long conversations.

| Benchmark | Overall accuracy |
|---|---:|
| **LoCoMo** | **93.51%** |
| **LongMemEval-S** | **85.60%** |

Both runs use `gpt-4.1-mini` at every stage, from building the memory to judging the answers.
To run them yourself, see the [benchmark guide](https://github.com/memoket/memoket-kite/blob/main/benchmarks/README.md) and
[reproducibility notes](https://github.com/memoket/memoket-kite/blob/main/docs/reproducibility.md). The datasets have their own
[licenses](https://github.com/memoket/memoket-kite/blob/main/LICENSE-DATA.md).

<a id="whats-inside"></a>

## 🧩 What's inside

| Part | What it is | Where |
|---|---|---|
| Memory engine | Facts, source lines and the plans that search them | [`src/memoket_kite`](https://github.com/memoket/memoket-kite/tree/main/src/memoket_kite) |
| Shared memory | `kite mcp`, the local MCP server your agents connect to | [docs/agent-memory.md](https://github.com/memoket/memoket-kite/blob/main/docs/agent-memory.md) |
| Memory Policy 0.2 | The default rules, a schema and test cases | [`governance/`](https://github.com/memoket/memoket-kite/tree/main/governance) |
| Plugins | Memory cards and [secret masking](https://github.com/memoket/memoket-kite/blob/main/plugins/kite/README.md#masking-tool-output) in Claude Code, notices in Codex | [`plugins/`](https://github.com/memoket/memoket-kite/tree/main/plugins) |
| Benchmarks | Runners for LoCoMo and LongMemEval | [`benchmarks/`](https://github.com/memoket/memoket-kite/tree/main/benchmarks) |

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

<a id="star"></a>

## ⭐ Stay up to date

Star KITE on GitHub to stay up to date.

<p align="center">
  <img src="https://raw.githubusercontent.com/memoket/memoket-kite/main/assets/kite-star.gif" width="100%" alt="Clicking Star on the memoket/memoket-kite page turns the star yellow and changes the button to Starred.">
</p>

## 🤝 Community

- 💬 [Discord](https://discord.com/invite/tFh4nur4Vn) for questions, ideas and integration requests
- 🐛 [Issues](https://github.com/memoket/memoket-kite/issues) for bugs and feature requests
- 🔧 [Contributing guide](https://github.com/memoket/memoket-kite/blob/main/CONTRIBUTING.md) for pull requests
- 🔒 [Security policy](https://github.com/memoket/memoket-kite/blob/main/SECURITY.md) for reporting vulnerabilities

## 📖 Citation

If you use KITE in your research, please cite
[KITE: Retrieval as a Decision Procedure for Long-Term Conversational Memory](https://arxiv.org/abs/2610.41521).

## 📄 License

KITE by Memoket is released under the
[Apache License 2.0](https://github.com/memoket/memoket-kite/blob/main/LICENSE).

<br>

<p align="center">
  <em>True to its name, KITE by Memoket is light enough to fly and always on a line back to the truth.</em> 🪁
</p>
