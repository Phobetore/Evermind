"""The update that mends what 3.9.0 counted twice: on an ordinary OpenRouter call, what OpenRouter
paid upstream was kept apart from its charge, though already inside it, and every sum added the
two. Only a call made with a key of one's own keeps an upstream amount."""

import json
import shutil
import sqlite3

import pytest

from app import db
from app.config import db_path

from .test_calls_migration import everything, rows, run

MIGRATION = "024_upstream_counted_once.sql"
REAL_MIGRATIONS = db.MIGRATIONS_DIR

ORDINARY = {"prompt_tokens": 1830, "completion_tokens": 61, "cost": 0.001146225,
            "is_byok": False, "cost_details": {"upstream_inference_cost": 0.001146225}}
# OpenRouter's charge over what it paid upstream, as a real row has it.
ORDINARY_CHEAPER_UPSTREAM = {**ORDINARY, "cost": 0.0012,
                             "cost_details": {"upstream_inference_cost": 0.00117}}
# A service that says a cost and an upstream part, and never whether the key was one's own.
UNSAID = {"prompt_tokens": 1000, "completion_tokens": 100, "cost": 0.002,
          "cost_details": {"upstream_inference_cost": 0.002}}
BYOK = {"prompt_tokens": 1000, "completion_tokens": 100, "cost": 0.0006, "is_byok": True,
        "cost_details": {"upstream_inference_cost": 0.012}}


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


def put(row_id: str, **columns) -> None:
    row = {"id": row_id, "started_at": "2026-11-29T10:00:00.000+00:00",
           "ended_at": "2026-11-29T10:00:05.000+00:00", "purpose": "reply", "outcome": "whole",
           "model_id": "ai-1", "family": "openrouter", "tokens_in": 1830, "tokens_out": 61,
           "tokens_source": "server", "currency": "USD", **columns}
    run(f"INSERT INTO calls ({', '.join(row)}) VALUES ({', '.join('?' for _ in row)})",
        tuple(row.values()))


def reported(usage: dict, **columns) -> dict:
    """A row as 3.9.0's end of a call wrote it from the service's own count."""
    details = usage.get("cost_details") or {}
    return {"cost": usage["cost"], "cost_upstream": details.get("upstream_inference_cost"),
            "cost_source": "reported", "usage_raw": json.dumps(usage), **columns}


def history_as_3_9_0_left_it() -> None:
    put("ordinary", **reported(ORDINARY))
    put("ordinary-cheaper-upstream", **reported(ORDINARY_CHEAPER_UPSTREAM))
    put("unsaid", family="generic", **reported(UNSAID))
    put("byok", **reported(BYOK))
    # Stopped, then completed from OpenRouter's record: no usage kept, its amounts the record's.
    put("record", outcome="stopped", cost=0.0042, cost_upstream=0.0042, cost_source="reported",
        reconciled_at="2026-11-29T10:00:25.000+00:00", generation_id="gen-1")
    put("record-byok", outcome="stopped", cost=0.0003, cost_upstream=0.01,
        cost_source="reported", reconciled_at="2026-11-29T10:00:25.000+00:00",
        generation_id="gen-2")
    # Stopped with the counts said and no cost, completed from the record later.
    put("record-after-counts", outcome="stopped", cost=0.0003, cost_upstream=0.01,
        cost_source="reported", reconciled_at="2026-11-29T10:00:25.000+00:00",
        usage_raw=json.dumps({"prompt_tokens": 1830}), generation_id="gen-3")
    put("local", family="lmstudio", local=1, loopback=1, cost=None, cost_source="none",
        usage_raw=json.dumps({"prompt_tokens": 10, "completion_tokens": 5}))
    put("unpriced", family="generic", cost=None, cost_source="none", tokens_source="estimated")
    put("computed", family="generic", cost=0.01, cost_source="computed", price_in=5.0,
        price_out=50.0, price_source="read")


def amounts() -> dict[str, tuple]:
    return {r["id"]: (r["cost"], r["cost_upstream"], r["cost_source"])
            for r in rows("SELECT * FROM calls")}


async def test_only_a_key_of_ones_own_keeps_an_upstream_amount(start):
    await start()
    history_as_3_9_0_left_it()
    before = amounts()

    await start(MIGRATION)

    assert amounts() == {
        **before,
        "ordinary": (0.001146225, None, "reported"),
        "ordinary-cheaper-upstream": (0.0012, None, "reported"),
        "unsaid": (0.002, None, "reported"),
        # No usage kept: an upstream part at or under OpenRouter's own charge is inside it; a
        # key of one's own pays a small fee over a larger bill.
        "record": (0.0042, None, "reported"),
    }
    assert before["byok"] == amounts()["byok"] == (0.0006, 0.012, "reported")
    assert amounts()["record-byok"] == amounts()["record-after-counts"] == (
        0.0003, 0.01, "reported")


async def test_nothing_but_the_upstream_amounts_moves(start):
    await start()
    history_as_3_9_0_left_it()
    tables = everything()
    columns = rows("SELECT * FROM calls ORDER BY id")

    await start(MIGRATION)

    after = everything()
    assert after["schema_migrations"] == tables["schema_migrations"] + [(MIGRATION,)]
    after["schema_migrations"] = tables["schema_migrations"]
    assert after == tables
    mended = rows("SELECT * FROM calls ORDER BY id")
    assert [{**r, "cost_upstream": None} for r in mended] == [
        {**r, "cost_upstream": None} for r in columns]


async def test_a_second_start_changes_nothing(start):
    await start()
    history_as_3_9_0_left_it()
    await start(MIGRATION)
    first = rows("SELECT * FROM calls ORDER BY id"), everything()
    copy = db_path().with_name(f"evermind.before-{db.__version__}.db")
    kept = copy.read_bytes()

    await start()

    assert (rows("SELECT * FROM calls ORDER BY id"), everything()) == first
    assert copy.read_bytes() == kept


async def test_the_database_is_copied_first_under_3_9_1(start, monkeypatch):
    # The copy takes the running release's number.
    monkeypatch.setattr(db, "__version__", "3.9.1")
    await start()
    history_as_3_9_0_left_it()
    doubled = amounts()

    await start(MIGRATION)

    copy = db_path().with_name("evermind.before-3.9.1.db")
    assert copy.exists()
    conn = sqlite3.connect(copy)
    try:
        kept = {r[0]: (r[1], r[2], r[3]) for r in conn.execute(
            "SELECT id, cost, cost_upstream, cost_source FROM calls")}
        applied = {r[0] for r in conn.execute("SELECT name FROM schema_migrations")}
    finally:
        conn.close()
    assert kept == doubled
    assert MIGRATION not in applied


async def test_3_9_0_starts_on_the_mended_database(start, monkeypatch, tmp_path):
    await start()
    history_as_3_9_0_left_it()
    await start(MIGRATION)
    older = tmp_path / "3.9.0"
    older.mkdir()
    for path in REAL_MIGRATIONS.glob("*.sql"):
        if path.name < MIGRATION:
            shutil.copy(path, older / path.name)
    monkeypatch.setattr(db, "MIGRATIONS_DIR", older)

    await db.init_db()  # plays nothing and does not raise

    assert amounts()["ordinary"] == (0.001146225, None, "reported")
