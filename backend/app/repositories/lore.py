import aiosqlite

from ..models.schemas import LoreEntryIn
from .base import dumps, loads, new_id, now_iso

# What an entry carries besides its keywords, text and switch, with the defaults a request gets:
# a caller that gives none of them keeps the entry as it behaved before they existed.
_SETTINGS = {
    name: LoreEntryIn.model_fields[name].default
    for name in ("origin", "comment", "constant", "selective", "secondary_keys", "selective_logic",
                 "insertion_order", "position", "depth", "role", "whole_words",
                 "exclude_recursion", "prevent_recursion")
}
_SWITCHES = ("enabled", "constant", "selective", "whole_words", "exclude_recursion",
             "prevent_recursion")


def to_out(row) -> dict:
    out = dict(row)
    out["keys"] = loads(out.get("keys"), [])
    out["secondary_keys"] = loads(out.get("secondary_keys"), [])
    for name in _SWITCHES:
        out[name] = bool(out[name])
    return out


async def list_for_character(db: aiosqlite.Connection, char_id: str) -> list[dict]:
    # Written in one go, a lorebook's entries share their second: the rowid keeps their order.
    rows = await (await db.execute(
        "SELECT * FROM lore_entries WHERE character_id = ? ORDER BY created_at, rowid",
        (char_id,))).fetchall()
    return [to_out(r) for r in rows]


def clean_keys(keys: list[str] | None) -> list[str]:
    return [str(k).strip() for k in keys or [] if str(k).strip()]


def storable(keys: list[str], content: str, constant: bool) -> bool:
    """An entry with text, and a keyword or always on. Emptying the text is how an entry is taken out."""
    return bool(content.strip()) and (bool(keys) or constant)


def clean(entries: list[dict]) -> list[dict]:
    """The entries as they are stored, in order, less those that are not kept. The reading kept
    with a card goes through here too, so that it says which entries of the card were taken."""
    kept = []
    for entry in entries:
        # A partial update, or a caller from before the settings, leaves out what is unset.
        settings = {name: entry.get(name, default) for name, default in _SETTINGS.items()}
        settings["secondary_keys"] = clean_keys(settings["secondary_keys"])
        cleaned = {"keys": clean_keys(entry["keys"]), "content": entry["content"].strip(),
                   "enabled": bool(entry.get("enabled", True)), **settings}
        for name in _SWITCHES:
            cleaned[name] = bool(cleaned[name])
        if storable(cleaned["keys"], cleaned["content"], cleaned["constant"]):
            kept.append(cleaned)
    return kept


# What a row of a lorebook is written with, by `rows_of`.
COLUMNS = ("id", "character_id", "keys", "content", "enabled", *_SETTINGS, "created_at", "updated_at")


def rows_of(char_id: str, entries: list[dict]) -> list[dict]:
    """The rows of a whole lorebook, in order, less the entries `storable` refuses."""
    now = now_iso()
    return [{**entry, **{name: int(entry[name]) for name in _SWITCHES},
             "keys": dumps(entry["keys"]), "secondary_keys": dumps(entry["secondary_keys"]),
             "id": new_id(), "character_id": char_id, "created_at": now, "updated_at": now}
            for entry in clean(entries)]


async def replace(db: aiosqlite.Connection, char_id: str, entries: list[dict]) -> None:
    """The whole lorebook in place of the one there was. Does not commit."""
    rows = rows_of(char_id, entries)
    await db.execute("DELETE FROM lore_entries WHERE character_id = ?", (char_id,))
    await db.executemany(
        f"INSERT INTO lore_entries ({', '.join(COLUMNS)})"
        f" VALUES ({', '.join(f':{name}' for name in COLUMNS)})", rows)
