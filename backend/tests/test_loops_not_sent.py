"""A loop is never sent back to a model: once a reply that loops is in the story, every reply after
it copies it. What is stored stays as it is; what is sent of it is cut before its repeat, in the
turns a reply reads and in the passages it recalls, and a reply that repeats is not continued.

The engine's rule is held by the recorded cases (cases/repeats.json, chat.json, payloads.json);
this holds the server around it."""

import pytest

from app.db import _connect
from app.providers.base import ProviderEvent
from app.repositories import conversations as convo_repo
from app.services import turns

from .conftest import FakeProvider, messages_of, send, setup_conversation

LOOP = "She smiles at you. She waits for the coins. She says nothing more. " * 25
HEAD = "*She guards the crypt.* Nobody passes."
STOPPED = HEAD + " She smiles at you. She waits for the coins. She says nothing more."


@pytest.fixture()
def provider(monkeypatch):
    FakeProvider.script = [ProviderEvent(type="delta", text="*She shrugs.* Fine."),
                           ProviderEvent(type="done")]
    FakeProvider.captured = {}
    monkeypatch.setattr("app.services.chat_service.get_provider", FakeProvider)
    return FakeProvider


async def test_a_reply_that_loops_is_sent_cut_and_stored_whole(client, provider):
    convo = await setup_conversation(client, greeting=HEAD + " " + LOOP)
    await send(client, convo["id"], content="Hello.")
    assert provider.captured["payload"].messages[0] == {"role": "assistant", "content": HEAD}
    assert (await messages_of(client, convo["id"]))[0]["content"] == HEAD + " " + LOOP


async def test_a_recalled_reply_that_loops_is_sent_cut(client, provider, monkeypatch):
    from app.prompting import embeddings

    async def fake_embed(texts, kind):
        return [[1.0, 0.0] if "crypt" in t.lower() else [0.0, 1.0] for t in texts]

    monkeypatch.setattr(embeddings, "embed", fake_embed)
    await client.put("/api/settings", json={"auto_memory": False})
    await client.put("/api/ways/balanced", json={"history_limit": 6, "passage_cap": 1500})
    convo = await setup_conversation(client, greeting=HEAD + " " + LOOP)
    for _ in range(4):
        await send(client, convo["id"], content="we talk about the weather")
    await send(client, convo["id"], content="Tell me about the crypt again.")
    system = provider.captured["payload"].system
    assert f"(turn 0) Serana: {HEAD}\n" in system
    assert "She smiles at you" not in system


async def mark(message_id: str, meta: dict, variants: list[str] | None = None, active: int | None = None):
    db = await _connect()
    try:
        await convo_repo.update_message(db, message_id, variants=variants, active_index=active, meta=meta)
    finally:
        await db.close()


async def continued(client, convo_id: str):
    return await client.post("/api/chat", json={"conversation_id": convo_id, "mode": "continue"})


async def test_a_reply_that_repeats_itself_is_not_continued(client, provider):
    convo = await setup_conversation(client, greeting=HEAD + " " + LOOP)
    before = await messages_of(client, convo["id"])
    resp = await continued(client, convo["id"])
    assert resp.status_code == 400
    assert resp.json() == {"error": "This reply repeats itself: write it again rather than continue it.",
                           "kind": "reply_repeats"}
    # Refused before anything is stored or asked.
    assert await messages_of(client, convo["id"]) == before
    assert provider.captured == {}


async def test_a_reply_stopped_for_repeating_itself_is_not_continued(client, provider):
    # Its stored text keeps the first time of the repeat, which no longer tells a loop.
    convo = await setup_conversation(client, greeting="Hi.")
    greeting = (await messages_of(client, convo["id"]))[0]
    await mark(greeting["id"], {"repeated": {"1": {"model_id": "m", "sent": HEAD}}},
               variants=["Hi.", STOPPED], active=1)
    before = await messages_of(client, convo["id"])
    resp = await continued(client, convo["id"])
    assert (resp.status_code, resp.json()["kind"]) == (400, "reply_repeats")
    assert await messages_of(client, convo["id"]) == before
    assert provider.captured == {}


async def test_a_version_of_a_reply_that_was_not_stopped_is_continued(client, provider):
    # The mark is the stopped version's: another version of the same reply goes on.
    convo = await setup_conversation(client, greeting="Hi.")
    greeting = (await messages_of(client, convo["id"]))[0]
    await mark(greeting["id"], {"repeated": {"1": {"model_id": "m", "sent": HEAD}}},
               variants=["Hi.", STOPPED], active=0)
    resp = await continued(client, convo["id"])
    assert resp.status_code == 200
    turn = await turns.running_for(convo["id"])
    if turn:
        await turn.finished.wait()
    assert provider.captured["payload"].messages[0] == {"role": "assistant", "content": "Hi."}
