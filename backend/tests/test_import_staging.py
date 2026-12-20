"""An import made ready beside the database (services/import_staging.py): each field of the file in its
column, what comes again and what does not, what a conversation plays here, and nothing left behind by
an import that ends before it is written."""

import asyncio
import base64
import contextlib
import copy
import errno
import gzip
import hashlib
import json
import random
import re
import shutil
import sqlite3
import threading
import time
import uuid
from pathlib import Path
from typing import Any

import pytest

from app.config import data_dir, db_path, media_dir
from app.db import init_db
from app.errors import AppError
from app.models import export_format as ex
from app.prompting import ways
from app.repositories import settings as settings_repo
from app.repositories.memories import IN_FORCE
from app.services import disk_room, importer
from app.services import import_staging as staging

from .conftest import messages_of
from .test_export_format import rows as told_by_the_page
from .test_import_reading import HEADER, LINES, SAMPLE, peak, whole, written

STORE = HEADER["store"]


@pytest.fixture(autouse=True)
async def _a_home_of_its_own(tmp_path, monkeypatch):
    monkeypatch.setenv("EVERMIND_DATA_DIR", str(tmp_path / "home"))
    await init_db()


def of_kind(kind: str, lines=LINES) -> list[dict]:
    return [line for line in lines if line["kind"] == kind]


def received(*held: bytes) -> tuple[importer.ExportReading, Path]:
    """The files as an import finds them, in a folder of its own."""
    folder = data_dir() / "imports" / uuid.uuid4().hex
    folder.mkdir(parents=True)
    paths = []
    for n, data in enumerate(held):
        paths.append(folder / f"{n}.part")
        paths[-1].write_bytes(data)
    return importer.ExportReading(paths, threading.Event()), folder


def staged(lines=LINES, labels=None) -> staging.Prepared:
    return staging.prepare(*received(whole(lines)), labels)


def held(prepared, table: str, order="rowid") -> list[dict]:
    """The rows of a staged table, in the order they are written in."""
    with contextlib.closing(sqlite3.connect(prepared.folder / staging.STAGED)) as db:
        db.row_factory = sqlite3.Row
        return [dict(row) for row in db.execute(f"SELECT * FROM {table} ORDER BY {order}")]


def here(sql: str, *given) -> list[dict]:
    """What a question to the person's database gives."""
    with contextlib.closing(sqlite3.connect(db_path())) as db:
        db.row_factory = sqlite3.Row
        return [dict(row) for row in db.execute(sql, given)]


def do(sql: str, *given) -> None:
    with contextlib.closing(sqlite3.connect(db_path())) as db:
        db.execute("PRAGMA foreign_keys = ON")
        db.execute(sql, given)
        db.commit()


def set_here(**values) -> None:
    for key, value in values.items():
        do("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", key, json.dumps(value))


def persona_here(name: str, marked: bool = False) -> None:
    do("INSERT INTO personas (id, name, is_default, created_at, updated_at) VALUES (?, ?, ?, 'a', 'a')",
       uuid.uuid4().hex, name, marked)


def local_ids(kind: str) -> dict[str, str]:
    """What each thing of a kind that came is called here, by its id in the file."""
    return {row["source_id"]: row["local_id"] for row in here("SELECT * FROM imported_ids WHERE kind = ?", kind)}


def settings_here() -> dict:
    return settings_repo.from_rows([(row["key"], row["value"]) for row in here("SELECT * FROM settings")])


def everything() -> list[str]:
    with contextlib.closing(sqlite3.connect(db_path())) as db:
        return list(db.iterdump())


def pictures_here() -> set[str]:
    return {path.name for path in media_dir().iterdir()}


def write(prepared) -> None:
    """Writes what is ready, as plainly as it can be: what is staged must need no more."""
    with contextlib.closing(sqlite3.connect(db_path(), isolation_level=None)) as db:
        db.execute("PRAGMA foreign_keys = ON")
        db.execute("ATTACH DATABASE ? AS staged", (str(prepared.folder / staging.STAGED),))
        db.execute("BEGIN IMMEDIATE")
        settings = settings_repo.from_rows(db.execute(settings_repo.STORED))
        no_persona = not db.execute("SELECT 1 FROM personas").fetchone()
        for table in staging.FILLED:
            columns = ", ".join(row[1] for row in db.execute(f"PRAGMA main.table_info({table})"))
            db.execute(f"INSERT INTO main.{table} ({columns}) SELECT {columns} FROM staged.{table} ORDER BY rowid")
        if no_persona and prepared.default_persona:
            db.execute("UPDATE personas SET is_default = 1 WHERE id = ?", (prepared.default_persona,))
        styles = settings["play_styles"]
        values = {"play_styles": {**styles, "custom": [*styles["custom"], *prepared.ways]}}
        if not settings["global_instructions"].strip() and prepared.global_instructions:
            values["global_instructions"] = prepared.global_instructions
        for key, value in values.items():
            db.execute("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", (key, json.dumps(value)))
        db.execute("INSERT OR REPLACE INTO main.imported_ids SELECT * FROM staged.imported_ids")
        db.execute("INSERT INTO imports VALUES (?, ?, ?, ?, ?, ?)", (
            prepared.folder.name, prepared.export_id, prepared.store_id, prepared.exported_at,
            f"2026-12-19T{db.execute('SELECT COUNT(*) FROM imports').fetchone()[0]:06}", '{"messages": 1}'))
        db.execute("COMMIT")
    assert staging.clear(prepared.folder)


def brought(lines=LINES, labels=None) -> staging.Prepared:
    """An import from its file to the database."""
    prepared = staged(lines, labels)
    write(prepared)
    return prepared


def changed(kind: str, n: int = 0, lines=LINES, **fields) -> list[dict]:
    """The lines, the n-th of a kind with other fields."""
    lines = copy.deepcopy(lines)
    of_kind(kind, lines)[n].update(fields)
    return lines


def moving(prepared) -> dict[str, tuple[int, int, int]]:
    """How many of each kind are new, left aside and copies."""
    return {kind: tuple(prepared.preview[kind][n] for n in ("new", "same", "copies"))
            for kind in ("characters", "personas", "conversations", "ways")}


def nothing_comes(prepared) -> bool:
    return (not any(held(prepared, table) for table in (*staging.FILLED, "imported_ids", "files", "relied"))
            and not prepared.ways and not prepared.owed)


def refusal(act) -> dict:
    with pytest.raises(AppError) as refused:
        act()
    return {"kind": refused.value.kind, **(refused.value.params or {})}


def left_by_nothing(before: set[str]) -> bool:
    """No folder of an import, and no picture that was not there."""
    folder = data_dir() / "imports"
    return not (folder.exists() and any(folder.iterdir())) and pictures_here() == before


# --- Each field, in its column.

CHARACTER, CARD = "`character`", "The `card` of a character"
ENTRY = "An entry of `lore_entries`"


def goes_to(heading: str) -> dict[str, str]:
    """The column of each field of a table of docs/EXPORT-FORMAT.md that goes to one."""
    found = {field: re.match(r"`(\w+)\.(\w+)`", row["Goes to"]) for field, row in told_by_the_page(heading).items()}
    return {field: to[2] for field, to in found.items() if to}


def kept(line: dict, heading: str, row: dict, *apart: str) -> None:
    """Every field of a line is in the column the page says, but those named by their new ids."""
    columns = goes_to(heading)
    assert len(columns) > 1
    for field, column in columns.items():
        if field in apart:
            continue
        value, stored = line[field], row[column]
        if isinstance(value, list | dict):
            stored = json.loads(stored)
        assert stored == value and (isinstance(value, bool) or type(stored) in (type(value), float)), (field, column)


def test_each_field_of_a_persona_is_in_its_column():
    prepared = staged()
    lines, rows = of_kind("persona"), held(prepared, "personas")
    for line, row in zip(lines, rows, strict=True):
        kept(line, "`persona`", row, "id", "avatar")
        assert re.fullmatch("[0-9a-f]{32}", row["id"]) and row["is_default"] == 0
        assert bool(line["avatar"]) == bool(row["avatar_path"])


def test_each_field_of_a_character_its_lorebook_and_its_file_is_in_its_column():
    prepared = staged()
    lines, rows = of_kind("character"), held(prepared, "characters")
    files, entries = held(prepared, "character_cards"), held(prepared, "lore_entries")
    for line, row in zip(lines, rows, strict=True):
        kept(line, CHARACTER, row, "id", "avatar", "lore_entries", "card")
        assert (row["avatar_path"] is None) == (line["avatar"] is None)
        assert [row[name] for name in staging.AT_DEFAULT["characters"]] == ["", "", None, 0]
        its_entries = [entry for entry in entries if entry["character_id"] == row["id"]]
        for entry, stored in zip(line["lore_entries"], its_entries, strict=True):
            kept(entry, ENTRY, stored)
        file = [file for file in files if file["character_id"] == row["id"]]
        assert len(file) == bool(line["card"])
        if line["card"]:
            kept(line["card"], CARD, file[0])
    assert len({entry["id"] for entry in entries}) == len(entries) > 1 and len(files) == 1
    assert len({entry["created_at"] for entry in entries}) == 1


def test_each_field_of_a_conversation_is_in_its_column():
    prepared = staged()
    rows = held(prepared, "conversations")
    for line, row in zip(of_kind("conversation"), rows, strict=True):
        kept(line, "`conversation`", row, "id", "character", "persona", "forked_from", "wallpaper", "play_style")
        kept(line["memory"], "The `memory` of a conversation", row)
        assert (row["model_id"], row["model_lost"], row["connection_id"], row["revision"]) == (None, None, None, 0)
        assert row["drawn_as"] == line["id"] != row["id"]
        assert bool(row["wallpaper_path"]) == bool(line["wallpaper"])


def test_each_field_of_a_message_a_fact_and_a_summary_is_in_its_column():
    prepared = staged()
    stories = {row["id"]: line["id"] for line, row in
               zip(of_kind("conversation"), held(prepared, "conversations"), strict=True)}
    for kind, table, apart in (("message", "messages", ("id", "meta")), ("fact", "memories", ("id",)),
                               ("summary", "memory_summaries", ())):
        rows = held(prepared, table)
        for line, row in zip(of_kind(kind), rows, strict=True):
            kept(line, f"`{kind}`", row, "conversation", *apart)
            assert stories[row["conversation_id"]] == line["conversation"]
            assert row.get("embedding") is None
        assert len({row.get("id", n) for n, row in enumerate(rows)}) == len(rows)


def test_a_meta_is_kept_whole_but_for_three_things():
    """What a page called the message, the names of the facts, and what the model of the edition said as
    it gave no reply."""
    prepared = staged()
    facts = {line["id"]: row["id"] for line, row in zip(of_kind("fact"), held(prepared, "memories"), strict=True)}
    named = 0
    for line, row in zip(of_kind("message"), held(prepared, "messages"), strict=True):
        expected = copy.deepcopy(line["meta"])
        expected.pop("client_id", None)
        if "context" in expected:
            # A reply of the edition says no way it was written under, and none is made up for it.
            assert "way" not in expected["context"]
            expected["context"]["fact_ids"] = [facts[name] for name in expected["context"]["fact_ids"]]
            named += 1
        if expected.get("unanswered", {}).get("kind") == "model_withheld":
            expected["unanswered"] = True
        assert json.loads(row["meta"]) == expected
    assert named


@pytest.mark.parametrize(("there", "here"), [
    (True, True), ({"kind": "branch_end"}, {"kind": "branch_end"}),
    # Told here, that one would send a person to top up an account that was asked for nothing.
    ({"kind": "model_no_credit", "message": "Not enough is left to pay for this reply."}, True),
    ({"kind": "a kind to come", "message": "Who knows."}, True), ({}, True)])
def test_a_message_still_waits_for_its_reply_and_not_why_the_last_one_never_came(there, here):
    """The AI that would answer here never refused it anything."""
    lines = changed("message", -1, meta={"mode": "ooc", "unanswered": there})
    [told] = [json.loads(row["meta"]) for row in held(staged(lines), "messages")][-1:]
    assert told == {"mode": "ooc", "unanswered": here}
    # Two exports of the same story are the same, whatever is made of them here.
    write(staged(lines))
    assert nothing_comes(staged(lines))


def test_each_way_of_the_person_s_own_comes_whole():
    settings = of_kind("settings")[0]
    prepared = staged(labels={"balanced": "  Équilibré (Anna) "})
    own = settings["play_styles"]["custom"]
    assert [{**way, "id": 0} for way in prepared.ways[:2]] == [{**way, "id": 0} for way in own]
    # The built-in one a conversation plays, with what was changed of it; the other, nobody plays.
    changed = settings["play_styles"]["overrides"]["balanced"]
    assert [{**way, "id": 0} for way in prepared.ways[2:]] == [{"id": 0, "name": "Équilibré (Anna)", **changed}]
    assert len({way["id"] for way in prepared.ways} - {way["id"] for way in own}) == 3
    assert prepared.global_instructions == settings["global_instructions"]


def test_every_column_is_filled_or_said_to_be_left_at_its_default():
    """A column a later migration adds holds nothing of an import until someone says what."""
    assert list(staging.FILLED) == ["characters", "character_cards", "lore_entries", "personas",
                                    "conversations", "messages", "memories", "memory_summaries"]
    for table, filled in staging.FILLED.items():
        left = staging.AT_DEFAULT.get(table, ())
        columns = [row["name"] for row in here(f"PRAGMA table_info({table})")]
        assert sorted((*filled, *left)) == sorted(columns), table


def test_a_column_added_since_takes_the_default_of_the_database():
    do("ALTER TABLE memories ADD COLUMN weight INTEGER NOT NULL DEFAULT 7")
    do("ALTER TABLE memories ADD COLUMN mood TEXT NOT NULL DEFAULT 'calm'")
    brought()
    assert {(row["weight"], row["mood"]) for row in here("SELECT * FROM memories")} == {(7, "calm")}


def test_nothing_of_the_database_moves_while_an_import_is_made_ready():
    brought()
    before = everything()
    prepared = staged(changed("persona", name="Irene"))
    assert moving(prepared)["personas"] == (0, 1, 1)
    assert everything() == before


def test_a_file_of_two_parts_is_staged_as_one_of_one():
    def told(prepared):
        ids = {}
        tables = [held(prepared, table) for table in staging.FILLED]
        for row in (row for table in tables for row in table):
            for name in ("id", "character_id", "conversation_id", "persona_id"):
                if row.get(name):
                    row[name] = ids.setdefault(row[name], len(ids))
            for name in ("meta", "avatar_path", "wallpaper_path", "forked_from", "play_style"):
                row.pop(name, None)
        for entry in tables[list(staging.FILLED).index("lore_entries")]:
            # The moment of the import, and there are two.
            del entry["created_at"], entry["updated_at"]
        return tables

    both = staging.prepare(*received(*map(gzip.compress, SAMPLE[::-1])))
    assert told(both) == told(staged())


def test_the_lines_come_in_whatever_order():
    """Only the facts of a conversation, and the entries of a lorebook, are in an order of their own."""
    def told(lines):
        prepared = staged(lines)
        names = {row["id"]: row["title"] or "untitled" for row in held(prepared, "conversations")}
        facts = {row["id"]: row["content"] for row in held(prepared, "memories")}
        return (moving(prepared), prepared.preview["facts"],
                sorted((row["title"], row["memory_position"], names.get(row["forked_from"], row["forked_from"]))
                       for row in held(prepared, "conversations")),
                sorted((names[row["conversation_id"]], row["position"], row["variants"],
                        [facts[name] for name in json.loads(row["meta"]).get("context", {}).get("fact_ids", [])])
                       for row in held(prepared, "messages")),
                [(names[row["conversation_id"]], row["content"]) for row in held(prepared, "memories")])

    dice, expected = random.Random(6), told(LINES)
    for _ in range(12):
        places = list(range(len(LINES)))
        dice.shuffle(places)
        facts = iter(of_kind("fact"))
        # Those of the facts take them in the order they had.
        lines = [next(facts) if LINES[n]["kind"] == "fact" else LINES[n] for n in places]
        assert told(lines) == expected


# --- What a line names that is not in the file.


def test_a_fact_that_is_not_there_is_named_no_more():
    fact = of_kind("fact")[0]
    others = [line["id"] for line in of_kind("fact") if line["conversation"] != fact["conversation"]]
    lines = copy.deepcopy(LINES)
    for line in of_kind("message", lines):
        if "context" in line["meta"]:
            line["meta"]["context"]["fact_ids"] = ["gone", fact["id"], 3, None, ["x"], others[0]]
    prepared = staged(lines)
    metas = [json.loads(row["meta"]) for row in held(prepared, "messages")]
    told = [meta["context"]["fact_ids"] for meta in metas if "context" in meta]
    mine = held(prepared, "memories")[0]["id"]
    assert told and all(names == [mine] for names in told)


def test_the_facts_of_a_conversation_are_read_once_however_its_messages_come(monkeypatch):
    reply, fact = of_kind("message")[2], of_kind("fact")[0]
    lines, asked = [*LINES], []
    for n in range(40):
        of = {"conversation": ("id-24", "id-29")[n % 2]}
        lines += ({**fact, **of, "id": f"f-{n}", "content": f"Fact {n}."},
                  {**reply, **of, "id": f"m-{n}", "position": 9 + n, "meta": {"context": {"fact_ids": [f"f-{n}", f"f-{n - 1}"]}}})
    files, connect = received(whole(lines)), sqlite3.connect

    def traced(path, *given, **more):
        db = connect(path, *given, **more)
        db.set_trace_callback(asked.append)
        return db

    with monkeypatch.context() as patched:
        patched.setattr(sqlite3, "connect", traced)
        prepared = staging.prepare(*files)
    assert sum("FROM facts" in question for question in asked) == 3  # and the one of the sample
    facts = {row["id"]: row["content"] for row in held(prepared, "memories")}
    for row in held(prepared, "messages")[-40:]:
        # Its own, and not the one before, which is of the other conversation.
        assert [facts[name] for name in json.loads(row["meta"])["context"]["fact_ids"]] == [f"Fact {row['position'] - 9}."]


@pytest.mark.parametrize("context", [None, 3, [], {"fact_ids": None}, {"fact_ids": "id-14"}, {"fact_ids": {}}])
def test_a_context_that_is_none_of_ours_stays_as_it_is(context):
    prepared = staged(changed("message", 2, meta={"context": context, "perf": [1.5]}))
    assert json.loads(held(prepared, "messages")[2]["meta"]) == {"context": context, "perf": [1.5]}


def test_the_bytes_of_a_picture_are_those_the_reading_checked(monkeypatch):
    read_out, bytes_of = [], importer.image_bytes
    monkeypatch.setattr(importer, "image_bytes", lambda image: read_out.append(image.id) or bytes_of(image))
    monkeypatch.setattr(staging, "image_bytes", importer.image_bytes, raising=False)
    staged()
    assert len(read_out) == len(of_kind("image")) == len(pictures_here())


def test_a_picture_that_is_not_there_is_none_and_is_counted():
    lines = [line for line in LINES if line["kind"] != "image"]
    prepared = staged(lines)
    assert {row["avatar_path"] for table in ("personas", "characters") for row in held(prepared, table)} == {None}
    # As when a picture is taken away: the portrait again, at the strength of the device.
    assert {(row["wallpaper_path"], row["backdrop"], row["backdrop_strength"])
            for row in held(prepared, "conversations")} == {("", "auto", None)}
    assert (prepared.preview["images"], prepared.preview["images_missing"]) == (0, 4)
    assert pictures_here() == set()


def test_a_backdrop_with_no_picture_is_the_portrait():
    """`image` beside `null` is what the edition writes of a picture its storage has lost."""
    lines = changed("conversation", wallpaper=None, backdrop="image", backdrop_strength=0.6)
    row = held(staged(lines), "conversations")[0]
    assert (row["wallpaper_path"], row["backdrop"], row["backdrop_strength"]) == ("", "auto", None)
    row = held(staged(changed("conversation", wallpaper=None, backdrop="none")), "conversations")[0]
    assert row["backdrop"] == "none"


def personas_of(prepared) -> list[str | None]:
    """By the names in the file, whom each conversation is played as."""
    names = {row["id"]: row["name"] for row in held(prepared, "personas")}
    return [names.get(row["persona_id"], row["persona_id"]) for row in held(prepared, "conversations")]


def test_a_conversation_without_a_persona_plays_the_default_one_of_its_edition():
    persona_here("Alex", marked=True)
    prepared = staged()
    assert personas_of(prepared) == ["Tomas", "Tomas", "Tomas"]
    assert prepared.preview["played_as"] is None
    # One whose persona is gone played the default one too.
    assert personas_of(staged(changed("conversation", persona="gone"))) == ["Tomas"] * 3


@pytest.mark.parametrize("default", [None, "gone"])
def test_one_with_no_default_there_plays_the_one_marked_here_and_the_preview_counts_them(default):
    lines = changed("settings", default_persona=default)
    assert staged(lines).preview["played_as"] is None  # nobody is marked here: they play nobody, as there
    persona_here("Iris")
    assert staged(lines).preview["played_as"] is None
    persona_here("Alex\n" * 99, marked=True)
    prepared = staged(lines)
    assert personas_of(prepared) == ["Tomas", None, None]
    told = prepared.preview["played_as"]
    assert told["conversations"] == 2 and told["persona"].startswith("Alex Alex") and len(told["persona"]) <= 80


def test_of_two_marked_here_the_first_made_is_the_one_they_play():
    """As for every conversation here (personas.get_default)."""
    for name, made in (("Later", "2026-02-01"), ("First", "2026-01-01"), ("Last", "2026-03-01")):
        do("INSERT INTO personas (id, name, is_default, created_at, updated_at) VALUES (?, ?, 1, ?, ?)", name, name, made, made)
    assert staged(changed("settings", default_persona=None)).preview["played_as"]["persona"] == "First"


def test_a_branch_names_the_conversation_it_came_from_by_what_it_is_called_here():
    first, second, _ = (line["id"] for line in of_kind("conversation"))
    lines = changed("conversation", 2, forked_from=second)
    rows = held(staged(lines), "conversations")
    # Not in the file, and never imported: kept as it was written.
    written_so = of_kind("conversation")[0]["forked_from"]
    assert [row["forked_from"] for row in rows] == [written_so, rows[0]["id"], rows[1]["id"]]
    brought(LINES)
    local = local_ids("conversation")
    prepared = staged(changed("conversation", 1, title="Another night"))
    assert [row["forked_from"] for row in held(prepared, "conversations")] == [local[first]]
    # Come in an earlier import, and deleted there since: by the id it had here.
    others = [line for line in changed("conversation", 2, forked_from=first)
              if first not in (line.get("id"), line.get("conversation"))]
    assert [row["forked_from"] for row in held(staged(others), "conversations")] == [local[first]]


def test_a_branch_of_itself_is_a_branch_of_nothing():
    itself = of_kind("conversation")[0]["id"]
    for _ in range(2):
        prepared = staged(changed("conversation", forked_from=itself, title=uuid.uuid4().hex))
        assert held(prepared, "conversations")[0]["forked_from"] is None
        write(prepared)


# --- What a conversation plays.


def fields(way: dict) -> dict:
    return {name: way[name] for name in ways.FIELDS}


def played_here() -> list[dict]:
    """The nine fields of the way each conversation written here plays, in the order they came."""
    # One whose way is not here would play Maximum.
    settings = {**settings_here(), "default_play_style": "maximum"}
    return [fields(ways.way_for({"play_style": row["play_style"]}, settings))
            for row in here("SELECT play_style FROM conversations ORDER BY rowid")]


def played_there(lines) -> list[dict]:
    settings = of_kind("settings", lines)[0]
    return [fields(ways.way_of(settings["play_styles"], line["play_style"], settings["default_play_style"]))
            for line in of_kind("conversation", lines)]


def playing(*way_ids, **settings) -> list[dict]:
    """The sample, its conversations playing these ways."""
    lines = changed("settings", **settings) if settings else copy.deepcopy(LINES)
    for line, way_id in zip(of_kind("conversation", lines), way_ids, strict=False):
        line["play_style"] = way_id
    return lines


@pytest.mark.parametrize("overrides_here", [
    {}, {"balanced": {"history_limit": 5}}, {"light": {"reply_room": 99}, "immersive": {"lore_share": 0.5}}])
@pytest.mark.parametrize("of", [
    ("id-3", "balanced", "light"), ("gone", "id-4", "immersive"), ("gone", "maximum", "gone")])
@pytest.mark.parametrize("offered", ["id-3", "balanced", "light", "gone too"])
def test_a_conversation_plays_here_what_it_played_there(overrides_here, of, offered):
    """Whatever was changed of the built-in ways, there or here."""
    mine = {"id": "own", "name": "Mine", **ways.BUILT_IN["light"]}
    set_here(play_styles={"overrides": overrides_here, "custom": [mine]})
    before = settings_here()
    lines = playing(*of, default_play_style=offered)
    brought(lines)
    assert played_here() == played_there(lines)
    after = settings_here()
    assert after["play_styles"]["overrides"] == overrides_here
    assert after["play_styles"]["custom"][:1] == before["play_styles"]["custom"]
    assert after["default_play_style"] == before["default_play_style"]


def test_a_built_in_way_comes_only_when_it_is_played_and_plays_otherwise_here():
    overrides = of_kind("settings")[0]["play_styles"]["overrides"]

    def coming(lines) -> list[str]:
        return [way["name"] for way in staged(lines).ways[2:]]

    assert coming(playing("id-3", "id-3", "id-3")) == []
    assert coming(playing("immersive", "maximum", "id-3")) == []
    assert coming(playing("balanced", "light", "balanced")) == ["Balanced (Anna)", "Light (Anna)"]
    set_here(play_styles={"overrides": overrides, "custom": []})  # changed the same way here
    assert coming(playing("balanced", "light", "balanced")) == []
    assert {row["play_style"] for row in held(staged(playing("balanced", "light", "balanced")), "conversations")} == {
        "balanced", "light"}


@pytest.mark.parametrize(("label", "name"), [
    ("Équilibré (Anna)", "Équilibré (Anna)"), ("  x ", "x"), ("y" * 70, "y" * 60), (f"{'z' * 59}  w", "z" * 59),
    ("", "Balanced (Anna)"), ("   ", "Balanced (Anna)"), (3, "Balanced (Anna)"), (None, "Balanced (Anna)"),
    ("Équilibré \ud83d", "Balanced (Anna)")])  # half a character, which no database can store
def test_the_name_of_a_built_in_way_is_the_page_s_and_no_longer_than_one_may_be(label, name):
    prepared = staged(labels={"balanced": label, "light": "Another"})
    assert [way["name"] for way in prepared.ways[2:]] == [name]


def test_what_a_conversation_adjusts_of_its_way_is_kept_but_for_what_it_leaves_to_it():
    for adjusted, stored in (
            ({"history_limit": 3, "reminders": None}, {"history_limit": 3}), ({"reminders": None}, None),
            ({}, None), (None, None), ({"history_limit": 40}, {"history_limit": 40})):
        row = held(staged(changed("conversation", play_overrides=adjusted)), "conversations")[0]
        assert (row["play_overrides"] and json.loads(row["play_overrides"])) == stored


# --- A memory that names messages that are not there.


def test_a_gap_in_the_positions_stays():
    lines = [line for line in LINES if not (line["kind"] == "message" and line["position"] in (2, 3))]
    prepared = staged(lines)
    assert [row["position"] for row in held(prepared, "messages")] == [0, 1, 4, 5, 6, 7, 0, 1, 0]
    assert [row["source_position"] for row in held(prepared, "memories")][:5] == [0, 2, 1, 2, 2]


def without_the_end(last: int) -> list[dict]:
    """The sample, the first story cut after one of its messages, whose memory read to the seventh."""
    first = of_kind("conversation")[0]["id"]
    return [line for line in LINES if not (
        line["kind"] == "message" and line["conversation"] == first and line["position"] > last)]


def test_a_memory_that_read_past_the_end_is_brought_back_to_it():
    prepared = staged(without_the_end(3))
    assert held(prepared, "conversations")[0]["memory_position"] == 3
    summaries = [row for row in held(prepared, "memory_summaries", "position") if row["position"]]
    # The newest takes the place of the last message, the one at 4 that it replaced goes.
    lines = of_kind("summary")
    assert [(row["position"], row["summary"], row["typed"], row["own"]) for row in summaries] == [
        (2, lines[0]["summary"], 0, ""), (3, lines[2]["summary"], 0, lines[2]["own"])]
    facts = held(prepared, "memories")
    assert facts[1]["corrected_at"] == 3
    assert json.loads(facts[1]["earlier_corrections"]) == [[3, "Tomas asked for a key."]]
    assert facts[2]["outdated_at"] == 3
    assert [row["source_position"] for row in facts[:5]] == [0, 2, 1, 2, 2]
    # A story with no message at all.
    prepared = staged(without_the_end(-1))
    assert {row["source_position"] for row in held(prepared, "memories")[:5]} == {0}
    assert held(prepared, "conversations")[0]["memory_position"] == 0


def test_what_a_person_wrote_of_a_summary_past_the_end_may_tell_what_is_lost():
    lines = without_the_end(3)
    lines = [line for line in lines if not (line["kind"] == "summary" and line["position"] == 6)]
    rows = held(staged(lines), "memory_summaries", "position")
    assert [(row["position"], row["typed"]) for row in rows if row["position"]] == [(2, 0), (3, 2)]


def test_only_one_summary_is_left_at_the_last_message():
    rows = held(staged(without_the_end(4)), "memory_summaries", "position")
    first, _, newest, _ = of_kind("summary")
    assert [(row["position"], row["summary"]) for row in rows if row["position"]] == [
        (first["position"], first["summary"]), (4, newest["summary"])]


def test_a_summary_past_where_the_memory_has_read_is_enough():
    """What is there of it is kept as it is, and nothing is put beside it."""
    memory = {"position": 5, "summary": "He came in.", "summary_own": ""}
    prepared = staged(changed("conversation", memory=memory))
    assert [row["position"] for row in held(prepared, "memory_summaries")] == [2, 4, 6, 0]


def test_the_summary_a_memory_has_read_to_is_there_again_when_it_was_lost():
    conversation = of_kind("conversation")[0]
    lines = [line for line in LINES if line["kind"] != "summary"]
    prepared = staged(lines)
    rows = [{**row, "conversation_id": 0} for row in held(prepared, "memory_summaries", "position DESC")]
    assert rows == [
        {"conversation_id": 0, "position": 6, "summary": conversation["memory"]["summary"], "typed": 0,
         "own": conversation["memory"]["summary_own"]},
        {"conversation_id": 0, "position": 0, "summary": "A crossing in fog.", "typed": 1, "own": "A crossing in fog."}]


async def test_what_is_odd_of_a_story_is_borne_by_everything_that_is_done_with_it(make_client):
    """Cut, branched from, searched and gone on with: a gap, a memory past the end with nothing left of
    its summaries, and a branch of itself."""
    first = of_kind("conversation")[0]
    many = [{**of_kind("message")[1], "id": f"more-{n}", "position": 100 + n, "role": "user" if n % 2 else "assistant",
             "meta": {}} for n in range(60)]
    lines = [line for line in changed("conversation", forked_from=first["id"], memory={
        "position": 900, "summary": "They met.", "summary_own": ""}) if line["kind"] != "summary"]
    facts = [{**of_kind("fact")[1], "id": f"far-{n}", "source_position": 10**6 + n, "corrected_at": 2**53 - 1,
              "content": f"Fact {n}."} for n in range(3)]
    async with make_client() as client:
        await init_db()
        brought([*lines, *many, *facts])
        convo = here("SELECT id FROM conversations ORDER BY rowid LIMIT 1")[0]["id"]
        listed = (await client.get("/api/conversations")).json()
        assert next(c for c in listed if c["id"] == convo)["message_count"] == 68
        messages = await messages_of(client, convo)
        assert [m["position"] for m in messages] == [*range(8), *range(100, 160)]
        branch = await client.post(f"/api/messages/{messages[20]['id']}/branch")
        assert branch.status_code in (200, 201), branch.text
        assert (await client.get(f"/api/conversations/{convo}/outlook")).status_code in (200, 400)
        told = (await client.get(f"/api/conversations/{convo}/memories")).json()
        assert max(fact["source_position"] for fact in told) == 159
        # Nothing holds the summary it goes back to but the conversation.
        for at in (60, 30, 5, 1):
            cut = await client.delete(f"/api/messages/{messages[at]['id']}?following=true")
            assert cut.status_code == 204, cut.text
        assert (await client.get(f"/api/conversations/{convo}")).json()["memory_position"] <= 0
        assert (await client.get("/api/conversations/search?q=coat")).status_code == 200


# --- The same storage again.


def test_the_print_remembered_is_the_one_the_page_describes():
    """Of the lines as the file holds them, whatever is made of them here: the next release reads it."""
    of = {"character": {line["id"]: [line] for line in of_kind("character")},
          "persona": {line["id"]: [line] for line in of_kind("persona")},
          "way": {way["id"]: [way] for way in of_kind("settings")[0]["play_styles"]["custom"]},
          "conversation": {story["id"]: [story, *(line for line in LINES if line.get("conversation") == story["id"])]
                           for story in of_kind("conversation")}}
    settings = of_kind("settings")[0]
    # A built-in way has no line of its own: what it plays there, under its id.
    of["way"]["balanced"] = [{"id": "balanced", **settings["play_styles"]["overrides"]["balanced"]}]
    remembered = held(staged(), "imported_ids")
    assert {(row["kind"], row["source_id"]): row["print"] for row in remembered} == {
        (kind, source): ex.print_of(lines) for kind, things in of.items() for source, lines in things.items()}
    assert {row["store_id"] for row in remembered} == {STORE}


def test_importing_the_same_again_brings_nothing():
    brought()
    pictures, before = pictures_here(), everything()
    for lines in (LINES, LINES):
        prepared = staged(lines)
        assert moving(prepared) == {"characters": (0, 2, 0), "personas": (0, 2, 0), "conversations": (0, 3, 0),
                                    "ways": (0, 2, 0)}
        assert nothing_comes(prepared)
        assert [prepared.preview[name] for name in ("messages", "facts", "images", "images_missing")] == [0] * 4
        assert prepared.preview["incomplete"]["characters"] == {"count": 0, "named": []}
        assert (everything(), pictures_here()) == (before, pictures)


def test_another_storage_is_another_person_s():
    brought()
    other = whole(LINES).replace(f'"store":"{STORE}"'.encode(), b'"store":"another"', 1)
    prepared = staging.prepare(*received(other))
    assert moving(prepared)["characters"] == (2, 0, 0)
    assert prepared.preview["last_import"] is None


def test_what_changed_comes_as_a_copy_beside_what_is_here():
    brought()
    before = {table: here(f"SELECT * FROM {table}") for table in staging.FILLED}
    lines = changed("character", description="The inn has a new roof.")
    prepared = staged(lines)
    assert moving(prepared) == {"characters": (0, 1, 1), "personas": (0, 2, 0), "conversations": (0, 3, 0),
                                "ways": (0, 2, 0)}
    write(prepared)
    for table, rows in before.items():
        assert here(f"SELECT * FROM {table}")[:len(rows)] == rows
    names = [row["name"] for row in here("SELECT name FROM characters")]
    assert names.count("The Tide House") == 2
    # And the one that came last is the one that counts from then on.
    assert nothing_comes(staged(lines))
    assert moving(staged(LINES))["characters"] == (0, 1, 1)


@pytest.mark.parametrize(("kind", "n", "fields"), [
    ("fact", 0, {"forgotten_at": "2026-11-09T10:00:00+00:00"}), ("message", 0, {"active_index": 0}),
    ("message", 1, {"variants": ["I keep my coat on."]}), ("summary", 0, {"summary": "He came in."}),
    ("conversation", 0, {"title": "The storm"})])
def test_a_conversation_has_changed_when_anything_of_it_has(kind, n, fields):
    """Not by its `updated_at`, which a fact forgotten or a version chosen does not move."""
    brought()
    prepared = staged(changed(kind, n, **fields))
    assert moving(prepared) == {"characters": (0, 2, 0), "personas": (0, 2, 0), "conversations": (0, 2, 1),
                                "ways": (0, 2, 0)}
    local = {row["source_id"]: row["local_id"] for row in here("SELECT * FROM imported_ids")}
    row, = held(prepared, "conversations")
    # It is tied to what came before, which is not brought again.
    assert (row["character_id"], row["persona_id"], row["play_style"]) == (local["id-7"], local["id-5"], local["id-3"])
    assert {(r["kind"], r["id"], r["fields"]) for r in held(prepared, "relied")} == {
        ("character", local["id-7"], None), ("persona", local["id-5"], None), ("way", local["id-3"], None)}
    write(prepared)


def test_a_built_in_way_relied_on_says_how_it_plays_here():
    """Changed here before the import is written, the conversation would play otherwise."""
    set_here(play_styles={"overrides": {"immersive": {"history_limit": 70, "lore_cap": None}}, "custom": []})
    lines = playing("maximum", "immersive", "maximum", play_styles={
        "overrides": {"immersive": {"history_limit": 70, "lore_cap": None}}, "custom": []})
    relied = [row for row in held(staged(lines), "relied") if row["kind"] == "built_in"]
    assert {row["id"]: json.loads(row["fields"]) for row in relied} == {
        "maximum": ways.BUILT_IN["maximum"], "immersive": {**ways.BUILT_IN["immersive"], "history_limit": 70, "lore_cap": None}}
    # One that comes as a way of the person's own asks nothing of the one that is here.
    assert [row for row in held(staged(playing("light", "light", "light")), "relied") if row["kind"] == "built_in"] == []


def delete_here(kind: str, source_id: str) -> None:
    local = local_ids(kind)[source_id]
    if kind == "way":
        styles = settings_here()["play_styles"]
        set_here(play_styles={**styles, "custom": [way for way in styles["custom"] if way["id"] != local]})
    else:
        do(f"DELETE FROM {kind}s WHERE id = ?", local)


@pytest.mark.parametrize(("kind", "source_id"), [
    ("character", "id-7"), ("persona", "id-6"), ("conversation", "id-9"), ("way", "id-4")])
def test_what_was_deleted_here_and_has_not_changed_does_not_come_back(kind, source_id):
    brought()
    delete_here(kind, source_id)
    assert nothing_comes(staged())


def test_what_was_deleted_here_and_has_changed_comes_and_is_no_copy_of_anything():
    brought()
    for kind, source in (("character", "id-8"), ("persona", "id-6"), ("way", "id-4")):
        delete_here(kind, source)
    lines = changed("character", 1, tagline="He is late.")
    of_kind("persona", lines)[0]["description"] = "She maps rivers now."
    of_kind("settings", lines)[0]["play_styles"]["custom"][1]["history_limit"] = 9
    prepared = staged(lines)
    assert moving(prepared) == {"characters": (1, 1, 0), "personas": (1, 1, 0), "conversations": (0, 3, 0),
                                "ways": (1, 1, 0)}


def test_a_conversation_that_changed_brings_back_what_it_is_tied_to_and_was_deleted_here():
    brought()
    for kind, source in (("character", "id-7"), ("persona", "id-5"), ("way", "id-3")):
        delete_here(kind, source)
    prepared = staged(changed("conversation", title="The storm"))
    # The conversation is gone with its character: it is no copy of anything.
    assert moving(prepared) == {"characters": (1, 1, 0), "personas": (1, 1, 0), "conversations": (1, 2, 0),
                                "ways": (1, 1, 0)}
    row, = held(prepared, "conversations")
    assert row["character_id"] == held(prepared, "characters")[0]["id"]
    assert row["persona_id"] == held(prepared, "personas")[0]["id"]
    assert [way["id"] for way in prepared.ways] == [row["play_style"]]
    assert held(prepared, "relied") == []
    write(prepared)
    assert nothing_comes(staged(changed("conversation", title="The storm")))


def test_a_persona_given_to_a_conversation_that_had_none_is_brought_back_too():
    brought()
    delete_here("persona", "id-5")
    prepared = staged(changed("conversation", 1, title="The storm"))
    assert personas_of(prepared) == ["Tomas"]


def test_a_built_in_way_that_came_is_found_again():
    brought(playing("light", "light", "light"))
    # Balanced, changed there too, is the one that nothing plays.
    assert staged(playing("light", "light", "light")).preview["settings_kept"]["built_in_ways"] == 1
    came = here("SELECT DISTINCT play_style FROM conversations")[0]["play_style"]
    lines = playing("light", "light", "light")
    of_kind("conversation", lines)[0]["title"] = "The storm"
    prepared = staged(lines)
    assert (prepared.ways, held(prepared, "conversations")[0]["play_style"]) == ([], came)
    # Changed there since, it is another.
    of_kind("settings", lines)[0]["play_styles"]["overrides"]["light"]["history_limit"] = 21
    prepared = staged(lines)
    assert [way["history_limit"] for way in prepared.ways] == [21]
    assert moving(prepared)["ways"] == (0, 2, 1)
    # Deleted here since, it is here no more; and it comes again when it is played by what comes.
    delete_here("way", "light")
    lines = playing("light", "light", "light")
    assert staged(lines).preview["settings_kept"]["built_in_ways"] == 2
    of_kind("conversation", lines)[0]["title"] = "The storm"
    assert [way["name"] for way in staged(lines).ways] == ["Light (Anna)"]


def test_a_picture_of_what_does_not_come_is_not_kept():
    brought()
    before = pictures_here()
    assert len(before) == 3
    prepared = staged(changed("persona", 1, name="Thomas"))
    assert (prepared.preview["images"], pictures_here()) == (0, before)
    # And one that two things show is kept once.
    prepared = staged(changed("conversation", title="The storm"))
    assert (prepared.preview["images"], len(pictures_here())) == (1, 4)
    assert held(prepared, "conversations")[0]["wallpaper_path"] in pictures_here() - before


def test_each_picture_is_kept_as_it_was_under_a_name_the_server_gives():
    prepared = staged()
    assert pictures_here() == {row["name"] for row in held(prepared, "files")}
    held_there = {hashlib.sha256((media_dir() / name).read_bytes()).hexdigest() for name in pictures_here()}
    assert held_there == {line["id"] for line in of_kind("image")}
    shown = {row["id"]: row for row in held(prepared, "personas")}
    row = next(row for row in shown.values() if row["name"] == "Iris")
    image = next(line for line in of_kind("image") if line["id"] == of_kind("persona")[0]["avatar"])
    assert (media_dir() / row["avatar_path"]).read_bytes() == base64.b64decode(image["data"])
    assert row["avatar_path"].endswith(".png")


# --- The settings.


def test_the_general_instructions_come_only_where_there_are_none():
    theirs = of_kind("settings")[0]["global_instructions"]
    prepared = staged()
    assert prepared.global_instructions == theirs
    assert "global_instructions" not in prepared.preview["settings_kept"]
    assert prepared.preview["settings_taken"]["global_instructions"] == 1
    set_here(global_instructions="   ")  # it says nothing
    assert staged().preview["settings_taken"]["global_instructions"] == 1
    set_here(global_instructions="Be brief.")
    kept = staged()
    told = kept.preview
    assert (told["settings_kept"]["global_instructions"], told["settings_taken"]) == (1, {"default_persona": 1})
    assert kept.global_instructions == ""
    set_here(global_instructions=theirs)
    assert "global_instructions" not in staged().preview["settings_kept"]
    set_here(global_instructions="Be brief.")
    none = staged(changed("settings", global_instructions=" \n"))
    assert (none.global_instructions, none.preview["settings_kept"].get("global_instructions")) == ("", None)


def test_the_other_settings_here_stay_and_the_preview_says_which_differ():
    lines = changed("settings", auto_memory=True, default_play_style="balanced", default_persona=None,
                    global_instructions="", play_styles={"overrides": {}, "custom": []})
    assert staged(lines).preview["settings_kept"] == {}
    set_here(auto_memory=False, default_play_style="light")
    assert staged(lines).preview["settings_kept"] == {"auto_memory": 1, "default_play_style": 1}
    set_here(auto_memory=True, default_play_style="gone")  # which plays Balanced
    assert staged(lines).preview["settings_kept"] == {}


def test_a_way_changed_there_that_nothing_plays_is_said_not_to_come():
    set_here(auto_memory=False, default_play_style="gone", global_instructions="")
    lines = playing("id-3", "id-3", "id-3", default_play_style="balanced")
    assert staged(lines).preview["settings_kept"] == {"built_in_ways": 2}
    with_light = playing("id-3", "light", "id-3", default_play_style="balanced")
    assert staged(with_light).preview["settings_kept"] == {"built_in_ways": 1}
    set_here(play_styles={"overrides": {"light": {"history_limit": 20, "facts_cap": None}}, "custom": []})
    assert staged(lines).preview["settings_kept"] == {"built_in_ways": 1}


def test_once_the_way_offered_there_is_offered_here_there_is_nothing_to_say():
    brought()
    assert staged().preview["settings_kept"]["default_play_style"] == 1
    set_here(default_play_style=local_ids("way")["id-3"])
    assert "default_play_style" not in staged().preview["settings_kept"]


def test_the_default_persona_is_marked_only_where_there_is_none_at_all():
    prepared = staged()
    tomas = held(prepared, "personas")[1]
    assert (prepared.default_persona, tomas["name"]) == (tomas["id"], "Tomas")
    assert prepared.preview["settings_taken"]["default_persona"] == 1
    write(prepared)
    assert [row["name"] for row in here("SELECT name FROM personas WHERE is_default = 1")] == ["Tomas"]
    assert "default_persona" not in staged().preview["settings_kept"]
    # It came: there is none to mark again, even where there is no persona any more.
    do("DELETE FROM personas")
    assert staged().default_persona is None


def test_personas_here_and_none_marked_is_a_choice_that_stays():
    persona_here("Alex")
    prepared = staged()
    assert prepared.preview["settings_kept"]["default_persona"] == 1
    assert "default_persona" not in prepared.preview["settings_taken"] and prepared.default_persona is None
    write(prepared)
    assert here("SELECT name FROM personas WHERE is_default = 1") == []
    assert len(here("SELECT name FROM personas")) == 3


# --- What a page says before anything is written.


def test_the_preview_of_the_sample():
    prepared = staged()
    told = dict(prepared.preview)
    assert told.pop("bytes") > sum(len(base64.b64decode(line["data"])) for line in of_kind("image"))
    assert told == {
        "exported_at": HEADER["created_at"], "last_import": None,
        "personas": {"new": 2, "same": 0, "copies": 0}, "characters": {"new": 2, "same": 0, "copies": 0},
        "conversations": {"new": 3, "same": 0, "copies": 0}, "ways": {"new": 3, "same": 0, "copies": 0},
        "messages": 11, "facts": 5, "images": 3, "images_missing": 0,
        "incomplete": {
            "characters": {"count": 1, "named": [{"name": "The ferryman"}]},
            "conversations": {"count": 1, "named": [
                {"name": "", "character": "The ferryman", "versions_lost": True}]}},
        "played_as": None,
        "settings_kept": {"auto_memory": 1, "default_play_style": 1, "built_in_ways": 1},
        "settings_taken": {"global_instructions": 1, "default_persona": 1},
    }
    assert json.loads(json.dumps(prepared.preview)) == prepared.preview
    assert prepared.preview["facts"] == len([f for f in of_kind("fact") if not (f["forgotten_at"] or f["outdated_at"])])


def test_the_weight_told_is_of_what_comes_its_pictures_included():
    data = base64.b64decode(of_kind("image")[0]["data"]) + bytes(600_000)
    picture = {**of_kind("image")[0], "id": hashlib.sha256(data).hexdigest(), "data": base64.b64encode(data).decode()}
    lines = [*LINES, picture]
    without = staged(lines)
    shown = staged([line if line["kind"] != "persona" else {**line, "avatar": picture["id"]} for line in lines])
    assert 0 < without.preview["bytes"] < 400_000
    assert 600_000 <= shown.preview["bytes"] - without.preview["bytes"] < 700_000
    # And none of them is kept a second time in the folder, whether it came or not.
    assert [path.name for path in shown.folder.iterdir() if path.is_dir()] == []
    assert [path.name for path in without.folder.iterdir() if path.is_dir()] == []


def test_the_preview_says_when_this_storage_was_last_imported():
    brought()
    brought(changed("persona", name="Irene"))
    assert staged().preview["last_import"] == {
        "exported_at": HEADER["created_at"], "imported_at": "2026-12-19T000001", "counts": {"messages": 1}}
    # Of two in one second, the one written last.
    for n in range(2):
        do("INSERT INTO imports VALUES (?, 'e', ?, 'x', '2026-12-20', ?)", f"i{n}", STORE, f'{{"messages": {n}}}')
    assert staged().preview["last_import"]["counts"] == {"messages": 1}


def test_what_is_incomplete_is_named_for_so_many_and_counted_for_all():
    conversation, character = of_kind("conversation")[2], of_kind("character")[1]
    stories = [{**conversation, "id": f"c-{n}", "title": f"Night {n}\n", "versions_lost": False} for n in range(40)]
    lines = [*LINES, *stories, *({**character, "id": f"x-{n}", "name": "The\tferryman " * 10} for n in range(40))]
    told = staged(lines).preview["incomplete"]
    assert [told[kind]["count"] for kind in ("characters", "conversations")] == [41, 41]
    assert [len(told[kind]["named"]) for kind in ("characters", "conversations")] == [staging.NAMED_MAX] * 2
    assert told["conversations"]["named"][1] == {"name": "Night 0", "character": "The ferryman", "versions_lost": False}
    assert all(len(named["name"]) <= 80 and "\t" not in named["name"] for named in told["characters"]["named"])


def test_versions_lost_alone_are_told_too():
    told = staged(changed("conversation", versions_lost=True)).preview["incomplete"]["conversations"]
    assert told["count"] == 2
    assert told["named"][0] == {"name": "The night of the storm", "character": "The Tide House", "versions_lost": True}


# --- What it cannot keep.


def test_a_line_the_database_cannot_store_is_damage_and_told_as_one(monkeypatch):
    connect = sqlite3.connect

    def small(path, *given, **more):
        db = connect(path, *given, **more)
        if Path(path).name == staging.STAGED:
            db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 60_000)
        return db

    monkeypatch.setattr(sqlite3, "connect", small)
    before = pictures_here()
    for kind, n, fields, told in (
            ("message", 1, {"variants": ["The road. " * 7000]}, {"what": "message", "name": "The night of the storm"}),
            ("message", 10, {"variants": ["The road. " * 7000]}, {"what": "message", "character": "The ferryman"}),
            ("persona", 0, {"description": "The road. " * 7000}, {"what": "persona", "name": "Iris"})):
        files = received(whole(changed(kind, n, **fields)))
        assert refusal(lambda files=files: staging.prepare(*files)) == {"kind": "import_damaged", "part": 1, **told}
        assert left_by_nothing(before)


def test_a_text_longer_than_python_hands_over_is_damage_as_well(monkeypatch):
    """Past 2^31 bytes, sqlite3 refuses it before SQLite does, by another name."""
    def refusing(real, when):
        def put(self, *given):
            if when(*given):
                raise OverflowError("string longer than INT_MAX bytes")
            return real(self, *given)
        return put

    for method, when, told in (
            ("_put", lambda table, row: table == "memories", {"part": 1, "what": "fact", "name": "The night of the storm"}),
            ("_name_facts", lambda: True, {})):
        files = received(whole(LINES))
        with monkeypatch.context() as patched:
            patched.setattr(staging._Staging, method, refusing(getattr(staging._Staging, method), when))
            assert refusal(lambda files=files: staging.prepare(*files)) == {"kind": "import_damaged", **told}
        assert left_by_nothing(set())


def test_a_line_that_grows_past_what_the_database_stores_is_damage_too(monkeypatch):
    """A fact is called by a letter in the file, and by 32 here."""
    connect = sqlite3.connect

    def small(path, *given, **more):
        db = connect(path, *given, **more)
        db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 60_000)
        return db

    names = [f"{n:x}" for n in range(2000)]
    lines = changed("message", 2, meta={"context": {"fact_ids": names}})
    lines += ({**of_kind("fact")[0], "id": name} for name in names)
    files = received(whole(lines))
    monkeypatch.setattr(sqlite3, "connect", small)
    assert refusal(lambda: staging.prepare(*files)) == {"kind": "import_damaged"}
    assert left_by_nothing(set())


def test_a_damaged_export_leaves_nothing_whenever_that_is_found():
    brought()
    before, pictures = everything(), pictures_here()
    assert refusal(lambda: staged([line for line in LINES if line["kind"] != "character"]))["kind"] == "import_damaged"
    assert refusal(lambda: staging.prepare(*received(whole(LINES)[:-300])))["kind"] == "import_part_cut"
    assert refusal(lambda: staging.prepare(*received(b"a film")))["kind"] == "import_not_evermind"
    assert left_by_nothing(pictures) and everything() == before


# --- The room on the disk.


def used() -> int:
    """What is written on the disk, where a file takes whole blocks."""
    return sum(-(-path.stat().st_size // 4096) * 4096 for path in data_dir().rglob("*") if path.is_file())


class Disk:
    """A disk of so many bytes, less what is written on it meanwhile."""

    def __init__(self, left: int) -> None:
        self.left, self.looks = left, 0

    def __call__(self, folder) -> shutil._ntuple_diskusage:
        self.looks += 1
        return shutil._ntuple_diskusage(10**12, used(), self.left - used())


@pytest.fixture()
def disk(monkeypatch):
    def of(left: int) -> Disk:
        made = Disk(left)
        monkeypatch.setattr(disk_room.shutil, "disk_usage", made)
        return made

    return of


def large(mib: int) -> list[dict]:
    """An export that holds some megabytes of one conversation."""
    return more_of_a_story(mib * 10, "The road is under water. " * 4000)


def more_of_a_story(messages: int, text: str = "The road is under water.") -> list[dict]:
    """The sample, one conversation of which goes on."""
    message = {**of_kind("message")[1], "conversation": "id-29", "variants": [text]}
    return [*LINES, *({**message, "id": f"m-{n}", "position": n + 1} for n in range(messages))]


def test_an_import_the_disk_has_no_room_for_stops_while_there_is_some(disk, monkeypatch):
    monkeypatch.setattr(disk_room, "SPARE", 2_000_000)
    monkeypatch.setattr(disk_room, "STEP", 500_000)
    data = gzip.compress(whole(large(12)), 1)
    seen = []
    put = staging._Staging._put
    monkeypatch.setattr(staging._Staging, "_put", lambda self, *row: seen.append(1) or put(self, *row))
    files, before = received(data), pictures_here()
    room = disk(used() + 2 * used() + 8_000_000)
    assert refusal(lambda: staging.prepare(*files)) == {"kind": "import_no_room"}
    assert 20 < len(seen) < 120  # in the middle, once it had looked more than once, and not at each line
    assert 3 < room.looks < 60
    assert left_by_nothing(before)


def test_the_copy_of_a_large_database_is_left_room_for_from_the_first_line(disk, monkeypatch):
    monkeypatch.setattr(disk_room, "SPARE", 2_000_000)
    set_here(global_instructions="Be brief. " * 900_000)
    assert staging.size_of_home() > 9_000_000
    files = received(whole(LINES))
    room = disk(used() + 8_000_000)
    assert refusal(lambda: staging.prepare(*files)) == {"kind": "import_no_room"}
    assert room.looks == 1


def test_a_long_line_is_left_room_to_be_written_twice(disk, monkeypatch):
    """Its names are given to it once the last line has come, and the row is then written anew."""
    monkeypatch.setattr(disk_room, "SPARE", 2_000_000)
    files = received(whole(changed("message", 2, variants=["The road is under water. " * 400_000] + ["", "", ""])))
    disk(used() + 10_000_000 + 2_000_000 + 4_000_000)
    assert refusal(lambda: staging.prepare(*files)) == {"kind": "import_no_room"}


def stories(many: int, **more) -> list[dict]:
    """The sample, and conversations with no message."""
    return [*LINES, *({**of_kind("conversation")[2], "id": f"story-{n}", **more} for n in range(many))]


def long_id(n: int) -> str:
    """With a NUL near its start, where SQLite ends the length of a text."""
    return f"{n}\0".ljust(100_000, "x")


def many_names() -> bytes:
    """A fact called by a letter, named by a reply as many times as it can hold."""
    of = {"conversation": "id-29"}
    reply = {**of_kind("message")[2], **of, "meta": {"context": {"fact_ids": ["a"] * 20_000}}}
    return whole([*LINES, {**of_kind("fact")[0], **of, "id": "a"},
                  *({**reply, "id": f"m-{n}", "position": 9 + n} for n in range(8))])


# What is written once the last line has come: each is far more than the line it is drawn from, or than
# the longest of them.
GROWING = {
    "the names of the facts": many_names,
    "the indexes": lambda: whole(stories(1) + [
        {**of_kind("summary")[0], "conversation": "story-0", "position": n, "summary": ""} for n in range(40_000)]),
    "the ids remembered": lambda: whole([
        *LINES, *({**of_kind("persona")[0], "id": long_id(n)} for n in range(30))]),
    "the storage remembered": lambda: whole([
        *LINES, *({**of_kind("persona")[0], "id": f"p-{n}"} for n in range(30))]).replace(
            f'"store":"{STORE}"'.encode(), f'"store":{json.dumps(long_id(0))}'.encode(), 1),
    "the ways that are gone": lambda: whole(
        [line for n in range(30) for line in stories(1, play_style=long_id(n), id=f"s-{n}")[len(LINES):]] + LINES),
    "the summaries written again": lambda: whole(stories(30, memory={
        "position": 5, "summary": long_id(1), "summary_own": long_id(1)})),
    "the default persona": lambda: whole([
        line if line["kind"] != "settings" else {**line, "default_persona": long_id(0)} for line in stories(30)]
        + [{**of_kind("persona")[0], "id": long_id(0)}]),
}


@pytest.mark.parametrize("what", GROWING)
def test_what_grows_once_all_is_read_does_not_go_past_what_is_left(disk, monkeypatch, what):
    monkeypatch.setattr(disk_room, "SPARE", 1_000_000)
    monkeypatch.setattr(disk_room, "STEP", 100_000)
    data, room, left = GROWING[what](), disk(10**12), []
    files = received(data)
    lines, connect, undo = importer.ExportReading.lines, sqlite3.connect, staging.undo

    def then_full(reading):
        yield from lines(reading)
        # The lines are in, and there is room for the copy of the database and the longest line again.
        longest = max(map(len, data.split(b"\n")))
        room.left = used() + disk_room.SPARE + staging.size_of_home() + longest + 200_000

    def at_once(path, *given, **more):
        db = connect(path, *given, **more)
        db.execute("PRAGMA cache_size = 10")  # what is written is on the disk, not waiting in the memory
        return db

    monkeypatch.setattr(importer.ExportReading, "lines", then_full)
    monkeypatch.setattr(sqlite3, "connect", at_once)
    monkeypatch.setattr(staging, "undo", lambda folder: left.append(room.left - used()) or undo(folder))
    assert refusal(lambda: staging.prepare(*files))["kind"] == "import_no_room"
    assert left[0] > disk_room.SPARE - 2 * disk_room.STEP


def test_a_picture_takes_a_block_of_the_disk_however_small_it_is(disk, monkeypatch):
    monkeypatch.setattr(disk_room, "SPARE", 1_000_000)
    monkeypatch.setattr(disk_room, "STEP", 100_000)
    lines = list(LINES)
    for n in range(700):
        data = base64.b64decode(of_kind("image")[0]["data"]) + bytes([n % 256, n // 256])
        lines.append({**of_kind("image")[0], "id": hashlib.sha256(data).hexdigest(), "data": base64.b64encode(data).decode()})
    files, undo, left = received(whole(lines)), staging.undo, []
    room = disk(used() + disk_room.SPARE + staging.size_of_home() + 1_000_000)
    monkeypatch.setattr(staging, "undo", lambda folder: left.append(room.left - used()) or undo(folder))
    assert refusal(lambda: staging.prepare(*files)) == {"kind": "import_no_room"}
    assert left[0] > disk_room.SPARE - 2 * disk_room.STEP


def test_what_is_taken_is_counted_once(disk, monkeypatch):
    """Once it is written, it is no longer in what is left."""
    monkeypatch.setattr(disk_room, "STEP", 1000)
    room, left = disk_room.Room(data_dir()), disk(used() + disk_room.SPARE + 10_000)
    for _ in range(10):
        room.take(1000)
        left.left -= 1000
    with pytest.raises(AppError):
        room.take(1000)


def test_room_made_meanwhile_is_seen_before_it_is_refused(disk):
    room, left = disk_room.Room(data_dir(), owed=500), disk(used() + disk_room.SPARE + 1000)
    room.take(400)
    left.left -= 400
    with pytest.raises(AppError):
        room.take(200)
    left.left += 10_000
    room.take(200)
    assert left.looks == 3


def test_what_writing_it_takes_is_counted_and_what_is_lacking_is_said(disk, monkeypatch):
    monkeypatch.setattr(disk_room, "SPARE", 2_000_000)
    set_here(global_instructions="Be brief. " * 900_000)
    data = whole(large(5))
    prepared = staging.prepare(*received(data))
    weight = staging.size_of_home()
    assert weight + 2 * 5_000_000 < prepared.owed < weight + 2 * 6_000_000
    assert staging.undo(prepared.folder)
    files = received(data)
    # Room for all it makes ready, the copy of the database, and not for what is then added to it.
    room = disk(used() + weight + 6_500_000 + 2_000_000)
    told = refusal(lambda: staging.prepare(*files))
    assert told.pop("kind") == "import_no_room" and 0 < told["to_free"] < prepared.owed
    assert left_by_nothing(set())
    # So much freed, and it is ready.
    files, room.left = received(data), room.left + told["to_free"] + 4096
    assert staging.prepare(*files).owed == prepared.owed


def test_writing_an_import_takes_no_more_than_was_said():
    """The copy of the database, the journal and the database itself, where the messages are the least
    there is to each: their indexes weigh as much as they do."""
    message = {**of_kind("message")[1], "conversation": "id-29", "variants": ["Yes."], "meta": {}}
    prepared = staged([*LINES, *({**message, "id": f"m-{n}", "position": n + 1} for n in range(20_000))])
    weight = staging.size_of_home()
    with contextlib.closing(sqlite3.connect(db_path())) as db:
        db.execute("SELECT 1 FROM personas").fetchone()  # the journal stays while it is read
        write(prepared)
        journal = db_path().with_name(f"{db_path().name}-wal").stat().st_size
        assert staging.size_of_home() == db_path().stat().st_size + journal > journal > 4_000_000
        taken = staging.size_of_home() - weight
    assert weight + taken <= prepared.owed < weight + 1.3 * taken


def test_a_journal_gone_since_it_was_seen_weighs_nothing(monkeypatch):
    """SQLite takes it away as the last connection closes, at any moment."""
    with contextlib.closing(sqlite3.connect(db_path())) as db:
        db.execute("SELECT 1 FROM personas").fetchone()
    assert not db_path().with_name(f"{db_path().name}-wal").exists()
    monkeypatch.setattr(Path, "exists", lambda path: True)
    assert staging.size_of_home() == db_path().stat().st_size


def test_an_import_that_brings_the_general_instructions_alone_has_its_room_and_its_copy():
    lines = changed("settings", global_instructions="Be brief. " * 100_000)
    write(staged())
    assert not staged(lines).owed
    set_here(global_instructions="")
    prepared = staged(lines)
    assert moving(prepared)["conversations"] == (0, 3, 0) and not held(prepared, "imported_ids")
    weight = staging.size_of_home()
    assert weight + 2 * 1_000_000 < prepared.owed < weight + 2 * 1_300_000


def test_an_import_that_brings_nothing_asks_for_no_room_to_write_it(disk):
    brought()
    files = received(whole(LINES))
    disk(used() + disk_room.SPARE + staging.size_of_home() + 1_000_000)
    assert staging.prepare(*files).owed == 0


@pytest.mark.parametrize("says", [OSError("no such disk"), shutil._ntuple_diskusage(0, 0, 0)])
def test_a_disk_that_does_not_say_what_is_left_is_written_to(monkeypatch, says):
    def usage(folder):
        if isinstance(says, OSError):
            raise says
        return says

    monkeypatch.setattr(disk_room.shutil, "disk_usage", usage)
    assert staged().owed


def test_a_disk_found_full_is_told_as_one(monkeypatch):
    """Another program filled it between two looks."""
    really = Path.write_bytes
    for number in (errno.ENOSPC, errno.EDQUOT):
        def full(path, data, number=number):
            if path.parent.name == "media":
                raise OSError(number, "No space left on device")
            return really(path, data)

        with monkeypatch.context() as patched:
            patched.setattr(Path, "write_bytes", full)
            assert refusal(staged) == {"kind": "import_no_room"}
        assert left_by_nothing(set())
    connect = sqlite3.connect

    def full_at(path, *given, **more):
        db = connect(path, *given, **more)
        if Path(path).name == staging.STAGED:
            db.execute("PRAGMA max_page_count = 60")
        return db

    monkeypatch.setattr(sqlite3, "connect", full_at)
    assert refusal(lambda: staged(large(2))) == {"kind": "import_no_room"}
    assert left_by_nothing(set())


def test_another_trouble_of_the_disk_is_not_taken_for_a_full_one(monkeypatch):
    def refused(path, data):
        raise PermissionError(errno.EACCES, "Permission denied")

    files = received(whole(LINES))
    monkeypatch.setattr(Path, "write_bytes", refused)
    with pytest.raises(PermissionError):
        staging.prepare(*files)
    assert left_by_nothing(set())


# --- Ended before its end.


def test_undoing_takes_back_all_of_it_and_once_more_does_nothing():
    brought()
    before, pictures = everything(), pictures_here()
    prepared = staged(changed("conversation", title="The storm"))
    assert pictures_here() > pictures
    for _ in range(3):
        assert staging.undo(prepared.folder)
        assert left_by_nothing(pictures) and everything() == before


def test_clearing_leaves_the_pictures_of_an_import_that_was_written():
    prepared = staged()
    pictures = pictures_here()
    assert len(pictures) == 3
    assert staging.clear(prepared.folder) and staging.clear(prepared.folder)
    assert pictures_here() == pictures and not prepared.folder.exists()


def test_a_stop_at_any_step_leaves_nothing(monkeypatch):
    """Given up once so many steps were gone through, from the first line to the last picture."""
    before, steps = everything(), []

    class Stopping(threading.Event):
        def __init__(self, after: int) -> None:
            super().__init__()
            self.after = after

        def is_set(self) -> bool:
            steps.append(1)
            self.after -= 1
            return self.after < 0

    monkeypatch.setattr(staging, "_STEPS", 50)
    ended = 0
    for after in range(0, 4000, 4):
        reading, folder = received(whole(LINES))
        reading.stop = Stopping(after)
        try:
            staging.prepare(reading, folder)
        except importer.Stopped:
            ended += 1
            assert left_by_nothing(set()), after
        else:
            break
    else:
        pytest.fail("it never came to its end")
    assert ended > 15
    assert everything() == before


def test_a_stop_while_the_pictures_are_put_in_place_takes_them_back(monkeypatch):
    reading, folder = received(whole(LINES))
    move = shutil.move

    def stopping(source, target):
        move(source, target)
        assert len(pictures_here()) == 1  # no other is moved after
        reading.stop.set()

    monkeypatch.setattr(staging.shutil, "move", stopping)
    with pytest.raises(importer.Stopped):
        staging.prepare(reading, folder)
    assert left_by_nothing(set())


def killed(monkeypatch, after: int) -> Path:
    """An import whose server was stopped as the picture after so many was being put in its place: nothing
    of it is undone. Gives the folder it left."""
    move, moved = shutil.move, []

    def dying(source, target):
        if len(moved) == after:
            raise KeyboardInterrupt
        moved.append(move(source, target))

    files = received(whole(LINES))
    with monkeypatch.context() as patched:
        patched.setattr(staging.shutil, "move", dying)
        patched.setattr(staging, "undo", lambda folder: False)
        with pytest.raises(KeyboardInterrupt):
            staging.prepare(*files)
    assert len(pictures_here()) == after
    return files[1]


@pytest.mark.parametrize("after", [0, 1, 2])
def test_a_server_stopped_while_the_pictures_are_put_in_place_takes_them_back_at_its_next_start(monkeypatch, after):
    folder = killed(monkeypatch, after)
    assert staging.undo(folder) and left_by_nothing(set())


def test_the_list_of_the_pictures_is_on_the_disk_before_the_first_is_moved(monkeypatch):
    said = []

    def moving(source, target):
        # As another program would read it then.
        with contextlib.closing(sqlite3.connect(Path(source).parents[1] / staging.STAGED)) as db:
            said.append({name for name, in db.execute("SELECT name FROM files")} >= {Path(target).name})
        shutil.copyfile(source, target)

    commands = []
    connect = sqlite3.connect

    def traced(path, *given, **more):
        db = connect(path, *given, **more)
        db.set_trace_callback(commands.append)
        return db

    files = received(whole(LINES))
    monkeypatch.setattr(staging.shutil, "move", moving)
    monkeypatch.setattr(sqlite3, "connect", traced)
    staging.prepare(*files)
    assert said == [True] * 3
    full = commands.index("PRAGMA synchronous = FULL")
    assert any("INSERT INTO files" in command for command in commands[full:])
    assert not any("INSERT INTO files" in command for command in commands[:full])


def test_a_folder_of_anything_is_undone():
    for make in (lambda folder: None, lambda folder: (folder / staging.STAGED).write_bytes(b"not a database" * 999),
                 lambda folder: (folder / staging.STAGED).write_bytes(b""),
                 lambda folder: (folder / staging.STAGED).write_bytes(b"SQLite format 3\x00" + bytes(5000))):
        _, folder = received(b"a part")
        make(folder)
        assert staging.undo(folder) and not folder.exists()
    assert staging.undo(data_dir() / "imports" / "never")


def test_a_list_left_before_it_was_whole_is_undone_wherever_it_was_cut(monkeypatch):
    files = received(whole(LINES))
    with monkeypatch.context() as patched:
        patched.setattr(staging._Staging, "_bound", lambda self: self.db.execute("COMMIT").missing)
        patched.setattr(staging, "undo", lambda folder: False)
        with pytest.raises(AttributeError):
            staging.prepare(*files)
    whole_one = (files[1] / staging.STAGED).read_bytes()
    for size in [*range(0, 120, 9), *range(120, len(whole_one), 3500), len(whole_one)]:
        _, folder = received(b"a part")
        (folder / staging.STAGED).write_bytes(whole_one[:size])
        assert staging.undo(folder) and not folder.exists(), size


@pytest.mark.parametrize("code", [sqlite3.SQLITE_BUSY, sqlite3.SQLITE_CANTOPEN, sqlite3.SQLITE_IOERR_READ])
def test_a_list_that_cannot_be_read_for_now_is_no_empty_list(monkeypatch, code):
    """Taken for one, the folder would go, and nothing would name its pictures any more."""
    prepared = staged()
    pictures, connect = pictures_here(), sqlite3.connect

    def unreadable(*given):
        error = sqlite3.OperationalError("not now")
        error.sqlite_errorcode = code
        raise error

    with monkeypatch.context() as patched:
        patched.setattr(sqlite3, "connect", unreadable)
        assert not staging.undo(prepared.folder)
    assert (prepared.folder / staging.STAGED).exists() and pictures_here() == pictures
    with contextlib.closing(connect(prepared.folder / staging.STAGED, isolation_level=None)) as another:
        another.execute("BEGIN EXCLUSIVE")
        with monkeypatch.context() as patched:
            patched.setattr(sqlite3, "connect", lambda path: connect(path, timeout=0))
            assert not staging.undo(prepared.folder)
    assert pictures_here() == pictures
    assert staging.undo(prepared.folder) and left_by_nothing(set())


def test_only_names_the_server_gives_are_ever_removed():
    prepared = staged()
    with contextlib.closing(sqlite3.connect(prepared.folder / staging.STAGED)) as db:
        db.execute("INSERT INTO files VALUES ('../evermind.db')")
        db.commit()
    assert staging.undo(prepared.folder) and db_path().exists()


def test_what_another_program_holds_is_left_with_its_list_for_the_next_time(monkeypatch, caplog):
    prepared = staged()
    held_by_another = held(prepared, "files")[1]["name"]
    unlink = Path.unlink

    def busy(path, missing_ok=False):
        if path.name == held_by_another:
            raise PermissionError(errno.EACCES, "in use")
        unlink(path, missing_ok=missing_ok)

    with monkeypatch.context() as patched:
        patched.setattr(Path, "unlink", busy)
        assert not staging.undo(prepared.folder)
        assert (prepared.folder / staging.STAGED).exists()
    with monkeypatch.context() as patched:
        patched.setattr(staging.shutil, "rmtree", lambda folder: (_ for _ in ()).throw(PermissionError(13, "in use")))
        assert not staging.undo(prepared.folder)
    assert staging.undo(prepared.folder) and left_by_nothing(set())
    assert held_by_another not in caplog.text


ENDINGS = {
    "ready": lambda: staged(), "damaged": lambda: staging.prepare(*received(whole(LINES)[:-300])),
    "names what is not there": lambda: staged([line for line in LINES if line["kind"] != "character"]),
}


@pytest.mark.parametrize("ending", [*ENDINGS, "broken midway", "stopped", "broken at the end"])
def test_no_file_is_held_however_it_ends(monkeypatch, ending):
    """Windows removes no file that is open."""
    opened, connect = [], sqlite3.connect

    class Watched(sqlite3.Connection):
        def __init__(self, *given, **more) -> None:
            super().__init__(*given, **more)
            opened.append(self)

    monkeypatch.setattr(sqlite3, "connect", lambda *given, **more: connect(*given, factory=Watched, **more))

    def broken(*given):
        raise KeyError("a fault")

    if ending == "broken midway":
        monkeypatch.setattr(staging._Staging, "_fact", broken)
    if ending == "broken at the end":
        monkeypatch.setattr(staging._Staging, "_preview", broken)
    reading, folder = received(whole(LINES))
    if ending == "stopped":
        reading.stop.set()
    act = ENDINGS.get(ending, lambda: staging.prepare(reading, folder))
    with contextlib.suppress(AppError, KeyError, importer.Stopped):
        act()
    assert opened
    for db in opened:
        with pytest.raises(sqlite3.ProgrammingError):
            db.execute("SELECT 1")


# --- Beside a person who goes on playing.


def test_the_database_is_read_as_it_is_at_one_moment(monkeypatch):
    """A persona deleted between two questions is in the answer to both."""
    persona_here("Alex", marked=True)
    files, read = received(whole(changed("settings", default_persona=None))), settings_repo.from_rows

    def meanwhile(rows):
        do("DELETE FROM personas")
        return read(rows)

    monkeypatch.setattr(staging.settings_repo, "from_rows", meanwhile)
    prepared = staging.prepare(*files)
    assert here("SELECT * FROM personas") == []
    assert prepared.preview["played_as"] == {"persona": "Alex", "conversations": 2}


@pytest.mark.skipif(not hasattr(sqlite3.Connection, "setconfig"), reason="Python 3.12 is the first to let it")
def test_the_journal_is_left_to_the_person_s_own_connections():
    """The last to close writes it into the database, which then waits for nobody but itself."""
    with staging.home() as home, contextlib.closing(sqlite3.connect(db_path())) as db:
        home.execute("SELECT * FROM settings").fetchall()
        db.execute("INSERT INTO settings (key, value) VALUES ('meanwhile', '1')")
        db.commit()
    journal = db_path().with_name(f"{db_path().name}-wal")
    assert journal.exists() and journal.stat().st_size


def test_the_database_cannot_be_written_to_from_here():
    with staging.home() as home, pytest.raises(sqlite3.OperationalError, match="readonly"):
        home.execute("DELETE FROM settings")


def test_a_person_writes_even_while_their_database_is_read(monkeypatch):
    read, written_then = settings_repo.from_rows, []

    def reading(rows):
        with contextlib.closing(sqlite3.connect(db_path(), timeout=0)) as db:  # it waits for nobody
            db.execute("INSERT INTO settings (key, value) VALUES ('meanwhile', '1')")
            db.commit()
        written_then.append(1)
        return read(rows)

    files = received(whole(LINES))
    monkeypatch.setattr(staging.settings_repo, "from_rows", reading)
    staging.prepare(*files)
    assert written_then == [1] and here("SELECT value FROM settings WHERE key = 'meanwhile'")


class Meanwhile:
    """What is written beside something that takes long. How much of it there is says how fast the computer
    is; that none waits for half of the whole says that nobody is held off."""

    def __init__(self) -> None:
        self.waits, self._began = [], time.perf_counter()
        # The last connection to leave the database writes its journal into it, and waits for the disk: this
        # one stays, so that what a write waits for is the database.
        self._stays = sqlite3.connect(db_path())
        self._stays.execute("SELECT * FROM settings").fetchall()

    async def write(self, writing) -> Any:
        began = time.perf_counter()
        written = await writing
        self.waits.append(time.perf_counter() - began)
        return written

    def none_was_held_off(self, at_least: int) -> None:
        self._stays.close()
        took = time.perf_counter() - self._began
        assert len(self.waits) >= at_least and max(self.waits) < took / 2, (took, self.waits)


async def test_the_server_answers_and_writes_while_a_long_export_is_made_ready():
    # Of many lines: of a few long ones, most of the wait would be for the disk, which others keep busy.
    lines = more_of_a_story(15_000)
    reading, folder = received(gzip.compress(whole(lines), 1))
    task, meanwhile = asyncio.create_task(asyncio.to_thread(staging.prepare, reading, folder)), Meanwhile()

    def play() -> None:
        with contextlib.closing(sqlite3.connect(db_path(), timeout=5)) as db:
            db.execute("INSERT INTO settings (key, value) VALUES (?, '1')", (f"k{len(meanwhile.waits)}",))
            db.commit()

    while not task.done():
        await meanwhile.write(asyncio.to_thread(play))
        await asyncio.sleep(0.005)
    prepared = await task
    meanwhile.none_was_held_off(at_least=4)
    assert len(here("SELECT key FROM settings WHERE key LIKE 'k%'")) == len(meanwhile.waits)
    assert prepared.preview["messages"] == len(of_kind("message", lines))


def test_a_long_export_is_made_ready_without_the_memory_growing_with_it():
    def preparing(stories: int):
        conversation, message, fact = of_kind("conversation")[2], of_kind("message")[2], of_kind("fact")[0]
        lines = list(LINES)
        for story in range(stories):
            its = {"conversation": f"s-{story}"}
            lines.append({**conversation, "id": f"s-{story}"})
            lines += ({**message, **its, "id": f"m-{story}-{n}", "position": n} for n in range(60))
            lines += ({**fact, **its, "id": f"f-{story}-{n}"} for n in range(20))
        reading, folder = received(whole(lines))
        del lines

        class Unkept(ex.References):
            """What the reading keeps of the ids, by design, is left out of the count."""

            def read(self, line) -> None:
                pass

            def close(self) -> None:
                pass

        reading._references = Unkept()
        return lambda: staging.prepare(reading, folder)

    few, many = (peak(preparing(stories)) for stories in (5, 45))
    # Less than 4 KB for each of the conversations, of 80 lines and some 60 KB.
    assert many - few < 40 * 4_000


# --- A long life of both.


class Edition:
    """A storage of the browser edition, and what it exports."""

    def __init__(self, dice: random.Random) -> None:
        self.dice, self.made = dice, 0
        self.personas, self.characters, self.stories, self.ways = {}, {}, {}, {}
        for _ in range(2):
            self.add_character()
            self.add_persona()
        self.overrides, self.default = {}, None

    def id(self, kind: str) -> str:
        self.made += 1
        return f"{kind}-{self.made}"

    def add_persona(self) -> None:
        made = self.id("p")
        self.personas[made] = {**of_kind("persona")[0], "id": made, "name": f"Persona {self.made}"}

    def add_character(self) -> None:
        made = self.id("c")
        self.characters[made] = {**of_kind("character")[0], "id": made, "name": f"Character {self.made}"}

    def add_story(self) -> None:
        made, dice = self.id("s"), self.dice
        if not self.characters:
            return
        line = {**of_kind("conversation")[0], "id": made, "character": dice.choice([*self.characters]),
                "persona": dice.choice([None, *self.personas]), "title": f"Story {made}",
                "forked_from": dice.choice([None, *self.stories]),
                "play_style": dice.choice([*self.ways, "light", "balanced"])}
        messages = [{**of_kind("message")[2], "id": f"{made}-m{n}", "conversation": made, "position": n}
                    for n in range(3)]
        facts = [{**of_kind("fact")[0], "id": f"{made}-f{n}", "conversation": made} for n in range(2)]
        for message in messages:
            message["meta"] = {"context": {"fact_ids": [fact["id"] for fact in facts]}}
        self.stories[made] = {"line": line, "messages": messages, "facts": facts}

    def add_way(self) -> None:
        made = self.id("w")
        self.ways[made] = {**of_kind("settings")[0]["play_styles"]["custom"][0], "id": made, "name": f"Way {made}"}

    def live(self) -> None:
        """One thing a person does there."""
        dice = self.dice
        story = self.stories[dice.choice([*self.stories])] if self.stories else None

        def forget():
            dice.choice(story["facts"])["forgotten_at"] = f"2026-11-09T10:00:{dice.randrange(60):02}+00:00"

        def choose():
            dice.choice(story["messages"])["active_index"] = dice.randrange(4)

        def go_on():
            last = story["messages"][-1]
            story["messages"].append({**last, "id": f"{last['id']}+", "position": last["position"] + 1})

        def rename():
            story["line"]["title"] += "'"

        def edit():
            of = dice.choice([self.personas, self.characters])
            if of:
                dice.choice([*of.values()])["description"] += "."

        def delete():
            of = dice.choice([self.personas, self.characters, self.stories, self.ways])
            if of:
                gone = dice.choice([*of])
                del of[gone]
                if of is self.characters:
                    self.stories = {k: s for k, s in self.stories.items() if s["line"]["character"] != gone}

        def settle():
            self.overrides = {"light": {"history_limit": dice.randrange(1, 4)}} if dice.random() < 0.7 else {}
            self.default = dice.choice([None, *self.personas])
            if self.ways:
                dice.choice([*self.ways.values()])["history_limit"] += 1

        acts = [self.add_story, self.add_story, self.add_persona, self.add_character, self.add_way,
                edit, delete, settle]
        if story:
            acts += [forget, choose, go_on, rename]
        dice.choice(acts)()

    def lines(self) -> list[dict]:
        settings = {**of_kind("settings")[0], "default_persona": self.default, "default_play_style": "light",
                    "play_styles": {"overrides": self.overrides, "custom": [*self.ways.values()]}}
        stories = []
        for story in self.stories.values():
            persona = story["line"]["persona"]
            stories += ({**story["line"], "persona": persona if persona in self.personas else None},
                        *story["messages"], *story["facts"])
        return copy.deepcopy([settings, *of_kind("image"), *self.personas.values(),
                              *self.characters.values(), *stories])

    def things(self) -> dict[tuple[str, str], str]:
        """Each thing that can come, with what it is, all of it."""
        things = {}
        for line in self.lines():
            if line["kind"] in ("persona", "character", "conversation"):
                things[line["kind"], line["id"]] = written(line)
            elif "conversation" in line:
                things["conversation", line["conversation"]] += written(line)
        return things


def test_years_of_imports_bring_each_change_once_and_move_nothing_here():
    """Lived in at random on both sides: after each import, everything that was here is as it was, what
    had come and has not changed does not come again, and what comes is tied to something."""
    dice = random.Random(20261219)
    there, came, imports, brought_back = Edition(dice), {}, 0, 0
    tables = ("characters", "personas", "conversations", "messages", "memories")
    for step in range(260):
        there.live()
        if step % 9 == 4:  # and something is deleted here
            table = dice.choice(("characters", "personas", "conversations"))
            if rows := here(f"SELECT id FROM {table}"):
                do(f"DELETE FROM {table} WHERE id = ?", dice.choice(rows)["id"])
            styles = settings_here()["play_styles"]
            if styles["custom"] and dice.random() < 0.3:
                styles["custom"].pop(dice.randrange(len(styles["custom"])))
                set_here(play_styles=styles)
        if dice.random() > 0.3:
            continue
        imports += 1
        lines, things = there.lines(), there.things()
        before = {table: here(f"SELECT * FROM {table}") for table in tables}
        custom = settings_here()["play_styles"]["custom"]
        prepared = staged(lines)
        ids = {(row["kind"], row["source_id"]) for row in held(prepared, "imported_ids")}
        new = {thing for thing, what in things.items() if came.get(thing) != what}
        stories = {thing for thing in ids if thing[0] == "conversation"}
        assert stories == {thing for thing in new if thing[0] == "conversation"}
        assert new <= ids
        # Anything else that comes is what a conversation that comes is tied to, and is here no more.
        for kind, source in ids - new - {i for i in ids if i[0] == "way"}:
            brought_back += 1
            assert not here(f"SELECT 1 FROM {kind}s WHERE id = ?", local_ids(kind)[source])
            assert source in {line[kind] or there.default for line in of_kind("conversation", lines)
                              if ("conversation", line["id"]) in stories}
        write(prepared)
        came.update({thing: things[thing] for thing in ids if thing in things})
        for table, rows in before.items():
            assert here(f"SELECT * FROM {table}")[:len(rows)] == rows
        assert settings_here()["play_styles"]["custom"][:len(custom)] == custom
        known = {way["id"] for way in settings_here()["play_styles"]["custom"]} | set(ways.BUILT_IN)
        arrived = here("SELECT * FROM conversations ORDER BY rowid")[len(before["conversations"]):]
        assert {row["play_style"] for row in arrived} <= known
        # Every fact a reply names is one of its conversation's.
        for row in here("SELECT conversation_id, meta FROM messages")[len(before["messages"]):]:
            mine = here("SELECT id FROM memories WHERE conversation_id = ? ORDER BY rowid", row["conversation_id"])
            assert json.loads(row["meta"])["context"]["fact_ids"] == [fact["id"] for fact in mine]
        again = staged(lines)
        assert not held(again, "conversations") and not held(again, "characters") and not held(again, "imported_ids")
        assert staging.undo(again.folder)
        shown = here("SELECT avatar_path AS name FROM characters UNION SELECT avatar_path FROM personas"
                     " UNION SELECT wallpaper_path FROM conversations")
        assert {row["name"] for row in shown if row["name"]} <= pictures_here()
    assert imports > 50 and brought_back > 3


def test_the_sample_is_played_here():
    """Written with the foreign keys on and the triggers of the database, it is all there."""
    brought()
    assert [len(here(f"SELECT * FROM {table}")) for table in staging.FILLED] == [2, 1, 2, 2, 3, 11, 7, 4]
    assert here("PRAGMA foreign_key_check") == []
    assert [row["revision"] for row in here("SELECT revision FROM conversations ORDER BY rowid")] == [8, 2, 1]
    assert len(here(f"SELECT * FROM memories WHERE {IN_FORCE}")) == 5
