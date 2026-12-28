"""A model asked to go on with its reply often first says the reply's end again: what it says again
is left out of the reply as it is kept, and of the reply as it is shown while it is written."""

import asyncio
from typing import ClassVar

import pytest

from app.models.schemas import ChatRequest
from app.prompting.engine import join_continuation
from app.providers.base import ProviderEvent
from app.services import turns

from .conftest import messages_of, send, setup_conversation
from .test_calls_capture import recorded

REPLY = "Il fait tinter les pièces dans sa paume, comme un homme qui compte"


class Paced:
    """The pieces of its script one after another, a moment apart, then holds on until stopped
    when told to linger; otherwise ends."""

    script: ClassVar[list[str]] = []
    linger = False
    pause = 0.02
    thoughts = 0  # characters of reasoning before the first piece, as a model that thinks says

    def __init__(self, connection):
        self.connection = connection

    async def stream_chat(self, payload):
        if Paced.thoughts:
            yield ProviderEvent(type="thought", count=Paced.thoughts)
        for piece in Paced.script:
            yield ProviderEvent(type="delta", text=piece)
            await asyncio.sleep(Paced.pause)
        if Paced.linger:
            await asyncio.sleep(60)
        yield ProviderEvent(type="done")


@pytest.fixture()
def paced(monkeypatch):
    Paced.script, Paced.linger, Paced.pause, Paced.thoughts = [REPLY], False, 0.02, 0
    monkeypatch.setattr("app.services.chat_service.get_provider", Paced)
    return Paced


async def answered(client, paced) -> str:
    convo = await setup_conversation(client)
    await send(client, convo["id"])
    assert (await messages_of(client, convo["id"]))[-1]["content"] == REPLY
    return convo["id"]


async def followed(convo_id: str) -> tuple[list[str], asyncio.Task]:
    """A continue begun, and every text a reader of it is shown as it grows, until its end."""
    turn = await turns.start(ChatRequest(conversation_id=convo_id, mode="continue"))
    shown: list[str] = []

    async def read():
        async for event in turns.follow(turn):
            if "text" in event:
                shown.append(event["text"])
            elif "delta" in event:
                shown.append(shown[-1] + event["delta"])

    return shown, asyncio.create_task(read())


async def test_the_reply_said_again_is_left_out_of_the_reply_kept_and_shown(client, paced):
    convo_id = await answered(client, paced)
    paced.script = ['"comme un ', "homme qui ", "compte ses ", "sous. Puis il ", "les range."]

    shown, reading = await followed(convo_id)
    await asyncio.wait_for(reading, 10)

    kept = (await messages_of(client, convo_id))[-1]["content"]
    assert kept == REPLY + " ses sous. Puis il les range."
    # Every text shown is the start of the one kept: what was said again never showed.
    assert shown[-1] == kept
    assert all(kept.startswith(text) for text in shown), shown


async def test_a_continuation_that_says_nothing_again_shows_as_it_comes(client, paced):
    convo_id = await answered(client, paced)
    # Slow enough for the reader, who comes once the turn has begun, to see it grow.
    paced.script, paced.pause = ["Puis il ", "les range ", "un par un."], 0.3

    shown, reading = await followed(convo_id)
    await asyncio.wait_for(reading, 10)

    kept = (await messages_of(client, convo_id))[-1]["content"]
    assert kept == REPLY + " Puis il les range un par un."
    assert shown[-1] == kept
    # Its first words are shown before its last arrive: nothing is held back that need not be.
    assert any(text.startswith(REPLY + " Puis") and not text.endswith("un.") for text in shown), shown


async def test_a_space_after_the_repeat_is_shown_with_the_words_after_it(client, paced):
    convo_id = await answered(client, paced)
    paced.script, paced.pause = ['"comme un homme qui compte', " ", "ses sous."], 0.3

    shown, reading = await followed(convo_id)
    await asyncio.wait_for(reading, 10)

    kept = (await messages_of(client, convo_id))[-1]["content"]
    assert kept == REPLY + " ses sous."
    assert shown[-1] == kept
    assert all(kept.startswith(text) for text in shown), shown


async def test_the_quote_that_closes_a_repeat_is_never_shown(client, paced):
    convo_id = await answered(client, paced)
    paced.script, paced.pause = ["“comme un homme qui compte ses sous", ".” Puis", " il part."], 0.3

    shown, reading = await followed(convo_id)
    await asyncio.wait_for(reading, 10)

    kept = (await messages_of(client, convo_id))[-1]["content"]
    assert kept == REPLY + " ses sous. Puis il part."
    assert shown[-1] == kept
    assert all(kept.startswith(text) for text in shown), shown


async def test_the_space_before_a_closing_guillemet_is_never_shown(client, paced):
    convo_id = await answered(client, paced)
    paced.script, paced.pause = ["« comme un homme qui compte ses sous. ", "» Puis il part."], 0.3

    shown, reading = await followed(convo_id)
    await asyncio.wait_for(reading, 10)

    kept = (await messages_of(client, convo_id))[-1]["content"]
    assert kept == REPLY + " ses sous. Puis il part."
    assert shown[-1] == kept
    assert all(kept.startswith(text) for text in shown), shown


async def test_a_quote_before_a_hyphen_after_a_repeat_never_makes_what_is_shown_go_back(client, paced):
    convo_id = await answered(client, paced)
    # A later quote on the line tells that the one before the hyphen was a word's.
    paced.script, paced.pause = ['"comme un homme qui compte"', "-t-il ", "le sien ?", ' "Non."'], 0.3

    shown, reading = await followed(convo_id)
    await asyncio.wait_for(reading, 10)

    kept = (await messages_of(client, convo_id))[-1]["content"]
    assert kept == REPLY + '"-t-il le sien ? "Non."'
    assert shown[-1] == kept
    assert all(kept.startswith(text) for text in shown), shown


async def test_a_continuation_that_only_says_the_reply_again_adds_nothing(client, paced):
    convo_id = await answered(client, paced)
    paced.script = ["...comme un homme ", "qui compte"]

    outcome = await send(client, convo_id, content=None, mode="continue")

    assert outcome["kind"] == "nothing_added"
    assert (await messages_of(client, convo_id))[-1]["variants"] == [REPLY]
    # The call wrote words, but none the reply did not have.
    assert [row["outcome"] for row in await recorded("continue")] == ["empty"]


async def test_a_model_that_thought_then_only_said_the_reply_again_had_nothing_to_add(client, paced):
    convo_id = await answered(client, paced)
    paced.thoughts, paced.script = 1200, ["...comme un homme ", "qui compte"]

    outcome = await send(client, convo_id, content=None, mode="continue")

    # It wrote words after thinking: it did not spend its room thinking.
    assert outcome["kind"] == "nothing_added"
    assert (await messages_of(client, convo_id))[-1]["variants"] == [REPLY]

    # One that thought and wrote nothing did.
    paced.script = []
    outcome = await send(client, convo_id, content=None, mode="continue")
    assert outcome["kind"] == "model_only_thought"


async def test_a_continuation_that_ends_while_its_start_is_held_shows_it_joined(client, paced):
    convo_id = await answered(client, paced)
    arrived = '"comme un homme qui'
    paced.script = [arrived]

    shown, reading = await followed(convo_id)
    await asyncio.wait_for(reading, 10)

    kept = (await messages_of(client, convo_id))[-1]["content"]
    assert kept == join_continuation(REPLY, arrived)
    assert shown[-1] == kept


async def test_a_stop_while_the_start_is_held_keeps_what_arrived_joined(client, paced):
    convo_id = await answered(client, paced)
    arrived = '"comme un homme qui'
    paced.script, paced.linger = [arrived], True

    shown, reading = await followed(convo_id)
    # Past the moment a reply in progress is saved: held, it is neither shown nor saved, for it
    # may still be the reply's end said again.
    await asyncio.sleep(1.3)
    assert shown == [REPLY]
    assert (await messages_of(client, convo_id))[-1]["content"] == REPLY
    await turns.stop(convo_id)
    await asyncio.wait_for(reading, 10)

    reply = (await messages_of(client, convo_id))[-1]
    assert reply["content"] == join_continuation(REPLY, arrived)
    assert reply["meta"]["interrupted"] == [0]
    # A page that follows the turn is shown what was kept.
    assert shown[-1] == reply["content"]


async def test_a_continuation_that_thinks_first_never_shows_its_thinking(client, paced):
    convo_id = await answered(client, paced)
    # A model that writes its thinking into the reply, as an ordinary reply may begin.
    paced.script = ["<thi", "nk>Il faut qu'il ", "compte encore.</think>", "Puis il ", "les range."]
    paced.pause = 0.3
    turn = await turns.start(ChatRequest(conversation_id=convo_id, mode="continue"))
    shown: list[str] = []
    thought = False

    async def read():
        nonlocal thought
        async for event in turns.follow(turn):
            if "text" in event:
                shown.append(event["text"])
            elif "delta" in event:
                shown.append(shown[-1] + event["delta"])
            else:
                thought = True

    await asyncio.wait_for(read(), 10)

    kept = (await messages_of(client, convo_id))[-1]["content"]
    assert kept == REPLY + " Puis il les range."
    assert shown[-1] == kept
    assert all(kept.startswith(text) for text in shown), shown
    # Said as an ordinary reply's thinking is: that it thinks, nothing of what.
    assert thought
