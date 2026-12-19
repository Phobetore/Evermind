"""The files of an export as they arrive (POST /api/imports), before the first step of an import: each is
written once, where the import reads it, as its bytes come.

Starlette's own form is not used: it holds every file in the system's temporary folder until the last
has come, for each to be copied after, and on a disk whose room nobody looked at. Here the room is
asked for before the first byte is read, when the request says how much it sends, and again as the
bytes come, whatever it said.
"""

import asyncio
import contextlib
import json
import threading
from collections.abc import Callable
from pathlib import Path
from typing import TypeVar

from python_multipart.exceptions import FormParserError
from python_multipart.multipart import MultipartParser, parse_options_header
from starlette.requests import ClientDisconnect, Request

from ..config import data_dir
from ..errors import IMPORT_NOT_RECEIVED, AppError
from .disk_room import Room
from .import_staging import BLOCK, size_of_home

# Seconds with not a byte, past which nothing more is awaited. A phone that falls asleep, or leaves the
# network, closes nothing: its upload would hold the place of the next import for ever. A poor Wi-Fi
# is silent for less.
SILENCE_S = 60
# As many as Starlette takes of a form: an export in as many parts would weigh 60 GB.
FILES_MAX = 1000
# The names of four ways of playing take a few hundred bytes.
LABELS_MAX = 64 * 1024

T = TypeVar("T")


async def to_its_end(stop: threading.Event, work: Callable[..., T], *given) -> T:
    """``work`` in a thread, waited for until it has ended. A thread cannot be cancelled, and Windows
    removes no file it still holds open: a cancellation sets ``stop`` instead, by which the work, and
    whoever called this, know of it."""
    thread = asyncio.ensure_future(asyncio.to_thread(work, *given))
    while not thread.done():
        try:
            await asyncio.wait({thread})
        except asyncio.CancelledError:
            stop.set()
    return thread.result()


async def receive(request: Request, folder: Path, stop: threading.Event) -> tuple[list[Path], dict]:
    """The files of the form, in the order they were sent, in ``folder``, and its ``labels``."""
    await to_its_end(stop, _make_room, folder, int(request.headers.get("content-length") or 0))
    sent_as, options = parse_options_header(request.headers.get("content-type"))
    if sent_as != b"multipart/form-data" or b"boundary" not in options:
        raise _not_received()
    with contextlib.closing(_Form(folder)) as form:
        try:
            parser = MultipartParser(options[b"boundary"], form.callbacks())
            async with contextlib.aclosing(request.stream()) as chunks:
                while not stop.is_set():
                    async with asyncio.timeout(SILENCE_S):
                        chunk = await anext(chunks, None)
                    if chunk is None:
                        break
                    await to_its_end(stop, parser.write, chunk)
        except TimeoutError:
            raise _not_received(408) from None
        except (ClientDisconnect, FormParserError):
            raise _not_received() from None
        if stop.is_set():
            raise asyncio.CancelledError
        if not form.whole or not form.paths:
            raise _not_received()
        return form.paths, form.names()


def _not_received(status: int = 400) -> AppError:
    return AppError("The files of the export did not all arrive.", status, kind=IMPORT_NOT_RECEIVED)


def room_for(size: int) -> None:
    """Refused when the disk has not the least an import of files of that size takes: they are still there
    as it is made ready, and room is left then for the copy of the database."""
    Room(data_dir(), owed=size_of_home()).take(size)


def _make_room(folder: Path, size: int) -> None:
    room_for(size)
    folder.mkdir(parents=True)


class _Form:
    """What is kept of a form, as its parser tells it: the files named ``files``, and ``labels``."""

    def __init__(self, folder: Path) -> None:
        self.folder, self.paths, self.whole = folder, [], False
        self._room = Room(data_dir(), owed=size_of_home())
        self._file = None
        self._name = b""  # of the field that is being read
        self._labels = bytearray()
        self._header, self._value, self._disposition = bytearray(), bytearray(), b""

    def callbacks(self) -> dict[str, Callable]:
        return {"on_header_field": self._on_header_field, "on_header_value": self._on_header_value,
                "on_header_end": self._on_header_end, "on_headers_finished": self._on_headers_finished,
                "on_part_data": self._on_part_data, "on_part_end": self.close, "on_end": self._on_end}

    def names(self) -> dict:
        """The names of the built-in ways in the language of the page, by their ids."""
        try:
            labels = json.loads(self._labels.decode("utf-8")) if self._labels else {}
        except (ValueError, RecursionError):
            labels = None
        if not isinstance(labels, dict):
            raise _not_received()
        return labels

    def close(self) -> None:
        self._name = b""
        if self._file is not None:
            self._file.close()
            self._file = None

    def _on_header_field(self, data: bytes, start: int, end: int) -> None:
        self._header += data[start:end]

    def _on_header_value(self, data: bytes, start: int, end: int) -> None:
        self._value += data[start:end]

    def _on_header_end(self) -> None:
        if self._header.lower() == b"content-disposition":
            self._disposition = bytes(self._value)
        self._header.clear()
        self._value.clear()

    def _on_headers_finished(self) -> None:
        self._name = parse_options_header(self._disposition)[1].get(b"name", b"")
        self._disposition = b""
        if self._name == b"files":
            if len(self.paths) == FILES_MAX:
                raise _not_received()
            self._room.take(BLOCK)
            self.paths.append(self.folder / f"{len(self.paths) + 1}.part")
            self._file = self.paths[-1].open("wb")

    def _on_part_data(self, data: bytes, start: int, end: int) -> None:
        if self._file is not None:
            self._room.take(end - start)
            self._file.write(data[start:end])
        elif self._name == b"labels":
            if len(self._labels) + end - start > LABELS_MAX:
                raise _not_received()
            self._labels += data[start:end]

    def _on_end(self) -> None:
        self.whole = True
