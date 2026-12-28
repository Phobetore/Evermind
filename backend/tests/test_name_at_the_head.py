"""A model asked to speak for a character often begins its reply with her name and a colon, as the
story it was given does. The end of the reply takes that away: no page is ever shown it before."""

import asyncio

import pytest

from app.models.schemas import ChatRequest
from app.services import turns

from .conftest import messages_of, send, setup_conversation
from .test_continue_echo import Paced


@pytest.fixture()
def paced(monkeypatch):
    # Slow enough for the reader, who comes once the turn has begun, to see it grow.
    Paced.script, Paced.linger, Paced.pause, Paced.thoughts = [], False, 0.1, 0
    monkeypatch.setattr("app.services.chat_service.get_provider", Paced)
    return Paced


async def followed(convo_id: str, **request) -> tuple[list[str], asyncio.Task]:
    """A turn begun, and every text a reader of it is shown as it grows, until its end."""
    turn = await turns.start(ChatRequest(conversation_id=convo_id, **request))
    shown: list[str] = []

    async def read():
        async for event in turns.follow(turn):
            if "text" in event:
                shown.append(event["text"])
            elif "delta" in event:
                shown.append(shown[-1] + event["delta"])

    return shown, asyncio.create_task(read())


async def test_the_name_at_the_head_of_a_reply_is_never_shown(client, paced):
    convo = await setup_conversation(client)
    paced.script = ["Ser", "ana", ":", " *She ", "glances", " up.*"]

    shown, reading = await followed(convo["id"], mode="send", content="Hello")
    await asyncio.wait_for(reading, 10)

    kept = (await messages_of(client, convo["id"]))[-1]["content"]
    assert kept == "*She glances up.*"
    assert shown[-1] == kept
    assert all(kept.startswith(text) for text in shown), shown
    # And it shows as it comes once the name is over.
    assert "*She " in shown, shown


async def test_a_reply_that_begins_like_her_name_or_with_another_is_shown_as_soon_as_it_differs(client, paced):
    convo = await setup_conversation(client)
    for script, seen in ((["Sera", "phine", ": hers.", " No."], "Seraphine"),
                         (["Warden", ": halt.", " Now."], "Warden"),
                         (["Serana ", "smiles.", " Then ", "leaves."], "Serana smiles.")):
        paced.script = script
        shown, reading = await followed(convo["id"], mode="send", content="Hello")
        await asyncio.wait_for(reading, 10)
        assert (await messages_of(client, convo["id"]))[-1]["content"] == "".join(script)
        assert shown[-1] == "".join(script)
        assert seen in shown, shown


async def test_a_reply_that_ends_or_is_stopped_while_its_head_is_held_keeps_it(client, paced):
    convo = await setup_conversation(client)
    paced.script = ["Sera", "na"]
    shown, reading = await followed(convo["id"], mode="send", content="Hello")
    await asyncio.wait_for(reading, 10)
    assert (await messages_of(client, convo["id"]))[-1]["content"] == "Serana"
    assert shown[-1] == "Serana"

    paced.linger = True
    shown, reading = await followed(convo["id"], mode="send", content="Hello")
    # Past the moment a reply in progress is saved: held, it is neither shown nor saved.
    await asyncio.sleep(1.4)
    assert shown == [""]
    assert [m["role"] for m in await messages_of(client, convo["id"])][-1] == "user"
    await turns.stop(convo["id"])
    await asyncio.wait_for(reading, 10)
    reply = (await messages_of(client, convo["id"]))[-1]
    assert (reply["content"], reply["meta"]["interrupted"]) == ("Serana", [0])
    assert shown[-1] == "Serana"


async def test_the_name_after_a_thinking_is_not_shown_and_the_thinking_still_comes(client, paced):
    convo = await setup_conversation(client)
    paced.script = ["<think>She", " waits.</think>", "\nSer", "ana: ", "Yes."]
    shown, reading = await followed(convo["id"], mode="send", content="Hello")
    await asyncio.wait_for(reading, 10)
    assert (await messages_of(client, convo["id"]))[-1]["content"] == "Yes."
    # The page takes the thinking away itself, and says that the model thinks.
    assert "<think>She" in shown and shown[-1].endswith("</think>\nYes."), shown
    assert not any("Ser" in text for text in shown), shown


async def test_the_name_at_the_head_of_more_of_a_reply_is_never_shown(client, paced):
    convo = await setup_conversation(client)
    paced.script = ["She counts her coins, one by one, and says nothing"]
    await send(client, convo["id"])
    paced.script = ["Serana", ": one by one, and ", "says nothing", " more. ", "Then she leaves."]
    shown, reading = await followed(convo["id"], mode="continue")
    await asyncio.wait_for(reading, 10)
    kept = (await messages_of(client, convo["id"]))[-1]["content"]
    assert kept == "She counts her coins, one by one, and says nothing more. Then she leaves."
    assert shown[-1] == kept
    assert all(kept.startswith(text) for text in shown), shown
