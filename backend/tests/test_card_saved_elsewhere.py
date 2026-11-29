"""A card's form saves with the date of the card it read: saved elsewhere since, nothing is written."""

from app.db import _connect


async def dated(card_id: str, when: str) -> None:
    db = await _connect()
    await db.execute("UPDATE characters SET updated_at = ? WHERE id = ?", (when, card_id))
    await db.commit()
    await db.close()


async def made(client) -> dict:
    sent = await client.post("/api/characters", json={
        "name": "Serana", "tagline": "As read", "lore_entries": [{"keys": ["gate"], "content": "Shut at dusk."}]})
    assert sent.status_code == 201, sent.text
    return sent.json()


async def test_a_save_from_a_card_saved_since_is_refused_and_writes_nothing(client):
    card = await made(client)
    await dated(card["id"], "2026-11-28T10:00:00+00:00")
    url = f"/api/characters/{card['id']}"
    read = (await client.get(url)).json()
    # Saved in another window meanwhile.
    await dated(card["id"], "2026-11-28T10:05:00+00:00")

    refused = await client.put(url, json={
        "tagline": "Stale", "lore_entries": [], "unchanged_since": read["updated_at"]})

    assert refused.status_code == 409
    assert refused.json()["kind"] == "card_changed"
    after = (await client.get(url)).json()
    assert after["tagline"] == "As read"
    assert [e["content"] for e in after["lore_entries"]] == ["Shut at dusk."]
    assert after["updated_at"] == "2026-11-28T10:05:00+00:00"


async def test_a_save_from_the_card_as_it_is_is_written(client):
    card = await made(client)
    await dated(card["id"], "2026-11-28T10:00:00+00:00")
    url = f"/api/characters/{card['id']}"

    saved = await client.put(url, json={"tagline": "Mine", "unchanged_since": "2026-11-28T10:00:00+00:00"})

    assert saved.status_code == 200, saved.text
    assert saved.json()["tagline"] == "Mine"
    # The form saves again from what it was answered.
    again = await client.put(url, json={"tagline": "Mine again", "unchanged_since": saved.json()["updated_at"]})
    assert again.status_code == 200, again.text


async def test_a_save_that_names_no_date_is_written_as_before(client):
    card = await made(client)
    await dated(card["id"], "2026-11-28T10:05:00+00:00")
    url = f"/api/characters/{card['id']}"

    for body in ({"tagline": "A script's"}, {"tagline": "Or null", "unchanged_since": None}):
        saved = await client.put(url, json=body)
        assert saved.status_code == 200, saved.text
        assert saved.json()["tagline"] == body["tagline"]


async def test_a_card_that_is_not_there_is_not_found_whatever_the_date(client):
    gone = await client.put("/api/characters/nope", json={"tagline": "x", "unchanged_since": "2026-01-01"})
    assert gone.status_code == 404


async def test_a_card_deleted_while_it_is_saved_is_not_found_rather_than_changed(client, monkeypatch):
    from app.repositories import characters as repo

    found = repo.get

    async def found_then_deleted(db, char_id):
        row = await found(db, char_id)
        await db.execute("DELETE FROM characters WHERE id = ?", (char_id,))
        await db.commit()
        return row

    # Read, then deleted by another window before the save is written.
    for dated_save in (False, True):
        card = await made(client)
        since = card["updated_at"] if dated_save else None
        monkeypatch.setattr(repo, "get", found_then_deleted)
        db = await _connect()
        try:
            assert await repo.update(db, card["id"], {"tagline": "y"}, since) is None
        finally:
            await db.close()
            monkeypatch.setattr(repo, "get", found)
