"""An import written in one block (services/import_writing.py): all of it or nothing, whatever ends it
and whenever, and what is here already never moves."""

import contextlib
import json
import os
import shutil
import sqlite3
import sys
import threading
import time
from pathlib import Path

import pytest

from app.config import data_dir, db_path, media_dir
from app.db import init_db
from app.errors import AppError
from app.prompting import ways
from app.services import disk_room, importer
from app.services import import_staging as staging
from app.services import import_writing as writing

from .test_import_staging import (
    LINES,
    STORE,
    Disk,
    changed,
    delete_here,
    do,
    everything,
    held,
    here,
    left_by_nothing,
    local_ids,
    moving,
    of_kind,
    persona_here,
    pictures_here,
    playing,
    received,
    refusal,
    set_here,
    settings_here,
    staged,
    used,
)


@pytest.fixture(autouse=True)
async def _a_home_of_its_own(tmp_path, monkeypatch):
    monkeypatch.setenv("EVERMIND_DATA_DIR", str(tmp_path / "home"))
    await init_db()


def write(prepared, stop: threading.Event | None = None) -> dict:
    return writing.write(prepared, stop or threading.Event())


def brought(lines=LINES) -> dict:
    return write(staged(lines))


def copy_of_before() -> Path:
    return db_path().with_name("evermind.before-import.db")


def dump(path: Path) -> list[str]:
    """All a database holds, in an order that a copy of it shares."""
    with contextlib.closing(sqlite3.connect(path)) as db:
        return sorted(db.iterdump())


def as_before(before: list[str], pictures: set[str], copied: list[str] | None = None) -> bool:
    """The database and its pictures are what they were, the copy kept of it too, and nothing is left
    beside them."""
    return (everything() == before and left_by_nothing(pictures)
            and (dump(copy_of_before()) if copy_of_before().exists() else None) == copied
            and {path.name for path in data_dir().iterdir()} <= {
                "evermind.db", "evermind.db-wal", "evermind.db-shm", "evermind.log",
                "evermind.before-import.db", "imports", "media"})


# --- Whole.


def test_all_that_was_ready_is_there_and_nothing_else_is():
    set_here(update_check=False)
    persona_here("Alex", marked=True)
    prepared = staged()
    ready = {table: held(prepared, table) for table in (*staging.FILLED, "imported_ids")}
    pictures = pictures_here()
    done = write(prepared)

    for table, rows in ready.items():
        there = here(f"SELECT * FROM {table} ORDER BY rowid")
        if table == "personas":
            assert there.pop(0)["name"] == "Alex"
        if table == "conversations":  # counted by the database as the messages are written
            assert [row.pop("revision") for row in there] == [8, 2, 1]
            rows = [{name: row[name] for name in row if name != "revision"} for row in rows]
        assert there == rows, table
    assert here("PRAGMA foreign_key_check") == []
    assert here("SELECT * FROM imports") == [{
        "id": prepared.folder.name, "export_id": prepared.export_id, "store_id": STORE,
        "exported_at": prepared.exported_at, "imported_at": done["imported_at"],
        "counts": json.dumps(done["counts"])}]
    assert set(settings_here()) and settings_here()["update_check"] is False
    assert settings_here()["play_styles"]["custom"] == prepared.ways
    # The pictures are now those of the database, and the folder is needed no more.
    assert pictures_here() == pictures and len(pictures) == 3
    assert left_by_nothing(pictures)


def test_it_tells_what_came_by_the_names_the_preview_has():
    done = brought()
    assert list(done) == ["id", "exported_at", "imported_at", "counts"]
    assert done["counts"] == {"characters": 2, "personas": 2, "conversations": 3, "ways": 3,
                              "messages": 11, "facts": 5, "images": 3}
    again = staged(changed("conversation", title="The storm"))
    assert again.preview["last_import"] == {name: done[name] for name in
                                            ("exported_at", "imported_at", "counts")}
    # A copy has come as much as what is new has, and what was left aside has not.
    assert moving(again)["conversations"] == (0, 2, 1)
    assert write(again)["counts"] == {
        "characters": 0, "personas": 0, "conversations": 1, "ways": 0, "messages": 8, "facts": 3,
        "images": 1}


def test_the_rows_keep_the_order_of_the_file():
    """A lorebook and the facts of one second are read by it."""
    entries = of_kind("character")[0]["lore_entries"]
    many = [{**entries[0], "content": f"Entry {n}", "origin": None} for n in range(40)]
    facts = [{**of_kind("fact")[0], "id": f"f-{n}", "content": f"Fact {n}"} for n in range(40)]
    brought([*changed("character", lore_entries=many), *facts])
    character = local_ids("character")[of_kind("character")[0]["id"]]
    told = here("SELECT content FROM lore_entries WHERE character_id = ? ORDER BY created_at, rowid",
                character)
    assert [row["content"] for row in told] == [f"Entry {n}" for n in range(40)]
    told = here("SELECT content FROM memories WHERE content LIKE 'Fact %' ORDER BY rowid")
    assert [row["content"] for row in told] == [f"Fact {n}" for n in range(40)]


def test_each_value_goes_to_its_column_whatever_their_order_is_here():
    """A column added by a later update comes last in a database that had the others, and where the
    file of the update says in a new one."""
    prepared = staged()
    do("ALTER TABLE memory_summaries RENAME COLUMN own TO own_before")
    do("ALTER TABLE memory_summaries ADD COLUMN own TEXT NOT NULL DEFAULT ''")
    do("ALTER TABLE memory_summaries DROP COLUMN own_before")
    with contextlib.closing(sqlite3.connect(prepared.folder / staging.STAGED)) as db:
        db.execute("CREATE TABLE other AS SELECT own, typed, summary, position, conversation_id"
                   " FROM memory_summaries")
        db.execute("DROP TABLE memory_summaries")
        db.execute("ALTER TABLE other RENAME TO memory_summaries")
        db.commit()
    write(prepared)
    for line, row in zip(of_kind("summary"), here("SELECT * FROM memory_summaries"), strict=True):
        assert [row[name] for name in ("position", "summary", "typed", "own")] == [
            line[name] for name in ("position", "summary", "typed", "own")]


# --- What changed here between the preview and the yes.


def test_a_way_changed_or_made_here_meanwhile_is_kept():
    set_here(play_styles={"overrides": {}, "custom": [{"id": "mine", "name": "Mine", **ways.BUILT_IN["light"]}]})
    prepared = staged()
    meanwhile = {"overrides": {"maximum": {"history_limit": 3}}, "custom": [
        {"id": "mine", "name": "Mine, slower", **ways.BUILT_IN["light"], "history_limit": 5},
        {"id": "other", "name": "Other", **ways.BUILT_IN["light"]}]}
    set_here(play_styles=meanwhile, default_play_style="mine", auto_memory=False)
    write(prepared)
    styles = settings_here()["play_styles"]
    assert styles["overrides"] == meanwhile["overrides"]
    assert styles["custom"] == [*meanwhile["custom"], *prepared.ways]
    assert (settings_here()["default_play_style"], settings_here()["auto_memory"]) == ("mine", False)


@pytest.mark.parametrize(("typed", "kept"), [("Be brief.", "Be brief."), (" \n ", None), (None, None)])
def test_the_general_instructions_typed_meanwhile_are_kept(typed, kept):
    prepared = staged()
    theirs = of_kind("settings")[0]["global_instructions"]
    assert prepared.global_instructions == theirs
    set_here(global_instructions=typed)
    write(prepared)
    assert settings_here()["global_instructions"] == (kept or theirs)


def test_the_persona_is_marked_by_whether_there_is_one_at_the_writing():
    prepared = staged()
    persona_here("Alex")
    write(prepared)
    assert [row["is_default"] for row in here("SELECT is_default FROM personas")] == [0, 0, 0]


def test_the_persona_is_marked_where_there_is_none():
    prepared = staged()
    write(prepared)
    marked = here("SELECT id FROM personas WHERE is_default = 1")
    assert [row["id"] for row in marked] == [prepared.default_persona]


def test_what_the_preview_said_would_stay_is_not_taken_though_it_went_meanwhile():
    """The person said yes to what they had read."""
    persona_here("Alex", marked=True)
    set_here(global_instructions="Be brief.")
    prepared = staged()
    assert prepared.preview["settings_taken"] == {}
    do("DELETE FROM personas")
    set_here(global_instructions="")
    write(prepared)
    assert settings_here()["global_instructions"] == ""
    assert here("SELECT id FROM personas WHERE is_default = 1") == []


def tied_to(kind: str, n: int) -> tuple[staging.Prepared, str]:
    """An import of a conversation that has changed, tied to what came before of that kind, and the id
    of that here."""
    brought()
    prepared = staged(changed("conversation", n, title="The storm"))
    relied = [row["id"] for row in held(prepared, "relied") if row["kind"] == kind]
    assert len(relied) == 1
    return prepared, relied[0]


@pytest.mark.parametrize(("kind", "n"), [("character", 0), ("persona", 0), ("way", 1)])
def test_what_a_conversation_is_tied_to_and_is_gone_makes_the_import_stale(kind, n):
    prepared, _ = tied_to(kind, n)
    delete_here(kind, next(source for source, local in local_ids(kind).items()
                           if local == _))
    before, pictures = everything(), pictures_here() - {row["name"] for row in held(prepared, "files")}
    copied = dump(copy_of_before())
    assert refusal(lambda: write(prepared)) == {"kind": "import_stale"}
    assert as_before(before, pictures, copied)


def test_a_built_in_way_that_plays_otherwise_now_makes_the_import_stale():
    prepared = staged(playing("immersive"))
    relied, = held(prepared, "relied")
    assert (relied["kind"], relied["id"]) == ("built_in", "immersive")
    set_here(play_styles={"overrides": {"immersive": {"history_limit": 7}}, "custom": []})
    before = everything()
    assert refusal(lambda: write(prepared)) == {"kind": "import_stale"}
    assert as_before(before, set())


def test_a_conversation_tied_to_nothing_does_not_come_in_silently():
    """The database asks for what each row names to be there, on this connection as on every other."""
    prepared, before = staged(), everything()
    with contextlib.closing(sqlite3.connect(prepared.folder / staging.STAGED)) as db:
        db.execute("UPDATE conversations SET character_id = 'nobody' WHERE title = ''")
        db.commit()
    with pytest.raises(sqlite3.IntegrityError, match="FOREIGN KEY"):
        write(prepared)
    assert as_before(before, set())


def test_one_changed_and_put_back_makes_nothing_stale():
    prepared = staged(playing("immersive"))
    its_own = ways.BUILT_IN["immersive"]["history_limit"]
    set_here(play_styles={"overrides": {"immersive": {"history_limit": its_own}}, "custom": []})
    assert write(prepared)["counts"]["conversations"] == 3


# --- The copy kept of the database before.


def test_the_database_before_is_kept_and_kept_anew_at_each_import():
    persona_here("Alex")
    before = dump(db_path())
    brought()
    assert dump(copy_of_before()) == before
    before = dump(db_path())
    brought(changed("persona", name="Irene"))
    assert dump(copy_of_before()) == before


def test_an_import_of_the_general_instructions_alone_has_its_copy():
    """It changes something here: what is gone back to is the database before it, not before another."""
    lines = changed("settings", global_instructions="Be brief.")
    brought()
    set_here(global_instructions="")
    before = dump(db_path())
    assert set(brought(lines)["counts"].values()) == {0}
    assert settings_here()["global_instructions"] == "Be brief." and dump(copy_of_before()) == before


@contextlib.contextmanager
def holding(monkeypatch):
    """The copy kept is held open by another program, a backup or a viewer, which Windows lets nobody
    replace."""
    replace = Path.replace

    def held_open(path, target):
        if Path(target).name == copy_of_before().name:
            raise PermissionError(13, "The process cannot access the file", str(target))
        return replace(path, target)

    with monkeypatch.context() as patched:
        patched.setattr(Path, "replace", held_open)
        yield


def test_an_import_is_done_though_the_copy_kept_is_held_and_the_next_start_puts_its_own(monkeypatch, caplog):
    brought()
    copied, before = dump(copy_of_before()), dump(db_path())
    prepared = staged(changed("persona", name="Irene"))
    pictures = pictures_here()
    with holding(monkeypatch):
        assert write(prepared)["counts"]["personas"] == 1
        assert dump(copy_of_before()) == copied
        assert "the copy of the database before an import" in caplog.text and "PermissionError" in caplog.text
        writing.settle()  # still held
        assert prepared.folder.exists() and dump(copy_of_before()) == copied
    writing.settle()
    assert dump(copy_of_before()) == before
    assert left_by_nothing(pictures) and len(here("SELECT * FROM imports")) == 2


@pytest.mark.skipif(sys.platform != "win32", reason="elsewhere a file that is open can be replaced")
def test_a_copy_really_held_open_does_not_fail_the_import():
    brought()
    copied = dump(copy_of_before())
    with copy_of_before().open("rb"):
        brought(changed("persona", name="Irene"))
    assert dump(copy_of_before()) == copied
    writing.settle()
    assert dump(copy_of_before()) != copied and not list((data_dir() / "imports").iterdir())


@pytest.mark.parametrize("first", ["the older", "the newer"])
@pytest.mark.parametrize("behind", [1, 2])
def test_a_folder_left_behind_does_not_bring_an_older_copy_back(monkeypatch, behind, first):
    """The copy kept was held as one import was written, or as two were: the one kept in the end is that
    of the last, whichever folder is looked at first."""
    brought()
    folders = []
    for n in range(2):
        prepared, before = staged(changed("persona", name=f"Irene {n}")), dump(db_path())
        with holding(monkeypatch) if n < behind else contextlib.nullcontext():
            write(prepared)
        folders.append(prepared.folder)
    assert [folder.exists() for folder in folders] == [True, behind == 2]
    iterdir = Path.iterdir

    def in_that_order(path):
        found = list(iterdir(path))
        if path.name == "imports":
            found.sort(key=folders.index, reverse=first == "the newer")
        return iter(found)

    with monkeypatch.context() as patched:
        patched.setattr(Path, "iterdir", in_that_order)
        writing.settle()
    assert dump(copy_of_before()) == before and not list((data_dir() / "imports").iterdir())


def test_the_copy_of_the_import_just_written_is_the_last_one_whatever_the_clock_says():
    """That of the one before may be dated later, by a clock that was wrong then."""
    brought()
    os.utime(copy_of_before(), (4e9, 4e9))
    before = dump(db_path())
    brought(changed("persona", name="Irene"))
    assert dump(copy_of_before()) == before


def test_an_import_that_brings_nothing_leaves_the_copy_of_the_one_before():
    """It changes nothing that would be gone back to, and has not asked the room of a copy."""
    brought()
    copied, before = dump(copy_of_before()), {table: here(f"SELECT * FROM {table}") for table in staging.FILLED}
    prepared = staged()
    assert not prepared.owed
    assert set(write(prepared)["counts"].values()) == {0}
    assert dump(copy_of_before()) == copied
    assert {table: here(f"SELECT * FROM {table}") for table in staging.FILLED} == before
    assert len(here("SELECT * FROM imports")) == 2


def test_a_copy_that_cannot_be_written_leaves_the_one_before_and_writes_nothing(monkeypatch):
    brought()
    copied, before, pictures = dump(copy_of_before()), everything(), pictures_here()
    prepared = staged(changed("persona", name="Irene"))

    class Broken(sqlite3.Connection):
        def execute(self, sql, *given):
            if sql.startswith("VACUUM INTO"):
                Path(given[0][0]).write_bytes(b"half a copy")
                raise sqlite3.OperationalError("disk I/O error")
            return super().execute(sql, *given)

    with broken_by(monkeypatch, Broken), pytest.raises(sqlite3.OperationalError):
        write(prepared)
    assert as_before(before, pictures, copied)


def test_an_import_the_disk_has_no_room_for_says_how_much_and_leaves_nothing(monkeypatch):
    prepared, before = staged(), everything()
    monkeypatch.setattr(disk_room.shutil, "disk_usage",
                        Disk(used() + disk_room.SPARE + prepared.owed - 1234))
    assert refusal(lambda: write(prepared)) == {"kind": "import_no_room", "to_free": 1234}
    assert as_before(before, set()) and not copy_of_before().exists()


# --- Ended before its end.


@contextlib.contextmanager
def broken_by(monkeypatch, factory):
    """Every connection made meanwhile is one of that class."""
    connect = sqlite3.connect
    with monkeypatch.context() as patched:
        patched.setattr(sqlite3, "connect", lambda *given, **more: connect(*given, factory=factory, **more))
        yield


def breaking(at: int, error: BaseException, after: bool = False):
    """A connection that breaks at the thing asked of it after so many, before it is done or once it is.
    Gives its class, and what was asked."""
    asked = []

    class Breaking(sqlite3.Connection):
        def execute(self, sql, *given):
            asked.append(sql)
            if len(asked) == at + 1:
                if after:
                    super().execute(sql, *given)
                raise error
            return super().execute(sql, *given)

    return Breaking, asked


def test_a_fault_at_any_step_leaves_everything_as_it_was(monkeypatch):
    """Before each thing asked of the database, then once it was done, the last one included."""
    brought()
    before, pictures, copied = everything(), pictures_here(), dump(copy_of_before())
    lines = changed("conversation", title="The storm")
    reached = set()
    for after in (False, True):
        for at in range(100):
            prepared = staged(lines)
            assert pictures_here() > pictures
            # What SQLite says of a page it cannot read, as it says it: with no code of its own.
            factory, asked = breaking(at, sqlite3.OperationalError("disk I/O error"), after)
            try:
                with broken_by(monkeypatch, factory):
                    write(prepared)
            except sqlite3.OperationalError:
                reached.add(asked[at].split("(")[0])
                assert as_before(before, pictures, copied), asked[at]
            else:
                break
        else:
            pytest.fail("it never came to its end")
        # Written: once the database had taken it, nothing that breaks takes it back.
        if after:
            assert asked[at] == "COMMIT"
        else:
            assert "COMMIT" in reached
        assert moving(staged(lines))["conversations"] == (0, 3, 0)
        assert {row["name"] for row in here("SELECT wallpaper_path AS name FROM conversations")
                if row["name"]} <= pictures_here()
        # Taken back by hand, for the faults that follow.
        assert dump(copy_of_before()) == sorted(before)
        shutil.copyfile(copy_of_before(), db_path())
        for name in pictures_here() - pictures:
            (media_dir() / name).unlink()
        for folder in (data_dir() / "imports").iterdir():
            shutil.rmtree(folder)
        assert sorted(everything()) == sorted(before)
        before, copied = everything(), dump(copy_of_before())
    assert len(reached) > 12 and "VACUUM INTO ?" in reached


@pytest.mark.parametrize("error", [MemoryError(), OSError(28, "No space left on device"), KeyError("a title"),
                                   OverflowError("string longer than INT_MAX bytes")])
def test_an_error_of_any_kind_leaves_everything_as_it_was(monkeypatch, error):
    prepared, before = staged(), everything()

    class Breaking(sqlite3.Connection):
        def execute(self, sql, *given):
            if sql.startswith("INSERT INTO main.memories"):
                raise error
            return super().execute(sql, *given)

    with broken_by(monkeypatch, Breaking), pytest.raises((AppError, MemoryError, KeyError)):
        write(prepared)
    assert as_before(before, set())


def test_an_error_that_comes_once_it_is_written_does_not_take_it_back(monkeypatch):
    """Nor the pictures, which are those of the database by then."""
    prepared = staged()
    pictures = pictures_here()

    class Late(sqlite3.Connection):
        def execute(self, sql, *given):
            done = super().execute(sql, *given)
            if sql == "COMMIT":
                raise MemoryError
            return done

    with broken_by(monkeypatch, Late):
        done = write(prepared)
    assert [row["id"] for row in here("SELECT id FROM imports")] == [done["id"]] == [prepared.folder.name]
    assert done["counts"]["messages"] == 11 == len(here("SELECT * FROM messages"))
    assert left_by_nothing(pictures) and len(pictures) == 3


@pytest.mark.parametrize("taken", [False, True])
@pytest.mark.parametrize("error", [sqlite3.OperationalError("unable to open database file"), MemoryError()])
def test_when_nothing_says_whether_it_was_written_all_is_left_for_the_next_start(monkeypatch, taken, error):
    prepared, before = staged(), everything()
    pictures = pictures_here()

    class Gone(sqlite3.Connection):
        gone = False

        def execute(self, sql, *given):
            if Gone.gone:
                raise error
            if sql == "COMMIT":
                Gone.gone = True
                if taken:
                    super().execute(sql)
                raise sqlite3.OperationalError("disk I/O error")
            return super().execute(sql, *given)

    with broken_by(monkeypatch, Gone):
        assert refusal(lambda: write(prepared)) == {"kind": "import_unsure"}
    assert prepared.folder.exists() and pictures_here() == pictures
    writing.settle()
    if taken:
        assert len(here("SELECT * FROM messages")) == 11
        assert left_by_nothing(pictures)
    else:
        assert as_before(before, set())


class Stopping(threading.Event):
    """Set once it was looked at so many times."""

    def __init__(self, after: int) -> None:
        super().__init__()
        self.after = after

    def is_set(self) -> bool:
        self.after -= 1
        return self.after < 0


def test_a_stop_at_any_step_leaves_everything_as_it_was(monkeypatch):
    brought()
    before, pictures, copied = everything(), pictures_here(), dump(copy_of_before())
    monkeypatch.setattr(writing, "_STEPS", 60)
    lines, ended = changed("conversation", title="The storm"), 0
    for after in range(0, 3000, 5):
        prepared = staged(lines)
        try:
            write(prepared, Stopping(after))
        except importer.Stopped:
            ended += 1
            assert as_before(before, pictures, copied), after
        else:
            break
    else:
        pytest.fail("it never came to its end")
    assert ended > 20


def a_long_one(messages: int) -> staging.Prepared:
    message = {**of_kind("message")[1], "conversation": "id-29", "meta": {}}
    return staged([*LINES, *({**message, "id": f"m-{n}", "position": n + 1} for n in range(messages))])


@pytest.mark.parametrize("during", ["VACUUM INTO ?", "INSERT INTO main.messages"])
def test_a_stop_is_heard_in_the_middle_of_what_takes_long(monkeypatch, during):
    """What the database is doing is interrupted, not waited for, and the copy of the last import that
    was written is still the one kept."""
    write(a_long_one(6_000) if during.startswith("VACUUM") else staged(changed("persona", name="Ida")))
    copied = dump(copy_of_before())
    prepared = a_long_one(6_000) if during.startswith("INSERT") else staged(changed("persona", name="Irene"))
    before, stop, interrupted = everything(), threading.Event(), []

    class Watched(sqlite3.Connection):
        def execute(self, sql, *given):
            if not sql.startswith(during):
                return super().execute(sql, *given)
            stop.set()
            try:
                return super().execute(sql, *given)
            except sqlite3.OperationalError as error:
                interrupted.append(error.sqlite_errorcode)
                raise

    pictures = pictures_here() - {row["name"] for row in held(prepared, "files")}
    with broken_by(monkeypatch, Watched), pytest.raises(importer.Stopped):
        write(prepared, stop)
    assert interrupted == [sqlite3.SQLITE_INTERRUPT]
    assert as_before(before, pictures, copied)


@pytest.mark.parametrize(("at", "heard"), [("INSERT INTO imports", True), ("COMMIT", False)])
def test_a_stop_is_heard_until_the_database_takes_it(monkeypatch, at, heard):
    """Of one too small for any of its steps to be interrupted. Past that, what is written is written,
    and told as such."""
    prepared, stop, before = staged(), threading.Event(), everything()

    class Watched(sqlite3.Connection):
        def execute(self, sql, *given):
            if sql.startswith(at):
                stop.set()
            return super().execute(sql, *given)

    with broken_by(monkeypatch, Watched):
        if heard:
            with pytest.raises(importer.Stopped):
                write(prepared, stop)
            assert as_before(before, set())
        else:
            assert write(prepared, stop)["id"] == here("SELECT id FROM imports")[0]["id"]


# --- Beside a person who goes on playing.


@contextlib.contextmanager
def a_write_held():
    """Another write that holds the database until it is let go."""
    with contextlib.closing(sqlite3.connect(db_path(), isolation_level=None)) as db:
        db.execute("BEGIN IMMEDIATE")
        db.execute("INSERT INTO settings (key, value) VALUES ('theirs', '1')")
        yield db
        if db.in_transaction:
            db.execute("COMMIT")


def test_the_settings_are_read_once_no_one_else_can_change_them(monkeypatch):
    """A way the person makes as the import waits for them is there beside those that come."""
    waits, connect = threading.Event(), sqlite3.connect

    class Waiting(sqlite3.Connection):
        def execute(self, sql, *given):
            try:
                return super().execute(sql, *given)
            except sqlite3.OperationalError:
                waits.set()
                raise

    prepared = staged()
    mine = {"id": "mine", "name": "Mine", **ways.BUILT_IN["light"]}
    with contextlib.closing(connect(db_path(), isolation_level=None)) as db, broken_by(monkeypatch, Waiting):
        db.execute("BEGIN IMMEDIATE")
        db.execute("INSERT OR REPLACE INTO settings (key, value) VALUES ('play_styles', ?)",
                   (json.dumps({"overrides": {}, "custom": [mine]}),))
        thread = threading.Thread(target=write, args=(prepared,))
        thread.start()
        assert waits.wait(30)
        db.execute("COMMIT")
        thread.join(30)
    assert settings_here()["play_styles"]["custom"] == [mine, *prepared.ways]


def test_it_waits_for_a_write_of_the_person_s():
    prepared = staged()
    with a_write_held() as db:
        thread = threading.Thread(target=write, args=(prepared,))
        thread.start()
        time.sleep(0.6)
        assert thread.is_alive()
        db.execute("COMMIT")
        thread.join(10)
    assert here("SELECT value FROM settings WHERE key = 'theirs'") and len(here("SELECT * FROM messages")) == 11


def test_a_stop_while_it_waits_for_one_is_heard():
    prepared, stop, ended = staged(), threading.Event(), []

    def waiting() -> None:
        try:
            write(prepared, stop)
        except importer.Stopped:
            ended.append(time.monotonic())

    with a_write_held():
        thread = threading.Thread(target=waiting)
        thread.start()
        time.sleep(0.6)
        assert thread.is_alive()
        stopped = time.monotonic()
        stop.set()
        thread.join(30)
        # Long before it would have waited no more.
        assert ended and ended[0] - stopped < writing.BUSY_TIMEOUT_S / 2
    assert left_by_nothing(set()) and not here("SELECT * FROM imports")


def test_it_waits_no_longer_than_a_person_s_own_write_would(monkeypatch):
    monkeypatch.setattr(writing, "BUSY_TIMEOUT_S", 0.5)
    prepared = staged()
    with a_write_held():
        with pytest.raises(sqlite3.OperationalError, match="locked"):
            write(prepared)
        assert left_by_nothing(set())
    assert not here("SELECT * FROM imports")


@pytest.mark.parametrize("ending", ["whole", "broken", "stopped"])
def test_no_file_is_held_however_it_ends(monkeypatch, ending):
    """Windows removes no file that is open."""
    opened, stop = [], threading.Event()

    class Watched(sqlite3.Connection):
        def __init__(self, *given, **more) -> None:
            super().__init__(*given, **more)
            opened.append(self)

        def execute(self, sql, *given):
            if sql.startswith("INSERT INTO main.messages"):
                if ending == "broken":
                    raise KeyError("a fault")
                if ending == "stopped":
                    stop.set()
            return super().execute(sql, *given)

    prepared = staged()
    with broken_by(monkeypatch, Watched), contextlib.suppress(KeyError, importer.Stopped):
        write(prepared, stop)
    assert opened and not prepared.folder.exists()
    for db in opened:
        with pytest.raises(sqlite3.ProgrammingError):
            db.execute("SELECT 1")


# --- What a stop of the server left, at its next start.


def test_a_start_takes_back_what_was_not_written_and_keeps_what_was(monkeypatch):
    before, left = everything(), staged()
    with monkeypatch.context() as patched:  # stopped once it was written, before its folder was removed
        patched.setattr(writing, "clear", lambda folder: False)
        kept = write(staged(changed("settings", default_persona=None)))
    kept_pictures = pictures_here() - {row["name"] for row in held(left, "files")}
    assert len(list((data_dir() / "imports").iterdir())) == 2
    written_one = everything()
    writing.settle()
    assert left_by_nothing(kept_pictures) and len(kept_pictures) == 3
    assert everything() == written_one != before and len(here("SELECT * FROM imports")) == 1
    writing.settle()
    assert left_by_nothing(kept_pictures) and kept["id"] == here("SELECT id FROM imports")[0]["id"]


@pytest.mark.parametrize("written", [False, True])
def test_a_server_killed_as_it_writes_leaves_the_right_copy_at_its_next_start(monkeypatch, written):
    """That of the last import that was written: the one before it, or this one when the database had
    taken it."""
    brought()
    before, copied, pictures = everything(), dump(copy_of_before()), pictures_here()
    lines = changed("conversation", title="The storm")

    class Killed(sqlite3.Connection):
        def execute(self, sql, *given):
            if sql == "COMMIT" and written:
                super().execute(sql)
            if sql == "COMMIT":
                raise KeyboardInterrupt
            return super().execute(sql, *given)

    prepared = staged(lines)
    with monkeypatch.context() as patched:
        # Nothing more is done of it.
        patched.setattr(writing, "written", lambda import_id: None)
        patched.setattr(writing, "undo", lambda folder: False)
        with broken_by(monkeypatch, Killed), pytest.raises(KeyboardInterrupt):
            write(prepared)
    assert (prepared.folder / copy_of_before().name).exists() and dump(copy_of_before()) == copied
    writing.settle()
    if written:
        assert dump(copy_of_before()) == sorted(before) != copied
        assert left_by_nothing(pictures_here()) and moving(staged(lines))["conversations"] == (0, 3, 0)
    else:
        assert as_before(before, pictures, copied)


def test_nothing_that_was_left_keeps_the_server_from_starting(monkeypatch, caplog):
    left = staged()
    folders = data_dir() / "imports"
    (folders / "a file").write_text("none of ours")
    (folders / "aa").mkdir()
    (folders / "ab").mkdir()
    (folders / "ab" / staging.STAGED).mkdir()
    undo = staging.undo

    def broken(folder):
        if folder.name == "aa":
            raise RuntimeError("the name of a story")
        return undo(folder)

    monkeypatch.setattr(writing, "undo", broken)
    writing.settle()
    assert not left.folder.exists() and pictures_here() == set()
    assert (folders / "aa").exists() and (folders / "a file").exists()
    assert "RuntimeError" in caplog.text and "story" not in caplog.text


def test_a_start_that_cannot_look_at_what_was_left_starts_all_the_same(monkeypatch, caplog):
    left = staged()

    def refused(path):
        raise PermissionError(13, "Permission denied")

    with monkeypatch.context() as patched:
        patched.setattr(Path, "iterdir", refused)
        writing.settle()
    assert left.folder.exists() and "PermissionError" in caplog.text
    writing.settle()
    assert left_by_nothing(set())


def test_a_start_that_cannot_ask_the_database_leaves_it_all_for_the_next(monkeypatch):
    left = staged()
    pictures = pictures_here()

    class Unreadable(sqlite3.Connection):
        def execute(self, sql, *given):
            raise sqlite3.OperationalError("unable to open database file")

    with broken_by(monkeypatch, Unreadable):
        writing.settle()
    assert left.folder.exists() and pictures_here() == pictures
    writing.settle()
    assert left_by_nothing(set())


def test_a_start_with_nothing_left_does_nothing():
    before = everything()
    writing.settle()
    (data_dir() / "imports").mkdir()
    writing.settle()
    assert as_before(before, set())


def test_a_part_removed_meanwhile_leaves_nothing():
    """What is received is in a folder anyone can open."""
    reading, folder = received(b"", b"")
    (folder / "1.part").unlink()
    with pytest.raises((AppError, OSError)):
        staging.prepare(reading, folder)
    assert left_by_nothing(set())
