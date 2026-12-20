"""The imports of exports of the browser edition a person asks for, one at a time (routers/imports.py,
docs/EXPORT-FORMAT.md). One is received, checked and made ready beside the database, then waits for
someone to read what it brings and say yes, and is written.

All but the receiving belongs to the server: a page that goes away ends nothing, and asks how far it has
got when it comes back. Whatever ends an import, its state says so, and nothing is left of it unless it
was written.
"""

import asyncio
import errno
import logging
import sqlite3
import threading
import time
import traceback
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from starlette.requests import Request

from ..config import data_dir
from ..errors import (
    IMPORT_EXPIRED,
    IMPORT_FAILED,
    IMPORT_MOVED_ON,
    IMPORT_NO_MEMORY,
    IMPORT_RUNNING,
    AppError,
    NotFoundError,
    error_body,
)
from ..repositories.base import new_id
from . import memory_service, turns
from .import_receiving import not_received, receive, room_for, to_its_end
from .import_staging import Prepared, clear, prepare, refusals, undo
from .import_writing import write
from .importer import ExportReading, Stopped

logger = logging.getLogger(__name__)

RECEIVING, CHECKING, READY, WRITING = "receiving", "checking", "ready", "writing"
DONE, FAILED, CANCELLED = "done", "failed", "cancelled"

# How long an import waits for a yes: what it made ready fills the disk, and no other is taken.
READY_KEPT_S = 30 * 60
# How long the end of one is told, and of how many at the most.
_KEEP_SECONDS = 30 * 60
_KEEP_AT_MOST = 20


def _now() -> float:
    """The clock ends are forgotten by, which tests move instead of waiting."""
    return time.monotonic()


@dataclass
class Import:
    id: str
    folder: Path
    state: str = RECEIVING
    # Set to give it up: what reads, makes ready or writes it ends there.
    stop: threading.Event = field(default_factory=threading.Event)
    # Set once there is nothing more to wait for: a yes, a no, or too long without either.
    decided: asyncio.Event = field(default_factory=asyncio.Event)
    finished: asyncio.Event = field(default_factory=asyncio.Event)
    reading: ExportReading | None = None
    read: int = 0
    total: int = 0
    preview: dict[str, Any] | None = None
    done: dict[str, Any] | None = None
    error: AppError | None = None
    ended: float | None = None
    task: asyncio.Task | None = None


_jobs: dict[str, Import] = {}


def _forget() -> None:
    """Those that ended half an hour ago, then the oldest ended past the most kept."""
    ended = sorted((job for job in _jobs.values() if job.ended is not None), key=lambda job: job.ended)
    for n, job in enumerate(ended):
        if _now() - job.ended >= _KEEP_SECONDS or len(ended) - n > _KEEP_AT_MOST:
            del _jobs[job.id]


def _known(import_id: str) -> Import:
    _forget()
    if import_id not in _jobs:
        raise NotFoundError("Import not found.", "import")
    return _jobs[import_id]


def _none_running() -> None:
    _forget()
    if running := next((job for job in _jobs.values() if job.ended is None), None):
        raise AppError("Another import is not finished.", 409, kind=IMPORT_RUNNING,
                       params=None if running.state == RECEIVING else {"id": running.id})


async def ask_for_a_place(size: int) -> None:
    """Refuses what `start` would refuse of files of that size before it reads them. It tells it as soon,
    but a browser reads no answer before it has sent the whole of a body, and on a slow link its
    connection is closed before that (server.WAIT_SECONDS)."""
    _none_running()
    try:
        await asyncio.to_thread(room_for, size)
    except AppError:
        raise
    except Exception as error:  # noqa: BLE001
        raise _told(error) from None


async def start(request: Request) -> str:
    """Takes the files of an export, and gives the id of their import once they are all here."""
    # Before a byte of them is read, and with nothing awaited until the place is taken.
    _none_running()
    job = Import(made := new_id(), data_dir() / "imports" / made)
    _jobs[job.id] = job
    try:
        with refusals():
            paths, labels = await receive(request, job.folder, job.stop)
            job.reading = await to_its_end(job.stop, ExportReading, paths, job.stop)
        if job.stop.is_set():
            raise not_received()
    except (Exception, asyncio.CancelledError) as error:  # noqa: BLE001
        await to_its_end(job.stop, clear, job.folder)
        del _jobs[job.id]
        job.finished.set()
        # Cancelled, it is by the server's stop, which has waited for the rest long enough. Answered, as a
        # cancellation let out of a request is written in the log for a fault, with all its trace.
        raise _told(not_received() if isinstance(error, asyncio.CancelledError) else error) from None
    job.state, job.total = CHECKING, job.reading.total
    job.task = asyncio.create_task(_run(job, labels))
    return job.id


async def _run(job: Import, labels: dict) -> None:
    error = None
    try:
        prepared = await to_its_end(job.stop, _made_ready, job, labels)
        job.preview, job.state = prepared.preview, READY
        await _decision(job)
        if job.state == WRITING:
            job.done = await to_its_end(job.stop, write, prepared, job.stop)
        else:
            await to_its_end(job.stop, undo, prepared.folder)
            if not job.stop.is_set():
                error = AppError("This import waited too long to be confirmed.", kind=IMPORT_EXPIRED)
    except Stopped:
        pass
    except Exception as exc:  # noqa: BLE001
        error = _told(exc)
    finally:
        _end(job, error)


def _made_ready(job: Import, labels: dict) -> Prepared:
    try:
        prepared = prepare(job.reading, job.folder, labels)
    finally:
        job.read = job.reading.read
    # Its files are needed no more, and may weigh as much as what is still to be written.
    for path in job.reading.paths:
        try:
            path.unlink(missing_ok=True)
        except OSError:  # held by another program: it goes with the folder
            pass
    job.reading = None
    return prepared


async def _decision(job: Import) -> None:
    """Waits for a yes or a no, and no longer than it is kept."""
    try:
        async with asyncio.timeout(READY_KEPT_S):
            await job.decided.wait()
    except TimeoutError:
        job.decided.set()
    except asyncio.CancelledError:
        _give_up(job)


def _end(job: Import, error: AppError | None) -> None:
    job.state = DONE if job.done else FAILED if error else CANCELLED
    job.error, job.reading, job.ended = error, None, _now()
    job.finished.set()
    if job.done:
        # What the next turn reads of a way or of the settings may have changed, with no request since.
        turns.wrote()
        if not job.stop.is_set():
            memory_service.start_filling()


def _told(error: BaseException) -> AppError:
    """What a person is told of an error, by its kind. Its own words may hold a title, or the name of a
    character: the log says what it was and where, and never those."""
    if isinstance(error, AppError):
        logger.warning("an import ended with %s", error.kind)
        return error
    told = (AppError("This computer has not enough memory for this import.", kind=IMPORT_NO_MEMORY)
            if isinstance(error, MemoryError) else
            AppError("The import could not be finished.", kind=IMPORT_FAILED))
    name = type(error).__name__
    if isinstance(error, sqlite3.Error):
        name += f" {getattr(error, 'sqlite_errorname', '')}"
    elif isinstance(error, OSError):
        name += f" {errno.errorcode.get(error.errno, '')}"
    logger.error("an import ended with %s: %s\n%s", told.kind, name.strip(),
                 "".join(traceback.format_tb(error.__traceback__)))
    return told


def _state_of(job: Import) -> dict:
    reading = job.reading  # looked at once: the thread that reads lets go of it
    return {"id": job.id, "state": job.state, "read": reading.read if reading else job.read,
            "total": job.total, "preview": job.preview, "done": job.done,
            "error": error_body(job.error) if job.error else None}


def state(import_id: str) -> dict:
    return _state_of(_known(import_id))


def _moved_on() -> AppError:
    return AppError("This import has moved on since.", 409, kind=IMPORT_MOVED_ON)


def confirm(import_id: str) -> dict:
    """The yes that has it written. One said again, its answer lost on the way, is the same yes."""
    job = _known(import_id)
    if job.state in (WRITING, DONE):
        return _state_of(job)
    if job.error:
        raise AppError(job.error.message, 409, kind=job.error.kind, params=job.error.params)
    if job.state != READY or job.decided.is_set():
        raise _moved_on()
    job.state = WRITING
    job.decided.set()
    return _state_of(job)


async def cancel(import_id: str) -> None:
    """The no, which nothing is left of once it is answered. One already written, or being written, has
    had its yes."""
    job = _known(import_id)
    if job.state in (WRITING, DONE):
        raise _moved_on()
    _give_up(job)
    await job.finished.wait()


def _give_up(job: Import) -> None:
    job.stop.set()
    job.decided.set()


def cancel_all() -> list[asyncio.Task]:
    """At the server's stop: the import under way is given up, as its files still come or in the middle of
    its writing too, unless the database is already taking it. Returns what the stop has to wait for:
    that nothing is left of it."""
    ends = [asyncio.create_task(job.finished.wait()) for job in _jobs.values() if not job.finished.is_set()]
    for job in _jobs.values():
        _give_up(job)
    return ends
