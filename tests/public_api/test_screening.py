"""Local dialogue screening at the engine MCP boundary."""

import base64
import hashlib
import json

import pytest

from memoket_kite.governance.conformance import generated_key
from memoket_kite.mcp.screening import DialogueScreen


@pytest.mark.parametrize("stop", [*".!?。！？；;", "\r", "\n", "\r\n", "\u2028", "\u2029"])
def test_screen_preserves_public_clauses_and_spacing(stop):
    if stop.isspace():
        stop = "." + stop
    text = f"Ship today{stop}\tMy doctor called{stop}  OK"
    screen = DialogueScreen("team", [text])
    assert screen.field(text, "teamL1") == f"Ship today{stop}\t[held]{stop}  OK"
    assert screen.private[0].original == f"My doctor called{stop}".strip()


def test_screen_replaces_values_by_kind_at_their_source_offsets():
    text = (
        "🦁 Use ４５３９ １４８８ ０３４３ ６４６７;GB82 WEST 1234 5698 7654 32;"
        "021000021;11010519491231002X. The password is BlueCanary58;OK."
    )
    screen = DialogueScreen("team", [text])
    assert screen.field(text, "teamL1") == (
        "🦁 Use [card number];[IBAN];[routing number];[resident ID]. The password is [password];OK."
    )
    assert screen.values == 5 and not screen.private


def test_screen_handles_overlaps_and_multiline_values_before_splitting():
    key = generated_key("github", "overlap")
    body = base64.b64encode(hashlib.sha512(b"synthetic").digest()).decode()
    text = (
        f"token={key}. My doctor called.\n"
        f"-----BEGIN PRIVATE KEY-----\n{body[:48]}\n{body[48:]}\n-----END PRIVATE KEY-----\n"
        "legal winner thank year wave sausage\nworth useful legal winner thank yellow"
    )
    screen = DialogueScreen("team", [text])
    assert screen.field(text, "teamL1") == (
        "token=[secret]. [held].\n"
        "-----BEGIN PRIVATE KEY-----\n[private key]\n-----END PRIVATE KEY-----\n"
        "[seed phrase]"
    )
    assert screen.values == 3
    assert [row.original for row in screen.private] == ["My doctor called."]


def test_screen_uses_talk_classes_and_never_takes_priority(kite_home):
    kite_home.mkdir()
    classes = {
        "launch": {"tier": "ask", "words": ["violetsun"]},
        "excluded": {"tier": "never", "words": ["bluebird"]},
    }
    (kite_home / "policy.json").write_text(json.dumps({"classes": classes}), encoding="utf-8")
    text = "I want to resign. Launch violetsun; My doctor knows bluebird. Carry on."
    screen = DialogueScreen("team", [text])
    assert screen.field(text, "teamL1") == ("[held]. [held]; [removed]. Carry on.")
    assert [row.original for row in screen.private] == ["I want to resign.", "Launch violetsun;"]


def test_screen_checks_past_word_limits_and_scales_linearly(assert_linear):
    def read(text):
        return DialogueScreen("team", [text]).field(text, "teamL1")

    assert read("x" * 40_000 + " My doctor called.") == "[held]."
    prefix = "Clear. " * 500
    assert read(prefix + generated_key("github", "tail")) == prefix + "[secret]"
    for line in ("Hi; Use 4539 1488 0343 6467. ", "x" * 250, "!" * 250):
        assert_linear(read, line * 50, line * 200)


def test_screen_keeps_clause_boundaries_when_a_value_spans_a_stop():
    text = "Ship.021000021;password=BlueCanary123.My sister visits GreenCanary."
    screen = DialogueScreen("team", [text])
    visible = screen.field(text, "teamL1")
    assert "[routing number]" in visible and "[held]" in visible
    assert "GreenCanary" not in visible and "BlueCanary" not in visible
    assert "BlueCanary" not in screen.private[0].original


def test_screen_masks_a_credential_repeated_without_its_label():
    fields = [
        "Use BlueCanary123.",
        "My doctor knows BlueCanary123.",
        "The password is BlueCanary123.",
    ]
    screen = DialogueScreen("team", fields)
    assert [screen.field(text, "teamL1") for text in fields] == [
        "Use [password].",
        "[held].",
        "The password is [password].",
    ]
    assert screen.values == 3
    assert screen.private[0].original == "My doctor knows [password]."


@pytest.mark.parametrize("separator", [" ", "-"])
def test_screen_copies_linear_text_for_overlapping_seed_phrases(separator):
    class CountedText(str):
        copied = 0

        def __getitem__(self, key):
            value = super().__getitem__(key)
            if isinstance(key, slice):
                self.copied += len(value)
            return value

    phrase = "seed legal winner thank year wave sausage worth useful legal winner thank yellow"
    text = CountedText(separator.join([phrase.replace(" ", separator)] * 100))
    screen = DialogueScreen("team", [text])
    assert screen.field(text, "teamL1") == "[seed phrase]"
    assert screen.values == 1
    assert text.copied < 10 * len(text)


def test_screen_recognizes_known_values_in_normalized_codes():
    text = "My password is BlueCanary58."
    screen = DialogueScreen("team", [text])
    assert screen.contains_value("launch_bluecanary58_brief")
    assert screen.contains_value("launch_Blue\nCanary58_brief")
    assert not screen.contains_value("bluebird")


def test_screen_masks_quoted_copies_of_a_credential():
    text = 'My password is BlueCanary123. Use "BlueCanary123". My doctor uses (BlueCanary123).'
    screen = DialogueScreen("team", [text])
    visible = screen.field(text, "teamL1")
    assert visible == 'My password is [password]. Use "[password]". [held].'
    assert screen.private[0].original == "My doctor uses ([password])."
    assert screen.values == 3


@pytest.mark.parametrize(
    ("cue", "prefix", "held"),
    [
        ("My records.", "My records.", []),
        ("My medical team called.", "[held].", ["My medical team called."]),
    ],
)
def test_screen_keeps_a_product_sentence_separate_from_a_personal_cue(cue, prefix, held):
    text = f"{cue} We shipped the medical records importer. Ship today."
    screen = DialogueScreen("team", [text])
    visible = screen.field(text, "teamL1")
    assert visible == f"{prefix} We shipped the medical records importer. Ship today."
    assert [row.original for row in screen.private] == held


@pytest.mark.parametrize(
    "held",
    [
        "My doctor saw Ms.\n  Canary today.",
        "My doctor saw Ms.\n\nCanary today.",
        "My doctor saw https://example.\norg/Canary today.",
        "My daughter,\n Ms.\n Canary, arrived.",
        "My doctor\n learned about\n Canary.",
        "My doc\n  tor saw Canary today.",
    ],
)
def test_screen_preserves_complete_wrapped_sentences(held):
    text = f"{held}\n  Ship Friday."
    screen = DialogueScreen("team", [text])
    visible = screen.field(text, "teamL1")
    assert "Canary" not in visible and "Ship Friday." in visible
    assert [row.original for row in screen.private] == [held]


def test_screen_protects_repeated_wrapped_credentials():
    text = "My password is Hun\nter2!x9\nUse Hunter2!x9: once."
    screen = DialogueScreen("team", [text])
    visible = screen.field(text, "teamL1")
    assert "Hun" not in visible and "ter2" not in visible and "x9" not in visible


def test_unpunctuated_indented_continuations_stay_private():
    text = "My doctor saw\n  Canary\n  this morning"
    screen = DialogueScreen("team", [text])
    assert "Canary" not in screen.field(text, "teamL1")
    assert [row.original for row in screen.private] == [text]


@pytest.mark.parametrize("label", ["My passport no.", "My passport Nr.", "My bank account no."])
def test_screen_keeps_number_abbreviations_with_their_values(label):
    held = f"{label} ZX5473912."
    text = f"🌿 Start here. {held} Ship Tuesday."
    screen = DialogueScreen("team", [text])
    assert screen.field(text, "teamL1") == "🌿 Start here. [held]. Ship Tuesday."
    assert [row.original for row in screen.private] == [held]


def test_screen_holds_an_unassigned_value_even_with_another_hit_in_the_same_class():
    text = "My passport is valid. ZX5473912. My passport expires in May."
    screen = DialogueScreen("team", [text])
    assert screen.field(text, "teamL1") == "[held]"
    assert [row.original for row in screen.private] == [text]


def test_screen_treats_a_negative_answer_as_a_sentence_boundary():
    text = "My doctor said no. Ship Wednesday."
    screen = DialogueScreen("team", [text])
    assert screen.field(text, "teamL1") == "[held]. Ship Wednesday."


def test_screen_rejects_compact_copies_of_fullwidth_identifiers():
    text = "My passport no. ＺＸ５４７３９１２."
    screen = DialogueScreen("team", [text])
    assert screen.contains_value("reference_zx54_73912")
