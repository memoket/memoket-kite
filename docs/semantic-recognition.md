# Local semantic recognition

KITE recognizes note sensitivity with deterministic rules by default. The optional Python
classifier can add `health`, `salary`, `money`, `identity`, `legal`, `family` and
`personal` when those classes have tier `ask` in the active policy. `personal` applies in
dialogue and attached memory under the default policy. KITE honors `talkOnly` and checks
each class's policy exceptions before adding a label. Deterministic credential detectors
handle `secret`. The final class set is the union of the rule labels and the added labels.
The policy engine evaluates that set using the existing rules and grants.

Python applies semantic recognition to note text and source prose on write and read, to
attached-memory facts and their supporting lines, and to conversation clauses during
governed MCP screening before model processing. Topic and entity labels use deterministic
recognition. The standalone Python memory engine follows its own library API. The Claude Code
and Codex plugin hooks use deterministic recognition. A Python memory server with semantic
recognition enabled can return policy-held cards to either host.

## Install and provision the model

Install the optional runtime in the environment that runs `kite` or `kite-mcp`.

```sh
python -m pip install 'memoket-kite[semantic]'
# For a repository checkout, use: python -m pip install -e '.[semantic]'
```

Provision the two pinned model files explicitly. Download them on a connected machine or
copy the verified files into the target environment. The example uses the MIT-licensed
[Potion base 2M release](https://huggingface.co/minishlab/potion-base-2M/tree/389b9f64be5aa4ae7a6bc6fe95ef20ce485ae5da).

```sh
kite_model_dir="$HOME/.local/share/kite/models/potion-base-2m-389b9f6"
kite_model_revision=389b9f64be5aa4ae7a6bc6fe95ef20ce485ae5da
mkdir -p "$kite_model_dir"
for kite_model_file in tokenizer.json model.safetensors; do
  curl --fail --location --silent --show-error \
    "https://huggingface.co/minishlab/potion-base-2M/resolve/$kite_model_revision/$kite_model_file" \
    --output "$kite_model_dir/$kite_model_file"
done
(
  cd "$kite_model_dir" &&
  shasum -a 256 -c <<'CHECKSUMS'
e67e803f624fb4d67dea1c730d06e1067e1b14d830e2c2202569e3ef0f70bb50  tokenizer.json
f95ffde02ad06f63ae38eb9d400038cd5ccaf8411ec3cb650c6025113f96cbb8  model.safetensors
CHECKSUMS
)
export KITE_SEMANTIC_MODEL="$kite_model_dir"
printf '%s\n' 'I can no longer cover the minimum due on what I borrowed.' | kite policy explain -
```

The files total 8,242,922 bytes. KITE verifies sizes and SHA-256 digests at load
and revalidates when the configured path or file metadata changes. Configure the same
absolute path in the processes that write and read governed memory. Restart launched
servers after changing their environment. To disable inference, unset
`KITE_SEMANTIC_MODEL` in those processes.

## Status and privacy

`kite policy explain` prints rule labels, semantic additions, the final classes, model
version when configured, and the resulting policy decisions. Use `--talk` when checking
dialogue or attached-memory prose. Explanation output includes class names, matching terms and
decision metadata. The Python `Recognition` result also exposes the availability status. A
governed MCP conversation write reports the statuses it observed when configured.

| Status | Meaning |
| --- | --- |
| `available` | The pinned model ran. It may abstain on individual inputs. |
| `disabled` | The process is using rules alone. |
| `missing_model`, `invalid_model`, `invalid_config`, `unsupported` | The process used rules alone because of local configuration, integrity, or runtime availability. |
| `timeout`, `resource_limit`, `input_limit`, `invalid_output`, `inference_failed` | The affected input used rules alone after the classifier could not complete or supply valid labels. |

Inference runs on the CPU using the verified local files. It uses fixed token and
sentence bounds, a fixed multilabel head and up to two concurrent inferences.
Deadlines bound lock waits and are checked during inference and after native work returns.
The runtime keeps one loaded model and recomputes semantic labels on retrieval. It keeps
no text, prediction, or embedding cache for user inputs. Recognition adds no content
to receipts or diagnostic logs and makes no downloads, API requests, or telemetry calls.

Fallback retains every label detected by the rules and uses the normal policy
evaluation. A note with content outside rule coverage may receive fewer labels
during fallback. Use the same configuration for readers and writers when consistent
semantic coverage matters. Semantic results are recomputed, so enabling, disabling,
or replacing a model can change how an existing note is categorized.

## Coverage and trade-offs

The default rules include English, Chinese and Japanese vocabulary. The optional model
was trained on English embeddings and its KITE classifier head uses fixed English
synthetic examples. Inference is limited to prose with enough Latin-script words and
skips common non-Latin scripts. Other Latin-script languages have unmeasured coverage.
Short inputs and domain-specific paraphrases may be missed. Static embeddings can
confuse similar wording across personal and technical contexts. Spoken credentials
are recognized with explicit credential labels and bounded sequences of English digit
words and numerals. KITE normalizes the candidate for detection and redacts its original span. Named compensation requires a recognized name, a currency amount and a pay period.

### Recognition on the evaluation fixtures

The results in this section were recorded before the rebase onto main at `55bd327`.

The public [issue #30](https://github.com/memoket/memoket-kite/issues/30) lists ten
of the reported 35 targeted examples and gives aggregates for 17 controls. This
evaluation uses the ten published cases, 25 new targeted examples and 17 new
controls. Five of the controls carry an expected class and 12 are developer notes
expected to carry none. The fixture marks the published and new cases by ID.
Compensation is labeled `salary`, borrowing and credit are `money`, permit status
is `identity`, and the role departure example is labeled `personal` in talk mode.
The supplemental set and this calibration experiment are exploratory.

| Version or candidate | Published hits | Supplemental hits | Supplemental extra labels | Positive controls | Developer controls held |
| --- | ---: | ---: | ---: | ---: | ---: |
| Upstream main `2f7108a` | 0/10 | 6/25 | 0 | 5/5 | 0/12 |
| [PR #28](https://github.com/memoket/memoket-kite/pull/28) `eb24b34` | 0/10 | 8/25 | 0 | 5/5 | 0/12 |
| Updated rules | 10/10 | 17/25 | 0 | 5/5 | 0/12 |
| Rules + compact lexical multilabel head | 10/10 | 18/25 | 1 | 5/5 | 0/12 |
| Rules + nearest static embedding examples | 10/10 | 17/25 | 0 | 5/5 | 0/12 |
| Rules + selected static embedding multilabel head | 10/10 | 21/25 | 0 | 5/5 | 0/12 |

On the same 1,026-note corpus from upstream main, the updated rules match main's
583/601 expected labels and 248 extra labels. The selected model adds three correct
labels and 18 extra labels. Five additional work notes are held, bringing the
total to 238/444. Label precision on that corpus is 70.16% with rules and 68.78%
with the selected model. PR #28 recognizes 594/601 expected labels with 29 extra
labels and holds 7/444 work notes on this snapshot. These corpus counts exclude
`secret`, in line with the corpus test.

The selected model caught supplemental paraphrases about difficulty making minimum
payments, a rejected loan, proof of birthplace and living with a spouse's parents.
It missed a malignant scan, a court-issued stay-away order, expiring immigration
papers and an indirect departure disclosure. On the corpus, several additional
labels arise from overlap between personal language and work notes about payments,
hiring or clinical systems. Leaving inference opt-in preserves the rules-only operating
point for users who prioritize precision and fast retrieval.

### CPU performance

Measured in separate local processes on an Apple M4 with 16 GB RAM and Python
3.12.15, using NumPy 2.2.6, Tokenizers 0.21.4 and Safetensors 0.6.2. Cold model
timing includes optional imports, file verification, initialization and first
classification for the shipped model. Latencies are milliseconds. Peak memory
is process RSS as measured by the OS.

| Mode | Cold model | Warm classifier p50/p95/p99 | Warm full recognition p50/p95/p99 | Notes/s | Peak recognition MiB | Model disk |
| --- | ---: | --- | --- | ---: | ---: | ---: |
| Upstream main rules | — | — | 0.071 / 0.147 / 0.261 | 10,592 | 43.2 | — |
| Updated rules | — | — | 0.081 / 0.143 / 0.162 | 9,793 | 40.9 | — |
| Rules + lexical head | 20.0 | 0.021 / 0.052 / 0.143 | 0.123 / 0.386 / 0.895 | 5,063 | 46.9 | — |
| Rules + nearest embeddings | 33.6 | 0.066 / 0.078 / 0.086 | 0.157 / 0.229 / 0.249 | 5,690 | 79.3 | 7.86 MiB |
| Rules + selected head | 73.9 | 0.067 / 0.080 / 0.089 | 0.162 / 0.231 / 0.255 | 5,559 | 79.3 | 7.86 MiB |

Warm throughput covers 30 serial passes over the 52 examples. A governed count query
across 128 locally seeded notes took 23.6 ms on the first rules-only read and
34.1 ms on the first read with the model enabled after ingestion. Warm counts took
1.96 / 2.13 / 2.27 ms p50/p95/p99 with rules and 34.79 / 40.09 / 40.18 ms with
semantic recognition. The enabled reader re-recognizes notes to account for changes
in availability. Peak memory including retrieval was 43.7 MiB with rules and
81.8 MiB with semantic recognition. These numbers describe the tested fixtures
and hardware.

From the source checkout, run the script with the same fixture files to reproduce
the analysis. It reports IDs for misses and extra labels, along with fixture hashes.

```sh
python -m benchmarks.tools.recognition --mode rules
python -m benchmarks.tools.recognition --mode lexical
python -m benchmarks.tools.recognition --mode nearest
python -m benchmarks.tools.recognition --mode semantic
KITE_TEST_SEMANTIC_MODEL="$KITE_SEMANTIC_MODEL" python -m pytest \
  tests/governance/test_semantic_recognition.py tests/agent/test_semantic_memory.py
```

Use the current fixture files for both historical comparisons. Separate worktrees
let the same script import either historical Python implementation.

```sh
git fetch https://github.com/memoket/memoket-kite.git main pull/28/head
git worktree add --detach ../kite-main-baseline 2f7108a
git worktree add --detach ../kite-pr28-baseline eb24b34
PYTHONPATH=../kite-main-baseline/src python benchmarks/tools/recognition.py --mode rules
PYTHONPATH=../kite-pr28-baseline/src python benchmarks/tools/recognition.py --mode rules
```

The fixture SHA-256 is
`ec18e30d5a320751c061c2dd797f8c314438473878b1afeb384baa7d6fe1bd5d`.
The corpus SHA-256 is
`c6bcd2154abfe6060bea06f26752ee58f68e9bef319b102ef0597c739047e084`.
