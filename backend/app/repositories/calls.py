"""The rows of `calls` once written (services/calls.py writes them), and every sum the page shows of
them. The sums are made in SQL: a year of play is tens of thousands of rows, and no row is read
into Python to add it up.

The names shown are those of today while the thing exists (a conversation renamed shows its new
title); the name copied at call time only stands for a thing deleted."""

import csv
import io
import statistics
from collections.abc import AsyncIterator
from dataclasses import dataclass
from datetime import datetime, tzinfo
from decimal import Decimal
from typing import TYPE_CHECKING, Literal

import aiosqlite

from ..db import _connect, write_transaction
from ..services.calls import Pricing, instant, pricing_of
from . import settings as settings_repo
from .base import loads

if TYPE_CHECKING:
    from ..services.periods import Period


async def claim(db: aiosqlite.Connection, job_ids: list[str], card_id: str, name: str,
                kind: str) -> int:
    """The drafts of a card not saved yet, now that it is: what writing her cost counts under her
    name. A row that already names a card keeps it. Commits. Returns how many rows it took."""
    if not job_ids:
        return 0
    cursor = await db.execute(
        "UPDATE calls SET card_id = ?, card_name = ?, card_kind = ?"
        f" WHERE card_id IS NULL AND job_id IN ({', '.join('?' for _ in job_ids)})",
        (card_id, name, kind, *job_ids))
    await db.commit()
    return cursor.rowcount


async def reprice(db: aiosqlite.Connection, model_id: str, model: str, pricing: Pricing) -> int:
    """Inside the caller's transaction: the rows of that AI and that server id with no price get
    the price typed now. Returns how many.

    A known amount never changes, a refusal costs nothing, and a call still running ends with the
    price copied at its start. A typed price has no cache prices: what came from the cache, or
    went to it, is counted as money_of counts it then."""
    cursor = await db.execute(
        "UPDATE calls SET"
        " price_in = :pin, price_out = :pout, price_cache_read = NULL, price_cache_write = NULL,"
        " price_source = 'typed_later', local = 0, cost_source = 'computed',"
        " cost = (MAX(0, tokens_in - COALESCE(tokens_cached, 0) - COALESCE(tokens_cache_write, 0))"
        " * :pin"
        " + COALESCE(tokens_cached, 0) * :pin"
        " + COALESCE(tokens_cache_write, 0) * 2 * :pin"
        " + tokens_out * :pout) / 1e6"
        " WHERE model_id = :model_id AND model_asked = :model"
        " AND cost_source = 'none' AND outcome NOT IN ('refused', 'running')",
        {"pin": pricing.price_in, "pout": pricing.price_out, "model_id": model_id,
         "model": model})
    return cursor.rowcount


# The fragments every sum shares.
# What was spent, what the original service billed through a key of one's own included.
MONEY = "(COALESCE(c.cost, 0) + COALESCE(c.cost_upstream, 0))"
# At home, or a price that came to exactly nothing: never an amount.
FREE = f"(c.local = 1 OR (c.cost_source <> 'none' AND {MONEY} = 0))"
# Read something, and no price for it. A refusal read nothing.
UNPRICED = "(c.cost_source = 'none' AND c.outcome <> 'refused' AND c.local = 0)"
# A call under way is not counted until it ends.
IN_PERIOD = "(c.started_at >= :lo AND c.started_at < :hi AND c.outcome <> 'running')"
REPLIES = "c.purpose IN ('reply', 'regenerate', 'continue')"
# What a row adds to a sum: a free row adds nothing, even one a server at home said a cost for.
SPENT = f"(CASE WHEN {FREE} THEN 0 ELSE {MONEY} END)"
# The filter of one AI, on the lists that follow it.
OF_MODEL = "(:model IS NULL OR c.model_id = :model)"
# The seven uses the page names: a memory pass and a condensation are both memory.
USE = "(CASE c.purpose WHEN 'consolidation' THEN 'memory' ELSE c.purpose END)"
USES = ("reply", "regenerate", "continue", "pen", "memory", "card", "speed")
# A long list is cut to its dearest; the rest is one line.
LISTED = 50
# The characters of an AI opened: the line opened stays under 2 KB with a year of play.
LISTED_IN_DETAIL = 12


def _rounded(value) -> float:
    """An amount to the millionth of a dollar, nothing as 0."""
    return round(value or 0.0, 6)


async def _one(db: aiosqlite.Connection, sql: str, args: dict | tuple = ()) -> aiosqlite.Row:
    return await (await db.execute(sql, args)).fetchone()


async def _all(db: aiosqlite.Connection, sql: str, args: dict | tuple = ()) -> list:
    return list(await (await db.execute(sql, args)).fetchall())


async def since(db: aiosqlite.Connection) -> str:
    """Since when calls are counted: the update, or the last clear, or an older row still kept."""
    row = await _one(db, "SELECT (SELECT value FROM settings WHERE key = 'spending_since'),"
                         " (SELECT MIN(started_at) FROM calls)")
    noted, oldest = loads(row[0], None), row[1]
    return min(v for v in (noted, oldest, instant()) if isinstance(v, str))


async def _uses(db, where: str, args: dict, *, unpriced_tokens: bool = True,
                free: bool = True) -> list[list]:
    rows = await _all(db, f"""
        SELECT {USE} AS u, SUM({SPENT}) AS cost, COUNT(*) AS n, SUM(c.attempt >= 1),
               SUM({UNPRICED}), SUM(CASE WHEN {UNPRICED} THEN c.tokens_in ELSE 0 END),
               SUM(CASE WHEN {UNPRICED} THEN c.tokens_out ELSE 0 END), SUM({FREE})
        FROM calls c WHERE {IN_PERIOD} AND {where}
        GROUP BY u ORDER BY cost DESC, n DESC, u""", args)
    out = []
    for r in rows:
        line = [r[0], _rounded(r[1]), r[2], r[3], r[4]]
        if unpriced_tokens:
            line += [r[5], r[6]]
        if free:
            line.append(r[7])
        out.append(line)
    return out


def _split(rows: list, width: int, cut: int = LISTED) -> tuple[list[list], list | None]:
    """The rows of a ranked list (slot first, then ``width`` columns, among them ``cost``, then
    the lines the slot holds): the ``cut`` dearest, and the rest in one line [lines, cost, calls,
    unpriced_calls]."""
    listed, rest = [], None
    cost_at = rows[0].keys().index("cost") - 1 if rows else 0
    for r in rows:
        if r[0] <= cut:
            listed.append(list(r[1:width + 1]))
        else:
            rest = [r[width + 1], _rounded(r["cost"]), r["n"], r["unpriced"]]
    for line in listed:
        line[cost_at] = _rounded(line[cost_at])
    return listed, rest


# What the calls with no price read and wrote, for a line with no price at all.
_UNPRICED_TOKENS = (f"SUM(CASE WHEN {UNPRICED} THEN c.tokens_in ELSE 0 END) AS unpriced_in,"
                    f" SUM(CASE WHEN {UNPRICED} THEN c.tokens_out ELSE 0 END) AS unpriced_out")
# Ranked by what was spent, then by how often, then the latest first: the same order each time.
_RANKED = ("r AS (SELECT g.*, ROW_NUMBER() OVER (ORDER BY cost DESC, n DESC, last DESC, id)"
           " AS k FROM g)")


async def _cards(db, args: dict, where: str = OF_MODEL,
                 cut: int = LISTED) -> tuple[list[list], list | None]:
    # A draft of a card not saved yet has no card: all of them are one line, "New card".
    rows = await _all(db, f"""
        WITH g AS (
            SELECT c.card_id AS id,
                   CASE WHEN c.card_id IS NULL THEN NULL ELSE COALESCE(ch.name, c.card_name) END
                       AS name,
                   COALESCE(ch.kind, c.card_kind) AS kind, SUM({SPENT}) AS cost, COUNT(*) AS n,
                   SUM({UNPRICED}) AS unpriced, {_UNPRICED_TOKENS}, SUM(NOT {FREE}) = 0 AS free_only,
                   c.card_id IS NOT NULL AND ch.id IS NULL AS deleted, MAX(c.started_at) AS last
            FROM calls c LEFT JOIN characters ch ON ch.id = c.card_id
            WHERE {IN_PERIOD} AND {where}
              AND (c.card_id IS NOT NULL OR (c.purpose = 'card' AND c.job_id IS NOT NULL))
            GROUP BY c.card_id),
        {_RANKED}
        SELECT MIN(k) AS slot, id, name, kind, SUM(cost) AS cost, SUM(n) AS n,
               SUM(unpriced) AS unpriced, SUM(unpriced_in), SUM(unpriced_out), free_only,
               deleted, COUNT(*)
        FROM r GROUP BY CASE WHEN k <= {cut} THEN k ELSE {cut + 1} END ORDER BY slot""",
                          args)
    listed, rest = _split(rows, 10, cut)
    for line in listed:
        line[8], line[9] = bool(line[8]), bool(line[9])
    return listed, rest


async def _conversations(db, args: dict) -> tuple[list[list], list | None]:
    rows = await _all(db, f"""
        WITH g AS (
            SELECT c.conversation_id AS id, COALESCE(v.title, c.conversation_title) AS title,
                   COALESCE(vc.name, c.card_name) AS card_name, SUM({SPENT}) AS cost,
                   COUNT(*) AS n, SUM({UNPRICED}) AS unpriced, {_UNPRICED_TOKENS},
                   SUM(NOT {FREE}) = 0 AS free_only,
                   v.id IS NULL AS deleted, MAX(c.started_at) AS last
            FROM calls c LEFT JOIN conversations v ON v.id = c.conversation_id
                 LEFT JOIN characters vc ON vc.id = v.character_id
            WHERE {IN_PERIOD} AND {OF_MODEL} AND c.conversation_id IS NOT NULL
            GROUP BY c.conversation_id),
        {_RANKED}
        SELECT MIN(k) AS slot, id, title, card_name, SUM(cost) AS cost, SUM(n) AS n,
               SUM(unpriced) AS unpriced, SUM(unpriced_in), SUM(unpriced_out), free_only,
               deleted, COUNT(*)
        FROM r GROUP BY CASE WHEN k <= {LISTED} THEN k ELSE {LISTED + 1} END ORDER BY slot""",
                          args)
    listed, rest = _split(rows, 10)
    for line in listed:
        line[8], line[9] = bool(line[8]), bool(line[9])
    return listed, rest


async def _series(db, p: "Period") -> list[list]:
    """One bar a bucket: the replies, the rest, and how many calls of both had no price, as their
    amount alone would say nothing was spent. The buckets are a table of bounds joined to the
    rows, so that each is an index range."""
    bounds = ", ".join("(?, ?, ?)" for _ in p.buckets)
    args = [value for i, (_, lo, hi) in enumerate(p.buckets) for value in (i, lo, hi)]
    rows = await _all(db, f"""
        WITH b(i, lo, hi) AS (VALUES {bounds})
        SELECT b.i, COALESCE(SUM(CASE WHEN {REPLIES} THEN {SPENT} END), 0),
               COALESCE(SUM(CASE WHEN NOT ({REPLIES}) THEN {SPENT} END), 0),
               COALESCE(SUM({UNPRICED}), 0)
        FROM b LEFT JOIN calls c
             ON c.started_at >= b.lo AND c.started_at < b.hi AND c.outcome <> 'running'
        GROUP BY b.i ORDER BY b.i""", tuple(args))
    return [[p.buckets[r[0]][0], _rounded(r[1]), _rounded(r[2]), r[3]] for r in rows]


async def _billed_by(db, where: str, args: dict) -> dict[str | None, str]:
    """model_id -> the provider that billed the upstream part of its calls on a key of one's own,
    when one alone did: two, or one not known, and no name is said rather than one of them."""
    rows = await _all(db, f"""
        SELECT c.model_id, MAX(c.upstream)
        FROM calls c
        WHERE {IN_PERIOD} AND {where} AND NOT {FREE} AND c.cost_upstream > 0
        GROUP BY c.model_id
        HAVING COUNT(c.upstream) = COUNT(*) AND COUNT(DISTINCT c.upstream) = 1""", args)
    return {r[0]: r[1] for r in rows}


async def summary(db: aiosqlite.Connection, p: "Period", model_id: str | None) -> dict:
    """GET /api/spending. The filter of one AI narrows the uses, the characters and the
    conversations, and gives its own total; the total, the period before, the bars, the AIs and
    the free ones always count everything."""
    args = {"lo": p.lo, "hi": p.hi, "model": model_id}
    head = await _one(db, f"""
        SELECT SUM({SPENT}), COUNT(*), SUM(CASE WHEN c.model_id = :model THEN {SPENT} END),
               SUM(CASE WHEN c.cost_source = 'reported' THEN {SPENT} END),
               SUM(CASE WHEN c.cost_source = 'computed' AND c.price_source = 'read'
                        THEN {SPENT} END),
               SUM(CASE WHEN c.cost_source = 'computed'
                         AND c.price_source IN ('typed', 'typed_later') THEN {SPENT} END),
               SUM(CASE WHEN c.cost_source = 'computed' AND c.tokens_source <> 'server'
                        THEN {SPENT} END),
               SUM(CASE WHEN NOT ({REPLIES}) THEN {SPENT} END), SUM(NOT ({REPLIES})),
               SUM({UNPRICED}), SUM(CASE WHEN {UNPRICED} THEN c.tokens_in ELSE 0 END),
               SUM(CASE WHEN {UNPRICED} THEN c.tokens_out ELSE 0 END),
               SUM(NOT ({REPLIES}) AND {UNPRICED}), SUM(NOT ({REPLIES}) AND {FREE})
        FROM calls c WHERE {IN_PERIOD}""", args)
    counted_from = await since(db)
    previous = None
    # None from the start, and for days that end before counting began: nothing of them was
    # ever counted, and "nothing" would not be true.
    if p.previous is not None and p.previous[1] > counted_from:
        before = await _one(db, f"SELECT SUM({SPENT}), SUM({UNPRICED}) FROM calls c"
                                f" WHERE {IN_PERIOD}", {"lo": p.previous[0], "hi": p.previous[1]})
        previous = {"cost": _rounded(before[0]), "unpriced_calls": before[1] or 0}
    # The sums are spelled out in the ORDER BY: in an expression there, SQLite reads "cost" as
    # the column of calls, one row of the group, before it reads it as the alias of the sum.
    models = await _all(db, f"""
        SELECT c.model_id, COALESCE(m.name, c.model_name), COALESCE(s.name, c.service_name),
               SUM(COALESCE(c.cost, 0)) AS cost, SUM(COALESCE(c.cost_upstream, 0)) AS upstream_cost,
               NULL, COUNT(*), SUM({REPLIES}), SUM(c.tokens_in), SUM(c.tokens_out),
               SUM({UNPRICED}), m.id IS NULL, MAX(c.started_at) AS last
        FROM calls c LEFT JOIN models m ON m.id = c.model_id
             LEFT JOIN connections s ON s.id = m.connection_id
        WHERE {IN_PERIOD} AND NOT {FREE}
        GROUP BY c.model_id
        ORDER BY SUM(COALESCE(c.cost, 0)) + SUM(COALESCE(c.cost_upstream, 0)) DESC,
                 last DESC""", args)
    free = await _all(db, f"""
        SELECT c.model_id, COALESCE(m.name, c.model_name),
               CASE WHEN c.loopback = 1 THEN 'pc' WHEN c.local = 1 THEN 'network'
                    ELSE 'service' END,
               SUM({REPLIES}), SUM(c.tokens_in) AS tokens, MAX(c.started_at) AS last,
               COALESCE(s.name, c.service_name)
        FROM calls c LEFT JOIN models m ON m.id = c.model_id
             LEFT JOIN connections s ON s.id = m.connection_id
        WHERE {IN_PERIOD} AND {FREE}
        GROUP BY c.model_id ORDER BY tokens DESC, last DESC""", args)
    cards, cards_rest = await _cards(db, args)
    conversations, conversations_rest = await _conversations(db, args)
    billed_by = await _billed_by(db, "1", args)
    return {
        "since": counted_from, "currency": "USD",
        "total": _rounded(head[0]),
        "model_total": _rounded(head[2]) if model_id is not None else None,
        "previous": previous, "calls": head[1],
        "sources": {"reported": _rounded(head[3]), "computed_read": _rounded(head[4]),
                    "computed_typed": _rounded(head[5]), "estimated": _rounded(head[6])},
        "outside_replies": {"cost": _rounded(head[7]), "calls": head[8] or 0,
                            "unpriced_calls": head[12] or 0, "free_calls": head[13] or 0},
        "uses": await _uses(db, OF_MODEL, args),
        "series": {"step": p.step, "points": await _series(db, p)},
        "models": [[r[0], r[1], r[2], _rounded(r[3]), _rounded(r[4]), billed_by.get(r[0]), r[6],
                    r[7], r[8], r[9], r[10], bool(r[11])] for r in models],
        "free": [[r[0], r[1], r[2], r[3], r[4], r[6]] for r in free],
        "cards": cards, "cards_rest": cards_rest,
        "conversations": conversations, "conversations_rest": conversations_rest,
        "unpriced": {"calls": head[9] or 0, "tokens_in": head[10] or 0,
                     "tokens_out": head[11] or 0},
    }


async def _models_of(db, where: str, args: dict) -> list[list]:
    """[model_id, name, cost, calls, unpriced_calls, free] of the rows ``where`` names."""
    rows = await _all(db, f"""
        SELECT c.model_id, COALESCE(m.name, c.model_name), SUM({SPENT}) AS cost, COUNT(*),
               SUM({UNPRICED}), SUM(NOT {FREE}) = 0, MAX(c.started_at) AS last
        FROM calls c LEFT JOIN models m ON m.id = c.model_id
        WHERE {IN_PERIOD} AND {where}
        GROUP BY c.model_id ORDER BY cost DESC, last DESC""", args)
    return [[r[0], r[1], _rounded(r[2]), r[3], r[4], bool(r[5])] for r in rows]


async def _detail_of_model(db, key: str, args: dict) -> dict | None:
    where = "c.model_id = :key"
    head = await _one(db, f"""
        SELECT COUNT(*), SUM(CASE WHEN {FREE} THEN 0 ELSE COALESCE(c.cost, 0) END),
               SUM(CASE WHEN {FREE} THEN 0 ELSE COALESCE(c.cost_upstream, 0) END),
               SUM({UNPRICED}), SUM(c.tokens_in), SUM(c.tokens_out),
               SUM(COALESCE(c.tokens_cached, 0)), SUM(COALESCE(c.tokens_reasoning, 0)),
               SUM(CASE WHEN c.cost_source = 'reported' THEN {SPENT} END),
               SUM(CASE WHEN c.cost_source = 'computed' AND c.price_source = 'read'
                        THEN {SPENT} END),
               SUM(CASE WHEN c.cost_source = 'computed'
                         AND c.price_source IN ('typed', 'typed_later') THEN {SPENT} END),
               SUM(CASE WHEN c.cost_source = 'computed' AND c.tokens_source <> 'server'
                        THEN {SPENT} END),
               MAX(c.cost_source = 'computed' AND COALESCE(c.tokens_cached, 0) > 0
                   AND c.price_cache_read IS NULL)
        FROM calls c WHERE {IN_PERIOD} AND {where}""", args)
    if not head[0]:
        return None
    names = await _one(db, f"""
        SELECT COALESCE(m.name, c.model_name), COALESCE(s.name, c.service_name), m.id IS NULL,
               MAX(c.started_at)
        FROM calls c LEFT JOIN models m ON m.id = c.model_id
             LEFT JOIN connections s ON s.id = m.connection_id
        WHERE {IN_PERIOD} AND {where}""", args)
    model = await _one(db, "SELECT * FROM models WHERE id = ?", (args["key"],))
    # The characters it served, cut as the page's own list is: an AI that served hundreds would
    # make the line opened tens of KB.
    cards, cards_rest = await _cards(db, args, where, LISTED_IN_DETAIL)
    return {
        "name": names[0], "service_name": names[1], "deleted": bool(names[2]),
        # A price can be typed, and would price something: calls of the period with none.
        "priceable": model is not None and pricing_of(dict(model)).source is None
        and bool(head[3]),
        "per100": (await per100_all(db, args["key"])).get(args["key"]),
        "cost": _rounded(head[1]), "cost_upstream": _rounded(head[2]),
        "upstream": (await _billed_by(db, where, args)).get(args["key"]), "calls": head[0], "unpriced_calls": head[3],
        "tokens": {"in": head[4], "out": head[5], "cached": head[6], "reasoning": head[7]},
        "sources": {"reported": _rounded(head[8]), "computed_read": _rounded(head[9]),
                    "computed_typed": _rounded(head[10]), "estimated": _rounded(head[11])},
        "at_most": bool(head[12]),
        # [use, cost, calls, retried, unpriced_calls, free_calls]
        "uses": await _uses(db, where, args, unpriced_tokens=False),
        # [card_id, name, kind, cost, calls, unpriced_calls, free_only, deleted]
        "cards": [[*line[:6], line[8], line[9]] for line in cards],
        "cards_rest": cards_rest,
    }


async def _detail_of_card(db, key: str, args: dict) -> dict | None:
    # The empty key is the line of the drafts of cards not saved yet.
    where = ("c.card_id = :key" if key else
             "(c.card_id IS NULL AND c.purpose = 'card' AND c.job_id IS NOT NULL)")
    head = await _one(db, f"""
        SELECT COUNT(*), SUM({SPENT}), SUM({UNPRICED}), c.card_name, c.card_kind,
               MAX(c.started_at)
        FROM calls c WHERE {IN_PERIOD} AND {where}""", args)
    if not head[0]:
        return None
    card = await _one(db, "SELECT name, kind FROM characters WHERE id = ?", (key,)) \
        if key else None
    # Her conversations, cut as the detail of an AI cuts its characters: a character played for a
    # year would make the line opened several KB.
    rows = await _all(db, f"""
        WITH g AS (
            SELECT c.conversation_id AS id, COALESCE(v.title, c.conversation_title) AS title,
                   SUM({SPENT}) AS cost, COUNT(*) AS n, SUM({UNPRICED}) AS unpriced,
                   SUM(NOT {FREE}) = 0 AS free_only, v.id IS NULL AS deleted,
                   MAX(c.started_at) AS last
            FROM calls c LEFT JOIN conversations v ON v.id = c.conversation_id
            WHERE {IN_PERIOD} AND {where} AND c.conversation_id IS NOT NULL
            GROUP BY c.conversation_id),
        {_RANKED}
        SELECT MIN(k) AS slot, id, title, SUM(cost) AS cost, SUM(n) AS n,
               SUM(unpriced) AS unpriced, free_only, deleted, COUNT(*)
        FROM r GROUP BY CASE WHEN k <= {LISTED_IN_DETAIL} THEN k ELSE {LISTED_IN_DETAIL + 1} END
        ORDER BY slot""", args)
    conversations, conversations_rest = _split(rows, 7, LISTED_IN_DETAIL)
    return {
        "name": (card["name"] if card else head[3]) if key else None,
        "kind": card["kind"] if card else head[4],
        "deleted": bool(key) and card is None,
        "cost": _rounded(head[1]), "calls": head[0], "unpriced_calls": head[2],
        "models": await _models_of(db, where, args),
        "conversations": [[*line[:5], bool(line[5]), bool(line[6])] for line in conversations],
        "conversations_rest": conversations_rest,
    }


async def _detail_of_conversation(db, key: str, args: dict) -> dict | None:
    where = "c.conversation_id = :key"
    head = await _one(db, f"""
        SELECT COUNT(*), SUM({SPENT}), SUM({UNPRICED}), c.conversation_title, c.card_name,
               MAX(c.started_at)
        FROM calls c WHERE {IN_PERIOD} AND {where}""", args)
    if not head[0]:
        return None
    convo = await _one(db, "SELECT v.title, ch.name FROM conversations v"
                           " LEFT JOIN characters ch ON ch.id = v.character_id WHERE v.id = ?",
                       (key,))
    # How the price of a reply grew as the story did: the first tenth against the last.
    growth = await _one(db, f"""
        WITH t AS (SELECT {MONEY} AS money, NTILE(10) OVER (ORDER BY c.started_at) AS tenth
                   FROM calls c
                   WHERE {IN_PERIOD} AND {where} AND {REPLIES} AND c.outcome = 'whole'
                     AND c.cost_source <> 'none' AND NOT {FREE})
        SELECT COUNT(*), AVG(CASE WHEN tenth = 1 THEN money END),
               AVG(CASE WHEN tenth = 10 THEN money END) FROM t""", args)
    return {
        "title": convo["title"] if convo else head[3],
        "card_name": convo["name"] if convo else head[4],
        "deleted": convo is None,
        "cost": _rounded(head[1]), "calls": head[0], "unpriced_calls": head[2],
        "models": await _models_of(db, where, args),
        # [use, cost, calls, retried, unpriced_calls, free_calls]
        "uses": await _uses(db, where, args, unpriced_tokens=False),
        "growth": {"first": _rounded(growth[1]), "last": _rounded(growth[2])}
        if growth[0] >= 10 else None,
    }


async def _detail_of_use(db, key: str, args: dict) -> dict | None:
    if key not in USES:
        return None
    where = f"{USE} = :key"
    [line] = await _uses(db, where, args, free=False) or [None]
    if line is None:
        return None
    return {
        "use": key, "cost": line[1], "calls": line[2], "retried": line[3],
        "unpriced_calls": line[4], "unpriced_tokens_in": line[5],
        "unpriced_tokens_out": line[6], "models": await _models_of(db, where, args),
    }


_DETAILS = {"model": _detail_of_model, "card": _detail_of_card,
            "conversation": _detail_of_conversation, "use": _detail_of_use}


async def detail(db: aiosqlite.Connection,
                 cut: Literal["model", "card", "conversation", "use"], key: str,
                 p: "Period") -> dict | None:
    """One line of the page, opened; None when it has no call in the period."""
    return await _DETAILS[cut](db, key, {"lo": p.lo, "hi": p.hi, "key": key})


async def total(db: aiosqlite.Connection, *, model: str | None, card: str | None,
                conversation: str | None, lo: str | None) -> dict:
    """What one AI, one character or one conversation cost since ``lo`` (None: ever), for the
    line on its own page; every call when none is named. ``free``: it was called, and never for
    money."""
    column, key = next(((c, k) for c, k in (("model_id", model), ("card_id", card),
                                             ("conversation_id", conversation)) if k is not None),
                       (None, None))
    named = f"c.{column} = :key AND " if column else ""
    row = await _one(db, f"""
        SELECT SUM({SPENT}), COUNT(*), SUM({UNPRICED}), SUM(NOT {FREE})
        FROM calls c
        WHERE {named}c.outcome <> 'running' AND (:lo IS NULL OR c.started_at >= :lo)
        """, {"key": key, "lo": lo})
    return {"total": _rounded(row[0]), "currency": "USD", "calls": row[1],
            "unpriced_calls": row[2] or 0, "free": row[1] > 0 and not row[3]}


# Kept out of the file: the server's usage object is for a later reading, not for a sheet; and
# whether a call ran into its ceiling, which its outcome says.
_NOT_EXPORTED = ("usage_raw", "cut")
# A whole call that ran into its ceiling is a reply cut short, not a whole one.
_OUTCOME_SHOWN = "CASE WHEN outcome = 'whole' AND cut = 1 THEN 'cut' ELSE outcome END"
# A cell a spreadsheet would run as a formula: one led by one of these signs, or by any control
# character (code below 0x20, or 0x7F), which a sheet may drop before it reads the cell.
_FORMULA = ("=", "+", "-", "@")
# The instants a sheet is given in the device's own time.
_INSTANTS = ("started_at", "ended_at", "reconciled_at")
_BATCH = 500


@dataclass(frozen=True)
class Sheet:
    """The file as a spreadsheet on the device opens it: the byte order mark first, so that it
    reads UTF-8 as such; the device's decimal mark, and the separator a sheet of that mark expects
    (a comma beside a point, a semicolon beside a comma); instants in the device's zone, to the
    second, as ``2026-11-30 21:04:05``, which a sheet reads as a time in every language."""
    zone: tzinfo
    comma: bool

    @property
    def separator(self) -> str:
        return ";" if self.comma else ","


def _number(value: float) -> str:
    # The shortest digits that read back as the same number, with a decimal point: csv would
    # write a few tokens of a cheap model as 3e-05, which a sheet may not read as an amount.
    return format(Decimal(repr(value)), "f")


def _cell(value):
    if isinstance(value, str) and value and (
            value[0] in _FORMULA or ord(value[0]) < 0x20 or ord(value[0]) == 0x7F):
        return "'" + value
    if isinstance(value, float):
        return _number(value)
    return value


def _sheet_cell(value, instant: bool, sheet: Sheet):
    if instant and value is not None:
        return datetime.fromisoformat(value).astimezone(sheet.zone).strftime("%Y-%m-%d %H:%M:%S")
    if isinstance(value, float) and sheet.comma:
        return _number(value).replace(".", ",")
    return _cell(value)


def _csv_line(values, separator: str = ",") -> str:
    out = io.StringIO()
    csv.writer(out, delimiter=separator, lineterminator="\r\n").writerow(values)
    return out.getvalue()


async def export_rows(lo: str | None, hi: str | None,
                      sheet: Sheet | None = None) -> AsyncIterator[str]:
    """Every ended call from ``lo`` to ``hi`` as CSV lines, the header first: every column but
    usage_raw and cut, in the migrations' order, the outcome `cut` for a whole call cut short.
    Without ``sheet``, the form a program reads: instants in UTC as they are kept, decimal points,
    commas between. On a connection of its own, by batches, since the response is sent after the
    request's own connection is closed."""
    conn = await _connect()
    try:
        columns = [r["name"] for r in await (await conn.execute(
            "PRAGMA table_info(calls)")).fetchall() if r["name"] not in _NOT_EXPORTED]
        if sheet is None:
            yield _csv_line(columns)
        else:
            yield "\ufeff" + _csv_line(columns, sheet.separator)
        cursor = await conn.execute(
            f"SELECT {', '.join(_OUTCOME_SHOWN if c == 'outcome' else c for c in columns)}"
            " FROM calls"
            " WHERE outcome <> 'running' AND (:lo IS NULL OR started_at >= :lo)"
            " AND (:hi IS NULL OR started_at < :hi) ORDER BY started_at, id",
            {"lo": lo, "hi": hi})
        instants = [c in _INSTANTS for c in columns]
        while batch := await cursor.fetchmany(_BATCH):
            if sheet is None:
                yield "".join(_csv_line([_cell(v) for v in r]) for r in batch)
            else:
                yield "".join(_csv_line([_sheet_cell(v, i, sheet)
                                         for v, i in zip(r, instants, strict=True)],
                                        sheet.separator) for r in batch)
    finally:
        await conn.close()


async def clear(db: aiosqlite.Connection, before: str | None, *, dry_run: bool) -> dict:
    """Removes the calls that started before ``before`` (an instant; None: all), and counts from
    now. A call under way is left. ``dry_run``: what would go, and nothing written."""
    where = "outcome <> 'running' AND (:cut IS NULL OR started_at < :cut)"
    if dry_run:
        row = await _one(db, f"SELECT COUNT(*), MIN(started_at), MAX(started_at) FROM calls"
                             f" WHERE {where}", {"cut": before})
        return {"calls": row[0], "first": row[1], "last": row[2]}
    async with write_transaction(db):
        cursor = await db.execute(f"DELETE FROM calls WHERE {where}", {"cut": before})
        deleted = cursor.rowcount
        await settings_repo.store(db, "spending_since", instant())
    return {"deleted": deleted, "since": await since(db)}


async def forget(db: aiosqlite.Connection, cut: Literal["conversation", "card"], key: str) -> int:
    """Inside the caller's transaction: the money stays, the name copied goes. A character's
    goes with the titles of her conversations. Returns how many rows changed."""
    if cut == "conversation":
        cursor = await db.execute(
            "UPDATE calls SET conversation_title = NULL WHERE conversation_id = ?", (key,))
    else:
        cursor = await db.execute(
            "UPDATE calls SET card_name = NULL, conversation_title = NULL WHERE card_id = ?"
            " OR conversation_id IN (SELECT id FROM conversations WHERE character_id = ?)",
            (key, key))
    return cursor.rowcount


# What a hundred replies cost, measured: from 20 replies whose price is known.
MEASURED_FROM = 20
MEASURED_OVER = 100
# What its replies were charged against their price: from 5 whose cost the service said.
PAID_FROM = 5
# What they read and what they wrote are told apart only when the two do not go together from one
# reply to the next: as a share of what it could be, the determinant of the two equations. Under
# this, whatever else moved what they were charged comes out some thirty times larger.
PAID_APART = 1e-3
# And only when neither ratio is further than this from the ratio of both, either way: past it,
# they say more of a few odd replies than of a price.
PAID_WITHIN = 3
# How long a reply takes in play: from 5 of its last 20.
SPEED_FROM = 5
SPEED_OVER = 20


# Each AI's last 100 whole replies whose cost is known, under the server id it names now, through
# the index on (model_id, started_at), tested by its plan: the measured figure and the price paid
# read the same replies.
_LAST_REPLIES = f"""c.rowid IN (
        SELECT x.rowid FROM calls x
        WHERE x.model_id = m.id AND x.model_asked = m.model
          AND x.purpose IN ('reply', 'regenerate', 'continue') AND x.outcome = 'whole'
          AND x.cost_source <> 'none'
        ORDER BY x.started_at DESC LIMIT {MEASURED_OVER})"""

PER100 = f"""
    SELECT m.id AS model_id, COUNT(*) AS n, SUM({MONEY}) AS money,
           MAX(c.cost_source = 'computed' AND c.price_source IN ('typed', 'typed_later'))
               AS typed
    FROM models m JOIN calls c ON {_LAST_REPLIES}
    WHERE :only IS NULL OR m.id = :only
    GROUP BY m.id HAVING n >= {MEASURED_FROM}"""

# The price an AI shows now, as services/calls.py, pricing_of reads it: the price typed over the
# price read, each half on its own, and the cache's prices only beside a price read.
_TYPED = "(m.price_own_in IS NOT NULL OR m.price_own_out IS NOT NULL)"
_SHOWN_IN = "COALESCE(m.price_own_in, m.price_in)"
_SHOWN_OUT = "COALESCE(m.price_own_out, m.price_out)"
_SHOWN_CACHE_READ = f"(CASE WHEN NOT {_TYPED} THEN m.price_cache_read END)"
_SHOWN_CACHE_WRITE = f"(CASE WHEN NOT {_TYPED} THEN m.price_cache_write END)"

# What the price shown now makes of a row's tokens, by the rule of services/calls.py, money_of: what
# came from the cache at the cache's price, what went to it at its own, twice the input's when none
# was read. Not the price copied on the row: the estimates apply the ratio to the price shown now,
# which may have been typed or read again since.
_LISTED_READ = f"""(
        MAX(0, c.tokens_in - COALESCE(c.tokens_cached, 0) - COALESCE(c.tokens_cache_write, 0))
        * {_SHOWN_IN}
        + COALESCE(c.tokens_cached, 0) * COALESCE({_SHOWN_CACHE_READ}, {_SHOWN_IN})
        + COALESCE(c.tokens_cache_write, 0) * COALESCE({_SHOWN_CACHE_WRITE}, 2 * {_SHOWN_IN}))"""
_LISTED_WRITTEN = f"(c.tokens_out * {_SHOWN_OUT})"
_LISTED = f"(({_LISTED_READ} + {_LISTED_WRITTEN}) / 1e6)"

# r, w and k: what the price shown makes of what a reply read, what it makes of what it wrote and
# what it was charged, each over what the price makes of all of it, so that a reply weighs as
# another however long it is. Never over what it was charged: the cheapest replies would weigh the
# most, and with a dear host answering now and then both ratios would come out low. A reply the
# price makes nothing of divides by 0, which is NULL, and no sum of shares counts it. The + keeps
# cost_source out of SQLite's choice of index: left to it, every call whose cost was said is read
# for each AI, seconds of it after a few months.
PAID = f"""
    WITH replies AS (
        SELECT m.id AS model_id, {MONEY} AS money, {_LISTED} AS listed,
               {_LISTED_READ} / 1e6 / {_LISTED} AS r, {_LISTED_WRITTEN} / 1e6 / {_LISTED} AS w,
               {MONEY} / {_LISTED} AS k
        FROM models m JOIN calls c ON {_LAST_REPLIES}
        WHERE (:only IS NULL OR m.id = :only) AND +c.cost_source = 'reported'
          AND {_SHOWN_IN} IS NOT NULL AND {_SHOWN_OUT} IS NOT NULL)
    SELECT model_id, COUNT(*) AS n, SUM(money) AS paid, SUM(listed) AS listed,
           SUM(r * r) AS rr, SUM(r * w) AS rw, SUM(w * w) AS ww, SUM(r * k) AS rk, SUM(w * k) AS wk
    FROM replies
    GROUP BY model_id HAVING n >= {PAID_FROM} AND SUM(listed) > 0"""

# Each AI's last 20 whole replies, a first one or another, under the server id it names now, and
# how long each took: a continuation is a part of one.
SPEED = f"""
    SELECT m.id AS model_id,
           (julianday(c.ended_at) - julianday(c.started_at)) * 86400.0 AS seconds
    FROM models m JOIN calls c ON c.rowid IN (
        SELECT x.rowid FROM calls x
        WHERE x.model_id = m.id AND x.model_asked = m.model
          AND x.purpose IN ('reply', 'regenerate') AND x.outcome = 'whole'
          AND x.ended_at IS NOT NULL
        ORDER BY x.started_at DESC LIMIT {SPEED_OVER})
    WHERE :only IS NULL OR m.id = :only"""


async def per100_all(db: aiosqlite.Connection, only: str | None = None) -> dict[str, dict]:
    """model_id -> {cost, n, typed}: what its last 100 whole replies cost, made a hundred, for the
    AIs with 20 or more (``only``: that AI alone). Only the server id the AI names now counts: an
    id edited in place is another model.

    Each AI takes its own last 100 through the index on (model_id, started_at): the list of the
    AIs asks it on every page, and a year of play must not be read and sorted for it."""
    rows = await _all(db, PER100, {"only": only})
    return {r["model_id"]: {"cost": _rounded(r["money"] * 100 / r["n"]), "n": r["n"],
                            "typed": bool(r["typed"])} for r in rows}


def _paid_apart(sums: aiosqlite.Row, ratio: float) -> tuple[float, float]:
    """What was charged for what was read, its cache included, and for what was written, each
    against the price shown: the two ratios that come nearest to what each reply was charged, as a
    share of what that price makes of it (least squares): applied to those replies, they make nearly
    what they were charged in all. ``ratio`` for both when the replies do not tell them apart."""
    most = sums["rr"] * sums["ww"]
    determinant = most - sums["rw"] ** 2
    if determinant > PAID_APART * most:
        read = (sums["rk"] * sums["ww"] - sums["wk"] * sums["rw"]) / determinant
        written = (sums["wk"] * sums["rr"] - sums["rk"] * sums["rw"]) / determinant
        if all(ratio / PAID_WITHIN <= x <= ratio * PAID_WITHIN for x in (read, written)):
            return read, written
    return ratio, ratio


async def paid_all(db: aiosqlite.Connection, only: str | None = None) -> dict[str, dict]:
    """model_id -> {ratio, n, read, written}: among the replies per100_all reads, those whose cost
    the service said; what they were charged, a key of one's own included, against what the AI's
    price shown now makes of their tokens, in all, then of what they read and of what they wrote
    apart (_paid_apart): a reply late in a long story is nearly all reading. From 5 of them, and a
    whole price that makes more than nothing. A service that routes to another host than the one
    its price is listed for (as OpenRouter does) shows here; a price typed as what they were
    charged brings it back to 1."""
    out = {}
    for r in await _all(db, PAID, {"only": only}):
        ratio = r["paid"] / r["listed"]
        read, written = _paid_apart(r, ratio)
        out[r["model_id"]] = {"ratio": round(ratio, 4), "n": r["n"], "read": round(read, 4),
                              "written": round(written, 4)}
    return out


async def speed_all(db: aiosqlite.Connection, only: str | None = None) -> dict[str, dict]:
    """model_id -> {seconds, n}: how long its last 20 whole replies took most often (their
    median), from 5. The median: one reply held up by a busy service does not make them all slow."""
    took: dict[str, list[float]] = {}
    for r in await _all(db, SPEED, {"only": only}):
        took.setdefault(r["model_id"], []).append(r["seconds"])
    return {model_id: {"seconds": round(statistics.median(seconds), 1), "n": len(seconds)}
            for model_id, seconds in took.items() if len(seconds) >= SPEED_FROM}


async def call_end(db: aiosqlite.Connection, row_id: str | None) -> dict:
    """What a call's row says once it has ended: the thinking its server counted (None: not said),
    and what it cost (None: not known, or at home, where it is never an amount)."""
    row = None if row_id is None else await _one(
        db, f"SELECT c.tokens_reasoning,"
            f" CASE WHEN c.local = 1 OR c.cost_source = 'none' THEN NULL ELSE {MONEY} END"
            f" FROM calls c WHERE c.id = ?", (row_id,))
    return {"reasoning": row[0], "cost": row[1]} if row else {"reasoning": None, "cost": None}
