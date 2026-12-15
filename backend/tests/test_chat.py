"""Chat service tests with a mocked provider (no network)."""

import pytest

from app.providers.base import ProviderError, ProviderEvent
from app.services import chat_service, turns

from .conftest import FakeProvider, messages_of, send, setup_conversation
from .helpers import set_ai


@pytest.fixture()
def fake_provider(monkeypatch):
    FakeProvider.script = [
        ProviderEvent(type="delta", text="*She "),
        ProviderEvent(type="delta", text="smiles.* Hello."),
        ProviderEvent(type="done", usage={"total_tokens": 10}),
    ]
    FakeProvider.captured = {}
    monkeypatch.setattr("app.services.chat_service.get_provider", FakeProvider)
    return FakeProvider


async def test_send_persists_the_message_and_its_reply(client, fake_provider):
    convo = await setup_conversation(client)
    resp = await client.post("/api/chat", json={
        "conversation_id": convo["id"], "mode": "send", "content": "Hello there"})

    # Answered once the message is saved, with the message as it is saved.
    assert resp.status_code == 200
    asked = resp.json()["user_message"]
    assert (asked["role"], asked["content"], asked["meta"]) == ("user", "Hello there", {"unanswered": True})
    turn = await turns.running_for(convo["id"])
    if turn:
        await turn.finished.wait()

    messages = await messages_of(client, convo["id"])
    assert [m["role"] for m in messages] == ["assistant", "user", "assistant"]
    assert messages[1]["id"] == asked["id"]
    assert messages[2]["content"] == "*She smiles.* Hello."
    assert "unanswered" not in messages[1]["meta"]

    # auto title from first user message
    convos = (await client.get("/api/conversations")).json()
    assert convos[0]["title"].startswith("Hello there")

    # prompt payload used real turns including greeting
    payload = fake_provider.captured["payload"]
    assert payload.messages[0]["role"] == "assistant"
    assert payload.messages[-1] == {"role": "user", "content": "Hello there"}
    assert "Serana" in payload.system


async def test_send_without_connection_is_refused_and_keeps_nothing(client, fake_provider):
    char = (await client.post("/api/characters", json={"name": "X", "greeting": ""})).json()
    convo = (await client.post("/api/conversations", json={"character_id": char["id"]})).json()
    resp = await client.post("/api/chat", json={
        "conversation_id": convo["id"], "mode": "send", "content": "Hello there"})
    assert resp.status_code == 400
    assert resp.json()["kind"] == "no_connection"
    assert await messages_of(client, convo["id"]) == []


async def test_regenerate_adds_variant(client, fake_provider):
    convo = await setup_conversation(client)
    await send(client, convo["id"])

    fake_provider.script = [
        ProviderEvent(type="delta", text="Second take."),
        ProviderEvent(type="done"),
    ]
    assert await send(client, convo["id"], content=None, mode="regenerate") is None
    message = (await messages_of(client, convo["id"]))[-1]
    assert message["variants"] == ["*She smiles.* Hello.", "Second take."]
    assert message["active_index"] == 1
    # history must NOT include the message being regenerated
    payload = fake_provider.captured["payload"]
    assert payload.messages[-1] == {"role": "user", "content": "Hello there"}


async def test_regenerate_after_error_creates_assistant(client, fake_provider):
    convo = await setup_conversation(client)
    fake_provider.script = [ProviderError("boom")]
    assert (await send(client, convo["id"]))["kind"] == "model_error"
    messages = await messages_of(client, convo["id"])
    assert [m["role"] for m in messages] == ["assistant", "user"]  # no empty assistant persisted

    fake_provider.script = [ProviderEvent(type="delta", text="Recovered."), ProviderEvent(type="done")]
    assert await send(client, convo["id"], content=None, mode="regenerate") is None
    messages = await messages_of(client, convo["id"])
    assert [m["role"] for m in messages] == ["assistant", "user", "assistant"]
    assert messages[-1]["content"] == "Recovered."


async def test_regenerate_greeting_only_rejected(client, fake_provider):
    convo = await setup_conversation(client)
    resp = await client.post("/api/chat", json={"conversation_id": convo["id"], "mode": "regenerate"})
    assert resp.status_code == 400
    assert resp.json()["kind"] == "nothing_to_regenerate"


async def test_continue_appends_to_active_variant(client, fake_provider):
    convo = await setup_conversation(client)
    await send(client, convo["id"])
    fake_provider.script = [ProviderEvent(type="delta", text=" And more."), ProviderEvent(type="done")]
    await send(client, convo["id"], content=None, mode="continue")
    assert (await messages_of(client, convo["id"]))[-1]["content"] == "*She smiles.* Hello. And more."
    # continue instruction injected as an extra user turn (not persisted)
    payload = fake_provider.captured["payload"]
    assert payload.messages[-1]["role"] == "user"
    assert payload.messages[-1]["content"] == chat_service._CONTINUE_INSTRUCTION
    messages = (await client.get(f"/api/conversations/{convo['id']}")).json()["messages"]
    assert len(messages) == 3


async def test_a_reply_is_told_its_length_and_a_continuation_the_most_it_may_add(client, fake_provider):
    convo = await setup_conversation(client)
    await send(client, convo["id"])
    assert fake_provider.captured["payload"].post_history.startswith(
        "[Length: 1 to 3 paragraphs, at most 250 words.]\n\n")
    fake_provider.script = [ProviderEvent(type="delta", text=" And more."), ProviderEvent(type="done")]
    await send(client, convo["id"], content=None, mode="continue")
    payload = fake_provider.captured["payload"]
    assert payload.messages[-1]["content"] == chat_service._CONTINUE_INSTRUCTION
    assert "[Length:" not in payload.system
    assert payload.post_history.startswith(
        "[Length: at most 150 more words.]\n\n[Stay in character as Serana.")


async def test_a_way_of_one_s_own_gives_a_continuation_the_line_of_its_length(client, fake_provider):
    convo = await setup_conversation(client)
    made = (await client.post("/api/ways", json={"from": "balanced", "name": "Mine"})).json()
    assert (await client.put(f"/api/ways/{made['id']}", json={"reply_length": "long"})).status_code == 200
    assert (await client.patch(f"/api/conversations/{convo['id']}",
                               json={"play_style": made["id"]})).status_code == 200
    await send(client, convo["id"])
    fake_provider.script = [ProviderEvent(type="delta", text=" And more."), ProviderEvent(type="done")]
    await send(client, convo["id"], content=None, mode="continue")
    assert fake_provider.captured["payload"].post_history.startswith(
        "[Length: at most 300 more words.]\n\n")


async def test_impersonation_trimmed(client, fake_provider):
    convo = await setup_conversation(client)
    fake_provider.script = [
        ProviderEvent(type="delta", text="Fine.\nAlex: I say something for you"),
        ProviderEvent(type="done"),
    ]
    await send(client, convo["id"])
    assert (await messages_of(client, convo["id"]))[-1]["content"] == "Fine."


async def test_the_thinking_a_model_writes_before_its_reply_is_not_saved(client, fake_provider):
    convo = await setup_conversation(client)
    fake_provider.script = [
        ProviderEvent(type="delta", text="<think>She should "),
        ProviderEvent(type="delta", text="smile.</think>\n\n*She smiles.*"),
        ProviderEvent(type="done"),
    ]
    await send(client, convo["id"])
    assert (await messages_of(client, convo["id"]))[-1]["content"] == "*She smiles.*"


async def test_reasoning_a_server_sends_apart_changes_nothing_in_the_reply(client, fake_provider):
    convo = await setup_conversation(client)
    fake_provider.script = [
        ProviderEvent(type="thought", count=40),
        ProviderEvent(type="delta", text="*She smiles.*"),
        ProviderEvent(type="thought", count=12),
        ProviderEvent(type="done"),
    ]
    await send(client, convo["id"])
    assert (await messages_of(client, convo["id"]))[-1]["content"] == "*She smiles.*"

    # Reasoning and no reply is told as such: "an empty reply" would hide where its room went.
    fake_provider.script = [ProviderEvent(type="thought", count=40), ProviderEvent(type="done")]
    assert (await send(client, convo["id"], content="Again"))["kind"] == "model_only_thought"


async def test_auto_title_strips_rp_markup(client, fake_provider):
    convo = await setup_conversation(client)
    await send(client, convo["id"], content="*I step back, torch raised.* Easy, I'm Aymeric.")
    convos = (await client.get("/api/conversations")).json()
    assert convos[0]["title"] == "Easy, I'm Aymeric."


async def test_a_second_message_does_not_retitle_the_conversation(client, fake_provider):
    convo = await setup_conversation(client)
    await send(client, convo["id"], content="First words")
    await send(client, convo["id"], content="Second words")
    convos = (await client.get("/api/conversations")).json()
    assert convos[0]["title"] == "First words"


def test_auto_title_does_not_stall_on_a_pathological_message():
    """The markup patterns are quadratic on a long run of unclosed brackets, so
    the input is truncated before they see it. Without that, a large enough first
    message pins a core for minutes."""
    import time

    from app.services.chat_service import _auto_title

    started = time.perf_counter()
    _auto_title("[" * 200_000)
    assert time.perf_counter() - started < 0.5


async def test_a_reply_says_what_its_prompt_held_and_how_fast_it_came(client, fake_provider):
    convo = await setup_conversation(client)
    await send(client, convo["id"])
    meta = (await messages_of(client, convo["id"]))[-1]["meta"]
    assert meta["context"]["context_size"] == 16384  # connection default
    assert meta["context"]["used_tokens"] > 0
    assert meta["context"]["messages_included"] >= 2
    assert "gen_seconds" in meta["perf"]


async def test_a_reply_keeps_which_facts_were_sent_with_it(client, fake_provider):
    """By their ids, for the panel to show what went: a fact of a turn the model still reads is
    not one of them."""
    from app.db import _connect
    from app.repositories import memories as memories_repo

    convo = await setup_conversation(client)
    await send(client, convo["id"])
    theirs = (await client.post(f"/api/conversations/{convo['id']}/memories",
                                json={"content": "Serana hates garlic."})).json()
    db = await _connect()
    try:
        echo = await memories_repo.add(db, convo["id"], "Serana smiled.", source_position=2)
    finally:
        await db.close()
    assert echo

    await send(client, convo["id"], content="Again")

    meta = (await messages_of(client, convo["id"]))[-1]["meta"]
    assert meta["context"]["fact_ids"] == [theirs["id"]]


def facts_named(messages: list[dict]) -> list:
    """What each reply of a read names of the facts it was sent with, None where it names none."""
    return [(m["meta"].get("context") or {}).get("fact_ids")
            for m in messages if m["role"] == "assistant"]


async def test_a_read_gives_only_the_newest_reply_the_facts_it_was_sent_with(client, fake_provider):
    """Each reply keeps them, but the panel reads only the newest's: carried on every reply, they
    would make every read of a long story heavier. Once the newest goes, the one before says its own."""
    convo = await setup_conversation(client)
    theirs = (await client.post(f"/api/conversations/{convo['id']}/memories",
                                json={"content": "Serana hates garlic."})).json()
    await send(client, convo["id"])
    await send(client, convo["id"], content="Again")
    messages = await messages_of(client, convo["id"])
    named = facts_named(messages)

    assert named[-1] == [theirs["id"]]
    assert named[:-1] == [None] * (len(named) - 1)

    assert (await client.delete(f"/api/messages/{messages[-1]['id']}")).status_code == 204
    assert facts_named(await messages_of(client, convo["id"]))[-1] == [theirs["id"]]


async def test_a_branch_names_the_facts_its_replies_were_sent_with_by_their_own_ids(
        client, fake_provider):
    """A branch's facts are copies with ids of their own: its replies name those copies, or the
    panel would find none of what the newest went with. One merged away since has no copy to name."""
    from app.db import _connect

    convo = await setup_conversation(client)
    for content in ("Serana hates garlic.", "Merged away since."):
        await client.post(f"/api/conversations/{convo['id']}/memories", json={"content": content})
    await send(client, convo["id"])
    await send(client, convo["id"], content="Again")
    newest = (await messages_of(client, convo["id"]))[-1]
    assert len(newest["meta"]["context"]["fact_ids"]) == 2
    db = await _connect()
    try:
        await db.execute("DELETE FROM memories WHERE content = 'Merged away since.'")
        await db.commit()
    finally:
        await db.close()

    branch = (await client.post(f"/api/messages/{newest['id']}/branch")).json()

    [copy] = (await client.get(f"/api/conversations/{branch['id']}/memories")).json()
    assert facts_named(await messages_of(client, branch["id"]))[-1] == [copy["id"]]


async def test_impersonate_flips_roles(client, fake_provider):
    convo = await setup_conversation(client)
    await send(client, convo["id"])
    fake_provider.script = [
        ProviderEvent(type="delta", text="*Je souris.* On y va."),
        ProviderEvent(type="done"),
    ]
    resp = await client.post(f"/api/conversations/{convo['id']}/impersonate")
    assert resp.status_code == 200, resp.text
    assert resp.json()["text"] == "*Je souris.* On y va."
    payload = fake_provider.captured["payload"]
    assert "ghost-writing" in payload.system
    # character turns became "user", the player's turn became "assistant"
    assert [m["role"] for m in payload.messages] == ["user", "assistant", "user"]
    assert payload.stop == ["\nSerana:"]


async def test_impersonate_prompt_holds_the_persona_and_the_story_so_far(client, fake_provider):
    first = await setup_conversation(client, greeting="*She stirs.*")
    persona = (await client.post("/api/personas", json={
        "name": "Marin", "description": "A courier with a limp."})).json()
    convo = (await client.post("/api/conversations", json={
        "character_id": first["character_id"], "persona_id": persona["id"]})).json()
    await client.patch(f"/api/conversations/{convo['id']}", json={"summary": "They met in a crypt."})
    await send(client, convo["id"])
    fake_provider.script = [ProviderEvent(type="delta", text="*Je souris.*"),
                            ProviderEvent(type="done")]

    resp = await client.post(f"/api/conversations/{convo['id']}/impersonate")

    assert resp.status_code == 200, resp.text
    payload = fake_provider.captured["payload"]
    assert payload.system.startswith("You are ghost-writing the PLAYER's next message")
    assert "The player plays Marin; their partner plays Serana." in payload.system
    assert payload.system.endswith(
        "ABOUT Marin: A courier with a limp.\n\nSTORY SO FAR: They met in a crypt.")
    # The chat as the model sees it: the character's turns are the "user" ones.
    assert [(m["role"], m["content"]) for m in payload.messages] == [
        ("user", "*She stirs.*"),
        ("assistant", "Hello there"),
        ("user", "*She smiles.* Hello."),
    ]


async def test_impersonate_gives_no_share_of_the_chat_to_the_facts(client, fake_provider):
    """The facts are not in the prompt that ghost-writes the message: they take none of its window."""
    convo = await setup_conversation(client)
    await set_ai(client, context_size=2048, max_tokens=16)
    for _ in range(4):
        fake_provider.script = [ProviderEvent(type="delta", text="word " * 60),
                                ProviderEvent(type="done")]
        await send(client, convo["id"], content="word " * 60)

    async def messages_read():
        fake_provider.script = [ProviderEvent(type="delta", text="*Je souris.*"),
                                ProviderEvent(type="done")]
        resp = await client.post(f"/api/conversations/{convo['id']}/impersonate")
        assert resp.status_code == 200, resp.text
        return len(fake_provider.captured["payload"].messages)

    whole_chat = await messages_read()
    assert whole_chat == 9  # the greeting and four turns
    await client.post(f"/api/conversations/{convo['id']}/memories",
                      json={"content": "Serana owes Alex a boot. " * 30, "is_pinned": True})
    assert await messages_read() == whole_chat


async def test_impersonate_reads_the_recent_messages_a_reply_reads(client, fake_provider):
    """The messages a way rereads are those the pen reads too."""
    convo = await setup_conversation(client)
    for i in range(6):
        await send(client, convo["id"], content=f"Message {i}.")
    await client.put("/api/ways/balanced", json={"history_limit": 4})

    await send(client, convo["id"], content="One more.")
    replied = [m["content"] for m in fake_provider.captured["payload"].messages]
    fake_provider.script = [ProviderEvent(type="delta", text="*Je souris.*"),
                            ProviderEvent(type="done")]
    resp = await client.post(f"/api/conversations/{convo['id']}/impersonate")

    assert resp.status_code == 200, resp.text
    penned = [m["content"] for m in fake_provider.captured["payload"].messages]
    assert len(penned) == 4
    # The reply read up to the message it answered; the pen reads up to that reply.
    assert penned[:-1] == replied[1:]


async def test_the_pen_is_told_what_is_typed_is_the_start_of_the_message(client, fake_provider):
    convo = await setup_conversation(client)
    await send(client, convo["id"])
    fake_provider.script = [ProviderEvent(type="delta", text="puis je recule d'un pas."),
                            ProviderEvent(type="done")]

    resp = await client.post(f"/api/conversations/{convo['id']}/impersonate",
                             json={"draft": "*Je pose la lanterne.* \n"})

    assert resp.status_code == 200, resp.text
    # What the model wrote, as it wrote it: the page joins it to what is typed.
    assert resp.json()["text"] == "puis je recule d'un pas."
    system = fake_provider.captured["payload"].system
    assert system.startswith("You are ghost-writing the PLAYER's next message")
    assert system.endswith(
        "\n\nAlex has already begun this message, and their words stay as they are: "
        "«*Je pose la lanterne.*». Write only what comes after them, continuing their sentence "
        "if it is unfinished.")


async def test_a_pen_given_nothing_typed_asks_what_it_asked_before(client, fake_provider):
    convo = await setup_conversation(client)
    await send(client, convo["id"])

    async def asked(**body):
        fake_provider.script = [ProviderEvent(type="delta", text="*Je souris.*"),
                                ProviderEvent(type="done")]
        resp = await client.post(f"/api/conversations/{convo['id']}/impersonate", **body)
        assert resp.status_code == 200, resp.text
        return fake_provider.captured["payload"]

    before = await asked()
    for body in ({}, {"draft": ""}, {"draft": " \n "}, {"draft": None}):
        assert await asked(json=body) == before, body


async def test_narrate_and_ooc_modes(client, fake_provider):
    convo = await setup_conversation(client)
    # narration: stored raw, marked up for the model, no auto title
    await send(client, convo["id"], content="Un orage eclate au-dessus de la crypte.",
               message_mode="narrate")
    payload = fake_provider.captured["payload"]
    assert payload.messages[-1]["content"] == "[Narration] Un orage eclate au-dessus de la crypte."
    messages = (await client.get(f"/api/conversations/{convo['id']}")).json()["messages"]
    narration = messages[1]
    assert narration["content"] == "Un orage eclate au-dessus de la crypte."  # raw for display
    assert narration["meta"]["mode"] == "narrate"
    convos = (await client.get("/api/conversations")).json()
    assert convos[0]["title"] == ""  # narration does not become the title

    # ooc: wrapped for the model
    await send(client, convo["id"], content="Arrete de laisser les phrases en suspens.",
               message_mode="ooc")
    payload = fake_provider.captured["payload"]
    assert payload.messages[-1]["content"] == "(OOC: Arrete de laisser les phrases en suspens.)"


def test_marker_rules_present():
    from app.prompting.defaults import DEFAULT_RP_RULES, SCENARIO_RP_RULES
    for rules in (DEFAULT_RP_RULES, SCENARIO_RP_RULES):
        assert "[Narration]" in rules
        assert "(OOC:" in rules
        assert "finish their sentences" in rules
