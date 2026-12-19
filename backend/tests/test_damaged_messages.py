"""A message whose stored data is damaged (edited by hand, restored from another tool) reads as
something the server could have written, so its conversation still opens, goes on and branches.
The server itself only ever writes an object as a message's meta and a list of texts as its
versions; nothing is written back on a read."""

import pytest

from app.db import _connect
from app.providers.base import ProviderEvent

from .conftest import FakeProvider, messages_of, send, setup_conversation


@pytest.fixture()
def fake_provider(monkeypatch):
    FakeProvider.script = [
        ProviderEvent(type="delta", text="*She smiles.* Hello."),
        ProviderEvent(type="done", usage={"total_tokens": 10}),
    ]
    FakeProvider.captured = {}
    monkeypatch.setattr("app.services.chat_service.get_provider", FakeProvider)
    return FakeProvider


async def a_story_whose_second_message_holds(client, column: str, raw: str) -> tuple[str, str]:
    """A conversation of a greeting, a message and its reply, the message's ``column`` then set
    in the database to ``raw``: the conversation's id and the message's."""
    convo = await setup_conversation(client)
    assert await send(client, convo["id"]) is None
    second = (await messages_of(client, convo["id"]))[1]
    db = await _connect()
    try:
        await db.execute(f"UPDATE messages SET {column} = ? WHERE id = ?", (raw, second["id"]))
        await db.commit()
    finally:
        await db.close()
    return convo["id"], second["id"]


async def stored(message_id: str, column: str) -> str:
    db = await _connect()
    try:
        row = await (await db.execute(
            f"SELECT {column} FROM messages WHERE id = ?", (message_id,))).fetchone()
        return row[column]
    finally:
        await db.close()


@pytest.mark.parametrize("raw", ['"x"', "[1]", "5", "true", "null", "[]"])
async def test_a_meta_that_is_not_an_object_reads_as_an_empty_one(client, fake_provider, raw):
    convo_id, message_id = await a_story_whose_second_message_holds(client, "meta", raw)

    response = await client.get(f"/api/conversations/{convo_id}")

    assert response.status_code == 200, response.text
    assert response.json()["messages"][1]["meta"] == {}
    # A read never repairs the row.
    assert await stored(message_id, "meta") == raw

    branch = await client.post(f"/api/messages/{message_id}/branch")
    assert branch.status_code == 201, branch.text
    assert (await client.get(f"/api/conversations/{branch.json()['id']}")).status_code == 200

    assert await send(client, convo_id, content="Again") is None
    assert (await messages_of(client, convo_id))[-1]["content"] == "*She smiles.* Hello."


# A list keeps only its texts, a text alone is the one version, and what holds no text at all
# reads as one empty version.
@pytest.mark.parametrize(("raw", "versions"), [
    ('"abc"', ["abc"]),
    ("[1]", [""]),
    ("{}", [""]),
    ("[]", [""]),
    ("5", [""]),
    ('[1, "b"]', ["b"]),
])
async def test_versions_that_are_not_a_list_of_texts_read_as_texts(
        client, fake_provider, raw, versions):
    convo_id, message_id = await a_story_whose_second_message_holds(client, "variants", raw)

    response = await client.get(f"/api/conversations/{convo_id}")

    assert response.status_code == 200, response.text
    message = response.json()["messages"][1]
    assert message["variants"] == versions
    assert message["content"] == versions[message["active_index"]]
    assert await stored(message_id, "variants") == raw

    branch = await client.post(f"/api/messages/{message_id}/branch")
    assert branch.status_code == 201, branch.text
    assert (await client.get(f"/api/conversations/{branch.json()['id']}")).status_code == 200

    assert await send(client, convo_id, content="Again") is None
    assert (await messages_of(client, convo_id))[-1]["content"] == "*She smiles.* Hello."
