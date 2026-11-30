"""What a pass makes of a long story: a character who forgets or denies a fact recorded is no new
fact, a change of a fact is a correction of it and not a second version beside it, what the
person forgot is not written again, and each fact keeps the turn it tells of.

The answers are those a model wrote on a story of 96 exchanges, in French: the medallion given
in pledge and later handed back, the oath at the cemetery that the photographer later denies.
"""

import json

import pytest

from app.db import _connect
from app.prompting import engine
from app.providers.base import ProviderEvent
from app.repositories import conversations as convo_repo
from app.repositories import memories as memories_repo

from .conftest import FakeProvider, extract, send, setup_conversation, stored_facts
from .test_memory_rewind import Replies, talk

PLEDGE = ("Élise a donné à Thomas le médaillon d'argent de sa mère comme gage ; Thomas l'a "
          "enveloppé dans son mouchoir et enfermé dans le tiroir du registre.")
GIVEN_BACK = ("Thomas a rendu à Élise le médaillon et le bouton de nacre, après lui avoir avoué "
              "les avoir regardés à la loupe seul la veille au soir.")
OATH = ("Thomas a juré d'être dimanche 11 novembre à dix heures à l'entrée de l'avenue Rachel, "
        "cimetière de Montmartre, pour photographier la sépulture.")
DENIAL = ("Thomas n'a jamais juré de serment le premier soir à l'atelier : il a seulement dit "
          "qu'il ne retouchait pas les morts.")


@pytest.fixture()
def fake_provider(monkeypatch):
    Replies.text = "Reply."
    FakeProvider.script = []
    FakeProvider.captured = {}
    monkeypatch.setattr("app.services.chat_service.get_provider", Replies)
    monkeypatch.setattr("app.services.memory_service.get_provider", FakeProvider)
    monkeypatch.setattr("app.services.memory_service.schedule_if_due", lambda convo_id: None)
    return FakeProvider


def told(fake_provider) -> str:
    """What the last pass was given to read."""
    return fake_provider.captured["payload"].messages[0]["content"]


async def test_a_change_written_among_the_new_facts_corrects_the_fact_it_names(client, fake_provider):
    convo = await setup_conversation(client)
    await talk(client, convo["id"], 2)
    await extract(client, convo["id"], {"facts": [{"content": PLEDGE}], "summary": "S."})
    await talk(client, convo["id"], 2, first=3)

    # The model put the change among the new facts, with the fact it replaces.
    answered = await extract(client, convo["id"], {
        "facts": [{"content": GIVEN_BACK, "replaces": "F1", "turn": 7}], "summary": "S."})

    assert [(c, p) for c, p, _, _ in await stored_facts(client, convo["id"])] == [(GIVEN_BACK, 4)]
    assert answered["facts_added"] == []
    assert [(f["content"], f["previous_content"]) for f in answered["facts_corrected"]] == [
        (GIVEN_BACK, PLEDGE)]


async def test_a_change_may_still_name_the_exact_text_it_replaces(client, fake_provider):
    convo = await setup_conversation(client)
    await talk(client, convo["id"], 1)
    await extract(client, convo["id"], {"facts": [{"content": PLEDGE}], "summary": "S."})
    await talk(client, convo["id"], 1, first=2)

    await extract(client, convo["id"], {
        "updated_facts": [{"replaces": PLEDGE, "content": GIVEN_BACK}], "summary": "S."})

    assert [c for c, _, _, _ in await stored_facts(client, convo["id"])] == [GIVEN_BACK]


async def test_a_fact_the_person_forgot_is_not_written_again(client, fake_provider):
    convo = await setup_conversation(client)
    await talk(client, convo["id"], 1)
    answered = await extract(client, convo["id"], {"facts": [{"content": DENIAL}], "summary": "S."})
    [denial] = answered["facts_added"]
    assert (await client.delete(f"/api/memories/{denial['id']}")).status_code == 204
    await talk(client, convo["id"], 1, first=2)

    # A regenerated reply said it again, and the next pass wrote it again, word for word but
    # for its case and spaces.
    again = await extract(client, convo["id"], {
        "facts": [{"content": "  " + DENIAL.upper().replace(" ", "  ")}], "summary": "S."})

    assert again["facts_added"] == []
    assert await stored_facts(client, convo["id"]) == []
    # And the pass was told it was taken out.
    removed = told(fake_provider).split("REMOVED BY THE PLAYER")[1]
    assert DENIAL in removed


async def test_each_new_fact_keeps_the_turn_it_tells_of(client, fake_provider):
    convo = await setup_conversation(client)
    await talk(client, convo["id"], 12)  # turns 1 to 24
    await extract(client, convo["id"], {"facts": [], "summary": "S."})
    await talk(client, convo["id"], 6, first=13)  # turns 25 to 36
    await extract(client, convo["id"], {"facts": [
        {"content": OATH, "turn": 25},
        {"content": "Thomas a gardé le bouton de nacre.", "turn": 36},
    ], "summary": "S."})

    assert sorted((c, p) for c, p, _, _ in await stored_facts(client, convo["id"])) == [
        ("Thomas a gardé le bouton de nacre.", 36), (OATH, 25)]

    # Turn 25 has left the messages a reply reads and turn 36 is still among them: the oath is
    # sent, the fact of turn 36 is not, as it would echo a turn the model sees.
    db = await _connect()
    try:
        messages = await convo_repo.list_messages(db, convo["id"])
        facts = await memories_repo.list_for_conversation(db, convo["id"])
    finally:
        await db.close()
    payload = engine.build_chat_payload(
        character={"name": "Serana"}, persona={"name": "Alex"}, conversation={},
        messages=messages, connection={"context_size": 32768, "max_tokens": 512},
        memories=facts, history_limit=8)
    assert payload.stats["oldest_visible"] > 25
    assert OATH in payload.system
    assert "bouton de nacre" not in payload.system


@pytest.mark.parametrize("turn", [24, 37, True, "25", None, 25.5])
async def test_a_turn_outside_those_read_is_the_last_one_read(client, fake_provider, turn):
    convo = await setup_conversation(client)
    await talk(client, convo["id"], 12)
    await extract(client, convo["id"], {"facts": [], "summary": "S."})
    await talk(client, convo["id"], 6, first=13)

    await extract(client, convo["id"], {"facts": [{"content": OATH, "turn": turn}], "summary": "S."})

    assert [p for _, p, _, _ in await stored_facts(client, convo["id"])] == [36]


async def test_the_pass_is_told_which_facts_are_the_persons_and_their_turns(client, fake_provider):
    convo = await setup_conversation(client)
    await talk(client, convo["id"], 2)
    await extract(client, convo["id"], {"facts": [{"content": PLEDGE, "turn": 1}], "summary": "S."})
    await client.post(f"/api/conversations/{convo['id']}/memories", json={"content": OATH})
    await talk(client, convo["id"], 1, first=3)

    fake_provider.script = [ProviderEvent(type="delta", text=json.dumps({"facts": []})),
                            ProviderEvent(type="done")]
    await client.post(f"/api/conversations/{convo['id']}/memories/extract")

    recorded = told(fake_provider).split("FACTS ALREADY RECORDED:\n")[1].split("\n\n")[0]
    # The fact added by hand tells of no turn: it is not dated to the story's start.
    assert recorded.splitlines() == [f"F1 (player): {OATH}", f"F2 t1: {PLEDGE}"]


async def test_a_fact_the_person_wrote_over_keeps_its_turn(client, fake_provider):
    convo = await setup_conversation(client)
    await talk(client, convo["id"], 2)
    [fact] = (await extract(client, convo["id"], {"facts": [{"content": PLEDGE, "turn": 3}],
                                                  "summary": "S."}))["facts_added"]
    await client.patch(f"/api/memories/{fact['id']}", json={"content": GIVEN_BACK})
    await talk(client, convo["id"], 1, first=3)

    await extract(client, convo["id"], {"facts": [], "summary": "S."})

    assert f"F1 t3 (player): {GIVEN_BACK}" in told(fake_provider)


async def test_what_the_person_forgot_is_listed_by_its_first_words(client, fake_provider):
    convo = await setup_conversation(client)
    long_one = " ".join(f"mot{n}" for n in range(1, 41))
    forgotten = (await client.post(f"/api/conversations/{convo['id']}/memories",
                                   json={"content": long_one})).json()
    assert (await client.delete(f"/api/memories/{forgotten['id']}")).status_code == 204
    await talk(client, convo["id"], 1)

    await extract(client, convo["id"], {"facts": [], "summary": "S."})

    removed = told(fake_provider).split("REMOVED BY THE PLAYER:\n")[1].split("\n\n")[0]
    assert removed == "- " + " ".join(f"mot{n}" for n in range(1, 26)) + " …"


async def test_a_turn_that_is_true_is_not_the_first_turn(client, fake_provider):
    # A pass that reads from turn 1, where True would be read as 1.
    convo = await setup_conversation(client)
    await talk(client, convo["id"], 2)  # turns 1 to 4

    await extract(client, convo["id"], {"facts": [{"content": OATH, "turn": True}], "summary": "S."})

    assert [p for _, p, _, _ in await stored_facts(client, convo["id"])] == [4]


async def test_a_fact_restated_word_for_word_is_not_corrected(client, fake_provider):
    convo = await setup_conversation(client)
    await talk(client, convo["id"], 1)
    await extract(client, convo["id"], {"facts": [{"content": PLEDGE}], "summary": "S."})
    await talk(client, convo["id"], 1, first=2)

    answered = await extract(client, convo["id"], {
        "updated_facts": [{"replaces": "F1", "content": PLEDGE}], "summary": "S."})

    assert answered["facts_corrected"] == []
    [fact] = (await client.get(f"/api/conversations/{convo['id']}/memories")).json()
    assert (fact["content"], fact["previous_content"], fact["corrected_at"]) == (PLEDGE, None, None)


async def test_a_fact_added_and_forgotten_during_the_pass_is_not_written(client, fake_provider,
                                                                          monkeypatch):
    convo = await setup_conversation(client)
    await talk(client, convo["id"], 1)

    class ForgetsMeanwhile(FakeProvider):
        async def stream_chat(self, payload):
            # The pass was not told of it: only what is forgotten when its answer is kept is.
            added = (await client.post(f"/api/conversations/{convo['id']}/memories",
                                       json={"content": DENIAL})).json()
            await client.delete(f"/api/memories/{added['id']}")
            async for event in super().stream_chat(payload):
                yield event

    FakeProvider.script = [ProviderEvent(type="delta", text=json.dumps(
        {"facts": [{"content": DENIAL}], "summary": "S."})), ProviderEvent(type="done")]
    monkeypatch.setattr("app.services.memory_service.get_provider", ForgetsMeanwhile)
    resp = await client.post(f"/api/conversations/{convo['id']}/memories/extract")
    assert resp.status_code == 200, resp.text

    assert "REMOVED BY THE PLAYER" not in told(fake_provider)
    assert resp.json()["facts_added"] == []
    assert await stored_facts(client, convo["id"]) == []


async def test_a_correction_of_the_persons_fact_is_refused_whole(client, fake_provider):
    convo = await setup_conversation(client)
    await client.post(f"/api/conversations/{convo['id']}/memories", json={"content": OATH})
    await talk(client, convo["id"], 1)

    answered = await extract(client, convo["id"], {
        "facts": [{"content": DENIAL, "replaces": "F1"}], "summary": "S."})

    assert answered["facts_added"] == answered["facts_corrected"] == []
    assert [c for c, _, _, _ in await stored_facts(client, convo["id"])] == [OATH]


async def test_a_fact_added_by_hand_during_the_pass_moves_no_label(client, fake_provider, monkeypatch):
    convo = await setup_conversation(client)
    await talk(client, convo["id"], 1)
    await extract(client, convo["id"], {"facts": [{"content": PLEDGE}], "summary": "S."})
    await talk(client, convo["id"], 1, first=2)

    class AddsMeanwhile(FakeProvider):
        async def stream_chat(self, payload):
            # Listed first once added, being the person's: a label read from the list as it is
            # now would name it.
            await client.post(f"/api/conversations/{convo['id']}/memories",
                              json={"content": OATH, "is_pinned": True})
            async for event in super().stream_chat(payload):
                yield event

    FakeProvider.script = [ProviderEvent(type="delta", text=json.dumps(
        {"updated_facts": [{"replaces": "F1", "content": GIVEN_BACK}], "summary": "S."})),
        ProviderEvent(type="done")]
    monkeypatch.setattr("app.services.memory_service.get_provider", AddsMeanwhile)
    resp = await client.post(f"/api/conversations/{convo['id']}/memories/extract")
    assert resp.status_code == 200, resp.text

    assert sorted(c for c, _, _, _ in await stored_facts(client, convo["id"])) == sorted(
        [GIVEN_BACK, OATH])


async def test_a_pass_with_nothing_corrected_says_so(client, fake_provider):
    convo = await setup_conversation(client)
    await send(client, convo["id"])
    answered = await extract(client, convo["id"], {"facts": [{"content": PLEDGE}], "summary": "S."})
    assert answered["facts_corrected"] == []
