"""The lines of an export file, as the browser edition writes them: docs/EXPORT-FORMAT.md says what
each field is and where it goes.

Every field is written out here: a field added to a request (schemas.py) does not enter the format
by itself, as the files already written do not hold it. Its bounds are the request's own. A line
that lacks a field, or holds one this version does not know, is refused: read over, it would be a
loss nobody is told of.
"""

import hashlib
import json
import math
from collections import defaultdict
from collections.abc import Hashable, Iterable
from datetime import datetime
from typing import Annotated, Any, Literal

from pydantic import (
    AfterValidator,
    BeforeValidator,
    ConfigDict,
    FailFast,
    Field,
    TypeAdapter,
    create_model,
    field_validator,
    model_serializer,
    model_validator,
)

from ..prompting.ways import BUILT_IN
from .schemas import (
    WHOLE,
    CharacterIn,
    Count,
    Input,
    Kind,
    Length,
    LoreEntryIn,
    OriginalCardIn,
    PersonaIn,
    PlayOverrides,
    Role,
    Share,
    WayCopyIn,
    WayIn,
    _one_entry_per_origin,
)

EXPORT_FORMAT = "evermind-export"
# Goes up by one with any change to what is written, an added field included.
EXPORT_VERSION = 1

# What one value of the browser edition's storage may hold, as its platform counts it, and what a
# message may weigh where its story keeps it: MAX_VALUE in kv.ts, MESSAGE_MAX in story.ts.
VALUE_MAX = 262_144
MESSAGE_MAX = 200_000
# The versions a message has no room for are kept in other values, and it names each of these, with
# an empty text in the place of the version: at the least this many bytes.
_VALUE_NAMED = len('"00000000-000000000000":[0],') + len('"",')
# The longest line that edition can write, in bytes: a message, with every value it can name full.
# No line holds more than the values it is read from.
MESSAGE_WRITTEN_MAX = MESSAGE_MAX + MESSAGE_MAX // _VALUE_NAMED * VALUE_MAX
# The longest value SQLite stores, as it is built: all the versions of a message are one here.
STORED_MAX = 1_000_000_000
# So no longer line can be both written there and kept here. A reader measures a line before it
# keeps it in memory. A card is cut there into as many values as it takes, and has no other bound.
LINE_MAX = min(MESSAGE_WRITTEN_MAX, STORED_MAX)
# All but three kinds of line are read there from three values at the most, and hold no more than them
# beside the names of their fields: a conversation, from its root and its memory, whose summary is there
# twice when it was all written by the person. So no such line is longer than this.
PLAIN_MAX = 4 * VALUE_MAX
# The three others are long by their texts. What is outside them, the lists, the numbers and the commas,
# takes a reader many times what it weighs, a list of two bytes some sixty: it is bounded apart. A message
# names as many versions as fit in MESSAGE_MAX, and marks each: less than this, with every mark there is. So
# for the corrections of a fact. A card has 156 bytes of it for each entry of its lorebook, which is there
# as it is and as its file gave it: this is 26,800 entries, where that edition has no bound.
OUTSIDE_MAX = {"message": PLAIN_MAX, "fact": PLAIN_MAX, "character": 4 * PLAIN_MAX}

# Strict: the edition writes each value as what it is, and "1" or 1 for true is a damaged line.
_AS_WRITTEN = ConfigDict(extra="forbid", strict=True)

Id = Annotated[str, Field(min_length=1)]
ImageId = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]


def _there_is_one(moment: str) -> str:
    # A thirteenth month is not read, and a 24th hour, which some releases of Python read, is not
    # written back: it is the first of the next day.
    if datetime.fromisoformat(moment).isoformat() != moment:
        raise ValueError("there is no such moment")
    return moment


# [0-9], as \d takes the digits of every script.
Moment = Annotated[str, Field(
    pattern=r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\+00:00$"),
    AfterValidator(_there_is_one)]


def _as_asked(request: type[Input], name: str):
    """The type of a request's field with its bounds, for a field the file always holds."""
    field = request.model_fields[name]
    return Annotated[field.annotation, *field.metadata] if field.metadata else field.annotation


def _finite(value) -> bool:
    """Whether no number in a value, at any depth, is NaN or an infinity."""
    if isinstance(value, dict):
        return all(_finite(inner) for inner in value.values())
    if isinstance(value, list):
        return all(_finite(inner) for inner in value)
    return not isinstance(value, float) or math.isfinite(value)


def _texts(held):
    if isinstance(held, dict) and not all(isinstance(text, str) for text in held.values()):
        raise ValueError("not only texts")
    return held


# Refused at the first thing in them that is wrong: told one by one, the millions there can be in a hostile
# file would take some hundred times its weight.
Texts = Annotated[list[str], FailFast()]
TextsByName = Annotated[dict[str, str], BeforeValidator(_texts)]


class Line(Input):
    model_config = _AS_WRITTEN


class _OfACard(Line):
    """An object there may be thousands of in one line."""

    @model_validator(mode="before")
    @classmethod
    def _no_more_fields_than_it_has(cls, held):
        return no_more_fields(held, len(cls.model_fields))


def no_more_fields(held, than: int):
    """What was read, refused when it is an object of more fields than its model has."""
    if isinstance(held, dict) and len(held) > than:
        raise ValueError("it has fields that are not of this version")
    return held


class _OnlyChanges(Line):
    """An object that holds only what was changed: what it gives back is what was given to it, a
    field left out being no null."""

    @model_serializer(mode="wrap")
    def _as_given(self, dump):
        return {name: value for name, value in dump(self).items() if name in self.model_fields_set}


class Header(Line):
    """The first line of each part. A file of a later version may have another: its `version` is
    read before this model is asked."""

    format: Literal["evermind-export"]
    version: int = Field(ge=1, le=WHOLE)
    export: Id
    store: Id
    edition: Literal["anna"]
    created_at: Moment
    part: int = Field(ge=1, le=WHOLE)


class _WayFields(Line):
    history_limit: Count
    reply_length: Length
    reply_room: _as_asked(WayIn, "reply_room")
    facts_cap: _as_asked(WayIn, "facts_cap")
    max_facts: _as_asked(WayIn, "max_facts")
    lore_cap: _as_asked(WayIn, "lore_cap")
    lore_share: _as_asked(WayIn, "lore_share")
    passage_cap: _as_asked(WayIn, "passage_cap")
    passage_share: _as_asked(WayIn, "passage_share")


class Way(_WayFields):
    """A way of playing the person made."""

    id: Id
    name: _as_asked(WayCopyIn, "name")


# What was changed of a built-in way: a field left out was not, and null says what it says in a way.
WayEdits = create_model("WayEdits", __base__=_OnlyChanges, **{
    name: (_as_asked(_WayFields, name), None) for name in _WayFields.model_fields})


class PlayStyles(Line):
    overrides: dict[str, WayEdits]
    custom: Annotated[list[Way], FailFast()]

    @field_validator("custom")
    @classmethod
    def _one_way_per_id(cls, custom):
        ids = [*BUILT_IN, *(way.id for way in custom)]
        if len(ids) != len(set(ids)):
            raise ValueError("two ways cannot have the same id")
        return custom


class SettingsLine(Line):
    kind: Literal["settings"]
    global_instructions: str
    auto_memory: bool
    play_styles: PlayStyles
    default_play_style: Id
    default_persona: Id | None


class ImageLine(Line):
    kind: Literal["image"]
    id: ImageId
    type: Literal["image/png", "image/jpeg", "image/webp"]
    data: str


class PersonaLine(Line):
    kind: Literal["persona"]
    id: Id
    name: _as_asked(PersonaIn, "name")
    description: str
    avatar: ImageId | None
    created_at: Moment
    updated_at: Moment


class LoreEntry(_OfACard):
    keys: Texts
    content: str
    enabled: bool
    origin: _as_asked(LoreEntryIn, "origin")
    comment: str
    constant: bool
    selective: bool
    secondary_keys: Texts
    selective_logic: _as_asked(LoreEntryIn, "selective_logic")
    insertion_order: _as_asked(LoreEntryIn, "insertion_order")
    position: _as_asked(LoreEntryIn, "position")
    depth: _as_asked(LoreEntryIn, "depth")
    role: Role
    whole_words: bool
    exclude_recursion: bool
    prevent_recursion: bool


class _CardFields(_OfACard):
    """What a card says, as the person has it now and as its file gave it."""

    name: _as_asked(CharacterIn, "name")
    nickname: _as_asked(CharacterIn, "nickname")
    tagline: str
    description: str
    personality: str
    scenario: str
    greeting: str
    alternate_greetings: Texts
    example_dialogues: str
    system_prompt: str
    post_history_instructions: str
    creator_notes: str
    creator_notes_multilingual: TextsByName
    tags: Texts
    creator: str
    character_version: str
    character_note: str
    character_note_depth: _as_asked(CharacterIn, "character_note_depth")
    character_note_role: Role
    card_rules: _as_asked(CharacterIn, "card_rules")
    lore_entries: Annotated[list[LoreEntry], FailFast()]

    _lore_entries = field_validator("lore_entries")(_one_entry_per_origin)


class Reading(_CardFields):
    """What was read from a card's file, before anything was changed."""

    kind: Kind


class CardFile(_OfACard):
    text: _as_asked(OriginalCardIn, "text")
    format: _as_asked(OriginalCardIn, "format")
    read: Reading
    other_text: str | None
    read_at: Moment


class CharacterLine(_CardFields):
    kind: Literal["character"]
    id: Id
    card_kind: Kind  # `kind`, as a request calls it, is the line's
    is_favorite: bool
    avatar: ImageId | None
    card: CardFile | None
    created_at: Moment
    updated_at: Moment
    incomplete: bool


class Overrides(_OnlyChanges, PlayOverrides):
    """What a conversation adjusts of its way."""


class Memory(Line):
    position: Count
    summary: str
    summary_own: str


class ConversationLine(Line):
    kind: Literal["conversation"]
    id: Id
    character: Id
    persona: Id | None
    title: str
    author_note: str
    forked_from: Id | None
    wallpaper: ImageId | None
    wallpaper_opacity: Share
    backdrop: Literal["auto", "none", "image"]
    backdrop_strength: Share | None
    play_style: Id
    play_overrides: Overrides | None
    host_model: str | None
    memory: Memory
    created_at: Moment
    updated_at: Moment
    incomplete: bool
    versions_lost: bool


class MessageLine(Line):
    kind: Literal["message"]
    conversation: Id
    id: Id
    role: Literal["user", "assistant"]
    position: Count
    variants: Texts = Field(min_length=1)
    active_index: Count
    meta: dict[str, Any]
    created_at: Moment

    @field_validator("meta")
    @classmethod
    def _numbers_a_page_reads_back(cls, meta):
        # JSON has no word for them: one kept here, the conversation could never be opened again.
        if not _finite(meta):
            raise ValueError("NaN and the infinities are no numbers of JSON")
        return meta

    @model_validator(mode="after")
    def _shows_a_version(self):
        if self.active_index >= len(self.variants):
            raise ValueError("the version shown is one of the message's")
        return self


class FactLine(Line):
    kind: Literal["fact"]
    conversation: Id
    id: Id
    content: str  # not MemoryIn's 2,000 characters: those hold a person, not a memory pass
    source_position: Count
    is_pinned: bool
    source: Literal["auto", "user"]
    created_at: Moment
    previous_content: str | None
    corrected_at: Count | None
    outdated_at: Count | None
    forgotten_at: Moment | None
    # JSON has no tuple: the pair comes as a list, and what it holds is as strict as the rest.
    earlier_corrections: Annotated[
        list[Annotated[tuple[Count, str], Field(strict=False)]], FailFast()]


class SummaryLine(Line):
    kind: Literal["summary"]
    conversation: Id
    position: Count
    summary: str
    typed: int = Field(ge=0, le=2)
    own: str


KINDS = ("settings", "image", "persona", "character", "conversation", "message", "fact", "summary")


class Counts(Line):
    settings: Count
    image: Count
    persona: Count
    character: Count
    conversation: Count
    message: Count
    fact: Count
    summary: Count


class EndLine(Line):
    """The last line of each part; the last part's counts the lines of the whole export."""

    kind: Literal["end"]
    part: int = Field(ge=1, le=WHOLE)
    last: bool
    records: Count
    counts: Counts | None = None

    @model_validator(mode="after")
    def _the_last_counts(self):
        if self.last != (self.counts is not None):
            raise ValueError("the last part counts every line, and it alone")
        return self


# Any line after the first of a part, read by the model of its `kind`.
AnyLine = Annotated[
    SettingsLine | ImageLine | PersonaLine | CharacterLine | ConversationLine | MessageLine
    | FactLine | SummaryLine | EndLine,
    Field(discriminator="kind")]
LINE: TypeAdapter = TypeAdapter(AnyLine)
# No line has more fields than a character's.
FIELDS_MOST = len(CharacterLine.model_fields)


class References:
    """What the lines of a file name of one another, its parts together, in whatever order they come.
    `read` takes each line in, and `close` ends the reading. An id or a place used twice, a character
    or a conversation named and absent, no settings or two: the edition writes no such file, and it is
    damaged (ValueError). What else a line names may be absent: what becomes of it is import_staging.py's."""

    def __init__(self) -> None:
        # By kind, the ids used; by kind and conversation, the positions. Texts are never kept.
        self.ids: defaultdict[Hashable, set] = defaultdict(set)
        self._named: dict[str, set[str]] = {"character": set(), "conversation": set()}

    def _once(self, what: Hashable, name) -> None:
        if name in self.ids[what]:
            raise ValueError(f"{what} {name!r} is there twice")
        self.ids[what].add(name)

    def read(self, line: Line) -> None:
        if line.kind == "settings":
            self._once("settings", None)
            return
        if line.kind != "summary":
            self._once(line.kind, line.id)
        if line.kind in ("message", "summary"):
            self._once((line.kind, line.conversation), line.position)
        if line.kind in ("message", "fact", "summary"):
            self._named["conversation"].add(line.conversation)
        elif line.kind == "conversation":
            self._named["character"].add(line.character)

    def close(self) -> None:
        if not self.ids["settings"]:
            raise ValueError("there is no line of settings")
        for kind, named in self._named.items():
            if absent := named - self.ids[kind]:
                raise ValueError(f"{kind} {min(absent)!r} is named and absent")


def _one_number(value):
    """The value with its numbers written one way: a share of one is 1 in the file, and 1.0 once a
    model has read it."""
    if isinstance(value, float) and value.is_integer():
        return int(value)  # -0.0 too, which is 0
    if isinstance(value, dict):
        return {key: _one_number(inner) for key, inner in value.items()}
    return [_one_number(inner) for inner in value] if isinstance(value, list | tuple) else value


class Print:
    """The print of an item, by which a second import knows one that has not changed: of its lines in
    the order of the file, as the file holds them or as their models give them back, whatever the
    order of their keys. The database keeps prints from one release to the next: worked out
    otherwise, everything would come again. Taken a line at a time, none of them kept."""

    __slots__ = ("_digest",)

    def __init__(self) -> None:
        self._digest = hashlib.sha256()

    def add(self, line: dict) -> None:
        canonical = json.dumps(_one_number(line), sort_keys=True, separators=(",", ":"))
        self._digest.update(canonical.encode("ascii") + b"\n")

    def __str__(self) -> str:
        return self._digest.hexdigest()


def print_of(lines: Iterable[dict]) -> str:
    """The print of an item whose lines are all there."""
    told = Print()
    for line in lines:
        told.add(line)
    return str(told)
