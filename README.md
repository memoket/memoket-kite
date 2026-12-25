<div align="center">

<a href="https://memoket.ai/"><img src="https://raw.githubusercontent.com/memoket/memoket-kite/main/assets/kite-banner-stack.png" width="100%" alt="KITE: The memory engine that governs itself"></a>

**Vector-free, governed long-term memory for Claude Code, Codex, Cursor & 11 more agents.**

Share project decisions across local AI agents over MCP—with source citations and built-in privacy rules for sensitive notes.

<a href="https://github.com/memoket/memoket-kite"><img src="https://img.shields.io/github/stars/memoket/memoket-kite?style=for-the-badge&logo=github&logoColor=white&label=Star&labelColor=232B3A&color=620FF0" alt="Star KITE on GitHub"></a>
<a href="https://pypi.org/project/memoket-kite/"><img src="https://img.shields.io/pypi/v/memoket-kite?style=for-the-badge&logo=pypi&logoColor=white&labelColor=232B3A&color=3B82F6" alt="PyPI"></a>
<a href="https://arxiv.org/abs/2610.41521"><img src="https://img.shields.io/badge/arXiv-2610.41521-232B3A?style=for-the-badge&logo=arxiv&logoColor=white" alt="arXiv paper"></a>
<a href="https://github.com/memoket/memoket-kite/blob/main/LICENSE"><img src="https://img.shields.io/github/license/memoket/memoket-kite?style=for-the-badge&labelColor=232B3A&color=10B981" alt="Apache 2.0 License"></a>
<a href="https://discord.com/invite/tFh4nur4Vn"><img src="https://img.shields.io/badge/-Discord-232B3A?style=for-the-badge&logo=discord&logoColor=white" alt="Join Memoket on Discord"></a>
<a href="https://x.com/Memoket_AI"><img src="https://img.shields.io/badge/-X-232B3A?style=for-the-badge&logo=x&logoColor=white" alt="Follow Memoket on X"></a>

</div>

<p align="center">
  <img src="https://raw.githubusercontent.com/memoket/memoket-kite/main/assets/kite-hero.png" width="100%" alt="KITE memory drawn as a round platform of note cards under a glass dome labelled Memory governance. AI agents sit around it: Claude, Codex, Muse, Grok and Antigravity, with one open slot for your own agent.">
</p>

<a id="install"></a>
<a id="quick-start"></a>

## ⚡ Quickstart (30 seconds)

Requires Python 3.10+ on macOS, Linux, or Windows.

```bash
python -m pip install "memoket-kite[mcp]"
kite setup
```

`kite setup` detects and connects up to **14 local agents** over MCP—**Claude Code, Codex, Cursor, GitHub Copilot, OpenCode, Gemini CLI, Antigravity, Zed, Kiro, Amp, Goose, Devin Desktop, Cline, and Claude Desktop**—backed by one local SQLite store. No vector database required.

After setup:
1. Restart the connected agents (in Codex, review and trust KITE's hook in hook settings).
2. Ask one agent to save a project decision, then open the same project in another agent and recall it.
3. Run `kite receipts` to audit every completed memory read without exposing note text.

> **Switching between Claude Code and Codex?** Type `/kite codex` in Claude Code to hand off the conversation to Codex, and `/kite continue THREAD` to bring it back. See the [Handoff guide](https://github.com/memoket/memoket-kite/blob/main/docs/handoff.md).

<details>
<summary><b>Choose specific agents, or install manually</b></summary>
<br>

Connect only selected agents by name:

```bash
kite setup cursor zed
```

Supported agent names: `claude`, `codex`, `cursor`, `copilot`, `opencode`, `gemini`, `antigravity`, `zed`, `kiro`, `amp`, `goose`, `devin`, `cline`, `claude-desktop`. Run `kite setup --print` to preview steps without modifying config, or see [docs/agent-memory.md](https://github.com/memoket/memoket-kite/blob/main/docs/agent-memory.md#quick-start) for manual setup and removal.

</details>

<a id="video"></a>

### 🎬 See it in action

Watch KITE share project memory across agents, cite source lines, and hold back sensitive notes:

https://github.com/user-attachments/assets/a5c053fb-36de-4eeb-8d2d-d652792314f4

---

<a id="memory-engine"></a>
<a id="symbolic"></a>

## 🧠 Why KITE?

You explain a decision to Claude Code. An hour later you open the same project in Codex and find yourself explaining it again.

KITE turns your conversations into **[interoperable context](https://interoperable-context.org/letter)** shared across agents on your machine—without handing every agent your API keys, salary notes, or health details:

- **Symbolic, vector-free retrieval**: compiles questions into inspectable query plans over labelled facts and source Lines—deterministic rules, zero embedding drift.
- **Every answer cites its source**: `answer_with_evidence` links each fact back to the exact conversation line it came from, and `kite history` tracks superseded decisions.
- **Built-in memory governance**: runs locally with zero model calls. Refuses secrets, holds sensitive notes behind an approval card, and logs every read in `kite receipts`.

<a id="how-it-works"></a>

<details>
<summary><b>How symbolic retrieval works (fact, query plan & source citation)</b></summary>
<br>

On a call, the landlord says *"You can move in on October 1, 2026."* KITE stores the fact linked to its source Line:

```xml
<fact id="call12F1" t="2026-10-01" kind="plan" who="user"
      topics="home" event="move_in" src="call12L7">
  The user can move into the new apartment on 1 October 2026.
</fact>
<line id="call12L7" who="landlord">You can move in on October 1, 2026.</line>
```

For *"When can we move in?"*, KITE runs an inspectable plan:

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

And returns the answer with its exact source Line:

```text
Answer: October 1
Source: call12L7, "You can move in on October 1, 2026."
```

Read the paper: [Retrieval as a Decision Procedure (arXiv:2610.41521)](https://arxiv.org/abs/2610.41521).

</details>

<a id="python"></a>

<details>
<summary><b>Use the memory engine directly from Python</b></summary>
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
print(result.text)  # The user moved to Tokyo.
for fact in result.evidence:
    print(fact.content, fact.sources)
```

Using another OpenAI-compatible provider? Set `OPENAI_BASE_URL`. Full API reference in [docs/api.md](https://github.com/memoket/memoket-kite/blob/main/docs/api.md) and runnable scripts in [`examples/`](https://github.com/memoket/memoket-kite/tree/main/examples).

</details>

---

<a id="benchmarks"></a>

## 📊 Benchmarks

Both runs use `gpt-4.1-mini` across every stage (from building memory to judging answers) under the [LoCoMo protocol](https://github.com/memoket/memoket-kite/blob/main/benchmarks/locomo/protocol.py) and [LongMemEval protocol](https://github.com/memoket/memoket-kite/blob/main/benchmarks/longmemeval/protocol.py):

| Benchmark | KITE (`gpt-4.1-mini`) | Reproduce |
|---|---:|---|
| **LoCoMo** | **93.51%** | [Benchmark guide](https://github.com/memoket/memoket-kite/blob/main/benchmarks/README.md) · [Reproducibility notes](https://github.com/memoket/memoket-kite/blob/main/docs/reproducibility.md) |
| **LongMemEval-S** | **85.60%** | [Benchmark guide](https://github.com/memoket/memoket-kite/blob/main/benchmarks/README.md) · [Reproducibility notes](https://github.com/memoket/memoket-kite/blob/main/docs/reproducibility.md) |

Dataset licenses are listed in [`LICENSE-DATA.md`](https://github.com/memoket/memoket-kite/blob/main/LICENSE-DATA.md).

---

<a id="why"></a>
<a id="memory-governance"></a>

## 📜 Memory Governance at a Glance

One shared memory across agents needs one consistent policy. KITE evaluates every write and read **locally on your machine** (no model call, no network) and enforces four default outcomes:

| Outcome | Example | What another agent gets |
|---|---|---|
| **Kept out** | Recognized API key, private key, card number | Refused (or stored in system keychain as a named placeholder) |
| **Held** | `"Salary review moved to Friday"` | A card without the text until you approve access |
| **This project** | `"Use pnpm in this repo"` | Shared with agents working in the same project |
| **Anywhere** | `"Prefers short replies"` (`scope: everywhere`) | Shared across projects |

Every completed memory call leaves an auditable local receipt:

```text
$ kite receipts --last 3
TIME                  AGENT        CALL                   PROJECT       RESULT
2026-12-05T08:12:03Z  codex        recall                 a1b2c3d4e5f6  1 shared, 1 withheld
2026-12-05T08:14:40Z  cursor       remember               a1b2c3d4e5f6  1 stored, 1 already stored, 1 refused
2026-12-05T08:15:02Z  claude-code  recall (all projects)  a1b2c3d4e5f6  2 shared, 1 held
```

- **Custom policies as JSON**: extend `kite-default@0.2` in `~/.local/share/kite/policy.json` and test rules with `kite policy explain`.
- **Revisions, expiry & true forgetting**: supersede changed decisions (`kite history ID`), set end dates, or erase notes and fingerprints (`kite forget ID`).
- **Full specification**: see [`governance/README.md`](https://github.com/memoket/memoket-kite/blob/main/governance/README.md) and [`docs/agent-memory.md`](https://github.com/memoket/memoket-kite/blob/main/docs/agent-memory.md).

---

<a id="whats-inside"></a>

## 🧩 What's Inside

| Part | What it is | Where |
|---|---|---|
| **Memory engine** | Facts grouped by session, source Lines, and deterministic query plans | [`src/memoket_kite`](https://github.com/memoket/memoket-kite/tree/main/src/memoket_kite) |
| **Memory Policy 0.2** | Governance rules as data, JSON schema, and conformance suite | [`governance/`](https://github.com/memoket/memoket-kite/tree/main/governance) |
| **Shared MCP memory** | `kite mcp` server for 14 agents + `kite-memory` Agent Skill | [`docs/agent-memory.md`](https://github.com/memoket/memoket-kite/blob/main/docs/agent-memory.md) |
| **Agent plugins** | Claude Code cards & tool-output masking; Codex local notices | [`plugins/kite`](https://github.com/memoket/memoket-kite/tree/main/plugins/kite), [`plugins/kite-codex`](https://github.com/memoket/memoket-kite/tree/main/plugins/kite-codex) |
| **Agent handoff** | Carry a conversation from Claude Code to Codex and back | [`docs/handoff.md`](https://github.com/memoket/memoket-kite/blob/main/docs/handoff.md) |
| **Benchmarks** | LoCoMo and LongMemEval runners and protocols | [`benchmarks/`](https://github.com/memoket/memoket-kite/tree/main/benchmarks) |

---

<a id="memoket"></a>

## ✨ Experience KITE with Memoket

<p align="center">
  <a href="https://memoket.ai/"><img src="https://raw.githubusercontent.com/memoket/memoket-kite/main/assets/memoket-logo.png" width="100%" alt="Memoket"></a>
</p>

Explore Memoket and Gem—ask *"Didn't this client say their fiscal year ends in March?"* and jump straight back to the exact words, speaker, and date behind the answer.

<p align="center">
  <a href="https://apps.apple.com/us/app/memoket/id6758686146"><img src="https://raw.githubusercontent.com/memoket/memoket-kite/main/assets/badge-appstore.png" height="50" alt="Download on the App Store"></a>
  &nbsp;&nbsp;
  <a href="https://play.google.com/store/apps/details?id=com.ssheng.memoket"><img src="https://raw.githubusercontent.com/memoket/memoket-kite/main/assets/badge-googleplay.png" height="50" alt="Get it on Google Play"></a>
</p>

Watch the Memoket film:

https://github.com/user-attachments/assets/287022b6-2034-4239-aaae-1c1b835629d3

<p align="center">
  <a href="https://memoket.ai/pages/use-cases"><strong>See more of Memoket in action →</strong></a>
</p>

---

<a id="star"></a>

## ⭐ Stay Up to Date

If KITE is useful in your workflow, star the repo to follow releases and new agent integrations:

<p align="center">
  <img src="https://raw.githubusercontent.com/memoket/memoket-kite/main/assets/kite-star.gif" width="100%" alt="Starring KITE on GitHub">
</p>

## 🤝 Community

- 💬 [Discord](https://discord.com/invite/tFh4nur4Vn) for questions, ideas, and integration requests
- 🐛 [Issues](https://github.com/memoket/memoket-kite/issues) for bugs and feature requests
- 🔧 [Contributing guide](https://github.com/memoket/memoket-kite/blob/main/CONTRIBUTING.md) for pull requests
- 🔒 [Security policy](https://github.com/memoket/memoket-kite/blob/main/SECURITY.md) for reporting a vulnerability

## 📖 Citation

If KITE helps your research, please cite our paper:
[KITE: Retrieval as a Decision Procedure for Long-Term Conversational Memory](https://arxiv.org/abs/2610.41521).

## 📄 License

KITE by Memoket is released under the [Apache License 2.0](https://github.com/memoket/memoket-kite/blob/main/LICENSE).

<br>

<p align="center">
  <em>Like its name, KITE by Memoket stays light enough to fly, always on a line back to the truth.</em> 🪁
</p>
