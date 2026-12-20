"""The update that remembers what each import of an export brought, and the id a conversation that came
had there: two tables that name nothing of the rest of the database, one column, and a database the
release before still runs on."""

import shutil
import sqlite3

import pytest

from app import db

from .test_calls_migration import everything, rows, run

MIGRATION = "027_imports.sql"
REAL_MIGRATIONS = db.MIGRATIONS_DIR


@pytest.fixture()
def start(tmp_path, monkeypatch):
    """Starts on the migrations before this update, then again with ``files`` added."""
    folder = tmp_path / "migrations"
    folder.mkdir()
    for path in REAL_MIGRATIONS.glob("*.sql"):
        if path.name < MIGRATION:
            shutil.copy(path, folder / path.name)
    monkeypatch.setenv("EVERMIND_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setattr(db, "MIGRATIONS_DIR", folder)

    async def start(*files):
        for name in files:
            shutil.copy(REAL_MIGRATIONS / name, folder / name)
        await db.init_db()

    return start


def a_story() -> None:
    run("INSERT INTO characters (id, name, created_at, updated_at)"
        " VALUES ('serana', 'Serana', '2026-01-01', '2026-01-01')")
    run("INSERT INTO conversations (id, character_id, title, created_at, updated_at)"
        " VALUES ('story', 'serana', 'The inn', '2026-01-01', '2026-01-01')")
    run("INSERT INTO messages (id, conversation_id, role, variants, position, created_at)"
        " VALUES ('m1', 'story', 'user', '[\"Hello.\"]', 0, '2026-01-01')")


def imported(kind: str = "character", source: str = "id-7", local: str = "serana") -> None:
    run("INSERT INTO imported_ids (store_id, kind, source_id, local_id, print)"
        " VALUES ('id-2', ?, ?, ?, 'abc')", (kind, source, local))


def columns(table: str) -> dict[str, tuple]:
    return {r["name"]: (r["type"], r["notnull"], r["pk"])
            for r in rows(f"PRAGMA table_info({table})")}


async def test_the_tables_are_there_and_empty(start):
    await start()
    await start(MIGRATION)

    text = ("TEXT", 1, 0)
    assert columns("imports") == {
        "id": ("TEXT", 0, 1), "export_id": text, "store_id": text, "exported_at": text,
        "imported_at": text, "counts": text}
    assert columns("imported_ids") == {
        "store_id": ("TEXT", 1, 1), "kind": ("TEXT", 1, 2), "source_id": ("TEXT", 1, 3),
        "local_id": text, "print": text}
    assert rows("SELECT * FROM imports") == rows("SELECT * FROM imported_ids") == []


async def test_nothing_else_changes(start):
    await start()
    a_story()
    before = everything()

    await start(MIGRATION)

    after = everything(apart=("imports", "imported_ids", "sqlite_autoindex_imports_1",
                              "sqlite_autoindex_imported_ids_1"))
    assert after["schema_migrations"] == before["schema_migrations"] + [(MIGRATION,)]
    after["schema_migrations"] = before["schema_migrations"]
    # The stories there were begun here: each card's choices are drawn by the story's own id, as before.
    assert after.pop("conversations") == [(*story, None) for story in before.pop("conversations")]
    assert columns("conversations").popitem() == ("drawn_as", ("TEXT", 0, 0))
    for told in (before, after):
        told["schema"] = [entry for entry in told["schema"] if entry[:2] != ("table", "conversations")]
    assert after == before


async def test_a_character_deleted_here_is_still_known_to_have_come(start):
    await start()
    a_story()
    await start(MIGRATION)
    imported()

    run("DELETE FROM characters WHERE id = 'serana'")

    assert [r["local_id"] for r in rows("SELECT local_id FROM imported_ids")] == ["serana"]
    assert rows("PRAGMA foreign_key_list(imported_ids)") == []


async def test_an_id_is_remembered_once_for_each_kind_of_a_storage(start):
    await start()
    await start(MIGRATION)
    for kind in ("character", "persona", "conversation", "way"):
        imported(kind=kind)
    assert len(rows("SELECT kind FROM imported_ids")) == 4

    with pytest.raises(sqlite3.IntegrityError, match="UNIQUE"):
        imported(local="another")
    for kind in ("message", "fact", "image", "Way", ""):
        with pytest.raises(sqlite3.IntegrityError, match="CHECK"):
            imported(kind=kind)


async def test_the_release_before_starts_on_the_migrated_database(start, monkeypatch, tmp_path):
    await start()
    a_story()
    await start(MIGRATION)
    imported()
    older = tmp_path / "before"
    older.mkdir()
    for path in REAL_MIGRATIONS.glob("*.sql"):
        if path.name < MIGRATION:
            shutil.copy(path, older / path.name)
    monkeypatch.setattr(db, "MIGRATIONS_DIR", older)
    before = everything()

    await db.init_db()  # plays nothing and does not raise

    assert everything() == before
