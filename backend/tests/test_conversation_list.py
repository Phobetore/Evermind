"""The list of the conversations: each says the moment it is placed by, and a reply written again
or carried on moves its conversation up as a new one does. The rest of its order is held by the
recorded cases of list_orders.json."""

import sqlite3

from app.config import db_path

from .conftest import send, setup_conversation
from .helpers import add_model
from .test_calls_capture import recorded
from .test_memory_room import writing
from .test_my_ais_api import HOSTED, Model, conversation_on


async def listed(client) -> list[dict]:
    resp = await client.get("/api/conversations")
    assert resp.status_code == 200, resp.text
    return resp.json()


def talked_at(convo: dict, moment: str) -> None:
    """It and its messages written at ``moment``: the list's seconds would otherwise tie."""
    conn = sqlite3.connect(db_path())
    try:
        conn.execute("UPDATE messages SET created_at = ? WHERE conversation_id = ?",
                     (moment, convo["id"]))
        conn.execute("UPDATE conversations SET created_at = ?, updated_at = ? WHERE id = ?",
                     (moment, moment, convo["id"]))
        conn.commit()
    finally:
        conn.close()


async def order(client, *named: tuple[str, dict]) -> list[str]:
    names = {convo["id"]: name for name, convo in named}
    return [names[c["id"]] for c in await listed(client)]


async def test_a_reply_written_again_or_carried_on_moves_its_conversation_up(client, monkeypatch):
    ai = await add_model(client, base_url=HOSTED, model="aurore", name="Aurore")
    first = await conversation_on(client, ai["id"])
    second = await conversation_on(client, ai["id"])
    model = Model(writing("*She nods.*")).serve(monkeypatch)
    await send(client, first["id"])
    await send(client, second["id"])
    talked_at(first, "2026-11-12T10:00:01+00:00")
    talked_at(second, "2026-11-12T10:00:02+00:00")
    assert await order(client, ("first", first), ("second", second)) == ["second", "first"]

    # The pen writes nothing into the story, and a refusal writes no version.
    model.answers = [writing("I take her hand.")]
    assert (await client.post(f"/api/conversations/{first['id']}/impersonate")).status_code == 200
    model.answers = [(500, {"error": {"message": "Down."}})]
    await send(client, first["id"], mode="regenerate")
    assert await order(client, ("first", first), ("second", second)) == ["second", "first"]

    model.answers = [writing("*She smiles.*")]
    await send(client, first["id"], mode="regenerate")
    assert await order(client, ("first", first), ("second", second)) == ["first", "second"]
    [regenerated] = [r for r in await recorded("regenerate") if r["outcome"] == "whole"]
    assert (await listed(client))[0]["active_at"] == regenerated["ended_at"]

    model.answers = [writing("And waits.")]
    await send(client, second["id"], mode="continue")
    assert await order(client, ("first", first), ("second", second)) == ["second", "first"]


async def test_a_reply_written_again_then_deleted_leaves_its_conversation_where_it_moved_it(
        client, monkeypatch):
    ai = await add_model(client, base_url=HOSTED, model="aurore", name="Aurore")
    convo = await conversation_on(client, ai["id"])
    model = Model(writing("*She nods.*")).serve(monkeypatch)
    await send(client, convo["id"])
    talked_at(convo, "2026-11-12T10:00:01+00:00")
    model.answers = [writing("*She smiles.*")]
    await send(client, convo["id"], mode="regenerate")
    [regenerated] = await recorded("regenerate")

    reply = (await client.get(f"/api/conversations/{convo['id']}")).json()["messages"][-1]
    assert (await client.delete(f"/api/messages/{reply['id']}")).status_code == 204
    [left] = await listed(client)
    assert (left["last_message_at"], left["active_at"]) == (
        "2026-11-12T10:00:01+00:00", regenerated["ended_at"])


async def test_each_conversation_says_the_moment_it_is_placed_by(client, monkeypatch):
    ai = await add_model(client, base_url=HOSTED, model="aurore", name="Aurore")
    convo = await conversation_on(client, ai["id"])
    Model(writing("*She nods.*")).serve(monkeypatch)
    await send(client, convo["id"])
    messages = (await client.get(f"/api/conversations/{convo['id']}")).json()["messages"]

    [shown] = await listed(client)
    assert shown["active_at"] == max(m["created_at"] for m in messages)
    by_card = (await client.get("/api/conversations",
                                params={"character_id": convo["character_id"]})).json()
    assert by_card[0]["active_at"] == shown["active_at"]


async def test_each_conversation_counts_its_messages_and_the_facts_its_panel_shows(client):
    """For the window that deletes it, which says what goes: a fact forgotten or found out of date
    is set aside, and not one of them."""
    story = await setup_conversation(client)
    other = (await client.post("/api/conversations",
                               json={"character_id": story["character_id"]})).json()
    url = f"/api/conversations/{story['id']}/memories"
    facts = [(await client.post(url, json={"content": c})).json() for c in ("A.", "B.", "C.", "D.")]
    assert (await client.delete(f"/api/memories/{facts[0]['id']}")).status_code == 204
    conn = sqlite3.connect(db_path())
    try:
        conn.execute("UPDATE memories SET outdated_at = '2026-11-12' WHERE id = ?", (facts[1]["id"],))
        conn.commit()
    finally:
        conn.close()

    counts = {c["id"]: (c["message_count"], c["fact_count"]) for c in await listed(client)}

    assert counts == {story["id"]: (1, 2), other["id"]: (1, 0)}
    by_card = (await client.get("/api/conversations",
                                params={"character_id": story["character_id"]})).json()
    assert {c["id"]: c["fact_count"] for c in by_card} == {story["id"]: 2, other["id"]: 0}
