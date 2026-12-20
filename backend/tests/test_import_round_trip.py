"""What a person saw in the browser edition is what they see here once their export was imported, field
by field and picture by picture, and what the model is asked there is what it is asked here.

What that edition shows of a storage with something in every field is kept beside the sample export of
that same storage, written by the test that writes the sample
(frontend/src/data/anna/exportFixture.test.ts). What is shown here is asked of the routes a page asks,
and of the database for what no page shows.

What differs on purpose is in ``DIFFERS``, with why. Anything else fails: a field either side gains, one
that is carried no longer, a value that comes as another."""

import copy
import hashlib
import json
import re
from collections.abc import Callable, Iterator
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

import pytest

from app.config import media_dir
from app.prompting import ways
from app.providers.base import ProviderError
from app.repositories.base import now_iso

from .conftest import PNG, FakeProvider, messages_of, send, setup_conversation
from .test_import_api import imported
from .test_import_reading import SAMPLE, whole
from .test_import_staging import changed, here, local_ids, of_kind, pictures_here
from .test_my_ais_api import HOSTED, add_model
from .test_ways_api import no_memory_pass

SHOWN_THERE = json.loads(
    (Path(__file__).parent / "exports" / "v1-every-field.expected.json").read_text(encoding="utf-8"))
# What the built-in way changed there is called once it came.
OWN = "Balanced (Anna)"
LABELS = {"balanced": OWN}


# --- What is shown here, as the test of the browser edition writes what is shown there.


async def got(client, address: str) -> Any:
    resp = await client.get(address)
    assert resp.status_code == 200, (address, resp.text)
    return resp.json()


class Paths(dict):
    """What each id names, by its path, as that test names the same things."""

    def name(self, its_id: str, path: str) -> str:
        assert path not in self.values(), f"Two things are called {path}."
        self[its_id] = path
        return path

    async def told(self, client, value: Any) -> Any:
        """The value with each id said by the path of what it names, and each picture by its type and
        the print of its bytes, as its address answers them."""
        if isinstance(value, dict):
            return {name: await self.told(client, inner) for name, inner in value.items()}
        if isinstance(value, list):
            return [await self.told(client, inner) for inner in value]
        if isinstance(value, str) and value.startswith("api/media/"):
            resp = await client.get(f"/{value}")
            assert resp.status_code == 200, value
            return f"{resp.headers['content-type']} {hashlib.sha256(resp.content).hexdigest()}"
        return self.get(value, value) if isinstance(value, str) else value


def rows_of(table: str, conversation: str) -> list[dict]:
    """Its rows, in the order they were added, without what says that they are its own."""
    rows = here(f"SELECT * FROM {table} WHERE conversation_id = ? ORDER BY rowid", conversation)
    assert {row.pop("conversation_id") for row in rows} <= {conversation}
    return rows


async def shown(client) -> dict:
    paths = Paths()
    view = {
        "settings": await got(client, "/api/settings"), "ways": await got(client, "/api/ways"),
        "personas": await got(client, "/api/personas"),
        "tiles": await got(client, "/api/characters?fields=card"),
        "list": await got(client, "/api/conversations"),
        "characters": {}, "files": {}, "conversations": {}, "facts": {}, "forgotten": {}, "memory": {}}
    for way in view["ways"]["ways"]:
        if not way["built_in"]:
            paths.name(way["id"], f"way:{way['name']}")
    for persona in view["personas"]:
        paths.name(persona["id"], f"persona:{persona['name']}")
    for tile in view["tiles"]:
        path = paths.name(tile["id"], f"character:{tile['name']}")
        card = view["characters"][path] = await got(client, f"/api/characters/{tile['id']}")
        for rank, entry in enumerate(card["lore_entries"]):
            paths.name(entry["id"], f"{path}/entry:{rank}")
        view["files"][path] = await got(client, f"/api/characters/{tile['id']}/card")
    for listed in view["list"]:
        address = f"/api/conversations/{listed['id']}"
        path = paths.name(
            listed["id"], "conversation:" + (listed["title"] or f"with {listed['character']['name']}"))
        opened = view["conversations"][path] = await got(client, address)
        for message in opened["messages"]:
            paths.name(message["id"], f"{path}/message:{message['position']}")
        view["facts"][path] = await got(client, f"{address}/memories")
        view["forgotten"][path] = await got(client, f"{address}/memories?forgotten=true")
        # What no page shows, and what a cut of the story goes back to.
        [row] = here("SELECT * FROM conversations WHERE id = ?", listed["id"])
        facts = rows_of("memories", listed["id"])
        for fact in facts:
            paths.name(fact["id"], f"{path}/fact:{fact['content']}")
            fact["is_pinned"] = bool(fact["is_pinned"])
            fact["earlier_corrections"] = json.loads(fact["earlier_corrections"])
        view["memory"][path] = {
            "position": row["memory_position"], "summary": row["summary"], "summary_own": row["summary_own"],
            "facts": facts, "summaries": rows_of("memory_summaries", listed["id"])}
    return await paths.told(client, view)


# --- What differs on purpose.

# What is there of a field that is not.
NONE = object()


class _TheMomentItCame:
    """A date of this test, as the database writes one."""

    since = ""

    def __eq__(self, other: object) -> bool:
        return isinstance(other, str) and bool(
            re.fullmatch(r"\d{4}(-\d\d){2}T\d\d(:\d\d){2}\+00:00", other)) and self.since <= other <= now_iso()

    def __repr__(self) -> str:
        return "the moment it came"


@pytest.fixture(autouse=True)
def _the_test_begins():
    _TheMomentItCame.since = now_iso()


@dataclass
class Differs:
    """Where, each ``*`` being every name or every rank; why; and what there is here, given what there is
    in the browser edition, what that is a field of, and the view as it is to be so far."""

    where: str
    why: str
    here: Callable[[Any, dict, dict], Any]


def the_picture(kind: str) -> Callable:
    """The one a card or a persona has in the file."""
    types = {image["id"]: image["type"] for image in of_kind("image")}
    has = {line["name"]: line["avatar"] and f"{types[line['avatar']]} {line['avatar']}" for line in of_kind(kind)}
    return lambda _, thing, view: has[thing["name"]]


def the_ways(there: list[dict], *_) -> list[dict]:
    light, balanced, *rest = there
    assert [way["id"] for way in there if way["overridden"]] == ["light", "balanced"]
    as_here = [{**way, **ways.BUILT_IN[way["id"]], "overridden": False, "conversations": 0}
               for way in (light, balanced)]
    return [*as_here, *rest,
            {**balanced, "id": f"way:{OWN}", "name": OWN, "built_in": False, "overridden": False}]


def the_ways_kept(_, settings, view: dict) -> dict:
    return {"overrides": {}, "custom": [
        {name: way[name] for name in ("id", "name", *ways.FIELDS)}
        for way in view["ways"]["ways"] if not way["built_in"]]}


def in_its_memory(field: str) -> Callable:
    return lambda _, conversation, view: view["memory"][conversation["id"]][field]


DIFFERS = [
    Differs("ways/default", "the way offered here stays", lambda *_: "balanced"),
    Differs("ways/ways", "the built-in ways are those of here, and one changed there that a story plays comes"
            " as one of the person's own; the other is told before the import", the_ways),
    Differs("settings/auto_memory", "the settings of here stay", lambda *_: True),
    Differs("settings/play_styles", "a page reads the ways apart", the_ways_kept),
    Differs("settings/default_play_style", "a page reads the ways apart", lambda *_: "balanced"),

    *(Differs(f"{part}/*/play_style", "the stories that played that way play it under its new name",
              lambda there, *_: f"way:{OWN}" if there == "balanced" else there)
      for part in ("list", "conversations")),
    *(Differs(f"{part}/*/persona_id", "one with none was played as the default one there, which may be another"
              " here", lambda there, *_: there or "persona:Tomas") for part in ("list", "conversations")),

    Differs("personas/*/avatar_url", "a list there has the small copy", the_picture("persona")),
    Differs("tiles/*/avatar_url", "a list there has the small copy", the_picture("character")),
    Differs("list/*/character/avatar_url", "a list there has the small copy", the_picture("character")),
    Differs("tiles/*/avatar_thumb_url", "the page makes it from the picture", lambda *_: None),
    *(Differs(f"{where}/{small}", "the page makes it from the picture", lambda *_: None)
      for where in ("characters/*", "list/*/character", "conversations/*/character")
      for small in ("avatar_thumb_url", "avatar_backdrop_url")),
    Differs("characters/*/incomplete", "what was lost there is told before the import", lambda *_: NONE),

    Differs("conversations/*/messages/*/meta/client_id", "only its page knew what it called the message",
            lambda *_: NONE),
    Differs("conversations/*/messages/*/meta/unanswered", "a model of the platform said why it did not answer,"
            " and none of here did", lambda there, *_: True if there != NONE and "message" in there else there),
    Differs("conversations/*/revision", "each database counts its own writes",
            lambda _, conversation, view: len(conversation["messages"])),
    Differs("conversations/*/memory_position", "the route gives the whole row", in_its_memory("position")),
    Differs("conversations/*/summary_own", "the route gives the whole row", in_its_memory("summary_own")),
    *(Differs(f"list/*/{field}", "the list gives the whole row",
              lambda _, listed, view, field=field: view["conversations"][listed["id"]][field])
      for field in ("summary", "summary_own", "memory_position", "author_note", "wallpaper_url",
                    "wallpaper_opacity", "revision")),

    Differs("characters/*/lore_entries/*/character_id", "the route gives the whole row",
            lambda _, entry, view: entry["id"].split("/")[0]),
    *(Differs(f"characters/*/lore_entries/*/{moment}", "there, an entry has none", lambda *_: _TheMomentItCame())
      for moment in ("created_at", "updated_at")),
    *(Differs(f"memory/*/facts/*/{field}", "left out there at its default",
              lambda there, *_, default=default: copy.copy(default) if there is NONE else there)
      for field, default in (("outdated_at", None), ("forgotten_at", None), ("earlier_corrections", []))),
    Differs("memory/*/facts/*/embedding", "worked out after the import, for a semantic memory", lambda *_: None),
]


def places(value: Any, steps: list[str]) -> Iterator[tuple[Any, Any]]:
    """What has the field a path ends with, or could, and that field."""
    step, *rest = steps
    if not rest:
        yield value, step
    elif step == "*":
        for inner in value.values() if isinstance(value, dict) else value:
            yield from places(inner, rest)
    elif step in value:
        yield from places(value[step], rest)


def at_home() -> dict:
    """What is to be shown here of the sample: what the browser edition shows of it, but for ``DIFFERS``."""
    view = {part: copy.deepcopy(told) for part, told in SHOWN_THERE.items() if part != "asked"}
    for differs in DIFFERS:
        before = copy.deepcopy(view)
        for thing, field in places(view, differs.where.split("/")):
            if (now := differs.here(thing.get(field, NONE), thing, view)) is NONE:
                thing.pop(field, None)
            else:
                thing[field] = now
        assert view != before, f"{differs.where} is the same on both sides: {differs.why}"
    return view


def differences(there: Any, now: Any, at: str = "") -> Iterator[str]:
    """Each place where two views differ. A yes is no 1, as JSON has it, but 1 is 1.0."""
    if isinstance(there, dict) and isinstance(now, dict):
        for name in dict.fromkeys((*there, *now)):
            yield from differences(there.get(name, NONE), now.get(name, NONE), f"{at}/{name}")
    elif isinstance(there, list) and isinstance(now, list) and len(there) == len(now):
        for rank, pair in enumerate(zip(there, now, strict=True)):
            yield from differences(*pair, f"{at}/{rank}")
    elif there != now or isinstance(there, bool) != isinstance(now, bool):
        told = ["nothing" if one is NONE else repr(one) for one in (there, now)]
        yield f"{at}: {told[0]} was to be shown, {told[1]} is"


async def test_what_was_shown_there_is_shown_here(client):
    await imported(client, *SAMPLE, labels=LABELS)
    assert list(differences(at_home(), await shown(client))) == []
    # Each picture once, however many show it.
    assert len(pictures_here()) == len(of_kind("image")) == 3


async def test_a_story_played_as_another_than_the_default_persona_still_is(client):
    """In the sample, the one that names its persona names the default one."""
    await imported(client, whole(changed("conversation", persona="id-6")), labels=LABELS)
    view, night = at_home(), "conversation:The night of the storm"
    for told in (view["conversations"][night], *view["list"]):
        if told["id"] == night:
            told["persona_id"] = "persona:Iris"
    assert list(differences(view, await shown(client))) == []


# --- What the model is asked.


class Asked(FakeProvider):
    """Keeps what it is asked, and answers nothing."""

    async def stream_chat(self, payload):
        FakeProvider.captured.setdefault("asked", []).append(payload)
        raise ProviderError("It answers nobody.")
        yield


async def test_the_model_is_asked_here_what_it_would_be_asked_there(client, monkeypatch):
    """Word for word, for the next reply of each story and the next pass of its memory: the same card, its
    choices drawn the same, the same persona and way, the same facts in the same order. The AI is one
    just added, of which nothing was learned: it reads as much at once as the platform's model is
    counted for there."""
    monkeypatch.setattr("app.services.chat_service.get_provider", Asked)
    monkeypatch.setattr("app.services.memory_service.get_provider", Asked)
    await add_model(client, base_url=HOSTED, as_added=True)
    await imported(client, *SAMPLE, labels=LABELS)
    await no_memory_pass(client)
    paths = Paths()
    for title, story in {line["title"]: local_ids("conversation")[line["id"]] for line in of_kind("conversation")}.items():
        paths.name(story, f"conversation:{title or 'with The ferryman'}")
        for fact in rows_of("memories", story):
            paths.name(fact["id"], f"{paths[story]}/fact:{fact['content']}")

    async def told(ask) -> dict:
        """What the model is asked first by a request."""
        FakeProvider.captured["asked"] = []
        await ask
        return await paths.told(client, json.loads(json.dumps(asdict(FakeProvider.captured["asked"][0]))))

    asked = {}
    for story, path in [(its_id, path) for its_id, path in paths.items() if "/" not in path]:
        said, address = SHOWN_THERE["asked"][path]["said"], f"/api/conversations/{story}"
        adjusted = (await got(client, address))["play_overrides"]
        reply = await told(send(client, story, said))
        memory_pass = await told(client.post(f"{address}/memories/extract"))
        # Said again, rereading two messages only.
        [*_, last] = await messages_of(client, story)
        assert (await client.delete(f"/api/messages/{last['id']}")).status_code == 204
        resp = await client.patch(address, json={"play_overrides": {**(adjusted or {}), "history_limit": 2}})
        assert resp.status_code == 200, resp.text
        asked[path] = {"said": said, "reply": reply, "rereading_two": await told(send(client, story, said)),
                       "memory_pass": memory_pass}
    assert list(differences(SHOWN_THERE["asked"], asked)) == []


# --- Imported again.


def every_row() -> dict[str, list[dict]]:
    """Every table of the person's database, row by row."""
    names = here("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    return {name: here(f"SELECT rowid AS place, * FROM {name} ORDER BY rowid")
            for name in (row["name"] for row in names)}


async def test_imported_again_it_brings_nothing_and_nothing_moves(client):
    await imported(client, *SAMPLE, labels=LABELS)
    # Seen first, as the list of the cards writes down what it draws of each.
    view, rows, pictures = await shown(client), every_row(), pictures_here()
    again = await imported(client, *SAMPLE, labels=LABELS)
    assert not any(again["done"]["counts"].values())
    after = every_row()
    # That it was done is all there is to tell.
    assert [row["id"] for row in after.pop("imports")[1:]] == [again["id"]]
    assert after == {name: held for name, held in rows.items() if name != "imports"}
    assert pictures_here() == pictures and await shown(client) == view


async def test_a_story_that_went_on_there_comes_beside_the_one_there_is(client):
    await imported(client, *SAMPLE, labels=LABELS)
    before = await shown(client)
    lines = changed("conversation", title="The storm, told again")
    said = await imported(client, whole(lines), labels=LABELS)
    assert {kind: n for kind, n in said["done"]["counts"].items() if n} == {
        "conversations": 1, "messages": 8, "facts": 3, "images": 1}
    after = await shown(client)
    was, now = "conversation:The night of the storm", "conversation:The storm, told again"
    for part in ("conversations", "facts", "forgotten", "memory"):
        copied = json.dumps(after[part].pop(now), ensure_ascii=False)
        assert after[part] == before[part]
        # The same story, under its other name, with the card and the persona there were.
        told = json.dumps(before[part][was], ensure_ascii=False).replace(f'"{was}', f'"{now}')
        assert copied == told.replace(json.dumps("The night of the storm"), json.dumps("The storm, told again"))
    assert (after["characters"], after["personas"]) == (before["characters"], before["personas"])


async def test_what_was_deleted_here_comes_back_only_with_a_story_that_went_on(client):
    await imported(client, *SAMPLE, labels=LABELS)
    inn = "character:The Tide House"
    resp = await client.delete(f"/api/characters/{local_ids('character')['id-7']}")
    assert resp.status_code == 204
    left = await shown(client)
    assert inn not in left["characters"] and len(left["list"]) == 1
    assert not any((await imported(client, *SAMPLE, labels=LABELS))["done"]["counts"].values())
    assert await shown(client) == left

    # Its other story has not changed, and stays away.
    await imported(client, whole(changed("conversation", author_note="The wind stops.")), labels=LABELS)
    after, whole_again = await shown(client), at_home()
    night = "conversation:The night of the storm"
    whole_again["conversations"][night]["author_note"] = "The wind stops."
    assert set(after["conversations"]) == {night, "conversation:with The ferryman"}
    for part, name in (("characters", inn), ("files", inn), ("conversations", night), ("facts", night),
                       ("forgotten", night), ("memory", night)):
        assert list(differences(whole_again[part][name], after[part][name])) == []


# --- Beside what there is.


async def test_nothing_there_is_here_moves(client, monkeypatch):
    """Each row stays as it was, but for the ways that come, which are added to those there are."""
    monkeypatch.setattr("app.services.chat_service.get_provider", Asked)
    story = await setup_conversation(client)
    await no_memory_pass(client)
    for address, body in (
            (f"/api/conversations/{story['id']}/memories", {"content": "Alex cannot swim.", "is_pinned": True}),
            ("/api/ways", {"from": "immersive", "name": "Slow evenings"}),
            ("/api/personas", {"name": "Tomas"})):
        resp = await client.post(address, json=body)
        assert resp.status_code == 201, resp.text
    for address, body in (("/api/settings", {"global_instructions": "No rain."}),
                          ("/api/ways/balanced", {"history_limit": 5})):
        resp = await client.put(address, json=body)
        assert resp.status_code == 200, resp.text
    resp = await client.post(f"/api/characters/{story['character_id']}/avatar", files={"file": ("a.png", PNG, "image/png")})
    assert resp.status_code == 200, resp.text
    await send(client, story["id"])
    rows, view = every_row(), await got(client, f"/api/conversations/{story['id']}")
    pictures = {name: (media_dir() / name).read_bytes() for name in pictures_here()}

    await imported(client, *SAMPLE, labels=LABELS)

    after = every_row()
    [styles] = [row for row in after["settings"] if row["key"] == "play_styles"]
    [own] = [row for row in rows["settings"] if row["key"] == "play_styles"]
    kept, added = json.loads(own["value"]), json.loads(styles["value"])
    assert added == {**kept, "custom": [*kept["custom"], *added["custom"][1:]]}
    assert [way["name"] for way in added["custom"][1:]] == ["Slow evenings", "Everything", OWN]
    styles["value"] = own["value"]
    for table, held in rows.items():
        assert after[table][:len(held)] == held, table
    more = {table: len(after[table]) - len(held) for table, held in rows.items()}
    assert {table: n for table, n in more.items() if n} == {
        "characters": 2, "character_cards": 1, "lore_entries": 2, "personas": 2, "conversations": 3,
        "messages": 11, "memories": 7, "memory_summaries": 4, "imports": 1, "imported_ids": 10}
    assert len(pictures) == 1 and len(pictures_here()) == 4
    assert {name: (media_dir() / name).read_bytes() for name in pictures} == pictures
    assert await got(client, f"/api/conversations/{story['id']}") == view
    # The persona marked here stays the one marked, and the stories that came are played as theirs.
    assert [p["name"] for p in await got(client, "/api/personas") if p["is_default"]] == ["Alex"]
    came = local_ids("conversation")["id-24"]
    theirs = (await got(client, f"/api/conversations/{came}"))["persona_id"]
    assert theirs == local_ids("persona")["id-5"]
