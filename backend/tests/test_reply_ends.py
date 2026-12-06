"""An answer with nothing written, or a reply cut by its ceiling, says why wherever a model is asked.

A model that reasons before it writes can spend the whole of a connection's max tokens thinking,
and a server can withhold an answer and say so in its stop word. "The model returned an empty
reply" tells the person neither, and asking again with the same room only costs more."""

import asyncio
from typing import ClassVar

import pytest

from app.errors import MODEL_EMPTY, MODEL_ONLY_THOUGHT, MODEL_WITHHELD, error_body
from app.models.schemas import ChatRequest
from app.providers.base import NO_TEXT, Answer, ProviderError, ProviderEvent, unwritten
from app.services import turns

from .conftest import assist, messages_of, send, setup_conversation
from .helpers import add_model, cap, first_ai, set_ai
from .test_calls_capture import answered, counted, piece
from .test_my_ais_api import HOSTED, Model, conversation_on


@pytest.mark.parametrize(("answer", "kind", "reason"), [
    (Answer("", 74605, "length"), MODEL_ONLY_THOUGHT, None),
    (Answer("", 500, "stop"), MODEL_ONLY_THOUGHT, None),
    (Answer("", 0, "length"), MODEL_ONLY_THOUGHT, None),
    (Answer("  \n", 0, "content_filter"), MODEL_WITHHELD, "content_filter"),
    (Answer("", 0, "refusal"), MODEL_WITHHELD, "refusal"),
])
def test_an_answer_with_nothing_written_says_why_when_how_it_ended_tells(answer, kind, reason):
    error = unwritten(answer)
    assert error.kind == kind
    assert error.status_code == 502
    assert error_body(error).get("reason") == reason


def test_an_only_thought_answer_points_to_this_ai_s_ceiling_not_a_connection():
    message = unwritten(Answer("", 500, "length")).message
    assert "this AI's reply ceiling" in message and "connection" not in message


def test_the_server_s_own_word_is_quoted():
    error = unwritten(Answer("", 0, "content_filter"))
    assert error.message == 'The model\'s server withheld the answer ("content_filter").'
    assert error_body(error) == {"error": error.message, "kind": MODEL_WITHHELD,
                                 "reason": "content_filter"}


@pytest.mark.parametrize("answer", [
    Answer("", 0, None), Answer("", 0, "stop"), Answer("", 0, "end_turn"),
    Answer("", 0, "stop_sequence"), Answer("Some words.", 900, "length"),
    Answer("Some words.", 0, "content_filter"),
])
def test_an_answer_with_no_clue_or_with_words_is_left_to_its_caller(answer):
    assert unwritten(answer) is None


def test_only_thought_can_be_worded_by_its_caller():
    error = unwritten(Answer("", 10, "length"), only_thought="No memory written.")
    assert (error.kind, error.message) == (MODEL_ONLY_THOUGHT, "No memory written.")


# The conversation turn.

class Scripted:
    """A model that gives each request the next scripted answer, and counts the requests."""

    scripts: ClassVar[list] = []
    asked: ClassVar[int] = 0

    def __init__(self, connection):
        self.connection = connection

    async def stream_chat(self, payload):
        Scripted.asked += 1
        for event in Scripted.scripts[min(Scripted.asked, len(Scripted.scripts)) - 1]:
            if isinstance(event, Exception):
                raise event
            yield event


def ends(text="", thought=0, stop=None) -> list[ProviderEvent]:
    events = [ProviderEvent(type="thought", count=thought)] if thought else []
    if text:
        events.append(ProviderEvent(type="delta", text=text))
    return [*events, ProviderEvent(type="done", stop=stop)]


@pytest.fixture()
def model(monkeypatch):
    Scripted.scripts, Scripted.asked = [ends("She waits.", stop="stop")], 0
    monkeypatch.setattr("app.services.chat_service.get_provider", Scripted)
    monkeypatch.setattr("app.services.memory_service.get_provider", Scripted)
    return Scripted


async def test_a_reply_that_only_thought_says_so_and_is_not_asked_again(client, model):
    """The greeting folded in is for a template that refuses it in silence: a model that thought
    through all its room would only think through it again, and every token is paid for."""
    model.scripts = [ends(thought=74605, stop="length"), ends("Never asked for.")]
    convo = await setup_conversation(client)

    outcome = await send(client, convo["id"])

    assert model.asked == 1
    assert outcome["kind"] == MODEL_ONLY_THOUGHT
    unanswered = (await messages_of(client, convo["id"]))[-1]["meta"]["unanswered"]
    assert unanswered["kind"] == MODEL_ONLY_THOUGHT


async def test_a_reply_cut_for_length_before_a_word_is_not_asked_again(client, model):
    model.scripts = [ends(stop="length"), ends("Never asked for.")]
    convo = await setup_conversation(client)
    assert (await send(client, convo["id"]))["kind"] == MODEL_ONLY_THOUGHT
    assert model.asked == 1


async def test_a_reply_the_server_withheld_names_its_word(client, model):
    model.scripts = [ends(stop="content_filter")]
    convo = await setup_conversation(client)

    outcome = await send(client, convo["id"])

    assert outcome == {"kind": MODEL_WITHHELD, "reason": "content_filter", "mode": "send",
                       "message": 'The model\'s server withheld the answer ("content_filter").'}
    assert model.asked == 1
    unanswered = (await messages_of(client, convo["id"]))[-1]["meta"]["unanswered"]
    assert unanswered["reason"] == "content_filter"


async def test_a_reply_of_blanks_the_server_withheld_still_names_its_word(client, model):
    """It wrote, which says only that it did not only think: its server's word stands."""
    model.scripts = [ends("  \n", stop="content_filter")]
    convo = await setup_conversation(client)

    outcome = await send(client, convo["id"])

    assert (outcome["kind"], outcome["reason"]) == (MODEL_WITHHELD, "content_filter")


async def test_silence_with_no_clue_is_still_an_empty_reply_after_one_retry(client, model):
    model.scripts = [ends(stop="stop"), ends(stop="stop")]
    convo = await setup_conversation(client)
    assert (await send(client, convo["id"]))["kind"] == MODEL_EMPTY
    assert model.asked == 2


async def test_a_continuation_that_only_thought_says_so_and_not_nothing_to_add(client, model):
    model.scripts = [ends("She waits.", stop="stop"), ends(thought=9000, stop="length")]
    convo = await setup_conversation(client)
    await send(client, convo["id"])

    outcome = await send(client, convo["id"], content=None, mode="continue")

    assert (outcome["kind"], outcome["mode"]) == (MODEL_ONLY_THOUGHT, "continue")
    assert (await messages_of(client, convo["id"]))[-1]["variants"] == ["She waits."]


async def test_a_continuation_the_server_withheld_names_its_word(client, model):
    model.scripts = [ends("She waits.", stop="stop"), ends(stop="content_filter")]
    convo = await setup_conversation(client)
    await send(client, convo["id"])
    outcome = await send(client, convo["id"], content=None, mode="continue")
    assert (outcome["kind"], outcome["reason"]) == (MODEL_WITHHELD, "content_filter")


async def test_a_continuation_with_no_clue_still_has_nothing_to_add(client, model):
    model.scripts = [ends("She waits.", stop="stop"), ends(stop="stop")]
    convo = await setup_conversation(client)
    await send(client, convo["id"])
    outcome = await send(client, convo["id"], content=None, mode="continue")
    assert outcome["kind"] == "nothing_added"


# A reply that wrote, if nothing of it is kept, did not only think.

# What a model may write up to its ceiling that a reply never keeps: the player's own line, with no
# persona named; nothing but blanks.
NOT_KEPT = ["\nUser: Je hoche la tête.", "  \n\n  "]


def up_to_its_ceiling(text: str) -> list[str]:
    return [piece(content=text), counted({"prompt_tokens": 100, "completion_tokens": 1024}, "length"),
            "[DONE]"]


async def hosted_at_1024(client) -> dict:
    ai = await add_model(client, base_url=HOSTED, model="aurore", name="Aurore", **cap(1024))
    return await conversation_on(client, ai["id"])


@pytest.mark.parametrize("text", NOT_KEPT, ids=["their-line", "blanks"])
async def test_a_reply_that_wrote_only_what_is_not_kept_is_an_empty_reply_never_only_thought(
        client, monkeypatch, text):
    convo = await hosted_at_1024(client)
    Model(up_to_its_ceiling(text)).serve(monkeypatch)

    outcome = await send(client, convo["id"])

    assert outcome["kind"] == MODEL_EMPTY
    asked = (await messages_of(client, convo["id"]))[-1]
    assert (asked["role"], asked["meta"]["unanswered"]["kind"]) == ("user", MODEL_EMPTY)
    # Nothing learned: it wrote.
    assert (await first_ai(client))["reasons"] is None


@pytest.mark.parametrize("text", NOT_KEPT, ids=["their-line", "blanks"])
async def test_a_continuation_that_wrote_only_what_is_not_kept_has_nothing_to_add(
        client, monkeypatch, text):
    convo = await hosted_at_1024(client)
    Model(answered("*Elle sourit.*", {"prompt_tokens": 100, "completion_tokens": 6}),
          up_to_its_ceiling(text)).serve(monkeypatch)
    await send(client, convo["id"])

    outcome = await send(client, convo["id"], content=None, mode="continue")

    assert (outcome["kind"], outcome["mode"]) == ("nothing_added", "continue")
    assert (await messages_of(client, convo["id"]))[-1]["variants"] == ["*Elle sourit.*"]
    assert (await first_ai(client))["reasons"] is None


@pytest.mark.parametrize("text", [
    "<think>" + " ".join(f"Étape {n} : je pèse la voix et l'enjeu." for n in range(40)),
    "<think>Je pèse la voix et l'enjeu.</think>\n",
], ids=["open", "closed"])
async def test_a_reply_whose_room_ran_out_on_thinking_it_wrote_only_thought_and_learns_it(
        client, monkeypatch, text):
    """Thinking some models write into the stream, between <think> tags, is no writing."""
    convo = await hosted_at_1024(client)
    Model(up_to_its_ceiling(text)).serve(monkeypatch)

    outcome = await send(client, convo["id"])

    assert (outcome["kind"], outcome["ceiling"]["tokens"]) == (MODEL_ONLY_THOUGHT, 1024)
    asked = (await messages_of(client, convo["id"]))[-1]
    assert asked["meta"]["unanswered"]["kind"] == MODEL_ONLY_THOUGHT
    assert (await first_ai(client))["reasons"] is True


# A reply that only thought says under which ceiling it did, so that the page offers what helps.

async def test_a_reply_that_only_thought_says_the_ceiling_it_was_written_under(client, model):
    model.scripts = [ends(thought=9000, stop="length")]
    convo = await setup_conversation(client)
    ai = await set_ai(client, reply_cap={"mode": "fixed", "tokens": 400})

    outcome = await send(client, convo["id"])

    said = {"mode": "fixed", "tokens": 400, "model_id": ai["id"]}
    assert outcome["ceiling"] == said
    assert (await messages_of(client, convo["id"]))[-1]["meta"]["unanswered"]["ceiling"] == said


async def test_a_reply_that_only_thought_says_a_ceiling_evermind_set(client, model):
    model.scripts = [ends(thought=9000, stop="length")]
    convo = await setup_conversation(client)
    ai = await set_ai(client, reply_cap={"mode": "auto"})
    first = await send(client, convo["id"])
    assert (first["ceiling"]["mode"], first["ceiling"]["model_id"]) == ("auto", ai["id"])

    # Known to reason since: left to Evermind, it is sent no ceiling at all.
    again = await send(client, convo["id"], content=None, mode="regenerate")
    assert again["ceiling"] == {"mode": "auto", "tokens": None, "model_id": ai["id"]}


async def test_a_reply_that_only_thought_with_no_ceiling_sent_says_so(client, model):
    model.scripts = [ends(thought=9000, stop="length")]
    convo = await setup_conversation(client)
    ai = await set_ai(client, reply_cap={"mode": "unsent"})
    outcome = await send(client, convo["id"])
    assert outcome["ceiling"] == {"mode": "unsent", "tokens": None, "model_id": ai["id"]}


async def test_a_reply_that_failed_otherwise_says_no_ceiling(client, model):
    model.scripts = [ends(stop="content_filter")]
    convo = await setup_conversation(client)
    assert "ceiling" not in await send(client, convo["id"])


# A message of the person's left without its reply, and followed by another of theirs, keeps its
# mark until a reply answers them both.

async def test_a_message_left_unanswered_keeps_its_mark_while_the_next_fails_too(client, model):
    model.scripts = [ends(thought=9000, stop="length")]
    convo = await setup_conversation(client)
    await send(client, convo["id"], content="First")
    await send(client, convo["id"], content="Second")

    first, second = (await messages_of(client, convo["id"]))[-2:]
    assert (first["content"], second["content"]) == ("First", "Second")
    assert first["meta"]["unanswered"]["kind"] == MODEL_ONLY_THOUGHT
    assert second["meta"]["unanswered"]["kind"] == MODEL_ONLY_THOUGHT


async def test_a_reply_answers_every_message_since_the_last_one(client, model):
    model.scripts = [ends(thought=9000, stop="length"), ends(thought=9000, stop="length"),
                     ends("She answers both.", stop="stop")]
    convo = await setup_conversation(client)
    await send(client, convo["id"], content="First")
    await send(client, convo["id"], content="Second")
    await send(client, convo["id"], content="Third")

    *asked, reply = await messages_of(client, convo["id"])
    assert reply["content"] == "She answers both."
    assert [m["content"] for m in asked[-3:]] == ["First", "Second", "Third"]
    assert [("unanswered" in m["meta"]) for m in asked] == [False] * len(asked)


async def test_a_reply_leaves_the_marks_from_before_the_last_reply(client, model):
    model.scripts = [ends("She nods.", stop="stop"), ends(thought=9000, stop="length"),
                     ends("She answers.", stop="stop")]
    convo = await setup_conversation(client)
    await send(client, convo["id"], content="Older")
    older = next(m for m in await messages_of(client, convo["id"]) if m["content"] == "Older")
    # A mark the reply under it did not take off, as one stored before marks were cleared.
    from app.db import _connect
    from app.repositories import conversations as convo_repo
    db = await _connect()
    await convo_repo.update_message(db, older["id"], meta={**older["meta"], "unanswered": True})
    await db.close()

    await send(client, convo["id"], content="Second")
    await send(client, convo["id"], content="Third")

    kept = next(m for m in await messages_of(client, convo["id"]) if m["id"] == older["id"])
    assert kept["meta"]["unanswered"] is True


# A model that could not be reached says whether its service is on this network.

@pytest.mark.parametrize(("provider", "base_url", "local"), [
    ("openai-compatible", "http://localhost:1234/v1", True),
    ("openai-compatible", "http://192.168.1.20:1234/v1", True),
    ("openai-compatible", "https://api.example.com/v1", False),
    # A paid service's family reached through a proxy on this PC.
    ("anthropic", "http://localhost:4000", True),
])
async def test_an_unreachable_model_says_whether_it_is_on_this_network(client, model, provider,
                                                                       base_url, local):
    model.scripts = [[ProviderError(base_url, "unreachable")]]
    convo = await setup_conversation(client)
    await set_ai(client, provider=provider, base_url=base_url)

    outcome = await send(client, convo["id"])

    assert (outcome["kind"], outcome["local"]) == ("unreachable", local)
    assert (await messages_of(client, convo["id"]))[-1]["meta"]["unanswered"]["local"] is local


# A reply with words that stopped for length: cut by the connection's ceiling, not by anyone.

async def with_ceiling(client, max_tokens=1024):
    convo = await setup_conversation(client)
    await set_ai(client, max_tokens=max_tokens)
    return convo


async def last_reply(client, convo) -> dict:
    return (await messages_of(client, convo["id"]))[-1]


async def test_a_reply_cut_by_its_ceiling_is_kept_and_says_so(client, model):
    model.scripts = [ends("She opens her mouth to", thought=3000, stop="length")]
    convo = await with_ceiling(client)

    assert await send(client, convo["id"]) is None
    reply = await last_reply(client, convo)
    assert reply["content"] == "She opens her mouth to"
    # Told apart from a version someone stopped: the interface says why it is cut.
    assert reply["meta"]["ceiling"] == {"0": 1024}
    assert "interrupted" not in reply["meta"]
    assert "perf" in reply["meta"]


async def test_a_ceiling_the_connection_does_not_set_is_marked_without_a_number(client, model):
    model.scripts = [ends("She opens her mouth to", stop="length")]
    convo = await setup_conversation(client)
    await send(client, convo["id"])
    assert (await last_reply(client, convo))["meta"]["ceiling"] == {"0": None}


async def test_a_reply_that_ends_on_its_own_has_no_mark(client, model):
    convo = await with_ceiling(client)
    await send(client, convo["id"])
    assert "ceiling" not in (await last_reply(client, convo))["meta"]


async def test_continuing_a_cut_reply_to_its_end_clears_the_mark(client, model):
    model.scripts = [ends("She opens her mouth to", stop="length"), ends("speak.", stop="stop")]
    convo = await with_ceiling(client)
    await send(client, convo["id"])

    assert await send(client, convo["id"], content=None, mode="continue") is None
    reply = await last_reply(client, convo)
    assert reply["content"] == "She opens her mouth to speak."
    assert "ceiling" not in reply["meta"]


async def test_a_continuation_cut_again_keeps_the_mark(client, model):
    model.scripts = [ends("She opens", stop="length"), ends("her mouth", stop="length")]
    convo = await with_ceiling(client)
    await send(client, convo["id"])
    await send(client, convo["id"], content=None, mode="continue")
    assert (await last_reply(client, convo))["meta"]["ceiling"] == {"0": 1024}


async def test_a_continuation_a_failure_cut_is_marked_as_cut_short_instead(client, model):
    model.scripts = [ends("She opens", stop="length"),
                     [ProviderEvent(type="delta", text="her mouth"), ProviderError("gone")]]
    convo = await with_ceiling(client)
    await send(client, convo["id"])
    await send(client, convo["id"], content=None, mode="continue")
    reply = await last_reply(client, convo)
    assert reply["meta"]["interrupted"] == [0]
    assert "ceiling" not in reply["meta"]


async def test_a_reply_a_failure_cut_after_its_end_is_cut_short_not_at_its_ceiling(client, model):
    model.scripts = [[*ends("She opens", stop="length"), ProviderError("gone")]]
    convo = await with_ceiling(client)
    await send(client, convo["id"])
    reply = await last_reply(client, convo)
    assert reply["meta"]["interrupted"] == [0]
    assert "ceiling" not in reply["meta"]


class EndsThenLingers:
    """A reply that stops for length, after which its stream stays open until the turn is stopped."""

    ended: asyncio.Event

    def __init__(self, connection):
        self.connection = connection

    async def stream_chat(self, payload):
        for event in ends("She opens", stop="length"):
            yield event
        EndsThenLingers.ended.set()
        await asyncio.sleep(60)


async def test_a_reply_the_person_stopped_is_not_said_to_be_cut_at_its_ceiling(
        client, model, monkeypatch):
    """Its model had already said it ran out, but the person stopped it: what shows is theirs."""
    convo = await with_ceiling(client)
    EndsThenLingers.ended = asyncio.Event()
    monkeypatch.setattr("app.services.chat_service.get_provider", EndsThenLingers)
    turn = await turns.start(ChatRequest(conversation_id=convo["id"], mode="send",
                                         content="Go on", client_id="stopped"))
    await asyncio.wait_for(EndsThenLingers.ended.wait(), timeout=10)
    await turns.stop(convo["id"])
    await asyncio.wait_for(turn.finished.wait(), timeout=15)

    reply = await last_reply(client, convo)
    assert reply["content"] == "She opens"
    assert reply["meta"]["interrupted"] == [0]
    assert "ceiling" not in reply["meta"]


async def test_an_anthropic_ceiling_left_unset_is_marked_with_the_one_sent(client, model):
    """Anthropic's API needs a max_tokens: with none in the connection, Evermind sends its own,
    and that is what cut the reply, not a limit of the server's."""
    model.scripts = [ends("She opens her mouth to", stop="length")]
    convo = await setup_conversation(client)
    await set_ai(client, provider="anthropic", max_tokens=None)
    await send(client, convo["id"])
    assert (await last_reply(client, convo))["meta"]["ceiling"] == {"0": 4096}


async def test_a_continuation_that_adds_nothing_leaves_the_mark(client, model):
    model.scripts = [ends("She opens", stop="length"), ends(stop="content_filter")]
    convo = await with_ceiling(client)
    await send(client, convo["id"])
    await send(client, convo["id"], content=None, mode="continue")
    assert (await last_reply(client, convo))["meta"]["ceiling"] == {"0": 1024}


async def test_a_new_version_has_its_own_mark_and_the_cut_one_keeps_its_own(client, model):
    model.scripts = [ends("She opens", stop="length"), ends("She nods.", stop="stop"),
                     ends("She sighs and", stop="length")]
    convo = await with_ceiling(client)
    await send(client, convo["id"])

    await send(client, convo["id"], content=None, mode="regenerate")
    assert (await last_reply(client, convo))["meta"]["ceiling"] == {"0": 1024}
    await send(client, convo["id"], content=None, mode="regenerate")
    assert (await last_reply(client, convo))["meta"]["ceiling"] == {"0": 1024, "2": 1024}


async def test_rewriting_a_cut_version_by_hand_clears_its_mark_and_a_swipe_does_not(client, model):
    model.scripts = [ends("She opens", stop="length"), ends("She nods", stop="length")]
    convo = await with_ceiling(client)
    await send(client, convo["id"])
    await send(client, convo["id"], content=None, mode="regenerate")
    reply = await last_reply(client, convo)

    swiped = (await client.patch(f"/api/messages/{reply['id']}", json={"active_index": 0})).json()
    assert swiped["meta"]["ceiling"] == {"0": 1024, "1": 1024}
    edited = (await client.patch(f"/api/messages/{reply['id']}",
                                 json={"content": "She opens the door.", "active_index": 0})).json()
    assert edited["meta"]["ceiling"] == {"1": 1024}
    edited = (await client.patch(f"/api/messages/{reply['id']}",
                                 json={"content": "She nods.", "active_index": 1})).json()
    assert "ceiling" not in edited["meta"]


# Why a reply was cut, beside where: what its AI's ceiling was, the way's length, and whether its
# thinking took the room.

async def test_a_cut_says_its_cause(client, model):
    model.scripts = [ends("She opens her mouth to", stop="length")]
    convo = await setup_conversation(client)
    ai = await set_ai(client, reply_cap={"mode": "auto"})
    await send(client, convo["id"])
    assert (await last_reply(client, convo))["meta"]["cut"] == {
        "0": {"mode": "auto", "length": "medium", "thought": False, "model_id": ai["id"]}}

    model.scripts, model.asked = [ends("She nods and", stop="length")], 0
    await set_ai(client, max_tokens=1024)
    await send(client, convo["id"], content=None, mode="regenerate")
    assert (await last_reply(client, convo))["meta"]["cut"] == {
        "0": {"mode": "auto", "length": "medium", "thought": False, "model_id": ai["id"]},
        "1": {"mode": "fixed", "length": "medium", "thought": False, "model_id": ai["id"]}}

    # Fifty characters after a long thought: the thinking took the room, not the reply.
    model.scripts, model.asked = [ends("x" * 50, thought=3000, stop="length")], 0
    await set_ai(client, reply_cap={"mode": "auto"})
    await send(client, convo["id"], content=None, mode="regenerate")
    assert (await last_reply(client, convo))["meta"]["cut"]["2"] == {
        "mode": "auto", "length": "medium", "thought": True, "model_id": ai["id"]}


async def test_a_cut_names_the_ai_that_wrote_each_version(client, model):
    model.scripts = [ends("She opens her mouth to", stop="length")]
    convo = await setup_conversation(client)
    first = await set_ai(client, reply_cap={"mode": "fixed", "tokens": 300})
    await send(client, convo["id"])
    other = await add_model(client, base_url="http://localhost:1235/v1", model="other",
                            name="Other", reply_cap={"mode": "fixed", "tokens": 400})
    resp = await client.patch(f"/api/conversations/{convo['id']}", json={"model_id": other["id"]})
    assert resp.status_code == 200, resp.text
    model.scripts, model.asked = [ends("She nods and", stop="length")], 0
    await send(client, convo["id"], content=None, mode="regenerate")

    cut = (await last_reply(client, convo))["meta"]["cut"]
    # "Let Evermind set it" under the first version lifts the ceiling of the AI that wrote it,
    # not of the one that answers now.
    assert (cut["0"]["model_id"], cut["1"]["model_id"]) == (first["id"], other["id"])


async def test_a_long_reply_after_a_thought_is_not_said_to_be_the_thought_s(client, model):
    model.scripts = [ends("x" * 200, thought=3000, stop="length")]
    convo = await setup_conversation(client)
    ai = await set_ai(client, reply_cap={"mode": "unsent"})
    await send(client, convo["id"])
    assert (await last_reply(client, convo))["meta"]["cut"] == {
        "0": {"mode": "unsent", "length": "medium", "thought": False, "model_id": ai["id"]}}


async def test_a_cut_keeps_the_length_its_conversation_played(client, model):
    """The line under it offers long replies only where they were not already asked for."""
    model.scripts = [ends("She opens", stop="length"), ends("She nods", stop="length")]
    convo = await setup_conversation(client)
    await set_ai(client, reply_cap={"mode": "auto"})
    await client.patch(f"/api/conversations/{convo['id']}",
                       json={"play_overrides": {"reply_length": "short"}})
    await send(client, convo["id"])
    assert (await last_reply(client, convo))["meta"]["cut"]["0"]["length"] == "short"

    await client.patch(f"/api/conversations/{convo['id']}",
                       json={"play_overrides": {"reply_length": "long"}})
    await send(client, convo["id"], content=None, mode="regenerate")
    assert (await last_reply(client, convo))["meta"]["cut"]["1"]["length"] == "long"


async def test_a_continuation_that_thought_is_judged_on_all_the_reply_holds(client, model):
    """Two hundred characters were already there: the thinking of the pass that added a few did
    not keep the reply from being written."""
    model.scripts = [ends("x" * 200, stop="length"), ends("and", thought=3000, stop="length")]
    convo = await setup_conversation(client)
    await set_ai(client, reply_cap={"mode": "auto"})
    await send(client, convo["id"])
    await send(client, convo["id"], content=None, mode="continue")
    reply = await last_reply(client, convo)
    assert len(reply["content"]) > 200
    assert reply["meta"]["cut"]["0"]["thought"] is False


async def test_a_reply_that_ends_on_its_own_says_no_cause(client, model):
    convo = await setup_conversation(client)
    await send(client, convo["id"])
    assert "cut" not in (await last_reply(client, convo))["meta"]


async def test_a_rewritten_version_loses_its_cut(client, model):
    model.scripts = [ends("She opens", stop="length"), ends("her mouth.", stop="stop"),
                     ends("She nods", stop="length")]
    convo = await with_ceiling(client)
    await send(client, convo["id"])

    # Carried to its end, the version is no longer cut.
    await send(client, convo["id"], content=None, mode="continue")
    assert "cut" not in (await last_reply(client, convo))["meta"]

    # A new version cut has its own; rewritten by hand, it loses it, and the other keeps nothing.
    await send(client, convo["id"], content=None, mode="regenerate")
    reply = await last_reply(client, convo)
    assert set(reply["meta"]["cut"]) == {"1"}
    edited = (await client.patch(f"/api/messages/{reply['id']}",
                                 json={"content": "She nods.", "active_index": 1})).json()
    assert "cut" not in edited["meta"]


# Every other place that asks a model.

WITHHELD = {"error": "The model's server withheld the answer (\"content_filter\").",
            "kind": MODEL_WITHHELD, "reason": "content_filter"}


@pytest.mark.parametrize(("script", "kind"), [
    (ends(thought=8000, stop="length"), MODEL_ONLY_THOUGHT),
    (ends(stop="content_filter"), MODEL_WITHHELD),
    (ends(stop="stop"), MODEL_EMPTY),
])
async def test_a_ghost_written_message_with_nothing_in_it_says_why(client, model, script, kind):
    convo = await setup_conversation(client)
    await send(client, convo["id"])
    model.scripts = [script]

    resp = await client.post(f"/api/conversations/{convo['id']}/impersonate")

    assert resp.status_code == 502
    assert resp.json()["kind"] == kind
    if kind == MODEL_WITHHELD:
        assert resp.json() == WITHHELD


@pytest.mark.parametrize(("script", "kind"), [
    (ends(thought=8000, stop="length"), MODEL_ONLY_THOUGHT),
    (ends(stop="content_filter"), MODEL_WITHHELD),
    (ends(stop="stop"), NO_TEXT),
])
async def test_a_connection_test_that_produced_nothing_says_why(client, model, monkeypatch,
                                                               script, kind):
    monkeypatch.setattr("app.routers.models.get_provider", Scripted)
    model.scripts = [script]
    ai = await add_model(client, base_url="http://mock/v1", model="test-model")

    resp = await client.post(f"/api/models/{ai['id']}/benchmark")

    assert resp.status_code == 502
    assert resp.json()["kind"] == kind
    if kind == MODEL_WITHHELD:
        assert resp.json() == WITHHELD


async def test_a_connection_test_that_reasons_then_writes_measures_from_the_first_word(
        client, model, monkeypatch):
    monkeypatch.setattr("app.routers.models.get_provider", Scripted)
    model.scripts = [ends("Rain on a quiet street.", thought=500, stop="stop")]
    ai = await add_model(client, base_url="http://mock/v1", model="test-model")
    resp = await client.post(f"/api/models/{ai['id']}/benchmark")
    assert resp.status_code == 200, resp.text
    assert resp.json()["tokens"] > 0


async def test_a_card_the_server_withheld_names_its_word(client, model, monkeypatch):
    monkeypatch.setattr("app.services.card_assistant.get_provider", Scripted)
    await setup_conversation(client)
    model.scripts = [ends(stop="content_filter")]
    state = await assist(client)
    assert state["error"] == WITHHELD
