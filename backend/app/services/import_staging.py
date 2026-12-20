"""Importing an export of the browser edition (docs/EXPORT-FORMAT.md): its second step, between the
reading of the files (importer.py) and the writing. Everything the import will write is made ready
beside the database, which is read and never written: what each thing is called here, what comes and
what has come already, and the preview a person reads before they say yes.

``prepare`` leaves two things. In the import's own folder, ``staged.db``:

- the tables of ``FILLED``, with the database's own columns, holding what is to be added and nothing
  else, in the order of their rowids. A column nothing fills has the database's default;
- ``imported_ids``, the rows to put in the table of that name, in place of those of the same things;
- ``relied``, what is here already and that a conversation which comes is tied to: ``kind`` (a
  ``character``, a ``persona``, a ``way``, or a ``built_in`` way), ``id``, and for a built-in way the
  ``fields`` it was read to play. Gone by the time of the writing, the conversation would be tied to
  nothing;
- ``files``, the names of the pictures it put in the ``media`` folder.

And those pictures, which nothing of the database names yet: ``undo`` takes them back by that list. It
is written to the disk before the first of them is put there, so that a stop at any moment leaves
none that nothing tells of. An import that is written calls ``clear`` instead. The files of the export
are needed no more.

All of this computes and waits for the disk: it runs in a thread (``asyncio.to_thread``), and ends
with ``Stopped`` when the reading's ``stop`` is set. Whatever ends it before its end is undone.
"""

import contextlib
import errno
import logging
import shutil
import sqlite3
from collections.abc import Iterable, Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from ..config import data_dir, db_path, media_dir
from ..db import BUSY_TIMEOUT_S
from ..errors import IMPORT_DAMAGED, AppError
from ..models import export_format as ex
from ..prompting import ways
from ..prompting.text import text_of
from ..repositories import characters as characters_repo
from ..repositories import lore as lore_repo
from ..repositories import settings as settings_repo
from ..repositories import ways as ways_repo
from ..repositories.base import dumps, loads, loads_object, new_id
from ..repositories.memories import IN_FORCE
from . import media
from .disk_room import Room, no_room
from .importer import ExportReading, Stopped, image_bytes, shown

logger = logging.getLogger(__name__)

STAGED = "staged.db"

# What an import writes, in the order the foreign keys ask for, and the columns it fills.
FILLED: dict[str, tuple[str, ...]] = {
    "characters": ("id", *characters_repo.COLUMNS, "is_favorite", "avatar_path", "created_at",
                   "updated_at"),
    "character_cards": characters_repo.FILE_COLUMNS,
    "lore_entries": lore_repo.COLUMNS,
    "personas": ("id", "name", "description", "avatar_path", "created_at", "updated_at"),
    "conversations": (
        "id", "character_id", "persona_id", "title", "author_note", "forked_from", "wallpaper_path",
        "wallpaper_opacity", "backdrop", "backdrop_strength", "play_style", "play_overrides",
        "memory_position", "summary", "summary_own", "created_at", "updated_at", "drawn_as"),
    "messages": ("id", "conversation_id", "role", "position", "variants", "active_index", "meta",
                 "created_at"),
    "memories": (
        "id", "conversation_id", "content", "source_position", "is_pinned", "source", "created_at",
        "previous_content", "corrected_at", "outdated_at", "forgotten_at", "earlier_corrections"),
    "memory_summaries": ("conversation_id", "position", "summary", "typed", "own"),
}
# The columns it leaves at the database's own default.
AT_DEFAULT: dict[str, tuple[str, ...]] = {
    # Made by the page from the portrait, and worked out when the cards are listed.
    "characters": ("avatar_thumb_path", "avatar_backdrop_path", "excerpt", "excerpt_rule"),
    # Decided as the import is written, by whether there is a persona here then.
    "personas": ("is_default",),
    # The default AI answers; no AI was lost here; counted by the triggers of the messages.
    "conversations": ("connection_id", "model_id", "model_lost", "revision"),
    # Worked out once the import is written.
    "messages": ("embedding",),
    "memories": ("embedding",),
}

# The name of a built-in way that comes as one of the person's own, when the page gives none. The
# interface calls the browser edition by the name of its platform.
_NAMES = {"light": "Light (Anna)", "balanced": "Balanced (Anna)", "immersive": "Immersive (Anna)",
          "maximum": "Maximum (Anna)"}
# How long the name of a way is at the most, as its request has it (WayCopyIn).
_WAY_NAME_MAX = 60
# How many things of a kind the preview names: past these, how many there are says enough, and the
# answer a page asks for again and again stays small.
NAMED_MAX = 20

# What a message or a fact takes in the indexes of the database, which the staged tables do not have:
# 95 bytes as measured on 300,000 messages of one word.
_INDEXED = 128
# What is noted of a thing or of a summary once all are read, at the most: its ids, its print and the
# indexes it is found by. The line it came as may be shorter.
_NOTED = 384
# The least a file takes on a disk, however small it is.
_BLOCK = 4096
# How many steps of SQLite go by between two looks at whether the import was given up.
_STEPS = 20_000

# What the lines name, until all of them are read. `fate`: "new", "copy" (what came before is here and
# is no longer the same) or "same", which does not come. `here`: its id in this database, then.
_WORKING = """
CREATE TABLE items (
  kind TEXT, source_id TEXT, new_id TEXT, print TEXT, fate TEXT, here TEXT, name TEXT,
  character TEXT, last INTEGER NOT NULL DEFAULT 0, incomplete INTEGER, versions_lost INTEGER,
  PRIMARY KEY (kind, source_id));
CREATE TABLE known (
  kind TEXT, source_id TEXT, local_id TEXT, print TEXT, there INTEGER, PRIMARY KEY (kind, source_id));
CREATE TABLE facts (
  conversation_id TEXT, source_id TEXT, new_id TEXT,
  PRIMARY KEY (conversation_id, source_id)) WITHOUT ROWID;
CREATE TABLE naming (
  conversation_id TEXT, message INTEGER, PRIMARY KEY (conversation_id, message)) WITHOUT ROWID;
CREATE TABLE played (source_id TEXT PRIMARY KEY, here TEXT);
CREATE TABLE pictures (id TEXT PRIMARY KEY, extension TEXT, size INTEGER, name TEXT);
CREATE TABLE relied (kind TEXT, id TEXT, fields TEXT, PRIMARY KEY (kind, id));
CREATE TABLE files (name TEXT PRIMARY KEY);
"""
# What a conversation is tied to, and where it says so.
_TIES = (("character", "character_id"), ("persona", "persona_id"))
_KNOWN = """
SELECT kind, source_id, local_id, print, CASE kind
  WHEN 'character' THEN EXISTS (SELECT 1 FROM characters WHERE id = local_id)
  WHEN 'persona' THEN EXISTS (SELECT 1 FROM personas WHERE id = local_id)
  WHEN 'conversation' THEN EXISTS (SELECT 1 FROM conversations WHERE id = local_id) END
FROM imported_ids WHERE store_id = ?
"""


@dataclass(frozen=True)
class Prepared:
    """What ``staged.db`` does not hold of an import that is ready: what goes into the settings, which
    are read again as it is written, and what it is told by."""

    folder: Path
    export_id: str
    store_id: str
    exported_at: str
    # What a page shows before the import is confirmed, and nothing else: plain JSON.
    preview: dict[str, Any]
    # The ways to add to those of the person's own, as the settings hold one.
    ways: list[dict[str, Any]]
    # Those of the export, and the persona that comes to be marked, when the preview says they are taken:
    # there were none here. Taken if there are still none when it is written. Else "" and None.
    global_instructions: str
    default_persona: str | None
    # What writing it takes on the disk, the copy of the database made before it included:
    # Room(data_dir()).last(owed) refuses it while nothing is written.
    owed: int


def prepare(reading: ExportReading, folder: Path, labels: dict[str, str] | None = None) -> Prepared:
    """Makes an import ready in its own ``folder``, from a reading nobody went through yet. ``labels``:
    by the id of a built-in way, the whole name it takes, in the page's language, when it comes as one
    of the person's own."""
    try:
        with refusals(), contextlib.closing(
                sqlite3.connect(folder / STAGED, isolation_level=None)) as db:
            return _Staging(reading, folder, db).prepared(labels or {})
    except BaseException:
        undo(folder)
        raise


def undo(folder: Path) -> bool:
    """Takes back all that an import which was not written left: its pictures, then its folder. Once or
    again, at any moment of it, the next start of the server included. Never after it is written: its
    pictures are then those of the database. Whether all of it is gone: what another program holds
    stays for the next time, with the list of its pictures."""
    try:
        for name in _files(folder):
            media.discard(name)
    except (OSError, sqlite3.Error) as error:
        logger.warning("the pictures of an import that ended could not all be removed: %s",
                       type(error).__name__)
        return False
    return clear(folder)


def clear(folder: Path) -> bool:
    """Removes the folder of an import, and leaves its pictures."""
    try:
        shutil.rmtree(folder)
    except FileNotFoundError:
        pass
    except OSError as error:
        logger.warning("the folder of an import that ended could not be removed: %s",
                       type(error).__name__)
        return False
    return True


def _files(folder: Path) -> list[str]:
    """The pictures ``staged.db`` lists: none when it is not there, or was left before it was whole, as
    it is whole before the first of them is put in its place. One that cannot be read for now, held by
    another program, may list some, and raises what SQLite says of it."""
    if not _size_of(folder / STAGED):
        return []
    try:
        with contextlib.closing(sqlite3.connect(folder / STAGED)) as db:
            if not db.execute("SELECT 1 FROM sqlite_master WHERE name = 'files'").fetchone():
                return []
            return [name for name, in db.execute("SELECT name FROM files")]
    except sqlite3.DatabaseError as error:
        if getattr(error, "sqlite_errorcode", 0) & 0xFF in (sqlite3.SQLITE_NOTADB, sqlite3.SQLITE_CORRUPT):
            return []
        raise


# More than SQLite stores in one value, or than Python hands it.
_TOO_LARGE = (sqlite3.DataError, OverflowError)


@contextlib.contextmanager
def refusals() -> Iterator[None]:
    """What SQLite and the disk refuse, by the name a person is told."""
    try:
        yield
    except _TOO_LARGE:
        raise AppError("This export is damaged.", kind=IMPORT_DAMAGED) from None
    except sqlite3.OperationalError as error:
        # Python raises some of them itself, with no code of SQLite's.
        code = getattr(error, "sqlite_errorcode", None)
        if code == sqlite3.SQLITE_FULL:
            raise no_room() from None
        if code == sqlite3.SQLITE_INTERRUPT:
            raise Stopped from None
        raise
    except OSError as error:
        if error.errno in (errno.ENOSPC, errno.EDQUOT):
            raise no_room() from None
        raise


@contextlib.contextmanager
def home() -> Iterator[sqlite3.Connection]:
    """The person's database as it is at one moment, on a connection that cannot write to it. Not to be
    held for long: the journal of what they write meanwhile grows until it is let go."""
    with contextlib.closing(
            sqlite3.connect(db_path(), timeout=BUSY_TIMEOUT_S, isolation_level=None)) as db:
        db.execute("PRAGMA query_only = ON")
        if hasattr(db, "setconfig"):  # Python 3.12
            # The last connection to close writes the journal into the database, and has every other wait:
            # that is left to the person's own.
            db.setconfig(sqlite3.SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE)
        db.execute("BEGIN")
        yield db


class _Story:
    """What is known of a conversation until its last line has come, which nothing announces."""

    __slots__ = ("id", "last", "print")

    def __init__(self) -> None:
        self.id, self.print, self.last = new_id(), ex.Print(), 0


def _fields(way: dict) -> dict:
    return {name: way[name] for name in ways.FIELDS}


class _Staging:
    def __init__(self, reading: ExportReading, folder: Path, db: sqlite3.Connection) -> None:
        self.reading, self.folder, self.db = reading, folder, db
        self.pictures = folder / "media"
        self.stories: dict[str, _Story] = {}
        self.settings: ex.SettingsLine | None = None

    def prepared(self, labels: dict[str, str]) -> Prepared:
        self._open()
        longest = 0
        with contextlib.closing(self.reading.lines()) as lines:
            for line, held in lines:
                longest = max(longest, self.reading.size)
                self.room.take(max(self.reading.size, _BLOCK if line.kind == "image" else 0))
                try:
                    getattr(self, f"_{line.kind}")(line, held)
                except _TOO_LARGE:
                    raise self.reading.unkept(held) from None
        self.header = self.reading.header
        # A row that changes is written again beside itself, before its place is free for the next:
        # that much is left for it until the last of them is.
        self.room.owed += longest
        self.room.take(_NOTED * sum(map(self._count, ("items", "memory_summaries", "pictures"))))
        self._know()
        self._choose()
        self._play(labels)
        self._tie()
        self._bound()
        self._name_facts()
        self._name_pictures()
        self._note_what_comes()
        theirs, preview = self.settings, self._preview()
        taken = preview["settings_taken"]
        instructions = theirs.global_instructions if "global_instructions" in taken else ""
        prepared = Prepared(
            folder=self.folder, export_id=self.header.export, store_id=self.header.store,
            exported_at=self.header.created_at, preview=preview, ways=self.ways,
            global_instructions=instructions,
            default_persona=self._arriving("persona", theirs.default_persona)
            if "default_persona" in taken else None, owed=self._owed(instructions))
        self.room.last(prepared.owed)
        self._place_pictures()
        return prepared

    # --- As the lines are read.

    def _open(self) -> None:
        self.pictures.mkdir(parents=True, exist_ok=True)
        # It is made anew each time, and only its list of pictures must outlive a stop.
        self.db.execute("PRAGMA journal_mode = OFF").fetchall()
        self.db.execute("PRAGMA synchronous = OFF")
        self.db.set_progress_handler(self.reading.stop.is_set, _STEPS)
        self.db.executescript(_WORKING)
        self.db.execute("BEGIN")
        with home() as here:
            for table in (*FILLED, "imported_ids"):
                columns = here.execute("SELECT name, type, dflt_value FROM pragma_table_info(?)", (table,))
                self.db.execute(f"CREATE TABLE {table} (" + ", ".join(
                    f'"{name}" {kind}' + (f" DEFAULT ({default})" if default is not None else "")
                    for name, kind, default in columns) + ")")
        # The database is copied before an import is written.
        self.room = Room(data_dir(), owed=size_of_home())

    def _put(self, table: str, row: dict) -> int:
        columns = FILLED[table]
        return self.db.execute(
            f"INSERT INTO {table} ({', '.join(columns)}) VALUES ({', '.join('?' * len(columns))})",
            [row[name] for name in columns]).lastrowid

    def _item(self, kind: str, source_id: str, **more) -> str:
        """Takes note of a thing of the file. Gives the id it has if it comes."""
        row = {"kind": kind, "source_id": source_id, "new_id": new_id(), **more}
        self.db.execute(f"INSERT INTO items ({', '.join(row)}) VALUES ({', '.join('?' * len(row))})",
                        [*row.values()])
        return row["new_id"]

    def _settings(self, line: ex.SettingsLine, held: dict) -> None:
        self.settings = line
        for way in held["play_styles"]["custom"]:
            self._item("way", way["id"], print=ex.print_of([way]))

    def _image(self, line: ex.ImageLine, held: dict) -> None:
        data, extension = image_bytes(line), media.ALLOWED_IMAGE_TYPES[line.type]
        (self.pictures / f"{line.id}{extension}").write_bytes(data)
        self.db.execute("INSERT INTO pictures (id, extension, size) VALUES (?, ?, ?)",
                        (line.id, extension, len(data)))

    def _persona(self, line: ex.PersonaLine, held: dict) -> None:
        self._put("personas", {
            "id": self._item("persona", line.id, print=ex.print_of([held])), "name": line.name,
            "description": line.description, "avatar_path": line.avatar, "created_at": line.created_at,
            "updated_at": line.updated_at})

    def _character(self, line: ex.CharacterLine, held: dict) -> None:
        made = self._item("character", line.id, print=ex.print_of([held]), name=shown(line.name),
                          incomplete=line.incomplete)
        fields = {**line.model_dump(exclude={"card"}), "kind": line.card_kind}
        self._put("characters", {
            **characters_repo.card_row(fields), "id": made, "is_favorite": int(line.is_favorite),
            "avatar_path": line.avatar, "created_at": line.created_at, "updated_at": line.updated_at})
        for entry in lore_repo.rows_of(made, fields["lore_entries"]):
            self._put("lore_entries", entry)
        if line.card:
            self._put("character_cards",
                      characters_repo.file_row(made, line.card.model_dump(), line.card.read_at))

    def _story(self, source_id: str) -> _Story:
        """The conversation a line is of, which may come after it."""
        if source_id not in self.stories:
            self.stories[source_id] = _Story()
        return self.stories[source_id]

    def _conversation(self, line: ex.ConversationLine, held: dict) -> None:
        story = self._story(line.id)
        story.print.add(held)
        self._item("conversation", line.id, new_id=story.id, name=shown(line.title),
                   character=line.character, incomplete=line.incomplete, versions_lost=line.versions_lost)
        adjusted = line.play_overrides.model_dump() if line.play_overrides else {}
        # A field with no value says what the one left out does: the way's own.
        adjusted = {name: value for name, value in adjusted.items() if value is not None}
        self._put("conversations", {
            # What it names is still called as in the file, until everything that comes is known.
            "id": story.id, "character_id": line.character, "persona_id": line.persona,
            "forked_from": line.forked_from, "wallpaper_path": line.wallpaper or "",
            "play_style": line.play_style, "play_overrides": dumps(adjusted) if adjusted else None,
            "title": line.title, "author_note": line.author_note,
            "wallpaper_opacity": line.wallpaper_opacity, "backdrop": line.backdrop,
            "backdrop_strength": line.backdrop_strength, "memory_position": line.memory.position,
            "summary": line.memory.summary, "summary_own": line.memory.summary_own,
            "created_at": line.created_at, "updated_at": line.updated_at, "drawn_as": line.id})

    def _message(self, line: ex.MessageLine, held: dict) -> None:
        story = self._story(line.conversation)
        story.print.add(held)
        story.last = max(story.last, line.position)
        # What a page called it as it sent it.
        meta = {name: value for name, value in line.meta.items() if name != "client_id"}
        # It still waits for its reply. Why none came was of a model that answers nobody here, whose words,
        # such as a want of credit, would be read as those of the person's own.
        why = meta.get("unanswered")
        if isinstance(why, dict) and why.get("kind") != "branch_end":
            meta["unanswered"] = True
        message = self._put("messages", {
            "id": new_id(), "conversation_id": story.id, "role": line.role, "position": line.position,
            "variants": dumps(line.variants), "active_index": line.active_index, "meta": dumps(meta),
            "created_at": line.created_at})
        if _facts_named(meta):
            self.db.execute("INSERT INTO naming (conversation_id, message) VALUES (?, ?)",
                            (story.id, message))

    def _fact(self, line: ex.FactLine, held: dict) -> None:
        story, made = self._story(line.conversation), new_id()
        story.print.add(held)
        self.db.execute("INSERT INTO facts (conversation_id, source_id, new_id) VALUES (?, ?, ?)",
                        (story.id, line.id, made))
        self._put("memories", {
            "id": made, "conversation_id": story.id, "content": line.content,
            "source_position": line.source_position, "is_pinned": int(line.is_pinned),
            "source": line.source, "created_at": line.created_at, "corrected_at": line.corrected_at,
            "previous_content": line.previous_content, "outdated_at": line.outdated_at,
            "forgotten_at": line.forgotten_at,
            "earlier_corrections": dumps(line.earlier_corrections)})

    def _summary(self, line: ex.SummaryLine, held: dict) -> None:
        story = self._story(line.conversation)
        story.print.add(held)
        self._put("memory_summaries", {"conversation_id": story.id, "position": line.position,
                                       "summary": line.summary, "typed": line.typed, "own": line.own})

    # --- Once they are all read: what comes, and what it is tied to.

    def _know(self) -> None:
        """What has come from this storage before, and what is here, at one moment of the database."""
        self.db.executemany(
            "UPDATE items SET print = ?, last = ? WHERE kind = 'conversation' AND source_id = ?",
            ((str(story.print), story.last, source) for source, story in self.stories.items()))
        self.db.execute("CREATE UNIQUE INDEX items_new ON items(new_id)")
        self.db.execute("CREATE INDEX summaries_of ON memory_summaries(conversation_id, position)")
        with home() as here:
            # No more than these take in the database, and the room of its copy is left.
            self.db.executemany("INSERT INTO known VALUES (?, ?, ?, ?, ?)",
                                here.execute(_KNOWN, (self.header.store,)))
            self.settings_here = settings_repo.from_rows(here.execute(settings_repo.STORED))
            self.any_persona = bool(here.execute("SELECT EXISTS (SELECT 1 FROM personas)").fetchone()[0])
            # The one a conversation with none is played as: personas.get_default.
            self.marked = here.execute(
                "SELECT id, name FROM personas WHERE is_default = 1 ORDER BY created_at LIMIT 1").fetchone()
            self.last_import = here.execute(
                "SELECT exported_at, imported_at, counts FROM imports WHERE store_id = ?"
                " ORDER BY imported_at DESC, rowid DESC LIMIT 1", (self.header.store,)).fetchone()
        for way in ways_repo.every(self.settings_here):
            self.db.execute("UPDATE known SET there = 1 WHERE kind = 'way' AND local_id = ?", (way["id"],))

    def _choose(self) -> None:
        """What comes: what is new or has changed, and what a conversation that comes is tied to and
        that was deleted here since. The rest leaves the staged tables."""
        self._decide("TRUE")
        self._leave_out("conversation", conversations="id", messages="conversation_id",
                        memories="conversation_id", memory_summaries="conversation_id")
        # Named from here on by the id each thing has if it comes: one of the file may be of any length.
        # With no persona of its own, a conversation played the default one of its edition. Left at none,
        # it would play the one marked here. With no default there, that is all that is left to it, and
        # the preview says so.
        named = "(SELECT new_id FROM items WHERE kind = '{}' AND source_id = {})"
        self.db.execute(
            f"UPDATE conversations SET character_id = {named.format('character', 'character_id')},"
            f" persona_id = COALESCE({named.format('persona', 'persona_id')}, ?)",
            (self._id_if_it_comes("persona", self.settings.default_persona),))
        for kind, column in _TIES:
            self._come_again(kind, f"new_id IN (SELECT {column} FROM conversations)")
        self._leave_out("character", characters="id", character_cards="character_id",
                        lore_entries="character_id")
        self._leave_out("persona", personas="id")

    def _come_again(self, kind: str, which: str, *given: str) -> None:
        """What a conversation that comes is tied to, has not changed, and is here no more."""
        self.db.execute(
            f"UPDATE items SET fate = 'new', here = new_id WHERE fate = 'same' AND {which} AND kind = ?"
            " AND NOT EXISTS (SELECT 1 FROM known WHERE known.kind = items.kind"
            " AND known.source_id = items.source_id AND known.there)", (*given, kind))

    def _decide(self, which: str, *given: str) -> None:
        """Whether each of these things comes, by what came before."""
        of = "FROM known WHERE known.kind = items.kind AND known.source_id = items.source_id"
        self.db.execute(
            "UPDATE items SET fate = COALESCE((SELECT CASE WHEN known.print = items.print THEN 'same'"
            f" WHEN known.there THEN 'copy' ELSE 'new' END {of}), 'new') WHERE {which}", given)
        self.db.execute(f"UPDATE items SET here = CASE fate WHEN 'same' THEN (SELECT local_id {of})"
                        f" ELSE new_id END WHERE {which}", given)

    def _leave_out(self, kind: str, **tables: str) -> None:
        for table, column in tables.items():
            self.db.execute(f"DELETE FROM {table} WHERE {column} IN"
                            " (SELECT new_id FROM items WHERE kind = ? AND fate = 'same')", (kind,))

    def _play(self, labels: dict[str, str]) -> None:
        """Each conversation plays here what it played there. One whose way is gone played the way the
        edition offered, then Balanced; a built-in way that plays otherwise here comes as one of the
        person's own, under a name that says where it is from."""
        styles = self.settings.play_styles.model_dump()
        as_own: dict[str, dict] = {}
        for source, in self.db.execute("SELECT DISTINCT play_style FROM conversations"):
            self.room.take(2 * len(source))
            way = ways.way_of(styles, source, self.settings.default_play_style)
            if way["built_in"] and self._plays_alike(way):
                self.db.execute("INSERT OR IGNORE INTO relied VALUES ('built_in', ?, ?)",
                                (way["id"], dumps(_fields(way))))
                here = way["id"]
            else:
                if way["built_in"] and way["id"] not in as_own:
                    as_own[way["id"]] = {**way, "name": _own_name(labels.get(way["id"]), way["id"])}
                    self._item("way", way["id"], print=_built_in_print(way))
                    self._decide("kind = 'way' AND source_id = ?", way["id"])
                here = self._own_way(way["id"])
            self.db.execute("INSERT INTO played (source_id, here) VALUES (?, ?)", (source, here))
        self.db.execute("UPDATE conversations SET play_style ="
                        " (SELECT here FROM played WHERE played.source_id = conversations.play_style)")
        coming = dict(self.db.execute(
            "SELECT source_id, new_id FROM items WHERE kind = 'way' AND fate <> 'same'"))
        self.ways = [{"id": coming[way["id"]], "name": way["name"], **_fields(way)}
                     for way in (*styles["custom"], *as_own.values()) if way["id"] in coming]

    def _own_way(self, way_id: str) -> str:
        """The way of the person's own that a conversation plays: the one that came, or the one that comes,
        again when it was deleted here since."""
        here, fate, there = self.db.execute(
            "SELECT here, fate, (SELECT there FROM known WHERE known.kind = 'way'"
            " AND known.source_id = items.source_id) FROM items WHERE kind = 'way' AND source_id = ?",
            (way_id,)).fetchone()
        if fate == "same" and there:
            self.db.execute("INSERT OR IGNORE INTO relied (kind, id) VALUES ('way', ?)", (here,))
        elif fate == "same":
            self._come_again("way", "source_id = ?", way_id)
            here = self._arriving("way", way_id)
        return here

    def _plays_alike(self, way: dict) -> bool:
        return _fields(way) == _fields(ways.way_of(self.settings_here["play_styles"], way["id"], None))

    def _tie(self) -> None:
        """What a conversation names, by what it is called here."""
        for kind, column in _TIES:
            self.db.execute(f"UPDATE conversations SET {column} = (SELECT here FROM items"
                            f" WHERE new_id = conversations.{column}) WHERE {column} IS NOT NULL")
            self.db.execute(
                "INSERT INTO relied (kind, id) SELECT kind, here FROM items WHERE kind = ?"
                f" AND fate = 'same' AND here IN (SELECT {column} FROM conversations)", (kind,))
        # One that neither comes nor came keeps the id it was written with: the conversation is a branch
        # all the same. One that says it is a branch of itself is a branch of nothing.
        origin = "WHERE kind = 'conversation' AND source_id = conversations.forked_from"
        self.db.execute(
            f"UPDATE conversations SET forked_from = COALESCE((SELECT here FROM items {origin}),"
            f" (SELECT local_id FROM known {origin}), forked_from) WHERE forked_from IS NOT NULL")
        self.db.execute("UPDATE conversations SET forked_from = NULL WHERE forked_from = id")

    def _bound(self) -> None:
        """A memory that names messages past the last one, as of a story whose end was lost, is brought
        back to it, with every fact: left there, it would never read the next messages, and what it
        holds would pass for what they say. Gaps stay: everything here reads the positions there are."""
        self.db.execute(
            "UPDATE conversations SET memory_position = MIN(memory_position, items.last) FROM items"
            " WHERE items.new_id = conversations.id AND memory_position > items.last")
        self.db.execute(
            "UPDATE memories SET source_position = MIN(source_position, items.last),"
            " corrected_at = MIN(corrected_at, items.last), outdated_at = MIN(outdated_at, items.last)"
            " FROM items WHERE items.new_id = memories.conversation_id AND items.last"
            " < MAX(source_position, COALESCE(corrected_at, 0), COALESCE(outdated_at, 0))")
        for fact, last, corrections in self.db.execute(
                "SELECT memories.rowid, items.last, earlier_corrections FROM memories"
                " JOIN items ON items.new_id = memories.conversation_id WHERE earlier_corrections <> '[]'"):
            earlier = [[min(at, last), said] for at, said in loads(corrections, [])]
            if dumps(earlier) != corrections:
                self.db.execute("UPDATE memories SET earlier_corrections = ? WHERE rowid = ?",
                                (dumps(earlier), fact))
        # The newest of the summaries past the end takes the place of the last message. What a person
        # wrote there may tell of what is lost, as after a cut (conversations._rewind_memory).
        of = "memory_summaries WHERE conversation_id = "
        for conversation, last, newest in self.db.execute(
                f"SELECT new_id, last, (SELECT MAX(position) FROM {of} new_id) AS newest FROM items"
                " WHERE kind = 'conversation' AND fate <> 'same' AND newest > last"):
            self.db.execute(f"DELETE FROM {of} ? AND position >= ? AND position < ?",
                            (conversation, last, newest))
            self.db.execute(
                "UPDATE memory_summaries SET position = ?, typed = CASE typed WHEN 1 THEN 2 ELSE typed END"
                " WHERE conversation_id = ? AND position = ?", (last, conversation, newest))
        # The newest summary is where the memory has read to, and everything that cuts a story counts
        # on it: one that was lost is written again from the conversation, which holds it too.
        lost = ("conversations WHERE (memory_position > 0 OR summary <> '') AND NOT EXISTS"
                f" (SELECT 1 FROM {of} conversations.id AND position >= memory_position)")
        self.room.take(self._weight("summary", lost) + self._weight("summary_own", lost))
        self.db.execute(
            "INSERT INTO memory_summaries (conversation_id, position, summary, typed, own)"
            " SELECT id, memory_position, summary, summary_own <> '' AND summary_own = summary,"
            f" summary_own FROM {lost}")

    def _name_facts(self) -> None:
        """A reply names the facts it was sent with by their new ids, and one that is not there, no more.
        They come after the messages, so this waits for the last line, and goes by one conversation after
        another, however their messages came: the facts of one are read once, and are all that is held."""
        of, names = None, {}
        for conversation, message, held in self.db.execute(
                "SELECT naming.conversation_id, message, meta FROM naming"
                " JOIN messages ON messages.rowid = message ORDER BY naming.conversation_id, message"):
            if conversation != of:
                of, names = conversation, dict(self.db.execute(
                    "SELECT source_id, new_id FROM facts WHERE conversation_id = ?", (conversation,)))
            meta = loads_object(held)
            meta["context"]["fact_ids"] = [names[name] for name in _facts_named(meta)
                                           if isinstance(name, str) and name in names]
            # Longer than it was, by as much as there are names and as they were short.
            named = dumps(meta)
            self.room.take(len(named))
            self.db.execute("UPDATE messages SET meta = ? WHERE rowid = ?", (named, message))

    def _note_what_comes(self) -> None:
        """What is remembered of this import, for the next one of the same storage."""
        store, coming = self.header.store, "items WHERE fate <> 'same'"
        self.room.take(self._weight("source_id", coming) + len(store) * self._count(coming))
        self.db.execute("INSERT INTO imported_ids (store_id, kind, source_id, local_id, print)"
                        f" SELECT ?, kind, source_id, new_id, print FROM {coming}", (store,))

    # --- The pictures.

    # Where a picture is shown, and what there is where none is.
    _SHOWN = (("characters", "avatar_path", None), ("personas", "avatar_path", None),
              ("conversations", "wallpaper_path", ""))

    def _name_pictures(self) -> None:
        """A name for each picture that something which comes shows, and none for the rest. One that is
        not in the file is none, and the conversation that showed it goes back to the portrait, as
        when a picture is removed (backdrop.CLEARED)."""
        showing = " UNION ".join(f"SELECT {column} FROM {table}" for table, column, _ in self._SHOWN)
        self.db.executemany(
            "UPDATE pictures SET name = ? WHERE id = ?",
            ((f"{new_id()}{extension}", picture) for picture, extension in
             self.db.execute(f"SELECT id, extension FROM pictures WHERE id IN ({showing})")))
        self.images_missing = 0
        for table, column, none in self._SHOWN:
            self.images_missing += self._count(
                f"{table} WHERE {column} <> '' AND {column} NOT IN (SELECT id FROM pictures)")
            self.db.execute(f"UPDATE {table} SET {column} = COALESCE((SELECT name FROM pictures"
                            f" WHERE pictures.id = {table}.{column}), ?) WHERE {column} <> ''", (none,))
        self.db.execute("UPDATE conversations SET backdrop = 'auto', backdrop_strength = NULL"
                        " WHERE backdrop = 'image' AND wallpaper_path = ''")

    def _place_pictures(self) -> None:
        self.db.execute("COMMIT")
        # The list is on the disk before the first of them is moved, whatever stops the computer after.
        self.db.execute("PRAGMA synchronous = FULL")
        self.db.execute("INSERT INTO files (name) SELECT name FROM pictures WHERE name IS NOT NULL")
        to = media_dir()
        for picture, extension, name in self.db.execute(
                "SELECT id, extension, name FROM pictures WHERE name IS NOT NULL"):
            self.reading.go_on()
            # Moved, or copied where the person keeps their pictures on another disk.
            shutil.move(self.pictures / f"{picture}{extension}", to / name)
        shutil.rmtree(self.pictures, ignore_errors=True)

    # --- What is said of it.

    def _id_if_it_comes(self, kind: str, source_id: str | None) -> str | None:
        row = self.db.execute("SELECT new_id FROM items WHERE kind = ? AND source_id = ?",
                              (kind, source_id)).fetchone()
        return row and row[0]

    def _arriving(self, kind: str, source_id: str | None) -> str | None:
        """The id it comes under, when it comes."""
        row = self.db.execute(
            "SELECT new_id FROM items WHERE kind = ? AND source_id = ? AND fate <> 'same'",
            (kind, source_id)).fetchone()
        return row and row[0]

    def _count(self, sql: str) -> int:
        return self.db.execute(f"SELECT COUNT(*) FROM {sql}").fetchone()[0]

    def _weight(self, column: str, sql: str) -> int:
        """How many bytes the texts of a column have, all together."""
        # As a blob: the length of a text stops at the first NUL it holds.
        return self.db.execute(
            f"SELECT COALESCE(SUM(LENGTH(CAST({column} AS BLOB))), 0) FROM {sql}").fetchone()[0]

    def _preview(self) -> dict[str, Any]:
        """What a page says before anything is written: numbers, dates and names, never sentences."""
        def of(kind: str) -> dict[str, int]:
            fates = dict(self.db.execute(
                "SELECT fate, COUNT(*) FROM items WHERE kind = ? GROUP BY fate", (kind,)))
            return {name: fates.get(fate, 0)
                    for name, fate in (("new", "new"), ("same", "same"), ("copies", "copy"))}

        with_none = self._count("conversations WHERE persona_id IS NULL") if self.marked else 0
        kept, taken = self._settings_kept()
        return {
            "exported_at": self.header.created_at,
            "last_import": self.last_import and {
                "exported_at": self.last_import[0], "imported_at": self.last_import[1],
                "counts": loads_object(self.last_import[2])},
            "characters": of("character"), "personas": of("persona"),
            "conversations": of("conversation"), "ways": of("way"),
            # A fact set aside is in no list here, and none a person would count.
            "messages": self._count("messages"), "facts": self._count(f"memories WHERE {IN_FORCE}"),
            "images": self._count("pictures WHERE name IS NOT NULL"),
            "images_missing": self.images_missing,
            "incomplete": {"characters": self._incomplete("character"),
                           "conversations": self._incomplete("conversation")},
            "played_as": {"persona": shown(self.marked[1]) or "",
                          "conversations": with_none} if with_none else None,
            "settings_kept": kept, "settings_taken": taken,
            "bytes": self._content() + self.db.execute(
                "SELECT COALESCE(SUM(size), 0) FROM pictures WHERE name IS NOT NULL").fetchone()[0],
        }

    def _incomplete(self, kind: str) -> dict[str, Any]:
        """What the export said had pieces missing, by the names a person knows them by: a conversation
        by its title and its character, as the browser edition starts them all with no title."""
        where = f"items WHERE kind = '{kind}' AND fate <> 'same' AND (incomplete OR versions_lost)"
        named = []
        for name, character, versions_lost in self.db.execute(
                "SELECT name, (SELECT name FROM items AS its WHERE its.kind = 'character'"
                f" AND its.source_id = items.character), versions_lost FROM {where}"
                " ORDER BY rowid LIMIT ?", (NAMED_MAX,)):
            named.append({"name": name or ""})
            if kind == "conversation":
                named[-1] |= {"character": character or "", "versions_lost": bool(versions_lost)}
        return {"count": self._count(where), "named": named}

    def _settings_kept(self) -> tuple[dict[str, int], dict[str, int]]:
        """The settings of the export that are not taken, as those here stay, and the two that are, where
        there was nothing: how many of each, and only those there are."""
        theirs, here = self.settings, self.settings_here
        instructions = str(here["global_instructions"] or "").strip()
        styles = theirs.play_styles.model_dump()
        offered = ways.way_of(styles, None, theirs.default_play_style)
        offered_here = ways.way_of(here["play_styles"], None, here["default_play_style"])
        persona = self.db.execute(
            "SELECT here, fate FROM items WHERE kind = 'persona' AND source_id = ?",
            (theirs.default_persona,)).fetchone()
        own = theirs.global_instructions.strip()
        kept = {
            "global_instructions": int(bool(own and instructions) and own != instructions),
            "auto_memory": int(theirs.auto_memory != bool(here["auto_memory"])),
            "default_play_style": int(
                (offered["id"] if offered["built_in"] else self._local_way(offered["id"]))
                != offered_here["id"]),
            "default_persona": int(bool(persona) and self.any_persona
                                   and persona[0] != (self.marked and self.marked[0])),
            # Changed there and played by nothing that comes.
            "built_in_ways": sum(way["overridden"] and not self._plays_here(way) for way in (
                ways.way_of(styles, way_id, None) for way_id in ways.BUILT_IN)),
        }
        taken = {
            "global_instructions": int(bool(own) and not instructions),
            "default_persona": int(bool(persona) and persona[1] != "same" and not self.any_persona),
        }
        return tuple({name: n for name, n in some.items() if n} for some in (kept, taken))

    def _local_way(self, way_id: str) -> str | None:
        row = self.db.execute(
            "SELECT here FROM items WHERE kind = 'way' AND source_id = ?", (way_id,)).fetchone()
        return row and row[0]

    def _plays_here(self, way: dict) -> bool:
        """Whether a built-in way plays here as the edition plays it: as itself, or as one of the person's
        own that comes or that came."""
        came = self.db.execute(
            "SELECT 1 FROM known WHERE kind = 'way' AND source_id = ? AND print = ? AND there",
            (way["id"], _built_in_print(way))).fetchone()
        return self._plays_alike(way) or bool(came or self._local_way(way["id"]))

    def _content(self) -> int:
        """How much the staged tables hold, in bytes, what left them not counted."""
        pages, free, size = (self.db.execute(f"PRAGMA {name}").fetchone()[0]
                             for name in ("page_count", "freelist_count", "page_size"))
        return (pages - free) * size

    def _owed(self, instructions: str) -> int:
        """What writing it takes on the disk: a copy of the database, then what is added to it, which
        goes through its journal first and is there twice. Nothing when it changes nothing here."""
        if not instructions and not self._count("items WHERE fate <> 'same'"):
            return 0
        rows = self._count("messages") + self._count("memories")
        added = self._content() + _INDEXED * rows + len(instructions.encode())
        return size_of_home() + 2 * added


def _facts_named(meta: dict) -> Iterable:
    context = meta.get("context")
    named = context.get("fact_ids") if isinstance(context, dict) else None
    return named if isinstance(named, list) else ()


def _own_name(label, way_id: str) -> str:
    """The name of a built-in way that comes as one of the person's own: the page's, or the English one
    when the page gives none that a way can have."""
    return text_of(label)[:_WAY_NAME_MAX].strip() or _NAMES[way_id]


def _built_in_print(way: dict) -> str:
    """The print of a built-in way as the edition plays it: it has no line of its own in the file."""
    return ex.print_of([{"id": way["id"], **_fields(way)}])


def _size_of(path: Path) -> int:
    try:
        return path.stat().st_size
    except FileNotFoundError:
        return 0


def size_of_home() -> int:
    """The most the copy made before an import is written can weigh: the database and its journal, which
    goes away whenever the last connection to it is closed."""
    path = db_path()
    return _size_of(path) + _size_of(path.with_name(f"{path.name}-wal"))
