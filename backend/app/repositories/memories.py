import aiosqlite

from ..prompting import embeddings
from .base import new_id, now_iso


def to_out(row) -> dict:
    out = dict(row)
    out.pop("embedding", None)  # bytes are not JSON-serializable; never expose
    out.pop("earlier_corrections", None)  # only for a cut to undo corrections with
    out["is_pinned"] = bool(out["is_pinned"])
    return out


# A fact the memory found out of date, or a person forgot, is set aside: kept, for a cut or the
# person to give back, and seen by nothing else.
IN_FORCE = "outdated_at IS NULL AND forgotten_at IS NULL"


async def list_for_conversation(db: aiosqlite.Connection, convo_id: str) -> list[dict]:
    """The facts in force."""
    rows = await (await db.execute(
        f"SELECT * FROM memories WHERE conversation_id = ? AND {IN_FORCE}"
        " ORDER BY is_pinned DESC, source_position ASC, created_at ASC, rowid ASC",
        (convo_id,))).fetchall()
    return [to_out(r) for r in rows]


async def list_forgotten(db: aiosqlite.Connection, convo_id: str) -> list[dict]:
    """What a person forgot, the newest first."""
    rows = await (await db.execute(
        "SELECT * FROM memories WHERE conversation_id = ? AND forgotten_at IS NOT NULL"
        " ORDER BY forgotten_at DESC, rowid DESC", (convo_id,))).fetchall()
    return [to_out(r) for r in rows]


async def _says(db: aiosqlite.Connection, convo_id: str, content: str) -> bool:
    """Exact-content dedup within the conversation, among the facts in force."""
    return await (await db.execute(
        f"SELECT id FROM memories WHERE conversation_id = ? AND content = ? AND {IN_FORCE}",
        (convo_id, content))).fetchone() is not None


async def add(db: aiosqlite.Connection, convo_id: str, content: str,
              source_position: int = 0, is_pinned: bool = False,
              source: str = "auto") -> dict | None:
    """A new fact, or None for a text said already. What a person writes that only the model has
    said makes the model's fact theirs; what they forgot, written again, comes back as theirs."""
    content = (content or "").strip()
    if not content:
        return None
    said = await (await db.execute(
        f"SELECT id, source FROM memories WHERE conversation_id = ? AND content = ? AND {IN_FORCE}"
        " ORDER BY source = 'user' DESC LIMIT 1", (convo_id, content))).fetchone()
    if said and (source != "user" or said["source"] == "user"):
        return None
    if not said and source == "user":
        said = await (await db.execute(
            "SELECT id FROM memories WHERE conversation_id = ? AND content = ?"
            " AND forgotten_at IS NOT NULL ORDER BY forgotten_at DESC LIMIT 1",
            (convo_id, content))).fetchone()
    # Unless a pass corrected or set it aside since: theirs is then a fact of its own.
    if said and await _make_theirs(db, said["id"], content, is_pinned):
        await db.commit()
        return await get(db, said["id"])
    vectors = await embeddings.embed([content], kind="passage")
    saved = await add_with_vector(db, convo_id, content, source_position,
                                  embeddings.pack(vectors[0]) if vectors else None,
                                  is_pinned=is_pinned, source=source)
    await db.commit()
    return saved


async def _make_theirs(db: aiosqlite.Connection, memory_id: str, content: str,
                       is_pinned: bool) -> bool:
    """A fact that says ``content``, in force or forgotten, made the person's and in force.
    Whether it still said it, and no pass had found it out of date. The caller commits."""
    made = await db.execute(
        "UPDATE memories SET source = 'user', is_pinned = MAX(is_pinned, ?), previous_content = NULL,"
        " corrected_at = NULL, earlier_corrections = '[]', forgotten_at = NULL"
        " WHERE id = ? AND content = ?"
        " AND outdated_at IS NULL", (int(is_pinned), memory_id, content))
    return made.rowcount > 0


async def add_with_vector(db: aiosqlite.Connection, convo_id: str, content: str,
                          source_position: int, blob: bytes | None, *,
                          is_pinned: bool = False, source: str = "auto") -> dict | None:
    """``add`` for what is written with other things: the vector was worked out before, and
    the caller commits. None for a text that is said already."""
    if await _says(db, convo_id, content):
        return None
    memory_id = new_id()
    await db.execute(
        "INSERT INTO memories (id, conversation_id, content, source_position,"
        " is_pinned, source, created_at, embedding) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        (memory_id, convo_id, content, source_position, int(is_pinned), source, now_iso(), blob),
    )
    return await get(db, memory_id)


async def get(db: aiosqlite.Connection, memory_id: str) -> dict | None:
    row = await (await db.execute(
        "SELECT * FROM memories WHERE id = ?", (memory_id,))).fetchone()
    return to_out(row) if row else None


async def update(db: aiosqlite.Connection, memory_id: str,
                 content: str | None = None, is_pinned: bool | None = None) -> dict | None:
    """What a person changes in a fact. What they write is theirs: cuts and passes leave it as
    they would a fact they wrote. None for a fact set aside: a change would hold a fact no turn
    is given, and giving it back is ``restore``'s, or a cut's.

    New words another fact in force says already make one fact of the two, as ``add`` does: this
    one, which the person just wrote, with the other's pin unless one is asked for here."""
    fact = await (await db.execute(
        f"SELECT conversation_id FROM memories WHERE id = ? AND {IN_FORCE}", (memory_id,))).fetchone()
    if not fact:
        return None
    sets, params = [], []
    new_content = None
    if content is not None and content.strip():
        new_content = content.strip()
        sets += ["content = ?", "source = 'user'", "previous_content = NULL", "corrected_at = NULL",
                 "earlier_corrections = '[]'"]
        params.append(new_content)
        # The stored vector is of the old text: a new one, or none for the next start to fill.
        vectors = await embeddings.embed([new_content], kind="passage")
        sets.append("embedding = ?")
        params.append(embeddings.pack(vectors[0]) if vectors else None)
    if is_pinned is not None:
        sets.append("is_pinned = ?")
        params.append(int(is_pinned))
    if sets:
        params.append(memory_id)
        # A pass may set it aside while the new text's vector is worked out.
        changed = await db.execute(
            f"UPDATE memories SET {', '.join(sets)} WHERE id = ? AND {IN_FORCE}", params)
        if changed.rowcount and new_content is not None:
            same = (fact["conversation_id"], new_content, memory_id)
            if is_pinned is None:
                await db.execute(
                    "UPDATE memories SET is_pinned = MAX(is_pinned, (SELECT COALESCE(MAX(is_pinned), 0)"
                    f" FROM memories WHERE conversation_id = ? AND content = ? AND id <> ? AND {IN_FORCE}))"
                    " WHERE id = ?", (*same, memory_id))
            await db.execute(
                f"DELETE FROM memories WHERE conversation_id = ? AND content = ? AND id <> ? AND {IN_FORCE}",
                same)
        await db.commit()
        if not changed.rowcount:
            return None
    return await get(db, memory_id)


async def rewrite(db: aiosqlite.Connection, memory_id: str, content: str,
                  blob: bytes | None, at: int) -> bool:
    """The model corrects a fact, in a pass that read up to ``at``: what it said is kept, for
    a cut back before that pass to restore, and so is each earlier correction, for a cut before
    it. A fact it restates word for word keeps its vector, and what it said before an earlier
    correction. Whether it now says something else. The caller commits."""
    # Every expression reads the row as it was: the earlier correction is the one being replaced.
    changed = await db.execute(
        "UPDATE memories SET earlier_corrections = CASE WHEN corrected_at IS NULL"
        " THEN earlier_corrections ELSE json_insert(earlier_corrections, '$[#]',"
        " json_array(corrected_at, previous_content)) END,"
        " previous_content = content, corrected_at = ?, content = ?,"
        " embedding = ? WHERE id = ? AND content <> ?", (at, content, blob, memory_id, content))
    return changed.rowcount > 0


async def outdate(db: aiosqlite.Connection, memory_id: str, at: int) -> None:
    """The model finds a fact out of date, in a pass that read up to ``at``: set aside, for a cut
    back before that pass to give back. Found out of date again, it keeps the turn it was first;
    one a person forgot meanwhile stays theirs to give back. The caller commits."""
    await db.execute(f"UPDATE memories SET outdated_at = ? WHERE id = ? AND {IN_FORCE}",
                     (at, memory_id))


async def remove(db: aiosqlite.Connection, memory_id: str) -> None:
    """The model merges a fact into another. The caller commits."""
    await db.execute("DELETE FROM memories WHERE id = ?", (memory_id,))


async def forget(db: aiosqlite.Connection, memory_id: str) -> bool:
    """A person forgets a fact: set aside until they give it back. Forgotten again, it keeps the
    moment it was first. Whether there is such a fact: one found out of date is gone already, and
    forgotten too it would be in no list once given back."""
    cursor = await db.execute(
        "UPDATE memories SET forgotten_at = COALESCE(forgotten_at, ?) WHERE id = ?"
        " AND outdated_at IS NULL", (now_iso(), memory_id))
    await db.commit()
    return cursor.rowcount > 0


async def restore(db: aiosqlite.Connection, memory_id: str) -> dict | None:
    """A forgotten fact given back. When its text was said again meanwhile, the fact in force
    stays, made the person's if the forgotten one was theirs: there is no double."""
    fact = await get(db, memory_id)
    if not fact or not fact["forgotten_at"]:
        return fact
    said = await (await db.execute(
        f"SELECT id FROM memories WHERE conversation_id = ? AND content = ? AND {IN_FORCE}"
        " ORDER BY source = 'user' DESC LIMIT 1",
        (fact["conversation_id"], fact["content"]))).fetchone()
    if not said:
        await db.execute("UPDATE memories SET forgotten_at = NULL WHERE id = ?", (memory_id,))
        await db.commit()
        return await get(db, memory_id)
    if fact["source"] == "user":
        await _make_theirs(db, said["id"], fact["content"], fact["is_pinned"])
    else:
        await db.execute("UPDATE memories SET is_pinned = MAX(is_pinned, ?) WHERE id = ?",
                         (int(fact["is_pinned"]), said["id"]))
    await db.execute("DELETE FROM memories WHERE id = ?", (memory_id,))
    await db.commit()
    return await get(db, said["id"])


async def list_embeddings(db: aiosqlite.Connection, convo_id: str) -> dict[str, bytes]:
    """{memory_id: blob} for facts of this conversation that carry a vector."""
    rows = await (await db.execute(
        "SELECT id, embedding FROM memories"
        f" WHERE conversation_id = ? AND embedding IS NOT NULL AND {IN_FORCE}",
        (convo_id,))).fetchall()
    return {r["id"]: r["embedding"] for r in rows}


async def list_missing_embeddings(db: aiosqlite.Connection) -> list[dict]:
    """Facts in force with no vector yet, across all conversations (for fill_vectors). One given
    back later gets its own at the start after."""
    rows = await (await db.execute(
        f"SELECT id, content FROM memories WHERE embedding IS NULL AND {IN_FORCE}")).fetchall()
    return [dict(r) for r in rows]


async def set_embedding(db: aiosqlite.Connection, memory_id: str, content: str,
                        blob: bytes) -> bool:
    """Store the vector worked out for ``content``, unless the fact says something else
    by now: working one out takes a while, and the fact can be rewritten meanwhile.
    Whether it was stored."""
    cursor = await db.execute(
        "UPDATE memories SET embedding = ? WHERE id = ? AND content = ?",
        (blob, memory_id, content))
    await db.commit()
    return cursor.rowcount > 0
