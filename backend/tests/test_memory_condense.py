"""Condense merges the facts of each pass among themselves, and a merged fact tells of the newest
turn of those it replaces: a cut, a branch and a turn's prompt treat it as they would have treated
them. Five passes, at turns 12, 24, 36, 48 and 60, each write three facts, which name their turn."""

import json
import re

import pytest

from app.db import _connect
from app.providers.base import ProviderEvent
from app.services import memory_service

from .conftest import FakeProvider, extract, send, setup_conversation
from .test_memory_rewind import branch_at, remove_from, talk

PASSES = (12, 24, 36, 48, 60)


def turns_named(text):
    return {int(n) for n in re.findall(r"turn (\d+)", text)}


def merged_groups(content):
    """Each group a Condense is given merged into one fact that keeps every word of its facts."""
    groups = re.split(r"^GROUP (\d+) \(turns \d+–\d+\):$", content, flags=re.MULTILINE)[1:]
    return [{"group": int(number), "facts": [" ".join(re.findall(r"^F\d+ t\d+: (.*)$", lines, re.MULTILINE))]}
            for number, lines in zip(groups[::2], groups[1::2], strict=True)]


class Merger(FakeProvider):
    """A model that merges the facts of each group it is given, keeping every word of them."""

    async def stream_chat(self, payload):
        FakeProvider.captured["payload"] = payload
        merged = merged_groups(payload.messages[0]["content"])
        yield ProviderEvent(type="delta", text=json.dumps({"groups": merged}))
        yield ProviderEvent(type="done")


class Story:
    """The model that plays the story, which keeps the prompt of each turn."""

    system = ""

    def __init__(self, connection):
        pass

    async def stream_chat(self, payload):
        Story.system = payload.system
        yield ProviderEvent(type="delta", text="Reply.")
        yield ProviderEvent(type="done")


@pytest.fixture()
def models(monkeypatch):
    FakeProvider.script, FakeProvider.captured = [], {}
    monkeypatch.setattr("app.services.chat_service.get_provider", Story)
    monkeypatch.setattr("app.services.memory_service.get_provider", FakeProvider)
    monkeypatch.setattr("app.services.memory_service.schedule_if_due", lambda convo_id: None)


async def five_passes_then_condense(client, monkeypatch):
    convo_id = (await setup_conversation(client))["id"]
    for top in PASSES:
        await talk(client, convo_id, 6, first=top // 2 - 5)
        await extract(client, convo_id, {"facts": [
            {"content": f"Fact of turn {n}.", "turn": n} for n in (top - 8, top - 4, top)]})
    monkeypatch.setattr(memory_service, "get_provider", Merger)
    merged = await client.post(f"/api/conversations/{convo_id}/memories/consolidate")
    assert merged.status_code == 200, merged.text
    monkeypatch.setattr(memory_service, "get_provider", FakeProvider)
    return convo_id


async def facts_of(client, convo_id):
    return (await client.get(f"/api/conversations/{convo_id}/memories")).json()


async def test_a_branch_after_a_condense_holds_no_fact_of_the_turns_after_its_message(
        client, models, monkeypatch):
    convo_id = await five_passes_then_condense(client, monkeypatch)

    branch = await branch_at(client, convo_id, 30)

    for fact in await facts_of(client, branch["id"]):
        assert max(turns_named(fact["content"])) <= 30, fact


async def test_a_cut_after_a_condense_takes_away_the_facts_of_the_turns_it_removes(
        client, models, monkeypatch):
    convo_id = await five_passes_then_condense(client, monkeypatch)

    await remove_from(client, convo_id, 41)

    for fact in await facts_of(client, convo_id):
        assert max(turns_named(fact["content"])) <= 40, fact


async def test_a_turn_is_not_sent_a_merged_fact_of_a_turn_it_still_shows(
        client, models, monkeypatch):
    convo_id = await five_passes_then_condense(client, monkeypatch)
    assert (await client.put("/api/ways/balanced", json={"history_limit": 30})).status_code == 200

    await send(client, convo_id, content="And then?")

    shown = [m for m in (await client.get(f"/api/conversations/{convo_id}")).json()["messages"]]
    oldest_visible = shown[-31]["position"]  # the thirty before the reply being written
    sent = turns_named(Story.system)
    assert sent, Story.system
    assert max(sent) < oldest_visible, (sorted(sent), oldest_visible)


async def five_passes(client):
    """Five passes over six exchanges each, each writing three facts of its turns."""
    convo_id = (await setup_conversation(client))["id"]
    for top in PASSES:
        await talk(client, convo_id, 6, first=top // 2 - 5)
        await extract(client, convo_id, {"facts": [
            {"content": f"Fact of turn {n}.", "turn": n} for n in (top - 8, top - 4, top)]})
    return convo_id


async def condense(client, convo_id, answer):
    FakeProvider.script = [ProviderEvent(type="delta", text=json.dumps(answer)),
                           ProviderEvent(type="done")]
    return await client.post(f"/api/conversations/{convo_id}/memories/consolidate")


async def test_the_facts_of_the_two_newest_passes_are_not_given_however_many(client, models):
    convo_id = (await setup_conversation(client))["id"]
    for top in (12, 24):
        await talk(client, convo_id, 6, first=top // 2 - 5)
        await extract(client, convo_id, {"facts": [
            {"content": f"Fact {k} of turn {top}.", "turn": top} for k in range(6)]})

    answered = await condense(client, convo_id, {"groups": [{"group": 1, "facts": ["All."]}]})

    assert answered.status_code == 409, answered.text
    assert answered.json()["kind"] == "too_few_facts"
    assert len(await facts_of(client, convo_id)) == 12


async def test_condense_is_given_the_older_passes_by_group_and_leaves_a_corrected_fact_as_it_is(
        client, models):
    convo_id = await five_passes(client)
    await talk(client, convo_id, 1, first=31)
    await extract(client, convo_id, {"facts": [], "updated_facts": [
        {"replaces": "Fact of turn 8.", "content": "Fact of turn 8, corrected at 62."}]})

    answered = await condense(client, convo_id, {"groups": [
        {"group": 1, "facts": ["Turns 16 to 24."]}, {"group": 3, "facts": ["Turns 40 to 48."]}]})

    assert answered.status_code == 200, answered.text
    # The first pass keeps two facts that were never corrected: too few to merge.
    given = FakeProvider.captured["payload"].messages[0]["content"]
    assert given.startswith("FACTS TO CONSOLIDATE:\n\nGROUP 1 (turns 13–24):\nF1 t16: Fact of turn 16.\n")
    assert "GROUP 3 (turns 37–48):" in given and "GROUP 4" not in given and "turn 8" not in given
    kept = {f["content"]: f["source_position"] for f in await facts_of(client, convo_id)}
    assert kept["Turns 16 to 24."] == 24 and kept["Turns 40 to 48."] == 48
    assert kept["Fact of turn 8, corrected at 62."] == 8
    assert "Fact of turn 28." in kept and "Fact of turn 16." not in kept


async def test_a_fact_a_newer_group_makes_false_is_set_aside_and_a_cut_before_gives_it_back(
        client, models):
    convo_id = await five_passes(client)

    answered = await condense(client, convo_id, {
        "groups": [{"group": 3, "facts": ["Turns 28 to 36."]}],
        "outdated": [{"fact": "F2", "by": "F8"}]})

    assert answered.status_code == 200, answered.text
    assert "Fact of turn 8." not in [f["content"] for f in await facts_of(client, convo_id)]
    await remove_from(client, convo_id, 35)
    contents = [f["content"] for f in await facts_of(client, convo_id)]
    assert "Fact of turn 8." in contents and "Turns 28 to 36." not in contents


async def test_a_fact_of_a_group_merged_that_a_newer_group_makes_false_is_set_aside_not_merged(
        client, models):
    """Condense merges every group it is sent, as asked: the old fact is kept out of its group's
    merge, set aside from the newer merge's turn, and a cut before that turn gives it back."""
    convo_id = await five_passes(client)

    answered = await condense(client, convo_id, {
        "groups": [{"group": 1, "facts": ["Turns 4 and 12."]},
                   {"group": 3, "facts": ["Turns 28 to 36."]}],
        "outdated": [{"fact": "F2", "by": "F8"}]})

    assert answered.status_code == 200, answered.text
    contents = [f["content"] for f in await facts_of(client, convo_id)]
    assert "Turns 4 and 12." in contents and "Fact of turn 8." not in contents
    db = await _connect()
    try:
        row = await (await db.execute(
            "SELECT outdated_at FROM memories WHERE conversation_id = ? AND content = ?",
            (convo_id, "Fact of turn 8."))).fetchone()
    finally:
        await db.close()
    assert row is not None and row["outdated_at"] == 36
    await remove_from(client, convo_id, 35)
    contents = [f["content"] for f in await facts_of(client, convo_id)]
    assert "Fact of turn 8." in contents and "Turns 4 and 12." in contents
    assert "Turns 28 to 36." not in contents


async def test_a_merged_fact_that_says_what_a_fact_of_another_group_going_said_is_written(
        client, models):
    convo_id = await five_passes(client)

    answered = await condense(client, convo_id, {"groups": [
        {"group": 1, "facts": ["Fact of turn 16."]}, {"group": 2, "facts": ["Turns 20 and 24."]}]})

    assert answered.status_code == 200, answered.text
    kept = {f["content"]: f["source_position"] for f in await facts_of(client, convo_id)}
    assert kept["Fact of turn 16."] == 12 and kept["Turns 20 and 24."] == 24


async def test_a_fact_made_false_that_its_group_merge_repeats_stays_set_aside(client, models):
    """A merge that writes again, word for word, a fact it names as made false does not bring it
    back: it is set aside, once, and a cut before the newer turn gives it back once."""
    convo_id = await five_passes(client)

    answered = await condense(client, convo_id, {
        "groups": [{"group": 1, "facts": ["Fact of turn 8.", "Turns 4 and 12."]},
                   {"group": 3, "facts": ["Turns 28 to 36."]}],
        "outdated": [{"fact": "F2", "by": "F8"}]})

    assert answered.status_code == 200, answered.text
    contents = [f["content"] for f in await facts_of(client, convo_id)]
    assert "Fact of turn 8." not in contents and "Turns 4 and 12." in contents
    await remove_from(client, convo_id, 35)
    kept = [(f["content"], f["source_position"]) for f in await facts_of(client, convo_id)]
    assert [k for k in kept if k[0] == "Fact of turn 8."] == [("Fact of turn 8.", 8)]
