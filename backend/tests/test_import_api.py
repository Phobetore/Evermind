"""An export imported over the API (docs/EXPORT-FORMAT.md, "Importing over the API"): sent, checked, read
by a person, written on their yes, and every way it can end told by a name. One at a time, beside a
person who goes on playing."""

import asyncio
import contextlib
import gzip
import json
import re
import socket
import sqlite3
import tempfile
import threading
import time
from pathlib import Path

import pytest
import uvicorn

from app import errors, server
from app.config import data_dir
from app.main import create_app, lifespan
from app.prompting import embeddings, payloads, ways
from app.prompting.macros import expand_macros
from app.services import (
    calls,
    disk_room,
    import_receiving,
    importer,
    imports,
    learning,
    memory_service,
    turns,
)
from app.services import import_staging as staging
from app.services import import_writing as writing

from .conftest import FakeProvider, messages_of, send, setup_conversation, within
from .test_cached_story import cached_by_length, replying, usage_of
from .test_import_reading import HEADER, LINES, SAMPLE, newer, part, whole
from .test_import_staging import (
    Disk,
    Meanwhile,
    changed,
    delete_here,
    do,
    everything,
    here,
    large,
    left_by_nothing,
    local_ids,
    more_of_a_story,
    of_kind,
    pictures_here,
    playing,
    set_here,
    settings_here,
    used,
)
from .test_my_ais_api import HOSTED, add_model
from .test_ways_api import no_memory_pass

PAGE = Path(__file__).parents[2] / "docs" / "EXPORT-FORMAT.md"
EVERY_ROUTE = [("POST", "/api/imports"), ("GET", "/api/imports"), ("GET", "/api/imports/place?size=1"),
               ("GET", "/api/imports/x"), ("POST", "/api/imports/x/confirm"), ("DELETE", "/api/imports/x")]


@pytest.fixture(autouse=True)
def _no_system_folder_for_the_files(request, monkeypatch):
    """The files are written once, where they stay: none goes through the folder of the system."""
    def refused(*given, **more):
        raise AssertionError("a file of the system's was asked for")

    for name in ("SpooledTemporaryFile", "TemporaryFile", "NamedTemporaryFile", "mkstemp"):
        monkeypatch.setattr(tempfile, name, refused)
    monkeypatch.setattr("starlette.formparsers.SpooledTemporaryFile", refused)


@pytest.fixture()
async def clock(monkeypatch) -> list[float]:
    """How many seconds the event loop's clock is ahead: moved, instead of waited for."""
    loop, ahead = asyncio.get_running_loop(), [0.0]
    now = loop.time
    monkeypatch.setattr(loop, "time", lambda: now() + ahead[0])
    return ahead


async def ask(client, *held: bytes, labels=None):
    return await client.post(
        "/api/imports", data=None if labels is None else {"labels": json.dumps(labels)},
        files=[("files", (f"evermind-{n}.evermind", data)) for n, data in enumerate(held)])


async def sent(client, *held: bytes, labels=None) -> str:
    """The id of an import that was taken."""
    resp = await ask(client, *held, labels=labels)
    assert resp.status_code == 202, resp.text
    assert list(resp.json()) == ["id"]
    return resp.json()["id"]


async def state_of(client, import_id: str) -> dict:
    resp = await client.get(f"/api/imports/{import_id}")
    assert resp.status_code == 200, resp.text
    return resp.json()


async def until(client, import_id: str, *states: str) -> dict:
    """What is said of an import once it is in one of these states."""
    async def reached() -> dict:
        while (said := await state_of(client, import_id))["state"] not in states:
            await asyncio.sleep(0.01)
        return said

    return await within(20, reached())


async def ready(client, *held: bytes, labels=None) -> dict:
    said = await until(client, await sent(client, *held, labels=labels), "ready", "failed")
    assert said["state"] == "ready", said
    return said


async def imported(client, *held: bytes, labels=None) -> dict:
    """An import from its files to its end."""
    said = await ready(client, *held, labels=labels)
    resp = await client.post(f"/api/imports/{said['id']}/confirm")
    assert resp.status_code == 202, resp.text
    said = await until(client, said["id"], "done", "failed")
    assert said["state"] == "done", said
    return said


async def ended(client, *held: bytes) -> dict:
    """The error of an import that fails while it is checked."""
    said = await until(client, await sent(client, *held), "ready", "failed")
    assert (said["state"], said["preview"], said["done"]) == ("failed", None, None)
    assert said["error"].pop("error")
    return said["error"]


def nothing_under_way() -> bool:
    return all(job.ended is not None for job in imports._jobs.values())


# --- From the files to the stories.


async def test_an_export_comes_home_and_is_read_there(client):
    import_id = await sent(client, *SAMPLE[::-1], labels={"balanced": "Équilibré (Anna)"})
    said = await until(client, import_id, "ready")
    assert list(said) == ["id", "state", "read", "total", "preview", "done", "error"]
    assert said["read"] == said["total"] == sum(map(len, SAMPLE))
    assert (said["done"], said["error"]) == (None, None)
    assert said["preview"]["characters"] == {"new": 2, "same": 0, "copies": 0}
    # Nothing has come yet.
    assert (await client.get("/api/conversations")).json() == []
    assert (await client.get("/api/imports")).json() == []

    resp = await client.post(f"/api/imports/{import_id}/confirm")
    assert (resp.status_code, resp.json()["state"]) == (202, "writing")
    said = await until(client, import_id, "done")
    assert said["error"] is None and said["preview"]["messages"] == 11
    assert said["done"] == {
        "id": import_id, "exported_at": HEADER["created_at"],
        "imported_at": said["done"]["imported_at"],
        "counts": {"characters": 2, "personas": 2, "conversations": 3, "ways": 3, "messages": 11,
                   "facts": 5, "images": 3}}
    assert (await client.get("/api/imports")).json() == [said["done"]]

    listed = (await client.get("/api/conversations")).json()
    assert sorted(c["title"] for c in listed) == sorted(line["title"] for line in of_kind("conversation"))
    story = next(c for c in listed if c["title"] == "The night of the storm")
    told = await messages_of(client, story["id"])
    lines = [line for line in of_kind("message") if line["conversation"] == "id-9"]
    assert [(m["position"], m["variants"], m["active_index"]) for m in told] == [
        (line["position"], line["variants"], line["active_index"]) for line in lines]
    assert "Équilibré (Anna)" in [way["name"] for way in (await client.get("/api/ways")).json()["ways"]]
    for address in [c["avatar_url"] for c in (await client.get("/api/characters")).json() if c["avatar_url"]]:
        assert (await client.get("/" + address)).status_code == 200
    assert left_by_nothing(pictures_here())


async def test_importing_again_brings_only_what_changed_and_the_list_has_both(client):
    first = await imported(client, *SAMPLE)
    before = everything()
    said = await ready(client, *SAMPLE)
    assert {kind: said["preview"][kind]["same"] for kind in ("characters", "personas", "conversations", "ways")} == {
        "characters": 2, "personas": 2, "conversations": 3, "ways": 2}
    assert said["preview"]["last_import"] == {
        name: first["done"][name] for name in ("exported_at", "imported_at", "counts")}
    assert everything() == before
    assert (await client.delete(f"/api/imports/{said['id']}")).status_code == 204
    second = await imported(client, gzip.compress(whole(changed("conversation", title="The storm"))))
    assert second["done"]["counts"]["conversations"] == 1
    assert (await client.get("/api/imports")).json() == [second["done"], first["done"]]


async def test_of_two_imports_done_in_one_second_the_last_written_is_told_first(client):
    for n in range(3):
        do("INSERT INTO imports VALUES (?, 'e', 's', 'x', '2026-12-20', '{}')", f"i{n}")
    assert [done["id"] for done in (await client.get("/api/imports")).json()] == ["i2", "i1", "i0"]


async def test_the_imports_done_are_known_after_the_server_stopped(make_client):
    async with make_client() as client:
        done = (await imported(client, *SAMPLE))["done"]
    imports._jobs.clear()
    async with make_client() as client:
        # The page that asked for it finds nothing of it but there.
        resp = await client.get(f"/api/imports/{done['id']}")
        assert (resp.status_code, resp.json()) == (
            404, {"error": "Import not found.", "kind": "not_found", "resource": "import"})
        assert (await client.get("/api/imports")).json() == [done]


async def test_an_end_is_told_for_a_while_then_forgotten(client, monkeypatch):
    now = [0.0]
    monkeypatch.setattr(imports, "_now", lambda: now[0])
    first = await sent(client, b"a film")
    await until(client, first, "failed")
    now[0] += imports._KEEP_SECONDS - 1
    assert (await state_of(client, first))["state"] == "failed"
    now[0] += 1
    assert (await client.get(f"/api/imports/{first}")).status_code == 404
    monkeypatch.setattr(imports, "_KEEP_AT_MOST", 2)
    many = []
    for _ in range(4):
        many.append(await sent(client, b"a film"))
        await until(client, many[-1], "failed")
        now[0] += 1
    assert [(await client.get(f"/api/imports/{one}")).status_code for one in many] == [404, 404, 200, 200]


async def test_how_far_it_is_is_said_while_it_is_checked(client, monkeypatch):
    look, go_on = threading.Event(), threading.Event()
    choose = staging._Staging._fact

    def held(self, *given):
        if not look.is_set():
            look.set()
            go_on.wait(20)
        return choose(self, *given)

    monkeypatch.setattr(staging._Staging, "_fact", held)
    import_id = await sent(client, *SAMPLE)
    await asyncio.to_thread(look.wait, 20)
    said = await state_of(client, import_id)
    go_on.set()
    assert (said["state"], said["preview"], said["error"], said["done"]) == ("checking", None, None, None)
    assert 0 < said["read"] <= said["total"] == sum(map(len, SAMPLE))
    await until(client, import_id, "ready")


# --- What is refused, and what fails.


async def test_each_way_the_files_are_wrong_is_told_by_its_name_and_by_where(client):
    film, other = b"a film", part(LINES, 1, True, {}).replace(b'"export":"', b'"export":"other-', 1)
    assert await ended(client, SAMPLE[0], film) == {"kind": "import_not_evermind", "params": {"file": 2}}
    assert await ended(client, newer(SAMPLE[0])) == {"kind": "import_newer", "params": {"version": 2, "file": 1}}
    assert await ended(client, SAMPLE[0], other) == {"kind": "import_mixed", "params": {"file": 2}}
    assert await ended(client, SAMPLE[1]) == {
        "kind": "import_parts_missing", "params": {"missing": "1", "count": 1}}
    assert await ended(client, SAMPLE[0], SAMPLE[1][:-200]) == {"kind": "import_part_cut", "params": {"part": 2}}
    assert await ended(client, whole(changed("persona", name=""))) == {
        "kind": "import_damaged", "params": {"part": 1, "what": "persona"}}
    assert left_by_nothing(set()) and nothing_under_way()


async def test_a_disk_too_full_is_told_at_the_yes_with_what_is_lacking(client, monkeypatch):
    said = await ready(client, *SAMPLE)
    before = everything()
    monkeypatch.setattr(disk_room.shutil, "disk_usage", Disk(used() + 1000))
    assert (await client.post(f"/api/imports/{said['id']}/confirm")).status_code == 202
    said = await until(client, said["id"], "failed")
    assert said["error"]["kind"] == "import_no_room" and said["error"]["params"]["to_free"] > 1_000_000
    assert everything() == before and left_by_nothing(set())


ENDS = {
    "no memory": (MemoryError(), "import_no_memory"),
    "a disk that fails": (OSError(5, "Input/output error", "The night of the storm"), "import_failed"),
    "a full disk": (OSError(28, "No space left on device"), "import_no_room"),
    "a database that refuses": (sqlite3.OperationalError("disk I/O error"), "import_failed"),
    "a damaged database": (sqlite3.DatabaseError("database disk image is malformed"), "import_failed"),
    "a value too large": (OverflowError("string longer than INT_MAX bytes"), "import_damaged"),
    "a fault of ours": (KeyError("The night of the storm"), "import_failed"),
}


@pytest.mark.parametrize("ending", ENDS)
@pytest.mark.parametrize("at", ["checked", "written"])
async def test_every_end_is_told_and_nothing_is_left(client, monkeypatch, caplog, ending, at):
    """Never a state that stays, nor a word of the person's in the log."""
    error, kind = ENDS[ending]

    def broken(*given):
        raise error

    with monkeypatch.context() as patched:
        if at == "checked":
            patched.setattr(staging._Staging, "_tie", broken)
            before = everything()
            said = await until(client, await sent(client, *SAMPLE), "ready", "failed")
        else:
            said = await ready(client, *SAMPLE)
            before = everything()
            patched.setattr(writing, "_check", broken)
            assert (await client.post(f"/api/imports/{said['id']}/confirm")).status_code == 202
            said = await until(client, said["id"], "done", "failed")
    assert (said["state"], said["error"]["kind"], said["done"]) == ("failed", kind, None)
    assert said["error"]["error"] and "storm" not in json.dumps(said["error"])
    assert everything() == before and left_by_nothing(set())
    assert "storm" not in caplog.text and kind in caplog.text
    # And the next one is taken.
    assert (await imported(client, *SAMPLE))["state"] == "done"


async def test_the_log_says_where_a_fault_is_and_nothing_of_what_was_read(client, monkeypatch, caplog):
    def broken(self, line, held):
        raise ValueError(f"not a title: {line.title}")

    monkeypatch.setattr(staging._Staging, "_conversation", broken)
    assert (await ended(client, *SAMPLE))["kind"] == "import_failed"
    assert "ValueError" in caplog.text and "import_staging.py" in caplog.text
    assert "storm" not in caplog.text


async def test_the_files_emptied_or_removed_meanwhile_end_the_import(client, monkeypatch):
    for spoil in (lambda path: path.write_bytes(b""), Path.unlink):
        made = imports.ExportReading

        def meanwhile(paths, stop, spoil=spoil, made=made):
            reading = made(paths, stop)
            spoil(paths[-1])
            return reading

        with monkeypatch.context() as patched:
            patched.setattr(imports, "ExportReading", meanwhile)
            assert (await ended(client, *SAMPLE))["kind"] in ("import_not_evermind", "import_failed")
        assert left_by_nothing(set())


async def test_a_character_deleted_here_before_the_yes_makes_the_import_stale(client):
    await imported(client, *SAMPLE)
    said = await ready(client, whole(changed("conversation", title="The storm")))
    delete_here("character", of_kind("conversation")[0]["character"])
    before = everything()
    await client.post(f"/api/imports/{said['id']}/confirm")
    said = await until(client, said["id"], "done", "failed")
    assert said["error"]["kind"] == "import_stale" and "params" not in said["error"]
    assert everything() == before
    # Imported again, it brings her too.
    said = await imported(client, whole(changed("conversation", title="The storm")))
    assert said["done"]["counts"]["characters"] == 1


async def test_what_is_changed_here_before_the_yes_is_kept(client):
    said = await ready(client, *SAMPLE)
    made = (await client.post("/api/ways", json={"from": "light", "name": "Mine"})).json()
    await client.put("/api/ways/maximum", json={"history_limit": 3})
    await client.put("/api/settings", json={"global_instructions": "Be brief."})
    await client.post(f"/api/imports/{said['id']}/confirm")
    await until(client, said["id"], "done")
    styles = settings_here()["play_styles"]
    assert styles["overrides"] == {"maximum": {"history_limit": 3}}
    assert styles["custom"][0]["id"] == made["id"] and len(styles["custom"]) == 4
    assert settings_here()["global_instructions"] == "Be brief."


async def test_an_import_whose_writing_nobody_can_tell_of_says_so(client, monkeypatch):
    said = await ready(client, *SAMPLE)

    def unreadable(*given):
        raise sqlite3.OperationalError("unable to open database file")

    with monkeypatch.context() as patched:
        patched.setattr(writing, "_write", unreadable)
        patched.setattr(writing, "home", unreadable)
        await client.post(f"/api/imports/{said['id']}/confirm")
        said = await until(client, said["id"], "done", "failed")
    assert said["error"]["kind"] == "import_unsure"
    assert not left_by_nothing(set())
    async with lifespan(None):  # the next start
        assert left_by_nothing(set())


# --- The yes, and the no.


async def test_an_import_given_up_leaves_nothing_and_another_is_taken_at_once(client):
    before = everything()
    said = await ready(client, *SAMPLE)
    assert len(pictures_here()) == 3
    for _ in range(2):  # a no whose answer was lost is said again
        assert (await client.delete(f"/api/imports/{said['id']}")).status_code == 204
        assert (await state_of(client, said["id"]))["state"] == "cancelled"
    assert everything() == before and left_by_nothing(set())
    resp = await client.post(f"/api/imports/{said['id']}/confirm")
    assert (resp.status_code, resp.json()["kind"]) == (409, "import_moved_on")
    await imported(client, *SAMPLE)


async def test_one_given_up_while_it_is_checked_stops_there(client, monkeypatch):
    reading, go_on, lines = threading.Event(), threading.Event(), []
    message = staging._Staging._message

    def held(self, *given):
        lines.append(1)
        reading.set()
        go_on.wait(20)
        return message(self, *given)

    monkeypatch.setattr(staging._Staging, "_message", held)
    import_id = await sent(client, whole(large(3)))
    await asyncio.to_thread(reading.wait, 20)
    assert (await client.post(f"/api/imports/{import_id}/confirm")).json()["kind"] == "import_moved_on"
    asked = asyncio.create_task(client.delete(f"/api/imports/{import_id}"))
    while not imports._jobs[import_id].stop.is_set():
        await asyncio.sleep(0.01)
    assert not asked.done()  # it answers once nothing is left
    go_on.set()
    assert (await within(20, asked)).status_code == 204 and lines == [1]
    said = await state_of(client, import_id)
    assert (said["state"], said["preview"], said["error"]) == ("cancelled", None, None)
    assert 0 < said["read"] < said["total"]
    assert left_by_nothing(set())


async def held_at_the_writing(client, monkeypatch) -> tuple[dict, threading.Event]:
    """An import confirmed, in the middle of its writing until the event is set."""
    said, writes, go_on = await ready(client, *SAMPLE), threading.Event(), threading.Event()
    check = writing._check

    def held(*given):
        writes.set()
        go_on.wait(20)
        return check(*given)

    monkeypatch.setattr(writing, "_check", held)
    assert (await client.post(f"/api/imports/{said['id']}/confirm")).status_code == 202
    await asyncio.to_thread(writes.wait, 20)
    return said, go_on


async def test_one_that_is_being_written_can_no_longer_be_given_up(client, monkeypatch):
    said, go_on = await held_at_the_writing(client, monkeypatch)
    url = f"/api/imports/{said['id']}"
    resp = await client.delete(url)
    assert (resp.status_code, resp.json()["kind"]) == (409, "import_moved_on")
    # A yes whose answer was lost is said again, and is the same yes.
    again = await client.post(f"{url}/confirm")
    assert (again.status_code, again.json()["state"]) == (202, "writing")
    go_on.set()
    await until(client, said["id"], "done")
    assert (await client.delete(url)).status_code == 409
    again = await client.post(f"{url}/confirm")
    assert (again.status_code, again.json()["state"]) == (202, "done")
    assert len(here("SELECT * FROM imports")) == 1


async def test_one_that_waits_too_long_for_a_yes_is_given_up(client, clock):
    before = everything()
    import_id = (await ready(client, *SAMPLE))["id"]
    clock[0] += imports.READY_KEPT_S - 60
    await asyncio.sleep(0.05)
    assert (await state_of(client, import_id))["state"] == "ready"
    clock[0] += 60
    said = await until(client, import_id, "failed")
    assert said["error"]["kind"] == "import_expired"
    assert everything() == before and left_by_nothing(set())
    # The yes that comes after is answered by why there is nothing left to say it to.
    resp = await client.post(f"/api/imports/{said['id']}/confirm")
    assert (resp.status_code, resp.json()) == (409, said["error"])
    assert (await client.delete(f"/api/imports/{said['id']}")).status_code == 204


async def test_a_yes_said_while_one_that_waited_is_given_up_is_no_yes(client, monkeypatch):
    monkeypatch.setattr(imports, "READY_KEPT_S", 0.1)
    undone, go_on = threading.Event(), threading.Event()

    def held(folder):
        undone.set()
        go_on.wait(20)
        return staging.undo(folder)

    monkeypatch.setattr(imports, "undo", held)
    import_id = await sent(client, *SAMPLE)
    await asyncio.to_thread(undone.wait, 20)
    resp = await client.post(f"/api/imports/{import_id}/confirm")
    assert (resp.status_code, resp.json()["kind"]) == (409, "import_moved_on")
    go_on.set()
    await until(client, import_id, "failed")
    assert left_by_nothing(set()) and not here("SELECT * FROM imports")


async def test_one_import_at_a_time_and_the_second_is_told_which_the_first_is(client):
    said = await ready(client, *SAMPLE)
    for _ in range(2):
        resp = await ask(client, *SAMPLE)
        assert (resp.status_code, resp.json()) == (409, {
            "error": "Another import is not finished.", "kind": "import_running",
            "params": {"id": said["id"]}})
    assert [path.name for path in (data_dir() / "imports").iterdir()] == [said["id"]]
    await client.post(f"/api/imports/{said['id']}/confirm")
    await until(client, said["id"], "done")
    await ready(client, *SAMPLE)


async def test_a_page_asks_first_whether_its_files_would_be_taken(client, monkeypatch):
    """A browser reads no answer before it has sent a whole body: told of it then, a person would have
    waited for nothing, and on a slow link would be told that the connection was lost."""
    async def asked(size) -> tuple[int, dict | None]:
        resp = await client.get("/api/imports/place", params={"size": size})
        return resp.status_code, resp.json() if resp.content else None

    assert await asked(1_000_000) == (204, None)
    assert left_by_nothing(set()) and nothing_under_way()
    monkeypatch.setattr(disk_room.shutil, "disk_usage", Disk(
        used() + disk_room.SPARE + staging.size_of_home() + 1_000_000))
    assert await asked(900_000) == (204, None)
    status, said = await asked(1_100_000)
    assert (status, said["kind"]) == (400, "import_no_room") and "params" not in said


async def test_a_page_that_lost_its_import_finds_it_by_asking_for_the_place(client):
    said = await ready(client, *SAMPLE)
    resp = await client.get("/api/imports/place", params={"size": 1})
    assert (resp.status_code, resp.json()) == (
        409, (await ask(client, *SAMPLE)).json()) and resp.json()["params"] == {"id": said["id"]}


@pytest.mark.parametrize(("error", "kind"), [
    (OSError(5, "Input/output error", "a title"), "import_failed"), (MemoryError(), "import_no_memory")])
async def test_a_fault_as_the_place_is_asked_for_is_told_like_any_other(client, monkeypatch, caplog, error, kind):
    def broken(size):
        raise error

    monkeypatch.setattr(imports, "room_for", broken)
    resp = await client.get("/api/imports/place", params={"size": 1})
    assert (resp.status_code, resp.json()["kind"]) == (400, kind)
    assert kind in caplog.text and "title" not in caplog.text + resp.text


@pytest.mark.parametrize("query", ["", "?size=-1", "?size=much"])
async def test_the_place_is_asked_for_with_a_size(client, query):
    assert (await client.get(f"/api/imports/place{query}")).status_code == 422


async def test_an_import_nobody_knows_is_not_found(client):
    for method, url in EVERY_ROUTE[3:]:
        resp = await client.request(method, url)
        assert (resp.status_code, resp.json()["resource"]) == (404, "import")


# --- What is sent.


def a_form(*named: tuple[str, bytes], boundary: bytes = b"xYz") -> bytes:
    """The body of a form, as a browser writes it."""
    return b"".join(
        b'--%b\r\nContent-Disposition: form-data; name="%b"; filename="a.evermind"\r\n\r\n%b\r\n' % (
            boundary, name.encode(), held) for name, held in named) + b"--%b--\r\n" % boundary


FORM = {"content-type": "multipart/form-data; boundary=xYz"}


async def test_the_names_of_the_ways_may_come_after_the_files(client):
    body = a_form(("files", SAMPLE[0]), ("other", b"left alone" * 99), ("files", SAMPLE[1]),
                  ("labels", json.dumps({"balanced": "Équilibré"}).encode()))
    resp = await client.post("/api/imports", content=body, headers=FORM)
    assert resp.status_code == 202, resp.text
    await until(client, resp.json()["id"], "ready")
    folder = data_dir() / "imports" / resp.json()["id"]
    # What was received is needed no more once it is ready.
    assert [path.name for path in folder.iterdir()] == ["staged.db"]
    await client.post(f"/api/imports/{resp.json()['id']}/confirm")
    await until(client, resp.json()["id"], "done")
    assert "Équilibré" in [way["name"] for way in settings_here()["play_styles"]["custom"]]


@pytest.mark.parametrize(("body", "headers"), [
    (a_form(("files", SAMPLE[0]))[:-9], FORM), (a_form(("files", SAMPLE[0]))[:500], FORM), (b"", FORM),
    (b"no form at all", FORM), (a_form(), FORM), (a_form(("file", SAMPLE[0])), FORM),
    (a_form(("files", SAMPLE[0])), {"content-type": "multipart/form-data"}),
    (a_form(("files", SAMPLE[0])), {"content-type": "multipart/form-data; boundary=" + "x" * 999}),
    (a_form(("files", SAMPLE[0])), {"content-type": "application/octet-stream"}), (SAMPLE[0], {}),
    (b'{"files": []}', {"content-type": "application/json"}),
    (a_form(("files", SAMPLE[0]), ("labels", b"[1]")), FORM),
    (a_form(("files", SAMPLE[0]), ("labels", b"{\xff}")), FORM),
    (a_form(("files", SAMPLE[0]), ("labels", b'{"light": "' + b"x" * 99_000 + b'"}')), FORM),
    (a_form(*[("files", b"")] * 1001), FORM),
    (b"--xYz\r\nContent-Disposition: form-data; name=\"" + b"x" * 1_000_000, FORM),
    (b"--xYz\r\n" + b"X" * 1_000_000, FORM),
], ids=["no end", "cut", "nothing", "no form", "no file", "other name", "no boundary", "long boundary",
        "no form type", "no type", "json", "labels a list", "labels unreadable", "labels without end",
        "too many", "a header without end", "a name of one without end"])
async def test_what_is_no_form_of_files_is_refused_and_leaves_nothing(client, body, headers):
    resp = await client.post("/api/imports", content=body, headers=headers)
    assert (resp.status_code, resp.json()["kind"]) == (400, "import_not_received"), resp.text
    assert left_by_nothing(set()) and nothing_under_way()
    assert (await ask(client, *SAMPLE)).status_code == 202


async def test_a_name_that_cannot_be_written_does_not_come_to_fail_the_import(client):
    said = await imported(client, *SAMPLE, labels={"balanced": "Équilibré \ud83d"})
    assert said["done"]["counts"]["ways"] == 3
    assert "Balanced (Anna)" in [way["name"] for way in settings_here()["play_styles"]["custom"]]


async def test_a_slow_upload_is_taken_and_one_that_goes_silent_is_given_up(client, clock):
    """A phone that sleeps closes nothing: its connection stays, with nothing more to come."""
    body = a_form(*(("files", held) for held in SAMPLE))

    async def coming(pause: float):
        for at in range(0, len(body), 5_000):
            yield body[at:at + 5_000]
            clock[0] += pause
            for _ in range(5):  # the loop looks at what is due
                await asyncio.sleep(0)

    resp = await client.post("/api/imports", content=coming(import_receiving.SILENCE_S + 1), headers=FORM)
    assert (resp.status_code, resp.json()["kind"]) == (408, "import_not_received")
    assert left_by_nothing(set()) and nothing_under_way()
    assert len(body) > 15_000  # four times most of what it may be silent for, all together
    resp = await client.post("/api/imports", content=coming(import_receiving.SILENCE_S - 20), headers=FORM)
    assert resp.status_code == 202, resp.text


class Address(tuple):
    """Where a server of a test answers, what runs it and the thread it runs in."""

    running: uvicorn.Server
    thread: threading.Thread


@pytest.fixture()
def address(client):
    """The application on a real server of the loopback, whose connections can be cut."""
    running = uvicorn.Server(uvicorn.Config(create_app(), host="127.0.0.1", port=0, http=server.Protocol,
                                            lifespan="off", log_config=None))
    thread = threading.Thread(target=running.run, daemon=True)
    thread.start()
    while not running.started:
        time.sleep(0.01)
    where = Address(running.servers[0].sockets[0].getsockname()[:2])
    where.running, where.thread = running, thread
    yield where
    running.should_exit = True
    thread.join(10)


def begin(address, length: int | None, chunked: bool = False) -> socket.socket:
    """A connection that has sent the head of an upload and nothing of its body."""
    sock = socket.create_connection(address, timeout=10)
    size = b"Transfer-Encoding: chunked" if chunked else b"Content-Length: %d" % length
    sock.sendall(b"POST /api/imports HTTP/1.1\r\nHost: 127.0.0.1\r\n"
                 b"Content-Type: multipart/form-data; boundary=xYz\r\n" + size + b"\r\n\r\n")
    return sock


def answer(sock: socket.socket) -> tuple[int, dict]:
    data = b""
    while b"\r\n\r\n" not in data or not data.endswith(b"}"):
        chunk = sock.recv(65536)
        assert chunk, data
        data += chunk
    head, _, body = data.partition(b"\r\n\r\n")
    return int(head.split()[1]), json.loads(body)


def eventually(true) -> bool:
    for _ in range(500):
        if true():
            return True
        time.sleep(0.01)
    return False


def receiving() -> bool:
    folders = data_dir() / "imports"
    return folders.exists() and any(path.stat().st_size for path in folders.rglob("*.part"))


def test_an_upload_cut_half_way_leaves_nothing_and_the_next_is_taken_at_once(address, caplog):
    body = a_form(("files", SAMPLE[0] * 40))
    for _ in range(3):
        with begin(address, len(body)) as sock:
            sock.sendall(body[:len(body) // 2])
            assert eventually(receiving)
        assert eventually(lambda: left_by_nothing(set()))
        assert eventually(nothing_under_way)
    assert "import_not_received" in caplog.text and "import_failed" not in caplog.text
    whole_one = a_form(*(("files", held) for held in SAMPLE))
    with begin(address, len(whole_one)) as sock:
        sock.sendall(whole_one)
        assert answer(sock)[0] == 202


def test_an_upload_ends_as_the_server_begins_to_stop(address, caplog):
    """The stop waits for the requests under way, five seconds at the most: an upload would take them all."""
    running, thread = address.running, address.thread
    with begin(address, 900_000_000) as sock:
        sock.sendall(a_form(("files", b"x" * 100_000))[:50_000])
        assert eventually(receiving)
        running.should_exit = True
        until = time.monotonic() + 3
        with contextlib.suppress(OSError):  # it sends on until it is told
            while time.monotonic() < until:
                sock.sendall(b"x" * 4096)
                time.sleep(0.005)
        assert time.monotonic() < until
        thread.join(3)
        assert not thread.is_alive()
    assert left_by_nothing(set()) and nothing_under_way()
    assert "import_not_received" in caplog.text and "CancelledError" not in caplog.text


def test_a_connection_that_goes_silent_is_answered_and_lets_the_place_go(address, monkeypatch):
    monkeypatch.setattr(import_receiving, "SILENCE_S", 0.2)
    body = a_form(("files", SAMPLE[0] * 40))
    with begin(address, len(body)) as sock:
        sock.sendall(body[:400])
        status, said = answer(sock)
        assert (status, said["kind"]) == (408, "import_not_received")
        assert left_by_nothing(set()) and nothing_under_way()


def test_another_import_is_told_of_before_the_files_are_sent(address):
    body = a_form(("files", SAMPLE[0] * 40))
    with begin(address, len(body)) as first:
        first.sendall(body[:20_000])
        assert eventually(receiving)
        with begin(address, 10**12) as second:
            # Its files are not all here: it has no name to be asked by yet.
            assert answer(second) == (409, {"error": "Another import is not finished.", "kind": "import_running"})


def test_an_upload_the_disk_has_no_room_for_is_refused_before_it_is_sent(address, monkeypatch):
    set_here(global_instructions="Be brief. " * 300_000)

    def room_for(size: int) -> None:
        monkeypatch.setattr(disk_room.shutil, "disk_usage", Disk(
            used() + disk_room.SPARE + staging.size_of_home() + size))

    room_for(1_000_000)
    with begin(address, 1_000_001) as sock:
        status, said = answer(sock)
        assert (status, said["kind"]) == (400, "import_no_room") and "params" not in said
    assert not (data_dir() / "imports").exists() and nothing_under_way()
    room_for(1_000_000)
    with begin(address, 1_000_000) as sock, pytest.raises(TimeoutError):
        sock.settimeout(0.3)
        answer(sock)


def test_an_upload_that_does_not_say_its_length_stops_while_there_is_room(address, monkeypatch):
    monkeypatch.setattr(disk_room, "SPARE", 2_000_000)
    monkeypatch.setattr(disk_room, "STEP", 500_000)
    room = Disk(used() + staging.size_of_home() + 6_000_000)
    monkeypatch.setattr(disk_room.shutil, "disk_usage", room)
    most = []
    stat = room.__class__.__call__
    monkeypatch.setattr(Disk, "__call__", lambda self, folder: most.append(used()) or stat(self, folder))
    before = used()
    with begin(address, None, chunked=True) as sock:
        head = a_form(("files", b"")).partition(b"\r\n\r\n")[0] + b"\r\n\r\n"
        with contextlib.suppress(OSError):
            for piece in (head, *[b"x" * 100_000] * 200):
                sock.sendall(b"%x\r\n%b\r\n" % (len(piece), piece))
        with contextlib.suppress(OSError, AssertionError):
            status, said = answer(sock)
            assert (status, said["kind"]) == (400, "import_no_room")
    assert eventually(nothing_under_way) and eventually(lambda: left_by_nothing(set()))
    assert 2_000_000 < max(most) - before < 4_600_000


# --- Behind the password, and from no other page.


@pytest.mark.parametrize(("method", "url"), EVERY_ROUTE)
async def test_every_route_is_behind_the_password_and_refuses_another_origin(make_client, method, url):
    async with make_client(EVERMIND_GATE_PASSWORD="s3cret") as client:
        resp = await client.request(method, url, content=a_form(("files", SAMPLE[0])) if url == "/api/imports"
                                    and method == "POST" else None, headers=FORM)
        assert (resp.status_code, resp.json()["kind"]) == (401, "locked")
    async with make_client() as client:
        resp = await client.request(method, url, headers={**FORM, "origin": "http://evil.example"})
        assert resp.json().get("kind") == "cross_origin" if method != "GET" else resp.status_code != 403
    assert not (data_dir() / "imports").exists()


# --- Beside a person who goes on playing.


async def test_a_person_writes_while_an_import_is_checked_and_waits(client):
    import_id, meanwhile = await sent(client, gzip.compress(whole(more_of_a_story(15_000)), 1)), Meanwhile()
    while (await state_of(client, import_id))["state"] == "checking":
        resp = await meanwhile.write(client.post("/api/personas", json={"name": f"Alex {len(meanwhile.waits)}"}))
        assert resp.status_code == 201
    meanwhile.none_was_held_off(at_least=2)
    assert (await state_of(client, import_id))["state"] == "ready"
    assert (await client.post("/api/personas", json={"name": "Irene"})).status_code == 201
    await client.post(f"/api/imports/{import_id}/confirm")
    await until(client, import_id, "done")
    personas = (await client.get("/api/personas")).json()
    assert len(personas) == len(meanwhile.waits) + 3 and sum(p["is_default"] for p in personas) == 1


async def test_the_server_answers_while_an_import_is_written(client, monkeypatch):
    said, go_on = await held_at_the_writing(client, monkeypatch)
    assert (await within(20, client.get("/api/characters"))).json() == []
    asked = asyncio.create_task(client.post("/api/personas", json={"name": "Alex"}))
    await asyncio.sleep(0.2)
    assert not asked.done()  # it waits, and is not refused
    go_on.set()
    assert (await within(20, asked)).status_code == 201
    await until(client, said["id"], "done")


async def test_the_end_of_a_turn_read_before_an_import_is_read_again(client, monkeypatch):
    """What the next turn reads may have changed: a way, the general instructions."""
    said, go_on = await held_at_the_writing(client, monkeypatch)
    # A turn ends while it is written. Nothing but reads is asked for after.
    monkeypatch.setitem(turns._ends, "a story", {"writes": turns._writes})
    assert turns.end_of("a story") is not None
    go_on.set()
    await until(client, said["id"], "done")
    assert turns.end_of("a story") is None


# --- The server's stop, and its next start.


async def stopped_during(client, monkeypatch, state: str) -> str:
    """An import under way in that state as the server stops. Gives its id."""
    if state == "checking":
        import_id = await sent(client, gzip.compress(whole(large(30)), 1))
        assert (await state_of(client, import_id))["state"] == "checking"
        return import_id
    import_id = (await ready(client, gzip.compress(whole(large(30)), 1)))["id"]
    if state == "writing":
        inserting, add = asyncio.Event(), writing._add
        loop = asyncio.get_running_loop()

        def noted(db, how, table):
            if table == "messages":
                loop.call_soon_threadsafe(inserting.set)
            return add(db, how, table)

        monkeypatch.setattr(writing, "_add", noted)
        await client.post(f"/api/imports/{import_id}/confirm")
        await within(20, inserting.wait())
    return import_id


@pytest.mark.parametrize("state", ["checking", "ready", "writing"])
async def test_the_server_s_stop_ends_an_import_and_leaves_nothing_of_it(client, monkeypatch, state):
    before, life = everything(), lifespan(None)
    await life.__aenter__()
    import_id = await stopped_during(client, monkeypatch, state)
    await within(30, life.__aexit__(None, None, None))
    assert (await state_of(client, import_id))["state"] == "cancelled"
    assert everything() == before and left_by_nothing(set())


async def test_a_cancelled_import_waits_for_its_thread_and_leaves_nothing(client, monkeypatch):
    """The event loop cancels what is left as it ends. A thread goes on: its files are still open."""
    reading, go_on, fact = threading.Event(), threading.Event(), staging._Staging._fact

    def held(self, *given):
        reading.set()
        go_on.wait(20)
        return fact(self, *given)

    monkeypatch.setattr(staging._Staging, "_fact", held)
    import_id = await sent(client, *SAMPLE)
    await asyncio.to_thread(reading.wait, 20)
    task = imports._jobs[import_id].task
    for _ in range(2):
        task.cancel()
        await asyncio.sleep(0.05)
        assert not task.done() and (await state_of(client, import_id))["state"] == "checking"
    go_on.set()
    await within(5, asyncio.wait([task]))
    assert (await state_of(client, import_id))["state"] == "cancelled"
    assert left_by_nothing(set())


async def test_an_import_cancelled_while_it_waits_for_a_yes_leaves_nothing(client):
    said = await ready(client, *SAMPLE)
    imports._jobs[said["id"]].task.cancel()
    await until(client, said["id"], "cancelled")
    assert left_by_nothing(set())


@pytest.mark.parametrize("stopping", ["its request is cancelled", "its import is given up", "one, then the other"])
async def test_an_upload_the_server_s_stop_cuts_leaves_nothing(client, monkeypatch, caplog, stopping):
    """In the middle of a write, or between two of them. The stop waits until nothing is left of it, and it is
    answered as one that did not all arrive: let out, a cancellation is written in the log with its trace."""
    body = a_form(("files", SAMPLE[0]))
    for at in ("a write", "a wait"):
        writing_it, go_on, write = threading.Event(), threading.Event(), import_receiving._Form._on_part_data

        def held(self, *given, at=at, reached=writing_it, go_on=go_on, write=write):
            write(self, *given)
            reached.set()
            if at == "a write":
                go_on.wait(20)

        more = asyncio.Event()

        async def coming(more=more):
            yield body[:len(body) // 2]
            await more.wait()
            yield body[len(body) // 2:]

        monkeypatch.setattr(import_receiving._Form, "_on_part_data", held)
        task = asyncio.create_task(client.post("/api/imports", content=coming(), headers=FORM))
        await asyncio.to_thread(writing_it.wait, 20)
        await asyncio.sleep(0.05)
        if stopping != "its import is given up":
            task.cancel()
            await asyncio.sleep(0)
        waited = [] if stopping == "its request is cancelled" else imports.cancel_all()
        assert len(waited) == (stopping != "its request is cancelled")
        await asyncio.sleep(0.05)
        if at == "a write":  # its thread still holds the file open
            assert not any(one.done() for one in waited) and not left_by_nothing(set())
        go_on.set()
        more.set()
        if waited:
            await within(5, asyncio.wait(waited))
            assert left_by_nothing(set())
        resp = await within(5, task)
        assert (resp.status_code, resp.json()["kind"]) == (400, "import_not_received")
        assert left_by_nothing(set()) and nothing_under_way()
    assert "CancelledError" not in caplog.text and "import_failed" not in caplog.text


async def test_a_stop_as_the_database_takes_it_leaves_an_import_done(client, monkeypatch):
    fill = []
    monkeypatch.setattr(memory_service, "start_filling", lambda: fill.append(1))
    said = await ready(client, *SAMPLE)
    connect = sqlite3.connect
    loop = asyncio.get_running_loop()

    class Watched(sqlite3.Connection):
        def execute(self, sql, *given):
            if sql == "COMMIT" and not threading.current_thread().name.startswith("Thread-"):
                asyncio.run_coroutine_threadsafe(stopping(), loop).result(5)
            return super().execute(sql, *given)

    async def stopping() -> None:
        imports.cancel_all()

    monkeypatch.setattr(sqlite3, "connect", lambda *given, **more: connect(
        *given, **({"factory": Watched} if "isolation_level" in more else {}), **more))
    await client.post(f"/api/imports/{said['id']}/confirm")
    said = await until(client, said["id"], "done", "cancelled", "failed")
    assert said["state"] == "done" and len(here("SELECT * FROM messages")) == 11
    # A server that stops begins nothing more.
    assert fill == []


async def test_an_import_left_by_a_stop_is_settled_at_the_next_start(client):
    """The server was killed while it waited for a yes: what starts then knows nothing of it."""
    await ready(client, *SAMPLE)
    assert len(pictures_here()) == 3
    async with lifespan(None):
        assert left_by_nothing(set())


# --- The vectors.


async def test_what_came_is_given_its_vectors(client, monkeypatch):
    async def loaded() -> bool:
        return True

    async def embed(texts, kind):
        return [[0.3, 0.4] for _ in texts]

    monkeypatch.setattr(embeddings, "warmup", loaded)
    monkeypatch.setattr(embeddings, "embed", embed)
    monkeypatch.setattr(memory_service, "_GIVE_WAY_S", 0)
    await imported(client, *SAMPLE)
    await within(10, memory_service._filling)
    assert here("SELECT COUNT(*) AS n FROM messages WHERE embedding IS NULL") == [{"n": 0}]
    assert here("SELECT COUNT(*) AS n FROM memories WHERE embedding IS NOT NULL") == [{"n": 5}]


async def test_the_vectors_are_filled_by_one_task_that_begins_again_when_asked(client, monkeypatch):
    began, release = [], asyncio.Event()

    async def filling() -> None:
        began.append(1)
        await release.wait()

    monkeypatch.setattr(memory_service, "fill_vectors", filling)
    async with lifespan(None):
        await asyncio.sleep(0)
        for _ in range(3):  # three imports while the one of the start still runs
            memory_service.start_filling()
            await asyncio.sleep(0)
        assert began == [1]
        release.set()
        await within(5, memory_service._filling)
        assert began == [1, 1]
        memory_service.start_filling()
        await within(5, memory_service._filling)
        assert began == [1] * 3
        release.clear()
        memory_service.start_filling()
        memory_service.start_filling()
        await asyncio.sleep(0)
    # The server's stop ends it, and nothing begins again.
    assert memory_service._filling.done() and began == [1] * 4


# --- A story that came goes on.


def a_story_there(ai: dict | None) -> list[dict]:
    """The sample, its first story played as Immersive is. With ``ai``, its replies say that AI wrote
    them, rereading as much: nothing they say of themselves tells them from replies of here, but that
    they say no way."""
    lines = playing("immersive")
    of_kind("conversation", lines)[0]["play_overrides"] = None
    for line in of_kind("message", lines) if ai else ():
        if "usage" in line["meta"]:
            line["meta"]["usage"] |= {"model_id": ai["id"], "model": ai["model"]}
            line["meta"]["context"]["history_limit"] = ways.BUILT_IN["immersive"]["history_limit"]
    return lines


@pytest.mark.parametrize(("of_here", "anew", "share"), [(False, [True, False, False, False], 0.9),
                                                        (True, [False] * 4, 0.675)],
                         ids=["by an AI that is none of here", "by one that could be of here"])
async def test_a_story_that_came_is_priced_for_a_place_of_its_own_once_at_most(
        client, monkeypatch, of_here, anew, share):
    """No reply of the browser edition says the way it was written under. It is not taken for another
    way at every reply: the first written here says its own, and the next goes on from that one."""
    await no_memory_pass(client)
    ai = await add_model(client, base_url=HOSTED)
    replying(monkeypatch, usage_of(1000, 0), usage_of(1000, 900), usage_of(1000, 900), usage_of(1000, 900))
    await imported(client, whole(a_story_there(ai if of_here else None)))
    story = local_ids("conversation")["id-9"]
    written = [m["meta"]["context"] for m in await messages_of(client, story) if "context" in m["meta"]]
    assert len(written) == 3 and not any("way" in context for context in written)

    told, after = [], learning.after_whole_reply

    async def noted(*given, **more):
        told.append(more["anew"])
        return await after(*given, **more)

    monkeypatch.setattr(learning, "after_whole_reply", noted)
    for _ in range(4):
        assert await send(client, story) is None
    assert told == anew
    assert (await cached_by_length(client, ai["id"]))["long"] == share


async def test_a_story_that_came_is_played_like_any_other(client, monkeypatch):
    monkeypatch.setattr("app.services.chat_service.get_provider", FakeProvider)
    from app.providers.base import ProviderEvent

    FakeProvider.script = [ProviderEvent(type="delta", text="*She nods.*"), ProviderEvent(type="done")]
    await setup_conversation(client)  # and the AI that answers by default
    await imported(client, *SAMPLE)
    for source in ("id-9", "id-24", "id-29"):
        story = local_ids("conversation")[source]
        before = await messages_of(client, story)
        assert await send(client, story) is None
        after = await messages_of(client, story)
        assert len(after) == len(before) + 2 and after[-1]["content"] == "*She nods.*"


async def test_what_a_card_drew_for_a_story_stays_drawn_once_it_came(client, monkeypatch):
    """The {{random}}, {{pick}} and {{roll}} of a card are drawn by the id of the conversation. Drawn by
    the new one, its character would have other eyes than those the story tells of."""
    from app.providers.base import ProviderEvent
    from app.services import chat_service, outlook

    read, played = [], set()
    for module in (chat_service, outlook, payloads):
        build = module.build_chat_payload
        monkeypatch.setattr(module, "build_chat_payload", lambda build=build, **given: (
            read.append(built := build(**given)) or built))
    monkeypatch.setattr(chat_service, "get_provider", FakeProvider)
    FakeProvider.script = [ProviderEvent(type="delta", text="*She nods.*"), ProviderEvent(type="done")]
    await no_memory_pass(client)
    of_here = await setup_conversation(client)
    nights = "Open for {{roll::90000}} nights."
    lines = changed("character", personality=nights)
    await imported(client, whole(lines))
    drawn = {"id-9": expand_macros(nights, "", "", "id-9"), "id-24": expand_macros(nights, "", "", "id-24")}
    assert drawn["id-9"] != drawn["id-24"]

    async def said_everywhere(story: str, words: str) -> bool:
        """The next turn, what it is told to read beforehand and the pen: one and the same card."""
        read.clear()
        played.add(story)
        assert await send(client, story) is None
        for asked in (client.get(f"/api/conversations/{story}/outlook"),
                      client.post(f"/api/conversations/{story}/impersonate")):
            assert (await asked).status_code == 200
        return len(read) > 2 and all(words in payload.system for payload in read)

    for source, words in drawn.items():
        assert await said_everywhere(local_ids("conversation")[source], words)
    # Sent again once it has changed there, the copy is of the same character, and so is the first one.
    first = local_ids("conversation")["id-9"]
    await imported(client, whole(changed("conversation", title="The storm", lines=lines)))
    for story in (first, local_ids("conversation")["id-9"]):
        assert await said_everywhere(story, drawn["id-9"])
    # A branch is another story, here as there; and so is one begun here.
    [*_, last] = await messages_of(client, first)
    branch = (await client.post(f"/api/messages/{last['id']}/branch")).json()
    assert await said_everywhere(branch["id"], expand_macros(nights, "", "", branch["id"]))
    assert await said_everywhere(of_here["id"], "You are Serana")
    told = [(await client.get(f"/api/conversations/{first}")).json(), branch,
            *(await client.get("/api/conversations")).json()]
    assert not any("drawn_as" in story for story in told)
    # What was paid for is of the stories of here, whatever their cards are drawn by.
    await calls.drain()
    assert {row["conversation_id"] for row in here("SELECT conversation_id FROM calls")} == played


# --- What the page is written from.


def test_each_kind_an_import_can_end_with_is_on_the_page_of_the_format():
    """The sentences of the interface are written from there."""
    kinds = {value for name, value in vars(errors).items() if name.startswith("IMPORT_")}
    told = PAGE.read_text("utf-8").partition("## Importing over the API")[2]
    assert len(kinds) == 15
    assert {kind for kind in re.findall(r"^\| `(import_\w+)` \|", told, re.MULTILINE)} == kinds
    for state in ("checking", "ready", "writing", "done", "failed", "cancelled"):
        assert f"| `{state}` |" in told


@pytest.mark.parametrize(("said", "is_so"), [
    ("for 30 minutes", imports.READY_KEPT_S == 30 * 60),
    ("silent for a minute", import_receiving.SILENCE_S == 60),
    ("told for half an hour, the last 20 of them", (imports._KEEP_SECONDS, imports._KEEP_AT_MOST) == (30 * 60, 20)),
    ("1,000 files at the most", import_receiving.FILES_MAX == 1000),
    ("64 KiB at the most", import_receiving.LABELS_MAX == 64 * 1024),
    ("60 characters", staging._WAY_NAME_MAX == 60),
    ("128 MiB are always left free", disk_room.SPARE == 128 * 1024 * 1024),
    ("20 named at the most", staging.NAMED_MAX == 20),
    ("80 characters at the most", importer.NAME_MAX == 80),
])
def test_each_bound_the_page_states_is_the_one_there_is(said, is_so):
    told = " ".join(PAGE.read_text("utf-8").partition("## Importing over the API")[2].split())
    assert said in told and is_so


async def test_each_thing_a_page_is_told_of_an_import_is_on_the_page_of_the_format(client):
    told = PAGE.read_text("utf-8").partition("## Importing over the API")[2]
    said = await imported(client, *SAMPLE)
    fields = told.partition("### What a `preview` says")[2].partition("###")[0]
    assert set(said["preview"]) == {
        name for names in re.findall(r"^\| (`\w+`(?:, `\w+`)*) \|", fields, re.MULTILINE)
        for name in re.findall(r"`(\w+)`", names)}
    for name in ("settings_kept", "settings_taken", "incomplete"):
        for key in said["preview"][name]:
            assert f"`{key}`" in fields or f'"{key}"' in fields
    examples = [json.loads(block.replace("{…}", "{}")) for block in
                re.findall(r"```json\n(.*?)\n```", told, re.DOTALL)]
    assert [list(example) for example in examples] == [list(said), list(said["done"])]
    assert list(examples[1]["counts"]) == list(said["done"]["counts"])
