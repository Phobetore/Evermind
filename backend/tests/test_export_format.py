"""The lines of an export file, as the browser edition writes them and an import reads them: a sample
that holds every kind and every field, read on both sides (frontend/src/data/exportFormat.test.ts),
and the page that describes them, docs/EXPORT-FORMAT.md, held to the models and to the database."""

import base64
import copy
import hashlib
import json
import math
import re
from pathlib import Path
from typing import get_args

import pytest
from pydantic import BaseModel, BeforeValidator, FailFast, ValidationError

from app import db
from app.models import export_format as ex
from app.models import schemas
from app.prompting import ways
from app.repositories import settings as settings_repo
from app.services import media

ROOT = Path(__file__).resolve().parents[2]
PAGE = (ROOT / "docs" / "EXPORT-FORMAT.md").read_text(encoding="utf-8")
SOURCES = ROOT / "frontend" / "src"
SAMPLE = sorted((Path(__file__).parent / "exports").glob("v1-every-field-*.evermind"))

# Cut at "\n" alone: splitlines() cuts at U+2028 and at U+0085 too, which a text holds as they are.
PARTS = [[json.loads(line) for line in path.read_text(encoding="utf-8").split("\n")[:-1]]
         for path in SAMPLE]
HEADERS = [part[0] for part in PARTS]
ENDS = [part[-1] for part in PARTS]
LINES = [line for part in PARTS for line in part[1:-1]]


def of_kind(kind: str) -> list[dict]:
    return [line for line in LINES if line["kind"] == kind]


SETTINGS = of_kind("settings")[0]
CARDS = [c["card"] for c in of_kind("character") if c["card"]]

# The tables of the page, by heading: the model each describes, and what it reads in the sample.
DESCRIBED = {
    "The first line": (ex.Header, HEADERS),
    "The last line": (ex.EndLine, ENDS[::-1]),
    "`settings`": (ex.SettingsLine, [SETTINGS]),
    "The `play_styles` of the settings": (ex.PlayStyles, [SETTINGS["play_styles"]]),
    "A way of playing": (ex.Way, SETTINGS["play_styles"]["custom"]),
    "`image`": (ex.ImageLine, of_kind("image")),
    "`persona`": (ex.PersonaLine, of_kind("persona")),
    "`character`": (ex.CharacterLine, of_kind("character")),
    "An entry of `lore_entries`": (
        ex.LoreEntry, [e for c in of_kind("character") for e in c["lore_entries"]]),
    "The `card` of a character": (ex.CardFile, CARDS),
    "`conversation`": (ex.ConversationLine, of_kind("conversation")),
    "The `play_overrides` of a conversation": (
        ex.Overrides, [c["play_overrides"] for c in of_kind("conversation") if c["play_overrides"]]),
    "The `memory` of a conversation": (ex.Memory, [c["memory"] for c in of_kind("conversation")]),
    "`message`": (ex.MessageLine, of_kind("message")),
    "`fact`": (ex.FactLine, of_kind("fact")),
    "`summary`": (ex.SummaryLine, of_kind("summary")),
}
# Those whose last two columns say what a field holds when never set, and where it goes.
GOING = [heading for heading in DESCRIBED if heading not in ("The first line", "The last line")]


def rows(heading: str) -> dict[str, dict[str, str]]:
    """The table under a heading: each field, by the titles of the columns."""
    section = PAGE.split(f"\n### {heading}\n")[1].split("\n## ")[0].split("\n### ")[0]
    told = section[section.index("\n| Field |") + 1:].split("\n\n")[0].splitlines()
    titles, _, *lines = [[cell.strip() for cell in line.split("|")[1:-1]] for line in told]
    return {cells[0].strip("`"): dict(zip(titles, cells, strict=True)) for cells in lines}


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
    model, _ = DESCRIBED[heading]
    assert set(rows(heading)) == set(model.model_fields) - {"kind"}


def defaults_told(heading: str) -> dict:
    return {field: json.loads(row["Default"].strip("`")) for field, row in rows(heading).items()
            if row["Default"] != "—"}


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


@pytest.mark.parametrize("heading", GOING)
def test_the_sample_holds_every_field_away_from_its_default(heading):
    _, found = DESCRIBED[heading]
    at_default = [field for field, default in defaults_told(heading).items()
                  if all(item.get(field, default) == default for item in found)]
    never = [field for field in rows(heading) if not any(field in item for item in found)]
    assert found and (at_default, never) == ([], [])


def test_the_sample_holds_each_change_of_a_built_in_way_and_each_field_of_a_reading():
    changed = SETTINGS["play_styles"]["overrides"].values()
    assert {field for edits in changed for field in edits} == set(ex.WayEdits.model_fields)
    read = CARDS[0]["read"]
    assert set(read) == set(ex.Reading.model_fields)
    assert all(value not in ("", [], {}, None) for value in read.values())


def test_the_sample_holds_a_share_at_each_end_and_line_ends_that_are_not_ours():
    way = SETTINGS["play_styles"]["custom"][1]
    branch = of_kind("conversation")[1]
    # As JSON.stringify writes them: no share of one ever reads 1.0.
    assert json.dumps([way["lore_share"], way["passage_share"]]) == "[1, 0]"
    assert json.dumps([branch["wallpaper_opacity"], branch["backdrop_strength"]]) == "[1, 0]"
    written = "".join(path.read_text(encoding="utf-8") for path in SAMPLE)
    assert "\u2028" in written and "\x85" in written


def test_the_sample_holds_two_facts_that_only_their_order_tells_apart():
    facts = [(f["conversation"], f["source_position"], f["is_pinned"], f["created_at"])
             for f in of_kind("fact") if not (f["forgotten_at"] or f["outdated_at"])]
    assert len(set(facts)) < len(facts)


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


def test_both_sides_take_the_same_values():
    """Those where the models read more than a type says, each tried there too (exportFormat.test.ts)."""
    tried = json.loads((SAMPLE[0].parent / "v1-taken.json").read_text(encoding="utf-8"))
    for case in tried:
        line = copy.deepcopy(of_kind(case["of"])[0])
        line.update(case.get("with", {}))
        if "way" in case:
            line["play_styles"]["custom"][0].update(case["way"])
        assert refused(line) is not case["taken"], case
    assert {case["taken"] for case in tried} == {True, False}


HALF = "She smiles \ud83d"
WHOLE = 2**53 - 1
DAY = "2026-11-08T19:00:00"
NO_TEXT = [3, None, [], HALF]
NO_WHOLE = [2**53, 1.5, 1.0, "1", True, float("nan")]

# What each type the page names refuses, and the ends it still takes.
TYPES: list[tuple[str, list, list]] = [
    ("text", NO_TEXT, [""]),
    ("text of 1 to 60 characters", [*NO_TEXT, "", "  ", "x" * 61], ["x", "🌊" * 60, f" {'x' * 60} "]),
    ("text of 1 to 200 characters", [*NO_TEXT, "", "x" * 201], ["x", "🌊" * 200]),
    ("text of 200 characters at most", [*NO_TEXT, "x" * 201], ["", "🌊" * 200]),
    ("text of 2 characters or more", [*NO_TEXT, "", "{"], ["{}"]),
    ("id", [*NO_TEXT, ""], ["x"]),
    ("id of an image", [*NO_TEXT, "", "portrait.png", "0" * 63, "0" * 65, "G" * 64, "A" * 64,
                        "0" * 64 + "\n", "x" + "0" * 64], ["0" * 64, "f" * 64]),
    ("date", [*NO_TEXT, "", "yesterday", DAY, f"{DAY}Z", f"{DAY}.354102", f"{DAY}+01:00",
              f"{DAY}+00:00\n", f" {DAY}+00:00", "2026-11-08", "٢٠٢٦-11-08T19:00:00+00:00",
              "2026-13-01T19:00:00+00:00", "2026-13-45T10:00:00+00:00", "2026-11-31T19:00:00+00:00",
              "2026-02-29T19:00:00+00:00", "2026-11-00T19:00:00+00:00", "2026-11-08T24:00:00+00:00",
              "2026-11-08T19:60:00+00:00", "2026-11-08T19:00:60+00:00", "0000-05-01T10:00:00+00:00"],
     [f"{DAY}+00:00", "1970-01-01T00:00:00+00:00", "2028-02-29T23:59:59+00:00",
      "0001-01-01T00:00:00+00:00", "9999-12-31T23:59:59+00:00"]),
    ("whole number", [*NO_WHOLE, None, -1], [0, WHOLE]),
    ("whole number from 1", [*NO_WHOLE, None, -1, 0], [1, WHOLE]),
    ("whole number, negative or not", [*NO_WHOLE, None, -(2**53)], [-WHOLE, 0, WHOLE]),
    ("whole number from 0 to 3", [*NO_WHOLE, None, -1, 4], [0, 3]),
    ("whole number from 0 to 7", [*NO_WHOLE, None, -1, 8], [0, 7]),
    ("number from 0 to 1", [None, -0.1, 1.1, "1", True, float("nan"), float("inf")], [0, 1, 0.5]),
    ("rank in `variants`", [*NO_WHOLE, None, -1, 99], [0]),
    ("true or false", [None, 0, 1, "true"], []),
    ("list of texts", [None, "a text", {}, [3], [HALF]], [[], [""]]),
    ("list of texts, one at the least", [None, "a text", [], [3], [HALF]], []),
    ("list of pairs of a whole number and a text", [
        None, {}, [1], [[1]], [[1, "a", "b"]], [[1, None]], [[1, HALF]], [[-1, "a"]], [[2**53, "a"]],
        [["1", "a"]], [[1.5, "a"]]], [[], [[0, ""], [WHOLE, "a"]]]),
    ("list of objects", [None, {}, "a text", [3]], []),
    ("texts by language", [None, [], {"fr": 3}, {"fr": HALF}, {HALF: "a"}], [{}, {"fr": ""}]),
    ("object", [None, [], "a text", 3], []),
]


def told_of(type_told: str) -> tuple[list, list]:
    """What a field of that type refuses, and what it takes: `type, or `null`: what it says`."""
    told = type_told.split(": ")[0]
    nullable = told.endswith(", or `null`")
    told = told.removesuffix(", or `null`")
    for name, wrong, right in TYPES:
        if name == told or (name == "id" and re.fullmatch(r"id of a (?!n )\w+", told)):
            return [v for v in wrong if v is not None or not nullable], right + [None] * nullable
    choices = [json.loads(c) if c.isdigit() else c for c in re.findall(r"`([^`]+)`", told)]
    assert re.fullmatch(r"always `[^`]+`|(`[^`]+`, )*`[^`]+` or `[^`]+`", told), (
        f"a type nobody knows: {told}")
    wrong = ["window", "", 9, [], choices[0:1], *([] if nullable else [None])]
    return wrong, choices + [None] * nullable


def models_in(annotation) -> set[type[BaseModel]]:
    """Every model a type reads, at any depth."""
    if isinstance(annotation, type) and issubclass(annotation, BaseModel):
        return {annotation}.union(
            *(models_in(field.annotation) for field in annotation.model_fields.values()))
    return set().union(*map(models_in, get_args(annotation)))


# The models no table has for itself: whose rows tell their fields.
WITHOUT_TABLE = {
    ex.Reading: (CARDS[0]["read"], lambda name: rows("`character`")[
        "card_kind" if name == "kind" else name]),
    ex.WayEdits: (SETTINGS["play_styles"]["overrides"]["balanced"],
                  lambda name: rows("A way of playing")[name]),
    ex.Counts: (ENDS[-1]["counts"], lambda name: {"Type": "whole number"}),
}
MODELS = {
    **{model: (found[0], rows(heading).get) for heading, (model, found) in DESCRIBED.items()},
    **WITHOUT_TABLE,
}
FIELDS = [(model, name) for model in MODELS for name in model.model_fields
          if name != "kind" or model is ex.Reading]


def test_every_model_a_line_is_read_by_is_held_to_the_page():
    assert models_in(ex.AnyLine) | {ex.Header} == set(MODELS)
    assert max(len(model.model_fields) for model in MODELS) == ex.FIELDS_MOST


@pytest.mark.parametrize(("model", "name"), FIELDS, ids=lambda value: getattr(value, "__name__", value))
def test_a_field_takes_what_the_page_says_and_nothing_else(model, name):
    example, row = MODELS[model]
    refuses, takes = told_of(row(name)["Type"])
    assert refuses
    for value in takes:
        model.model_validate({**example, name: value})
    for value in refuses:
        with pytest.raises(ValidationError):
            assert not model.model_validate({**example, name: value}), value


# What one field alone does not tell.
OUT_OF_BOUNDS = [
    ("settings", ["play_styles", "overrides", "light", "name"], "Mine"),
    ("settings", ["play_styles", "custom", 1, "id"], SETTINGS["play_styles"]["custom"][0]["id"]),
    ("settings", ["play_styles", "custom", 1, "id"], "light"),
    ("character", ["lore_entries", 1, "origin"], 1),  # the first entry's
    ("character", ["card", "read", "lore_entries"],
     [of_kind("character")[0]["lore_entries"][0]] * 2),
    ("message", ["active_index"], 3),  # the first message has three
    ("message", ["meta"], {"mode": HALF}),
    ("message", ["meta"], {"context": {"parts": [1, {"card": float("nan")}]}}),
    ("message", ["meta"], {"perf": {"gen_seconds": float("inf")}}),
    ("message", ["meta"], {"perf": [float("-inf")]}),
]


@pytest.mark.parametrize(("kind", "path", "value"), OUT_OF_BOUNDS, ids=[
    f"{kind}.{'.'.join(map(str, path))}-{n}" for n, (kind, path, _) in enumerate(OUT_OF_BOUNDS)])
def test_a_value_the_rest_of_its_line_rules_out_is_refused(kind, path, value):
    line = copy.deepcopy(of_kind(kind)[0])
    assert not refused(line)
    at(line, path[:-1])[path[-1]] = value
    assert refused(line)
    with pytest.raises(ValidationError):  # read as JSON too, where NaN is a word pydantic knows
        ex.LINE.validate_json(json.dumps(line))


@pytest.mark.parametrize("change", [
    {"last": True}, {"counts": {}}, {"counts": ENDS[-1]["counts"]},
    {"last": True, "counts": {kind: 1 for kind in ("settings", "image")}},
])
def test_an_end_out_of_bounds_is_refused(change):
    assert refused({**ENDS[0], **change})
    assert not refused(ENDS[0])


def test_the_last_end_is_the_one_that_counts():
    assert refused({k: v for k, v in ENDS[1].items() if k != "counts"})
    assert refused({**ENDS[1], "last": False})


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
    held = {name: (field.annotation, [bound for bound in field.metadata if not at_once(bound)])
            for name, field in line.model_fields.items()}
    assert asked and {name: held.get(name) for name in asked} == asked


def at_once(bound) -> bool:
    """How a field is refused, and not what it takes. A name made one line is what it takes: the
    file's name is cleaned as the request's is."""
    return isinstance(bound, FailFast) or (
        isinstance(bound, BeforeValidator) and bound.func is not schemas._one_line)


@pytest.mark.parametrize("model", [model for model in MODELS if model not in WITHOUT_TABLE], ids=lambda model: model.__name__)
def test_a_thing_wrong_a_thousand_times_is_refused_once(model):
    """Each refusal takes some six hundred bytes, and what is refused may take three. The fields of a line
    itself are counted before it is read by its model (importer.py)."""
    example, _ = MODELS[model]
    of_a_card = model in (ex.CharacterLine, ex.CardFile, ex.Reading, ex.LoreEntry)
    for name in (*(["more of them"] if of_a_card else []), *model.model_fields):
        held = example.get(name)
        if name == "more of them":
            wrong = {**example, **{f"no field {n}": 1 for n in range(1000)}}
        elif isinstance(held, list):
            wrong = {**example, name: [None] * 1000}
        elif isinstance(held, dict) and name in ("creator_notes_multilingual", "meta"):
            wrong = {**example, name: {f"{n}": float("nan") for n in range(1000)}}
        else:
            continue
        with pytest.raises(ValidationError) as refused_:
            model.model_validate(wrong)
        assert refused_.value.error_count() == 1, name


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


# --- What the lines of a file name of one another.


def read(lines: list[dict]) -> "ex.References":
    """Takes every line in, and closes: nothing of what they name of one another is damaged."""
    references = ex.References()
    for line in lines:
        references.read(ex.LINE.validate_python(line))
    references.close()
    return references


def changed(kind: str, n: int, **fields) -> list[dict]:
    """The lines of the sample, the n-th of a kind with other fields."""
    lines = copy.deepcopy(LINES)
    [line for line in lines if line["kind"] == kind][n].update(fields)
    return lines


def without(kind: str, n: int) -> list[dict]:
    taken = of_kind(kind)[n]
    return [line for line in LINES if line is not taken]


def test_what_the_sample_names_is_there_but_what_a_reader_may_miss():
    ids = read(LINES).ids
    assert SETTINGS["default_persona"] in ids["persona"]
    assert {c["forked_from"] for c in of_kind("conversation")} - ids["conversation"] == {
        None, of_kind("conversation")[0]["forked_from"]}  # deleted since: the only name to miss


@pytest.mark.parametrize("kind", [k for k in ex.KINDS if k != "settings"])
def test_an_id_or_a_place_used_twice_is_damage(kind):
    with pytest.raises(ValueError, match="twice"):
        read([*LINES, of_kind(kind)[0]])


def test_two_lines_of_settings_or_none_is_damage():
    with pytest.raises(ValueError, match="settings"):
        read([*LINES, SETTINGS])
    with pytest.raises(ValueError, match="settings"):
        read(without("settings", 0))


def test_two_messages_or_two_summaries_at_one_place_is_damage():
    message, summary = of_kind("message"), of_kind("summary")
    with pytest.raises(ValueError, match="twice"):
        read(changed("message", 1, position=message[0]["position"]))
    with pytest.raises(ValueError, match="twice"):
        read(changed("summary", 1, position=summary[0]["position"]))
    # The same place in another conversation is another place, and one left empty is none.
    assert read(changed("message", 1, position=40))


@pytest.mark.parametrize(("kind", "field"), [
    ("conversation", "character"), ("message", "conversation"), ("fact", "conversation"),
    ("summary", "conversation")])
def test_a_character_or_a_conversation_named_and_absent_is_damage(kind, field):
    with pytest.raises(ValueError, match="absent"):
        read(changed(kind, -1, **{field: "gone"}))


def test_a_persona_or_an_image_absent_is_no_damage():
    """What is made of them is told by the tests of what prepares an import."""
    story = of_kind("conversation")[0]
    assert story["persona"] and story["wallpaper"]
    assert read([line for line in LINES if line.get("id") not in (story["persona"], story["wallpaper"])])


def test_lines_are_taken_in_whatever_order_they_come():
    assert read(LINES[::-1]).ids == read(LINES).ids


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


@pytest.mark.parametrize("line", LINES, ids=lambda line: line["kind"])
def test_a_line_and_what_its_model_gives_back_have_one_print(line):
    assert ex.print_of([ex.LINE.validate_python(line).model_dump()]) == ex.print_of([line])
    assert ex.print_of([ex.LINE.validate_json(json.dumps(line)).model_dump(mode="json")]) == (
        ex.print_of([line]))


@pytest.mark.parametrize(("one", "other"), [(1, 1.0), (0, 0.0), (0, -0.0), (10**21, 1e21)])
def test_a_number_has_one_print_however_it_is_held(one, other):
    assert ex.print_of([{"a": [{"b": one}]}]) == ex.print_of([{"a": ({"b": other},)}])


def test_two_numbers_have_two_prints_and_true_is_no_number():
    prints = {ex.print_of([{"a": value}]) for value in (0, 1, 1.5, -1, True, False, "1", None)}
    assert len(prints) == 8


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
    assert ex.print_of([{"b": 0.25, "a": ["é", None]}, {"c": 1.0}]) == (
        hashlib.sha256(canonical.encode("ascii")).hexdigest())


# --- The bound of a line, and the page.


def constant(path: str, name: str) -> int:
    source = (SOURCES / path).read_text(encoding="utf-8")
    return math.prod(map(int, re.search(rf"\b{name} = (\d[\d_ *]*)[,;]", source)[1].split("*")))


def told(sentence: str) -> bool:
    return sentence in re.sub(r"\s+", " ", PAGE)


def test_the_longest_line_is_what_that_edition_puts_in_a_part():
    assert ex.VALUE_MAX == constant("data/anna/kv.ts", "MAX_VALUE")
    assert ex.LINE_MAX == constant("data/anna/exportFile.ts", "PART_MAX") == constant("data/exportFormat.ts", "LINE_MAX")
    assert told(f"**A line holds at most {ex.LINE_MAX:,} bytes**, {ex.LINE_MAX // 1024 ** 2} MiB")
    security = re.sub(r"\s+", " ", (ROOT / "SECURITY.md").read_text(encoding="utf-8"))
    assert f"the others, whose texts can be long, {ex.LINE_MAX // 1024 ** 2} MB, of which 1 MB outside" in security
    # What a message would need not to fit in one.
    version = constant("data/anna/story.ts", "MESSAGE_MAX")
    assert ex.LINE_MAX // version > 300 and told(f"one weighs {version:,} bytes at most, so that takes more than three hundred")


def sized(line: dict) -> tuple[int, int]:
    """How long a line is as that edition writes it, and how much of it is outside its texts."""
    text = json.dumps(line, ensure_ascii=False, separators=(",", ":"))
    return len(text.encode()), len(re.sub(r'"(?:[^"\\]|\\.)*"', "", text))


def test_no_line_that_edition_can_write_is_past_the_bounds():
    """The longest of each kind, from values that are full."""
    whole = "a" * ex.VALUE_MAX
    for line in (
            {**SETTINGS, "global_instructions": whole}, {**of_kind("image")[0], "data": whole},
            {**of_kind("persona")[0], "description": whole},
            # Its root, its memory, and a summary of before what a person wrote was kept apart: all theirs.
            {**of_kind("conversation")[0], "author_note": whole,
             "memory": {"position": 1, "summary": whole, "summary_own": whole}},
            {**of_kind("summary")[0], "summary": whole, "own": whole}):
        assert line["kind"] not in ex.OUTSIDE_MAX and sized(line)[0] < ex.PLAIN_MAX

    # A message whose every version is kept apart, as many as its root can name, with all the marks there are.
    many = 0
    while True:
        root = {"variants": [""] * (many + 1000), "away": {"00000012-0123456789ab": [*range(many + 1000)]}}
        if sized(root)[0] > constant("data/anna/story.ts", "MESSAGE_MAX"):
            break
        many += 1000
    assert many > 20_000
    each = [str(n) for n in range(many)]
    cut = {"length": "medium", "mode": "unsent", "model_id": "a model", "thought": False}
    stopped = {"model_id": "a model", "sent": "words"}
    message = {**of_kind("message")[2], "variants": ["a"] * many, "meta": {
        **of_kind("message")[2]["meta"], "interrupted": [*range(many)], "ceiling": dict.fromkeys(each, 100_000),
        "cut": dict.fromkeys(each, cut), "repeated": dict.fromkeys(each, stopped)}}
    assert sized(message)[1] < ex.OUTSIDE_MAX["message"]
    # A card: what the page says of its lorebook, twice in it.
    entry = {**of_kind("character")[0]["lore_entries"][1], "origin": 26_000, "insertion_order": 26_000}
    of_one = 2 * (sized([entry, entry])[1] - sized([entry])[1])
    assert ex.OUTSIDE_MAX["character"] // of_one > 26_000 and told("some 26,000 entries")
    # And that edition writes none that is past them: it leaves out what would need one, and says so.
    written = (SOURCES / "data/exportFormat.ts").read_text(encoding="utf-8")
    assert constant("data/exportFormat.ts", "PLAIN_MAX") == ex.PLAIN_MAX
    assert "OUTSIDE_MAX = { message: PLAIN_MAX, fact: PLAIN_MAX, character: 4 * PLAIN_MAX };" in written
    assert ex.OUTSIDE_MAX == {"message": ex.PLAIN_MAX, "fact": ex.PLAIN_MAX, "character": 4 * ex.PLAIN_MAX}
    assert told(f"{ex.PLAIN_MAX:,} bytes") and told(f"{ex.OUTSIDE_MAX['character']:,}")


def test_the_page_tells_what_bounds_a_card():
    png = (SOURCES / "lib/cards/png.ts").read_text(encoding="utf-8")
    assert "MAX_BYTES = 15 * 1024 * 1024;" in png and "INFLATE_BOUND = 4 * MAX_BYTES;" in png
    assert told("a card's file is read up to 15 MiB, and the text a PNG holds up to 60 MiB")
    assert told(f"its root holds {constant('data/anna/characters.ts', 'MAX_CARD'):,} bytes")
    assert told(f"one entry of its lorebook {constant('data/anna/characters.ts', 'MAX_LORE_SLICE'):,}")


def test_the_page_tells_the_version_the_server_reads():
    assert f'{{"format":"{ex.EXPORT_FORMAT}","version":{ex.EXPORT_VERSION},' in PAGE


async def test_every_column_an_import_could_fill_is_accounted_for(client):
    """A column added later says whether it travels, or the page says what it holds after an import."""
    filled = {row["Goes to"] for heading in GOING for row in rows(heading).values()}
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
