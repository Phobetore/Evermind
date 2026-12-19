"""What a server reads again from its cache: the share of it each length of reply showed, learned
from whole replies alone, and said only once a server spoke of it.

The story is fixtures/cached_story.json, ten replies played here one turn at a time; the page's
tests read the same file."""

import json
from pathlib import Path

import pytest

from app.prompting.tokens import cached_of
from app.services import chat_service, learning

from .conftest import send
from .helpers import add_model
from .test_learning import a_story, answer, row_of, set_row
from .test_memory_room import chunk, finish
from .test_my_ais_api import HOSTED, Model, conversation_on, model_of
from .test_ways_api import no_memory_pass

STORY = json.loads((Path(__file__).parent / "fixtures" / "cached_story.json")
                   .read_text(encoding="utf-8"))
# The way that asks each length.
WAYS = {"short": "light", "medium": "balanced", "long": "immersive"}
NOTHING = {"short": None, "medium": None, "long": None}


def usage_of(read: int, cached: int | None, written: int = 100, **said) -> dict:
    """What an OpenAI-compatible server says it counted; nothing of its cache when ``cached`` is
    None."""
    details = {} if cached is None else {"prompt_tokens_details": {"cached_tokens": cached}}
    return {"prompt_tokens": read, "completion_tokens": written, **details, **said}


def replying(monkeypatch, *usages: dict) -> Model:
    return Model(*(answer("*She nods.*", usage=usage) for usage in usages)).serve(monkeypatch)


async def stored(ai_id: str) -> dict:
    return json.loads((await row_of(ai_id))["reply_tokens_avg"] or "{}")


async def cached_by_length(client, ai_id: str) -> dict:
    return (await model_of(client, ai_id))["reply_cached"]


async def test_the_story_teaches_what_its_file_says(client, monkeypatch):
    await no_memory_pass(client)
    ai = await add_model(client, base_url=HOSTED, read={"price": STORY["price"]})
    convo = await conversation_on(client, ai["id"])
    replying(monkeypatch, *(usage_of(c["read"], c["cached"], c["written"], cost=c["cost"])
                            for c in STORY["calls"]))

    async def play(told: list[dict]) -> dict:
        for call in told:
            resp = await client.patch(f"/api/conversations/{convo['id']}",
                                      json={"play_style": WAYS[call["length"]]})
            assert resp.status_code == 200, resp.text
            assert await send(client, convo["id"]) is None
        ai_now = await model_of(client, ai["id"])
        return {"reply_tokens": ai_now["reply_tokens"], "reply_cached": ai_now["reply_cached"],
                "paid": ai_now["price"]["paid"]}

    assert await play(STORY["calls"][:8]) == STORY["after_eight"]
    assert await play(STORY["calls"][8:]) == STORY["after_ten"]
    assert (await model_of(client, ai["id"]))["price"]["read_cache"] == 0.0042


def test_what_came_from_the_cache_is_read_from_either_shape():
    assert cached_of(usage_of(1000, 800)) == 800
    assert cached_of(usage_of(1000, 0)) == 0
    assert cached_of({"input_tokens": 10, "cache_read_input_tokens": 800}) == 800
    # A count that cannot be one leaves the other shape's.
    assert cached_of({**usage_of(1000, -3), "cache_read_input_tokens": 5}) == 5
    for silent in ({}, None, {"prompt_tokens": 900}, usage_of(1000, -3),
                   {"prompt_tokens_details": None}, {"prompt_tokens_details": {}},
                   {"prompt_tokens_details": {"cached_tokens": True}},
                   {"cache_read_input_tokens": "800"}):
        assert cached_of(silent) is None, silent


async def test_the_share_is_of_the_tokens_not_of_the_replies(client, monkeypatch):
    ai, convo = await a_story(client)
    replying(monkeypatch, usage_of(1000, 0), usage_of(3000, 3000))
    for _ in range(2):
        assert await send(client, convo["id"]) is None
    # 3,000 of 4,000 read; the shares of the two replies would make a half.
    assert await cached_by_length(client, ai["id"]) == {**NOTHING, "medium": 0.75}


async def test_the_share_follows_the_last_replies_as_their_length_does(client, monkeypatch):
    ai, convo = await a_story(client)
    long_ago = {"prompt": {"avg": 1000, "n": 20}, "cached": {"avg": 0, "n": 20}}
    await set_row(ai["id"], reply_tokens_avg=json.dumps({"read": {"medium": long_ago}}))
    replying(monkeypatch, usage_of(1000, 1000))
    assert await send(client, convo["id"]) is None
    assert (await cached_by_length(client, ai["id"]))["medium"] == 0.125


async def test_a_server_that_says_nothing_of_its_cache_teaches_no_share(client, monkeypatch):
    ai, convo = await a_story(client)
    replying(monkeypatch, usage_of(1000, None), {**usage_of(1000, None),
                                                 "prompt_tokens_details": None})
    for _ in range(2):
        assert await send(client, convo["id"]) is None
    assert await stored(ai["id"]) == {"medium": {"avg": 100, "n": 2}}
    assert await cached_by_length(client, ai["id"]) == NOTHING


async def test_a_reply_that_says_nothing_of_the_cache_leaves_the_share_as_it_was(
        client, monkeypatch):
    ai, convo = await a_story(client)
    replying(monkeypatch, usage_of(1000, 800), usage_of(1000, None))
    for _ in range(2):
        assert await send(client, convo["id"]) is None
    averages = await stored(ai["id"])
    assert averages["read"] == {"medium": {"prompt": {"avg": 1000, "n": 1},
                                           "cached": {"avg": 800, "n": 1}}}
    assert averages["medium"]["n"] == 2


async def test_a_server_that_counts_only_what_it_read_teaches_its_share(client, monkeypatch):
    ai, convo = await a_story(client)
    usage = usage_of(1000, 600)
    del usage["completion_tokens"]
    replying(monkeypatch, usage)
    assert await send(client, convo["id"]) is None
    assert await cached_by_length(client, ai["id"]) == {**NOTHING, "medium": 0.6}


async def test_no_more_came_from_the_cache_than_was_read(client, monkeypatch):
    ai, convo = await a_story(client)
    replying(monkeypatch, usage_of(1000, 5000), usage_of(1000, 500))
    assert await send(client, convo["id"]) is None
    assert (await cached_by_length(client, ai["id"]))["medium"] == 1
    assert await send(client, convo["id"]) is None
    assert (await cached_by_length(client, ai["id"]))["medium"] == 0.75


async def test_a_reply_cut_at_its_ceiling_or_continued_teaches_no_share(client, monkeypatch):
    ai, convo = await a_story(client)
    cut = [chunk(content="She opens"), finish("length"),
           json.dumps({"choices": [], "usage": usage_of(1000, 900)}), "[DONE]"]
    Model(cut, answer("*She nods.*", usage=usage_of(1000, 200)),
          answer(" And smiles.", usage=usage_of(1000, 900))).serve(monkeypatch)
    # What is stored, too: what has no length of its own is kept under no name at all.
    assert await send(client, convo["id"]) is None
    assert await cached_by_length(client, ai["id"]) == NOTHING
    assert "read" not in await stored(ai["id"])
    assert await send(client, convo["id"]) is None
    assert await send(client, convo["id"], mode="continue") is None
    assert await cached_by_length(client, ai["id"]) == {**NOTHING, "medium": 0.2}
    assert (await stored(ai["id"]))["read"] == {"medium": {"prompt": {"avg": 1000, "n": 1},
                                                           "cached": {"avg": 200, "n": 1}}}


async def test_a_reply_written_again_teaches_its_share(client, monkeypatch):
    ai, convo = await a_story(client)
    replying(monkeypatch, usage_of(1000, 0), usage_of(1000, 900))
    assert await send(client, convo["id"]) is None
    assert await send(client, convo["id"], content=None, mode="regenerate") is None
    assert await cached_by_length(client, ai["id"]) == {**NOTHING, "medium": 0.45}


async def test_once_the_oldest_messages_are_left_out_the_share_is_of_the_card(client, monkeypatch):
    """A story longer than what its way rereads moves at each reply: of what is sent, a cache can
    hold the card, and the share says how much of it did."""
    ai, convo = await a_story(client)
    told, after = [], learning.after_whole_reply

    async def noted(*args, **kwargs):
        told.append(kwargs["still"])
        return await after(*args, **kwargs)

    monkeypatch.setattr(learning, "after_whole_reply", noted)
    replying(monkeypatch, usage_of(1000, 900), usage_of(1000, 100), usage_of(1000, 990))
    # Every message sent: all of it reads the same but its end.
    assert await send(client, convo["id"]) is None
    assert told == [1.0]
    assert await cached_by_length(client, ai["id"]) == {**NOTHING, "medium": 0.9}
    # The last two alone, under replies of another length.
    resp = await client.patch(f"/api/conversations/{convo['id']}",
                              json={"play_overrides": {"history_limit": 2, "reply_length": "long"}})
    assert resp.status_code == 200, resp.text
    assert await send(client, convo["id"]) is None
    still = told[1]
    assert 0.1 < still < 1
    assert (await cached_by_length(client, ai["id"]))["long"] == pytest.approx(0.1 / still, abs=1e-3)
    # More than the card, as its server counted: all of the card, and no more.
    read = (await stored(ai["id"]))["read"]["long"]
    assert read["prompt"]["avg"] == pytest.approx(1000 * still)
    assert await send(client, convo["id"]) is None
    read = (await stored(ai["id"]))["read"]["long"]
    assert read["cached"]["avg"] == pytest.approx((100 + 1000 * told[2]) / 2)


async def test_a_greeting_moved_into_the_card_is_no_message_left_out(client, monkeypatch):
    """A model silent on a story that opens on the greeting is asked again with the greeting in the
    system message: one message less, and all of the story still."""
    ai, convo = await a_story(client)
    model = Model(answer(""), answer("*She nods.*", usage=usage_of(1000, 850))).serve(monkeypatch)
    assert await send(client, convo["id"]) is None
    asked, again = (body["messages"] for body in model.bodies)
    assert [m["role"] for m in asked] == ["system", "assistant", "user"]
    assert [m["role"] for m in again] == ["system", "user"]
    assert await cached_by_length(client, ai["id"]) == {**NOTHING, "medium": 0.85}


def test_what_reads_the_same_from_one_reply_to_the_next():
    stats = {"used_tokens": 8000, "oldest_visible": 3,
             "parts": {"card": 2000, "reminders": 400, "history": 5600}}
    assert chat_service._still(stats, 3) == 1.0
    assert chat_service._still({**stats, "oldest_visible": 4}, 3) == 0.25


async def test_another_model_starts_its_share_from_nothing(client, monkeypatch):
    ai, convo = await a_story(client)
    replying(monkeypatch, usage_of(1000, 800), usage_of(1000, 100))
    assert await send(client, convo["id"]) is None
    assert (await cached_by_length(client, ai["id"]))["medium"] == 0.8
    resp = await client.put(f"/api/models/{ai['id']}", json={"model": "another"})
    assert resp.status_code == 200, resp.text
    assert resp.json()["reply_cached"] == NOTHING
    assert await send(client, convo["id"]) is None
    assert (await cached_by_length(client, ai["id"]))["medium"] == 0.1


@pytest.mark.parametrize("damaged", [
    "not json", "[]", '{"read": 3}', '{"read": {"medium": null}}', '{"read": {"medium": [1]}}',
    '{"read": {"medium": {}}}', '{"read": {"medium": {"prompt": {"avg": 900, "n": 2}}}}',
    '{"read": {"medium": {"prompt": {"avg": "a", "n": 2}, "cached": {"avg": 1, "n": 2}}}}',
    '{"read": {"medium": {"prompt": {"avg": 0, "n": 2}, "cached": {"avg": 0, "n": 2}}}}',
    '{"read": {"medium": {"prompt": {"avg": 900, "n": 0}, "cached": {"avg": 9, "n": 0}}}}',
    '{"read": {"medium": {"prompt": {"avg": 900, "n": 2}, "cached": {"avg": 9e9, "n": 2}}}}',
    '{"read": {"medium": {"prompt": {"avg": 900, "n": 2}, "cached": {"avg": NaN, "n": 2}}}}',
])
async def test_what_is_stored_and_cannot_be_read_says_nothing(client, damaged):
    ai = await add_model(client, base_url=HOSTED)
    await set_row(ai["id"], reply_tokens_avg=damaged)
    assert await cached_by_length(client, ai["id"]) == NOTHING


@pytest.mark.parametrize("read", [{"medium": [1], "long": 4}, 3, [1], "a", None])
async def test_what_could_not_be_read_is_learned_over(client, monkeypatch, read):
    ai, convo = await a_story(client)
    # What the replies before measured stays, whatever became of the rest.
    await set_row(ai["id"], reply_tokens_avg=json.dumps(
        {"long": {"avg": 700, "n": 3}, "read": read}))
    replying(monkeypatch, usage_of(1000, 400))
    assert await send(client, convo["id"]) is None
    ai_now = await model_of(client, ai["id"])
    assert ai_now["reply_tokens"] == {"short": None, "medium": 100, "long": 700}
    assert ai_now["reply_cached"] == {**NOTHING, "medium": 0.4}


async def test_the_cache_s_price_is_said_as_a_cost_counts_it(client):
    async def said(ai_id: str) -> float | None:
        return (await model_of(client, ai_id))["price"]["read_cache"]

    ai = await add_model(client, base_url=HOSTED, read={"price": STORY["price"]})
    assert await said(ai["id"]) == 0.0042
    # A price typed, one half of it alone too, has no price for the cache.
    resp = await client.put(f"/api/models/{ai['id']}", json={"price_own_out": 0.5})
    assert resp.status_code == 200, resp.text
    assert await said(ai["id"]) is None
    resp = await client.put(f"/api/models/{ai['id']}", json={"price_own_out": None})
    assert resp.status_code == 200, resp.text
    assert await said(ai["id"]) == 0.0042

    silent = await add_model(client, base_url=HOSTED, model="silent",
                             read={"price": {"input": 0.14, "output": 0.42}})
    assert await said(silent["id"]) is None
    # A price counts only whole: half of one prices nothing, its cache neither.
    half = await add_model(client, base_url=HOSTED, model="half",
                           read={"price": {"input": 0.14, "cache_read": 0.0042}})
    assert await said(half["id"]) is None
