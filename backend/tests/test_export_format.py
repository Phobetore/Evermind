"""The lines of an export file, as the browser edition writes them and an import reads them: a sample
that holds every kind and every field, read on both sides (frontend/src/data/exportFormat.test.ts),
and the page that describes them, docs/EXPORT-FORMAT.md, held to the models and to the database."""

import base64
import copy
import hashlib
import json
import re
from pathlib import Path

import pytest
from pydantic import ValidationError

from app import db
from app.models import export_format as ex
from app.models import schemas
from app.prompting import ways
from app.repositories import settings as settings_repo
from app.services import media

ROOT = Path(__file__).resolve().parents[2]
PAGE = (ROOT / "docs" / "EXPORT-FORMAT.md").read_text(encoding="utf-8")
EDITION = ROOT / "frontend" / "src" / "data" / "anna"
SAMPLE = sorted((Path(__file__).parent / "exports").glob("v1-every-field-*.evermind"))

PARTS = [[json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]
         for path in SAMPLE]
HEADERS = [part[0] for part in PARTS]
ENDS = [part[-1] for part in PARTS]
LINES = [line for part in PARTS for line in part[1:-1]]

# The tables of the page, by heading, and the model each describes.
DESCRIBED = {
    "`settings`": ex.SettingsLine,
    "A way of playing": ex.Way,
    "`image`": ex.ImageLine,
    "`persona`": ex.PersonaLine,
    "`character`": ex.CharacterLine,
    "An entry of `lore_entries`": ex.LoreEntry,
    "The `card` of a character": ex.CardFile,
    "`conversation`": ex.ConversationLine,
    "The `play_overrides` of a conversation": ex.Overrides,
    "The `memory` of a conversation": ex.Memory,
    "`message`": ex.MessageLine,
    "`fact`": ex.FactLine,
    "`summary`": ex.SummaryLine,
}


def of_kind(kind: str) -> list[dict]:
    return [line for line in LINES if line["kind"] == kind]


# Where each described object is in the sample: what its model reads, every time there is one.
FOUND = {
    **{heading: of_kind(heading.strip("`")) for heading in DESCRIBED if heading.startswith("`")},
    "A way of playing": of_kind("settings")[0]["play_styles"]["custom"],
    "An entry of `lore_entries`": [e for c in of_kind("character") for e in c["lore_entries"]],
    "The `card` of a character": [c["card"] for c in of_kind("character") if c["card"]],
    "The `play_overrides` of a conversation": [
        c["play_overrides"] for c in of_kind("conversation") if c["play_overrides"]],
    "The `memory` of a conversation": [c["memory"] for c in of_kind("conversation")],
}


def table(heading: str) -> dict[str, tuple[str, str]]:
    """The rows of the table under a heading: each field's default and where it goes, as written."""
    section = PAGE.split(f"\n### {heading}\n")[1].split("\n## ")[0].split("\n### ")[0]
    rows = [[cell.strip() for cell in re.split(r"(?<!\\)\|", line)[1:-1]]
            for line in section.splitlines() if line.startswith("| `")]
    return {row[0].strip("`"): (row[2], row[3]) for row in rows if len(row) == 4}


def refused(line: dict) -> bool:
    try:
        ex.LINE.validate_python(line)
    except ValidationError:
        return True
    return False


def at(line: dict, path: list):
    for step in path:
        line = line[step]
    return line


def test_the_sample_export_is_in_two_parts_read_whole():
    assert [path.name for path in SAMPLE] == [
        "v1-every-field-1of2.evermind", "v1-every-field-2of2.evermind"]
    for header, part in zip(HEADERS, (1, 2), strict=True):
        assert ex.Header.model_validate(header).model_dump() == header
        assert (header["format"], header["version"], header["part"]) == (
            ex.EXPORT_FORMAT, ex.EXPORT_VERSION, part)
    assert HEADERS[0] == {**HEADERS[1], "part": 1}


def test_every_line_is_read_by_the_model_of_its_kind_and_nothing_of_it_is_changed():
    for line in [*LINES, *ENDS]:
        read = ex.LINE.validate_python(line)
        assert read.kind == line["kind"]
        assert read.model_dump(mode="json", exclude_unset=True) == line
        # A line read as it comes, its JSON by pydantic, is the same line.
        assert ex.LINE.validate_json(json.dumps(line)) == read


def test_the_ends_count_the_lines_of_their_part_and_of_the_whole_export():
    assert [end["records"] for end in ENDS] == [len(part) - 2 for part in PARTS]
    assert [end["last"] for end in ENDS] == [False, True]
    assert ENDS[-1]["counts"] == {kind: len(of_kind(kind)) for kind in ex.KINDS}
    assert all(ENDS[-1]["counts"].values())


def test_every_kind_of_line_has_a_model_and_a_table():
    assert {heading.strip("`") for heading in DESCRIBED if heading.startswith("`")} == set(ex.KINDS)
    assert set(ex.Counts.model_fields) == set(ex.KINDS)


@pytest.mark.parametrize("heading", DESCRIBED)
def test_the_page_names_every_field_and_no_other(heading):
    assert set(table(heading)) == set(DESCRIBED[heading].model_fields) - {"kind"}


def defaults_told(heading: str) -> dict:
    return {field: json.loads(default.strip("`")) for field, (default, _) in table(heading).items()
            if default != "—"}


@pytest.mark.parametrize(("heading", "given"), [
    ("`settings`", settings_repo.DEFAULTS),
    ("A way of playing", ways.BUILT_IN["balanced"]),
    ("`persona`", {name: field.default for name, field in schemas.PersonaIn.model_fields.items()}),
    ("`character`", {name: field.default for name, field in schemas.CharacterIn.model_fields.items()
                     if name != "kind"}),
    ("An entry of `lore_entries`",
     {name: field.default for name, field in schemas.LoreEntryIn.model_fields.items()}),
], ids=lambda value: value if isinstance(value, str) else "")
def test_a_default_the_page_tells_is_the_one_the_server_gives(heading, given):
    told = {field: default for field, default in defaults_told(heading).items() if field in given}
    assert told and told == {field: given[field] for field in told}


@pytest.mark.parametrize("heading", DESCRIBED)
def test_the_sample_holds_every_field_away_from_its_default(heading):
    defaults = defaults_told(heading)
    at_default = [field for field, default in defaults.items()
                  if all(item.get(field, default) == default for item in FOUND[heading])]
    never = [field for field in table(heading) if not any(field in item for item in FOUND[heading])]
    assert FOUND[heading] and (at_default, never) == ([], [])


def test_the_sample_holds_each_change_of_a_built_in_way_and_each_field_of_a_reading():
    changed = of_kind("settings")[0]["play_styles"]["overrides"].values()
    assert {field for edits in changed for field in edits} == set(ex.WayEdits.model_fields)
    read = FOUND["The `card` of a character"][0]["read"]
    assert set(read) == set(ex.Reading.model_fields)
    assert all(value not in ("", [], {}, None) for value in read.values())


def test_the_sample_holds_every_mark_the_page_names_in_a_meta():
    rows = PAGE.split("| In `meta` |")[1].split("\n\n")[0]
    named = set(re.findall(r"^\| `(\w+)` \|", rows, re.MULTILINE))
    assert {"repeated", "ceiling", "cut", "interrupted", "unanswered", "truncated"} <= named
    assert {key for line in of_kind("message") for key in line["meta"]} == named


def test_what_a_reading_holds_is_what_the_page_says():
    own = {"kind", "id", "card_kind", "is_favorite", "avatar", "card", "created_at", "updated_at",
           "incomplete"}
    assert set(ex.Reading.model_fields) == (set(ex.CharacterLine.model_fields) - own) | {"kind"}


# --- What is refused.


def objects(value, path=()):
    """Every object of the sample a model reads, by the path that leads to it."""
    if isinstance(value, dict):
        if path[-1:] != ("overrides",):  # its keys are the ids of ways, not fields
            yield list(path)
        for key, inner in value.items():
            if key not in ("meta", "creator_notes_multilingual"):  # any key is theirs
                yield from objects(inner, (*path, key))
    elif isinstance(value, list):
        for n, inner in enumerate(value):
            yield from objects(inner, (*path, n))


def test_a_field_this_version_does_not_know_is_refused_wherever_it_is():
    tried = 0
    for line in [*LINES, *ENDS]:
        for path in objects(line):
            more = copy.deepcopy(line)
            at(more, path)["mood"] = "calm"
            assert refused(more), (line["kind"], path)
            tried += 1
    assert tried > 40
    with pytest.raises(ValidationError):
        ex.Header.model_validate({**HEADERS[0], "mood": "calm"})


def test_a_field_left_out_is_refused_but_where_a_way_is_adjusted():
    for line in [*LINES, *ENDS]:
        for path in objects(line):
            if "overrides" in path or path == ["play_overrides"]:
                continue
            for field in at(line, path):
                less = copy.deepcopy(line)
                del at(less, path)[field]
                assert refused(less), (line["kind"], path, field)
    for field in HEADERS[0]:
        with pytest.raises(ValidationError):
            ex.Header.model_validate({k: v for k, v in HEADERS[0].items() if k != field})


def test_an_adjusted_way_may_leave_a_field_out():
    settings, conversation = of_kind("settings")[0], of_kind("conversation")[0]
    assert not refused({**settings, "play_styles": {"overrides": {"light": {}}, "custom": []}})
    assert not refused({**conversation, "play_overrides": {"reminders": "all"}})


def test_a_kind_this_version_does_not_know_is_refused():
    assert refused({**of_kind("persona")[0], "kind": "place"})
    assert refused({k: v for k, v in of_kind("persona")[0].items() if k != "kind"})


HALF = "She smiles \ud83d"
OUT_OF_BOUNDS = [
    ("settings", ["auto_memory"], 1),
    ("settings", ["global_instructions"], None),
    ("settings", ["global_instructions"], HALF),
    ("settings", ["default_persona"], ""),
    ("settings", ["play_styles", "custom", 0, "name"], "x" * 61),
    ("settings", ["play_styles", "custom", 0, "name"], "  "),
    ("settings", ["play_styles", "custom", 0, "name"], None),
    ("settings", ["play_styles", "custom", 0, "history_limit"], None),
    ("settings", ["play_styles", "custom", 0, "reply_length"], "endless"),
    ("settings", ["play_styles", "custom", 0, "reply_room"], 0),
    ("settings", ["play_styles", "custom", 0, "max_facts"], 0),
    ("settings", ["play_styles", "custom", 0, "facts_cap"], -1),
    ("settings", ["play_styles", "custom", 0, "lore_share"], 1.5),
    ("settings", ["play_styles", "overrides", "light", "history_limit"], None),
    ("settings", ["play_styles", "overrides", "light", "history_limit"], -1),
    ("settings", ["play_styles", "overrides", "light", "max_facts"], 0),
    ("settings", ["play_styles", "overrides", "light", "name"], "Mine"),
    ("image", ["id"], "0" * 63),
    ("image", ["id"], "G" * 64),
    ("image", ["type"], "image/gif"),
    ("persona", ["id"], ""),
    ("persona", ["name"], ""),
    ("persona", ["name"], "x" * 201),
    ("persona", ["description"], HALF),
    ("persona", ["avatar"], "portrait.png"),
    ("character", ["card_kind"], "place"),
    ("character", ["name"], ""),
    ("character", ["name"], "x" * 201),
    ("character", ["nickname"], "x" * 201),
    ("character", ["tags"], ["ok", 3]),
    ("character", ["tags"], ["ok", HALF]),
    ("character", ["creator_notes_multilingual"], {"fr": HALF}),
    ("character", ["character_note_depth"], -1),
    ("character", ["character_note_depth"], 2**53),
    ("character", ["character_note_role"], "narrator"),
    ("character", ["card_rules"], 3),
    ("character", ["is_favorite"], "true"),
    ("character", ["lore_entries", 0, "selective_logic"], 4),
    ("character", ["lore_entries", 0, "position"], 8),
    ("character", ["lore_entries", 0, "depth"], -1),
    ("character", ["lore_entries", 0, "insertion_order"], 2**53),
    ("character", ["lore_entries", 0, "role"], "narrator"),
    ("character", ["lore_entries", 0, "origin"], -1),
    ("character", ["lore_entries", 1, "origin"], 1),  # the first entry's
    ("character", ["card", "text"], "{"),
    ("character", ["card", "format"], "webp"),
    ("character", ["card", "read", "kind"], "place"),
    ("character", ["card", "read", "name"], ""),
    ("conversation", ["character"], None),
    ("conversation", ["wallpaper"], "backdrop.jpg"),
    ("conversation", ["wallpaper_opacity"], 1.2),
    ("conversation", ["wallpaper_opacity"], None),
    ("conversation", ["backdrop"], "window"),
    ("conversation", ["backdrop_strength"], -0.1),
    ("conversation", ["play_overrides", "history_limit"], -1),
    ("conversation", ["play_overrides", "reply_length"], "endless"),
    ("conversation", ["play_overrides", "reminders"], "none"),
    ("conversation", ["memory", "position"], -1),
    ("message", ["role"], "system"),
    ("message", ["position"], -1),
    ("message", ["position"], "0"),
    ("message", ["variants"], []),
    ("message", ["variants"], [None]),
    ("message", ["active_index"], 3),  # the first message has three
    ("message", ["active_index"], -1),
    ("message", ["meta"], {"mode": HALF}),
    ("message", ["meta"], []),
    ("fact", ["source"], "model"),
    ("fact", ["is_pinned"], 0),
    ("fact", ["source_position"], 1.5),
    ("fact", ["earlier_corrections"], [["1", "A key."]]),
    ("fact", ["earlier_corrections"], [[1, "A key.", "more"]]),
    ("fact", ["earlier_corrections"], [[1, HALF]]),
    ("summary", ["typed"], 3),
    ("summary", ["typed"], True),
    ("summary", ["position"], 2**53),
]


@pytest.mark.parametrize(("kind", "path", "value"), OUT_OF_BOUNDS,
                         ids=[f"{kind}.{'.'.join(map(str, path))}={value!r:.20}".encode(
                             "ascii", "backslashreplace").decode() for kind, path, value in OUT_OF_BOUNDS])
def test_a_value_out_of_bounds_is_refused(kind, path, value):
    line = copy.deepcopy(of_kind(kind)[0])
    assert not refused(line)
    at(line, path[:-1])[path[-1]] = value
    assert refused(line)


@pytest.mark.parametrize("change", [
    {"last": True}, {"counts": {}}, {"part": 0}, {"records": -1},
    {"last": True, "counts": {kind: 1 for kind in ("settings", "image")}},
])
def test_an_end_out_of_bounds_is_refused(change):
    assert refused({**ENDS[0], **change})
    assert not refused(ENDS[0])


def test_the_last_end_is_the_one_that_counts():
    assert refused({k: v for k, v in ENDS[1].items() if k != "counts"})
    assert refused({**ENDS[1], "last": False})


@pytest.mark.parametrize("change", [
    {"format": "evermind"}, {"version": 0}, {"version": "1"}, {"part": 0}, {"store": ""},
    {"export": None}, {"edition": "http"},
])
def test_a_header_out_of_bounds_is_refused(change):
    with pytest.raises(ValidationError):
        ex.Header.model_validate({**HEADERS[0], **change})


# --- The bounds are those of the requests that write the same fields.


@pytest.mark.parametrize(("request_model", "line", "apart"), [
    # `kind` is `card_kind` there, `card` a model of its own, and `assist_jobs` no field of a card.
    (schemas.CharacterIn, ex.CharacterLine, {"kind", "card", "assist_jobs", "lore_entries"}),
    (schemas.CharacterIn, ex.Reading, {"card", "assist_jobs", "lore_entries"}),
    (schemas.LoreEntryIn, ex.LoreEntry, set()),
    (schemas.OriginalCardIn, ex.CardFile, {"read"}),
    (schemas.PersonaIn, ex.PersonaLine, {"is_default"}),  # named once, by the settings
    (schemas.WayIn, ex.Way, {"history_limit", "reply_length", "name"}),  # null says "unchanged"
    (schemas.PlayOverrides, ex.Overrides, set()),
], ids=lambda value: getattr(value, "__name__", ""))
def test_a_field_of_a_request_is_in_the_file_at_the_same_bounds(request_model, line, apart):
    asked = {name: (field.annotation, field.metadata)
             for name, field in request_model.model_fields.items() if name not in apart}
    held = {name: (field.annotation, field.metadata) for name, field in line.model_fields.items()}
    assert asked and {name: held.get(name) for name in asked} == asked


def test_a_fact_the_memory_wrote_is_not_held_to_what_a_person_may_type():
    long = "Tomas tells the whole night again. " * 100
    with pytest.raises(ValidationError):
        schemas.MemoryIn(content=long)
    assert not refused({**of_kind("fact")[0], "content": long})


def test_an_image_is_of_a_type_the_server_keeps_and_its_id_is_the_print_of_its_bytes():
    types = ex.ImageLine.model_fields["type"].annotation.__args__
    assert set(types) == set(media.ALLOWED_IMAGE_TYPES) == {i["type"] for i in of_kind("image")}
    for image in of_kind("image"):
        data = base64.b64decode(image["data"], validate=True)
        assert hashlib.sha256(data).hexdigest() == image["id"]
        assert media.matches_type(data, media.ALLOWED_IMAGE_TYPES[image["type"]])


# --- The print of what was imported.


def turned(value):
    """The same value, every object's keys the other way round."""
    if isinstance(value, dict):
        return {key: turned(inner) for key, inner in reversed(value.items())}
    return [turned(inner) for inner in value] if isinstance(value, list) else value


def test_a_print_does_not_depend_on_the_order_of_the_keys():
    assert json.dumps(turned(LINES)) != json.dumps(LINES)
    assert ex.print_of(turned(LINES)) == ex.print_of(LINES)
    assert ex.print_of(iter(LINES)) == ex.print_of(LINES)


def changes(value, path=()):
    """Every value at the end of a path of the sample, with another of its kind."""
    if isinstance(value, dict):
        for key, inner in value.items():
            yield from changes(inner, (*path, key))
    elif isinstance(value, list) and value:
        for n, inner in enumerate(value):
            yield from changes(inner, (*path, n))
        yield list(path), value[:-1]
    else:
        yield list(path), f"{value}." if isinstance(value, str) else not value


def test_a_print_changes_with_any_single_value_and_with_the_order_of_the_lines():
    before = ex.print_of(LINES)
    tried = 0
    for n, line in enumerate(LINES):
        for path, value in changes(line):
            other = copy.deepcopy(line)
            at(other, path[:-1])[path[-1]] = value
            assert ex.print_of([*LINES[:n], other, *LINES[n + 1:]]) != before, (line["kind"], path)
            tried += 1
    assert tried > 400
    assert ex.print_of(LINES[::-1]) != before
    assert ex.print_of(LINES[:-1]) != before


def test_a_print_is_the_one_the_page_describes():
    # The database keeps prints from one release to the next: worked out otherwise, everything
    # imported before would come again as a copy.
    canonical = '{"a":["\\u00e9",null],"b":0.25}\n{"c":1}\n'
    assert ex.print_of([{"b": 0.25, "a": ["é", None]}, {"c": 1}]) == (
        hashlib.sha256(canonical.encode("ascii")).hexdigest())


# --- The bound of a line, and the page.


def constant(source: str, name: str) -> int:
    return int(re.search(rf"\b{name} = ([\d_]+)[,;]", source)[1])


def test_the_bound_of_a_line_is_the_largest_message_the_browser_edition_can_keep():
    kv = (EDITION / "kv.ts").read_text(encoding="utf-8")
    story = (EDITION / "story.ts").read_text(encoding="utf-8")
    assert ex.VALUE_MAX == constant(kv, "MAX_VALUE")
    assert ex.MESSAGE_MAX == constant(story, "MESSAGE_MAX")
    # A version kept apart is named by its leaf, `{position on 8 digits}-{12 hex digits}`, and a
    # leaf holds what one value does.
    assert 'const versionName = (position: number) => `${String(position).padStart(8, "0")}-${kv.unique()}`;' in story
    assert "export const unique = (): string => hex(12);" in kv
    assert "const PACK_MAX = kv.MAX_VALUE;" in story
    named = json.dumps({"00000012-0123456789ab": [1]}, separators=(",", ":"))[1:-1] + ","
    emptied = '"",'
    leaves = ex.MESSAGE_MAX // len(named + emptied)
    assert ex.LINE_MAX == ex.MESSAGE_MAX + leaves * ex.VALUE_MAX
    assert f"A line holds at most {ex.LINE_MAX:,} bytes" in PAGE
    assert f"which can name up to {leaves:,} other values" in re.sub(r"\s+", " ", PAGE)


def test_the_page_tells_the_version_the_server_reads():
    assert f'{{"format":"{ex.EXPORT_FORMAT}","version":{ex.EXPORT_VERSION},' in PAGE


async def test_every_column_an_import_could_fill_is_accounted_for(client):
    """A column added later says whether it travels, or the page says what it holds after an import."""
    filled = {goes for heading in DESCRIBED for _, goes in table(heading).values()}
    said = set(re.findall(r"`(\w+\.\w+)`", " ".join(filled)))
    left = PAGE.split("## What a self-hosted Evermind fills in")[1].split("\n## ")[0]
    by_itself = set(re.findall(r"`(\w+\.\w+)`", left))
    conn = await db.connect()
    try:
        columns = {
            f"{name}.{column['name']}"
            for name in ("characters", "character_cards", "lore_entries", "personas",
                         "conversations", "messages", "memories", "memory_summaries")
            for column in await (await conn.execute(f"PRAGMA table_info({name})")).fetchall()}
    finally:
        await conn.close()
    assert said | by_itself == columns
    assert not said & by_itself
