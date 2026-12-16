"""Change one entry in an agent's settings file and leave everything else in it as it was."""

from __future__ import annotations

import json
import os

import pytest

from memoket_kite.agent.hosts import configfile
from memoket_kite.agent.hosts.configfile import (
    CONFLICT,
    UNCHANGED,
    ChangedMeanwhile,
    load_jsonc,
    read_text,
    set_json_entry,
    set_yaml_entry,
    write_atomically,
)

ENTRY = {"command": "/opt/kite", "args": ["mcp"]}
GOOSE = {
    "enabled": True,
    "type": "stdio",
    "cmd": "/opt/kite",
    "args": ["mcp"],
    "envs": {},
    "timeout": 300,
}
BLOCK = (
    "  kite_memory:\n"
    "    enabled: true\n"
    '    type: "stdio"\n'
    '    cmd: "/opt/kite"\n'
    '    args: ["mcp"]\n'
    "    envs: {}\n"
    "    timeout: 300\n"
)


def _goose(text: str, value: dict[str, object] = GOOSE, force: bool = False):
    return set_yaml_entry(text, "extensions", "kite_memory", value, force=force)


def _crlf(text: str) -> str:
    return text.replace("\n", "\r\n")


@pytest.mark.parametrize(
    "text",
    [
        '{\n  "theme": "One"\n}\n',
        '{\n  "mcpServers": {}\n}\n',
        '{\n  "mcpServers": {\n    "other": 1\n  }\n}\n',
        '{\n  "mcpServers": {\n    "kite_memory": {"command": "x"}\n  }\n}\n',
    ],
)
def test_a_crlf_json_file_gets_crlf_in_every_line_it_gains(text):
    new = set_json_entry(_crlf(text), "mcpServers", "kite_memory", ENTRY, force=True)
    assert new.count("\n") == new.count("\r\n") > text.count("\n")
    assert load_jsonc(new)["mcpServers"]["kite_memory"] == ENTRY


def test_a_json_file_with_mixed_line_endings_gains_plain_newlines():
    new = set_json_entry('{\r\n  "theme": "One"\n}\n', "mcpServers", "x", 1, force=False)
    assert new.count("\r\n") == 1


@pytest.mark.parametrize(
    "text",
    [
        '{\r\n  "mcp": {\r\n    // Optional\r    "calendar": {"command": ["x"]}\r\n  }\r\n}\r\n',
        '{\n  "theme": "One",\n  // servers\r  "context_servers": {}\n}\n',
        '{"theme": "One\rTwo"}',
    ],
)
def test_a_line_break_that_agents_read_differently_is_left_for_a_person(text):
    with pytest.raises(ValueError, match="read differently; edit it by hand"):
        set_json_entry(text, "mcp", "kite_memory", ENTRY, force=True)


@pytest.mark.parametrize(
    "text",
    ['{"mcpServers": {"kite_memory": {"command": "x"}, "other": 1}}'],
)
def test_a_forced_entry_that_does_not_start_its_line_is_written_on_that_line(text):
    new = set_json_entry(text, "mcpServers", "kite_memory", ENTRY, force=True)
    assert new == text.replace('{"command": "x"}', json.dumps(ENTRY))


@pytest.mark.parametrize(
    "text,expected",
    [
        (
            '{\n  "context_servers": {\n    // Offline: turn off the server below.\n'
            '    "calendar": {}\n  }\n}\n',
            '{\n  "context_servers": {\n    "kite_memory": 1,\n'
            '    // Offline: turn off the server below.\n    "calendar": {}\n  }\n}\n',
        ),
        (
            '{"context_servers": {\n  // about calendar\n/* still\n   about it */ // and more\n'
            '    "calendar": {}\n}}',
            '{"context_servers": {\n    "kite_memory": 1,\n  // about calendar\n'
            '/* still\n   about it */ // and more\n    "calendar": {}\n}}',
        ),
        (
            '{\n  "context_servers": {\n    // Servers\n\n    "calendar": {}\n  }\n}\n',
            '{\n  "context_servers": {\n    // Servers\n\n    "kite_memory": 1,\n'
            '    "calendar": {}\n  }\n}\n',
        ),
        (
            '{\n  "context_servers": {\n    // Servers\n\n    // Calendar\n'
            '    "calendar": {}\n  }\n}\n',
            '{\n  "context_servers": {\n    // Servers\n\n    "kite_memory": 1,\n'
            '    // Calendar\n    "calendar": {}\n  }\n}\n',
        ),
        (
            '{\n  "context_servers": { // Servers\n    // Calendar\n    "calendar": {}\n  }\n}\n',
            '{\n  "context_servers": { // Servers\n    "kite_memory": 1,\n'
            '    // Calendar\n    "calendar": {}\n  }\n}\n',
        ),
        (
            '{\r\n  // Font size\r\n  "buffer_font_size": 15\r\n}\r\n',
            '{\r\n  "context_servers": {\r\n    "kite_memory": 1\r\n  },\r\n'
            '  // Font size\r\n  "buffer_font_size": 15\r\n}\r\n',
        ),
    ],
)
def test_comment_lines_right_above_the_first_member_stay_with_that_member(text, expected):
    new = set_json_entry(text, "context_servers", "kite_memory", 1, force=False)
    assert new == expected
    assert set_json_entry(new, "context_servers", "kite_memory", 1, force=False) is UNCHANGED


@pytest.mark.parametrize(
    "text,expected",
    [
        ("", {"mcp": {"servers": {"kite_memory": ENTRY}}}),
        ("{}", {"mcp": {"servers": {"kite_memory": ENTRY}}}),
        ('{"mcp": {"a": 1}}', {"mcp": {"servers": {"kite_memory": ENTRY}, "a": 1}}),
        (
            '{"mcp": {"servers": {"b": 2}}, "theme": "One"}',
            {"mcp": {"servers": {"kite_memory": ENTRY, "b": 2}}, "theme": "One"},
        ),
    ],
)
def test_a_nested_container_is_created_along_its_path(text, expected):
    new = set_json_entry(text, ("mcp", "servers"), "kite_memory", ENTRY, force=False)
    assert load_jsonc(new) == expected
    assert set_json_entry(new, ("mcp", "servers"), "kite_memory", ENTRY, force=False) is UNCHANGED


def test_a_nested_container_that_is_not_an_object_is_refused():
    with pytest.raises(ValueError, match="servers"):
        set_json_entry('{"mcp": {"servers": []}}', ("mcp", "servers"), "x", 1, force=False)


def test_a_number_never_stands_in_for_a_boolean_or_a_whole_number_for_a_fraction():
    value = {"type": "local", "enabled": True, "timeout": 300}
    for stored in ('"enabled": 1, "timeout": 300', '"enabled": true, "timeout": 300.0'):
        text = f'{{"mcp": {{"kite_memory": {{"type": "local", {stored}}}}}}}'
        assert set_json_entry(text, "mcp", "kite_memory", value, force=False) is CONFLICT
        forced = load_jsonc(set_json_entry(text, "mcp", "kite_memory", value, force=True))
        assert forced["mcp"]["kite_memory"]["enabled"] is True
        assert type(forced["mcp"]["kite_memory"]["timeout"]) is int


def test_json_nested_deeper_than_the_editor_follows_is_refused_as_a_value_error():
    depth = 2000
    text = '{"rules":' + '{"a":' * depth + "true" + "}" * (depth + 1)
    with pytest.raises(ValueError, match="nests too deeply"):
        set_json_entry(text, "mcpServers", "kite_memory", ENTRY, force=False)


def test_reading_keeps_line_endings_and_a_missing_file_reads_as_empty(tmp_path):
    path = tmp_path / "settings.json"
    assert read_text(path) == ""
    path.write_bytes(b'{\r\n  "theme": "One"\r\n}\r\n')
    assert read_text(path) == '{\r\n  "theme": "One"\r\n}\r\n'


def test_a_save_made_after_setup_read_the_file_is_never_overwritten(tmp_path):
    path = tmp_path / "settings.json"
    path.write_text('{"theme": "before"}', "utf-8")
    seen = read_text(path)
    path.write_text('{"theme": "after"}', "utf-8")
    with pytest.raises(ChangedMeanwhile):
        write_atomically(path, '{"theme": "before", "a": 1}', expected=seen)
    assert path.read_text("utf-8") == '{"theme": "after"}'
    assert [p.name for p in tmp_path.iterdir()] == ["settings.json"]
    assert issubclass(ChangedMeanwhile, OSError)


def test_a_file_created_after_setup_found_none_is_never_overwritten(tmp_path):
    path = tmp_path / "mcp.json"
    seen = read_text(path)
    path.write_text("{}", "utf-8")
    with pytest.raises(ChangedMeanwhile):
        write_atomically(path, '{"a": 1}', expected=seen)
    assert path.read_text("utf-8") == "{}"


def test_a_file_created_after_the_last_check_for_it_is_never_overwritten(tmp_path, monkeypatch):
    path = tmp_path / "mcp.json"

    def check_then_agent_saves(target):
        seen = read_text(target)
        path.write_text('{"theme": "fictional-dark"}', "utf-8")
        return seen

    monkeypatch.setattr(configfile, "read_text", check_then_agent_saves)
    with pytest.raises(ChangedMeanwhile):
        write_atomically(path, '{"a": 1}', expected="")
    assert path.read_text("utf-8") == '{"theme": "fictional-dark"}'
    assert [p.name for p in tmp_path.iterdir()] == ["mcp.json"]


def test_a_new_file_is_still_written_where_hard_links_are_unsupported(tmp_path, monkeypatch):
    def unsupported(source, target):
        raise PermissionError("fictional file system without hard links")

    monkeypatch.setattr(configfile.os, "link", unsupported)
    path = tmp_path / "mcp.json"
    write_atomically(path, "{}", expected="")
    assert path.read_text("utf-8") == "{}"
    assert [p.name for p in tmp_path.iterdir()] == ["mcp.json"]


def test_a_file_nobody_else_touched_is_replaced_byte_for_byte(tmp_path):
    path = tmp_path / "settings.json"
    path.write_bytes(b"{\r\n}\r\n")
    seen = read_text(path)
    write_atomically(path, seen.replace("}", '"a": 1\r\n}'), expected=seen)
    assert path.read_bytes() == b'{\r\n"a": 1\r\n}\r\n'
    fresh = tmp_path / "new" / "settings.json"
    write_atomically(fresh, "{}", expected="")
    assert fresh.read_text("utf-8") == "{}"
    empty = tmp_path / "empty.json"
    empty.write_text("", "utf-8")
    write_atomically(empty, "{}", expected="")
    assert empty.read_text("utf-8") == "{}"


def test_staging_never_touches_a_file_already_beside_the_target(tmp_path):
    path = tmp_path / "settings.json"
    sibling = tmp_path / ".settings.json.kite-staged"
    sibling.write_text("Fictional pending note\n", "utf-8")
    write_atomically(path, "{}")
    assert path.read_text("utf-8") == "{}"
    assert sibling.read_text("utf-8") == "Fictional pending note\n"
    assert sorted(p.name for p in tmp_path.iterdir()) == [".settings.json.kite-staged", path.name]


def test_a_goose_file_with_a_byte_order_mark_keeps_it_and_its_other_extensions():
    text = "\ufeffextensions:\n  calendar:\n    enabled: true\n"
    assert _goose(text) == "\ufeffextensions:\n" + BLOCK + "  calendar:\n    enabled: true\n"


@pytest.mark.parametrize(
    "text",
    [
        '"extensions":\n  calendar:\n    enabled: true\n',
        "'extensions': {}\n",
        "---\nGOOSE_MODEL: fictional\n...\n",
        "  GOOSE_MODEL: fictional\n  extensions: {}\n",
        "{GOOSE_MODEL: fictional}\n",
        "- GOOSE_MODEL\n",
        "GOOSE_MODEL: [unfinished\n",
        'GOOSE_MODEL: "unfinished\nextensions: {}"\n',
        "extensions:\n  calendar:\n    note: 'unfinished\n  kite_memory: {}'\n",
        "GOOSE_MODEL: a: b\n",
        "extensions:\n  calendar: {}\nextensions:\n  other: {}\n",
        "extensions:\n  kite_memory: {}\n  kite_memory: {}\n",
        "extensions: &shared\n  calendar: {}\n",
        "extensions:\n- calendar\n",
        "extensions: calendar\n",
        "extensions:\n    calendar: {}\n  other: {}\n",
        '"ext\\x65nsions": {}\n',
        "extensions:\n  calendar:\n    enabled: true\n   args: []\n",
        "GOOSE_MAP:\n    a: 1\n  b: 2\nextensions: {}\n",
        "NOTES: |\n    four\n  two\nextensions: {}\n",
        "GOOSE_LIST:\n  - a\n  b: 1\n",
        "GOOSE_MODEL: m\n  extensions: {}\n",
    ],
)
def test_a_goose_file_that_cannot_be_read_with_certainty_is_left_for_a_person(text):
    with pytest.raises(ValueError, match="edit it by hand"):
        _goose(text)


@pytest.mark.parametrize(
    "text",
    [
        'extensions:\n  calendar:\n    cmd: "C:\\sample\\calendar"\n',
        'GOOSE_NOTE: "it\\\'s"\n',
        'GOOSE_NOTE: "\\x4"\n',
        'GOOSE_NOTE: "\\ud800"\n',
        'GOOSE_NOTE: "\\U00110000"\n',
        'GOOSE_ARGS: ["C:\\sample"]\n',
        'GOOSE_MAP:\n  "C:\\sample": 1\n',
    ],
)
def test_a_goose_file_with_an_escape_yaml_does_not_define_is_left_for_a_person(text):
    with pytest.raises(ValueError, match="escape YAML does not define; edit it by hand"):
        _goose(text)


@pytest.mark.parametrize(
    "text",
    [
        "GOOSE_NOTE: a long note\n  that goes on\n",
        "GOOSE_RULES:\n- name: one\n  on: true\n-\n  - nested\n",
        "GOOSE_EMPTY:\nGOOSE_URL: http://example.test/#top\n",
        "\"GOOSE_QUOTED\": 'it''s'\nGOOSE_FLOW: {a: [1, \"]\"]} # note\n",
        'GOOSE_MAP:\n  "with \\x41n escape": 1\n  plain: 2\n',
        'GOOSE_NOTE: "\\0\\a\\b\\t\\\t\\n\\v\\f\\r\\e\\ \\"\\/\\\\'
        '\\N\\_\\L\\P\\x41\\u00e9\\U0001F600"\n',
    ],
)
def test_other_valid_goose_settings_do_not_stop_the_edit(text):
    assert _goose(text) == text + "extensions:\n" + BLOCK


@pytest.mark.parametrize("key", ["kite_memory", "'kite_memory'", '"kite_memory"'])
def test_an_existing_goose_entry_is_found_in_any_spelling(key):
    text = f"extensions:\n  {key}: {{cmd: custom-command, type: stdio}}\n  calendar: {{}}\n"
    assert _goose(text) is CONFLICT
    assert _goose(text, force=True) == "extensions:\n" + BLOCK + "  calendar: {}\n"


def test_goose_comments_stay_where_they_were():
    assert _goose("extensions: {} # my extensions\n") == "extensions: # my extensions\n" + BLOCK
    text = "extensions:\n  # calendar notes\n  calendar:\n    enabled: true\n\n"
    new = _goose(text)
    assert new == "extensions:\n" + BLOCK + "  # calendar notes\n  calendar:\n    enabled: true\n\n"
    assert _goose(new) is UNCHANGED
    moved = _goose(new, {**GOOSE, "cmd": "/other"}, force=True)
    assert moved == new.replace('"/opt/kite"', '"/other"')


def test_a_deeper_comment_before_the_first_extension_stays_outside_kites_entry():
    text = "extensions:\n    # about calendar\n  calendar:\n    enabled: true\n"
    new = _goose(text)
    assert new == "extensions:\n" + BLOCK + "    # about calendar\n  calendar:\n    enabled: true\n"
    assert _goose(new) is UNCHANGED
    moved = _goose(new, {**GOOSE, "cmd": "/other"}, force=True)
    assert "    # about calendar\n" in moved and '"/other"' in moved


def test_a_comment_inside_an_existing_goose_entry_is_not_cut_through():
    text = "extensions:\n  kite_memory:\n    enabled: true\n  # note\n    cmd: x\n"
    with pytest.raises(ValueError, match="edit it by hand"):
        _goose(text, force=True)


def test_a_crlf_goose_file_gets_crlf_in_every_line_it_gains():
    text = "# model selection\r\nGOOSE_MODEL: fictional\r\n"
    new = _goose(text)
    assert new == text + _crlf("extensions:\n" + BLOCK)
    assert _goose(new) is UNCHANGED
    assert _goose(_crlf("extensions: {}\n")) == _crlf("extensions:\n" + BLOCK)
    existing = _crlf("extensions:\n  calendar: {}\n")
    assert _goose(existing) == _crlf("extensions:\n" + BLOCK + "  calendar: {}\n")


@pytest.mark.parametrize("char", ["\u2028", "\u2029", "\x85", "\r"])
def test_a_goose_file_with_other_line_breaks_is_left_for_a_person(char):
    text = f'extensions:\n  sample:\n    description: "Day one{char}Day two"\n'
    with pytest.raises(ValueError, match="edit it by hand"):
        _goose(text)


def test_a_goose_value_holding_a_line_separator_is_written_escaped():
    new = _goose("", {**GOOSE, "cmd": "/opt/a\u2028b"})
    assert '"/opt/a\\u2028b"' in new and "\u2028" not in new
    assert _goose(new, {**GOOSE, "cmd": "/opt/a\u2028b"}) is UNCHANGED


def test_tabs_matter_only_where_they_indent():
    text = (
        "# display\tsettings\n"
        "GOOSE_MODEL: fictional\t# a tab before a comment\n"
        'extensions:\n  calendar:\n    note: "a\tb"\n'
    )
    assert _goose(text) == text.replace("extensions:\n", "extensions:\n" + BLOCK)
    for indented in ("extensions:\n  calendar:\n\t  enabled: true\n", "GOOSE_MODEL: m\n\t\n"):
        with pytest.raises(ValueError, match="tabs"):
            _goose(indented)


def test_a_goose_file_as_goose_itself_writes_it_is_edited():
    text = (
        "GOOSE_PROVIDER: openai\n"
        "GOOSE_ALLOWLIST:\n- developer\n- 'memory'\n"
        "extensions:\n"
        "  developer:\n"
        "    args:\n    - --verbose\n"
        "    bundled: true\n"
        "    instructions: |-\n"
        "      Notes: it's \"open\n"
        "      \tindented with a tab\n"
        "    name: developer\n"
        "  calendar:\n  - daily\n"
        "GOOSE_MODEL: fictional\n"
    )
    new = set_yaml_entry(text, ("extensions",), "kite_memory", GOOSE, force=False)
    assert new == text.replace("extensions:\n", "extensions:\n" + BLOCK)
    assert _goose(new) is UNCHANGED


def test_text_at_the_end_of_a_goose_file_keeps_its_value():
    with pytest.raises(ValueError, match="edit it by hand"):
        _goose("NOTES: |\n  last line")
    kept = "NOTES: |+\n  last line\n\n"
    assert _goose(kept) == kept + "extensions:\n" + BLOCK
    assert _goose("GOOSE_MODEL: m") == "GOOSE_MODEL: m\nextensions:\n" + BLOCK


@pytest.mark.skipif(os.name == "nt", reason="POSIX modes")
def test_staging_keeps_the_mode_of_the_file_it_replaces(tmp_path):
    path = tmp_path / "settings.json"
    path.write_text("{}", "utf-8")
    path.chmod(0o640)
    write_atomically(path, '{"a": 1}', expected="{}")
    assert path.stat().st_mode & 0o777 == 0o640


@pytest.mark.parametrize(
    "text",
    [
        '{"file_scan_exclusions": ["build/*"], "theme": "One Dark", "file_scan_exclusions": ["dist"]}',
        '{\n  "a": {"args": ["notes/*.md"]},\n  // servers\n  "a": {"args": []}\n}\n',
    ],
)
def test_a_repeated_key_with_comment_marks_in_its_first_copy_still_gets_the_entry(text):
    new = set_json_entry(text, "context_servers", "kite_memory", 1, force=False)
    assert isinstance(new, str)
    assert load_jsonc(new)["context_servers"] == {"kite_memory": 1}
