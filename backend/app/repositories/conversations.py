import asyncio
import re
from collections.abc import Awaitable, Callable

import aiosqlite

from ..db import connect, write_transaction
from ..errors import AppError, NotFoundError
from ..prompting import ways
from ..prompting.memory_changes import MAX_TURNS_PER_RUN
from ..services import backdrop, message_search
from . import characters as characters_repo
from . import personas as personas_repo
from . import ways as ways_repo
from .base import dumps, loads, loads_object, new_id, now_iso


def _versions(raw) -> list[str]:
    """A message's versions, only ever texts: a list keeps only its texts, a text alone is the one
    version, and what holds no text at all reads as one empty version. The server writes lists of
    texts; anything else comes from a row edited by hand or restored from another tool."""
    found = loads(raw, [""])
    if isinstance(found, str):
        return [found]
    texts = [v for v in found if isinstance(v, str)] if isinstance(found, list) else []
    return texts or [""]


def message_to_out(row) -> dict:
    out = dict(row)
    out.pop("embedding", None)  # bytes are not JSON-serializable; never expose
    out["variants"] = _versions(out.get("variants"))
    out["meta"] = loads_object(out.get("meta"))
    index = out.get("active_index") or 0
    if not 0 <= index < len(out["variants"]):
        index = len(out["variants"]) - 1
        out["active_index"] = index
    out["content"] = out["variants"][index]
    return out


def facts_named_by_the_newest_only(messages: list[dict]) -> list[dict]:
    """A read's messages, with only the newest reply naming the facts it was sent with: each keeps
    them, for the one before to say its own once a cut takes the newest, but the page reads no
    other, and on every reply of a long story they would weigh on each read."""
    newest = next((m for m in reversed(messages) if m["role"] == "assistant"), None)
    for message in messages:
        context = message["meta"].get("context")
        if message is not newest and isinstance(context, dict):
            context.pop("fact_ids", None)
    return messages


def convo_to_out(row) -> dict:
    out = dict(row)
    # Frozen at the update, for the release before: a conversation names its AI.
    out.pop("connection_id", None)
    out.pop("drawn_as", None)  # for the prompts alone: as_drawn
    wallpaper = out.pop("wallpaper_path", None)
    out["wallpaper_url"] = f"api/media/{wallpaper}" if wallpaper else None
    if "play_overrides" in out:
        overrides = loads(out["play_overrides"], None)
        out["play_overrides"] = overrides if isinstance(overrides, dict) and overrides else None
    return out


def _overrides_kept(overrides: dict | None, way: dict) -> str | None:
    """What a conversation adjusted of its way, without what equals the way's own value: NULL
    when nothing is left, so that the way changed later is followed whole."""
    if not overrides:
        return None
    same = {"history_limit": way["history_limit"], "reply_length": way["reply_length"],
            "reminders": ways.level_of(way)}
    kept = {k: v for k, v in overrides.items() if v is not None and v != same.get(k)}
    return dumps(kept) if kept else None


async def create(db: aiosqlite.Connection, fields: dict) -> dict | None:
    """``play_style`` is the id of a way that exists: the router's ways_repo.offered."""
    convo_id = new_id()
    now = now_iso()
    await db.execute(
        "INSERT INTO conversations (id, character_id, persona_id, model_id, title, summary,"
        " play_style, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (convo_id, fields["character_id"], fields.get("persona_id"),
         fields.get("model_id"), fields.get("title") or "", "", fields["play_style"], now, now),
    )
    await db.commit()
    return await get(db, convo_id)


async def get(db: aiosqlite.Connection, convo_id: str, with_messages: bool = True) -> dict | None:
    row = await (await db.execute(
        "SELECT * FROM conversations WHERE id = ?", (convo_id,))).fetchone()
    if not row:
        return None
    convo = convo_to_out(row)
    convo["character"] = await characters_repo.get(db, convo["character_id"])
    if with_messages:
        convo["messages"] = await list_messages(db, convo_id)
    return convo


async def as_drawn(db: aiosqlite.Connection, convo: dict) -> dict:
    """The conversation as a prompt is given it: under the id its card's random choices are drawn by,
    its own unless it was imported. They are then those its story was told with."""
    row = await (await db.execute(
        "SELECT drawn_as FROM conversations WHERE id = ?", (convo["id"],))).fetchone()
    return {**convo, "id": (row and row["drawn_as"]) or convo["id"]}


# A reply written again or carried on is no new message, but the end of its call says when.
_REWRITTEN_AT = ("(SELECT MAX(k.ended_at) FROM calls k WHERE k.conversation_id = c.id"
                 " AND k.purpose IN ('regenerate', 'continue') AND k.outcome = 'whole')")
# What its memory holds, as its panel shows it, for the window that deletes it to say.
_FACT_COUNT = ("(SELECT COUNT(*) FROM memories f WHERE f.conversation_id = c.id"
               " AND f.outdated_at IS NULL AND f.forgotten_at IS NULL)")


async def _listed(db: aiosqlite.Connection, character_id: str | None = None) -> list:
    """Newest first by ``active_at``, the moment the list shows: the last message, or the last
    change when there is none, and a reply written again since; never before the conversation
    was made, as a branch's copied messages are. A change of its fields does not move up a
    conversation with messages."""
    sql = (
        "SELECT c.*, COUNT(m.id) AS message_count, MAX(m.created_at) AS last_message_at,"
        f" MAX(COALESCE(MAX(m.created_at), c.updated_at), c.created_at,"
        f" COALESCE({_REWRITTEN_AT}, '')) AS active_at, {_FACT_COUNT} AS fact_count"
        " FROM conversations c LEFT JOIN messages m ON m.conversation_id = c.id"
    )
    params: list = []
    if character_id:
        sql += " WHERE c.character_id = ?"
        params.append(character_id)
    sql += " GROUP BY c.id ORDER BY active_at DESC"
    return await (await db.execute(sql, params)).fetchall()


async def list_all(db: aiosqlite.Connection, character_id: str | None = None) -> list[dict]:
    """In the list's order (``_listed``)."""
    rows = await _listed(db, character_id)
    out = []
    for row in rows:
        convo = convo_to_out(row)
        convo["character"] = await characters_repo.get(db, convo["character_id"])
        out.append(convo)
    return out


SEARCH_FOUND = 30  # conversations found at most: past them, a person types more words
_SEARCH_BATCH = 500


def _newest_holding(holds, words: str, rows) -> dict | None:
    """The first of the messages (the newest first) whose version shown holds the words."""
    for row in rows:
        content = message_to_out(row)["content"]
        if isinstance(content, str) and holds(content):
            return {"position": row["position"], "excerpt": message_search.excerpt(content, words)}
    return None


async def _staying() -> bool:
    return False


async def search(words: str, gone: Callable[[], Awaitable[bool]] = _staying) -> list[dict]:
    """The conversations one of whose messages holds ``words`` in one piece, in the version it
    shows, whatever their case and their accents (``fold``), in the list's order: each once, with
    its newest such message's position and the words around them. Words of fewer than two
    characters find nothing. With no index, the messages of one conversation after another, the
    newest first, by batches, read on a connection of its own and folded off the event loop. Once
    ``gone`` says nobody waits for the answer, no other batch is read."""
    words = words.strip()
    if len(words) < 2:
        return []
    holds = await asyncio.to_thread(message_search.holder, words)
    found: list[dict] = []
    conn = await connect()
    try:
        for convo in await _listed(conn):
            cursor = await conn.execute(
                "SELECT position, variants, active_index FROM messages WHERE conversation_id = ?"
                " ORDER BY position DESC", (convo["id"],))
            try:
                while batch := await cursor.fetchmany(_SEARCH_BATCH):
                    if await gone():
                        return found
                    hit = await asyncio.to_thread(_newest_holding, holds, words, batch)
                    if hit:
                        found.append({"id": convo["id"], **hit})
                        break
            finally:
                await cursor.close()
            if len(found) == SEARCH_FOUND:
                break
    finally:
        await conn.close()
    return found


_BACKDROP = ("SELECT backdrop, backdrop_strength, wallpaper_path, wallpaper_opacity, play_style"
             " FROM conversations WHERE id = ?")


async def _persona_there(db: aiosqlite.Connection, fields: dict) -> None:
    """A persona asked for is one that exists; null, asked for, is none."""
    asked = fields.get("persona_id")
    if asked is not None and not await personas_repo.get(db, asked):
        raise NotFoundError("Persona not found.", "persona")


async def update(db: aiosqlite.Connection, convo_id: str, fields: dict) -> dict | None:
    row = await (await db.execute(_BACKDROP, (convo_id,))).fetchone()
    if not row:
        return None
    if backdrop.no_wallpaper(row, fields):  # before anything else in the request is written
        raise AppError("No wallpaper to show.", 409, kind="no_wallpaper")
    await _persona_there(db, fields)
    if fields.get("summary") is not None:
        await _type_summary(db, convo_id, fields["summary"], fields.get("summary_was"))
    sets, params = [], []
    for key in ("title", "author_note", "model_id", "wallpaper_path"):
        if key in fields and fields[key] is not None:
            sets.append(f"{key} = ?")
            params.append(fields[key])
    # Another AI chosen, or the line saying one was removed seen: the line goes.
    if fields.get("model_id") is not None or fields.get("model_lost_seen"):
        sets.append("model_lost = ?")
        params.append(None)
    async with write_transaction(db):
        # Read again where it is written: what the request changes depends on what is there.
        row = await (await db.execute(_BACKDROP, (convo_id,))).fetchone()
        if not row:
            return None
        if backdrop.no_wallpaper(row, fields):
            raise AppError("No wallpaper to show.", 409, kind="no_wallpaper")
        for key, value in backdrop.backdrop_writes(row, fields).items():
            sets.append(f"{key} = ?")
            params.append(value)
        if "persona_id" in fields:
            # Again where it is written, so that a persona deleted meanwhile is not chosen.
            await _persona_there(db, fields)
            sets.append("persona_id = ?")
            params.append(fields["persona_id"])
        # Read where it is written, so that a way removed meanwhile is not chosen.
        play_style = row["play_style"]
        if fields.get("play_style") is not None:
            play_style = (await ways_repo.known(db, fields["play_style"]))["id"]
            sets.append("play_style = ?")
            params.append(play_style)
        if "play_overrides" in fields or fields.get("play_style") is not None:
            # Another way chosen starts from it whole; overrides sent with it apply to it.
            way = await ways_repo.plays(db, play_style)
            sets.append("play_overrides = ?")
            params.append(_overrides_kept(fields.get("play_overrides"), way))
        sets.append("updated_at = ?")
        params.append(now_iso())
        params.append(convo_id)
        await db.execute(f"UPDATE conversations SET {', '.join(sets)} WHERE id = ?", params)
    return await get(db, convo_id, with_messages=False)


async def touch(db: aiosqlite.Connection, convo_id: str) -> None:
    await db.execute("UPDATE conversations SET updated_at = ? WHERE id = ?",
                     (now_iso(), convo_id))
    await db.commit()


async def delete(db: aiosqlite.Connection, convo_id: str) -> bool:
    cursor = await db.execute("DELETE FROM conversations WHERE id = ?", (convo_id,))
    await db.commit()
    return cursor.rowcount > 0


async def list_messages(db: aiosqlite.Connection, convo_id: str) -> list[dict]:
    rows = await (await db.execute(
        "SELECT * FROM messages WHERE conversation_id = ? ORDER BY position ASC",
        (convo_id,))).fetchall()
    return [message_to_out(r) for r in rows]


async def turns_through(db: aiosqlite.Connection, convo_id: str,
                        position: int) -> list[tuple[str, str]]:
    """The story up to a position, in order: each message's id and what it says."""
    rows = await (await db.execute(
        "SELECT id, variants, active_index FROM messages WHERE conversation_id = ? AND position <= ?"
        " ORDER BY position ASC", (convo_id, position))).fetchall()
    return [(m["id"], m["content"]) for m in map(message_to_out, rows)]


async def pass_positions(db: aiosqlite.Connection, convo_id: str) -> list[int]:
    """Where each pass the memory kept had read to, oldest first: the bounds of what each wrote."""
    rows = await (await db.execute(
        "SELECT position FROM memory_summaries WHERE conversation_id = ? ORDER BY position",
        (convo_id,))).fetchall()
    return [r["position"] for r in rows]


async def next_position(db: aiosqlite.Connection, convo_id: str) -> int:
    row = await (await db.execute(
        "SELECT COALESCE(MAX(position), -1) AS p FROM messages WHERE conversation_id = ?",
        (convo_id,))).fetchone()
    return row["p"] + 1


async def add_message(db: aiosqlite.Connection, convo_id: str, role: str,
                      variants: list[str], active_index: int = 0,
                      meta: dict | None = None, message_id: str | None = None) -> dict:
    message_id = message_id or new_id()
    position = await next_position(db, convo_id)
    await db.execute(
        "INSERT INTO messages (id, conversation_id, role, variants, active_index, position,"
        " meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        (message_id, convo_id, role, dumps(variants), active_index, position,
         dumps(meta or {}), now_iso()),
    )
    await db.commit()
    return await get_message(db, message_id)


async def get_message(db: aiosqlite.Connection, message_id: str) -> dict | None:
    row = await (await db.execute(
        "SELECT * FROM messages WHERE id = ?", (message_id,))).fetchone()
    return message_to_out(row) if row else None


async def update_message(db: aiosqlite.Connection, message_id: str,
                         variants: list[str] | None = None,
                         active_index: int | None = None,
                         meta: dict | None = None, reread: bool = False) -> dict | None:
    """``reread``: other words of the message are shown, and a memory that read it goes back to
    before it, in the same write, if it is the story's newest. Not an older one, as not an edit:
    every pass since would go, and the next would read only the newest 40 turns."""
    current = await get_message(db, message_id)
    if not current:
        return None
    sets, params = [], []
    if variants is not None:
        sets.append("variants = ?")
        params.append(dumps(variants))
    if active_index is not None:
        sets.append("active_index = ?")
        params.append(active_index)
    if meta is not None:
        sets.append("meta = ?")
        params.append(dumps(meta))
    if variants is not None or active_index is not None:
        sets.append("embedding = ?")
        params.append(None)  # active content may have changed -> re-embed lazily
    if sets:
        params.append(message_id)
        async with write_transaction(db):
            if reread:
                memory = await (await db.execute(
                    "SELECT memory_position, (SELECT MAX(position) FROM messages"
                    " WHERE conversation_id = c.id) AS newest FROM conversations c WHERE c.id = ?",
                    (current["conversation_id"],))).fetchone()
                position = current["position"]
                # No pass reads the greeting, at 0.
                if position == memory["newest"] and 0 < position <= memory["memory_position"]:
                    await _rewind_memory(db, current["conversation_id"], position - 1)
            await db.execute(f"UPDATE messages SET {', '.join(sets)} WHERE id = ?", params)
    return await get_message(db, message_id)


# A title's own number, as a branch is given one: in ASCII digits, after a space, at its end.
_NUMBERED = re.compile(r"(.*) \(([0-9]+)\)", re.DOTALL)


def branch_title(title: str, taken: list[str]) -> str:
    """A branch's title: its origin's, without the number it ends on if it has one, then the
    first number from 2 that no title of the same story (``taken``) holds. No title, none."""
    if not title.strip():
        return ""
    numbered = _NUMBERED.fullmatch(title)
    base = numbered.group(1) if numbered else title
    held = set(taken)
    n = 2
    while f"{base} ({n})" in held:
        n += 1
    return f"{base} ({n})"


# The titles of a story's conversations: up ``forked_from`` to the one it began as, or to its id
# where it was deleted since, then every branch made from it, and from those.
_STORY_TITLES = """
WITH RECURSIVE up(id, forked_from) AS (
  SELECT id, forked_from FROM conversations WHERE id = ?
  UNION
  SELECT c.id, c.forked_from FROM conversations c JOIN up ON c.id = up.forked_from
), root(id) AS (
  SELECT COALESCE(forked_from, id) FROM up
   WHERE forked_from IS NULL OR forked_from NOT IN (SELECT id FROM conversations)
), story(id, title) AS (
  SELECT id, title FROM conversations
   WHERE id IN (SELECT id FROM root) OR forked_from IN (SELECT id FROM root)
  UNION
  SELECT c.id, c.title FROM conversations c JOIN story ON c.forked_from = story.id
)
SELECT title FROM story"""


def _meta_for_branch(raw: str | None, copies: dict[str, str], ends_on_theirs: bool) -> str:
    """A message's meta in a branch: nothing was sent there, so nothing waits for a reply, but the
    person's message a branch ends on (``ends_on_theirs``), whose reply waits for them to ask for
    it: no failure. The facts a reply was sent with are named by their copies in the branch
    (``copies``: the source's id to the copy's), and one with no copy, merged away since, is named
    no more."""
    meta = loads_object(raw)
    meta.pop("unanswered", None)
    meta.pop("client_id", None)
    if ends_on_theirs:
        meta["unanswered"] = {"kind": "branch_end"}
    context = meta.get("context")
    if isinstance(context, dict) and isinstance(context.get("fact_ids"), list):
        context["fact_ids"] = [copies[i] for i in context["fact_ids"] if i in copies]
    return dumps(meta)


async def branch_from_message(db: aiosqlite.Connection, message_id: str) -> dict | None:
    """New conversation replaying the story up to (and including) a message, with what its
    memory held of that story: a cut at the message (see ``_rewind_memory``)."""
    async with write_transaction(db):
        fork_point = await get_message(db, message_id)
        if not fork_point:
            return None
        source = await (await db.execute(
            "SELECT * FROM conversations WHERE id = ?", (fork_point["conversation_id"],))).fetchone()
        if not source:
            return None
        position = fork_point["position"]
        # Read where the branch is written: two made at once are not given the same number.
        taken = [row["title"] for row in await (await db.execute(
            _STORY_TITLES, (source["id"],))).fetchall()]

        branch_id = new_id()
        now = now_iso()
        # A branch is the same scene carried on differently: its directive, its backdrop and its
        # way of playing (what it adjusted of it too) follow.
        await db.execute(
            "INSERT INTO conversations (id, character_id, persona_id, model_id, title,"
            " summary, summary_own, author_note, memory_position, forked_from, wallpaper_path,"
            " wallpaper_opacity, backdrop, backdrop_strength, play_style, play_overrides,"
            " created_at, updated_at)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (branch_id, source["character_id"], source["persona_id"],
             source["model_id"], branch_title(source["title"] or "", taken),
             source["summary"], source["summary_own"],
             source["author_note"] or "", source["memory_position"],
             source["id"], source["wallpaper_path"],
             source["wallpaper_opacity"], source["backdrop"], source["backdrop_strength"],
             source["play_style"], source["play_overrides"], now, now),
        )

        # What a person kept from after the fork stays with the story it came from. What is set
        # aside goes too: the cut below gives back what was found out of date after the message.
        facts = await (await db.execute(
            "SELECT * FROM memories WHERE conversation_id = ? AND source_position <= ?",
            (source["id"], position))).fetchall()
        copies = {f["id"]: new_id() for f in facts}
        await db.executemany(
            "INSERT INTO memories (id, conversation_id, content, source_position, is_pinned,"
            " source, created_at, embedding, previous_content, corrected_at, earlier_corrections,"
            " outdated_at, forgotten_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [(copies[f["id"]], branch_id, f["content"], f["source_position"], f["is_pinned"],
              f["source"], f["created_at"], f["embedding"], f["previous_content"],
              f["corrected_at"], f["earlier_corrections"], f["outdated_at"], f["forgotten_at"])
             for f in facts])
        messages = await (await db.execute(
            "SELECT * FROM messages WHERE conversation_id = ? AND position <= ?"
            " ORDER BY position ASC", (source["id"], position))).fetchall()
        # One statement: a long story, one await at a time, holds the database for seconds.
        await db.executemany(
            "INSERT INTO messages (id, conversation_id, role, variants, active_index,"
            " position, meta, created_at, embedding) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [(new_id(), branch_id, row["role"], row["variants"], row["active_index"],
              row["position"],
              _meta_for_branch(row["meta"], copies, row["id"] == message_id and row["role"] == "user"),
              row["created_at"], row["embedding"])
             for row in messages],
        )
        await db.execute(
            "INSERT INTO memory_summaries (conversation_id, position, summary, typed, own)"
            " SELECT ?, position, summary, typed, own FROM memory_summaries WHERE conversation_id = ?",
            (branch_id, source["id"]))
        await _rewind_memory(db, branch_id, position, branch=True)

    return await get(db, branch_id)


# A conversation's newest summary row is where its memory has read to, and holds its summary.
async def _type_summary(db: aiosqlite.Connection, convo_id: str, summary: str,
                        was: str | None) -> None:
    """A summary a person saved, kept as theirs where the memory had read to when they typed over
    ``was``: a cut back there gives it back, and the turns a pass read since are read again."""
    async with write_transaction(db):
        row = await (await db.execute(
            "SELECT memory_position, summary FROM conversations WHERE id = ?", (convo_id,))).fetchone()
        if not row or row["summary"] == summary:
            return
        over = row["summary"] if was is None else was
        base = await (await db.execute(
            "SELECT position, typed FROM memory_summaries WHERE conversation_id = ? AND summary = ?"
            " ORDER BY position DESC LIMIT 1", (convo_id, over))).fetchone()
        newest = await (await db.execute(
            "SELECT position, typed FROM memory_summaries WHERE conversation_id = ?"
            " ORDER BY position DESC LIMIT 1", (convo_id,))).fetchone()
        # A person's summary at 0 that no pass has read past: what replaces it is theirs as well.
        theirs = newest and (newest["position"], newest["typed"]) == (0, 1)
        position = base["position"] if base else 0
        # Over a summary of turns past its row, or over one no row holds now: it may tell them too.
        ahead = base["typed"] == 2 if base else bool(over or row["summary"]) and not theirs
        await db.execute("DELETE FROM memory_summaries WHERE conversation_id = ? AND position > ?",
                         (convo_id, position))
        # A summary a person saves is theirs whole, as the update to 3.10 found those typed before.
        await db.execute(
            "INSERT OR REPLACE INTO memory_summaries (conversation_id, position, summary, typed, own)"
            " VALUES (?, ?, ?, ?, ?)", (convo_id, position, summary, 2 if ahead else 1, summary))
        await db.execute("UPDATE conversations SET summary = ?, summary_own = ?, memory_position = ?"
                         " WHERE id = ?", (summary, summary, position, convo_id))


async def remember(db: aiosqlite.Connection, convo_id: str, position: int,
                   summary: str | None) -> None:
    """What a pass wrote of the story up to ``position``. A pass that wrote no summary keeps the
    one there was, typed (1) if a person's. Does not commit: it belongs to what it records."""
    newest = await (await db.execute(
        "SELECT typed FROM memory_summaries WHERE conversation_id = ? ORDER BY position DESC LIMIT 1",
        (convo_id,))).fetchone()
    # A summary typed at 0 may tell any turn: once a pass reads past it, it is of turns past it too.
    await db.execute("UPDATE memory_summaries SET typed = 2"
                     " WHERE conversation_id = ? AND position = 0 AND typed = 1", (convo_id,))
    await db.execute(
        "INSERT OR REPLACE INTO memory_summaries (conversation_id, position, summary, typed, own)"
        " SELECT id, ?, COALESCE(?, summary), ?, summary_own FROM conversations WHERE id = ?",
        (position, summary, summary is None and bool(newest and newest["typed"]), convo_id))
    await db.execute(
        "UPDATE conversations SET memory_position = ?, summary = COALESCE(?, summary),"
        " updated_at = ? WHERE id = ?",
        (position, summary, now_iso(), convo_id))


async def _rewind_memory(db: aiosqlite.Connection, convo_id: str, cut: int,
                         branch: bool = False) -> None:
    """Take what a conversation remembers back to a story that now ends with the turn at
    ``cut``, as the last pass at or before it left it: the model's later facts go, its later
    corrections are undone, what it found out of date later is given back, and what a person
    wrote, pinned, typed or forgot stays. Does not commit."""
    await db.execute(
        "DELETE FROM memories WHERE conversation_id = ? AND source = 'auto' AND is_pinned = 0"
        " AND source_position > ?", (convo_id, cut))
    corrected = await (await db.execute(
        "SELECT id, previous_content, corrected_at, earlier_corrections FROM memories"
        " WHERE conversation_id = ? AND source = 'auto' AND is_pinned = 0 AND corrected_at > ?",
        (convo_id, cut))).fetchall()
    for fact in corrected:
        # Back past every correction made after the cut, to what it said before the first of them.
        content, earlier = fact["previous_content"], loads(fact["earlier_corrections"], [])
        while earlier and earlier[-1][0] > cut:
            content = earlier.pop()[1]
        at, previous = earlier.pop() if earlier else (None, None)
        await db.execute(
            "UPDATE memories SET content = ?, previous_content = ?, corrected_at = ?,"
            " earlier_corrections = ?, embedding = NULL WHERE id = ?",
            (content, previous, at, dumps(earlier), fact["id"]))
    # A fact kept as it is: no later cut puts back what a correction from turns now gone replaced.
    await db.execute(
        "UPDATE memories SET previous_content = NULL, corrected_at = NULL,"
        " earlier_corrections = '[]' WHERE conversation_id = ? AND corrected_at > ?",
        (convo_id, cut))
    await db.execute(
        "UPDATE memories SET outdated_at = NULL WHERE conversation_id = ? AND outdated_at > ?",
        (convo_id, cut))
    await db.execute(
        "UPDATE memories SET source_position = ? WHERE conversation_id = ? AND source_position > ?",
        (max(cut, 0), convo_id, cut))
    row = await (await db.execute(
        "SELECT memory_position, summary, summary_own FROM conversations WHERE id = ?",
        (convo_id,))).fetchone()
    passes = await (await db.execute(
        "SELECT position, summary, typed, own FROM memory_summaries WHERE conversation_id = ?"
        " ORDER BY position DESC", (convo_id,))).fetchall()
    # A branch goes back to no summary of turns past its row: they may come after its message.
    back = next((p for p in passes if p["position"] <= cut and not (branch and p["typed"] == 2)), None)
    if not branch and row["memory_position"] <= cut:  # a branch may go back past the newest row
        return
    position = back["position"] if back else 0
    await db.execute("DELETE FROM memory_summaries WHERE conversation_id = ? AND position > ?",
                     (convo_id, position if back else -1))
    # What a person wrote of the summary follows the rows as the summary does.
    if branch:  # what the memory had at the message, and nothing of what came after it
        summary, own = (back["summary"], back["own"]) if back else ("", "")
    elif passes and passes[0]["typed"]:  # what a person wrote stays theirs, part stale
        summary, own = row["summary"], row["summary_own"]
        if not back or back["summary"] != summary:  # typed over a later row: of turns past this one
            # Only removing the whole story reaches a newest row at 0: it goes back as it was.
            typed = 2 if passes[0]["position"] else passes[0]["typed"]
            await db.execute(
                "INSERT OR REPLACE INTO memory_summaries (conversation_id, position, summary, typed,"
                " own) VALUES (?, ?, ?, ?, ?)", (convo_id, position, summary, typed, own))
    elif back:
        summary, own = back["summary"], back["own"]
    elif cut + 1 <= MAX_TURNS_PER_RUN:  # the next pass reads all that is left of the story
        summary, own = "", ""
    else:  # the oldest: every pass after it read only turns the cut removes
        summary, own = passes[-1]["summary"], passes[-1]["own"]
    await db.execute("UPDATE conversations SET memory_position = ?, summary = ?, summary_own = ?"
                     " WHERE id = ?", (position, summary, own, convo_id))


async def delete_message(db: aiosqlite.Connection, message_id: str) -> bool:
    """Remove the story from this message on. The memory goes back to before it: nothing
    says what was drawn from it, or from the turns that were read with it in the story,
    and the next pass reads again those that stay."""
    message = await get_message(db, message_id)
    if not message:
        return False
    await db.execute(
        "DELETE FROM messages WHERE conversation_id = ? AND position >= ?",
        (message["conversation_id"], message["position"]),
    )
    await _rewind_memory(db, message["conversation_id"], message["position"] - 1)
    await db.commit()
    return True


async def set_message_embedding(db: aiosqlite.Connection, message_id: str, blob: bytes) -> bool:
    """Store a message's vector. Whether the message is still there."""
    cursor = await db.execute("UPDATE messages SET embedding = ? WHERE id = ?", (blob, message_id))
    await db.commit()
    return cursor.rowcount > 0


async def list_message_embeddings(db: aiosqlite.Connection, convo_id: str) -> dict[str, bytes]:
    """{message_id: blob} for this conversation's messages that carry a vector."""
    rows = await (await db.execute(
        "SELECT id, embedding FROM messages"
        " WHERE conversation_id = ? AND embedding IS NOT NULL",
        (convo_id,))).fetchall()
    return {r["id"]: r["embedding"] for r in rows}


async def list_messages_missing_embeddings(db: aiosqlite.Connection) -> list[dict]:
    """Messages with no vector yet (for fill_vectors). Carries variants/active_index
    so the caller can embed the ACTIVE content."""
    rows = await (await db.execute(
        "SELECT id, variants, active_index FROM messages WHERE embedding IS NULL")).fetchall()
    out = []
    for r in rows:
        out.append({"id": r["id"], "variants": _versions(r["variants"]),
                    "active_index": r["active_index"] or 0})
    return out
