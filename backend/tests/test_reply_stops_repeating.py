"""A reply that starts repeating itself is stopped as soon as it is seen to: its call is closed, so
that the loop is not paid for, and what came before the repeat is kept, with its first time. The
version says so (``meta.repeated``), with what a model is sent of it; the page is shown what is
kept, never the loop. Nothing is learned of a reply stopped so.

The detector and its cut are held by the recorded cases (cases/repeats.json); this holds the turn
around them."""

import asyncio
import csv
import importlib.util
import io
import json
import sys
import threading
from contextlib import aclosing
from pathlib import Path
from typing import ClassVar

import httpx
import pytest

from app.db import _connect
from app.models.schemas import ChatRequest
from app.prompting.engine import join_continuation
from app.prompting.repeats import cut_before_repeat, cut_repeat
from app.providers import get_provider
from app.providers.base import CallFigures, ProviderEvent
from app.repositories import conversations as convo_repo
from app.repositories import models as models_repo
from app.services import calls, limits, turns
from app.services.turns import Turn

from .conftest import messages_of, send, setup_conversation, within
from .helpers import first_ai, set_ai
from .test_calls_capture import counted, hosted_story, piece, recorded
from .test_my_ais_api import Model

START = ("*Elle pose la lettre sur la table et regarde un long moment la pluie contre la vitre.* "
         "Vous voulez savoir ce qui s'est passé cette nuit-là ? Je vais vous le dire, mais pas tout, "
         "pas encore. Asseyez-vous d'abord.")
SAID = "Elle nous a appelés. Elle nous a aidés."
# Forty healthy words, then the same two sentences up to a ceiling, as a model that loops writes.
LOOPING = START + " " + " ".join(SAID.split(" ") * 50)
# What the engine keeps of it: the start, and the first time of the repeat as it places it.
KEPT = START + " Elle nous a appelés."
# What a model is then sent of it: the repeat left out whole, back to the sentence before it.
SENT = START
CASES = Path(__file__).resolve().parent / "cases" / "repeats.json"


def test_the_engine_keeps_and_sends_what_these_tests_say():
    assert (cut_repeat(LOOPING), cut_before_repeat(LOOPING)) == (KEPT, SENT)


class Looping:
    """A model that writes ``text`` one word a piece, a moment apart, then ends as ``stop`` says;
    ``linger``: holds on once its words are given, until it is stopped. It keeps how many pieces
    it gave, whether its stream was closed (its ``finally`` passed) and whether it reached its end,
    and every payload it was sent."""

    text: ClassVar[str] = LOOPING
    stop: ClassVar[str | None] = "length"
    pause: ClassVar[float] = 0.0
    linger: ClassVar[bool] = False
    given: ClassVar[int] = 0
    closed: ClassVar[bool] = False
    ended: ClassVar[bool] = False
    payloads: ClassVar[list] = []

    def __init__(self, connection):
        self.connection = connection

    async def stream_chat(self, payload):
        Looping.payloads.append(payload)
        try:
            for word in Looping.text.split(" "):
                Looping.given += 1
                yield ProviderEvent(type="delta", text=word + " ")
                await asyncio.sleep(Looping.pause)
            if Looping.linger:
                await asyncio.sleep(60)
            Looping.ended = True
            yield ProviderEvent(type="done", stop=Looping.stop)
        finally:
            Looping.closed = True


def writes(model, text: str, stop: str | None = "stop") -> None:
    """What the model writes next, from its first piece."""
    model.text, model.stop = text, stop
    model.given, model.closed, model.ended = 0, False, False


@pytest.fixture()
def model(monkeypatch):
    Looping.pause, Looping.linger, Looping.payloads = 0.0, False, []
    writes(Looping, LOOPING, "length")
    monkeypatch.setattr("app.services.chat_service.get_provider", Looping)
    return Looping


async def last_reply(client, convo_id: str) -> dict:
    return (await messages_of(client, convo_id))[-1]


async def test_a_reply_that_starts_repeating_itself_is_stopped_with_what_came_before(client, model):
    convo = await setup_conversation(client)
    ai = await first_ai(client)

    assert await send(client, convo["id"]) is None

    reply = await last_reply(client, convo["id"])
    assert reply["content"] == KEPT
    # Neither cut short by anyone nor cut by its ceiling: stopped for repeating itself, which says
    # the AI that wrote it and what a model is sent of it. It ended as a whole reply ends.
    assert reply["meta"]["repeated"] == {"0": {"model_id": ai["id"], "sent": SENT}}
    assert not {"interrupted", "ceiling", "cut", "usage", "truncated"} & set(reply["meta"])
    assert "perf" in reply["meta"] and "context" in reply["meta"]
    # Its stream was closed long before the loop reached its ceiling: the loop is not paid for.
    assert model.closed and not model.ended
    assert model.given < len(LOOPING.split(" ")) - 100


async def test_a_version_written_again_that_repeats_itself_is_stopped_and_marked_alone(client, model):
    convo = await setup_conversation(client)
    writes(model, "*She nods.* Fine.")
    await send(client, convo["id"])
    writes(model, LOOPING, "length")

    assert await send(client, convo["id"], content=None, mode="regenerate") is None

    reply = await last_reply(client, convo["id"])
    assert reply["variants"] == ["*She nods.* Fine.", KEPT]
    assert set(reply["meta"]["repeated"]) == {"1"}
    assert reply["meta"]["repeated"]["1"]["sent"] == SENT
    assert model.closed and not model.ended


async def test_a_continuation_that_starts_repeating_itself_is_stopped_and_its_reply_marked(client, model):
    convo = await setup_conversation(client)
    writes(model, "She opens the door", "length")
    await send(client, convo["id"])
    assert (await last_reply(client, convo["id"]))["meta"]["ceiling"] == {"0": None}
    writes(model, LOOPING, "length")

    assert await send(client, convo["id"], content=None, mode="continue") is None

    full = join_continuation("She opens the door", LOOPING)
    reply = await last_reply(client, convo["id"])
    assert reply["variants"] == [cut_repeat(full)]
    assert reply["content"].startswith("She opens the door *Elle pose")
    # The ceiling it was cut at is no longer what ended it.
    assert reply["meta"]["repeated"] == {"0": {"model_id": (await first_ai(client))["id"],
                                               "sent": cut_before_repeat(full)}}
    assert not {"interrupted", "ceiling", "cut"} & set(reply["meta"])
    assert model.closed and not model.ended


async def test_what_is_sent_always_opens_what_is_kept(client, model):
    convo = await setup_conversation(client)
    for mode in ("send", "regenerate"):
        await send(client, convo["id"], content="Hello" if mode == "send" else None, mode=mode)
    reply = await last_reply(client, convo["id"])
    for index, mark in reply["meta"]["repeated"].items():
        assert reply["variants"][int(index)].startswith(mark["sent"])


async def test_a_save_that_stored_some_of_the_repeat_is_written_again_without_it(
        client, model, monkeypatch):
    """Saved every second, a reply can be stored with a part of its repeat between two looks."""
    monkeypatch.setattr("app.services.chat_service._FLUSH_SECONDS", 0)
    model.pause = 0.001
    saved: list[str] = []
    add, update = convo_repo.add_message, convo_repo.update_message

    async def add_message(db, convo_id, role, variants, *args, **kwargs):
        if role == "assistant":
            saved.append(variants[-1])
        return await add(db, convo_id, role, variants, *args, **kwargs)

    async def update_message(db, message_id, variants=None, *args, **kwargs):
        if variants:
            saved.append(variants[-1])
        return await update(db, message_id, variants, *args, **kwargs)

    monkeypatch.setattr(convo_repo, "add_message", add_message)
    monkeypatch.setattr(convo_repo, "update_message", update_message)
    convo = await setup_conversation(client)

    await send(client, convo["id"])

    # A save between two looks stored the repeat said again; the last one wrote it again.
    assert any(text.count(SAID) >= 2 for text in saved), saved
    assert saved[-1] == KEPT
    assert (await last_reply(client, convo["id"]))["content"] == KEPT


async def test_a_page_following_the_turn_is_shown_what_is_kept(client, model):
    model.pause = 0.001
    convo = await setup_conversation(client)
    turn = await turns.start(ChatRequest(conversation_id=convo["id"], mode="send", content="Go on",
                                         client_id="followed"))
    shown: list[str] = []
    async for event in turns.follow(turn):
        if "text" in event:
            shown.append(event["text"])
        elif "delta" in event:
            shown.append(shown[-1] + event["delta"])

    assert shown[-1] == KEPT == (await last_reply(client, convo["id"]))["content"]
    # The loop was on screen while it came, and is no longer once it was seen.
    assert any(text.count(SAID) >= 2 for text in shown)


async def test_what_a_turn_shows_is_replaced_for_its_readers_and_whoever_joins():
    turn = Turn("convo", "send", None)
    turn.add("Elle frappe, elle frappe, elle frappe")
    following = turns.follow(turn)
    assert await anext(following) == {"text": "Elle frappe, elle frappe, elle frappe"}

    turn.replace("Elle frappe")

    assert await anext(following) == {"text": "Elle frappe"}
    assert turn.text == "Elle frappe"
    joining = turns.follow(turn)
    assert await anext(joining) == {"text": "Elle frappe"}
    await following.aclose()
    await joining.aclose()


async def test_a_long_healthy_reply_is_never_stopped(client, model):
    cases = json.loads(CASES.read_text(encoding="utf-8"))["cases"]
    healthy = next(c["input"]["text"] for c in cases if c["name"] == "a long healthy reply")
    writes(model, healthy, "stop")
    convo = await setup_conversation(client)

    await send(client, convo["id"])

    reply = await last_reply(client, convo["id"])
    assert reply["content"] == healthy.strip()
    assert "repeated" not in reply["meta"]
    assert model.ended


async def test_a_reply_the_person_stops_while_it_repeats_is_cut_short_by_them(client, model):
    """Stopped before the repeat could be seen: what arrived is the person's to keep or rewrite."""
    writes(model, START + " " + " ".join(SAID.split(" ") * 6), "stop")
    model.linger = True
    convo = await setup_conversation(client)
    turn = await turns.start(ChatRequest(conversation_id=convo["id"], mode="send", content="Go on",
                                         client_id="stopped"))

    async def repeating():
        while turn.text.count(SAID) < 6:
            await asyncio.sleep(0.01)

    await within(10, repeating())
    await turns.stop(convo["id"])

    reply = await last_reply(client, convo["id"])
    assert reply["content"] == START + " " + " ".join(SAID.split(" ") * 6)
    assert reply["meta"]["interrupted"] == [0]
    assert "repeated" not in reply["meta"]


async def test_a_stop_that_lands_once_the_repeat_was_seen_changes_nothing(client, model,
                                                                         monkeypatch):
    """The reply ended where its repeat was seen. Cut short by the person instead, it would lose
    its mark, and be continued from the first time of its repeat."""
    convo = await setup_conversation(client)
    due, closed = limits.due, []

    def stopped_then_due(*args, **kwargs):
        # Read once the stream has closed, before the reply is saved for the last time.
        closed.append(model.closed)
        turns._running[convo["id"]].stop()
        return due(*args, **kwargs)

    monkeypatch.setattr(limits, "due", stopped_then_due)

    assert await send(client, convo["id"]) is None

    assert closed == [True]
    reply = await last_reply(client, convo["id"])
    assert reply["content"] == KEPT
    assert reply["meta"]["repeated"]["0"]["sent"] == SENT
    assert "interrupted" not in reply["meta"]


async def test_a_reply_whose_repeat_begins_after_two_words_keeps_them_and_is_answered(client, model):
    """However little is kept, it is the reply, with its mark: the per-second saves stored the
    repeat already, and a reply with nothing written would not write it again."""
    writes(model, " ".join(["Elle frappe,"] * 150), "length")
    convo = await setup_conversation(client)

    assert await send(client, convo["id"]) is None

    asked, reply = (await messages_of(client, convo["id"]))[-2:]
    assert reply["content"] == "Elle frappe"
    assert reply["meta"]["repeated"]["0"]["sent"] == "Elle frappe"
    assert "unanswered" not in asked["meta"]


@pytest.mark.parametrize("existing", [
    # The repeat begins inside the version, which the continuation only says again.
    "Elle frappe, elle frappe",
    # It begins with the continuation, and nothing of it is kept.
    "*Elle frappe à la porte.*",
])
async def test_a_continuation_that_keeps_nothing_leaves_its_reply_as_it_was(
        client, model, monkeypatch, existing):
    monkeypatch.setattr("app.services.chat_service._FLUSH_SECONDS", 0)
    model.pause = 0.001
    writes(model, existing, "length")
    convo = await setup_conversation(client)
    await send(client, convo["id"])
    before = await last_reply(client, convo["id"])
    writes(model, " ".join(["Elle frappe,"] * 150), "length")

    outcome = await send(client, convo["id"], content=None, mode="continue")

    assert outcome["kind"] == "nothing_added"
    after = await last_reply(client, convo["id"])
    assert (after["variants"], after["meta"]) == (before["variants"], before["meta"])
    assert model.closed and not model.ended


async def test_a_stop_that_lands_once_a_continuation_kept_nothing_still_says_so(
        client, model, monkeypatch):
    """The continuation had ended where its repeat was seen, adding nothing: the person is told
    so, as without the stop."""
    writes(model, "*Elle frappe à la porte.*", "length")
    convo = await setup_conversation(client)
    await send(client, convo["id"])
    before = await last_reply(client, convo["id"])
    writes(model, " ".join(["Elle frappe,"] * 150), "length")
    due, closed = limits.due, []

    def stopped_then_due(*args, **kwargs):
        # Read once the stream has closed, before the turn ends.
        closed.append(model.closed)
        turns._running[convo["id"]].stop()
        return due(*args, **kwargs)

    monkeypatch.setattr(limits, "due", stopped_then_due)

    outcome = await send(client, convo["id"], content=None, mode="continue")

    assert closed == [True]
    assert outcome["kind"] == "nothing_added"
    after = await last_reply(client, convo["id"])
    assert (after["variants"], after["meta"]) == (before["variants"], before["meta"])


# The call.


class Lines(httpx.AsyncByteStream):
    """A server's stream, one line at a time; it keeps whether it was closed, and how far it got."""

    def __init__(self, lines: list[str]):
        self.lines, self.sent, self.closed = lines, 0, False

    async def __aiter__(self):
        for line in self.lines:
            self.sent += 1
            yield f"data: {line}\n\n".encode()
            await asyncio.sleep(0)

    async def aclose(self):
        self.closed = True


async def test_the_call_of_a_reply_stopped_for_repeating_itself_says_cut(client, monkeypatch):
    _, convo = await hosted_story(client)
    lines = [piece(content=word + " ") for word in LOOPING.split(" ")]
    lines += [counted({"prompt_tokens": 1200, "completion_tokens": 900}, "length"), "[DONE]"]
    stream = Lines(lines)
    Model(lambda: httpx.Response(200, stream=stream, headers={"content-type": "text/event-stream"})
          ).serve(monkeypatch)

    assert await send(client, convo["id"]) is None

    # The server's connection was closed before the loop reached its ceiling.
    assert stream.closed and stream.sent < len(lines) - 100
    [row] = await recorded()
    # Whole, as nothing failed and no one stopped it, and cut: it did not end on its own.
    assert (row["purpose"], row["outcome"], row["cut"]) == ("reply", "whole", 1)
    # What came before the close, estimated, as the server never gave its count.
    assert row["tokens_source"] == "estimated"
    assert calls.estimated_out(len(KEPT)) <= row["tokens_out"] < calls.estimated_out(len(LOOPING))
    # The export says it as it says a reply cut at its ceiling.
    [line] = csv.DictReader(io.StringIO((await client.get("/api/spending/export.csv")).text))
    assert line["outcome"] == "cut"


class ClosingSlowly(Lines):
    """A server's stream whose close takes a moment, at the start of which ``on_close`` is said:
    whatever it cancels lands while the stream closes. It keeps whether its close was cut there."""

    def __init__(self, lines: list[str], on_close):
        super().__init__(lines)
        self.on_close, self.closed_whole = on_close, False

    async def aclose(self):
        self.closed = True
        self.on_close()
        await asyncio.sleep(0.05)
        self.closed_whole = True


async def test_a_stop_that_lands_while_the_repeat_closes_its_call_leaves_the_call_cut(
        client, monkeypatch):
    """The reply ended where its repeat was seen, before the stream began to close: its row says
    so, whatever lands while the stream closes."""
    _, convo = await hosted_story(client)
    lines = [piece(content=word + " ") for word in LOOPING.split(" ")]
    lines += [counted({"prompt_tokens": 1200, "completion_tokens": 900}, "length"), "[DONE]"]
    stream = ClosingSlowly(lines, lambda: turns._running[convo["id"]].stop())
    Model(lambda: httpx.Response(200, stream=stream, headers={"content-type": "text/event-stream"})
          ).serve(monkeypatch)

    assert await send(client, convo["id"]) is None

    # The person's stop landed while the stream closed, and cut its close short.
    assert stream.closed and not stream.closed_whole
    reply = await last_reply(client, convo["id"])
    assert reply["content"] == KEPT
    assert reply["meta"]["repeated"]["0"]["sent"] == SENT
    assert "interrupted" not in reply["meta"]
    [row] = await recorded()
    assert (row["purpose"], row["outcome"], row["cut"]) == ("reply", "whole", 1)
    [line] = csv.DictReader(io.StringIO((await client.get("/api/spending/export.csv")).text))
    assert line["outcome"] == "cut"


@pytest.mark.parametrize("stop", ["length", "stop"])
async def test_a_repeat_seen_only_once_the_stream_ended_is_stopped_all_the_same(
        client, monkeypatch, stop):
    """What came since the last look is read once it all came. A server that says the reply ran
    into its ceiling does not make one stopped for repeating itself a reply cut at its ceiling."""
    monkeypatch.setattr("app.services.chat_service.REPEAT_CHECK_CHARS", 10**9)  # no look before
    _, convo = await hosted_story(client)
    lines = [piece(content=word + " ") for word in LOOPING.split(" ")]
    lines += [counted({"prompt_tokens": 1200, "completion_tokens": 900}, stop), "[DONE]"]
    stream = Lines(lines)
    Model(lambda: httpx.Response(200, stream=stream, headers={"content-type": "text/event-stream"})
          ).serve(monkeypatch)

    assert await send(client, convo["id"]) is None

    # The server's stream was read to its end: the repeat was seen there, and only there.
    assert stream.sent == len(lines)
    reply = await last_reply(client, convo["id"])
    assert reply["content"] == KEPT
    assert reply["meta"]["repeated"]["0"]["sent"] == SENT
    assert not {"interrupted", "ceiling", "cut", "usage", "truncated"} & set(reply["meta"])
    [row] = await recorded()
    assert (row["outcome"], row["cut"]) == ("whole", 1)


class Counting(Looping):
    """The same model, whose server gives its count of the prompt as it begins, as Anthropic does."""

    def __init__(self, connection):
        super().__init__(connection)
        self.figures = CallFigures()

    async def stream_chat(self, payload):
        self.figures.take_usage({"input_tokens": 1200, "output_tokens": 1}, final=False)
        async with aclosing(super().stream_chat(payload)) as events:
            async for event in events:
                yield event


async def test_a_reply_stopped_for_repeating_itself_teaches_nothing_of_its_ai(client, model,
                                                                              monkeypatch):
    """Not even with a count of its prompt: the reply has no length of its own, and its server
    never said what it wrote."""
    monkeypatch.setattr("app.services.chat_service.get_provider", Counting)
    convo = await setup_conversation(client)
    ai = await first_ai(client)
    taught = ("usage_seen", "reply_tokens_avg", "token_ratio", "token_ratio_n")

    async def learned() -> tuple:
        db = await _connect()
        try:
            row = await models_repo.get_row(db, ai["id"])
        finally:
            await db.close()
        return tuple(row[key] for key in taught)

    before = await learned()
    await send(client, convo["id"])

    assert "repeated" in (await last_reply(client, convo["id"]))["meta"]
    assert await learned() == before


# Under the fake model the browser suite plays against, then the reply after it.


MOCK = Path(__file__).resolve().parents[2] / "scripts" / "mock_llm.py"


@pytest.fixture()
def fake_model():
    """scripts/mock_llm.py, on a port of its own, answering at once."""
    saved = sys.argv
    sys.argv = ["mock_llm.py"]  # its port comes from the command line, which is pytest's here
    try:
        spec = importlib.util.spec_from_file_location("mock_llm_looping", MOCK)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    finally:
        sys.argv = saved
    module.WORD_DELAY = 0
    server = module.Server(("127.0.0.1", 0), module.Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_address[1]}/v1"
    server.shutdown()
    server.server_close()


async def test_a_reply_stopped_under_mock_loops_is_sent_cut_after_and_never_continued(
        client, fake_model, monkeypatch):
    payloads = []

    def recording(call):
        provider = get_provider(call)
        streaming = provider.stream_chat

        async def stream_chat(payload):
            payloads.append(payload)
            async with aclosing(streaming(payload)) as events:
                async for event in events:
                    yield event

        provider.stream_chat = stream_chat
        return provider

    monkeypatch.setattr("app.services.chat_service.get_provider", recording)
    convo = await setup_conversation(client, greeting="*She waits.*")
    await set_ai(client, base_url=fake_model)
    await client.patch(f"/api/conversations/{convo['id']}", json={"author_note": "MOCK_LOOPS"})

    assert await send(client, convo["id"]) is None
    stopped = await last_reply(client, convo["id"])
    assert stopped["content"] == KEPT
    assert stopped["meta"]["repeated"]["0"]["sent"] == SENT
    assert [(r["outcome"], r["cut"]) for r in await recorded()] == [("whole", 1)]

    # Not continued: what it added would be glued to a reply the model is sent cut.
    resp = await client.post("/api/chat", json={"conversation_id": convo["id"], "mode": "continue"})
    assert (resp.status_code, resp.json()["kind"]) == (400, "reply_repeats")

    # The reply after it is sent what the stop left to send, not what is stored.
    await client.patch(f"/api/conversations/{convo['id']}", json={"author_note": ""})
    assert await send(client, convo["id"], content="And then?") is None
    sent = payloads[-1].messages
    assert {"role": "assistant", "content": SENT} in sent
    assert not any("Elle nous a appelés" in str(m["content"]) for m in sent)
    assert "repeated" not in (await last_reply(client, convo["id"]))["meta"]


# The mark, once the version is rewritten.


async def test_the_mark_stays_with_its_version_and_goes_when_it_is_rewritten_by_hand(client, model):
    convo = await setup_conversation(client)
    await send(client, convo["id"])
    writes(model, "*She nods.* Fine.")
    await send(client, convo["id"], content=None, mode="regenerate")
    reply = await last_reply(client, convo["id"])
    # The version written again has no mark; the one stopped keeps its own.
    assert set(reply["meta"]["repeated"]) == {"0"}

    edited = (await client.patch(f"/api/messages/{reply['id']}",
                                 json={"content": "*She nods.* Fine, then.", "active_index": 1})).json()
    assert set(edited["meta"]["repeated"]) == {"0"}
    # Rewritten by hand, what it says is no longer what its stop left: what is sent would be.
    edited = (await client.patch(f"/api/messages/{reply['id']}",
                                 json={"content": KEPT + " Puis elle se tait.", "active_index": 0})).json()
    assert "repeated" not in edited["meta"]
