"""A message whose stored data is damaged (edited by hand, restored from another tool) reads as
something the server could have written, so its conversation still opens, goes on and branches.
The server itself only ever writes an object as a message's meta and a list of texts as its
versions; nothing is written back on a read."""

import json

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


class RemembersNothing(FakeProvider):
    """A model whose passes of the memory find nothing to keep."""

    async def stream_chat(self, payload):
        yield ProviderEvent(type="delta", text="{}")
        yield ProviderEvent(type="done")


@pytest.fixture()
def no_memory(monkeypatch):
    monkeypatch.setattr("app.services.memory_service.get_provider", RemembersNothing)


async def a_story_whose_second_message_holds(client, column: str, raw: str) -> tuple[str, str]:
    """A conversation of a greeting, a message and its reply, the message's ``column`` then set
    in the database to ``raw``: the conversation's id and the message's."""
    convo = await setup_conversation(client)
    assert await send(client, convo["id"]) is None
    second = (await messages_of(client, convo["id"]))[1]
    await put(second["id"], column, raw)
    return convo["id"], second["id"]


async def put(message_id: str, column: str, raw: str) -> None:
    db = await _connect()
    try:
        await db.execute(f"UPDATE messages SET {column} = ? WHERE id = ?", (raw, message_id))
        await db.commit()
    finally:
        await db.close()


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


# What a file imported, or a row written by hand, may hold in place of a mark, or of a field of one.
NOT_AS_WRITTEN = (True, -1, "x", [], [None], {}, None)
MARKS = ("greeting", "mode", "unanswered", "client_id", "perf", "context", "usage", "truncated", "interrupted",
         "ceiling", "cut", "repeated")
FIELDS = {"context": ("fact_ids", "used_tokens", "history_limit"), "usage": ("prompt",), "truncated": ("version",),
          "unanswered": ("kind",), "ceiling": ("0", "1"), "cut": ("0", "1"), "repeated": ("0", "1")}


@pytest.mark.parametrize("where", ["a mark", "a field of one"])
@pytest.mark.parametrize("value", NOT_AS_WRITTEN, ids=map(json.dumps, NOT_AS_WRITTEN))
async def test_marks_that_are_not_as_written_are_read_over(client, fake_provider, no_memory, value, where):
    """Whatever reads them, the story opens, is listed, is changed and goes on."""
    convo = await setup_conversation(client)
    story = f"/api/conversations/{convo['id']}"
    assert await send(client, convo["id"]) is None
    _, theirs, reply = await messages_of(client, convo["id"])
    if where == "a mark":
        spoilt = dict.fromkeys(MARKS, value)
    else:
        spoilt = {mark: {**reply["meta"].get(mark, {}), **dict.fromkeys(fields, value)} for mark, fields in FIELDS.items()}
        if value == {}:
            del spoilt["repeated"]  # an object is a mark: the version it names is not to be continued

    async def spoil() -> None:
        for message in await messages_of(client, convo["id"]):
            await put(message["id"], "meta", json.dumps(spoilt))

    for method, address, body in (
            ("GET", story, None), ("GET", "/api/conversations", None), ("GET", f"{story}/outlook", None),
            ("PATCH", f"/api/messages/{reply['id']}", {"content": "*She waits.*"}),
            ("PATCH", f"/api/messages/{reply['id']}", {"active_index": 0}),
            ("POST", f"/api/messages/{theirs['id']}/branch", None),
            ("POST", f"/api/messages/{reply['id']}/branch", None),
            ("POST", f"{story}/memories/extract", None)):
        await spoil()
        resp = await client.request(method, address, json=body)
        assert resp.status_code in (200, 201), (method, address, resp.text)
    for mode in ("regenerate", "send", "continue"):
        await spoil()
        fake_provider.script = [ProviderEvent(type="delta", text=f" The {mode}."), ProviderEvent(type="done")]
        assert await send(client, convo["id"], mode=mode) is None, mode
        *_, last = await messages_of(client, convo["id"])
        assert last["content"].endswith(f"The {mode}."), (mode, last)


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
