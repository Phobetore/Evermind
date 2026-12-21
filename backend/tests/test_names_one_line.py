"""A name and a title are one line of text: what would break the line where it is shown (a control
character, a line or paragraph separator) is a space where it is sent, the spaces around it with it,
and none at the ends. A name that holds none is kept exactly as it was typed. The engine is not
asked: this is what is stored, not what a prompt is made of."""

import copy
import json

import pytest

from app.config import data_dir
from app.db import init_db
from app.prompting.text import one_line

from .conftest import make_character
from .helpers import add_model
from .test_import_reading import LINES
from .test_import_staging import held, staged

FAMILY = "\U0001f468\u200d\U0001f469\u200d\U0001f467"  # one emoji, three people joined by ZWJ

# The same list is in frontend/src/lib/oneLineText.test.ts: both editions clean a name alike.
SAME_IN_BOTH = [
    ("Alice", "Alice"),
    ("Zoë Éléonore", "Zoë Éléonore"),
    ("Ana  María", "Ana  María"),
    (" Alice ", " Alice "),
    ("שלום עליכם", "שלום עליכם"),
    ("\u200fRTL", "\u200fRTL"),
    (FAMILY, FAMILY),
    ("A\u00a0B", "A\u00a0B"),
    ("A\x00B", "A B"),
    ("A\tB", "A B"),
    ("A\nB", "A B"),
    ("A\r\nB", "A B"),
    ("A\x7fB", "A B"),
    ("A\x85B", "A B"),
    ("A\x9fB", "A B"),
    ("A\u2028B", "A B"),
    ("A\u2029B", "A B"),
    ("A \n B", "A B"),
    ("A  \t\t  B", "A B"),
    ("\nAlice\n", "Alice"),
    (" \tAlice", "Alice"),
    ("Alice \r\n", "Alice"),
    (" Alice\tB ", " Alice B "),
    ("A\u00a0\nB", "A\u00a0 B"),
    ("A\x00\u200dB", "A \u200dB"),
    ("\t\n\x00 ", ""),
    ("", ""),
]

# What the plan of each field is tried with: every kind of break, and an emoji that holds a joiner.
SENT = f"Ana\x00Bel\tCy\nDee\x85Eve\u2028Flo {FAMILY}"
KEPT = f"Ana Bel Cy Dee Eve Flo {FAMILY}"
ONLY_BREAKS = "\x00\t\n\x85\u2028"


@pytest.mark.parametrize(("sent", "kept"), SAME_IN_BOTH)
def test_a_text_is_made_one_line_as_the_browser_edition_makes_it(sent, kept):
    assert one_line(sent) == kept


def test_a_family_emoji_is_still_one_character_once_cleaned():
    # Its joiners are what make it one: a name keeps them.
    assert one_line(f"\t{FAMILY}\n") == FAMILY and len(FAMILY) == 5


async def test_a_character_s_name_and_nickname(client):
    resp = await client.post("/api/characters", json=make_character(name=SENT, nickname=SENT))
    assert resp.status_code == 201, resp.text
    made = resp.json()
    stored = (await client.get(f"/api/characters/{made['id']}")).json()
    assert (stored["name"], stored["nickname"]) == (KEPT, KEPT)
    resp = await client.put(f"/api/characters/{made['id']}", json={"name": f"\n{SENT}", "nickname": SENT})
    assert resp.status_code == 200, resp.text
    stored = (await client.get(f"/api/characters/{made['id']}")).json()
    assert (stored["name"], stored["nickname"]) == (KEPT, KEPT)


async def test_a_character_named_by_breaks_alone_has_no_name(client):
    resp = await client.post("/api/characters", json=make_character(name=ONLY_BREAKS))
    assert resp.status_code == 422 and resp.json()["kind"] == "text_too_short"
    made = (await client.post("/api/characters", json=make_character())).json()
    resp = await client.put(f"/api/characters/{made['id']}", json={"name": ONLY_BREAKS})
    assert resp.status_code == 422
    # A nickname may be empty, and is.
    resp = await client.put(f"/api/characters/{made['id']}", json={"nickname": ONLY_BREAKS})
    assert resp.status_code == 200 and resp.json()["nickname"] == ""


async def test_a_name_with_no_break_is_kept_as_it_was_typed(client):
    for name in ("Ana  María", " Zoë ", "שלום", FAMILY, "\u200fRTL", "A\u00a0B"):
        made = (await client.post("/api/characters", json=make_character(name=name))).json()
        assert (await client.get(f"/api/characters/{made['id']}")).json()["name"] == name
        persona = (await client.post("/api/personas", json={"name": name})).json()
        assert persona["name"] == name


async def test_a_card_read_from_a_file_with_a_break_in_its_name_is_still_imported(client):
    read = make_character(name=SENT)
    card = {"text": '{"name": "x"}', "format": "json", "read": read}
    resp = await client.post("/api/characters", json={**make_character(name=SENT), "card": card})
    assert resp.status_code == 201, resp.text
    made = resp.json()
    assert made["name"] == KEPT
    kept_card = (await client.get(f"/api/characters/{made['id']}/card")).json()
    assert kept_card["read"]["name"] == KEPT


async def test_a_persona_s_name(client):
    resp = await client.post("/api/personas", json={"name": SENT})
    assert resp.status_code == 201 and resp.json()["name"] == KEPT
    persona = resp.json()["id"]
    resp = await client.put(f"/api/personas/{persona}", json={"name": f"{SENT}\n"})
    assert resp.status_code == 200 and resp.json()["name"] == KEPT
    assert (await client.post("/api/personas", json={"name": ONLY_BREAKS})).status_code == 422
    assert (await client.put(f"/api/personas/{persona}", json={"name": ONLY_BREAKS})).status_code == 422


async def test_an_ai_s_name_and_its_service_s(client):
    resp = await client.post("/api/models", json={
        "service": {"provider": "openai-compatible", "base_url": "http://localhost:1234/v1", "name": SENT},
        "models": [{"model": "mock", "name": SENT}]})
    assert resp.status_code == 201, resp.text
    ai = resp.json()["models"][0]
    assert ai["name"] == KEPT
    service = ai["service"]["id"]
    services = {one["id"]: one for one in (await client.get("/api/connections")).json()}
    assert services[service]["name"] == KEPT
    resp = await client.put(f"/api/models/{ai['id']}", json={"name": f"\t{SENT}"})
    assert resp.status_code == 200 and resp.json()["name"] == KEPT
    resp = await client.put(f"/api/connections/{service}", json={"name": f"{SENT}\r\n"})
    assert resp.status_code == 200, resp.text
    services = {one["id"]: one for one in (await client.get("/api/connections")).json()}
    assert services[service]["name"] == KEPT
    assert (await client.put(f"/api/models/{ai['id']}", json={"name": ONLY_BREAKS})).status_code == 422
    assert (await client.put(f"/api/connections/{service}", json={"name": ONLY_BREAKS})).status_code == 422


async def test_a_way_s_name(client):
    resp = await client.post("/api/ways", json={"from": "balanced", "name": SENT})
    assert resp.status_code == 201, resp.text
    way = resp.json()
    assert way["name"] == KEPT
    resp = await client.put(f"/api/ways/{way['id']}", json={"name": f"\n{SENT}\n"})
    assert resp.status_code == 200 and resp.json()["name"] == KEPT
    assert (await client.put(f"/api/ways/{way['id']}", json={"name": ONLY_BREAKS})).status_code == 422
    assert (await client.post("/api/ways", json={"from": "balanced", "name": ONLY_BREAKS})).status_code == 422


async def conversation(client) -> str:
    await add_model(client, base_url="http://localhost:1234/v1")
    character = (await client.post("/api/characters", json=make_character())).json()
    resp = await client.post("/api/conversations", json={"character_id": character["id"]})
    assert resp.status_code == 201, resp.text
    return resp.json()["id"]


async def test_a_conversation_s_title(client):
    convo = await conversation(client)
    resp = await client.patch(f"/api/conversations/{convo}", json={"title": SENT})
    assert resp.status_code == 200 and resp.json()["title"] == KEPT
    # A title of breaks alone is no title, as an empty one is.
    resp = await client.patch(f"/api/conversations/{convo}", json={"title": ONLY_BREAKS})
    assert resp.status_code == 200 and resp.json()["title"] == ""


async def test_a_long_title_is_cut_to_the_bound_of_a_name_rather_than_refused(client):
    convo = await conversation(client)
    resp = await client.patch(f"/api/conversations/{convo}", json={"title": "é" * 500})
    assert resp.status_code == 200 and resp.json()["title"] == "é" * 200
    # Cut once made one line, so that what was a break does not take a place.
    resp = await client.patch(f"/api/conversations/{convo}", json={"title": "\n" * 50 + "a\n" * 300})
    assert resp.json()["title"] == ("a " * 100)[:200]


# What an export of the browser edition brings in is cleaned the same way.

@pytest.fixture()
async def _a_home_of_its_own(tmp_path, monkeypatch):
    monkeypatch.setenv("EVERMIND_DATA_DIR", str(tmp_path / "home"))
    await init_db()
    assert data_dir() == tmp_path / "home"


def _named(lines: list[dict]) -> list[dict]:
    lines = copy.deepcopy(lines)
    for line in lines:
        if line["kind"] in ("persona", "character"):
            line["name"] = SENT
        if line["kind"] == "character":
            line["nickname"] = SENT
            if line["card"]:
                line["card"]["read"]["name"] = SENT
        if line["kind"] == "conversation":
            line["title"] = SENT + "x" * 300
        if line["kind"] == "settings":
            for way in line["play_styles"]["custom"]:
                way["name"] = SENT
    return lines


@pytest.mark.usefixtures("_a_home_of_its_own")
def test_an_export_s_names_and_titles_come_in_on_one_line():
    lines = _named(LINES)
    assert {line["kind"] for line in lines} >= {"persona", "character", "conversation", "settings"}
    prepared = staged(lines)
    assert {row["name"] for row in held(prepared, "personas")} == {KEPT}
    characters = held(prepared, "characters")
    assert {(row["name"], row["nickname"]) for row in characters} == {(KEPT, KEPT)}
    files = held(prepared, "character_cards")
    assert files and {json.loads(row["read"])["name"] for row in files} == {KEPT}
    assert {row["title"] for row in held(prepared, "conversations")} == {(KEPT + "x" * 300)[:200]}
    custom = {way["id"] for line in lines if line["kind"] == "settings" for way in line["play_styles"]["custom"]}
    # They come under new ids, beside a built-in way changed there, which comes under its label.
    assert custom and [way["name"] for way in prepared.ways].count(KEPT) == len(custom)


@pytest.mark.usefixtures("_a_home_of_its_own")
def test_an_export_s_name_of_breaks_alone_is_refused_as_an_empty_one():
    lines = copy.deepcopy(LINES)
    next(line for line in lines if line["kind"] == "persona")["name"] = ONLY_BREAKS
    with pytest.raises(Exception) as refused:
        staged(lines)
    assert getattr(refused.value, "kind", None) == "import_damaged"
