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
def unhurried_ends(monkeypatch):
    monkeypatch.setattr("app.services.chat_service.get_provider", Lingering)
    # The call's end is not what is timed here: kept short, and written again soon.
    monkeypatch.setattr(calls, "END_WAITS_S", 0.3)
    monkeypatch.setattr(calls, "END_AGAIN_AFTER_S", (0.2,))


@pytest.fixture()
def lingering(unhurried_ends, monkeypatch):
    monkeypatch.setattr(turns, "STOP_WAITS_S", STOP_WAITS_S, raising=False)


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


def _rows(sql: str, *params) -> list:
    conn = sqlite3.connect(db_path())
    try:
        return conn.execute(sql, params).fetchall()
    finally:
        conn.close()


async def test_a_deletion_waits_for_every_save_of_its_turn_however_long(
        client, unhurried_ends, monkeypatch):
    """Deleting a message, a conversation or a character stops its turn first, and deletes only
    once the turn has ended, however long the database is held: a save landing after the deletion
    would put back what was deleted. The stop's bound, as it is, has passed meanwhile."""
    first = await setup_conversation(client)
    cut = (await client.post("/api/conversations",
                             json={"character_id": first["character_id"]})).json()
    other = (await client.post("/api/characters", json={"name": "Lydia"})).json()
    gone = (await client.post("/api/conversations", json={"character_id": other["id"]})).json()
    turn_of = {c["id"]: await _four_words(c["id"]) for c in (first, cut, gone)}
    asked = [m for m in await messages_of(client, cut["id"]) if m["role"] == "user"][-1]

    # Whether the turn of what each deletion removes had ended when it was removed.
    ended_first: dict[str, bool] = {}

    def watched(module, name, label, turn_for):
        real = getattr(module, name)

        async def deleting(db, target):
            ended_first[label] = turn_for(target).finished.is_set()
            return await real(db, target)

        monkeypatch.setattr(module, name, deleting)

    from app.repositories import characters as characters_repo
    from app.repositories import conversations as convo_repo
    watched(convo_repo, "delete_message", "message", lambda _: turn_of[cut["id"]])
    watched(convo_repo, "delete", "conversation", lambda convo_id: turn_of[convo_id])
    watched(characters_repo, "delete", "character", lambda _: turn_of[gone["id"]])

    holder = hold()
    try:
        deletions = [asyncio.create_task(client.delete(url)) for url in (
            f"/api/messages/{asked['id']}", f"/api/conversations/{first['id']}",
            f"/api/characters/{other['id']}")]
        await asyncio.sleep(turns.STOP_WAITS_S + 1)
        assert not any(d.done() for d in deletions), "a deletion answered while its turn saved"
    finally:
        let_go(holder)
    answers = await within(15, asyncio.gather(*deletions))
    assert [a.status_code for a in answers] == [204, 204, 204], [a.text for a in answers]
    assert ended_first == {"message": True, "conversation": True, "character": True}, \
        "a deletion removed what its turn had still to save"

    await asyncio.sleep(0.5)  # a save that would land after a deletion has had its chance
    assert [role for role, in _rows("SELECT role FROM messages WHERE conversation_id = ?"
                                    " ORDER BY position", cut["id"])] == ["assistant"], \
        "a reply came back after the message it answered was deleted"
    for convo_id in (first["id"], gone["id"]):
        assert _rows("SELECT id FROM messages WHERE conversation_id = ?", convo_id) == []
        assert _rows("SELECT id FROM conversations WHERE id = ?", convo_id) == []
