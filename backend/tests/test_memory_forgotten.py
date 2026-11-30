"""A fact a person forgets is set aside, not erased: out of what a turn and a pass are given, kept
in a list of the forgotten, the newest first, until they give it back."""

import pytest

from app.db import _connect
from app.repositories import memories as repo

from .conftest import setup_conversation, stored_facts


async def add(client, convo_id, content, **fields):
    resp = await client.post(f"/api/conversations/{convo_id}/memories",
                             json={"content": content, **fields})
    assert resp.status_code == 201, resp.text
    return resp.json()


async def forgotten_of(client, convo_id):
    resp = await client.get(f"/api/conversations/{convo_id}/memories?forgotten=1")
    assert resp.status_code == 200, resp.text
    return resp.json()


async def set_aside(fact_id, column, value):
    db = await _connect()
    try:
        await db.execute(f"UPDATE memories SET {column} = ? WHERE id = ?", (value, fact_id))
        await db.commit()
    finally:
        await db.close()


async def test_a_fact_forgotten_is_kept_aside_and_given_back(client):
    convo = await setup_conversation(client)
    fact = await add(client, convo["id"], "Serana hates garlic.", is_pinned=True)

    assert (await client.delete(f"/api/memories/{fact['id']}")).status_code == 204

    assert await stored_facts(client, convo["id"]) == []
    [kept] = await forgotten_of(client, convo["id"])
    assert (kept["id"], kept["content"], kept["is_pinned"]) == (fact["id"], fact["content"], True)
    assert kept["forgotten_at"]
    assert "embedding" not in kept

    restored = await client.post(f"/api/memories/{fact['id']}/restore")

    assert restored.status_code == 200, restored.text
    assert (restored.json()["id"], restored.json()["forgotten_at"]) == (fact["id"], None)
    assert await stored_facts(client, convo["id"]) == [("Serana hates garlic.", 0, True, "user")]
    assert await forgotten_of(client, convo["id"]) == []


async def test_the_forgotten_come_newest_first(client):
    convo = await setup_conversation(client)
    facts = [await add(client, convo["id"], text) for text in ("First.", "Second.", "Third.")]
    for fact, moment in zip(facts, ("2026-11-30T10:00:02", "2026-11-30T10:00:01",
                                    "2026-11-30T10:00:03"), strict=True):
        await set_aside(fact["id"], "forgotten_at", moment)

    assert [f["content"] for f in await forgotten_of(client, convo["id"])] == [
        "Third.", "First.", "Second."]


async def test_what_is_not_there_is_not_found(client):
    await setup_conversation(client)

    assert (await client.delete("/api/memories/nope")).status_code == 404
    assert (await client.post("/api/memories/nope/restore")).status_code == 404
    assert (await client.get("/api/conversations/nope/memories?forgotten=1")).status_code == 404


async def test_writing_again_what_was_forgotten_gives_it_back_as_theirs(client):
    convo = await setup_conversation(client)
    fact = await add(client, convo["id"], "The ring is cursed.")
    await set_aside(fact["id"], "source", "auto")
    await client.delete(f"/api/memories/{fact['id']}")

    again = await add(client, convo["id"], "The ring is cursed.", is_pinned=True)

    assert (again["id"], again["source"], again["is_pinned"], again["forgotten_at"]) == (
        fact["id"], "user", True, None)
    assert await forgotten_of(client, convo["id"]) == []
    assert await stored_facts(client, convo["id"]) == [("The ring is cursed.", 0, True, "user")]


async def test_giving_back_what_was_said_again_meanwhile_makes_no_double(client):
    """A pass, or the person, wrote its text again while it was forgotten: the one in force stays,
    theirs if either was."""
    convo = await setup_conversation(client)
    fact = await add(client, convo["id"], "The ring is cursed.", is_pinned=True)
    await client.delete(f"/api/memories/{fact['id']}")
    db = await _connect()
    try:
        said = await repo.add(db, convo["id"], "The ring is cursed.", source_position=4)
    finally:
        await db.close()
    assert said and said["id"] != fact["id"]

    restored = await client.post(f"/api/memories/{fact['id']}/restore")

    assert restored.status_code == 200, restored.text
    assert restored.json()["id"] == said["id"]
    assert await stored_facts(client, convo["id"]) == [("The ring is cursed.", 4, True, "user")]
    assert await forgotten_of(client, convo["id"]) == []


@pytest.mark.parametrize(("column", "value"), [("forgotten_at", "2026-11-30T10:00:00"),
                                               ("outdated_at", 8)])
async def test_a_fact_set_aside_is_in_no_list_a_turn_or_a_pass_reads(client, column, value):
    convo = await setup_conversation(client)
    kept = await add(client, convo["id"], "Kept.")
    aside = await add(client, convo["id"], "Set aside.")
    db = await _connect()
    try:
        await db.execute("UPDATE memories SET embedding = NULL")
        await db.commit()
        await set_aside(aside["id"], column, value)

        assert [m["id"] for m in await repo.list_for_conversation(db, convo["id"])] == [kept["id"]]
        assert [m["id"] for m in await repo.list_missing_embeddings(db)] == [kept["id"]]
        await db.execute("UPDATE memories SET embedding = x'00'")
        await db.commit()
        assert list(await repo.list_embeddings(db, convo["id"])) == [kept["id"]]
        # What is set aside is no double: the same text from a pass is a fact in force.
        again = await repo.add_with_vector(db, convo["id"], "Set aside.", 9, None)
        await db.commit()
        assert again and again["id"] != aside["id"]
    finally:
        await db.close()


async def row_of(fact_id):
    db = await _connect()
    try:
        return dict(await (await db.execute(
            "SELECT * FROM memories WHERE id = ?", (fact_id,))).fetchone())
    finally:
        await db.close()


@pytest.mark.parametrize(("column", "value"), [("forgotten_at", "2026-11-30T10:00:00"),
                                               ("outdated_at", 8)])
@pytest.mark.parametrize("change", [{"is_pinned": True}, {"content": "Changed."}])
async def test_a_fact_set_aside_is_gone_for_a_change(client, column, value, change):
    """Set aside from another device, or by a pass, while the panel still shows it: a change
    would hold a fact no turn is given."""
    convo = await setup_conversation(client)
    fact = await add(client, convo["id"], "She keeps the key.")
    await set_aside(fact["id"], column, value)
    before = await row_of(fact["id"])

    resp = await client.patch(f"/api/memories/{fact['id']}", json=change)

    assert resp.status_code == 404, resp.text
    assert resp.json() == {"error": "Fact not found.", "kind": "not_found", "resource": "fact"}
    assert await row_of(fact["id"]) == before


@pytest.mark.parametrize("change", [{"content": "She lost the key."},
                                    {"content": "She lost the key.", "is_pinned": True}])
async def test_a_fact_set_aside_while_its_new_text_is_read_is_gone_for_the_change(
        client, monkeypatch, change):
    """A pass finds it out of date while the vector of the new text is worked out: the change
    would hold a fact no turn is given."""
    convo = await setup_conversation(client)
    fact = await add(client, convo["id"], "She keeps the key.")
    embed = repo.embeddings.embed
    before = {}

    async def outdated_meanwhile(texts, **kwargs):
        await outdate(fact["id"], 8)
        before.update(await row_of(fact["id"]))
        return await embed(texts, **kwargs)

    monkeypatch.setattr(repo.embeddings, "embed", outdated_meanwhile)

    resp = await client.patch(f"/api/memories/{fact['id']}", json=change)

    assert resp.status_code == 404, resp.text
    assert resp.json() == {"error": "Fact not found.", "kind": "not_found", "resource": "fact"}
    assert before["outdated_at"] == 8
    assert await row_of(fact["id"]) == before


async def test_a_fact_forgotten_again_keeps_the_moment_it_was_first(client):
    convo = await setup_conversation(client)
    fact = await add(client, convo["id"], "Once.")
    await client.delete(f"/api/memories/{fact['id']}")
    await set_aside(fact["id"], "forgotten_at", "2026-11-30T09:00:00")

    assert (await client.delete(f"/api/memories/{fact['id']}")).status_code == 204

    assert (await row_of(fact["id"]))["forgotten_at"] == "2026-11-30T09:00:00"


async def test_giving_back_a_pinned_fact_of_the_models_said_again_meanwhile_keeps_it_pinned(client):
    convo = await setup_conversation(client)
    fact = await add(client, convo["id"], "The ring is cursed.", is_pinned=True)
    await set_aside(fact["id"], "source", "auto")
    await client.delete(f"/api/memories/{fact['id']}")
    db = await _connect()
    try:
        said = await repo.add(db, convo["id"], "The ring is cursed.", source_position=4)
    finally:
        await db.close()

    restored = await client.post(f"/api/memories/{fact['id']}/restore")

    assert restored.status_code == 200, restored.text
    assert (restored.json()["id"], restored.json()["is_pinned"]) == (said["id"], True)
    assert await stored_facts(client, convo["id"]) == [("The ring is cursed.", 4, True, "auto")]


async def outdate(fact_id, at):
    db = await _connect()
    try:
        await repo.outdate(db, fact_id, at)
        await db.commit()
    finally:
        await db.close()


async def test_a_fact_found_out_of_date_again_keeps_the_turn_it_was_first(client):
    """A cut gives it back from that turn: a later one would bring it back for turns past it."""
    convo = await setup_conversation(client)
    fact = await add(client, convo["id"], "Alice is alive.")
    await outdate(fact["id"], 8)

    await outdate(fact["id"], 16)

    assert (await row_of(fact["id"]))["outdated_at"] == 8


async def test_a_fact_forgotten_while_a_pass_reads_is_not_found_out_of_date_too(client):
    """Forgotten and out of date, giving it back would leave it in neither list."""
    convo = await setup_conversation(client)
    fact = await add(client, convo["id"], "Alice is alive.")
    await client.delete(f"/api/memories/{fact['id']}")

    await outdate(fact["id"], 8)

    assert (await row_of(fact["id"]))["outdated_at"] is None
    restored = await client.post(f"/api/memories/{fact['id']}/restore")
    assert restored.status_code == 200, restored.text
    assert [m["id"] for m in (await client.get(
        f"/api/conversations/{convo['id']}/memories")).json()] == [fact["id"]]


async def test_a_fact_found_out_of_date_is_gone_for_forgetting(client):
    """The panel may show it still: forgotten too, giving it back would leave it in neither list."""
    convo = await setup_conversation(client)
    fact = await add(client, convo["id"], "Alice is alive.")
    await outdate(fact["id"], 8)

    resp = await client.delete(f"/api/memories/{fact['id']}")

    assert resp.status_code == 404, resp.text
    assert (await row_of(fact["id"]))["forgotten_at"] is None
    assert await forgotten_of(client, convo["id"]) == []


async def by_the_model(convo_id, content, at):
    db = await _connect()
    try:
        return await repo.add(db, convo_id, content, source_position=at)
    finally:
        await db.close()


async def test_a_fact_put_back_to_words_a_pass_wrote_again_since_is_one_fact(client):
    """A pass corrected it, and a later one wrote its old words again: put back, they would be
    sent twice. The fact put back stays, the person's, and takes the other's pin."""
    convo = await setup_conversation(client)
    fact = await by_the_model(convo["id"], "The narrator met the player in a sealed crypt.", 2)
    db = await _connect()
    try:
        assert await repo.rewrite(db, fact["id"], "The narrator trusts the player now.", None, 8)
        await db.commit()
    finally:
        await db.close()
    again = await by_the_model(convo["id"], "The narrator met the player in a sealed crypt.", 16)
    assert again
    await client.patch(f"/api/memories/{again['id']}", json={"is_pinned": True})

    resp = await client.patch(f"/api/memories/{fact['id']}",
                              json={"content": "The narrator met the player in a sealed crypt."})

    assert resp.status_code == 200, resp.text
    assert resp.json()["id"] == fact["id"]
    assert await stored_facts(client, convo["id"]) == [
        ("The narrator met the player in a sealed crypt.", 2, True, "user")]


async def test_a_fact_corrected_by_hand_into_the_words_of_another_is_one_fact(client):
    convo = await setup_conversation(client)
    await by_the_model(convo["id"], "The bridge fell in the spring.", 4)
    theirs = await add(client, convo["id"], "The bridge fell.")

    resp = await client.patch(f"/api/memories/{theirs['id']}",
                              json={"content": "The bridge fell in the spring."})

    assert resp.status_code == 200, resp.text
    assert resp.json()["id"] == theirs["id"]
    assert await stored_facts(client, convo["id"]) == [("The bridge fell in the spring.", 0, False, "user")]
