"""What a server reads again from its cache: the share of it each length of reply showed, learned
from whole replies alone, and said only once a server spoke of it. A reply whose prompt begins as no
other did says little of those that follow: it counts only until one of them does.

The story is fixtures/cached_story.json, ten replies played here one turn at a time; the page's
tests read the same file."""

import json
from pathlib import Path

import pytest

from app.prompting.tokens import cached_of
from app.services import chat_service, learning

from .conftest import messages_of, send
from .helpers import add_model
from .test_learning import a_story, answer, row_of, set_row
from .test_memory_room import chunk, finish
from .test_my_ais_api import HOSTED, Model, conversation_on, model_of, open_db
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


async def silent_at(client, ai_id: str) -> list[str]:
    """The lengths its server answered at without a word of its cache."""
    said = (await model_of(client, ai_id))["cache_silent"]
    assert list(said) == ["short", "medium", "long"]
    return [length for length, silent in said.items() if silent is not False]


async def change(client, convo: dict, **body) -> None:
    resp = await client.patch(f"/api/conversations/{convo['id']}", json=body)
    assert resp.status_code == 200, resp.text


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
    replying(monkeypatch, usage_of(500, 0), usage_of(1000, 0), usage_of(3000, 3000))
    for _ in range(3):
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
    """That it answered and said nothing is kept: it is not an AI yet to be played at this length."""
    ai, convo = await a_story(client)
    assert await silent_at(client, ai["id"]) == []
    replying(monkeypatch, usage_of(1000, None), {**usage_of(1000, None),
                                                 "prompt_tokens_details": None})
    for _ in range(2):
        assert await send(client, convo["id"]) is None
    assert await stored(ai["id"]) == {"medium": {"avg": 100, "n": 2},
                                      "read": {"medium": {"silent": True}}}
    assert await cached_by_length(client, ai["id"]) == NOTHING
    assert await silent_at(client, ai["id"]) == ["medium"]


async def test_a_server_that_counts_nothing_at_all_is_silent_on_its_cache(client, monkeypatch):
    ai, convo = await a_story(client)
    await set_row(ai["id"], reply_tokens_avg=json.dumps({"long": {"avg": 700, "n": 3}}))
    Model(answer("*She nods.*")).serve(monkeypatch)
    assert await send(client, convo["id"]) is None
    assert await stored(ai["id"]) == {"long": {"avg": 700, "n": 3},
                                      "read": {"medium": {"silent": True}}}
    assert await silent_at(client, ai["id"]) == ["medium"]
    assert (await model_of(client, ai["id"]))["usage_seen"] is False


async def test_a_server_that_speaks_of_its_cache_at_last_is_silent_no_more(client, monkeypatch):
    ai, convo = await a_story(client)
    replying(monkeypatch, usage_of(1000, None), usage_of(1000, 700))
    for _ in range(2):
        assert await send(client, convo["id"]) is None
    assert await silent_at(client, ai["id"]) == []
    assert await cached_by_length(client, ai["id"]) == {**NOTHING, "medium": 0.7}


async def test_a_reply_that_says_nothing_of_the_cache_leaves_the_share_as_it_was(
        client, monkeypatch):
    ai, convo = await a_story(client)
    replying(monkeypatch, usage_of(1000, 800), usage_of(1000, None))
    for _ in range(2):
        assert await send(client, convo["id"]) is None
    assert await cached_by_length(client, ai["id"]) == {**NOTHING, "medium": 0.8}
    assert await silent_at(client, ai["id"]) == []
    assert (await stored(ai["id"]))["medium"]["n"] == 2


async def test_a_server_that_counts_only_what_it_read_teaches_its_share(client, monkeypatch):
    ai, convo = await a_story(client)
    usage = usage_of(1000, 600)
    del usage["completion_tokens"]
    replying(monkeypatch, usage)
    assert await send(client, convo["id"]) is None
    assert await cached_by_length(client, ai["id"]) == {**NOTHING, "medium": 0.6}


async def test_no_more_came_from_the_cache_than_was_read(client, monkeypatch):
    ai, convo = await a_story(client)
    replying(monkeypatch, usage_of(1000, 5000), usage_of(1000, 5000), usage_of(1000, 500))
    for share in (1, 1, 0.75):
        assert await send(client, convo["id"]) is None
        assert (await cached_by_length(client, ai["id"]))["medium"] == share


async def test_a_reply_cut_at_its_ceiling_or_continued_teaches_no_share(client, monkeypatch):
    ai, convo = await a_story(client)
    cut = [chunk(content="She opens"), finish("length"),
           json.dumps({"choices": [], "usage": usage_of(1000, 900)}), "[DONE]"]
    Model(cut, answer("*She nods.*", usage=usage_of(1000, 200)),
          answer(" And smiles.", usage=usage_of(1000, 900))).serve(monkeypatch)
    # What is stored, too: what has no length of its own is kept under no name at all.
    assert await send(client, convo["id"]) is None
    assert await cached_by_length(client, ai["id"]) == NOTHING
    assert await silent_at(client, ai["id"]) == []
    assert "read" not in await stored(ai["id"])
    assert await send(client, convo["id"]) is None
    assert await send(client, convo["id"], mode="continue") is None
    assert await cached_by_length(client, ai["id"]) == {**NOTHING, "medium": 0.2}
    read = (await stored(ai["id"]))["read"]
    assert list(read) == ["medium"]
    assert read["medium"]["prompt"] == {"avg": 1000, "n": 1}


async def test_a_reply_written_again_teaches_its_share(client, monkeypatch):
    ai, convo = await a_story(client)
    replying(monkeypatch, usage_of(1000, 0), usage_of(1000, 900))
    assert await send(client, convo["id"]) is None
    for _ in range(2):
        # Its prompt begins as that of the version it replaces, the first of the story too.
        assert await send(client, convo["id"], content=None, mode="regenerate") is None
        assert await cached_by_length(client, ai["id"]) == {**NOTHING, "medium": 0.9}
    assert (await stored(ai["id"]))["read"]["medium"]["prompt"]["n"] == 2


async def test_the_first_reply_of_a_story_teaches_only_until_the_second(client, monkeypatch):
    """Nothing of it is in a cache yet: said of an AI that showed nothing else, as what it was just
    charged, and out of the average once a reply goes on from another."""
    ai, convo = await a_story(client)
    replying(monkeypatch, usage_of(1000, 0), usage_of(2000, 1800), usage_of(2000, 1600),
             usage_of(1000, 0), usage_of(2000, 1700))
    shares = []
    for story in (convo, convo, convo, *[await conversation_on(client, ai["id"])] * 2):
        assert await send(client, story["id"]) is None
        shares.append((await cached_by_length(client, ai["id"]))["medium"])
    # The second story's first reply moves nothing; its second does.
    assert shares == [0, 0.9, 0.85, 0.85, 0.85]
    assert (await stored(ai["id"]))["read"]["medium"]["prompt"] == {"avg": 2000, "n": 3}


async def a_story_under_way(client, monkeypatch, *then: dict) -> tuple[dict, dict]:
    """A story whose medium replies showed nine tenths of it in the cache, then ``then``."""
    ai, convo = await a_story(client)
    replying(monkeypatch, usage_of(1000, 0), usage_of(1000, 900), *then)
    for _ in range(2):
        assert await send(client, convo["id"]) is None
    assert (await cached_by_length(client, ai["id"]))["medium"] == 0.9
    return ai, convo


@pytest.mark.parametrize("cached, share, n", [
    (1000, 0.95, 2),  # more than the replies before it showed
    (900, 0.9, 2),    # as much
    (899, 0.9, 1),    # less: the cache did not hold this beginning
])
async def test_a_first_reply_teaches_when_its_beginning_was_in_the_cache(
        client, monkeypatch, cached, share, n):
    """A service may keep a beginning from one story to the next: that of a card played lately."""
    ai, _ = await a_story_under_way(client, monkeypatch, usage_of(1000, cached))
    other = await conversation_on(client, ai["id"])
    assert await send(client, other["id"]) is None
    assert (await cached_by_length(client, ai["id"]))["medium"] == share
    assert (await stored(ai["id"]))["read"]["medium"]["prompt"] == {"avg": 1000, "n": n}


async def test_first_replies_alone_stand_one_after_the_other(client, monkeypatch):
    """Until a reply goes on from another, the last of them is what is known: none is averaged."""
    ai, convo = await a_story(client)
    replying(monkeypatch, usage_of(1000, 500), usage_of(1000, 900), usage_of(1000, 100),
             usage_of(1000, 600))
    shares = []
    for story in (convo, *[await conversation_on(client, ai["id"]) for _ in range(2)], convo):
        assert await send(client, story["id"]) is None
        shares.append((await cached_by_length(client, ai["id"]))["medium"])
    assert shares == [0.5, 0.9, 0.1, 0.6]


CALL, WAY = {"model_id": "a", "model": "m"}, {"id": "balanced", "history_limit": 24}
COUNTED = {"role": "assistant", "meta": {
    "usage": {"model_id": "a", "model": "m"}, "context": {"history_limit": 24, "way": "balanced"}}}


@pytest.mark.parametrize("meta", [
    "a text", 3, [1], None, {"usage": "a text", "context": {}}, {"usage": {}, "context": [1]},
    {"usage": None, "context": None}])
def test_a_reply_whose_meta_cannot_be_read_says_nothing_of_how_it_was_sent(meta):
    unread = {"role": "assistant", "meta": meta}
    assert chat_service._goes_on([unread], CALL, WAY) is False
    assert chat_service._goes_on([COUNTED, unread], CALL, WAY) is True


@pytest.mark.parametrize("body", [{"play_overrides": {"history_limit": 40}}, "another way"])
async def test_the_first_reply_under_another_way_teaches_nothing_of_the_next(
        client, monkeypatch, body):
    ai, convo = await a_story_under_way(client, monkeypatch, usage_of(1000, 0), usage_of(1000, 300))
    if body == "another way":
        # One that asks the same length and rereads as much: another way all the same.
        copy = await client.post("/api/ways", json={"from": "balanced", "name": "Mine"})
        assert copy.status_code == 201, copy.text
        body = {"play_style": copy.json()["id"]}
    await change(client, convo, **body)
    assert await send(client, convo["id"]) is None
    assert (await cached_by_length(client, ai["id"]))["medium"] == 0.9
    # A cold reply that follows another under the same way comes back, and is charged: it counts.
    assert await send(client, convo["id"]) is None
    assert (await cached_by_length(client, ai["id"]))["medium"] == 0.6


async def test_the_first_reply_back_from_another_ai_teaches_nothing_of_the_next(
        client, monkeypatch):
    ai, convo = await a_story_under_way(client, monkeypatch, usage_of(1000, 100),
                                        usage_of(1000, 0), usage_of(1000, 300))
    other = await add_model(client, base_url=HOSTED, model="other", name="Other")
    for each in (other, ai):
        await change(client, convo, model_id=each["id"])
        assert await send(client, convo["id"]) is None
    assert await cached_by_length(client, other["id"]) == {**NOTHING, "medium": 0.1}
    assert (await cached_by_length(client, ai["id"]))["medium"] == 0.9
    assert await send(client, convo["id"]) is None
    assert (await cached_by_length(client, ai["id"]))["medium"] == 0.6


@pytest.mark.parametrize("mode", ["send", "regenerate", "continue"])
async def test_every_reply_keeps_the_way_it_was_written_under(client, monkeypatch, mode):
    _, convo = await a_story_under_way(client, monkeypatch, usage_of(1000, 300))
    await change(client, convo, play_style="immersive")
    assert await send(client, convo["id"], mode=mode) is None
    ways = [m["meta"]["context"]["way"] for m in await messages_of(client, convo["id"])
            if "context" in (m["meta"] or {})]
    assert ways == (["balanced", "balanced", "immersive"] if mode == "send"
                    else ["balanced", "immersive"])


@pytest.mark.parametrize("stored_as, anew, share", [
    pytest.param("json_remove(meta, '$.context.way')", [False, False, False], 0.45,
                 id="as 3.13.0 left it, having reread as much"),
    pytest.param("json_set(meta, '$.context.way', NULL)", [False, False, False], 0.45,
                 id="said to be none"),
    pytest.param("json_remove(json_set(meta, '$.context.history_limit', 6), '$.context.way')",
                 [True, False, False], 0.5, id="having reread less"),
    pytest.param("json_remove(json_set(meta, '$.usage.model_id', 'x'), '$.context.way')",
                 [True, False, False], 0.5, id="come from elsewhere, no AI of this server's"),
])
async def test_a_story_whose_ways_are_not_known_is_a_first_at_most_once(
        client, monkeypatch, stored_as, anew, share):
    """What its replies do not say is not taken for another way at every reply: the first written
    here says its own, and the next is judged by that one."""
    ai, convo = await a_story_under_way(client, monkeypatch, *[usage_of(1000, 300)] * 3)
    conn = await open_db()
    try:
        await conn.execute(f"UPDATE messages SET meta = {stored_as} WHERE role = 'assistant'"
                           " AND json_extract(meta, '$.usage.prompt') IS NOT NULL")
        await conn.commit()
    finally:
        await conn.close()
    told, after = [], learning.after_whole_reply

    async def noted(*args, **kwargs):
        told.append(kwargs["anew"])
        return await after(*args, **kwargs)

    monkeypatch.setattr(learning, "after_whole_reply", noted)
    for _ in range(3):
        assert await send(client, convo["id"]) is None
    assert told == anew
    # Nine tenths known of one reply, then each that is no first counts its three tenths.
    assert (await cached_by_length(client, ai["id"]))["medium"] == share


async def test_once_the_oldest_messages_are_left_out_the_share_is_of_the_card(client, monkeypatch):
    """A story longer than what its way rereads moves at each reply: of what is sent, a cache can
    hold the card, and the share says how much of it did."""
    ai, convo = await a_story(client)
    told, after = [], learning.after_whole_reply

    async def noted(*args, **kwargs):
        told.append(kwargs["still"])
        return await after(*args, **kwargs)

    monkeypatch.setattr(learning, "after_whole_reply", noted)
    replying(monkeypatch, usage_of(1000, 900), usage_of(1000, 700), usage_of(1000, 100),
             usage_of(1000, 990))
    # Every message sent: all of it reads the same but its end.
    assert await send(client, convo["id"]) is None
    assert told == [1.0]
    assert await cached_by_length(client, ai["id"]) == {**NOTHING, "medium": 0.9}
    # The last two alone, under replies of another length.
    resp = await client.patch(f"/api/conversations/{convo['id']}",
                              json={"play_overrides": {"history_limit": 2, "reply_length": "long"}})
    assert resp.status_code == 200, resp.text
    assert await send(client, convo["id"]) is None
    assert await send(client, convo["id"]) is None
    still = told[2]
    assert 0.1 < still < 1
    assert (await cached_by_length(client, ai["id"]))["long"] == pytest.approx(0.1 / still, abs=1e-3)
    # More than the card, as its server counted: all of the card, and no more.
    read = (await stored(ai["id"]))["read"]["long"]
    assert read["prompt"]["avg"] == pytest.approx(1000 * still)
    assert await send(client, convo["id"]) is None
    read = (await stored(ai["id"]))["read"]["long"]
    assert read["cached"]["avg"] == pytest.approx((100 + 1000 * told[3]) / 2)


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


@pytest.mark.parametrize("number", ["NaN", "Infinity", "-Infinity"])
async def test_an_average_that_is_no_number_is_none_and_heals(client, monkeypatch, number):
    """JSON reads them back as written, and no reply averaged with one would move it again."""
    ai, convo = await a_story(client)
    bad = f'{{"avg": {number}, "n": 3}}'
    await set_row(ai["id"], reasons=1, reply_tokens_avg=(
        f'{{"medium": {bad}, "long": {bad}, "thinking": {bad},'
        f' "read": {{"medium": {{"prompt": {bad}, "cached": {bad}}}}}}}'))
    ai_now = await model_of(client, ai["id"])
    assert ai_now["reply_tokens"] == NOTHING and ai_now["reply_cached"] == NOTHING
    assert ai_now["thinking_tokens"] is None and ai_now["thinking_measured"] is False
    replying(monkeypatch, usage_of(1000, 100), usage_of(1000, 400))
    for _ in range(2):
        assert await send(client, convo["id"]) is None
    ai_now = await model_of(client, ai["id"])
    assert ai_now["reply_tokens"] == {**NOTHING, "medium": 100}
    assert ai_now["reply_cached"] == {**NOTHING, "medium": 0.4}
    assert ai_now["thinking_measured"] is True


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
