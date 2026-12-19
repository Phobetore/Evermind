"""Importing an export of the browser edition (docs/EXPORT-FORMAT.md): its third step, once a person has
read what comes and said yes. What import_staging.py made ready goes into their database in one
transaction, all of it or nothing, after a copy of the database as it was. Nothing that is there already
changes, but for what is added to the settings.

Whether an import was written is asked of the database, where each one that was has a row under the
name of its folder, and never guessed from how the writing ended: an error, or a stop, can come while
the database takes it or after. Taken back by mistake, its pictures would be those the database names.

The copy is made in the folder of the import, and takes the place of the one kept of the import before
only once this one is written: whatever ends it before, the last one that was can still be undone.

All of this computes and waits for the disk and for who else writes: it runs in a thread
(``asyncio.to_thread``), and ends with ``Stopped`` when ``stop`` is set.
"""

import contextlib
import json
import logging
import sqlite3
import threading
import time
from collections.abc import Iterator
from pathlib import Path

from ..config import data_dir, db_path
from ..db import BUSY_TIMEOUT_S
from ..errors import IMPORT_STALE, IMPORT_UNSURE, AppError
from ..prompting.ways import FIELDS
from ..repositories import imports as imports_repo
from ..repositories import settings as settings_repo
from ..repositories import ways as ways_repo
from ..repositories.base import dumps, now_iso
from .disk_room import Room
from .import_staging import FILLED, STAGED, Prepared, clear, home, refusals, undo
from .importer import Stopped

logger = logging.getLogger(__name__)

# The database as it was before the last import that was written and changed something, beside it:
# without the pictures, which an import only adds to. A copy has that name in its import's folder too.
BEFORE = "evermind.before-import.db"
# How many steps of SQLite go by between two looks at whether the import was given up.
_STEPS = 5_000
# Seconds between two looks at it while another write holds the database.
_LOOK_EVERY_S = 0.2


def write(prepared: Prepared, stop: threading.Event) -> dict:
    """Writes an import that is ready, and gives it as the list of those done has it. Ended before its
    end, all of it is taken back, and the error is whoever asked's to tell. When even the database
    cannot say whether it was written, everything stays for the next start to settle."""
    try:
        with refusals():
            done = _write(prepared, stop)
    except BaseException:
        if not (done := written(prepared.folder.name)):
            undo(prepared.folder)
            raise
    _put_away(prepared.folder, the_last=True)
    return done


def written(import_id: str) -> dict | None:
    """The import of that id as the database has it, None when it was not written."""
    try:
        with home() as here:
            row = here.execute(f"{imports_repo.DONE} WHERE id = ?", (import_id,)).fetchone()
    except Exception as error:  # noqa: BLE001
        logger.error("whether an import was written could not be read: %s", type(error).__name__)
        raise AppError("Whether this import was written could not be read.", kind=IMPORT_UNSURE) from None
    return imports_repo.to_out(row) if row else None


def settle() -> None:
    """At the start of the server, before any import: what a stop left of one that was not written goes,
    and one that was is put away. Nothing it finds there keeps the server from starting."""
    with _told_and_left("what imports left"):
        folders = data_dir() / "imports"
        for folder in [path for path in folders.iterdir() if path.is_dir()] if folders.is_dir() else []:
            with _told_and_left("the folder of an import"):
                (_put_away if written(folder.name) else undo)(folder)


def _put_away(folder: Path, the_last: bool = False) -> None:
    """Of an import that was written: its copy of the database takes the place of the one kept, and the
    folder goes. Held by another program, either of the two copies leaves it all for the next start:
    what was written is written. ``the_last``: none was written after it. Otherwise one may have been
    meanwhile, whose copy is there: only a newer one takes its place, and the older goes."""
    copy, kept = folder / BEFORE, db_path().with_name(BEFORE)
    with _told_and_left("the copy of the database before an import"):
        if copy.exists() and (the_last or not kept.exists()
                              or copy.stat().st_mtime_ns > kept.stat().st_mtime_ns):
            copy.replace(kept)
        clear(folder)


@contextlib.contextmanager
def _told_and_left(what: str) -> Iterator[None]:
    try:
        yield
    except Exception as error:  # noqa: BLE001
        logger.warning("%s could not be settled: %s", what, type(error).__name__)


def _write(prepared: Prepared, stop: threading.Event) -> dict:
    Room(data_dir()).last(prepared.owed)
    done = {"id": prepared.folder.name, "exported_at": prepared.exported_at, "imported_at": now_iso(),
            "counts": _counts(prepared.preview)}
    with contextlib.closing(
            sqlite3.connect(db_path(), timeout=BUSY_TIMEOUT_S, isolation_level=None)) as db:
        db.execute("PRAGMA foreign_keys = ON")
        db.set_progress_handler(stop.is_set, _STEPS)
        # One that changes nothing has nothing to go back from, and leaves the copy of the one before.
        if prepared.owed:
            db.execute("VACUUM INTO ?", (str(prepared.folder / BEFORE),))
        # Before the transaction: SQLite attaches nothing inside one.
        db.execute("ATTACH DATABASE ? AS staged", (str(prepared.folder / STAGED),))
        _hold(db, stop)
        # All that follows is written, or none of it: left before its COMMIT, the connection takes it back
        # as it closes.
        settings = settings_repo.from_rows(db.execute(settings_repo.STORED))
        _check(db, settings)
        no_persona = not db.execute("SELECT EXISTS (SELECT 1 FROM personas)").fetchone()[0]
        for table in FILLED:
            _add(db, "INSERT", table)
        _add(db, "INSERT OR REPLACE", "imported_ids")
        if no_persona and prepared.default_persona:
            db.execute("UPDATE personas SET is_default = 1 WHERE id = ?", (prepared.default_persona,))
        for setting, value in _settings(prepared, settings):
            db.execute(settings_repo.STORE, (setting, dumps(value)))
        db.execute(
            "INSERT INTO imports (id, export_id, store_id, exported_at, imported_at, counts)"
            " VALUES (?, ?, ?, ?, ?, ?)",
            (done["id"], prepared.export_id, prepared.store_id, done["exported_at"],
             done["imported_at"], dumps(done["counts"])))
        _go_on(stop)
        # Past this, a stop is heard no more: the database takes all of it.
        db.execute("COMMIT")
    return done


def _hold(db: sqlite3.Connection, stop: threading.Event) -> None:
    """Begins the transaction. What is read from then on is still true when it is acted on: the database
    is held from its start, once whoever holds it has let it go, for which it waits as long as a
    person's own write does, and no longer once ``stop`` is set."""
    waits_until = time.monotonic() + BUSY_TIMEOUT_S
    db.execute(f"PRAGMA busy_timeout = {int(_LOOK_EVERY_S * 1000)}").fetchall()
    while True:
        try:
            db.execute("BEGIN IMMEDIATE")
            return
        except sqlite3.OperationalError as error:
            if getattr(error, "sqlite_errorcode", 0) & 0xFF != sqlite3.SQLITE_BUSY or (
                    time.monotonic() > waits_until):
                raise
        _go_on(stop)


def _go_on(stop: threading.Event) -> None:
    if stop.is_set():
        raise Stopped


def _check(db: sqlite3.Connection, settings: dict) -> None:
    """That what the import was made ready from is still here: a conversation would be tied to nothing,
    or play another way than the one it played."""
    here = {way["id"]: way for way in ways_repo.every(settings)}
    for kind, its_id, fields in db.execute("SELECT kind, id, fields FROM staged.relied").fetchall():
        if kind == "way":
            there = its_id in here
        elif kind == "built_in":
            there = {name: here[its_id][name] for name in FIELDS} == json.loads(fields)
        else:
            table = {"character": "characters", "persona": "personas"}[kind]
            there = db.execute(f"SELECT 1 FROM main.{table} WHERE id = ?", (its_id,)).fetchone()
        if not there:
            raise AppError("Something has changed here since this export was checked: import it again.",
                           kind=IMPORT_STALE)


def _add(db: sqlite3.Connection, how: str, table: str) -> None:
    """The rows of a staged table, in their order, which some are read by. The columns by their names: an
    update may have put them in another order."""
    columns = ", ".join(
        f'"{name}"' for name, in db.execute("SELECT name FROM pragma_table_info(?, 'main')", (table,)))
    db.execute(f"{how} INTO main.{table} ({columns})"
               f" SELECT {columns} FROM staged.{table} ORDER BY rowid")


def _settings(prepared: Prepared, here: dict) -> Iterator[tuple[str, object]]:
    """What goes into the settings, as they are now: what is there stays."""
    if prepared.ways:
        yield "play_styles", ways_repo.with_more(here, prepared.ways)
    if prepared.global_instructions and not str(here["global_instructions"] or "").strip():
        yield "global_instructions", prepared.global_instructions


def _counts(preview: dict) -> dict[str, int]:
    """How many of each kind came, by the names the preview gives them."""
    return {**{kind: preview[kind]["new"] + preview[kind]["copies"]
               for kind in ("characters", "personas", "conversations", "ways")},
            **{kind: preview[kind] for kind in ("messages", "facts", "images")}}
