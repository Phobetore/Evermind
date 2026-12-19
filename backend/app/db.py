"""SQLite access and migrations.

One connection per request via `get_db` dependency; migrations are plain SQL
files in `migrations/`, applied in filename order and recorded in
`schema_migrations`. All the pending files run in one transaction with foreign keys
off: a failure in any of them leaves the database as it was, and the files hold no
BEGIN or COMMIT. Before an update that changes an existing database, `evermind.before-<version>.db`
is written beside it.
"""

import logging
import sqlite3
from collections.abc import AsyncIterator, Iterator
from contextlib import asynccontextmanager, contextmanager
from pathlib import Path

import aiosqlite

from . import __version__
from .config import db_path

MIGRATIONS_DIR = Path(__file__).resolve().parent.parent / "migrations"
# Its debug lines carry every value read or written, a service's key among them: never shown.
logging.getLogger("aiosqlite").setLevel(logging.INFO)
# Seconds a write waits for another: Python's sqlite3 gives 5, fewer than a busy disk can take.
BUSY_TIMEOUT_S = 30


async def _connect(busy_timeout: float = BUSY_TIMEOUT_S) -> aiosqlite.Connection:
    conn = await aiosqlite.connect(db_path(), timeout=busy_timeout)
    try:
        conn.row_factory = aiosqlite.Row
        await conn.execute("PRAGMA foreign_keys = ON")
        # Read to its end: left running while its cursor is kept, it would make a COMMIT fail.
        await conn.execute_fetchall("PRAGMA journal_mode = WAL")
    except BaseException:
        # Cancelled included: nobody else has been handed this connection to close.
        await conn.close()
        raise
    return conn


# For code outside a request handler, such as the middleware, which `get_db` cannot serve.
connect = _connect


def partial_of(copy: Path) -> Path:
    """Where a copy of the database is until it is whole."""
    return copy.with_name(copy.name + ".partial")


@contextmanager
def put_once_whole(copy: Path) -> Iterator[Path]:
    """Where to write a copy of the database (VACUUM INTO), put at ``copy`` only once whole: one that
    cannot be written (a full disk) leaves the one already there, from a start whose update failed
    or from the import before, as it was. VACUUM INTO refuses a file that exists, so a half-written
    one left by a stop is removed first."""
    partial = partial_of(copy)
    partial.unlink(missing_ok=True)
    try:
        yield partial
        partial.replace(copy)
    except BaseException:
        partial.unlink(missing_ok=True)
        raise


async def _write_copy(conn: aiosqlite.Connection, copy: Path) -> None:
    """The database as it is, at ``copy``."""
    with put_once_whole(copy) as partial:
        await conn.execute("VACUUM INTO ?", (str(partial),))


async def init_db() -> None:
    if sqlite3.sqlite_version_info < (3, 35):
        raise RuntimeError(
            f"Evermind needs SQLite 3.35 or newer, and this Python uses {sqlite3.sqlite_version}. "
            "The Docker image, or a Python from python.org, includes a recent one."
        )
    conn = await _connect()
    try:
        # Rebuilding a table with keys on would cascade to the rows pointing at it.
        await conn.execute("PRAGMA foreign_keys = OFF")
        await conn.execute(
            "CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY)"
        )
        applied = {
            row["name"]
            for row in await (await conn.execute("SELECT name FROM schema_migrations")).fetchall()
        }
        pending = [p for p in sorted(MIGRATIONS_DIR.glob("*.sql")) if p.name not in applied]
        if applied and pending:
            await _write_copy(conn, db_path().with_name(f"evermind.before-{__version__}.db"))
        if pending:
            script = "".join(
                f"{path.read_text(encoding='utf-8')}\n;\n"
                f"INSERT INTO schema_migrations (name) VALUES ('{path.name}');\n"
                for path in pending
            )
            await conn.executescript(f"BEGIN;\n{script}COMMIT;")
    finally:
        await conn.close()


@asynccontextmanager
async def write_transaction(conn: aiosqlite.Connection) -> AsyncIterator[None]:
    """All of what is written inside, or none of it, with the database held from the start,
    so that what is read inside is still true when it is acted on. It waits for no model:
    what takes a while comes first. Whatever raises rolls back; leaving early commits
    what was written, which is nothing when the checks come first.

    BEGIN is inside: a cancel that lands while it runs leaves it run on the connection's thread,
    and the database held by a transaction nobody would end."""
    try:
        await conn.execute("BEGIN IMMEDIATE")
        yield
    except BaseException:
        await conn.rollback()
        raise
    await conn.commit()


async def get_db() -> AsyncIterator[aiosqlite.Connection]:
    conn = await _connect()
    try:
        yield conn
    finally:
        await conn.close()
