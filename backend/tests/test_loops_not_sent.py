"""A loop is never sent back to a model: once a reply that loops is in the story, every reply after
it copies it. What is stored stays as it is; what is sent of it is cut before its repeat, in the
turns a reply reads and in the passages it recalls.

The engine's rule is held by the recorded cases (cases/repeats.json, chat.json, payloads.json);
this holds the server around it."""

import pytest

from app.providers.base import ProviderEvent

from .conftest import FakeProvider, messages_of, send, setup_conversation

LOOP = "She smiles at you. She waits for the coins. She says nothing more. " * 25
HEAD = "*She guards the crypt.* Nobody passes."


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
