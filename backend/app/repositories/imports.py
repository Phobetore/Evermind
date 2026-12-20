"""The exports of the browser edition imported here (docs/EXPORT-FORMAT.md): which, when, and how many
of each kind came. One not in the table was not done."""

import aiosqlite

from .base import loads_object

_COLUMNS = ("id", "exported_at", "imported_at", "counts")
DONE = f"SELECT {', '.join(_COLUMNS)} FROM imports"


def to_out(row) -> dict:
    """An import as the API tells it, from a row `DONE` gives."""
    out = dict(zip(_COLUMNS, row, strict=True))
    return {**out, "counts": loads_object(out["counts"])}


async def every(db: aiosqlite.Connection) -> list[dict]:
    """The last one first."""
    rows = await db.execute_fetchall(f"{DONE} ORDER BY imported_at DESC, rowid DESC")
    return [to_out(row) for row in rows]
