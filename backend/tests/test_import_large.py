"""A large storage of the browser edition, exported in parts, imported and read here: three hundred
stories of two hundred messages, a reply of three hundred versions, a thousand facts, four hundred
pictures. Not of the ordinary suite: IMPORT_LARGE=1 plays it (docs/DEVELOPING.md). The export is made by
that edition's own code (frontend/src/data/anna/exportLarge.test.ts), in a folder that goes however the
test ends."""

import asyncio
import hashlib
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

import pytest

from .conftest import within
from .test_import_api import ask, state_of
from .test_import_round_trip import got, rows_of
from .test_import_staging import here

FRONTEND = Path(__file__).parents[2] / "frontend"
# What there must be where temporary files go: three times what it takes there at the most.
ROOM = 1_000_000_000


def exported(folder: Path) -> tuple[list[bytes], dict]:
    """The parts of the export, and the print of all that edition shows of each card and each story."""
    made = subprocess.run(
        [shutil.which("node") or "node", "node_modules/vitest/vitest.mjs", "run", "src/data/anna/exportLarge.test.ts"],
        cwd=FRONTEND, env={**os.environ, "EXPORT_LARGE": str(folder)}, capture_output=True, text=True,
        encoding="utf-8", check=False)
    assert made.returncode == 0, made.stdout + made.stderr
    parts = [path.read_bytes() for path in sorted(folder.glob("*.evermind"))]
    return parts, json.loads((folder / "prints.json").read_text(encoding="utf-8"))


async def brought(client, *parts: bytes) -> dict:
    """An import from its files to its end, however long it takes."""
    async def reached(*states: str) -> dict:
        while (said := await state_of(client, import_id))["state"] not in states:
            await asyncio.sleep(0.2)
        return said

    resp = await ask(client, *parts)
    assert resp.status_code == 202, resp.text
    import_id = resp.json()["id"]
    said = await within(600, reached("ready", "failed"))
    assert said["state"] == "ready", said
    await client.post(f"/api/imports/{import_id}/confirm")
    said = await within(600, reached("done", "failed"))
    assert said["state"] == "done", said
    return said


def print_of(held) -> str:
    return hashlib.sha256(json.dumps(held, ensure_ascii=False, separators=(",", ":")).encode()).hexdigest()


async def shown(client) -> dict:
    """What is here, as the test that made the export says what is there."""
    async def picture(address: str) -> str:
        resp = await client.get(f"/{address}")
        assert resp.status_code == 200
        return hashlib.sha256(resp.content).hexdigest()

    cards, stories = {}, {}
    pictures = [await picture(persona["avatar_url"]) for persona in await got(client, "/api/personas")]
    for tile in await got(client, "/api/characters?fields=card"):
        card = await got(client, f"/api/characters/{tile['id']}")
        file = await got(client, f"/api/characters/{tile['id']}/card")
        cards[card["name"]] = print_of([
            *(card[name] for name in ("description", "scenario", "greeting", "alternate_greetings")),
            [[entry["keys"], entry["content"]] for entry in card["lore_entries"]], file["text"]])
        pictures.append(await picture(card["avatar_url"]))
    for listed in await got(client, "/api/conversations"):
        address = f"/api/conversations/{listed['id']}"
        story = await got(client, address)
        facts, forgotten = [
            [[fact["content"], fact["source_position"]] for fact in await got(client, f"{address}/memories{which}")]
            for which in ("", "?forgotten=true")]
        stories[story["title"]] = print_of([
            story["character"]["name"], story["summary"],
            [[m["position"], m["role"], m["active_index"], m["variants"]] for m in story["messages"]], facts,
            forgotten, [[row["position"], row["summary"]] for row in rows_of("memory_summaries", listed["id"])]])
        pictures.append(await picture(story["wallpaper_url"]))
    return {"cards": cards, "stories": stories, "pictures": pictures}


@pytest.mark.skipif(not os.environ.get("IMPORT_LARGE"), reason="IMPORT_LARGE=1 plays it")
async def test_a_large_storage_comes_whole(make_client):
    if (free := shutil.disk_usage(tempfile.gettempdir()).free) < ROOM:
        pytest.fail(f"It begins with {ROOM:,} bytes free where temporary files go: there are {free:,}.")
    with tempfile.TemporaryDirectory(prefix="evermind-large-") as held:
        folder, home = Path(held) / "export", Path(held) / "home"
        folder.mkdir()
        parts, there = exported(folder)
        shutil.rmtree(folder)
        async with make_client(EVERMIND_DATA_DIR=str(home)) as client:
            said = await brought(client, *parts)
            counts = there.pop("counts")
            assert said["done"]["counts"] == {
                "characters": counts["character"], "personas": counts["persona"], "ways": 0,
                "conversations": counts["conversation"], "messages": counts["message"], "images": counts["image"],
                # Those a person forgot came too, and are counted nowhere here.
                "facts": here("SELECT COUNT(*) AS n FROM memories WHERE forgotten_at IS NULL")[0]["n"]}
            tables = {"message": "messages", "fact": "memories", "summary": "memory_summaries",
                      "conversation": "conversations", "character": "characters", "persona": "personas"}
            assert {kind: here(f"SELECT COUNT(*) AS n FROM {table}")[0]["n"] for kind, table in tables.items()} == {
                kind: counts[kind] for kind in tables}
            now = await shown(client)
            assert sorted(now["pictures"]) == sorted(there["pictures"])
            assert len(set(now["pictures"])) == counts["image"]
            for kind in ("cards", "stories"):
                assert now[kind].keys() == there[kind].keys()
                # Their names alone: the print of one says nothing to whoever reads of it.
                assert [name for name, held in there[kind].items() if now[kind][name] != held] == []
            # And again: each of them is known for what it was.
            assert not any((await brought(client, *parts))["done"]["counts"].values())
