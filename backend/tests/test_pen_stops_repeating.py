"""The pen has a room of its own, and stops as a reply does: a pen that starts repeating itself is
closed at once, and the box is given what came before the repeat, never the loop.

The detector and its cut are held by the recorded cases (cases/repeats.json) and the turn's stop by
test_reply_stops_repeating; this holds the pen around them."""

import asyncio
import importlib.util
import sys
from pathlib import Path

import httpx
import pytest

from app.db import _connect
from app.prompting.engine import join_continuation
from app.prompting.repeats import cut_repeat
from app.repositories import models as models_repo
from app.services import chat_service, turns
from app.services.ai_call import PEN_ROOM

from .conftest import messages_of, send, setup_conversation, sse
from .helpers import add_model, cap, first_ai
from .test_calls_capture import counted, piece, recorded
from .test_my_ais_api import HOSTED, Model, conversation_on
from .test_reply_stops_repeating import (
    KEPT,
    LOOPING,
    SAID,
    START,
    ClosingSlowly,
    Lines,
    Looping,
    last_reply,
    writes,
)

MOCK = Path(__file__).resolve().parents[2] / "scripts" / "mock_llm.py"


def mock_loop(ceiling: int) -> str:
    """What the fake model writes under MOCK_LOOPS when it is sent this ceiling."""
    saved = sys.argv
    sys.argv = ["mock_llm.py"]  # its port comes from the command line, which is pytest's here
    try:
        spec = importlib.util.spec_from_file_location("mock_llm_for_the_pen", MOCK)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    finally:
        sys.argv = saved
    return module._looping(ceiling)


@pytest.fixture()
def model(monkeypatch):
    Looping.pause, Looping.linger, Looping.payloads = 0.0, False, []
    writes(Looping, LOOPING, "length")
    monkeypatch.setattr("app.services.chat_service.get_provider", Looping)
    return Looping


def pen_url(convo_id: str) -> str:
    return f"/api/conversations/{convo_id}/impersonate"


def whole(text: str, reason: str = "stop") -> list[str]:
    return [piece(content=text), counted({"prompt_tokens": 100, "completion_tokens": 6}, reason),
            "[DONE]"]


async def hosted(client, **fields) -> tuple[dict, dict]:
    ai = await add_model(client, base_url=HOSTED, model="aurore", name="Aurore", **fields)
    return ai, await conversation_on(client, ai["id"])


# The room.


async def test_the_pen_is_sent_a_room_of_its_own_where_a_reply_is_sent_the_ways(client, monkeypatch):
    _, convo = await hosted(client, **cap(1024))
    served = Model(whole("*Elle sourit.*"), whole("*Je souris.*")).serve(monkeypatch)

    await send(client, convo["id"])
    assert (await client.post(pen_url(convo["id"]))).status_code == 200

    reply, pen = served.bodies
    assert reply["max_tokens"] == 1024
    assert pen["max_tokens"] == PEN_ROOM
    # Only the ceiling differs: the pen is built from the story a reply is.
    assert {k: v for k, v in pen.items() if k != "max_tokens"}.keys() == (
        {k: v for k, v in reply.items() if k != "max_tokens"}.keys())


async def test_the_pens_story_is_built_with_the_reply_s_budget_and_only_what_is_sent_differs(
        client, monkeypatch):
    _, convo = await hosted(client, **cap(1024))
    served = Model(whole("*Elle sourit.*"), whole("*Je souris.*")).serve(monkeypatch)
    built: list[dict] = []
    build = chat_service.build_impersonate_payload

    def spy(character, persona, convo_, messages, call, **fields):
        built.append(call)
        return build(character, persona, convo_, messages, call, **fields)

    monkeypatch.setattr(chat_service, "build_impersonate_payload", spy)
    await send(client, convo["id"])

    assert (await client.post(pen_url(convo["id"]))).status_code == 200

    # The room the story keeps is the reply's 1024, whatever the pen is sent; a story longer than
    # the budget would keep fewer messages if it were built with the pen's.
    [call] = built
    assert call["max_tokens"] == 1024 and call["reserve"] == 1024
    assert served.bodies[-1]["max_tokens"] == PEN_ROOM


async def test_a_loop_that_fills_the_pens_room_is_stopped_inside_it(client, model):
    """The room is no use if the stop cannot act within it: what a looping model writes in the
    room it is sent is a loop the stop catches, and the box is not given it."""
    convo = await setup_conversation(client)
    writes(model, "*She nods.* Fine.")
    await send(client, convo["id"])
    loop = mock_loop(PEN_ROOM)
    assert cut_repeat(loop) is not None
    writes(model, loop, "length")

    resp = await client.post(pen_url(convo["id"]))

    assert resp.json() == {"text": cut_repeat(loop)}
    # Its first sentence once, never the second: the loop did not reach the box.
    assert resp.json()["text"].count("Elle nous a appelés.") == 1
    assert "Elle nous a aidés." not in resp.json()["text"]
    assert model.closed and not model.ended


async def test_a_ceiling_set_lower_than_the_pens_room_stays_its_own(client, monkeypatch):
    _, convo = await hosted(client, **cap(200))
    served = Model(whole("*Je souris.*")).serve(monkeypatch)
    await send(client, convo["id"])  # greeting only: the reply is the pen's first story
    served.bodies.clear()
    assert (await client.post(pen_url(convo["id"]))).status_code == 200
    assert served.bodies[-1]["max_tokens"] == 200


async def test_a_pen_sent_no_ceiling_is_still_sent_none(client, monkeypatch):
    _, convo = await hosted(client)  # what a connection made with nothing set sent: none
    served = Model(whole("*Je souris.*")).serve(monkeypatch)
    await send(client, convo["id"])
    assert (await client.post(pen_url(convo["id"]))).status_code == 200
    assert "max_tokens" not in served.bodies[-1]


async def test_a_model_that_reasons_keeps_the_ceiling_it_has_for_the_pen(client, monkeypatch):
    ai, convo = await hosted(client, **cap(1024))
    db = await _connect()
    try:
        await models_repo.learn_reasons(db, ai["id"], ai["model"])
    finally:
        await db.close()
    served = Model(whole("*Je souris.*")).serve(monkeypatch)
    await send(client, convo["id"])
    assert (await client.post(pen_url(convo["id"]))).status_code == 200
    # Its thinking would eat the pen's room: it is sent what it was before, or nothing.
    assert served.bodies[-1].get("max_tokens") != PEN_ROOM


async def test_a_model_not_known_to_reason_that_spends_the_pen_on_thinking_is_learned_to_reason(
        client, monkeypatch):
    ai, convo = await hosted(client, **cap(1024))
    assert ai["reasons"] is None
    thinking = [piece(reasoning_content="Let me think. " * 40),
                counted({"prompt_tokens": 100, "completion_tokens": 300}, "length"), "[DONE]"]
    served = Model(whole("*Elle sourit.*"), thinking).serve(monkeypatch)
    await send(client, convo["id"])

    resp = await client.post(pen_url(convo["id"]))

    # Today's failure, said as it is said: what the pen sent was the pen's room.
    assert (resp.status_code, resp.json()["kind"]) == (502, "model_only_thought")
    assert served.bodies[-1]["max_tokens"] == PEN_ROOM
    assert (await first_ai(client))["reasons"] is True
    # The next pen is no longer sent the pen's room.
    served.answers = [whole("*Je souris.*")]
    assert (await client.post(pen_url(convo["id"]))).status_code == 200
    assert served.bodies[-1].get("max_tokens") != PEN_ROOM


# What a model that reasons without showing it spends before its first word, in tokens: more than
# the pen's room, less than a reply's.
THINKS_UNSEEN = 600


def thinks_unseen(served: Model, text: str):
    """A model that reasons before it writes, and neither shows it nor counts it apart: under a
    ceiling its thinking fills, it ends on the ceiling with nothing written; given more, it writes
    ``text``."""

    def answer() -> httpx.Response:
        sent = served.bodies[-1].get("max_tokens")
        if isinstance(sent, int) and sent <= THINKS_UNSEEN:
            lines = [counted({"prompt_tokens": 100, "completion_tokens": sent}, "length"), "[DONE]"]
        else:
            lines = whole(text)
        return httpx.Response(200, content=sse(lines), headers={"content-type": "text/event-stream"})

    return answer


@pytest.mark.parametrize("ceiling", [cap(1024), {"reply_cap": {"mode": "auto"}}],
                         ids=["fixed", "auto"])
async def test_a_pen_that_thinks_unseen_through_its_room_is_given_the_ais_room_at_the_next_press(
        client, monkeypatch, ceiling):
    """Nothing in its stream says it reasons: that the pen's room ended with nothing written does.
    Sent the pen's room again, it would fail at every press."""
    ai, convo = await hosted(client, **ceiling)
    assert ai["reasons"] is None
    served = Model().serve(monkeypatch)
    served.answers = [thinks_unseen(served, "*Elle sourit.*")]
    await send(client, convo["id"])
    # Its replies are sent a room its thinking leaves enough of.
    assert served.bodies[-1]["max_tokens"] == 1024
    assert (await last_reply(client, convo["id"]))["content"] == "*Elle sourit.*"
    served.answers = [thinks_unseen(served, "*Je souris.*")]

    first = await client.post(pen_url(convo["id"]))

    # Said as a model that only thought is: the person is asked to try again, Evermind now
    # knowing it thinks first.
    assert (first.status_code, first.json()["kind"]) == (502, "model_only_thought")
    assert served.bodies[-1]["max_tokens"] == PEN_ROOM
    assert (await first_ai(client))["reasons"] is True

    second = await client.post(pen_url(convo["id"]))

    assert second.json() == {"text": "*Je souris.*"}
    assert served.bodies[-1].get("max_tokens") != PEN_ROOM


async def test_a_pen_sent_its_ais_own_ceiling_that_ends_on_it_empty_teaches_nothing(
        client, monkeypatch):
    """Under a ceiling set lower than the pen's room, the pen is sent what a reply is: the room
    it ran out of is the AI's, which knowing it reasons would not widen."""
    _, convo = await hosted(client, **cap(200))
    served = Model(whole("*Elle sourit.*")).serve(monkeypatch)
    await send(client, convo["id"])
    served.answers = [thinks_unseen(served, "*Je souris.*")]

    resp = await client.post(pen_url(convo["id"]))

    assert (resp.status_code, resp.json()["kind"]) == (502, "model_only_thought")
    assert served.bodies[-1]["max_tokens"] == 200
    assert (await first_ai(client))["reasons"] is None


@pytest.mark.parametrize(("written", "reason", "answered"), [
    # It wrote, and its room ran out: the box is given what came.
    ("*Je souris et", "length", None),
    # It wrote a loop, seen once the stream ended on its room: too little before it to give.
    (" ".join(["Elle frappe,"] * 150), "length", "model_empty"),
    # It wrote the character's own line up to its room, which the box is never given.
    ("\nSerana: Elle parle encore…", "length", "model_empty"),
    # It wrote nothing but blanks up to its room.
    ("  \n\n  ", "length", "model_empty"),
    # Nothing written, but it ended on its own: no room ran out.
    ("", "stop", "model_empty"),
], ids=["cut", "looped", "their-line", "blanks", "ended"])
async def test_a_pen_that_wrote_or_ended_on_its_own_teaches_nothing_of_thinking(
        client, monkeypatch, written, reason, answered):
    """Whatever the box is then given, a model that wrote did not spend its room thinking, and is
    never said to have."""
    monkeypatch.setattr("app.services.chat_service.REPEAT_CHECK_CHARS", 10**9)  # no look before
    _, convo = await hosted(client, **cap(1024))
    served = Model(whole("*Elle sourit.*")).serve(monkeypatch)
    await send(client, convo["id"])
    served.answers = [[piece(content=written),
                       counted({"prompt_tokens": 100, "completion_tokens": 500}, reason), "[DONE]"]]

    resp = await client.post(pen_url(convo["id"]))

    if answered is None:
        assert resp.status_code == 200, resp.text
    else:
        assert (resp.status_code, resp.json()["kind"]) == (502, answered)
    assert served.bodies[-1]["max_tokens"] == PEN_ROOM
    assert (await first_ai(client))["reasons"] is None


async def test_a_pen_of_blanks_its_server_withheld_still_names_its_word(client, monkeypatch):
    """It wrote, which says only that it did not only think: its server's word stands."""
    _, convo = await hosted(client, **cap(1024))
    served = Model(whole("*Elle sourit.*")).serve(monkeypatch)
    await send(client, convo["id"])
    served.answers = [whole("  \n", "content_filter")]

    resp = await client.post(pen_url(convo["id"]))

    assert (resp.status_code, resp.json()["kind"]) == (502, "model_withheld")


@pytest.mark.parametrize("written", [
    "<think>" + " ".join(f"Étape {n} : je pèse la voix et l'enjeu." for n in range(40)),
    "<think>Je pèse la voix et l'enjeu.</think>\n",
], ids=["open", "closed"])
async def test_a_pen_whose_room_ran_out_on_thinking_it_wrote_learns_it_reasons(
        client, monkeypatch, written):
    """Thinking some models write into the stream, between <think> tags: all it sent before its
    room ran out, and no word of the pen's."""
    _, convo = await hosted(client, **cap(1024))
    served = Model(whole("*Elle sourit.*")).serve(monkeypatch)
    await send(client, convo["id"])
    served.answers = [[piece(content=written),
                       counted({"prompt_tokens": 100, "completion_tokens": 500}, "length"), "[DONE]"]]

    resp = await client.post(pen_url(convo["id"]))

    assert (resp.status_code, resp.json()["kind"]) == (502, "model_only_thought")
    assert served.bodies[-1]["max_tokens"] == PEN_ROOM
    assert (await first_ai(client))["reasons"] is True


# The stop.


async def told(client, model) -> dict:
    """A conversation with a healthy reply, the model then left to write what a test says."""
    convo = await setup_conversation(client)
    writes(model, "*She nods.* Fine.")
    await send(client, convo["id"])
    return convo


async def pen(client, convo_id: str, **body) -> httpx.Response:
    return await client.post(pen_url(convo_id), json=body)


async def test_a_pen_that_starts_repeating_itself_is_closed_and_gives_what_came_before(client, model):
    convo = await told(client, model)
    writes(model, LOOPING, "length")

    resp = await pen(client, convo["id"])

    assert resp.status_code == 200, resp.text
    assert resp.json() == {"text": KEPT}
    # Its stream was closed long before the loop reached its ceiling: the loop is not paid for.
    assert model.closed and not model.ended
    assert model.given < len(LOOPING.split(" ")) - 100


async def test_a_pen_that_loops_only_once_the_stream_ended_is_given_what_came_before_all_the_same(
        client, model, monkeypatch):
    monkeypatch.setattr("app.services.chat_service.REPEAT_CHECK_CHARS", 10**9)  # no look before
    convo = await told(client, model)
    writes(model, LOOPING, "stop")

    resp = await pen(client, convo["id"])

    assert resp.json() == {"text": KEPT}
    # Read to its end: the repeat was seen there, and only there.
    assert model.ended


async def test_a_healthy_pen_is_given_as_it_was_written_whatever_its_length(client, model):
    convo = await told(client, model)
    healthy = " ".join(f"mot{n}" for n in range(300))
    writes(model, healthy, "stop")

    resp = await pen(client, convo["id"])

    assert resp.json() == {"text": healthy}
    assert model.ended


async def test_a_pen_that_loops_after_what_is_typed_is_cut_in_what_it_adds_alone(client, model):
    convo = await told(client, model)
    draft = "*Je ramasse la lettre.* "
    writes(model, LOOPING, "length")

    resp = await pen(client, convo["id"], draft=draft)

    joined = join_continuation(draft, LOOPING)
    assert resp.status_code == 200, resp.text
    # What the page joins to the box, as it joins a continuation: the box then holds what the
    # engine keeps of the whole, and what is typed untouched.
    assert join_continuation(draft, resp.json()["text"]) == cut_repeat(joined)
    assert cut_repeat(joined).startswith(draft)
    assert model.closed and not model.ended


async def test_a_repeat_placed_in_what_is_typed_leaves_the_pen_nothing_to_add(client, model):
    convo = await told(client, model)
    # Too short a refrain to be a repeat alone: what the pen goes on with makes it one.
    said = "Elle nous a appelés. Elle nous a aidés. "
    draft = said * 10
    assert cut_repeat(draft) is None and cut_repeat(join_continuation(draft, said * 40)) is not None
    writes(model, said * 40, "length")

    resp = await pen(client, convo["id"], draft=draft)

    # Nothing it adds is kept: the box stays as it was, as for a pen that only says it again.
    assert (resp.status_code, resp.json()["kind"]) == (502, "model_empty")


async def test_a_pen_whose_repeat_begins_after_two_words_is_an_empty_pen(client, model):
    convo = await told(client, model)
    writes(model, " ".join(["Elle frappe,"] * 150), "length")

    resp = await pen(client, convo["id"])

    assert (resp.status_code, resp.json()["kind"]) == (502, "model_empty")
    assert model.closed and not model.ended


async def test_a_pen_that_repeats_only_says_it_stopped_never_that_it_thought(
        client, model, monkeypatch):
    # Looked at only once the stream ended on its ceiling: that end alone would say it thought.
    monkeypatch.setattr("app.services.chat_service.REPEAT_CHECK_CHARS", 10**9)
    convo = await told(client, model)
    writes(model, " ".join(["Elle frappe,"] * 150), "length")

    resp = await pen(client, convo["id"])

    assert (resp.status_code, resp.json()["kind"]) == (502, "model_empty")
    assert model.ended


async def test_a_pen_is_kept_as_the_box_would_hold_it_without_its_speaker_tag_or_thinking(
        client, model):
    convo = await told(client, model)
    for before in ("Alex: ", "<think>Let me see.</think>"):
        writes(model, before + LOOPING, "length")

        resp = await pen(client, convo["id"])

        assert resp.json() == {"text": KEPT}, before


async def test_a_pen_that_keeps_three_words_before_its_repeat_gives_them(client, model):
    convo = await told(client, model)
    # Kept: the word before the repeat and its first time, three words, the fewest a pen gives.
    writes(model, "Un. " + " ".join(["Elle frappe,"] * 150), "length")

    resp = await pen(client, convo["id"])

    assert resp.status_code == 200, resp.text
    assert resp.json() == {"text": "Un. Elle frappe"}
    assert model.closed and not model.ended


async def test_what_is_added_to_a_start_typed_without_a_trailing_space_is_what_follows_it_joined(
        client, model):
    convo = await told(client, model)
    draft = START
    again = " ".join(SAID.split(" ") * 50)
    writes(model, again, "length")

    resp = await pen(client, convo["id"], draft=draft)

    # The repeat is placed in the text as the page joins it, and what follows the start is kept.
    joined = join_continuation(draft, again)
    assert resp.json()["text"] == cut_repeat(joined)[len(draft):]
    assert join_continuation(draft, resp.json()["text"]) == cut_repeat(joined)


# The call.


async def test_the_call_of_a_pen_stopped_for_repeating_itself_says_cut(client, monkeypatch):
    _, convo = await hosted(client, **cap(1024))
    served = Model(whole("*Elle sourit.*")).serve(monkeypatch)
    await send(client, convo["id"])
    lines = [piece(content=word + " ") for word in LOOPING.split(" ")]
    lines += [counted({"prompt_tokens": 1200, "completion_tokens": 900}, "length"), "[DONE]"]
    stream = Lines(lines)
    served.answers = [lambda: httpx.Response(200, stream=stream,
                                             headers={"content-type": "text/event-stream"})]

    resp = await client.post(pen_url(convo["id"]))

    assert resp.json() == {"text": KEPT}
    assert stream.closed and stream.sent < len(lines) - 100
    [row] = await recorded("pen")
    # Whole, as nothing failed, and cut: it did not end on its own.
    assert (row["outcome"], row["cut"]) == ("whole", 1)
    assert row["tokens_source"] == "estimated"


async def test_the_call_of_a_pen_cancelled_while_its_repeat_closes_still_says_cut(
        client, monkeypatch):
    """The pen's request going away while the stream closes (its page gone, the server stopping)
    leaves it stopped, as nothing reached the box; but the repeat was seen first, and its row says
    the call did not end on its own."""
    _, convo = await hosted(client, **cap(1024))
    served = Model(whole("*Elle sourit.*")).serve(monkeypatch)
    await send(client, convo["id"])
    lines = [piece(content=word + " ") for word in LOOPING.split(" ")]
    lines += [counted({"prompt_tokens": 1200, "completion_tokens": 900}, "length"), "[DONE]"]
    stream = ClosingSlowly(lines, lambda: asyncio.current_task().cancel())
    served.answers = [lambda: httpx.Response(200, stream=stream,
                                             headers={"content-type": "text/event-stream"})]

    async def press() -> dict:
        db = await _connect()
        try:
            return await chat_service.impersonate(db, convo["id"])
        finally:
            await db.close()

    with pytest.raises(asyncio.CancelledError):
        await asyncio.create_task(press())

    # Cancelled while the stream closed, and its close cut short there.
    assert stream.closed and not stream.closed_whole
    [row] = await recorded("pen")
    assert (row["outcome"], row["cut"]) == ("stopped", 1)


async def test_a_pen_that_loops_to_its_ceiling_with_a_stream_that_holds_is_stopped_before_it(
        client, model):
    convo = await told(client, model)
    writes(model, LOOPING, "length")
    model.linger = True

    resp = await pen(client, convo["id"])

    # Held after its last word, it would have waited a minute: closed once the repeat was seen.
    assert resp.json() == {"text": KEPT}
    assert not model.ended


async def test_a_pen_wrote_nothing_to_the_conversation(client, model):
    convo = await told(client, model)
    before = await messages_of(client, convo["id"])

    await pen(client, convo["id"])

    assert await messages_of(client, convo["id"]) == before
    assert await turns.running_for(convo["id"]) is None
    assert "repeated" not in (await last_reply(client, convo["id"]))["meta"]
