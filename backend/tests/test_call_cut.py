"""A call that ran into its ceiling says so on its row, whatever it was for, and the export says
`cut` for it; the money is the same, since a call cut short was paid like any other. The update
adds the column and leaves every row before it as it was: none of them said it."""

import csv
import io
import json
import shutil
import sqlite3

import httpx
import pytest

from app import db
from app.config import db_path
from app.providers import complete_answer
from app.services import calls

from .conftest import PAYLOAD, anth_provider, send, sse
from .test_calls_capture import counted, hosted_story, piece, recorded
from .test_calls_migration import everything, rows, run
from .test_calls_record import MODEL, SERVICE, WHO, serve
from .test_my_ais_api import Model
from .test_spending_api import put_call, spending

MIGRATION = "026_call_cut.sql"
REAL_MIGRATIONS = db.MIGRATIONS_DIR


# The rows of a call.


@pytest.fixture()
async def database(tmp_path, monkeypatch):
    monkeypatch.setenv("EVERMIND_DATA_DIR", str(tmp_path / "data"))
    await db.init_db()


def cut_of_the_only_row() -> int:
    [row] = rows("SELECT cut FROM calls")
    return row["cut"]


@pytest.mark.parametrize(("reason", "cut"), [("length", 1), ("stop", 0), (None, 0)])
async def test_a_call_says_whether_it_ran_into_its_ceiling(database, reason, cut):
    lines = [piece(content="*She turns to"), counted({"prompt_tokens": 10}, reason), "[DONE]"]
    provider = serve(lambda request: httpx.Response(200, content=sse(lines)))
    async with calls.recording(provider, (MODEL, SERVICE), WHO, prompt_estimate=10):
        await complete_answer(provider, PAYLOAD)
    await calls.drain()

    assert cut_of_the_only_row() == cut


async def test_anthropic_s_max_tokens_is_a_ceiling_too(database):
    events = [
        ("message_start", {"type": "message_start", "message": {"usage": {"input_tokens": 9}}}),
        ("content_block_delta", {"type": "content_block_delta",
                                 "delta": {"type": "text_delta", "text": "*She turns to"}}),
        ("message_delta", {"type": "message_delta", "delta": {"stop_reason": "max_tokens"},
                           "usage": {"output_tokens": 4}}),
        ("message_stop", {"type": "message_stop"}),
    ]
    body = "".join(f"event: {name}\ndata: {json.dumps(data)}\n\n" for name, data in events)
    provider = anth_provider(lambda request: httpx.Response(200, content=body.encode()))
    async with calls.recording(provider, (MODEL, SERVICE), WHO, prompt_estimate=10):
        await complete_answer(provider, PAYLOAD)
    await calls.drain()

    assert cut_of_the_only_row() == 1


def at_the_ceiling(text: str) -> list[str]:
    return [piece(content=text), counted({"prompt_tokens": 100, "completion_tokens": 6}, "length"),
            "[DONE]"]


def whole(text: str) -> list[str]:
    return [piece(content=text), counted({"prompt_tokens": 100, "completion_tokens": 6}), "[DONE]"]


async def test_a_reply_its_continuation_and_the_pen_each_say_it(client, monkeypatch):
    _, convo = await hosted_story(client)
    model = Model(at_the_ceiling("*She turns to")).serve(monkeypatch)
    await send(client, convo["id"])
    model.answers = [whole("the door.*")]
    await send(client, convo["id"], mode="continue")
    model.answers = [at_the_ceiling("I take her")]
    assert (await client.post(f"/api/conversations/{convo['id']}/impersonate")).status_code == 200

    found = [(r["purpose"], r["outcome"], r["cut"]) for r in await recorded()]
    assert found == [("reply", "whole", 1), ("continue", "whole", 0), ("pen", "whole", 1)]


# The export and the money.


async def test_the_export_says_cut_for_a_whole_call_that_ran_into_its_ceiling(client):
    put_call(started_at="2026-11-02T12:00:00.000+00:00", outcome="whole", cut=1)
    put_call(started_at="2026-11-03T12:00:00.000+00:00", outcome="whole")
    # Stopped by the person once it had reached it: what ended it is the stop.
    put_call(started_at="2026-11-04T12:00:00.000+00:00", outcome="stopped", cut=1)
    resp = await client.get("/api/spending/export.csv")
    header, *lines = list(csv.reader(io.StringIO(resp.text)))

    assert "cut" not in header
    assert [dict(zip(header, line, strict=True))["outcome"] for line in lines] == [
        "cut", "whole", "stopped"]


async def test_a_call_cut_short_is_counted_as_it_was_paid(client):
    put_call(cost=0.01)
    before = await spending(client)
    put_call(cost=0.01, cut=1)
    after = await spending(client)

    assert (before["total"], before["calls"]) == (0.01, 1)
    assert (after["total"], after["calls"]) == (0.02, 2)
    resp = await client.get("/api/spending/total", params={"conversation": "convo-1"})
    assert (resp.json()["total"], resp.json()["calls"]) == (0.02, 2)


# The update.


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


def history_as_3_9_left_it() -> None:
    for row_id, outcome in (("whole", "whole"), ("stopped", "stopped"), ("failed", "failed")):
        run("INSERT INTO calls (id, started_at, ended_at, purpose, outcome, tokens_in, tokens_out,"
            " cost, cost_source) VALUES (?, '2026-11-29T10:00:00.000+00:00',"
            " '2026-11-29T10:00:05.000+00:00', 'reply', ?, 1000, 400, 0.002, 'reported')",
            (row_id, outcome))


async def test_the_rows_before_it_stay_whole_and_nothing_else_moves(start):
    await start()
    history_as_3_9_left_it()
    tables = everything()
    before = rows("SELECT * FROM calls ORDER BY id")

    await start(MIGRATION)

    after = everything()
    assert after["schema_migrations"] == tables["schema_migrations"] + [(MIGRATION,)]
    after["schema_migrations"] = tables["schema_migrations"]
    assert after == tables
    assert rows("SELECT * FROM calls ORDER BY id") == [{**r, "cut": 0} for r in before]
    with pytest.raises(sqlite3.IntegrityError):
        run("UPDATE calls SET cut = 2 WHERE id = 'whole'")


async def test_the_database_is_copied_first_under_3_11_0(start, monkeypatch):
    # The copy takes the running release's number: this is the release that made the update.
    monkeypatch.setattr(db, "__version__", "3.11.0")
    await start()
    history_as_3_9_left_it()

    await start(MIGRATION)

    copy = db_path().with_name("evermind.before-3.11.0.db")
    assert copy.exists()
    conn = sqlite3.connect(copy)
    try:
        columns = [r[1] for r in conn.execute("PRAGMA table_info(calls)")]
    finally:
        conn.close()
    assert "cut" not in columns


async def test_3_9_starts_on_the_migrated_database_and_writes_its_calls(start, monkeypatch,
                                                                        tmp_path):
    await start()
    await start(MIGRATION)
    older = tmp_path / "3.9"
    older.mkdir()
    for path in REAL_MIGRATIONS.glob("*.sql"):
        if path.name < MIGRATION:
            shutil.copy(path, older / path.name)
    monkeypatch.setattr(db, "MIGRATIONS_DIR", older)

    await db.init_db()  # plays nothing and does not raise
    history_as_3_9_left_it()  # its insert names no cut

    assert {r["cut"] for r in rows("SELECT cut FROM calls")} == {0}
