"""What OpenRouter charged is counted once: every amount of the page, of the lines on the pages of
an AI, a character and a conversation, of the measured hundred replies and of the export, equals
what the service said it charged.

The usage objects are OpenRouter's as it sends them at the end of a stream. An ordinary call says
both what it charged (cost) and what it paid the provider upstream (cost_details), the second
already inside the first; a call made with a key of one's own (is_byok) is charged a small fee,
and the provider bills the person's own key for the rest."""

import csv
import io
import json
import os
from datetime import UTC, datetime, timedelta

import pytest

from app.providers import CallFigures
from app.services import calls

from .conftest import send
from .helpers import add_model
from .test_calls_after import RECORD, lists, openrouter_ai  # noqa: F401  (lists: a fixture)
from .test_calls_after import write_row as write_stopped
from .test_calls_record import rows as rows_of_calls
from .test_my_ais_api import HOSTED, Lists, Model, conversation_on, model_of
from .test_spending_api import put_calls, row_of

# One real ordinary call, as OpenRouter counted it.
CHARGED = 0.001146225
ORDINARY = {
    "prompt_tokens": 1830, "completion_tokens": 61, "total_tokens": 1891, "cost": CHARGED,
    "is_byok": False,
    "prompt_tokens_details": {"cached_tokens": 0, "audio_tokens": 0},
    "cost_details": {"upstream_inference_cost": CHARGED,
                     "upstream_inference_prompt_cost": 0.000915,
                     "upstream_inference_completions_cost": 0.000231225},
    "completion_tokens_details": {"reasoning_tokens": 0, "image_tokens": 0},
}
FEE, BILLED_UPSTREAM = 0.0006, 0.012
BYOK = {
    "prompt_tokens": 1830, "completion_tokens": 61, "total_tokens": 1891, "cost": FEE,
    "is_byok": True, "cost_details": {"upstream_inference_cost": BILLED_UPSTREAM},
}
# Each counted figure must come within this of the service's: the page rounds to the millionth.
NEAR = 1.5e-6
# EVERMIND_PRINT_SUMS=1: the mixed history's figures side by side, as recomputed and as given.
PRINT = bool(os.environ.get("EVERMIND_PRINT_SUMS"))


def counted(usage: dict, provider: str) -> list[str]:
    piece = {"id": "gen-or-1", "model": "aurore/aurore-large", "provider": provider}
    return [json.dumps({**piece, "choices": [{"delta": {"content": "*She nods.*"},
                                              "finish_reason": None}]}),
            json.dumps({**piece, "choices": [{"delta": {}, "finish_reason": "stop"}],
                        "usage": usage}),
            "[DONE]"]


async def played(client, monkeypatch, *answers: list[str], replies: int) -> tuple[dict, dict]:
    """``replies`` turns of one conversation with one AI, the model answering ``answers`` in turn
    (the last one again after them)."""
    ai = await add_model(client, base_url=HOSTED, model="aurore", name="Aurore")
    convo = await conversation_on(client, ai["id"])
    Model(*answers).serve(monkeypatch)
    for _ in range(replies):
        assert await send(client, convo["id"]) is None
    await calls.drain()
    return ai, convo


async def got(client, path: str, **params) -> dict:
    resp = await client.get(f"/api/spending{path}", params=params)
    assert resp.status_code == 200, resp.text
    return resp.json()


async def every_figure(client, ai: dict, convo: dict) -> dict[str, float]:
    """Each amount the page and its neighbours say of a history of one AI, one character and one
    conversation."""
    card = convo["character_id"]
    summary = await got(client, "", model=ai["id"])
    [line] = summary["models"]
    model = await got(client, "/detail", cut="model", key=ai["id"])
    card_detail = await got(client, "/detail", cut="card", key=card)
    convo_detail = await got(client, "/detail", cut="conversation", key=convo["id"])
    uses = [await got(client, "/detail", cut="use", key=use[0]) for use in summary["uses"]]
    export = list(csv.DictReader(io.StringIO(
        (await client.get("/api/spending/export.csv")).text)))
    return {
        "total": summary["total"], "model_total": summary["model_total"],
        "reported": summary["sources"]["reported"],
        "bars": sum(p[1] + p[2] for p in summary["series"]["points"]),
        "uses": sum(u[1] for u in summary["uses"]),
        "cards": sum(c[3] for c in summary["cards"]),
        "conversations": sum(c[3] for c in summary["conversations"]),
        "ai line": line[3] + line[4],
        "ai detail": model["cost"] + model["cost_upstream"],
        "ai detail reported": model["sources"]["reported"],
        "ai detail uses": sum(u[1] for u in model["uses"]),
        "ai detail cards": sum(c[3] for c in model["cards"]),
        "card detail": card_detail["cost"],
        "conversation detail": convo_detail["cost"],
        "conversation detail uses": sum(u[1] for u in convo_detail["uses"]),
        "use details": sum(u["cost"] for u in uses),
        **{f"total of {k}": (await got(client, "/total", **{k: v}))["total"]
           for k, v in (("model", ai["id"]), ("card", card), ("conversation", convo["id"]))},
        "total of all": (await got(client, "/total"))["total"],
        "export": sum(float(r["cost"] or 0) + float(r["cost_upstream"] or 0) for r in export),
    }


async def measured(client, ai: dict) -> tuple[float, float]:
    """What a hundred replies cost, on the detail of the AI and in My AIs."""
    model = await got(client, "/detail", cut="model", key=ai["id"])
    return model["per100"]["cost"], (await model_of(client, ai["id"]))["per100"]["cost"]


async def test_an_ordinary_reply_is_counted_at_what_openrouter_charged(client, monkeypatch):
    ai, convo = await played(client, monkeypatch, counted(ORDINARY, "Lumen"), replies=20)

    found = rows_of_calls()
    assert {(r["cost"], r["cost_upstream"], r["cost_source"]) for r in found} == {
        (CHARGED, None, "reported")}
    charged = CHARGED * len(found)
    figures = await every_figure(client, ai, convo)
    assert figures == pytest.approx(dict.fromkeys(figures, charged), abs=NEAR)
    assert await measured(client, ai) == pytest.approx((100 * CHARGED, 100 * CHARGED), abs=NEAR)
    # Nothing was billed upstream on a key of one's own: no one is named for it.
    [line] = (await got(client, ""))["models"]
    assert (line[4], line[5]) == (0, None)
    model = await got(client, "/detail", cut="model", key=ai["id"])
    assert (model["cost_upstream"], model["upstream"]) == (0, None)


async def test_a_byok_reply_is_its_fee_and_what_the_provider_billed(client, monkeypatch):
    ai, convo = await played(client, monkeypatch, counted(BYOK, "Lumen"), replies=20)

    found = rows_of_calls()
    assert {(r["cost"], r["cost_upstream"]) for r in found} == {(FEE, BILLED_UPSTREAM)}
    paid = (FEE + BILLED_UPSTREAM) * len(found)
    figures = await every_figure(client, ai, convo)
    assert figures == pytest.approx(dict.fromkeys(figures, paid), abs=NEAR)
    assert await measured(client, ai) == pytest.approx(
        (100 * (FEE + BILLED_UPSTREAM),) * 2, abs=NEAR)
    [line] = (await got(client, ""))["models"]
    assert line[3:6] == [pytest.approx(FEE * len(found)),
                         pytest.approx(BILLED_UPSTREAM * len(found)), "Lumen"]


async def test_a_mixed_history_adds_each_call_once(client, monkeypatch):
    # Ordinary replies, then one on a key of one's own, then ordinary ones again: the model's
    # answers in turn, the last one standing for every request after them.
    answers = [counted(ORDINARY, "Lumen")] * 9 + [counted(BYOK, "Brume")] \
        + [counted(ORDINARY, "Lumen")]
    ai, convo = await played(client, monkeypatch, *answers, replies=21)

    found = rows_of_calls()
    byok = [r for r in found if r["cost"] == FEE]
    assert len(byok) == 1 and byok[0]["cost_upstream"] == BILLED_UPSTREAM
    assert all(r["cost_upstream"] is None for r in found if r["cost"] == CHARGED)
    paid = CHARGED * (len(found) - 1) + FEE + BILLED_UPSTREAM
    figures = await every_figure(client, ai, convo)
    assert figures == pytest.approx(dict.fromkeys(figures, paid), abs=NEAR)
    # The upstream part has one provider behind it, whoever served the other calls: it is named.
    [line] = (await got(client, ""))["models"]
    assert line[4:6] == [pytest.approx(BILLED_UPSTREAM), "Brume"]
    model = await got(client, "/detail", cut="model", key=ai["id"])
    assert model["upstream"] == "Brume"


# A history of every kind of call, each figure the API gives recomputed here from its rows.


def free(row: dict) -> bool:
    """At home, or a price that came to exactly nothing."""
    money = (row["cost"] or 0) + (row["cost_upstream"] or 0)
    return row["local"] == 1 or (row["cost_source"] != "none" and money == 0)


def spent(row: dict) -> float:
    """What a row adds to a sum, as the page means it: a free call adds nothing; any other adds
    what was charged, and what a key of one's own was billed upstream."""
    return 0.0 if free(row) else (row["cost"] or 0) + (row["cost_upstream"] or 0)


def unpriced(row: dict) -> bool:
    return row["cost_source"] == "none" and row["outcome"] != "refused" and row["local"] == 0


def sums(found: list[dict], key) -> dict:
    out: dict = {}
    for row in found:
        out[key(row)] = out.get(key(row), 0.0) + spent(row)
    return out


def said(usage: dict, outcome: str = "whole", pricing: calls.Pricing | None = None,
         local: bool = False) -> dict:
    """The columns a call's end writes from what its server said."""
    pricing = pricing or calls.Pricing(None, None, None, None, None)
    figures = CallFigures(usage=usage, usage_final=True)
    tokens = calls.tokens_of(figures, outcome=outcome, prompt_estimate=1000)
    cost, upstream, source = calls.cost_of(figures, tokens, pricing, outcome=outcome,
                                           local=local)
    return {"cost": cost, "cost_upstream": upstream, "cost_source": source,
            "tokens_in": tokens.tokens_in, "tokens_out": tokens.tokens_out,
            "usage_raw": json.dumps(usage) if usage else None}


async def seeded_history(client, monkeypatch) -> dict:
    """Ordinary and BYOK replies said by OpenRouter, a memory pass, a stopped call priced at a
    price read, a reply at home, one with no price, a refusal, and a stopped call completed from
    OpenRouter's record of an ordinary call."""
    ai = await openrouter_ai(client)
    on_or = {"model_id": ai["id"], "model_name": "Aurore", "service_id": ai["service"]["id"],
             "family": "openrouter", "model_asked": ai["model"], "price_in": None,
             "price_out": None, "price_source": None}
    read = calls.Pricing(5.0, 50.0, None, None, "read")
    base = datetime.now(UTC) - timedelta(minutes=30)
    at = iter(calls.instant(base + timedelta(seconds=i)) for i in range(100))
    rows = [row_of(**on_or, **said(ORDINARY), started_at=next(at)) for _ in range(19)]
    rows.append(row_of(**on_or, **said(BYOK), upstream="Brume", started_at=next(at)))
    rows.append(row_of(**on_or, **said(ORDINARY), purpose="memory", conversation_id="convo-2",
                       started_at=next(at)))
    rows.append(row_of(model_id="ai-read", model_name="Lumen Read", card_id="card-2",
                       card_name="Hakon", conversation_id="convo-2", outcome="stopped",
                       **said({"prompt_tokens": 1200}, outcome="stopped", pricing=read),
                       started_at=next(at)))
    rows.append(row_of(model_id="ai-home", model_name="Home", family="lmstudio", local=1,
                       loopback=1, price_in=None, price_out=None, price_source=None,
                       **said({"prompt_tokens": 900, "completion_tokens": 90}, local=True),
                       started_at=next(at)))
    rows.append(row_of(model_id="ai-none", model_name="Unpriced", price_in=None, price_out=None,
                       price_source=None, **said({}), started_at=next(at)))
    rows.append(row_of(**on_or, **said({}, outcome="refused"), outcome="refused", status=429,
                       started_at=next(at)))
    put_calls([{**rows[0], **r} for r in rows])

    served = Lists({"/api/v1/generation": {"data": {
        **RECORD["data"], "upstream_inference_cost": RECORD["data"]["total_cost"]}}})
    monkeypatch.setattr(calls, "client_factory", served.factory)
    write_stopped("reconciled", model_id=ai["id"], service_id=ai["service"]["id"],
                  model_name="Aurore", model_asked=ai["model"], card_id="card-1",
                  conversation_id="convo-1", started_at=next(at))
    assert await calls.reconcile_row("reconciled") is True
    return ai


@pytest.mark.usefixtures("lists")
async def test_every_figure_of_a_mixed_history_is_the_sum_of_its_rows(client, monkeypatch):
    ai = await seeded_history(client, monkeypatch)
    found = rows_of_calls()
    kinds = {(r["cost_source"], r["cost_upstream"] is not None, r["local"], r["outcome"])
             for r in found}
    assert {("reported", True, 0, "whole"), ("reported", False, 0, "whole"),
            ("reported", False, 0, "stopped"), ("computed", False, 0, "stopped"),
            ("none", False, 1, "whole"), ("none", False, 0, "whole"),
            ("none", False, 0, "refused")} <= kinds

    by_model = sums(found, lambda r: r["model_id"])
    by_card = sums(found, lambda r: r["card_id"])
    by_convo = sums(found, lambda r: r["conversation_id"])
    by_use = sums(found, lambda r: r["purpose"])
    total = sum(spent(r) for r in found)
    # What was paid: twenty ordinary calls, one on a key of one's own, the record's, and the
    # stopped call at its price.
    assert total == pytest.approx(20 * CHARGED + FEE + BILLED_UPSTREAM
                                  + RECORD["data"]["total_cost"] + 1200 * 5.0 / 1e6)
    paid = {r["model_id"] for r in found if not free(r)}
    upstream = {m: sum(r["cost_upstream"] or 0 for r in found if r["model_id"] == m and spent(r))
                for m in by_model}
    replies = sorted((r for r in found if r["model_id"] == ai["id"] and r["purpose"] == "reply"
                      and r["outcome"] == "whole" and r["cost_source"] != "none"),
                     key=lambda r: r["started_at"])[-100:]
    expected = {
        "total": total,
        "reported": sum(spent(r) for r in found if r["cost_source"] == "reported"),
        "computed_read": sum(spent(r) for r in found if r["cost_source"] == "computed"),
        "outside replies": sum(spent(r) for r in found if r["purpose"] != "reply"),
        "bars": total, "unpriced calls": sum(unpriced(r) for r in found),
        **{f"use {u}": v for u, v in by_use.items()},
        # The list of the AIs leaves out those only ever free.
        **{f"ai {m}": by_model[m] - upstream[m] for m in paid},
        **{f"ai {m} upstream": upstream[m] for m in paid},
        **{f"card {c}": v for c, v in by_card.items()},
        **{f"conversation {c}": v for c, v in by_convo.items()},
        **{f"detail of ai {m}": v for m, v in by_model.items()},
        **{f"detail of card {c}": v for c, v in by_card.items()},
        **{f"detail of conversation {c}": v for c, v in by_convo.items()},
        **{f"detail of use {u}": v for u, v in by_use.items()},
        **{f"total of ai {m}": v for m, v in by_model.items()},
        "total of all": total, "export": total,
        "per 100 replies": 100 * sum(spent(r) for r in replies) / len(replies),
    }

    summary = await got(client, "")
    export = list(csv.DictReader(io.StringIO(
        (await client.get("/api/spending/export.csv")).text)))
    given = {
        "total": summary["total"], "reported": summary["sources"]["reported"],
        "computed_read": summary["sources"]["computed_read"],
        "outside replies": summary["outside_replies"]["cost"],
        "bars": sum(p[1] + p[2] for p in summary["series"]["points"]),
        "unpriced calls": summary["unpriced"]["calls"],
        **{f"use {u[0]}": u[1] for u in summary["uses"]},
        **{f"ai {m[0]}": m[3] for m in summary["models"]},
        **{f"ai {m[0]} upstream": m[4] for m in summary["models"]},
        **{f"card {c[0]}": c[3] for c in summary["cards"]},
        **{f"conversation {c[0]}": c[3] for c in summary["conversations"]},
        "total of all": (await got(client, "/total"))["total"],
        # The export's amounts, as a sheet would add them up; a call at home is never money.
        "export": sum(float(r["cost"] or 0) + float(r["cost_upstream"] or 0) for r in export
                      if r["local"] != "1"),
        "per 100 replies": (await model_of(client, ai["id"]))["per100"]["cost"],
    }
    for m in by_model:
        opened = await got(client, "/detail", cut="model", key=m)
        given[f"detail of ai {m}"] = opened["cost"] + opened["cost_upstream"]
        given[f"total of ai {m}"] = (await got(client, "/total", model=m))["total"]
    for c in by_card:
        given[f"detail of card {c}"] = (await got(client, "/detail", cut="card", key=c))["cost"]
    for c in by_convo:
        given[f"detail of conversation {c}"] = (await got(
            client, "/detail", cut="conversation", key=c))["cost"]
    for u in by_use:
        given[f"detail of use {u}"] = (await got(client, "/detail", cut="use", key=u))["cost"]
    if PRINT:
        for name, value in expected.items():
            print(f"{name:40} rows {value:.9f}   api {given.get(name)}")
    assert given == pytest.approx(expected, abs=NEAR)
