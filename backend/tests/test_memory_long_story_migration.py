"""The update that lets the memory set a fact aside instead of erasing it, and keep what a person
wrote of the summary apart, and every correction a pass made: five columns, a summary of a person's found again, and a database the
release before still runs on."""

import shutil
import sqlite3

import pytest

from app import db
from app.config import db_path

from .test_calls_migration import everything, rows, run

MIGRATION = "025_memory_long_story.sql"
REAL_MIGRATIONS = db.MIGRATIONS_DIR


@pytest.fixture()
def start(tmp_path, monkeypatch):
    """Starts on the migrations that come before this update, then again with ``files`` added:
    the names of real migrations, or {name: sql} for one written by the test."""
    folder = tmp_path / "migrations"
    folder.mkdir()
    for path in REAL_MIGRATIONS.glob("*.sql"):
        if path.name < MIGRATION:
            shutil.copy(path, folder / path.name)
    monkeypatch.setenv("EVERMIND_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setattr(db, "MIGRATIONS_DIR", folder)

    async def start(*files):
        for item in files:
            if isinstance(item, dict):
                for name, sql in item.items():
                    (folder / name).write_text(sql, encoding="utf-8")
            else:
                shutil.copy(REAL_MIGRATIONS / item, folder / item)
        await db.init_db()

    start.folder = folder
    return start


def columns(table: str) -> dict[str, tuple]:
    return {r["name"]: (r["type"], r["notnull"], r["dflt_value"])
            for r in rows(f"PRAGMA table_info({table})")}


def three_conversations() -> None:
    """One whose newest summary a person typed, one whose newest a pass wrote over a summary a
    person had typed before, one with no summary at all."""
    run("INSERT INTO characters (id, name, created_at, updated_at)"
        " VALUES ('serana', 'Serana', '2026-01-01', '2026-01-01')")
    for convo, summary, position in [("typed", "Mine, by hand.", 6), ("passed", "By the pass.", 8),
                                     ("bare", "", 0)]:
        run("INSERT INTO conversations (id, character_id, summary, memory_position, created_at,"
            " updated_at) VALUES (?, 'serana', ?, ?, '2026-01-01', '2026-01-01')",
            (convo, summary, position))
    for convo, position, summary, typed in [
            ("typed", 2, "A pass, early.", 0), ("typed", 6, "Mine, by hand.", 2),
            ("passed", 0, "A premise.", 1), ("passed", 4, "Typed over it.", 2),
            ("passed", 8, "By the pass.", 0)]:
        run("INSERT INTO memory_summaries (conversation_id, position, summary, typed)"
            " VALUES (?, ?, ?, ?)", (convo, position, summary, typed))
    run("INSERT INTO memories (id, conversation_id, content, source_position, created_at)"
        " VALUES ('f1', 'typed', 'A fact.', 2, '2026-01-01')")


async def test_the_columns_are_there(start):
    await start()
    await start(MIGRATION)

    memories = columns("memories")
    assert memories["outdated_at"] == ("INTEGER", 0, None)
    assert memories["forgotten_at"] == ("TEXT", 0, None)
    assert memories["earlier_corrections"] == ("TEXT", 1, "'[]'")
    assert columns("conversations")["summary_own"] == ("TEXT", 1, "''")
    assert columns("memory_summaries")["own"] == ("TEXT", 1, "''")


async def test_a_summary_a_person_typed_is_found_again_as_theirs(start):
    await start()
    three_conversations()

    await start(MIGRATION)

    assert rows("SELECT id, summary, summary_own FROM conversations ORDER BY id") == [
        {"id": "bare", "summary": "", "summary_own": ""},
        # A pass wrote over what the person had typed: nothing tells what is left of their words.
        {"id": "passed", "summary": "By the pass.", "summary_own": ""},
        {"id": "typed", "summary": "Mine, by hand.", "summary_own": "Mine, by hand."},
    ]
    assert rows("SELECT conversation_id AS c, position AS p, own FROM memory_summaries"
                " ORDER BY c, p") == [
        {"c": "passed", "p": 0, "own": "A premise."},
        {"c": "passed", "p": 4, "own": "Typed over it."},
        {"c": "passed", "p": 8, "own": ""},
        {"c": "typed", "p": 2, "own": ""},
        {"c": "typed", "p": 6, "own": "Mine, by hand."},
    ]
    # Every fact is in force: none is set aside by the update.
    assert rows("SELECT outdated_at, forgotten_at, earlier_corrections FROM memories") == [
        {"outdated_at": None, "forgotten_at": None, "earlier_corrections": "[]"}]


async def test_nothing_else_changes(start):
    await start()
    three_conversations()
    before = everything()

    await start(MIGRATION)

    after = everything()
    assert after["schema_migrations"] == before["schema_migrations"] + [(MIGRATION,)]
    for table in ("conversations", "memories", "memory_summaries"):
        # The new column is the last of each row: what was there before it is as it was.
        assert [r[:len(before[table][0])] for r in after[table]] == before[table]
        after[table], after["schema"] = before[table], before["schema"]
    after["schema_migrations"] = before["schema_migrations"]
    assert after == before


async def test_a_failure_half_way_leaves_the_database_as_it_was(start):
    await start()
    three_conversations()
    before = everything()

    with pytest.raises(sqlite3.IntegrityError):
        await start(MIGRATION, {
            "026_fails.sql": "INSERT INTO schema_migrations (name) VALUES ('001_init.sql');"})

    assert everything() == before
    (start.folder / "026_fails.sql").unlink()
    await start()

    assert "summary_own" in columns("conversations")


async def test_the_copy_before_the_update_is_named_for_3_10_0(start, monkeypatch):
    monkeypatch.setattr(db, "__version__", "3.10.0")
    await start()
    three_conversations()

    await start(MIGRATION)

    copy = db_path().with_name("evermind.before-3.10.0.db")
    assert copy.exists()
    conn = sqlite3.connect(copy)
    try:
        names = [r[1] for r in conn.execute("PRAGMA table_info(conversations)")]
    finally:
        conn.close()
    assert "summary_own" not in names


async def test_3_9_1_starts_on_the_migrated_database_and_writes_as_it_did(
        start, monkeypatch, tmp_path):
    """It reads every fact, a forgotten one too: what it shows of one is all it can do with it."""
    await start()
    three_conversations()
    await start(MIGRATION)
    older = tmp_path / "3.9.1"
    older.mkdir()
    for path in REAL_MIGRATIONS.glob("*.sql"):
        if path.name < MIGRATION:
            shutil.copy(path, older / path.name)
    monkeypatch.setattr(db, "MIGRATIONS_DIR", older)

    await db.init_db()  # plays nothing and does not raise

    # What 3.9.1 writes names the columns it knows; the new ones take their defaults.
    run("INSERT INTO memories (id, conversation_id, content, source_position, is_pinned, source,"
        " created_at, embedding) VALUES ('f2', 'bare', 'Old code.', 0, 0, 'auto', '2026-01-02', NULL)")
    run("INSERT INTO memory_summaries (conversation_id, position, summary, typed)"
        " SELECT 'bare', position, summary, typed FROM memory_summaries WHERE conversation_id = 'typed'")
    run("INSERT INTO conversations (id, character_id, title, summary, created_at, updated_at)"
        " VALUES ('new', 'serana', '', '', '2026-01-02', '2026-01-02')")
    assert rows("SELECT outdated_at, forgotten_at, earlier_corrections FROM memories"
                " WHERE id = 'f2'") == [
        {"outdated_at": None, "forgotten_at": None, "earlier_corrections": "[]"}]
    assert {r["own"] for r in rows("SELECT own FROM memory_summaries WHERE conversation_id = 'bare'")
            } == {""}
    assert rows("SELECT summary_own FROM conversations WHERE id = 'new'") == [{"summary_own": ""}]
