"""Importing an export of the browser edition (docs/EXPORT-FORMAT.md). This is its first step, the
reading: the files are gone through one line after another, each line checked before it is handed
over, and nothing is written. They are never held whole, whatever they weigh: one line at a time is,
and the ids the lines name one another by. What is made of the lines is import_staging.py's.

What is wrong with them is told by one of six kinds (errors.py), whose ``params`` say where, and
never what the file holds but for the name a person gave a thing:

- ``file``: which of the files given, from 1, is wrong as a whole: no export, of a later version, one
  whose first line or whose sum cannot be read, or the first that is not of the export the first
  file is of;
- ``part``: which part of the export is cut short or damaged;
- ``files``, beside ``part`` and nowhere else: that part is not damaged, it is there more than once
  and not twice the same. They are which of the files given, as "1, 4", and one of them is to go:
  sent again, the part would only be there once more;
- ``what``: the kind of the line that could not be read, as the format calls it, left out when no
  line alone is wrong. For an image, the thing it is the image of;
- ``name``: the name of that persona or character, or the title of that conversation, which for a
  message, a fact or a summary is the one it belongs to;
- ``character``, when that conversation has no title, as the browser edition starts them all: the
  name of the character it is with;
- ``version``: the one of a later export;
- ``missing``: the numbers of the missing parts, as "2, 4-6", and ``count``: how many they are.
  ``more`` is 1 when nothing says whether others are missing after those.

All of this computes and waits for the disk: it runs in a thread (``asyncio.to_thread``), never in
the event loop.
"""

import base64
import hashlib
import json
import os
import re
import threading
import time
import zlib
from collections import defaultdict
from collections.abc import Callable, Iterable, Iterator
from functools import partial
from itertools import pairwise
from pathlib import Path
from typing import NamedTuple

from ..errors import (
    IMPORT_DAMAGED,
    IMPORT_MIXED,
    IMPORT_NEWER,
    IMPORT_NOT_EVERMIND,
    IMPORT_PART_CUT,
    IMPORT_PARTS_MISSING,
    AppError,
)
from ..models import export_format as ex
from ..models.schemas import WHOLE
from ..prompting.text import is_writable
from . import media

# How much of a file is read, and how much of what it holds is uncompressed, at once.
BLOCK = 64 * 1024
# The first line holds a few ids and a date: past this, the file is another program's, and may be
# a film with no end of line in it.
HEADER_MAX = 1024 * 1024
# What is shown of a name in a sentence: the title of a conversation can be of any length.
NAME_MAX = 80
# For how many seconds a reading works before it rests, and for how many it rests. Python runs one thread at a
# time, and a reading lets go of its turn at each block of a file, but for so short a time that it has it back
# before another thread is awake: the server's loop could wait so until the end of the file.
# The first bounds what the loop waits. On Linux, the second is longer than the other thread takes to wake up,
# or it would be no rest: on a virtual machine shared with others, that can be more than 50 microseconds. Windows
# has no sleep shorter than half a millisecond, and needs none: there, to let go is enough.
WORKS_S = 0.02
RESTS_S = 0 if os.name == "nt" else 0.0005

_GZIP = b"\x1f\x8b"
_BOM = b"\xef\xbb\xbf"
# How the browser edition begins its first line: a file that does is one of its own, whatever
# became of the rest of the line.
_OURS = b'{"format":"evermind-export"'
_KIND = re.compile(rb'\{"kind":"([a-z]+)"')
# What reading a damaged part raises: lists in lists too deep for Python to follow are one way. One
# that stops before its end raises EOFError.
_UNREADABLE = (ValueError, RecursionError, zlib.error)


class Stopped(Exception):
    """The import was given up while it was read. Nobody is told of an error."""


class _Part(NamedTuple):
    path: Path
    number: int


class ExportReading:
    """The reading of the files of one export, given in any order.

    ``lines`` gives each line but the first and the last of each part. ``read`` and ``total`` say how
    far it is, in bytes of the files, and may be looked at from another thread. ``header`` is known
    from the first line given on, and ``counts``, how many lines of each kind there were, is complete
    after the last. ``size`` is how many bytes the line given last has, and ``image`` the bytes it holds
    when it is one of an image. ``stop``, once set, ends the reading with ``Stopped``, between two lines
    or in the middle of a long one."""

    def __init__(self, paths: Iterable[Path], stop: threading.Event | None = None) -> None:
        self.paths = list(paths)
        self.read, self.total = 0, sum(path.stat().st_size for path in self.paths)
        self.header: ex.Header | None = None
        self.counts = dict.fromkeys(ex.KINDS, 0)
        self._references = ex.References()
        self.stop = stop or threading.Event()
        self.size = 0
        self.image: bytes | None = None
        self._number: int | None = None  # of the part being read
        self._rests_at = 0.0
        # What a conversation is told by, and the name of each character, by their ids.
        self._conversations: dict[str, dict[str, str]] = {}
        self._characters: dict[str, str | None] = {}

    def lines(self) -> Iterator[tuple[ex.Line, dict]]:
        """Each line as its model read it, and as the file holds it, in the order of the file.
        A print is taken of the second, which no later change of the models moves, and before
        either is changed: what a ``meta`` holds is the same objects in both. To go through once,
        and to close when left before its end (``contextlib.closing``): a file still open cannot be
        removed on Windows."""
        try:
            parts = self._parts()
            self._none_missing(parts)
        except AppError:
            self._none_spoiled()
            raise
        for part in parts:
            end = yield from self._lines_of(part, last=part is parts[-1])
        try:
            self._references.close()
        except ValueError:
            raise _damaged() from None
        if end.counts.model_dump() != self.counts:
            raise _damaged()

    def _parts(self) -> list[_Part]:
        """The parts in the order of their numbers, told by their first lines alone."""
        given: defaultdict[int, list[int]] = defaultdict(list)
        for n, path in enumerate(self.paths, start=1):
            header = _header(path, n)
            self.header = self.header or header
            if header.export != self.header.export:
                raise AppError("These files are parts of different exports.", kind=IMPORT_MIXED,
                               params={"file": n})
            if header.model_copy(update={"part": self.header.part}) != self.header:
                raise _damaged(file=n)
            given[header.part].append(n)
        parts = []
        for number, files in sorted(given.items()):
            path, *copies = (self.paths[n - 1] for n in files)
            if not all(self._same_bytes(path, copy) for copy in copies):
                raise _damaged(part=number, files=", ".join(map(str, files)))
            # Chosen twice, there is nothing more in it.
            self.read += sum(copy.stat().st_size for copy in copies)
            parts.append(_Part(path, number))
        return parts

    def _none_spoiled(self) -> None:
        """Before the first lines are believed, and the files said to be of another version, of two
        exports, of none or not all there: the sum at the end of a compressed one tells whether
        its first line is the one that was written."""
        for n, path in enumerate(self.paths, start=1):
            with path.open("rb") as file:
                if file.peek(2).startswith(_GZIP):
                    try:
                        for _ in _blocks(file.read, BLOCK):
                            self.go_on()
                    except (EOFError, ValueError):
                        pass  # cut, or with something after it: that line may still be right
                    except zlib.error:
                        raise _damaged(file=n) from None

    def _none_missing(self, parts: list[_Part]) -> None:
        """Before any line is given, so that nobody waits for the whole to be read to hear that a
        part was not chosen: only the end of the part with the highest number is looked for."""
        last = self._says_it_is_last(parts[-1]) if parts else False
        numbers = [0, *(part.number for part in parts)]
        gaps = [(a + 1, b - 1) for a, b in pairwise(numbers) if b - a > 1]
        if last is False:
            gaps.append((numbers[-1] + 1, numbers[-1] + 1))
        if gaps:
            told = ", ".join(f"{a}-{b}" if b - a > 1 else f"{a}, {b}" if b > a else f"{a}"
                             for a, b in gaps)
            params = {"missing": told, "count": sum(b - a + 1 for a, b in gaps)}
            if not last:
                params["more"] = 1
            raise AppError("This export lacks some of its parts.", kind=IMPORT_PARTS_MISSING,
                           params=params)

    def _says_it_is_last(self, part: _Part) -> bool | None:
        """None for a part whose end cannot be read: reading its lines will tell what it is."""
        line = b""
        try:
            with part.path.open("rb") as file:
                for line in self._cut_in_lines(file.read):
                    pass
            end = ex.LINE.validate_python(_value(line))
        except (EOFError, *_UNREADABLE):
            return None
        return end.last if isinstance(end, ex.EndLine) else None

    def _lines_of(self, part: _Part, last: bool) -> Iterator[tuple[ex.Line, dict]]:
        """The lines of one part between its ends. Returns its last line, checked."""
        records, end, self._number = 0, None, part.number
        with part.path.open("rb") as file:
            lines = self._cut_in_lines(partial(self._take, file))
            try:
                next(lines, None)  # its first line, read already
                for raw in lines:
                    self.go_on()
                    if end:
                        raise _damaged(part=part.number)
                    line, held = self._checked(raw, part, lines)
                    if isinstance(line, ex.EndLine):
                        end = line
                        continue
                    records += 1
                    self.counts[line.kind] += 1
                    self.size = len(raw)
                    del raw  # nor here: what is made of a long one takes many times its weight
                    yield line, held
            except EOFError:
                if end:  # its last line is there, and what follows it is no line
                    raise _damaged(part=part.number) from None
            except _UNREADABLE:
                raise _damaged(part=part.number) from None
        if end is None:
            raise AppError("A part of this export stops before its end.", kind=IMPORT_PART_CUT,
                           params={"part": part.number})
        if (end.part, end.records, end.last) != (part.number, records, last):
            raise _damaged(part=part.number)
        return end

    def _checked(self, raw: bytes, part: _Part, after: Iterator[bytes]) -> tuple[ex.Line, dict]:
        held = None
        try:
            held = _value(raw)
            line = ex.LINE.validate_python(ex.no_more_fields(held, ex.FIELDS_MOST))
            self.image = image_bytes(line) if isinstance(line, ex.ImageLine) else None
            if not isinstance(line, ex.EndLine):
                self._references.read(line)
            if isinstance(line, ex.CharacterLine):
                self._characters[line.id] = shown(line.name)
            elif isinstance(line, ex.ConversationLine):
                self._conversations[line.id] = self._conversation_told(line.title, line.character)
            return line, held
        except _UNREADABLE:
            pass  # told below: raised here, the refusal would carry what it comes from, and its line
        if not isinstance(held, dict):
            kind = _KIND.match(raw)
            held = {"kind": kind[1].decode("ascii")} if kind else {}
        if held.get("kind") == "image":
            held = self._named_after(held.get("id"), after) or held
        raise _damaged(part=part.number, **self._told_of(held))

    def _named_after(self, image, after: Iterator[bytes]) -> dict | None:
        """The line an image is the image of, which comes after it: a person knows their characters,
        not the numbers of their images."""
        if not isinstance(image, str) or not image:
            return None
        try:
            for raw in after:
                if image.encode("utf-8") in raw:
                    held = _value(raw)
                    if isinstance(held, dict) and image in (held.get("avatar"), held.get("wallpaper")):
                        return held
        except (EOFError, *_UNREADABLE):
            pass
        return None

    def _told_of(self, held: dict) -> dict[str, str]:
        """What a person can know a line by: the kind it says it is, and a name."""
        kind = held.get("kind")
        if kind not in ex.KINDS:
            return {}
        if kind in ("persona", "character"):
            name = shown(held.get("name"))
            told = {"name": name} if name else {}
        elif kind == "conversation":
            told = self._conversation_told(held.get("title"), held.get("character"))
        else:
            of = held.get("conversation")
            told = self._conversations.get(of, {}) if isinstance(of, str) else {}
        return {"what": kind, **told}

    def _conversation_told(self, title, character) -> dict[str, str]:
        if name := shown(title):
            return {"name": name}
        name = self._characters.get(character) if isinstance(character, str) else None
        return {"character": name} if name else {}

    def _cut_in_lines(self, read: Callable[[int], bytes]) -> Iterator[bytes]:
        """The lines of a part, each measured before it is kept. EOFError at the end of one that does
        not end on a whole line, and one of _UNREADABLE where it cannot be read further."""
        kept, size, long = [], 0, None
        for block in _blocks(read, BLOCK):
            self.go_on()
            pieces = block.split(b"\n")
            last = len(pieces) - 1
            for n, piece in enumerate(pieces):
                kept.append(piece)
                size += len(piece)
                if size > ex.PLAIN_MAX or size > ex.LINE_MAX:
                    long = long or _Long(b"".join(kept[:-1]))
                    long.take(piece, size)
                if n < last:
                    kept, size, long = [b"".join(kept)], 0, None
                    yield kept.pop()  # not held here while something is made of it
        if size:
            raise EOFError

    def _take(self, file, size: int) -> bytes:
        data = file.read(size)
        self.read += len(data)
        return data

    def _same_bytes(self, one: Path, other: Path) -> bool:
        with one.open("rb") as a, other.open("rb") as b:
            while (block := a.read(BLOCK)) == b.read(BLOCK):
                self.go_on()
                if not block:
                    return True
        return False

    def go_on(self) -> None:
        """Asked at each line and at each block, wherever a file is gone through: whether to, and whether it
        is time to rest."""
        if self.stop.is_set():
            raise Stopped
        if time.perf_counter() >= self._rests_at:
            time.sleep(RESTS_S)
            self._rests_at = time.perf_counter() + WORKS_S

    def unkept(self, held: dict) -> AppError:
        """The refusal of the line given last, in which nothing is wrong but that it cannot be kept: it
        is told as the reading tells one."""
        return _damaged(part=self._number, **self._told_of(held))


# A text of a line, or what there is of it when it is cut, with the half of an escape it may end on.
_TEXT = re.compile(rb'"(?:[^"\\]++|\\.)*+(?:"|(\\?)\Z)', re.DOTALL)


class _Long:
    """A line longer than most are, as its pieces come, ``begun`` being all there was of it before. Refused
    (ValueError) as soon as it has more than one of its kind can have: what is kept of a file that no
    exporter wrote is then a few megabytes, and none of it is parsed. ``outside``: how many bytes of it are
    in none of its texts, wherever it is cut."""

    __slots__ = ("_most", "_text", "outside")

    def __init__(self, begun: bytes) -> None:
        self.outside, self._most = 0, None
        self._text = b""  # of one the next piece goes on with: its quote, and the half of an escape
        self._measure(begun)

    def take(self, piece: bytes, size: int) -> None:
        self._measure(piece)
        if self.outside > self._most or size > ex.LINE_MAX:
            raise ValueError("a line is too long")

    def _measure(self, piece: bytes) -> None:
        if self._most is None and piece:
            kind = _KIND.match(piece)
            self._most = ex.OUTSIDE_MAX.get(kind[1].decode("ascii"), -1) if kind else -1
        piece, text, inside = self._text + piece, None, 0
        for text in _TEXT.finditer(piece):
            inside += text.end() - text.start()
        self.outside += len(piece) - inside
        self._text = b"" if text is None or text[1] is None else b'"' + text[1]


def image_bytes(image: ex.ImageLine) -> bytes:
    """The bytes a line of an image holds, or ValueError when they are not what it says of them."""
    data = base64.b64decode(image.data)
    # Python reads more than one text as the same bytes: the one of RFC 4648 is written back the same.
    if base64.b64encode(data).decode("ascii") != image.data:
        raise ValueError("not the base64 of these bytes")
    if hashlib.sha256(data).hexdigest() != image.id:
        raise ValueError("not the bytes it is named by")
    if not media.matches_type(data, media.ALLOWED_IMAGE_TYPES[image.type]):
        raise ValueError("not an image of its type")
    return data


def _damaged(**params: int | str) -> AppError:
    return AppError("This export is damaged.", kind=IMPORT_DAMAGED, params=params)


def _once(pairs: list[tuple]) -> dict:
    """An object with each of its keys once: of two, one would be lost with no one told."""
    held = dict(pairs)
    if len(held) != len(pairs):
        raise ValueError("a key is there twice")
    return held


_decode = json.JSONDecoder(object_pairs_hook=_once).decode


def _value(line: bytes):
    """What a line holds. Decoded first, as json would guess at UTF-16 and skip a byte order mark."""
    return _decode(line.decode("utf-8"))


def _header(path: Path, n: int) -> ex.Header:
    """The first line of a file, the n-th given."""
    head, spoiled, value = bytearray(), False, None
    with path.open("rb") as file:
        try:
            # A little at a time: what a damaged stream gave before the damage is then known.
            for block in _blocks(file.read, 512):
                head += block
                if b"\n" in block or len(head) > HEADER_MAX:
                    break
        except (EOFError, zlib.error):
            spoiled = True
        except ValueError:
            pass  # something after its end, as two streams in one file: what they hold is known
    line = bytes(head).partition(b"\n")[0]
    try:
        value = _value(line)
    except _UNREADABLE:
        if spoiled or line.removeprefix(_BOM).startswith(_OURS):
            raise _damaged(file=n) from None
    if not isinstance(value, dict) or value.get("format") != ex.EXPORT_FORMAT:
        raise AppError("This file is not an export of Evermind.", kind=IMPORT_NOT_EVERMIND,
                       params={"file": n})
    version = value.get("version")
    # Before its model is asked: a later version may have other fields.
    if type(version) is int and ex.EXPORT_VERSION < version <= WHOLE:
        raise AppError("This export comes from a newer Evermind.", kind=IMPORT_NEWER,
                       params={"version": version, "file": n})
    try:
        return ex.Header.model_validate(value)
    except _UNREADABLE:
        raise _damaged(file=n) from None


def _blocks(read: Callable[[int], bytes], size: int) -> Iterator[bytes]:
    """What a file holds, uncompressed, in blocks of ``size`` bytes at the most. A compressed one that
    stops before its end raises EOFError, one that is damaged or goes on after it, one of _UNREADABLE."""
    data = read(size)
    if not data.startswith(_GZIP):
        while data:
            yield data
            data = read(size)
        return
    stream = zlib.decompressobj(wbits=31)  # gzip and nothing else, its sum checked at the end
    while not stream.eof:
        if not data and not (data := read(size)):
            raise EOFError
        block = stream.decompress(data, size)
        data = stream.unconsumed_tail
        yield block
    if stream.unused_data or read(1):
        raise ValueError("there is more after the end of the compressed stream")


def shown(name) -> str | None:
    """A name on one line and no longer than a sentence can show, None when there is none to show."""
    if not isinstance(name, str) or not is_writable(name):
        return None
    return " ".join(name[:NAME_MAX * 4].split())[:NAME_MAX] or None
