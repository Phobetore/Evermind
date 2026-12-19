"""A stop is answered within seconds however long another connection holds the database: the turn
ends its saves on its own once the database frees, and keeps what a stop keeps on a quiet machine."""

import asyncio
import sqlite3

import pytest

from app.db import db_path
from app.models.schemas import ChatRequest
from app.providers.base import ProviderEvent
from app.services import calls, turns
from tests.conftest import messages_of, setup_conversation, within

# What the stop waits at most in these tests, and how long a reply's save may wait for the
# database before the stop must have answered all the same.
STOP_WAITS_S = 2


class Lingering:
    """Four words, then nothing until the turn is stopped."""

    def __init__(self, connection):
        self.connection = connection

    async def stream_chat(self, payload):
        for i in range(4):
            yield ProviderEvent(type="delta", text=f"mot{i} ")
        await asyncio.sleep(60)
        yield ProviderEvent(type="done")


@pytest.fixture()
def lingering(monkeypatch):
    monkeypatch.setattr("app.services.chat_service.get_provider", Lingering)
    monkeypatch.setattr(turns, "STOP_WAITS_S", STOP_WAITS_S, raising=False)
    # The call's end is not what is timed here: kept short, and written again soon.
    monkeypatch.setattr(calls, "END_WAITS_S", 0.3)
    monkeypatch.setattr(calls, "END_AGAIN_AFTER_S", (0.2,))


def hold() -> sqlite3.Connection:
    """Another connection holding the database's write until it is let go."""
    holder = sqlite3.connect(db_path())
    holder.execute("BEGIN IMMEDIATE")
    return holder


def let_go(holder: sqlite3.Connection) -> None:
    holder.rollback()
    holder.close()


async def _four_words(convo_id) -> turns.Turn:
    turn = await turns.start(ChatRequest(conversation_id=convo_id, mode="send", content="Vas-y",
                                         client_id="un-message"))

    async def written():
        while turn.text.count("mot") < 4:
            await asyncio.sleep(0.01)

    await within(10, written())
    return turn


def _story(messages):
    return [(m["role"], m["variants"], m["active_index"], m["meta"]) for m in messages]


async def _stopped_quietly(client, character_id):
    convo = (await client.post("/api/conversations", json={"character_id": character_id})).json()
    turn = await _four_words(convo["id"])
    answer = await within(10, client.delete(f"/api/conversations/{convo['id']}/turn"))
    assert answer.status_code == 204
    assert turn.finished.is_set(), "on a quiet machine a stop answers once what arrived is saved"
    story = _story(await messages_of(client, convo["id"]))
    assert story[-1][:2] == ("assistant", ["mot0 mot1 mot2 mot3"])
    assert story[-1][3].get("interrupted") == [0]
    return turns.outcome_of(convo["id"]), story


@pytest.mark.parametrize("while_a_save_waits", [False, True],
                         ids=["between-two-saves", "while-a-save-waits"])
async def test_a_stop_answers_while_the_database_is_held_and_nothing_is_lost(
        client, lingering, while_a_save_waits):
    convo = await setup_conversation(client)
    quiet = await _stopped_quietly(client, convo["character_id"])

    turn = await _four_words(convo["id"])
    if while_a_save_waits:
        await asyncio.sleep(1.2)  # the reply's first save has landed
    holder = hold()
    try:
        if while_a_save_waits:
            await asyncio.sleep(1.5)  # its next save waits for the database
        answer = await within(STOP_WAITS_S + 5,
                              client.delete(f"/api/conversations/{convo['id']}/turn"))
        assert answer.status_code == 204
        assert not turn.finished.is_set(), "the stop waited for the database after all"
    finally:
        let_go(holder)
    await within(15, turn.finished.wait())

    held = turns.outcome_of(convo["id"]), _story(await messages_of(client, convo["id"]))
    assert held == quiet, "once the database freed, the stopped reply is not what a quiet stop keeps"


async def test_a_stop_a_deletion_waits_for_still_waits_for_every_save(client, lingering):
    """Deleting a message or a conversation stops its turn first, and must find it ended: a save
    landing after the deletion would put back what was deleted."""
    convo = await setup_conversation(client)
    turn = await _four_words(convo["id"])
    holder = hold()
    try:
        stopping = asyncio.create_task(turns.stop(convo["id"]))
        await asyncio.sleep(STOP_WAITS_S + 1)
        assert not stopping.done(), "a deletion's stop answered before the turn's saves"
    finally:
        let_go(holder)
    await within(15, stopping)
    assert turn.finished.is_set()
