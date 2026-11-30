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

import pytest

from app.services import calls

from .conftest import send
from .helpers import add_model
from .test_calls_record import rows as rows_of_calls
from .test_my_ais_api import HOSTED, Model, conversation_on, model_of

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
