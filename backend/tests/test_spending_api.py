"""Spending: the sums of the calls, by period, AI, character, conversation and use, served small;
a deleted thing's money kept under its name or without it; the measured figure of an AI.

The rows are written by SQL, as a call leaves them: a whole reply that cost 0.01 $ unless told
otherwise."""

import csv
import io
import sqlite3
import time
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from zoneinfo import ZoneInfo

import pytest

from app.config import db_path
from app.repositories import calls as calls_repo
from app.repositories.base import new_id
from app.services import calls

from .conftest import setup_conversation
from .helpers import add_model
from .test_my_ais_api import HOSTED

PARIS = {"tz": "Europe/Paris"}


def row_of(**fields) -> dict:
    started = fields.pop("started_at", None) or calls.instant()
    return {
        "id": new_id(), "started_at": started, "ended_at": started, "purpose": "reply",
        "attempt": 0, "outcome": "whole", "conversation_id": "convo-1",
        "conversation_title": "At the inn", "card_id": "card-1", "card_name": "Serana",
        "card_kind": "character", "model_id": "ai-1", "model_name": "Aurore",
        "service_id": "svc-1", "service_name": "Lumen", "family": "generic", "local": 0,
        "loopback": 0, "model_asked": "aurore", "tokens_in": 1000, "tokens_out": 100,
        "tokens_source": "server", "price_in": 5.0, "price_out": 50.0, "price_source": "read",
        "cost": 0.01, "cost_source": "computed", **fields,
    }


def put_calls(rows: list[dict]) -> None:
    conn = sqlite3.connect(db_path())
    try:
        columns = list(rows[0])
        conn.executemany(f"INSERT INTO calls ({', '.join(columns)})"
                         f" VALUES ({', '.join('?' for _ in columns)})",
                         [tuple(r[c] for c in columns) for r in rows])
        conn.commit()
    finally:
        conn.close()


def put_call(**fields) -> dict:
    row = row_of(**fields)
    put_calls([row])
    return row


def count_rows() -> int:
    conn = sqlite3.connect(db_path())
    try:
        return conn.execute("SELECT COUNT(*) FROM calls").fetchone()[0]
    finally:
        conn.close()


def spending_since() -> str:
    conn = sqlite3.connect(db_path())
    try:
        return conn.execute(
            "SELECT json_extract(value, '$') FROM settings WHERE key = 'spending_since'"
        ).fetchone()[0]
    finally:
        conn.close()


async def spending(client, **params) -> dict:
    resp = await client.get("/api/spending", params=params)
    assert resp.status_code == 200, resp.text
    return resp.json()


async def detail(client, cut: str, key: str, **params) -> dict:
    resp = await client.get("/api/spending/detail", params={"cut": cut, "key": key, **params})
    assert resp.status_code == 200, resp.text
    return resp.json()


def by_id(lines: list[list]) -> dict:
    return {line[0]: line for line in lines}


# Days.


async def test_a_call_at_half_past_eleven_in_paris_is_that_day(client):
    put_call(started_at="2026-11-24T22:30:00.000+00:00")
    period = {"from": "2026-11-24", "to": "2026-11-25"}
    paris = await spending(client, **period, tz="Europe/Paris")
    assert paris["series"] == {"step": "day",
                               "points": [["2026-11-24", 0.01, 0, 0], ["2026-11-25", 0, 0, 0]]}
    tokyo = await spending(client, **period, tz="Asia/Tokyo")
    assert tokyo["series"]["points"] == [["2026-11-24", 0, 0, 0], ["2026-11-25", 0.01, 0, 0]]
    # Asked for a zone Python does not know, the page's own offset counts.
    offset = await spending(client, **period, tz="Mars/Base", tzo="540")
    assert offset["series"] == tokyo["series"]


async def test_the_bars_split_the_replies_from_the_rest_and_add_up_to_the_total(client):
    put_call(started_at="2026-11-24T10:00:00.000+00:00")
    put_call(started_at="2026-11-24T11:00:00.000+00:00", purpose="memory", cost=0.002)
    put_call(started_at="2026-11-25T10:00:00.000+00:00", purpose="regenerate", cost=0.003)
    got = await spending(client, **{"from": "2026-11-24", "to": "2026-11-25"}, **PARIS)
    assert got["series"]["points"] == [["2026-11-24", 0.01, 0.002, 0],
                                       ["2026-11-25", 0.003, 0, 0]]
    assert got["total"] == 0.015
    assert got["outside_replies"] == {"cost": 0.002, "calls": 1, "unpriced_calls": 0,
                                      "free_calls": 0}


async def test_a_bar_counts_its_calls_that_had_no_price(client):
    """Those that read something and no price was known for, replies or not: never a refusal, which
    read nothing, nor a free AI's."""
    nothing = {"cost": None, "cost_source": "none", "price_in": None, "price_out": None}
    put_call(started_at="2026-11-24T10:00:00.000+00:00", **nothing)
    put_call(started_at="2026-11-24T11:00:00.000+00:00", purpose="memory", **nothing)
    put_call(started_at="2026-11-24T12:00:00.000+00:00", outcome="refused", **nothing)
    put_call(started_at="2026-11-24T13:00:00.000+00:00", local=1, **nothing)
    put_call(started_at="2026-11-25T10:00:00.000+00:00")
    put_call(started_at="2026-11-25T11:00:00.000+00:00", **nothing)
    got = await spending(client, **{"from": "2026-11-23", "to": "2026-11-25"}, **PARIS)
    assert got["series"]["points"] == [["2026-11-23", 0, 0, 0], ["2026-11-24", 0, 0, 2],
                                       ["2026-11-25", 0.01, 0, 1]]
    assert sum(point[3] for point in got["series"]["points"]) == got["unpriced"]["calls"]


async def test_a_call_still_running_is_not_counted(client):
    # Priced as it was sent, as a row left running by a killed process is until it is stopped.
    put_call(outcome="running", cost=0.5)
    got = await spending(client)
    assert (got["total"], got["calls"], got["models"]) == (0, 0, [])
    assert all(point[1:] == [0, 0, 0] for point in got["series"]["points"])
    resp = await client.get("/api/spending/total", params={"conversation": "convo-1"})
    assert (resp.json()["total"], resp.json()["calls"]) == (0, 0)


async def test_the_previous_period_is_as_long_and_none_from_the_start(client):
    put_call(started_at="2026-10-20T10:00:00.000+00:00", cost=0.5)  # in the 25 days before
    put_call(started_at="2026-11-02T10:00:00.000+00:00")
    got = await spending(client, **{"from": "2026-11-01", "to": "2026-11-25"}, **PARIS)
    assert (got["total"], got["previous"]) == (0.01, {"cost": 0.5, "unpriced_calls": 0})
    assert (await spending(client, to="2026-11-25", **PARIS))["previous"] is None


async def test_days_before_counting_began_are_no_period_before(client):
    today = datetime.now(ZoneInfo("Europe/Paris")).date()
    days = {"from": (today - timedelta(days=1)).isoformat(), "to": today.isoformat(), **PARIS}
    # Counting began today: nothing of the two days before was ever counted.
    assert (await spending(client, **days))["previous"] is None
    # Counting began in the middle of them: what was counted of them is said.
    began = datetime.now(UTC) - timedelta(days=2, hours=12)
    put_call(started_at=calls.instant(began), cost=0.02)
    assert (await spending(client, **days))["previous"] == {"cost": 0.02, "unpriced_calls": 0}


async def test_what_was_spent_outside_replies_and_before_says_what_had_no_price(client):
    # A memory pass on an AI with no price, another at home, and the days before with no price.
    put_call(started_at="2026-11-02T10:00:00.000+00:00", purpose="memory", cost=None,
             cost_source="none")
    put_call(started_at="2026-11-02T11:00:00.000+00:00", purpose="memory", local=1, cost=None,
             cost_source="none")
    put_call(started_at="2026-11-03T10:00:00.000+00:00")
    put_call(started_at="2026-10-20T10:00:00.000+00:00", cost=None, cost_source="none")
    got = await spending(client, **{"from": "2026-11-01", "to": "2026-11-25"}, **PARIS)
    assert got["outside_replies"] == {"cost": 0, "calls": 2, "unpriced_calls": 1,
                                      "free_calls": 1}
    assert got["previous"] == {"cost": 0, "unpriced_calls": 1}


async def test_a_bad_period_is_refused(client):
    for params in ({"from": "2026-11-31"}, {"from": "2026-11-25", "to": "2026-11-24"},
                   {"tz": "../../etc"}, {"tz": "Europe/Paris\n"}, {"tzo": "900"},
                   {"tzo": "east"},
                   # Days a calendar can write but no play of today reaches.
                   {"from": "0001-01-01"}, {"to": "9999-12-31"},
                   {"from": "1000-01-01", "to": "2026-11-26"}, {"from": "1800-01-01"}):
        for path in ("", "/detail", "/export.csv"):
            resp = await client.get(f"/api/spending{path}",
                                    params={"cut": "use", "key": "reply", **params})
            assert resp.status_code == 422, (path, params)
            assert resp.json()["kind"] == "bad_period"
    for params in ({"before": "0001-01-01"}, {"before": "9999-12-31"},
                   {"tz": "Europe/Paris\n"}):
        resp = await client.delete("/api/spending", params={"dry_run": 1, **params})
        assert (resp.status_code, resp.json()["kind"]) == (422, "bad_period"), params
    resp = await client.get("/api/spending/total", params={"model": "a", "tz": "Europe/Paris\n"})
    assert (resp.status_code, resp.json()["kind"]) == (422, "bad_period")


async def test_a_folder_of_the_zone_base_takes_the_page_offset(client):
    put_call(started_at="2026-11-24T23:30:00.000+00:00")
    period = {"from": "2026-11-24", "to": "2026-11-25", "tzo": "60"}
    for name in ("America", "Etc", "Europe"):
        got = await spending(client, **period, tz=name)
        assert got["series"]["points"] == [["2026-11-24", 0, 0, 0],
                                           ["2026-11-25", 0.01, 0, 0]], name
        for path, extra in (("/detail", {"cut": "use", "key": "reply"}), ("/export.csv", {}),
                            ("/total", {"model": "ai-1", "days": "30"})):
            resp = await client.get(f"/api/spending{path}", params={**period, "tz": name, **extra})
            assert resp.status_code == 200, (path, name)
        resp = await client.delete("/api/spending", params={"tz": name, "tzo": "60",
                                                            "before": "2026-11-01",
                                                            "dry_run": 1})
        assert resp.status_code == 200, name


# What a sum counts.


async def test_the_total_never_follows_the_model_filter(client):
    put_call(cost=0.01, conversation_id="c-1")
    put_call(cost=0.02, model_id="ai-2", model_name="Brume", conversation_id="c-2",
             card_id="card-2", purpose="pen")
    got = await spending(client, model="ai-1")
    assert (got["total"], got["model_total"]) == (0.03, 0.01)
    assert [m[0] for m in got["models"]] == ["ai-2", "ai-1"]
    assert [c[0] for c in got["conversations"]] == ["c-1"]
    assert [c[0] for c in got["cards"]] == ["card-1"]
    assert [u[0] for u in got["uses"]] == ["reply"]
    assert got["series"]["points"][-1][1:] == [0.01, 0.02, 0]
    assert (await spending(client))["model_total"] is None


def seconds_from_now(seconds: int) -> str:
    return calls.instant(datetime.now(UTC) + timedelta(seconds=seconds))


async def test_the_ais_are_ranked_by_all_they_cost_not_by_their_last_call(client):
    # Aurore cost the most over the period, though her last call was the cheapest of all.
    put_call(cost=8.0, started_at=seconds_from_now(0))
    put_call(model_id="ai-2", model_name="Brume", cost=0.5, started_at=seconds_from_now(1))
    put_call(cost=0.25, started_at=seconds_from_now(2))
    lines = (await spending(client))["models"]
    assert [(m[0], m[3]) for m in lines] == [("ai-1", 8.25), ("ai-2", 0.5)]


async def test_the_ais_are_ranked_with_what_a_key_of_one_s_own_billed(client):
    # Byok's own part is the smaller, and its last call cheap: what the provider billed on a
    # key of one's own is what puts it first.
    byok = {"model_id": "ai-byok", "model_name": "Byok", "family": "openrouter",
            "cost_source": "reported", "upstream": "Brume"}
    put_call(**byok, cost=0.4, cost_upstream=0.3, started_at=seconds_from_now(0))
    put_call(model_id="ai-2", model_name="Brume", cost=0.9, started_at=seconds_from_now(1))
    put_call(**byok, cost=0.01, cost_upstream=0.3, started_at=seconds_from_now(2))
    lines = (await spending(client))["models"]
    assert [(m[0], m[3], m[4]) for m in lines] == [("ai-byok", 0.41, 0.6), ("ai-2", 0.9, 0)]


async def test_free_rows_are_never_an_amount(client):
    put_call(model_id="ai-home", model_name="Home", local=1, loopback=1, cost=None,
             cost_source="none", price_in=None, price_out=None, price_source=None)
    put_call(model_id="ai-net", model_name="Net", local=1, cost=0.5, cost_source="reported")
    put_call(model_id="ai-free", model_name="Free", cost=0.0, price_in=0.0, price_out=0.0)
    put_call(model_id="ai-byok", model_name="Byok", family="openrouter", cost=0.0,
             cost_upstream=0.0123, cost_source="reported")
    got = await spending(client)
    assert got["total"] == 0.0123
    free = by_id(got["free"])
    assert set(free) == {"ai-home", "ai-net", "ai-free"}
    assert (free["ai-home"][2], free["ai-net"][2], free["ai-free"][2]) == (
        "pc", "network", "service")
    assert free["ai-home"][3:5] == [1, 1000]
    # The service it ran on, for "free on OpenRouter": the row's copy when the AI is gone.
    assert free["ai-free"][5] == "Lumen"
    [byok] = got["models"]
    assert (byok[0], byok[3], byok[4]) == ("ai-byok", 0, 0.0123)
    assert got["unpriced"] == {"calls": 0, "tokens_in": 0, "tokens_out": 0}
    [reply] = got["uses"]
    assert (reply[1], reply[2], reply[7]) == (0.0123, 4, 3)


async def test_who_billed_the_upstream_part_is_named_only_when_one_did(client):
    byok = {"model_id": "ai-byok", "model_name": "Byok", "family": "openrouter", "cost": 0.0006,
            "cost_source": "reported"}
    # Served by Brume on a key of one's own; the ordinary calls of the same AI, by others.
    put_call(**byok, cost_upstream=0.012, upstream="Brume")
    put_call(**byok, upstream="Lumen", started_at=calls.instant(
        datetime.now(UTC) + timedelta(seconds=1)))
    [line] = (await spending(client))["models"]
    assert line[4:6] == [0.012, "Brume"]
    assert (await detail(client, "model", "ai-byok"))["upstream"] == "Brume"

    # Two providers billed on a key of one's own, or one that is not known: no name, at every
    # reading.
    put_call(**byok, cost_upstream=0.02, upstream="Aube")
    put_call(model_id="ai-unknown", model_name="Unknown", family="openrouter", cost=0.0006,
             cost_upstream=0.012, cost_source="reported", upstream=None)
    put_call(model_id="ai-unknown", model_name="Unknown", family="openrouter", cost=0.0006,
             cost_upstream=0.012, cost_source="reported", upstream="Brume")
    for _ in range(5):
        lines = by_id((await spending(client))["models"])
        assert lines["ai-byok"][4:6] == [0.032, None]
        assert lines["ai-unknown"][4:6] == [0.024, None]
        assert (await detail(client, "model", "ai-byok"))["upstream"] is None
        assert (await detail(client, "model", "ai-unknown"))["upstream"] is None


async def test_refused_calls_are_counted_never_priced(client):
    put_call()
    put_call(outcome="refused", status=429, tokens_in=0, tokens_out=0, cost=0.0,
             cost_source="none")
    got = await spending(client)
    assert (got["total"], got["calls"]) == (0.01, 2)
    [model] = got["models"]
    assert (model[3], model[6], model[10]) == (0.01, 2, 0)
    assert got["unpriced"]["calls"] == 0
    assert got["conversations"][0][5] == 0


async def test_a_line_says_its_unpriced_calls(client):
    put_call()
    put_call(cost=None, cost_source="none", price_in=None, price_out=None, price_source=None,
             tokens_in=1200, tokens_out=80, tokens_source="estimated")
    got = await spending(client)
    assert got["total"] == 0.01
    assert got["models"][0][10] == 1
    assert got["conversations"][0][5] == 1
    assert got["cards"][0][5] == 1
    # The tokens of the calls with no price, on each line, for a line with no price at all.
    assert got["conversations"][0][6:8] == [1200, 80]
    assert got["cards"][0][6:8] == [1200, 80]
    assert got["unpriced"] == {"calls": 1, "tokens_in": 1200, "tokens_out": 80}
    assert got["uses"] == [["reply", 0.01, 2, 0, 1, 1200, 80, 0]]


async def test_retried_attempts_are_counted_under_replies(client):
    put_call(attempt=0, outcome="refused", status=400, cost=0.0, cost_source="none")
    put_call(attempt=1)
    put_call(purpose="consolidation", cost=0.001)
    put_call(purpose="memory", cost=0.002, attempt=1)
    got = await spending(client)
    assert got["uses"] == [["reply", 0.01, 2, 1, 0, 0, 0, 0], ["memory", 0.003, 2, 1, 0, 0, 0, 0]]


async def test_where_the_money_comes_from(client):
    put_call(cost=0.004, cost_source="reported")
    put_call(cost=0.002, price_source="read", tokens_source="mixed")
    put_call(cost=0.001, price_source="typed_later")
    got = await spending(client)
    assert got["sources"] == {"reported": 0.004, "computed_read": 0.002, "computed_typed": 0.001,
                              "estimated": 0.002}


# The lists, and the names on them.


async def test_the_dearest_50_then_the_rest(client):
    put_calls([row_of(conversation_id=f"c-{n:02}", cost=(n + 1) / 1000) for n in range(60)])
    got = await spending(client)
    assert len(got["conversations"]) == 50
    assert [c[0] for c in got["conversations"][:2]] == ["c-59", "c-58"]
    lines, cost, calls_, unpriced = got["conversations_rest"]
    assert (lines, calls_, unpriced) == (10, 10, 0)
    assert cost == pytest.approx(sum(range(1, 11)) / 1000)
    assert got["cards_rest"] is None


async def test_a_line_says_when_it_was_never_for_money(client):
    put_call(conversation_id="c-home", card_id="card-home", local=1, loopback=1, cost=None,
             cost_source="none")
    put_call(conversation_id="c-paid", card_id="card-paid")
    got = await spending(client)
    conversations, cards = by_id(got["conversations"]), by_id(got["cards"])
    assert (conversations["c-home"][8], conversations["c-paid"][8]) == (True, False)
    assert (cards["card-home"][8], cards["card-paid"][8]) == (True, False)


async def test_an_ai_deleted_keeps_its_line_and_says_so(client):
    ai = await measured_ai(client)
    put_call(model_id=ai["id"], cost=0.02)
    put_call(model_id="gone", model_name="Brume")
    got = by_id((await spending(client))["models"])
    assert (got[ai["id"]][1], got[ai["id"]][11]) == ("Aurore", False)
    assert (got["gone"][1], got["gone"][11]) == ("Brume", True)


async def test_lines_of_equal_cost_come_latest_first(client):
    put_call(conversation_id="c-a", card_id="card-a", started_at="2026-11-24T10:00:00.000+00:00")
    put_call(conversation_id="c-b", card_id="card-b", started_at="2026-11-24T11:00:00.000+00:00")
    got = await spending(client)
    assert [c[0] for c in got["conversations"]] == ["c-b", "c-a"]
    assert [c[0] for c in got["cards"]] == ["card-b", "card-a"]


async def test_a_new_card_s_drafts_are_one_line_and_speed_is_no_card(client):
    put_call(purpose="card", card_id=None, card_name=None, conversation_id=None, job_id="job-1")
    put_call(purpose="card", card_id=None, card_name=None, conversation_id=None, job_id="job-2")
    put_call(purpose="speed", card_id=None, card_name=None, card_kind=None,
             conversation_id=None)
    got = await spending(client)
    [new_card] = got["cards"]
    assert (new_card[0], new_card[1], new_card[4], new_card[9]) == (None, None, 2, False)
    assert got["conversations"] == []
    new = await detail(client, "card", "")
    assert (new["name"], new["calls"], new["deleted"]) == (None, 2, False)


async def test_a_deleted_conversation_keeps_its_rows_under_its_name(client):
    convo = await setup_conversation(client)
    put_call(conversation_id=convo["id"], conversation_title="At the inn",
             card_id=convo["character_id"])
    assert (await client.delete(f"/api/conversations/{convo['id']}")).status_code == 204
    got = await spending(client)
    [line] = got["conversations"]
    assert (line[0], line[1], line[2], line[3], line[9]) == (
        convo["id"], "At the inn", "Serana", 0.01, True)
    assert got["cards"][0][9] is False
    assert count_rows() == 1


async def test_a_renamed_conversation_shows_its_name_of_today(client):
    convo = await setup_conversation(client)
    put_call(conversation_id=convo["id"], conversation_title="At the inn",
             card_id=convo["character_id"], card_name="Old name")
    resp = await client.patch(f"/api/conversations/{convo['id']}", json={"title": "By the sea"})
    assert resp.status_code == 200, resp.text
    got = await spending(client)
    [line] = got["conversations"]
    assert (line[1], line[2], line[9]) == ("By the sea", "Serana", False)
    assert got["cards"][0][1] == "Serana"
    shown = await detail(client, "conversation", convo["id"])
    assert (shown["title"], shown["card_name"], shown["deleted"]) == (
        "By the sea", "Serana", False)


async def test_forget_name_on_delete_keeps_the_money_without_the_name(client):
    convo = await setup_conversation(client)
    put_call(conversation_id=convo["id"], card_id=convo["character_id"])
    put_call(conversation_id="another", conversation_title="Kept")
    resp = await client.delete(f"/api/conversations/{convo['id']}", params={"forget_name": 1})
    assert resp.status_code == 204
    got = by_id((await spending(client))["conversations"])
    assert (got[convo["id"]][1], got[convo["id"]][3], got[convo["id"]][9]) == (None, 0.01, True)
    assert got["another"][1] == "Kept"
    # A conversation that is not there is not found, and nothing is forgotten.
    resp = await client.delete("/api/conversations/another", params={"forget_name": 1})
    assert resp.status_code == 404
    assert by_id((await spending(client))["conversations"])["another"][1] == "Kept"


async def test_forgetting_a_card_forgets_its_conversations_titles(client):
    convo = await setup_conversation(client)
    card_id = convo["character_id"]
    put_call(conversation_id=convo["id"], card_id=card_id)
    put_call(purpose="card", conversation_id=None, conversation_title=None, card_id=card_id)
    # A row of one of her conversations that names no card goes by the conversation.
    put_call(purpose="memory", conversation_id=convo["id"], card_id=None, card_name=None)
    resp = await client.delete(f"/api/characters/{card_id}", params={"forget_name": 1})
    assert resp.status_code == 204
    conn = sqlite3.connect(db_path())
    try:
        assert conn.execute("SELECT conversation_title FROM calls WHERE card_id IS NULL"
                            ).fetchall() == [(None,)]
    finally:
        conn.close()
    got = await spending(client)
    [card] = got["cards"]
    assert (card[0], card[1], card[3], card[9]) == (card_id, None, 0.02, True)
    [line] = got["conversations"]
    assert (line[1], line[2], line[9]) == (None, None, True)


async def test_forget_on_its_own(client):
    put_call(conversation_id="gone", conversation_title="At the inn")
    resp = await client.post("/api/spending/forget", json={"cut": "conversation", "key": "gone"})
    assert resp.json() == {"forgotten": 1}
    assert (await spending(client))["conversations"][0][1] is None
    for payload in ({"cut": "everything", "key": "gone"}, {"cut": "card", "key": "k" * 65},
                    {"cut": "card", "key": ""}):
        resp = await client.post("/api/spending/forget", json=payload)
        assert resp.status_code == 422, payload


async def test_a_branch_copies_no_call(client):
    convo = await setup_conversation(client)
    put_call(conversation_id=convo["id"], card_id=convo["character_id"])
    messages = (await client.get(f"/api/conversations/{convo['id']}")).json()["messages"]
    resp = await client.post(f"/api/messages/{messages[0]['id']}/branch")
    assert resp.status_code == 201, resp.text
    assert count_rows() == 1
    assert len((await spending(client))["conversations"]) == 1


# Since when, and clearing.


async def test_since_is_the_update_until_a_clear(client):
    noted = spending_since()
    put_call()
    assert (await spending(client))["since"] == noted
    # A row older than the update (a clock set back) is counted from its own start.
    put_call(started_at="2020-01-01T00:00:00.000+00:00")
    assert (await spending(client))["since"] == "2020-01-01T00:00:00.000+00:00"
    resp = await client.delete("/api/spending")
    assert resp.json()["deleted"] == 2
    since = resp.json()["since"]
    assert since > noted
    assert since == spending_since() == (await spending(client))["since"]
    assert (await spending(client))["total"] == 0


async def test_clearing_before_a_date(client):
    for day in ("2026-11-01", "2026-11-10", "2026-11-20"):
        put_call(started_at=f"{day}T12:00:00.000+00:00")
    params = {"before": "2026-11-20", "tz": "Europe/Paris"}
    noted = spending_since()
    dry = await client.delete("/api/spending", params={**params, "dry_run": 1})
    assert dry.json() == {"calls": 2, "first": "2026-11-01T12:00:00.000+00:00",
                          "last": "2026-11-10T12:00:00.000+00:00"}
    assert count_rows() == 3
    assert (await spending(client))["since"] == "2026-11-01T12:00:00.000+00:00"
    assert spending_since() == noted
    real = await client.delete("/api/spending", params=params)
    assert real.json() == {"deleted": 2, "since": "2026-11-20T12:00:00.000+00:00"}
    assert count_rows() == 1


async def test_clearing_leaves_a_running_call(client):
    put_call(started_at="2026-11-01T12:00:00.000+00:00", outcome="running", cost=None,
             cost_source="none")
    put_call(started_at="2026-11-01T12:00:00.000+00:00")
    assert (await client.delete("/api/spending", params={"dry_run": 1})).json()["calls"] == 1
    assert (await client.delete("/api/spending")).json()["deleted"] == 1
    assert count_rows() == 1


# The file.

EXPORTED = [
    "id", "started_at", "ended_at", "purpose", "attempt", "outcome", "status", "conversation_id",
    "conversation_title", "card_id", "card_name", "card_kind", "job_id", "message_id", "variant",
    "model_id", "model_name", "service_id", "service_name", "family", "local", "loopback",
    "model_asked", "model_served", "upstream", "generation_id", "tokens_in", "tokens_out",
    "tokens_cached", "tokens_cache_write", "tokens_reasoning", "tokens_source", "price_in",
    "price_out", "price_cache_read", "price_cache_write", "price_source", "cost",
    "cost_upstream", "cost_source", "currency", "reconciled_at",
]


async def test_the_export_is_every_column_but_usage_raw_and_cut(client):
    put_call(started_at="2026-11-02T12:00:00.000+00:00", conversation_title="=HYPERLINK(\"x\")",
             card_name="-1+1", usage_raw='{"prompt_tokens": 1000}', cost=0.0123)
    put_call(started_at="2026-11-03T12:00:00.000+00:00", card_name="@Serana", cost=3e-05,
             price_in=1.5e-07)
    put_call(started_at="2026-11-04T12:00:00.000+00:00", outcome="running")
    resp = await client.get("/api/spending/export.csv", params={"tz": "Europe/Paris"})
    assert resp.status_code == 200
    assert resp.headers["content-type"] == "text/csv; charset=utf-8"
    today = datetime.now(ZoneInfo("Europe/Paris")).date()
    assert resp.headers["content-disposition"] == (
        f'attachment; filename="evermind-spending-{today.isoformat()}.csv"')
    header, *lines = list(csv.reader(io.StringIO(resp.text)))
    assert header == EXPORTED
    assert len(lines) == 2
    first = dict(zip(header, lines[0], strict=True))
    assert first["conversation_title"] == "'=HYPERLINK(\"x\")"
    assert first["card_name"] == "'-1+1"
    assert (first["cost"], first["tokens_in"], first["status"]) == ("0.0123", "1000", "")
    second = dict(zip(header, lines[1], strict=True))
    assert second["card_name"] == "'@Serana"
    # A few tokens of a cheap model: written with a decimal point, never as 3e-05.
    assert (second["cost"], second["price_in"], second["price_out"]) == (
        "0.00003", "0.00000015", "50.0")
    assert "prompt_tokens" not in resp.text
    # A period narrows it, at either end.
    resp = await client.get("/api/spending/export.csv",
                            params={"from": "2026-11-03", "to": "2026-11-03", "tz": "Europe/Paris"})
    assert len(list(csv.reader(io.StringIO(resp.text)))) == 2
    resp = await client.get("/api/spending/export.csv", params={"to": "2026-11-02", **PARIS})
    [_, line] = list(csv.reader(io.StringIO(resp.text)))
    assert line[1] == "2026-11-02T12:00:00.000+00:00"


async def test_the_export_quotes_every_cell_a_sheet_would_run(client):
    put_call(conversation_title="+1", card_name="	Serana", model_name="Aurore - fast",
             service_name="\r=1+1")
    resp = await client.get("/api/spending/export.csv")
    header, line = list(csv.reader(io.StringIO(resp.text)))
    got = dict(zip(header, line, strict=True))
    assert (got["conversation_title"], got["card_name"], got["model_name"]) == (
        "'+1", "'	Serana", "Aurore - fast")
    # A sheet drops a carriage return in front of a cell and runs what follows it.
    assert got["service_name"] == "'\r=1+1"


async def test_the_export_quotes_a_cell_led_by_a_control_character_in_every_form(client):
    # A sheet may drop a control character in front of a cell, then run what follows it.
    put_call(conversation_title="\u0000=1+1", card_name="\u0001=1+1", model_name="\u007f+1",
             service_name="\u001f@SUM(1)", model_asked=" =1+1", model_served="Aurore",
             upstream="")
    forms = (({}, ","), ({"sheet": 1, **PARIS}, ","),
             ({"sheet": 1, "decimal": "comma", **PARIS}, ";"))
    for params, separator in forms:
        resp = await client.get("/api/spending/export.csv", params=params)
        text = resp.content.decode("utf-8-sig")
        header, line = list(csv.reader(io.StringIO(text), delimiter=separator))
        got = dict(zip(header, line, strict=True))
        assert (got["conversation_title"], got["card_name"], got["model_name"],
                got["service_name"]) == (
            "'\u0000=1+1", "'\u0001=1+1", "'\u007f+1", "'\u001f@SUM(1)"), params
        # A leading space is not a trigger; a plain name, and an empty one, are left as they are.
        assert (got["model_asked"], got["model_served"], got["upstream"]) == (
            " =1+1", "Aurore", ""), params


# The file a spreadsheet opens: three calls seeded out of order, then each file written out cell
# by cell, quotes included, as its bytes must be.


def three_calls() -> None:
    put_call(id="call-a", started_at="2026-11-02T22:30:00.000+00:00",
             ended_at="2026-11-02T22:30:04.250+00:00", conversation_title="At the inn, upstairs",
             price_in=0.051, price_out=0.567, cost=0.0312, cost_source="reported",
             reconciled_at="2026-11-02T22:31:00.500+00:00")
    # In summer, when Paris is two hours ahead; a whole reply cut short.
    put_call(id="call-b", started_at="2026-07-14T10:00:00.000+00:00",
             ended_at="2026-07-14T10:00:09.999+00:00", card_name="Serana; the Pale", cut=1,
             price_in=1.5e-07, cost=3e-05)
    put_call(id="call-c", started_at="2026-11-03T08:00:00.000+00:00", ended_at=None,
             outcome="failed", status=500, model_name="=1+1", cost=None, cost_source="none")


SAME_CELLS = {
    "purpose": "reply", "attempt": "0", "conversation_id": "convo-1",
    "conversation_title": "At the inn", "card_id": "card-1", "card_name": "Serana",
    "card_kind": "character", "model_id": "ai-1", "model_name": "Aurore", "service_id": "svc-1",
    "service_name": "Lumen", "family": "generic", "local": "0", "loopback": "0",
    "model_asked": "aurore", "tokens_in": "1000", "tokens_out": "100", "tokens_source": "server",
    "price_source": "read", "currency": "USD",
}

# The form a program reads: instants in UTC as they are kept, decimal points, commas between.
BARE_ROWS = [
    {**SAME_CELLS, "id": "call-b", "started_at": "2026-07-14T10:00:00.000+00:00",
     "ended_at": "2026-07-14T10:00:09.999+00:00", "outcome": "cut",
     "card_name": "Serana; the Pale", "price_in": "0.00000015", "price_out": "50.0",
     "cost": "0.00003", "cost_source": "computed"},
    {**SAME_CELLS, "id": "call-a", "started_at": "2026-11-02T22:30:00.000+00:00",
     "ended_at": "2026-11-02T22:30:04.250+00:00", "outcome": "whole",
     "conversation_title": '"At the inn, upstairs"', "price_in": "0.051", "price_out": "0.567",
     "cost": "0.0312", "cost_source": "reported",
     "reconciled_at": "2026-11-02T22:31:00.500+00:00"},
    {**SAME_CELLS, "id": "call-c", "started_at": "2026-11-03T08:00:00.000+00:00",
     "outcome": "failed", "status": "500", "model_name": "'=1+1", "price_in": "5.0",
     "price_out": "50.0", "cost_source": "none"},
]

# Paris's times, to the second, in the one form every spreadsheet reads as a date and a time.
PARIS_TIMES = [
    {"started_at": "2026-07-14 12:00:00", "ended_at": "2026-07-14 12:00:09"},
    {"started_at": "2026-11-02 23:30:00", "ended_at": "2026-11-02 23:30:04",
     "reconciled_at": "2026-11-02 23:31:00"},
    {"started_at": "2026-11-03 09:00:00"},
]

ENGLISH_ROWS = [{**row, **times} for row, times in zip(BARE_ROWS, PARIS_TIMES, strict=True)]

# A semicolon between the cells: the title with a comma needs no quotes, the name with a
# semicolon does.
COMMA_ROWS = [
    {**ENGLISH_ROWS[0], "card_name": '"Serana; the Pale"', "price_in": "0,00000015",
     "price_out": "50,0", "cost": "0,00003"},
    {**ENGLISH_ROWS[1], "conversation_title": "At the inn, upstairs", "price_in": "0,051",
     "price_out": "0,567", "cost": "0,0312"},
    {**ENGLISH_ROWS[2], "price_in": "5,0", "price_out": "50,0"},
]

BOM = b"\xef\xbb\xbf"


def written(separator: str, rows: list[dict]) -> bytes:
    lines = [EXPORTED, *([row.get(column, "") for column in EXPORTED] for row in rows)]
    return "".join(separator.join(cells) + "\r\n" for cells in lines).encode("utf-8")


async def test_the_export_for_a_sheet_is_english_first_byte_for_byte(client):
    three_calls()
    resp = await client.get("/api/spending/export.csv", params={"sheet": 1, **PARIS})
    assert resp.status_code == 200
    assert resp.content[:3] == BOM
    assert resp.content == BOM + written(",", ENGLISH_ROWS)
    # The point asked by name is that same form.
    resp = await client.get("/api/spending/export.csv",
                            params={"sheet": 1, "decimal": "point", **PARIS})
    assert resp.content == BOM + written(",", ENGLISH_ROWS)
    assert resp.headers["content-type"] == "text/csv; charset=utf-8"
    today = datetime.now(ZoneInfo("Europe/Paris")).date()
    assert resp.headers["content-disposition"] == (
        f'attachment; filename="evermind-spending-{today.isoformat()}.csv"')


async def test_the_export_for_a_sheet_with_a_decimal_comma_parts_cells_with_semicolons(client):
    three_calls()
    resp = await client.get("/api/spending/export.csv",
                            params={"sheet": 1, "decimal": "comma", **PARIS})
    assert resp.content == BOM + written(";", COMMA_ROWS)


async def test_the_export_for_a_sheet_says_the_times_of_the_zone_asked(client):
    put_call(id="call-a", started_at="2026-11-02T22:30:00.000+00:00",
             ended_at="2026-11-02T22:30:04.250+00:00")
    # A zone Python does not know: the page's own offset, five and a half hours east.
    resp = await client.get("/api/spending/export.csv",
                            params={"sheet": 1, "tz": "Mars/Base", "tzo": "330"})
    [_, line] = list(csv.reader(io.StringIO(resp.content.decode("utf-8-sig"))))
    assert line[1:3] == ["2026-11-03 04:00:00", "2026-11-03 04:00:04"]


async def test_the_export_without_sheet_is_the_form_a_program_reads_byte_for_byte(client):
    three_calls()
    resp = await client.get("/api/spending/export.csv", params=PARIS)
    assert resp.content == written(",", BARE_ROWS)
    # A decimal mark without the sheet, or with the sheet refused, leaves that form as it is.
    for params in ({"decimal": "comma", **PARIS}, {"sheet": 0, "decimal": "comma", **PARIS}):
        resp = await client.get("/api/spending/export.csv", params=params)
        assert resp.content == written(",", BARE_ROWS)


async def test_a_decimal_mark_that_is_neither_is_refused(client):
    resp = await client.get("/api/spending/export.csv", params={"sheet": 1, "decimal": "dot"})
    assert resp.status_code == 422


# The measured figure.


async def measured_ai(client) -> dict:
    return await add_model(client, base_url=HOSTED, model="aurore", name="Aurore", as_added=True)


def replies(ai_id: str, n: int, **fields) -> list[dict]:
    start = datetime.now(UTC) - timedelta(days=1)
    return [row_of(model_id=ai_id, started_at=calls.instant(start + timedelta(seconds=i)),
                   **fields) for i in range(n)]


async def per100_of(client, ai_id: str) -> dict | None:
    [ai] = [m for m in (await client.get("/api/models")).json() if m["id"] == ai_id]
    return ai["per100"]


async def test_the_measured_figure_needs_20_replies(client):
    ai = await measured_ai(client)
    put_calls(replies(ai["id"], 19, cost=0.049))
    # Neither a refusal, nor a call stopped, nor one with no price, nor a pen count.
    put_calls(replies(ai["id"], 5, outcome="refused", cost=0.0, cost_source="none")
              + replies(ai["id"], 5, outcome="stopped")
              + replies(ai["id"], 5, cost=None, cost_source="none")
              + replies(ai["id"], 5, purpose="pen"))
    assert await per100_of(client, ai["id"]) is None
    put_calls(replies(ai["id"], 15, cost=0.049, purpose="regenerate"))
    measured = await per100_of(client, ai["id"])
    assert (measured["cost"], measured["n"], measured["typed"]) == (pytest.approx(4.9), 34, False)
    put_calls(replies(ai["id"], 106, cost=0.049))
    assert (await per100_of(client, ai["id"]))["n"] == 100


async def test_the_measured_figure_counts_only_the_model_named_now(client):
    ai = await measured_ai(client)
    put_calls(replies(ai["id"], 30, model_asked="aurore-old"))
    put_calls(replies(ai["id"], 5))
    assert await per100_of(client, ai["id"]) is None


async def test_the_measured_figure_says_a_typed_price(client):
    ai = await measured_ai(client)
    put_calls(replies(ai["id"], 19, cost_source="reported")
              + replies(ai["id"], 1, price_source="typed"))
    assert (await per100_of(client, ai["id"]))["typed"] is True


async def test_the_measured_figure_is_the_latest_100(client):
    ai = await measured_ai(client)
    start = datetime.now(UTC) - timedelta(days=1)
    put_calls([row_of(model_id=ai["id"], cost=0.5 if i < 20 else 0.01,
                      started_at=calls.instant(start + timedelta(seconds=i))) for i in range(120)])
    measured = await per100_of(client, ai["id"])
    assert (measured["cost"], measured["n"]) == (pytest.approx(1.0), 100)
    assert (await detail(client, "model", ai["id"]))["per100"] == measured


async def test_the_list_of_the_ais_reads_no_year_of_replies(client):
    # The list of the AIs is asked by every page: its figure takes each AI's last 100 replies,
    # never every reply of a year sorted.
    ais = [(await add_model(client, base_url=HOSTED, model=f"aurore-{n}", name=f"Aurore {n}",
                            as_added=True))["id"] for n in range(4)]
    start = datetime.now(UTC) - timedelta(days=365)
    put_calls([row_of(model_id=ais[n % 4], model_asked=f"aurore-{n % 4}",
                      purpose=("reply", "reply", "memory", "regenerate", "pen")[n % 5],
                      started_at=calls.instant(start + timedelta(seconds=n * 571)))
               for n in range(55_000)])
    # The rule is the plan: calls searched by the index on (model_id, started_at), in its order;
    # never the table scanned, nor its rows sorted. The same for the price paid and the time a
    # reply takes, asked with it.
    conn = sqlite3.connect(db_path())
    try:
        for query in (calls_repo.PER100, calls_repo.PAID, calls_repo.SPEED):
            plan = [r[3] for r in conn.execute(f"EXPLAIN QUERY PLAN {query}", {"only": None})]
            assert "SEARCH x USING INDEX calls_model (model_id=?)" in plan, plan
            # And those replies alone are read, by their rowid: never every call of every AI for
            # each of them, through an index made for the question.
            assert "SEARCH c USING INTEGER PRIMARY KEY (rowid=?)" in plan, plan
            assert all(step.split()[:2] == ["SCAN", "m"] for step in plan
                       if step.startswith("SCAN")), plan
            assert not [step for step in plan if "TEMP B-TREE" in step], plan
    finally:
        conn.close()
    took = []
    for _ in range(9):
        began = time.perf_counter()
        resp = await client.get("/api/models")
        took.append(time.perf_counter() - began)
    assert all(m["per100"]["n"] == 100 for m in resp.json())
    assert all(m["speed"]["n"] == 20 for m in resp.json())
    # A loose bound only: a slow runner is not a broken plan.
    assert sorted(took)[4] < 0.25, took


# The price paid.


async def priced_ai(client, model: str = "aurore", **price) -> dict:
    """The AI as the page adds it, at the price its service lists: by default the price of the
    rows (5 read, 50 written)."""
    return await add_model(client, base_url=HOSTED, model=model, name="Aurore", as_added=True,
                           read={"price": {"input": 5.0, "output": 50.0, **price}})


def reported(ai_id: str, n: int, paid: float, **fields) -> list[dict]:
    """Whole replies whose cost the service said, ``paid`` each: a price of 5 read and 50 written
    makes 0.01 of their 1,000 read and 100 written."""
    return replies(ai_id, n, cost=paid, cost_source="reported", **fields)


async def paid_of(client, ai_id: str) -> dict | None:
    [ai] = [m for m in (await client.get("/api/models")).json() if m["id"] == ai_id]
    return ai["price"]["paid"]


def one_ratio(ratio: float, n: int) -> dict:
    """The price paid when its replies do not tell what they read from what they wrote."""
    return {"ratio": pytest.approx(ratio), "n": n, "read": pytest.approx(ratio),
            "written": pytest.approx(ratio)}


async def test_the_price_paid_needs_5_replies_whose_cost_the_service_said(client):
    ai = await priced_ai(client)
    put_calls(reported(ai["id"], 4, 0.03))
    # Neither a cost worked out here, nor a pen's, nor a reply stopped.
    put_calls(replies(ai["id"], 5, cost=0.03)
              + reported(ai["id"], 5, 0.03, purpose="pen")
              + reported(ai["id"], 5, 0.03, outcome="stopped"))
    assert await paid_of(client, ai["id"]) is None
    # A reply that had no price then counts: the price shown now prices its tokens.
    put_calls(reported(ai["id"], 1, 0.03, purpose="regenerate", price_in=None, price_out=None,
                       price_source=None))
    assert await paid_of(client, ai["id"]) == one_ratio(3.0, 5)


async def test_the_price_paid_is_measured_against_the_price_shown_now(client):
    ai = await priced_ai(client)
    # Charged three times the price their rows were priced at.
    put_calls(reported(ai["id"], 5, 0.03))
    assert (await paid_of(client, ai["id"]))["ratio"] == pytest.approx(3.0)
    # The price its service lists, read again twice as high: they cost half again as much.
    conn = sqlite3.connect(db_path())
    try:
        conn.execute("UPDATE models SET price_in = 10.0, price_out = 100.0 WHERE id = ?",
                     (ai["id"],))
        conn.commit()
    finally:
        conn.close()
    assert (await paid_of(client, ai["id"]))["ratio"] == pytest.approx(1.5)
    # The price they were really charged, typed: they cost exactly that, and nothing is to be said.
    resp = await client.put(f"/api/models/{ai['id']}",
                            json={"price_own_in": 15.0, "price_own_out": 150.0})
    assert resp.status_code == 200, resp.text
    assert await paid_of(client, ai["id"]) == one_ratio(1.0, 5)


async def test_the_price_paid_reads_the_cache_as_a_cost_worked_out_here_does(client):
    ai = await priced_ai(client, cache_read=0.5)
    # 800 of the 1,000 read came from the cache at its own price; 100 went to it, at none said.
    put_calls(reported(ai["id"], 5, 0.02, tokens_cached=800, tokens_cache_write=100,
                       price_cache_read=0.5))
    tokens = calls.Tokens(1000, 100, 800, 100, None, "server")
    listed = calls.money_of(tokens, calls.Pricing(5.0, 50.0, 0.5, None, "read"))
    assert (await paid_of(client, ai["id"]))["ratio"] == pytest.approx(0.02 / listed, abs=1e-4)
    # A price typed has no cache prices: what came from the cache is at its input price.
    resp = await client.put(f"/api/models/{ai['id']}", json={"price_own_in": 5.0})
    assert resp.status_code == 200, resp.text
    typed = calls.money_of(tokens, calls.Pricing(5.0, 50.0, None, None, "typed"))
    assert (await paid_of(client, ai["id"]))["ratio"] == pytest.approx(0.02 / typed, abs=1e-4)


async def test_the_price_paid_is_of_the_last_100_replies_of_the_model_named_now(client):
    ai = await priced_ai(client)
    start = datetime.now(UTC) - timedelta(days=1)
    put_calls([row_of(model_id=ai["id"], cost=0.1 if i < 20 else 0.02, cost_source="reported",
                      started_at=calls.instant(start + timedelta(seconds=i))) for i in range(120)])
    put_calls(reported(ai["id"], 30, 0.5, model_asked="aurore-old"))
    assert await paid_of(client, ai["id"]) == one_ratio(2.0, 100)


async def test_the_price_paid_counts_what_a_key_of_one_s_own_billed(client):
    ai = await priced_ai(client)
    # OpenRouter's fee, and apart what the provider billed on the key: paid, both of them.
    put_calls(reported(ai["id"], 5, 0.0005, cost_upstream=0.0095))
    assert (await paid_of(client, ai["id"]))["ratio"] == pytest.approx(1.0)
    # And in what they were charged for what they read, and for what they wrote.
    varied = await priced_ai(client, "aube")
    rows = charged(varied, 0.8, 1.5, counted(1000, 100), counted(4000, 100), counted(1000, 300),
                   counted(6000, 200), counted(2000, 400))
    for row in rows:
        row["cost"], row["cost_upstream"] = 0.05 * row["cost"], 0.95 * row["cost"]
    put_calls(rows)
    paid = await paid_of(client, varied["id"])
    assert (paid["read"], paid["written"]) == (pytest.approx(0.8), pytest.approx(1.5))


async def test_no_price_or_a_price_of_nothing_has_no_ratio(client):
    ai = await measured_ai(client)
    put_calls(reported(ai["id"], 5, 0.03))
    assert await paid_of(client, ai["id"]) is None
    # A free model whose cost the service says (an OpenRouter ":free" one says 0): its replies are
    # read, under its own server id, and their price makes nothing to measure against.
    free = await add_model(client, base_url=HOSTED, model="aube", name="Aube", as_added=True,
                           read={"price": {"input": 0.0, "output": 0.0}})
    put_calls(reported(free["id"], 5, 0.0, price_in=0.0, price_out=0.0, model_asked="aube"))
    assert await paid_of(client, free["id"]) is None


# What was read and what was written, each at its own price paid.

CACHE_PRICED = calls.Pricing(5.0, 50.0, 0.5, 6.25, "read")


def charged(ai: dict, read: float, written: float, *tokens: calls.Tokens) -> list[dict]:
    """A reply for each of ``tokens``, charged ``read`` times what the price listed makes of its
    prompt and ``written`` times what it makes of what it wrote."""
    start = datetime.now(UTC) - timedelta(days=1)
    rows = []
    for i, t in enumerate(tokens):
        prompt = calls.money_of(replace(t, tokens_out=0), CACHE_PRICED)
        wrote = calls.money_of(replace(t, tokens_in=0, cached=None, cache_write=None),
                               CACHE_PRICED)
        rows.append(row_of(model_id=ai["id"], model_asked=ai["model"],
                           started_at=calls.instant(start + timedelta(seconds=i)),
                           tokens_in=t.tokens_in, tokens_out=t.tokens_out, tokens_cached=t.cached,
                           tokens_cache_write=t.cache_write, cost=read * prompt + written * wrote,
                           cost_source="reported"))
    return rows


def counted(tokens_in: int, tokens_out: int, cached: int | None = None,
            cache_write: int | None = None) -> calls.Tokens:
    return calls.Tokens(tokens_in, tokens_out, cached, cache_write, None, "server")


async def test_what_was_read_and_what_was_written_have_each_their_price_paid(client):
    ai = await priced_ai(client, cache_read=0.5, cache_write=6.25)
    # What came from the cache, and what went to it, are in the price of what was read.
    put_calls(charged(ai, 0.8, 1.5, counted(1000, 100), counted(4000, 100, 3000),
                      counted(4000, 60, 0, 2000), counted(6000, 300, 5000, 500),
                      counted(2000, 400, 1500)))
    paid = await paid_of(client, ai["id"])
    assert (paid["read"], paid["written"]) == (pytest.approx(0.8), pytest.approx(1.5))
    assert 0.8 < paid["ratio"] < 1.5


async def test_each_reply_weighs_by_what_its_price_makes_of_it(client):
    # Four replies at the price listed and one charged half again as much: fifty times as long, it
    # is as far off, in share, as a short one, and counts once, not fifty times.
    found = []
    for model, odd in (("brume", counted(1000, 100)), ("aube", counted(50_000, 5000))):
        ai = await priced_ai(client, model)
        put_calls(charged(ai, 1.0, 1.0, counted(1000, 100), counted(1000, 200),
                          counted(2000, 100), counted(1000, 300)) + charged(ai, 1.5, 1.5, odd))
        found.append(await paid_of(client, ai["id"]))
    short, long = found
    assert (long["read"], long["written"]) == (
        pytest.approx(short["read"], abs=2e-4), pytest.approx(short["written"], abs=2e-4))
    assert long["ratio"] > short["ratio"] + 0.2


async def test_a_dear_host_now_and_then_is_in_both_prices_paid(client):
    # One reply in five answered by a host that charges twice the price listed. Weighed by what
    # they were charged, the four cheap ones would carry it, and both would come out an eighth low.
    ai = await priced_ai(client, cache_read=0.5, cache_write=6.25)
    told = []
    for i in range(100):
        read = 1000 + i * 7919 % 19_000
        share = (0, 0.3, 0.5, 0.6, 0.7, 0.8, 0.9)[i % 7]
        told.append(counted(read, 100 + i * 577 % 700, int(read * share)))
    rows = []
    for i, tokens in enumerate(told):
        rows += charged(ai, *((2.0, 2.0) if i % 5 == 0 else (1.0, 1.0)), tokens)
    put_calls(rows)
    paid = await paid_of(client, ai["id"])
    made = sum(row["cost"] for tokens in told
               for row in charged(ai, paid["read"], paid["written"], tokens))
    assert paid["n"] == 100
    assert made == pytest.approx(sum(row["cost"] for row in rows), rel=0.05)


async def test_replies_too_alike_to_tell_the_two_apart_have_one_price_paid(client):
    ai = await priced_ai(client)
    # Three tokens more in every other one, and half a hundredth on its cost: told apart, that
    # noise would make 0.79 of what they read and 1.61 of what they wrote.
    rows = charged(ai, 1.2, 1.2, *[counted(1000, 100), counted(1000, 103)] * 3)
    for row in rows[1::2]:
        row["cost"] *= 1.005
    put_calls(rows)
    paid = await paid_of(client, ai["id"])
    assert paid["read"] == paid["written"] == paid["ratio"] == pytest.approx(1.2, abs=0.01)


async def test_replies_fairly_alike_are_still_told_apart(client):
    ai = await priced_ai(client)
    # A tenth more written in every other one: a story whose replies vary little.
    put_calls(charged(ai, 0.8, 1.5, *[counted(1000, 100), counted(1000, 110)] * 3))
    paid = await paid_of(client, ai["id"])
    assert (paid["read"], paid["written"]) == (pytest.approx(0.8), pytest.approx(1.5))


# Two lengths of reply each, where nearly all of the price is of what is written, then of what is
# read: the ratio of all of it stays near the ratio of that one, and the other may go far from it.
WRITTEN_MOST = (counted(100, 100), counted(100, 200))
READ_MOST = (counted(1000, 10), counted(1000, 20))


@pytest.mark.parametrize("tokens,read,written,apart", [
    (WRITTEN_MOST, 3.4, 1.0, True), (WRITTEN_MOST, 3.5, 1.0, False),    # 2.96 and 3.03 times it
    (WRITTEN_MOST, 0.33, 1.0, True), (WRITTEN_MOST, 0.31, 1.0, False),  # 0.344 and 0.324 of it
    (WRITTEN_MOST, -0.2, 1.0, False),
    (READ_MOST, 1.0, 4.2, True), (READ_MOST, 1.0, 4.4, False),          # 2.96 and 3.05 times it
    (READ_MOST, 1.0, 0.31, True), (READ_MOST, 1.0, 0.3, False),         # 0.341 and 0.330 of it
])
async def test_the_two_are_told_apart_only_within_reason(client, tokens, read, written, apart):
    ai = await priced_ai(client)
    put_calls(charged(ai, read, written, *tokens * 3))
    paid = await paid_of(client, ai["id"])
    if apart:
        assert (paid["read"], paid["written"]) == (pytest.approx(read), pytest.approx(written))
    else:
        assert paid["read"] == paid["written"] == paid["ratio"] == pytest.approx(1.2, abs=0.35)


async def test_a_reply_that_cost_nothing_counts_as_any_other(client):
    ai = await priced_ai(client)
    # Some that only read and some that only wrote: what each was charged of its price, averaged.
    put_calls(charged(ai, 1.2, 1.0, *[counted(1000, 0)] * 3, *[counted(0, 100)] * 2)
              + charged(ai, 0.0, 0.0, counted(1000, 0)))
    paid = await paid_of(client, ai["id"])
    assert (paid["read"], paid["written"], paid["n"]) == (
        pytest.approx(0.9), pytest.approx(1.0), 6)
    # Nothing but replies that cost nothing, at a price that makes something of them.
    given = await priced_ai(client, "aube")
    put_calls(reported(given["id"], 5, 0.0, model_asked="aube"))
    assert await paid_of(client, given["id"]) == one_ratio(0.0, 5)


async def test_a_reply_its_price_makes_nothing_of_weighs_nothing_and_breaks_nothing(client):
    ai = await priced_ai(client)
    # Charged something for no token counted: in what they were charged in all, and in no share.
    rows = charged(ai, 1.2, 0.9, counted(1000, 100), counted(1000, 200), counted(3000, 100),
                   counted(2000, 200), counted(0, 0))
    rows[-1]["cost"] = 0.0001
    put_calls(rows)
    paid = await paid_of(client, ai["id"])
    assert (paid["read"], paid["written"], paid["n"]) == (
        pytest.approx(1.2), pytest.approx(0.9), 5)


async def test_a_price_of_nothing_for_what_is_read_has_one_price_paid(client):
    ai = await priced_ai(client, input=0.0)
    put_calls([row_of(model_id=ai["id"], tokens_out=100 * (i + 1), cost=0.01 * (i + 1),
                      cost_source="reported") for i in range(5)])
    assert await paid_of(client, ai["id"]) == one_ratio(2.0, 5)


# The time a reply takes in play.


def timed(ai_id: str, seconds: list[float], **fields) -> list[dict]:
    """Whole replies a minute apart, each ``seconds`` long, the first a day ago."""
    start = datetime.now(UTC) - timedelta(days=1)
    return [row_of(model_id=ai_id, started_at=calls.instant(start + timedelta(minutes=i)),
                   ended_at=calls.instant(start + timedelta(minutes=i, seconds=took)), **fields)
            for i, took in enumerate(seconds)]


async def speed_of(client, ai_id: str) -> dict | None:
    [ai] = [m for m in (await client.get("/api/models")).json() if m["id"] == ai_id]
    return ai["speed"]


async def test_the_time_in_play_is_the_median_of_whole_replies_from_5(client):
    ai = await measured_ai(client)
    put_calls(timed(ai["id"], [5, 7, 9, 30]))
    # Neither a continuation, nor a pen, nor a speed test, nor a reply stopped.
    put_calls(timed(ai["id"], [1] * 5, purpose="continue") + timed(ai["id"], [1] * 5, purpose="pen")
              + timed(ai["id"], [1] * 5, purpose="speed")
              + timed(ai["id"], [1] * 5, outcome="stopped"))
    assert await speed_of(client, ai["id"]) is None
    put_calls(timed(ai["id"], [6.5], purpose="regenerate"))
    assert await speed_of(client, ai["id"]) == {"seconds": 7.0, "n": 5}


async def test_the_time_in_play_is_of_the_last_20_replies_of_the_model_named_now(client):
    ai = await measured_ai(client)
    put_calls(timed(ai["id"], [60] * 10 + [4.2] * 20))
    put_calls(timed(ai["id"], [90] * 30, model_asked="aurore-old"))
    assert await speed_of(client, ai["id"]) == {"seconds": 4.2, "n": 20}


# The detail of a line.


async def test_the_detail_of_a_conversation_says_how_a_message_grew(client):
    put_calls([row_of(started_at=calls.instant(datetime.now(UTC) - timedelta(minutes=30 - n)),
                      cost=(n + 1) / 1000) for n in range(20)])
    got = await detail(client, "conversation", "convo-1")
    assert got["growth"] == {"first": 0.0015, "last": 0.0195}
    assert (got["title"], got["card_name"], got["deleted"], got["calls"]) == (
        "At the inn", "Serana", True, 20)
    assert got["models"] == [["ai-1", "Aurore", pytest.approx(0.21), 20, 0, False]]
    assert got["uses"] == [["reply", pytest.approx(0.21), 20, 0, 0, 0]]
    put_call(conversation_id="short")
    assert (await detail(client, "conversation", "short"))["growth"] is None


async def test_how_a_message_grew_counts_only_whole_replies(client):
    now = datetime.now(UTC)
    put_calls([row_of(started_at=calls.instant(now - timedelta(minutes=40 - n)), cost=0.001)
               for n in range(10)])
    # Stopped and failed replies, dearer and later: none of them is a message that grew.
    put_calls([row_of(started_at=calls.instant(now - timedelta(minutes=20 - n)), cost=0.5,
                      outcome=("stopped", "failed")[n % 2]) for n in range(10)])
    assert (await detail(client, "conversation", "convo-1"))["growth"] == {
        "first": 0.001, "last": 0.001}


async def test_the_detail_of_an_ai(client):
    ai = await measured_ai(client)
    put_call(model_id=ai["id"], cost_source="computed", tokens_cached=400, price_cache_read=None)
    put_call(model_id=ai["id"], purpose="pen", cost=None, cost_source="none")
    got = await detail(client, "model", ai["id"])
    assert (got["name"], got["deleted"], got["priceable"], got["per100"]) == (
        "Aurore", False, True, None)
    assert (got["cost"], got["calls"], got["unpriced_calls"], got["at_most"]) == (
        0.01, 2, 1, True)
    assert got["tokens"] == {"in": 2000, "out": 200, "cached": 400, "reasoning": 0}
    assert got["uses"] == [["reply", 0.01, 1, 0, 0, 0], ["pen", 0, 1, 0, 1, 0]]
    assert got["cards"] == [["card-1", "Serana", "character", 0.01, 2, 1, False, True]]
    assert got["cards_rest"] is None


async def test_a_cache_read_at_its_own_price_is_not_at_most(client):
    put_call(cost_source="computed", tokens_cached=400, price_cache_read=0.5)
    assert (await detail(client, "model", "ai-1"))["at_most"] is False
    # Nor is an amount the service reported, whatever came from its cache.
    put_call(model_id="ai-2", cost_source="reported", tokens_cached=400, price_cache_read=None)
    assert (await detail(client, "model", "ai-2"))["at_most"] is False


async def test_an_ai_with_a_whole_price_is_not_priceable(client):
    ai = await measured_ai(client)
    resp = await client.put(f"/api/models/{ai['id']}", json={"price_own_in": 1.0,
                                                             "price_own_out": 2.0})
    assert resp.status_code == 200, resp.text
    put_call(model_id=ai["id"], cost=None, cost_source="none", price_source=None)
    assert (await detail(client, "model", ai["id"]))["priceable"] is False


async def test_an_ai_whose_costs_the_service_reported_is_not_priceable(client):
    ai = await measured_ai(client)
    put_call(model_id=ai["id"], cost=0.004, cost_source="reported", price_source=None)
    assert (await detail(client, "model", ai["id"]))["priceable"] is False
    # One call with no price in the period, and a price can be typed for it.
    put_call(model_id=ai["id"], cost=None, cost_source="none", price_source=None)
    assert (await detail(client, "model", ai["id"]))["priceable"] is True


async def test_the_detail_of_an_ai_lists_its_dearest_characters_then_the_rest(client):
    put_calls([row_of(card_id=f"card-{n:02}", card_name=f"Card {n}", cost=(n + 1) / 1000)
               for n in range(15)])
    # Another AI's characters and money stay out of this AI's list, a character both served too.
    put_call(model_id="ai-2", model_name="Brume", card_id="card-other", card_name="Other",
             cost=0.5)
    put_call(model_id="ai-2", model_name="Brume", card_id="card-14", card_name="Card 14",
             cost=0.3)
    got = await detail(client, "model", "ai-1")
    assert "card-other" not in [c[0] for c in got["cards"]]
    assert len(got["cards"]) == 12
    assert [c[0] for c in got["cards"][:2]] == ["card-14", "card-13"]
    assert got["cards"][0] == ["card-14", "Card 14", "character", 0.015, 1, 0, False, True]
    lines, cost, calls_, unpriced = got["cards_rest"]
    assert (lines, calls_, unpriced) == (3, 3, 0)
    assert cost == pytest.approx(0.006)


async def test_the_characters_of_an_ai_say_their_calls_with_no_price(client):
    # Two calls with Serana and no price; one with Lyra priced, one not.
    put_call(card_id="card-1", cost=None, cost_source="none")
    put_call(card_id="card-1", cost=None, cost_source="none")
    put_call(card_id="card-2", card_name="Lyra", cost=0.02)
    put_call(card_id="card-2", card_name="Lyra", cost=None, cost_source="none")
    cards = {c[0]: c for c in (await detail(client, "model", "ai-1"))["cards"]}
    assert cards["card-1"] == ["card-1", "Serana", "character", 0, 2, 2, False, True]
    assert cards["card-2"] == ["card-2", "Lyra", "character", 0.02, 2, 1, False, True]


async def test_the_shares_of_free_calls_say_they_were_free(client):
    # An AI at home served Serana only for free, and Lyra once for free and once with no price.
    home = {"model_id": "ai-home", "model_name": "Home", "local": 1, "loopback": 1,
            "cost": None, "cost_source": "none", "conversation_id": "c-home"}
    put_call(**home)
    put_call(**home, purpose="memory")
    put_call(**{**home, "local": 0, "loopback": 0}, card_id="card-2", card_name="Lyra")
    put_call(**home, card_id="card-2", card_name="Lyra")
    got = await detail(client, "model", "ai-home")
    cards = {c[0]: c for c in got["cards"]}
    assert cards["card-1"] == ["card-1", "Serana", "character", 0, 2, 0, True, True]
    assert cards["card-2"] == ["card-2", "Lyra", "character", 0, 2, 1, False, True]
    # [use, cost, calls, retried, unpriced_calls, free_calls]
    assert got["uses"] == [["reply", 0, 3, 0, 1, 2], ["memory", 0, 1, 0, 0, 1]]
    convo = await detail(client, "conversation", "c-home")
    assert convo["uses"] == [["reply", 0, 3, 0, 1, 2], ["memory", 0, 1, 0, 0, 1]]


async def test_the_detail_of_a_character_and_of_a_use(client):
    put_call(conversation_id="c-1")
    put_call(conversation_id="c-2", conversation_title="By the sea", cost=0.02)
    put_call(purpose="memory", conversation_id="c-2", cost=0.001)
    card = await detail(client, "card", "card-1")
    assert (card["name"], card["kind"], card["deleted"], card["cost"], card["calls"]) == (
        "Serana", "character", True, 0.031, 3)
    assert [c[0] for c in card["conversations"]] == ["c-2", "c-1"]
    memory = await detail(client, "use", "memory")
    assert (memory["cost"], memory["calls"], memory["models"][0][0]) == (0.001, 1, "ai-1")


async def test_the_detail_of_a_character_lists_her_dearest_conversations_then_the_rest(client):
    put_calls([row_of(conversation_id=f"c-{n:03}", conversation_title=f"A long evening, part {n}",
                      cost=(n + 1) / 1000) for n in range(100)])
    resp = await client.get("/api/spending/detail", params={"cut": "card", "key": "card-1"})
    assert len(resp.content) < 2 * 1024, len(resp.content)
    card = resp.json()
    assert len(card["conversations"]) == 12
    assert [c[0] for c in card["conversations"][:2]] == ["c-099", "c-098"]
    lines, cost, calls_, unpriced = card["conversations_rest"]
    assert (lines, calls_, unpriced) == (88, 88, 0)
    assert cost == pytest.approx(sum(range(1, 89)) / 1000)
    assert (await detail(client, "card", "card-1", **{"from": "2000-01-01"}))["calls"] == 100
    put_call(card_id="card-2", conversation_id="c-alone", cost=0.1)
    put_call(card_id="card-2", conversation_id="c-alone", cost=0.2)
    alone = await detail(client, "card", "card-2")
    assert alone["conversations_rest"] is None
    assert alone["conversations"][0][2] == 0.3  # rounded, as every amount served


async def test_a_character_s_conversation_played_only_at_home_says_so(client):
    put_call(conversation_id="c-home", local=1, loopback=1, cost=None, cost_source="none")
    put_call(conversation_id="c-paid")
    card = await detail(client, "card", "card-1")
    # [id, title, cost, calls, unpriced_calls, free_only, deleted]
    assert {c[0]: (c[5], c[6]) for c in card["conversations"]} == {
        "c-home": (True, True), "c-paid": (False, True)}


async def test_a_line_with_nothing_in_the_period_is_not_found(client):
    put_call(started_at="2026-01-01T12:00:00.000+00:00")
    for cut, key in (("conversation", "convo-1"), ("use", "pen"), ("use", "nothing"),
                     ("model", "ai-1"), ("card", "card-1")):
        resp = await client.get("/api/spending/detail",
                                params={"cut": cut, "key": key, "from": "2026-11-01"})
        assert resp.status_code == 404, (cut, key)
        assert resp.json()["resource"] == "spending"


# The line on a page of its own.


async def test_total_for_the_panel_is_nothing_when_nothing_was_spent(client):
    resp = await client.get("/api/spending/total", params={"conversation": "convo-1"})
    assert resp.json() == {"total": 0, "currency": "USD", "calls": 0, "unpriced_calls": 0,
                           "free": False}
    put_call(local=1, cost=None, cost_source="none")
    resp = await client.get("/api/spending/total", params={"conversation": "convo-1"})
    assert resp.json() == {"total": 0, "currency": "USD", "calls": 1, "unpriced_calls": 0,
                           "free": True}
    assert len(resp.content) < 100


async def test_thirty_days_of_a_total_start_at_the_local_midnight_29_days_ago(client):
    tokyo = ZoneInfo("Asia/Tokyo")
    day = datetime.now(tokyo).date() - timedelta(days=29)
    first = datetime(day.year, day.month, day.day, tzinfo=tokyo)
    put_call(started_at=calls.instant(first - timedelta(minutes=1)), cost=0.5)
    put_call(started_at=calls.instant(first + timedelta(minutes=1)))
    resp = await client.get("/api/spending/total",
                            params={"model": "ai-1", "days": "30", "tz": "Asia/Tokyo"})
    assert (resp.json()["total"], resp.json()["calls"]) == (0.01, 1)
    resp = await client.get("/api/spending/total", params={"card": "card-1"})
    assert resp.json()["total"] == 0.51
    resp = await client.get("/api/spending/total", params={"card": "a", "model": "b"})
    assert (resp.status_code, resp.json()["kind"]) == (422, "bad_period")


async def test_a_total_naming_nothing_is_every_call(client):
    # The line under My AIs: what every AI cost, at the weight of one total.
    put_call(cost=0.5)
    put_call(model_id="ai-2", card_id="card-2", conversation_id="convo-2", cost=0.25)
    put_call(model_id="ai-3", cost=None, cost_source="none", price_source=None)
    put_call(outcome="running", cost=1.0)
    got = (await client.get("/api/spending/total", params={"days": "30"})).json()
    assert (got["total"], got["calls"], got["unpriced_calls"], got["free"]) == (0.75, 3, 1, False)


# A year of play.


async def test_a_year_of_calls_answers_small_and_quickly(client):
    today = datetime.now(UTC).date()
    start = datetime(today.year, today.month, today.day, tzinfo=UTC) - timedelta(days=364)
    rows = []
    for n in range(55_000):
        convo = n % 300
        rows.append(row_of(
            started_at=calls.instant(start + timedelta(seconds=n * 571)),
            conversation_id=f"convo-{convo:03}", conversation_title=f"Story {convo}",
            card_id=f"card-{convo:03}", card_name=f"Card {convo}",
            purpose=("reply", "reply", "reply", "memory", "regenerate")[n % 5],
            model_id=f"ai-{n % 4}", cost=0.0001 * (1 + n % 50)))
    put_calls(rows)
    began = time.perf_counter()
    resp = await client.get("/api/spending", headers={"Accept-Encoding": "gzip"})
    took = time.perf_counter() - began
    assert resp.status_code == 200
    assert resp.headers["content-encoding"] == "gzip"
    assert resp.num_bytes_downloaded < 8 * 1024
    assert took < 3, took
    got = resp.json()
    assert len(got["conversations"]) == 50 and len(got["cards"]) == 50
    assert got["conversations_rest"][0] == 250
    assert got["calls"] == 55_000
    assert got["series"]["step"] == "week"
    # Opening a line: under 2 KB, even the AI that served every character.
    for cut, key in (("model", "ai-0"), ("card", "card-000"), ("conversation", "convo-000"),
                     ("use", "reply")):
        resp = await client.get("/api/spending/detail", params={"cut": cut, "key": key})
        assert resp.status_code == 200
        assert len(resp.content) < 2 * 1024, (cut, len(resp.content))
