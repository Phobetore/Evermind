"""The list of the conversations: each says the moment it is placed by, and a reply written again
or carried on moves its conversation up as a new one does. The rest of its order is held by the
recorded cases of list_orders.json."""

from .conftest import send
from .helpers import add_model
from .test_calls_capture import recorded
from .test_memory_room import writing
from .test_my_ais_api import HOSTED, Model, conversation_on


async def listed(client) -> list[dict]:
    resp = await client.get("/api/conversations")
    assert resp.status_code == 200, resp.text
    return resp.json()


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
