"""The search of the list of conversations: the conversations one of whose messages holds the words,
in the version it shows, whatever their case and their accents, in the list's order, each with the
newest such message and the words around them."""

import asyncio
import json
import sqlite3
import uuid

from app.config import db_path

from .test_conversation_list import listed


async def made(client, name: str = "Serana") -> dict:
    """A conversation with nothing in it: no greeting."""
    card = (await client.post("/api/characters", json={"name": name, "greeting": ""})).json()
    return (await client.post("/api/conversations", json={"character_id": card["id"]})).json()


def written(convo: dict, *messages, moment: str = "2026-12-01T10:00:00+00:00") -> None:
    """Messages put after those the conversation holds, all at ``moment``, which places it in the
    list: each a text, or (its versions, the one shown)."""
    conn = sqlite3.connect(db_path())
    try:
        start = conn.execute("SELECT COALESCE(MAX(position), -1) + 1 FROM messages"
                             " WHERE conversation_id = ?", (convo["id"],)).fetchone()[0]
        rows = []
        for position, message in enumerate(messages, start):
            versions, shown = message if isinstance(message, tuple) else ([message], 0)
            rows.append((uuid.uuid4().hex, convo["id"], "user" if position % 2 else "assistant",
                         json.dumps(versions), shown, position, "{}", moment))
        conn.executemany("INSERT INTO messages (id, conversation_id, role, variants, active_index,"
                         " position, meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", rows)
        conn.execute("UPDATE conversations SET created_at = ?, updated_at = ? WHERE id = ?",
                     (moment, moment, convo["id"]))
        conn.commit()
    finally:
        conn.close()


async def found(client, q: str) -> list[dict]:
    resp = await client.get("/api/conversations/search", params={"q": q})
    assert resp.status_code == 200, resp.text
    return resp.json()


async def test_a_word_of_a_message_finds_its_conversation_and_the_message(client):
    convo = await made(client)
    other = await made(client)
    written(convo, "The rain has not stopped.", "She opens the lighthouse door.")
    written(other, "Nothing here.")

    assert await found(client, "lighthouse") == [
        {"id": convo["id"], "position": 1, "excerpt": "She opens the lighthouse door."}]


async def test_fewer_than_two_characters_find_nothing(client):
    convo = await made(client)
    written(convo, "a b c", "ab")

    assert await found(client, "") == []
    assert await found(client, "a") == []
    assert await found(client, "  b  ") == []
    # Two marks alone fold to nothing, as accents alone find no card.
    assert await found(client, "\u0301\u0301") == []
    assert [f["position"] for f in await found(client, " ab ")] == [1]


async def test_the_words_are_found_whatever_their_case_and_their_accents(client):
    convo = await made(client)
    written(convo, "La lettre d'Éloïse.", "Un cœur de pierre.", "Die Straße.", "Rene waits.")

    async def where(q):
        return [(f["id"], f["position"]) for f in await found(client, q)]

    assert await where("eloise") == [(convo["id"], 0)]
    assert await where("ÉLOÏSE") == [(convo["id"], 0)]
    assert await where("coeur") == [(convo["id"], 1)]
    assert await where("strasse") == [(convo["id"], 2)]
    assert await where("René") == [(convo["id"], 3)]


async def test_an_apostrophe_typed_curly_or_straight_finds_the_other(client):
    # A phone's keyboard types it curly or straight, and a model writes either.
    convo = await made(client)
    written(convo, "Elle s'approche de la porte.", "Il s’arrête devant l’épée.")

    assert await found(client, "s’approche") == [
        {"id": convo["id"], "position": 0, "excerpt": "Elle s'approche de la porte."}]
    assert await found(client, "s'arrete devant l'epee") == [
        {"id": convo["id"], "position": 1, "excerpt": "Il s’arrête devant l’épée."}]


async def test_the_words_are_found_in_one_piece(client):
    convo = await made(client)
    written(convo, "La porte qui grince.")

    assert await found(client, "porte grince") == []
    assert [f["position"] for f in await found(client, "porte qui gr")] == [0]


async def test_only_the_version_shown_is_searched(client):
    convo = await made(client)
    written(convo, (["The first answer.", "A second answer."], 1))

    assert await found(client, "first") == []
    assert [f["position"] for f in await found(client, "second")] == [0]


async def test_a_conversation_is_found_once_by_its_newest_message_that_holds_the_words(client):
    convo = await made(client)
    written(convo, "The bell rings.", "Silence.", "The bell again.", "Nothing more.")

    assert [(f["id"], f["position"]) for f in await found(client, "bell")] == [(convo["id"], 2)]


async def test_the_conversations_come_in_the_order_of_the_list(client):
    older = await made(client)
    newest = await made(client)
    middle = await made(client)
    written(older, "A lantern.", moment="2026-12-01T10:00:01+00:00")
    written(newest, "The lantern goes out.", moment="2026-12-01T10:00:09+00:00")
    written(middle, "Lanterns everywhere.", moment="2026-12-01T10:00:05+00:00")

    ids = [f["id"] for f in await found(client, "lantern")]
    assert ids == [newest["id"], middle["id"], older["id"]]
    assert ids == [c["id"] for c in await listed(client)]


async def test_thirty_conversations_at_most_the_first_of_the_list(client):
    convos = [await made(client) for _ in range(31)]
    for i, convo in enumerate(convos):
        written(convo, "The tide comes in.", moment=f"2026-12-01T10:{i:02d}:00+00:00")

    ids = [f["id"] for f in await found(client, "tide")]
    assert len(ids) == 30
    assert ids == [c["id"] for c in await listed(client)][:30]
    assert convos[0]["id"] not in ids


async def test_a_long_story_is_read_to_its_first_messages(client):
    convo = await made(client)
    written(convo, *[f"Turn {i}." for i in range(1200)])
    lines = {3: "The word was moonstone.", 1100: "Still nothing."}
    conn = sqlite3.connect(db_path())
    try:
        for position, text in lines.items():
            conn.execute("UPDATE messages SET variants = ? WHERE conversation_id = ? AND position = ?",
                         (json.dumps([text]), convo["id"], position))
        conn.commit()
    finally:
        conn.close()

    assert await found(client, "moonstone") == [
        {"id": convo["id"], "position": 3, "excerpt": "The word was moonstone."}]


async def test_the_excerpt_is_the_words_around_them_cut_between_words(client):
    convo = await made(client)
    before = " ".join(f"before{i}" for i in range(60))
    after = " ".join(f"after{i}" for i in range(60))
    written(convo, f"{before} the hidden lighthouse {after}")

    [hit] = await found(client, "hidden lighthouse")
    excerpt = hit["excerpt"]
    assert excerpt.startswith("…") and excerpt.endswith("…")
    inner = excerpt[1:-1]
    assert len(inner) <= 160
    assert "the hidden lighthouse" in inner
    # Whole words at both ends, and about as much before the words as after them.
    words = f"{before} the hidden lighthouse {after}".split()
    assert inner.split()[0] in words and inner.split()[-1] in words
    head, tail = inner.split("hidden lighthouse")
    assert abs(len(head) - len(tail)) < 20


async def test_a_search_whose_asker_has_gone_stops_reading(client, monkeypatch):
    # The page drops its question at each pause in the typing that a next letter ends: the server
    # stops reading the base for it, rather than keep the next question waiting behind it.
    from app.main import create_app
    from app.services import message_search

    for _ in range(3):
        written(await made(client), "Nothing here.", "Nor here.", "Still nothing.")
    # Looked at off the event loop: the asker goes as the first message is.
    looked: list[str] = []
    original = message_search.holder

    def counting(words):
        holds = original(words)

        def holding(text):
            looked.append(text)
            return holds(text)
        return holding

    monkeypatch.setattr(message_search, "holder", counting)

    async def receive():
        if looked:
            return {"type": "http.disconnect"}
        await asyncio.sleep(3600)  # nothing else comes from a GET

    async def send(message):
        pass

    scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "GET",
             "scheme": "http", "path": "/api/conversations/search", "raw_path": b"/api/conversations/search",
             "query_string": b"q=lantern", "headers": [(b"host", b"localhost")], "root_path": "",
             "client": ("127.0.0.1", 50000), "server": ("localhost", 80)}
    await create_app()(scope, receive, send)
    # The batch it was looking at, and no more.
    assert len(looked) == 3


async def test_the_excerpt_is_one_line_without_the_asterisks_of_actions(client):
    convo = await made(client)
    written(convo, "*She turns the key.*\n\nThe  lighthouse\twaits.")

    [hit] = await found(client, "lighthouse")
    assert hit["excerpt"] == "She turns the key. The lighthouse waits."

