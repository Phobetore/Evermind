"""A reply cut inside an action, then asked to go on: the action stays in one piece, whether the
model opens it again, closes it where the reply stopped, or never closes it. What a page is shown
while it is written is always the start of what is kept."""

import asyncio

import pytest

from app.prompting.engine import join_reply
from app.prompting.repeats import cut_before_repeat, cut_repeat
from app.repositories import conversations as convo_repo
from app.services import turns

from .conftest import messages_of, send, setup_conversation
from .test_continue_echo import Paced, followed

REPLY = "*She walks to the door and"


@pytest.fixture()
def paced(monkeypatch):
    # Slow enough for the reader, who comes once the turn has begun, to see it grow.
    Paced.script, Paced.linger, Paced.pause, Paced.thoughts = [REPLY], False, 0.05, 0
    monkeypatch.setattr("app.services.chat_service.get_provider", Paced)
    return Paced


async def cut_inside_an_action(client) -> str:
    convo = await setup_conversation(client)
    await send(client, convo["id"])
    assert (await messages_of(client, convo["id"]))[-1]["content"] == REPLY
    return convo["id"]


def pieces(text: str) -> list[str]:
    """A text as a model sends it, a word or a mark at a time."""
    words = text.replace("*", "|*|").replace(" ", "| ").split("|")
    return [word for word in words if word]


async def continued(client, convo_id: str) -> tuple[list[str], str]:
    """What a page was shown of a continue, and what is kept: never one that went back."""
    shown, reading = await followed(convo_id)
    await asyncio.wait_for(reading, 20)
    kept = (await messages_of(client, convo_id))[-1]["content"]
    assert shown[-1] == kept
    assert all(kept.startswith(text) for text in shown), shown
    assert [len(text) for text in shown] == sorted(len(text) for text in shown), shown
    return shown, kept


@pytest.mark.parametrize("said", [
    '*opens it slowly.* "Come in." *She smiles.*',
    '* opens it slowly. "Come in." *She smiles.*',
    'opens it slowly. "Come in." *She smiles.*',
    'opens it slowly.* "Come in." *She smiles.*',
    '"*She walks to the door and*" opens it slowly. "Come in." *She smiles.*',
], ids=["opened again", "closed too early", "never closed", "closed by the model", "said again"])
async def test_an_action_gone_on_with_is_one_action_kept_and_shown(client, paced, said):
    convo_id = await cut_inside_an_action(client)
    paced.script = pieces(said)

    shown, kept = await continued(client, convo_id)

    assert kept == REPLY + ' opens it slowly.* "Come in." *She smiles.*'
    assert len(shown) > 2, shown


@pytest.mark.parametrize("said", [
    '*hesitates... then opens it. She waits.* "Come in."',
    'hesitates... then opens it. "Come in." *She waits.*',
    'hesitates… » then opens it. "Come in." *She waits.*',
    'hesitates... "Come in." *She waits.*',
], ids=["opened again", "never closed", "in a quote", "ended by the ellipsis"])
async def test_an_ellipsis_in_an_action_never_makes_what_is_shown_go_back(client, paced, said):
    convo_id = await cut_inside_an_action(client)
    paced.script = pieces(said)

    _, kept = await continued(client, convo_id)

    whole = said.removeprefix("*")
    closed = whole if whole.count("*") == 1 else whole.replace(' "Come', '* "Come', 1)
    assert kept == f"{REPLY} {closed}"


async def test_an_action_closed_by_the_end_of_the_reply_is_shown_closed(client, paced):
    convo_id = await cut_inside_an_action(client)
    paced.script = pieces("opens it slowly.")

    shown, kept = await continued(client, convo_id)

    assert kept == REPLY + " opens it slowly.*"
    # The mark came once nothing more did: until then, another could have.
    assert shown[-2] == REPLY + " opens it slowly."


async def test_an_action_cut_again_goes_on_as_one_through_another_continue(client, paced):
    convo_id = await cut_inside_an_action(client)
    paced.script, paced.linger = pieces("*opens it slowly, with a loo"), True

    shown, reading = await followed(convo_id)
    await asyncio.sleep(0.8)
    # Held until its sentence ends, as another mark could come first; a stop shows what arrived.
    assert shown == [REPLY]
    await turns.stop(convo_id)
    await asyncio.wait_for(reading, 10)
    reply = (await messages_of(client, convo_id))[-1]
    assert reply["content"] == shown[-1] == REPLY + " opens it slowly, with a loo"
    assert reply["meta"]["interrupted"] == [0]

    # The sentence was not over: the action is still open, for the rest of it.
    paced.script, paced.linger = pieces("*with a look over her shoulder.* Nobody."), False
    _, kept = await continued(client, convo_id)
    assert kept == REPLY + " opens it slowly, with a loo with a look over her shoulder.* Nobody."


async def test_a_stop_while_what_follows_an_action_is_held_keeps_and_shows_it(client, paced):
    convo_id = await cut_inside_an_action(client)
    paced.script, paced.linger = pieces("* opens it slowly. Come in, st"), True

    shown, reading = await followed(convo_id)
    await asyncio.sleep(1)
    assert shown[-1] == REPLY + " opens it slowly."
    await turns.stop(convo_id)
    await asyncio.wait_for(reading, 10)

    reply = (await messages_of(client, convo_id))[-1]
    assert reply["content"] == shown[-1] == REPLY + " opens it slowly.* Come in, st"


async def test_what_is_saved_on_the_way_is_what_a_page_was_shown(client, paced, monkeypatch):
    monkeypatch.setattr("app.services.chat_service._FLUSH_SECONDS", 0.02)
    convo_id = await cut_inside_an_action(client)
    saved: list[str] = []
    update = convo_repo.update_message

    async def update_message(db, message_id, variants=None, *args, **kwargs):
        if variants:
            saved.append(variants[-1])
        return await update(db, message_id, variants, *args, **kwargs)

    monkeypatch.setattr(convo_repo, "update_message", update_message)
    paced.script = pieces("*opens it slowly. She looks up.* Come in.")

    shown, kept = await continued(client, convo_id)

    assert kept == REPLY + " opens it slowly. She looks up.* Come in."
    assert saved[-1] == kept
    # A page that opens the conversation meanwhile reads no mark that would then go.
    assert len(set(saved)) > 2 and set(saved) <= set(shown), (saved, shown)


async def test_an_action_closed_for_a_continuation_that_repeats_itself_stays_closed(client, paced):
    convo_id = await cut_inside_an_action(client)
    said = "* opens it slowly. " + "She called us. She helped us. " * 60
    paced.script, paced.pause = pieces(said), 0

    shown, reading = await followed(convo_id)
    await asyncio.wait_for(reading, 20)

    whole = join_reply(REPLY, said.rstrip())
    reply = (await messages_of(client, convo_id))[-1]
    assert reply["content"] == cut_repeat(whole) == REPLY + " opens it slowly.* She called us. She helped us."
    assert reply["meta"]["repeated"]["0"]["sent"] == cut_before_repeat(whole)
    assert shown[-1] == reply["content"]


async def test_a_model_that_only_closes_the_action_closes_it_against_its_last_word(client, paced):
    convo_id = await cut_inside_an_action(client)
    paced.script = ["*"]

    _, kept = await continued(client, convo_id)

    assert kept == REPLY + "*"
