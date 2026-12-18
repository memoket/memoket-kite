"""Policy checks across attachment writes, reads and private listings."""

import re

import pytest

from memoket_kite import KiteError
from memoket_kite._durable import sidecar_folder
from memoket_kite.agent import PERSON, AgentMemory, attached_rows

from .helpers import read_receipts, write_book
from .helpers import terminal as terminal


def _write(agent):
    return agent.remember_conversation(
        [{"role": "user", "content": "Schedule a meeting."}], title=None, memory=None
    )


@pytest.mark.parametrize("existing", [False, True])
def test_topic_ancestors_hold_extracted_facts(
    tmp_path, owner, open_as, extraction_provider, existing
):
    vocab = '<topic code="work"/>'
    proposals = [{"code": "checkups", "parent": "schedule"}]
    if existing:
        vocab += '<topic code="dentist" parents="work"/><topic code="schedule" parents="dentist"/>'
    else:
        proposals[:0] = [
            {"code": "dentist", "parent": "work"},
            {"code": "schedule", "parent": "dentist"},
        ]
    book = write_book(tmp_path / "team.xml", "", vocab)
    owner.attach(book, "team", lambda _: None)
    reader = open_as("reviewer")
    assert not reader.overview()["notes"]

    def extract(prompt, **kwargs):
        line = re.search(r"^(session-\w+L1)\|", prompt, re.MULTILINE)[1]
        return {
            "proposals": proposals,
            "facts": [
                {"content": "Meet IndigoCanary on Friday.", "src": [line], "topics": ["checkups"]}
            ],
        }

    extraction_provider.side_effect = extract
    _write(open_as())
    assert "IndigoCanary" in book.read_text()
    (card,) = reader.overview()["notes"]
    assert card["action"] == "summary" and card["classes"] == ["health"]
    assert "IndigoCanary" not in str(card)


@pytest.mark.parametrize("marker", [None, '{"name":"other"}'])
def test_conversation_requires_matching_attachment_marker(
    tmp_path, owner, open_as, extraction_provider, marker
):
    book = write_book(tmp_path / "team.xml", "")
    owner.attach(book, "team", lambda _: None)
    file = sidecar_folder(book) / "attached"
    if marker is None:
        file.unlink()
    else:
        file.write_text(marker)
    before = book.read_bytes()
    with pytest.raises(KiteError):
        _write(open_as())
    extraction_provider.assert_not_called()
    assert book.read_bytes() == before


@pytest.mark.parametrize("explicit", [True, False])
def test_private_listing_uses_attachment_database(
    private_parent, demo, terminal, home, owner, explicit
):
    custom = AgentMemory(
        private_parent / "custom.sqlite3", home=home, project=demo, caller=PERSON, interactive=True
    )
    book = write_book(private_parent / "team.xml", "")
    custom.attach(book, "team", lambda _: None)
    options = ["--memory", str(custom.path), "--home", str(home)] if explicit else []
    code, _, error = terminal("memory", "private", str(book), *options)
    assert code == 0, error
    assert read_receipts(custom)[-1]["op"] == "private"
    assert not read_receipts(owner)


def test_conversation_reuses_warm_attachment_recognition(
    tmp_path, owner, open_as, extraction_provider, monkeypatch, write_policy
):
    facts = "".join(f'<fact id="F{i}">Project note {i}.</fact>' for i in range(200))
    book = write_book(tmp_path / "team.xml", facts)
    owner.attach(book, "team", lambda _: None)
    agent = open_as()
    assert agent.overview()["attached"]["attached"][0]["notes"] == 200
    recognized = []
    original = attached_rows.recognize

    def record(text, *args, **kwargs):
        if text.startswith("Project note "):
            recognized.append(text)
        return original(text, *args, **kwargs)

    monkeypatch.setattr(attached_rows, "recognize", record)
    _write(agent)
    _write(agent)
    assert not recognized
    write_policy({"classes": {"projects": {"tier": "ask", "words": ["Project"]}}})
    _write(agent)
    assert len(recognized) == 200


def test_write_rules_apply_to_existing_topic_ancestors(
    tmp_path, owner, open_as, extraction_provider, write_policy
):
    rule = {"id": "decline-health", "if": {"class": "health"}, "then": "refuse"}
    write_policy({"rules": {"write": [rule]}})
    vocab = '<topic code="dentist"/><topic code="checkups" parents="dentist"/>'
    book = write_book(tmp_path / "team.xml", "", vocab)
    owner.attach(book, "team", lambda _: None)

    def extract(prompt, **kwargs):
        line = re.search(r"^(session-\w+L1)\|", prompt, re.MULTILINE)[1]
        return {
            "facts": [
                {"content": "Reserve LakeCanary for Friday.", "src": [line], "topics": ["checkups"]}
            ]
        }

    extraction_provider.side_effect = extract
    _write(open_as())
    assert "LakeCanary" not in book.read_text()
    assert read_receipts(owner)[-1]["refused"] == 1


@pytest.mark.parametrize("field", ["content", "time", "title", "role"])
def test_held_number_copies_stay_out_of_dialogue_and_extracted_facts(
    tmp_path, owner, open_as, extraction_provider, field
):
    book = write_book(tmp_path / "team.xml", "", '<topic code="work"/>')
    owner.attach(book, "team", lambda _: None)
    number = "ZX5473912"
    held = f"My passport no. {number}."
    messages = [{"role": "user", "content": "Project update."}]
    if field != "title":
        messages[0][field] = held
    messages.append({"role": "user", "content": f"Reference {number}.", "time": number})

    def extract(prompt, **kwargs):
        line, body = re.search(r"^(session-\w+L1)\|[^|]+\|[^|]*\|(.*)", prompt, re.M).groups()
        return {
            "proposals": [{"code": number, "parent": "work"}],
            "facts": [
                {"content": body, "src": [line]},
                {"content": "Check the index.", "topics": [number], "src": [line]},
                {"content": "Check the directory.", "entities": [number], "src": [line]},
                {"content": "Check the location.", "facets": {"place": [number]}, "src": [line]},
                {"content": "Check the lead.", "who": number, "src": [line]},
            ],
        }

    extraction_provider.side_effect = extract
    result = open_as().remember_conversation(
        messages, title=held if field == "title" else None, memory="team"
    )
    surfaces = (
        extraction_provider.call_args.args[0],
        book.read_text(),
        owner.receipts_path.read_text(),
        repr(result),
        repr(open_as("reviewer").overview()),
    )
    for surface in surfaces:
        assert number.casefold() not in surface.casefold()


@pytest.mark.parametrize(
    ("reference", "vocab"),
    [
        ("topics", '<topic code="orchidcanary"/><topic code="item" parents="orchidcanary"/>'),
        ("topics", '<topic code="orchidcanary"><alias>item</alias></topic>'),
        ("entities", '<entity code="orchidcanary" name="Orchid"><alias>item</alias></entity>'),
    ],
)
def test_held_fact_hides_resolved_symbols_and_ancestors(
    tmp_path, owner, open_as, extraction_provider, reference, vocab
):
    fact = f'<fact id="held" {reference}="item">My doctor visited.</fact>'
    book = write_book(tmp_path / "team.xml", fact, vocab + '<topic code="planning"/>')
    owner.attach(book, "team", lambda _: None)
    reader = open_as("reviewer")
    assert reader.overview()["notes"][0]["action"] == "summary"
    _write(open_as())
    prompt = extraction_provider.call_args.args[0].casefold()
    assert "planning" in prompt
    assert "orchidcanary" not in prompt


@pytest.mark.parametrize(
    ("reference", "vocab"),
    [
        ('topics="item"', '<topic code="item"><alias>orchidcanary</alias></topic>'),
        ('entities="item"', '<entity code="orchidcanary"><alias>item</alias></entity>'),
    ],
)
def test_held_vocabulary_labels_govern_attached_reads(
    tmp_path, owner, open_as, extraction_provider, write_policy, reference, vocab
):
    write_policy({"classes": {"protected": {"tier": "ask", "words": ["orchidcanary"]}}})
    fact = f'<fact id="held" {reference}>Review the schedule.</fact>'
    book = write_book(tmp_path / "team.xml", fact, vocab)
    owner.attach(book, "team", lambda _: None)
    (card,) = open_as("reviewer").overview()["notes"]
    assert card["action"] == "summary" and card["classes"] == ["protected"]
    _write(open_as())
    prompt = extraction_provider.call_args.args[0].casefold()
    assert "orchidcanary" not in prompt and "known topics: item" not in prompt


def test_held_labels_cannot_reappear_in_an_unrelated_write(
    tmp_path, owner, open_as, extraction_provider
):
    vocab = '<entity code="ferncanary"><alias>birchcanary</alias></entity>'
    fact = '<fact id="held" entities="birchcanary">My doctor visited.</fact>'
    book = write_book(tmp_path / "team.xml", fact, vocab)
    owner.attach(book, "team", lambda _: None)

    def extract(prompt, **kwargs):
        line = re.search(r"^(session-\w+L1)\|", prompt, re.M)[1]
        return {
            "facts": [
                {"content": "Review the list.", "entities": ["birchcanary"], "src": [line]},
                {"content": "Review FernCanary.", "src": [line]},
                {"content": "Ship Friday.", "src": [line]},
            ]
        }

    extraction_provider.side_effect = extract
    messages = [{"role": "user", "time": "FernCanary", "content": "Ask BirchCanary."}]
    open_as().remember_conversation(messages, title=None, memory=None)
    prompt = extraction_provider.call_args.args[0].casefold()
    assert "canary" not in prompt
    public = repr(open_as("reviewer").overview()).casefold()
    assert "canary" not in public and "ship friday." in public
    assert "canary" not in book.read_text().split("</session>")[1].casefold()


def test_held_dialogue_screens_matching_vocabulary(tmp_path, owner, open_as, extraction_provider):
    vocab = '<topic code="fircanary"/><entity code="sprucecanary"/><topic code="planning"/>'
    book = write_book(tmp_path / "team.xml", "", vocab)
    owner.attach(book, "team", lambda _: None)
    messages = [{"role": "user", "content": "My doctor recommended FirCanary. Ship Friday."}]
    open_as().remember_conversation(messages, title="SpruceCanary", memory=None)
    prompt = extraction_provider.call_args.args[0].casefold()
    assert "canary" not in prompt
    assert "planning" in prompt and "ship friday." in prompt


def test_new_symbols_cannot_copy_private_metadata_or_held_words(
    tmp_path, owner, open_as, extraction_provider
):
    book = write_book(tmp_path / "team.xml", "", '<topic code="work"/>')
    owner.attach(book, "team", lambda _: None)

    def extract(prompt, **kwargs):
        line = re.search(r"^(session-\w+L1)\|", prompt, re.M)[1]
        return {
            "proposals": [{"code": "sprucecanary", "parent": "work"}],
            "facts": [
                {"content": "Review options.", "entities": ["fircanary"], "src": [line]},
                {"content": "Check dates.", "topics": ["sprucecanary"], "src": [line]},
                {"content": "Ship Friday.", "src": [line]},
            ],
        }

    extraction_provider.side_effect = extract
    messages = [
        {"role": "user", "content": "My doctor recommended FirCanary."},
        {"role": "user", "content": "Review SpruceCanary.", "time": "SpruceCanary"},
    ]
    open_as().remember_conversation(messages, title="SpruceCanary", memory=None)
    assert "canary" not in extraction_provider.call_args.args[0].casefold()
    visible = book.read_text() + repr(open_as("reviewer").overview())
    assert "canary" not in visible.casefold() and "Ship Friday." in visible


@pytest.mark.parametrize("tier", ["ask", "never"])
def test_protected_aliases_screen_all_inputs_before_extraction(
    tmp_path, owner, open_as, extraction_provider, write_policy, tier
):
    write_policy({"classes": {"hidden": {"tier": tier, "words": ["orchid"]}}})
    vocab = (
        '<topic code="rose_canary"><alias>orchid</alias></topic>'
        '<entity code="tealcanary"><alias>orchid</alias></entity>'
    )
    book = write_book(tmp_path / "team.xml", "", vocab)
    owner.attach(book, "team", lambda _: None)

    def extract(prompt, **kwargs):
        line = re.search(r"^(session-\w+L1)\|", prompt, re.M)[1]
        return {
            "facts": [
                {"content": "Review the directory.", "entities": ["tealcanary"], "src": [line]},
                {"content": "Plan the route.", "topics": ["rose_canary"], "src": [line]},
                {"content": "Ask RoseCanary.", "src": [line]},
                {"content": "Ship Friday.", "src": [line]},
            ],
        }

    extraction_provider.side_effect = extract
    messages = [{"role": "user", "time": "Teal Canary", "content": "Ask RoseCanary."}]
    open_as().remember_conversation(messages, title=None, memory=None)
    prompt = extraction_provider.call_args.args[0].casefold()
    assert "canary" not in prompt
    appended = book.read_text().split("</session>")[-2].split("<session")[-1].casefold()
    assert "canary" not in appended and "ship friday." in appended
