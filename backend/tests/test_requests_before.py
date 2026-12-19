"""The requests each connection sent to its model before connections became services and AIs, kept
in fixtures/requests_before.json so that the update can be shown to send every model the same ones.

Five connections, written by SQL with fixed ids and dates, one conversation each, and for each of
them the four calls that reach a model: a turn, the ghostwriter, a memory pass and a card from the
assistant (the speed test, run by hand, is not one). The file holds those rows under "seed", as
they read once written, and the body each call sent, with the turn's meta.context.

It is recorded, never written by hand, on the code of the release before this update:
``python -m tests.test_requests_before --record`` from backend/ of a throwaway copy of that code
(``git worktree add --detach <folder> <commit>``, this file copied into its tests/), then the file
brought back and the copy removed. The release before is commit 9d3626d until it is on main; once
it is, after any merge of main that touches backend/app/prompting, backend/app/providers,
chat_service.py, memory_service.py, card_assistant.py or backend/tests/cases, it is recorded
again the same way on origin/main itself.
"""

import asyncio
import json
import os
import re
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path

import httpx

RECORDED = Path(__file__).resolve().parent / "fixtures" / "requests_before.json"

# The order rows are written in: each one names only rows written before it.
TABLES = ("personas", "characters", "connections", "conversations", "messages")

OPENROUTER = "https://openrouter.ai/api/v1"
ROUTED_MODEL = "aurore/aurore-large"

# (id, name, provider, base_url, api_key, model, context_size, max_tokens, temperature, top_p,
#  frequency_penalty, presence_penalty). The windows leave a card's room, so that the assistant
# never refuses its brief before asking (card_assistant._check_fits).
CONNECTIONS = (
    ("c-ollama", "Brume", "openai-compatible", "http://localhost:11434/v1", "", "brume:12b",
     16384, 1024, 0.8, 0.95, 0.15, 0.15),
    ("c-openai", "Travail", "openai-compatible", "https://api.openai.com/v1", "sk-openai-test",
     "gpt-x", 32768, None, None, None, None, None),
    ("c-anthropic", "Longues", "anthropic", "https://api.anthropic.com", "sk-ant-test",
     "aurore-3", 19456, 4096, None, None, None, None),
    ("c-anthropic-unset", "Sans plafond", "anthropic", "https://api.anthropic.com",
     "sk-ant-other", "aurore-3", 19456, None, None, None, None, None),
    # The one whose memory pass reads its service's list and asks for the least reasoning.
    ("c-openrouter", "Routeur", "openai-compatible", OPENROUTER, "sk-or-test", ROUTED_MODEL,
     32768, 1024, None, None, None, None),
)

STORY = (
    ("user", "*I push the crypt door open.* Hello? Is anyone here?"),
    ("assistant", "*A lid scrapes aside.* Who wakes me, {{user}}?"),
    ("user", "My name is Alex. I am a scholar of old houses."),
    ("assistant", "*She sits up slowly.* A scholar. How long have I slept?"),
    ("user", "Three hundred years, if the carvings tell the truth."),
    ("assistant", "*Her eyes narrow.* Then the world has moved on without me."),
)

# What the simulated server answers each call with: a readable answer that ends on "stop".
ANSWERS = {
    "turn": "*She rises from the stone.* Then show me this new world, Alex.",
    "impersonate": "*I offer her my hand.* Come, I will show you.",
    "memory_pass": json.dumps({
        "facts": [{"content": "Alex is a scholar of old houses."},
                  {"content": "Serana slept for three hundred years."}],
        "summary": "Alex woke Serana in her crypt after three centuries."}),
    "card_assistant": json.dumps({
        "name": "Captain Mira", "description": "A pirate captain who hoards sea charts.",
        "personality": "bold, greedy, loyal to her crew", "scenario": "Aboard her ship.",
        "greeting": "*She rolls up a chart.* Ahoy."}),
}
CALLS = tuple(ANSWERS)
TURN_CONTENT = "*I hold out a lantern.* Will you come with me?"
CARD_BRIEF = "A pirate captain who hoards sea charts."

# OpenRouter's list, as the memory pass reads it: its entry accepts "none".
LISTED = {"data": [{"id": ROUTED_MODEL, "name": "Aurore Large", "reasoning": {
    "mandatory": False, "default_enabled": True, "supported_efforts": ["high", "low", "none"]}}]}


def write_seed(conn) -> None:
    """The rows of the five conversations, by SQL, with fixed ids and dates."""
    at = "2026-11-01T10:00:00+00:00"
    conn.execute("INSERT INTO personas (id, name, description, is_default, created_at, updated_at)"
                 " VALUES ('p-alex', 'Alex', 'A wandering scholar.', 1, ?, ?)", (at, at))
    conn.execute(
        "INSERT INTO characters (id, name, description, personality, scenario, greeting,"
        " created_at, updated_at) VALUES ('ch-serana', 'Serana', ?, ?, ?, ?, ?, ?)",
        ("A centuries-old vampire noble with a dry wit.", "wry, guarded, fiercely loyal",
         "{{user}} found her sealed in an ancient crypt.", "*She stirs.* Who are you?", at, at))
    for n, row in enumerate(CONNECTIONS):
        made = f"2026-11-01T10:0{n}:00+00:00"
        conn.execute(
            "INSERT INTO connections (id, name, provider, base_url, api_key, model, context_size,"
            " max_tokens, temperature, top_p, frequency_penalty, presence_penalty, is_default,"
            " created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (*row, int(n == 0), made, made))
        conn_id = row[0]
        convo_id = f"x-{conn_id.removeprefix('c-')}"
        conn.execute(
            "INSERT INTO conversations (id, character_id, persona_id, connection_id, title,"
            " created_at, updated_at) VALUES (?, 'ch-serana', 'p-alex', ?, 'The crypt', ?, ?)",
            (convo_id, conn_id, made, made))
        for position, (role, text) in enumerate(STORY):
            conn.execute(
                "INSERT INTO messages (id, conversation_id, role, variants, position, created_at)"
                " VALUES (?, ?, ?, ?, ?, ?)",
                (f"{convo_id}-m{position}", convo_id, role, json.dumps([text]), position,
                 f"2026-11-01T11:0{position}:00+00:00"))


def read_seed(conn) -> dict[str, list[dict]]:
    """The seed's rows as they read once written, every column of them."""
    out = {}
    for table in TABLES:
        cursor = conn.execute(f"SELECT * FROM {table} ORDER BY rowid")
        names = [d[0] for d in cursor.description]
        out[table] = [dict(zip(names, row, strict=True)) for row in cursor.fetchall()]
    return out


def put_seed(conn, seed: dict[str, list[dict]]) -> None:
    """Writes the recorded rows as they are, for the run that compares with them."""
    for table in TABLES:
        for row in seed[table]:
            conn.execute(f"INSERT INTO {table} ({', '.join(row)})"
                         f" VALUES ({', '.join('?' for _ in row)})", tuple(row.values()))


def _sse(events: list[dict], end: str | None = None) -> httpx.Response:
    lines = [f"data: {json.dumps(event)}\n\n" for event in events]
    if end:
        lines.append(f"data: {end}\n\n")
    return httpx.Response(200, content="".join(lines).encode(),
                          headers={"content-type": "text/event-stream"})


# What 3.11.0 sends otherwise than the recordings, each change named, as (what was sent, what is
# sent now): a recorded body with every one of them made must be what is sent, character for
# character, so that nothing else moves without a test seeing it.
NAMED_CHANGES: tuple[tuple[str, str, str], ...] = (
    ("the keys of a card's lorebook entries name their subject, never an everyday word",
     ("trigger words a player would actually type — proper nouns and common nouns, include "
      "spelling variants with and without accents)"),
     ("trigger words that name THIS subject and almost nothing else: its proper nouns, its "
      "nicknames, a rare word tied to it; never an everyday word the scene will use anyway, such "
      "as tavern, café, police, debt or the harbour, unless joined to a name; include spelling "
      "variants with and without accents)")),
)


# What 3.11.0 changes in the request for a reply, made on the whole body since it moves text from
# the system prompt to the end of the last turn: the default rules' rule 13 of length becomes one
# of narrative voice, and the length a way asks for leaves the player's standing instructions to
# be read last, in words, just before the reminder of who to play; medium, which said nothing,
# has its line too.
RULE_13_BEFORE = re.compile(r"\n13\. Length: substantial but not smothering — usually 1 to 3 "
                            r"paragraphs, leaving room for [^\n]+ to act\.(?=\n|\Z)")
RULE_13_AFTER = ("\n13. Narrative voice: narrate in the person and tense the opening of the scene "
                 "uses, and keep them in every reply, with one style of quotation marks.")
LENGTH_BEFORE = {
    "short": "LENGTH OVERRIDE: keep every reply to ONE tight paragraph. Dense, punchy, no padding.",
    "long": ("LENGTH OVERRIDE: write expansive replies of 3 to 5 rich paragraphs, with deep sensory "
             "and emotional detail — still ending on something {{user}} can react to."),
}
LENGTH_AFTER = {
    "short": "[Length: one tight paragraph, at most 100 words.]",
    "medium": "[Length: 1 to 3 paragraphs, at most 250 words.]",
    "long": ("[Length: 3 to 5 rich paragraphs, at most 500 words, still ending on something "
             "{{user}} can react to.]"),
}
_REMINDER = "[Stay in character as "
_PLAYER = re.compile(r"Never write or decide (.+)'s actions\.\]")
_STANDING = "\n\n### PLAYER'S STANDING INSTRUCTIONS\n"


def _system_of(body: dict) -> str | None:
    if "system" in body:
        return body["system"] if isinstance(body["system"], str) else None
    first = (body.get("messages") or [{}])[0]
    return first.get("content") if first.get("role") == "system" else None


def _turn_parts(body: dict) -> tuple[str, str, str] | None:
    """A reply's request as (its system prompt, its last turn before the closing block, the
    closing block), when the closing block is the reminder of who to play alone, as in every
    recording; None for any other body."""
    system = _system_of(body)
    messages = body.get("messages") or []
    last = messages[-1].get("content") if messages and isinstance(messages[-1], dict) else None
    if not isinstance(system, str) or not isinstance(last, str) or _REMINDER not in last:
        return None
    at = last.rfind(_REMINDER)
    # Anthropic's closing block is put between brackets.
    opening = "\n\n[" if "system" in body else "\n\n"
    if not last[:at].endswith(opening):
        return None
    closing = last[at:-1] if "system" in body else last[at:]
    return system, last[:at], closing


def _changed_parts(body: dict) -> tuple[str, str, str] | None:
    """``_turn_parts`` of a reply's request with the named changes made."""
    parts = _turn_parts(body)
    if parts is None:
        return None
    system, story, closing = parts
    player = _PLAYER.search(closing)
    assert player, closing
    user = player.group(1)
    length = "medium"
    for name, before in LENGTH_BEFORE.items():
        said = before.replace("{{user}}", user)
        for tail in (_STANDING + said, "\n\n" + said):
            if system.endswith(tail):
                system, length = system[:-len(tail)], name
                break
    system = RULE_13_BEFORE.sub(lambda _: RULE_13_AFTER, system)
    closing = LENGTH_AFTER[length].replace("{{user}}", user) + "\n\n" + closing
    return system, story, closing


# What the pen is sent as its ceiling since 3.11.1, where it was sent a reply's: its own room, when
# a ceiling is sent at all. Nothing else of its request moves. The seed's AIs have not been seen
# to reason.
PEN_ROOM_SENT = 500
_PEN = "You are ghost-writing the PLAYER's next message"


def pen_as_changed(body: dict) -> dict:
    """A pen's request with its own ceiling in place of the reply's."""
    system = _system_of(body)
    sent = body.get("max_tokens")
    if not (isinstance(system, str) and system.startswith(_PEN) and isinstance(sent, int)):
        return body
    return {**body, "max_tokens": min(sent, PEN_ROOM_SENT)}


def _turn_as_changed(body: dict) -> dict:
    parts = _changed_parts(body)
    if parts is None:
        return body
    system, story, closing = parts
    last = story + closing + ("]" if "system" in body else "")
    messages = [*body["messages"][:-1], {**body["messages"][-1], "content": last}]
    if "system" in body:
        return {**body, "system": system, "messages": messages}
    return {**body, "messages": [{**messages[0], "content": system}, *messages[1:]]}


def context_as_changed(context: dict, turn: dict) -> dict:
    """A recorded turn's meta.context with what the named changes of its request cost: what is
    used, and the card's part of it when it is said, move by the tokens they add or take."""
    from app.prompting.tokens import estimate_tokens

    then, now = _turn_parts(turn), _changed_parts(turn)
    assert then and now, turn
    moved = (estimate_tokens(now[0]) - estimate_tokens(then[0])
             + estimate_tokens(now[2]) - estimate_tokens(then[2]))
    changed = {**context, "used_tokens": context["used_tokens"] + moved}
    if isinstance(context.get("parts"), dict):
        changed["parts"] = {**context["parts"], "card": context["parts"]["card"] + moved}
    return changed


def as_changed(recorded):
    """A recorded body with each named change made in every text it holds."""
    if isinstance(recorded, str):
        for _, before, after in NAMED_CHANGES:
            recorded = recorded.replace(before, after)
        return recorded
    if isinstance(recorded, dict):
        recorded = pen_as_changed(_turn_as_changed(recorded))
        return {key: as_changed(value) for key, value in recorded.items()}
    if isinstance(recorded, list):
        return [as_changed(value) for value in recorded]
    return recorded


def test_each_named_change_is_one_the_recordings_hold_and_today_sends():
    from app.prompting.defaults import CARD_ASSISTANT_PROMPT

    recorded = RECORDED.read_text(encoding="utf-8")
    for name, before, after in NAMED_CHANGES:
        assert json.dumps(before)[1:-1] in recorded or before in recorded, name
        assert before not in CARD_ASSISTANT_PROMPT and after in CARD_ASSISTANT_PROMPT, name
    # A change made on a body changes its text and nothing else.
    body = {"messages": [{"role": "system", "content": f"A {NAMED_CHANGES[0][1]} B"}], "n": 1}
    assert as_changed(body) == {"messages": [{"role": "system",
                                              "content": f"A {NAMED_CHANGES[0][2]} B"}], "n": 1}


def test_a_reply_s_request_changes_as_named_and_in_nothing_else():
    from app.prompting.defaults import DEFAULT_RP_RULES
    from app.prompting.engine import _GUARDRAILS, _ROLE_REMINDER
    from app.prompting.macros import substitute

    # The changes are the engine's own texts of today.
    assert RULE_13_AFTER == "\n" + DEFAULT_RP_RULES.split("\n")[-1]
    reminder = substitute(f"[{_ROLE_REMINDER} {_GUARDRAILS}]", char_name="Serana", user_name="Alex")
    rules = ("ROLEPLAY RULES:\n12. Vary.\n13. Length: substantial but not smothering — usually 1 "
             "to 3 paragraphs, leaving room for Alex to act.")
    after = "ROLEPLAY RULES:\n12. Vary." + RULE_13_AFTER
    long_before = ("LENGTH OVERRIDE: write expansive replies of 3 to 5 rich paragraphs, with deep "
                   "sensory and emotional detail — still ending on something Alex can react to.")
    long_after = ("[Length: 3 to 5 rich paragraphs, at most 500 words, still ending on "
                  "something Alex can react to.]")

    def openai(system: str, closing: str) -> dict:
        return {"model": "m", "stream": True, "messages": [
            {"role": "system", "content": system}, {"role": "assistant", "content": "Hi."},
            {"role": "user", "content": f"Hello.\n\n{closing}"}]}

    def anthropic(system: str, closing: str) -> dict:
        return {"model": "m", "system": system, "messages": [
            {"role": "user", "content": f"Hello.\n\n[{closing}]"}]}

    medium = "[Length: 1 to 3 paragraphs, at most 250 words.]"
    for body in (openai, anthropic):
        assert as_changed(body(rules, reminder)) == body(after, f"{medium}\n\n{reminder}")
        assert (as_changed(body(f"{rules}{_STANDING}{long_before}", reminder))
                == body(after, f"{long_after}\n\n{reminder}"))
        # A standing instruction of the player's stays; the length alone leaves.
        assert (as_changed(body(f"{rules}{_STANDING}Be kind.\n\n{long_before}", reminder))
                == body(f"{after}{_STANDING}Be kind.", f"{long_after}\n\n{reminder}"))
        # What it costs moves the context by as much, the card's part with it.
        context = {"used_tokens": 500, "parts": {"card": 300, "reminders": 0, "history": 200}}
        moved = context_as_changed(context, body(rules, reminder))
        assert moved["used_tokens"] - 500 == moved["parts"]["card"] - 300 > 0
    # Any other body, or a closing block that is not the reminder alone, is left as it was.
    for other in ({"model": "m", "messages": [{"role": "system", "content": rules}]},
                  {"model": "m", "messages": [{"role": "system", "content": rules},
                                              {"role": "user", "content": f"Hi. {reminder}"}]}):
        assert as_changed(other) == other


def test_a_pen_s_request_changes_its_ceiling_alone():
    pen = {"model": "m", "stream": True, "max_tokens": 1024, "messages": [
        {"role": "system", "content": f"{_PEN}. Write one short paragraph."},
        {"role": "user", "content": "Hello."}]}
    anthropic = {"model": "m", "system": f"{_PEN}. Write.", "max_tokens": 4096,
                 "messages": [{"role": "user", "content": "Hello."}]}
    assert as_changed(pen) == {**pen, "max_tokens": 500}
    assert as_changed(anthropic) == {**anthropic, "max_tokens": 500}
    # A ceiling lower than the pen's room is its own; none sent, none is.
    assert as_changed({**pen, "max_tokens": 200}) == {**pen, "max_tokens": 200}
    without = {k: v for k, v in pen.items() if k != "max_tokens"}
    assert as_changed(without) == without
    # A reply keeps its ceiling.
    reply = {**pen, "messages": [{"role": "system", "content": "You are Serana."}]}
    assert as_changed(reply) == reply


def without_usage_asked(recorded: dict, sent: dict) -> dict:
    """The body sent, less the one field 3.8.0 adds to an OpenAI-compatible request: its server is
    asked for its counts. Carried with another value, or by a body Anthropic's (the one with
    "system" at its top), it is left in, so that the body differs from the one recorded."""
    if (sent.get("stream_options") != {"include_usage": True} or "system" in recorded
            or "stream_options" in recorded):
        return sent
    return {key: value for key, value in sent.items() if key != "stream_options"}


_KEEPER = re.compile(r"You are the memory-keeper of a roleplay between (.*) \(the player\) and (.*)\.")


def memory_prompt_as_recorded(recorded: dict, sent: dict) -> dict:
    """The body of a memory pass sent, with the system prompt recorded in place of its own when
    its own is the one 3.10.0 writes for the same two names: the pass is told how to read the
    facts it is given, their labels and their turns, a change the recorded cases hold
    (defaults.json, payloads.json). With it, the summary the pass reads is headed "STORY SO FAR"
    and no longer "CURRENT SUMMARY": a pass adds to it, as payloads.json holds too. Anything else,
    and any other prompt, is left as sent."""
    from app.prompting.defaults import MEMORY_EXTRACTION_PROMPT
    from app.prompting.macros import substitute

    def system_of(body: dict) -> str | None:
        if "system" in body:
            return body["system"] if isinstance(body["system"], str) else None
        first = (body.get("messages") or [{}])[0]
        return first.get("content") if first.get("role") == "system" else None

    then, now = system_of(recorded), system_of(sent)
    named = _KEEPER.match(then or "")
    if not named or now != substitute(MEMORY_EXTRACTION_PROMPT, char_name=named.group(2),
                                      user_name=named.group(1)):
        return sent

    def story_as_recorded(was: object, message: object) -> object:
        # The summary the pass reads is headed as a turn's prompt heads it: the rest is the same.
        if not (isinstance(was, dict) and isinstance(message, dict)
                and isinstance(was.get("content"), str) and isinstance(message.get("content"), str)
                and was["content"].startswith("CURRENT SUMMARY:\n")
                and message["content"] == "STORY SO FAR:\n"
                + was["content"].removeprefix("CURRENT SUMMARY:\n")):
            return message
        return {**message, "content": was["content"]}

    then_messages, messages = recorded.get("messages") or [], sent.get("messages") or []
    if len(then_messages) == len(messages):
        messages = [story_as_recorded(was, message)
                    for was, message in zip(then_messages, messages, strict=True)]
        sent = {**sent, "messages": messages}
    if "system" in sent:
        return {**sent, "system": then}
    return {**sent, "messages": [{**sent["messages"][0], "content": then}, *sent["messages"][1:]]}


def context_as_recorded(sent: dict) -> dict:
    """A turn's meta.context sent, without what was added to it on purpose since: by 3.10.0, the
    ids of the facts the turn was sent, for the panel to mark them, which the recorded cases hold
    (chat.json); by 3.13.1, the way it was played under. They must be there, each a fact's id, and
    a way's. Anything else is left as sent."""
    ids = sent.get("fact_ids")
    assert isinstance(ids, list) and all(isinstance(i, str) and i for i in ids), sent
    assert isinstance(sent.get("way"), str) and sent["way"], sent
    return {key: value for key, value in sent.items() if key not in ("fact_ids", "way")}


class Server:
    """Every model's server at once: it answers ``answer`` to each request for a reply, and keeps
    the body of each, and OpenRouter's list to whoever reads it."""

    def __init__(self):
        self.answer = ""
        self.bodies: list[dict] = []

    async def handler(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        if request.method == "GET" and str(request.url).startswith(OPENROUTER):
            assert path.endswith("/models"), path
            return httpx.Response(200, json=LISTED)
        if path.endswith("/messages"):
            self.bodies.append(json.loads(request.content))
            return _sse([
                {"type": "message_start"},
                {"type": "content_block_delta", "delta": {"type": "text_delta",
                                                          "text": self.answer}},
                {"type": "message_delta", "delta": {"stop_reason": "end_turn"}},
                {"type": "message_stop"}])
        if path.endswith("/chat/completions"):
            self.bodies.append(json.loads(request.content))
            return _sse([{"choices": [{"delta": {"content": self.answer},
                                       "finish_reason": "stop"}]}], end="[DONE]")
        return httpx.Response(404, json={"error": {"message": f"nothing at {path}"}})


@contextmanager
def lent_to_every_provider(server: Server):
    """Each provider made meanwhile reaches ``server`` and nothing else."""
    from app.providers.base import Provider

    made = Provider.__init__

    def init(self, connection):
        made(self, connection)
        self._client_factory = lambda: httpx.AsyncClient(
            transport=httpx.MockTransport(server.handler))

    Provider.__init__ = init
    try:
        yield
    finally:
        Provider.__init__ = made


async def call_each(client: httpx.AsyncClient, server: Server) -> dict[str, dict]:
    """The four calls of each conversation of the seed, on an application whose database holds
    it: for each connection, the body each call sent, and the turn's meta.context."""
    # One connection after another: each call is told by the body it adds.
    return {row[0]: await _calls_of(client, server, row[0]) for row in CONNECTIONS}


async def _calls_of(client: httpx.AsyncClient, server: Server, conn_id: str) -> dict:
    from app import db
    from app.models.schemas import CardAssistRequest
    from app.services import card_assistant, memory_service, turns

    convo_id = f"x-{conn_id.removeprefix('c-')}"

    async def turn():
        resp = await client.post("/api/chat", json={
            "conversation_id": convo_id, "mode": "send", "content": TURN_CONTENT})
        assert resp.status_code == 200, resp.text
        if running := await turns.running_for(convo_id):
            await running.finished.wait()
        outcome = (await client.get(f"/api/conversations/{convo_id}/turn")).json()
        assert outcome["outcome"] is None, outcome

    async def impersonate():
        resp = await client.post(f"/api/conversations/{convo_id}/impersonate")
        assert resp.status_code == 200, resp.text

    async def memory_pass():
        conn = await db.connect()
        try:
            # hold_back=0: with the default, a conversation this short is not read at all.
            result = await memory_service.run_maintenance(conn, convo_id, hold_back=0)
        finally:
            await conn.close()
        assert result["facts_added"], result

    async def card():
        conn = await db.connect()
        try:
            job_id = await card_assistant.start(conn, CardAssistRequest(
                prompt=CARD_BRIEF, connection_id=conn_id))
        finally:
            await conn.close()
        job = card_assistant._jobs[job_id]
        await asyncio.wait_for(job.finished.wait(), 10)
        assert job.error is None and job.draft, (job.error, job.draft)

    calls = {}
    for call, run in zip(CALLS, (turn, impersonate, memory_pass, card), strict=True):
        server.answer = ANSWERS[call]
        sent = len(server.bodies)
        await run()
        if len(server.bodies) != sent + 1:
            raise AssertionError(f"{call} sent {len(server.bodies) - sent} requests, not one")
        calls[call] = server.bodies[-1]
    messages = (await client.get(f"/api/conversations/{convo_id}")).json()["messages"]
    calls["turn_context"] = messages[-1]["meta"]["context"]
    return calls


async def record() -> dict:
    """The seed and every call's body, on the code this runs on, in a folder of its own."""
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
        os.environ["EVERMIND_DATA_DIR"] = str(Path(folder) / "data")
        os.environ["EVERMIND_UI_DIR"] = str(Path(folder) / "no-ui")
        os.environ.pop("EVERMIND_GATE_PASSWORD", None)
        import sqlite3

        from app.config import db_path
        from app.db import init_db
        from app.main import create_app

        await init_db()
        conn = sqlite3.connect(db_path())
        try:
            write_seed(conn)
            conn.commit()
            seed = read_seed(conn)
        finally:
            conn.close()

        server = Server()
        app = create_app()
        with lent_to_every_provider(server):
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                         base_url="http://localhost") as client:
                requests = await call_each(client, server)
        pending = [t for t in asyncio.all_tasks() if t is not asyncio.current_task()]
        if pending:
            await asyncio.wait(pending, timeout=5)

    missing = [(c, call) for c, calls in requests.items() for call in CALLS if not calls.get(call)]
    if len(requests) * len(CALLS) != 20 or missing:
        raise AssertionError(f"not every call sent a body: {missing}")
    return {"seed": seed, "requests": requests}


def test_the_memory_prompt_exception_is_the_prompt_of_today_alone():
    from app.prompting.defaults import MEMORY_EXTRACTION_PROMPT
    from app.prompting.macros import substitute

    then = ("You are the memory-keeper of a roleplay between Alex (the player) and Serana.\n"
            "Do three things.")
    today = substitute(MEMORY_EXTRACTION_PROMPT, char_name="Serana", user_name="Alex")
    turns = {"role": "user", "content": "NEWEST TURNS"}
    openai = {"model": "brume:12b", "messages": [{"role": "system", "content": then}, turns]}
    anthropic = {"model": "aurore-3", "system": then, "messages": [turns]}

    def sent(body: dict, system: str, **more) -> dict:
        if "system" in body:
            return {**body, "system": system, **more}
        return {**body, "messages": [{"role": "system", "content": system}, turns], **more}

    for body in (openai, anthropic):
        assert memory_prompt_as_recorded(body, sent(body, today)) == body
        # Anything else that differs still differs.
        assert memory_prompt_as_recorded(body, sent(body, today, stream=True)) != body
        # Another prompt, or today's for other names, is no exception.
        assert memory_prompt_as_recorded(body, sent(body, today + " ")) != body
        other = substitute(MEMORY_EXTRACTION_PROMPT, char_name="Mira", user_name="Alex")
        assert memory_prompt_as_recorded(body, sent(body, other)) != body
    changed_turns = {**openai, "messages": [{"role": "system", "content": today},
                                            {"role": "user", "content": "OTHER"}]}
    assert memory_prompt_as_recorded(openai, changed_turns) != openai
    # The summary it reads is headed STORY SO FAR where it was CURRENT SUMMARY, and only that.
    told = {"role": "user", "content": "CURRENT SUMMARY:\n(empty)\n\nNEWEST TURNS"}
    recorded = {**openai, "messages": [openai["messages"][0], told]}
    for heading, same in (("STORY SO FAR:\n", True), ("STORY SO FAR: \n", False),
                          ("CURRENT SUMMARY:\n", True)):
        story = {**told, "content": told["content"].replace("CURRENT SUMMARY:\n", heading)}
        now = {**openai, "messages": [{"role": "system", "content": today}, story]}
        assert (memory_prompt_as_recorded(recorded, now) == recorded) is same
    other_story = {**told, "content": "STORY SO FAR:\n(empty)\n\nOTHER TURNS"}
    assert memory_prompt_as_recorded(recorded, {**openai, "messages": [
        {"role": "system", "content": "You are Serana."}, {**told, "content": "STORY SO FAR:\n(empty)\n\nNEWEST TURNS"}]}) != recorded
    assert memory_prompt_as_recorded(recorded, {**openai, "messages": [
        {"role": "system", "content": today}, other_story]}) != recorded
    # A body that is no memory pass's is left as sent.
    turn = {"model": "brume:12b", "messages": [{"role": "system", "content": "You are Serana."}]}
    assert memory_prompt_as_recorded(turn, {**turn, "messages": []}) == {**turn, "messages": []}


def test_the_recorded_requests_are_whole():
    recorded = json.loads(RECORDED.read_text(encoding="utf-8"))
    assert [c["id"] for c in recorded["seed"]["connections"]] == [row[0] for row in CONNECTIONS]
    assert set(recorded["requests"]) == {row[0] for row in CONNECTIONS}
    for conn_id, calls in recorded["requests"].items():
        assert all(calls[call] for call in CALLS), conn_id
        assert calls["turn_context"], conn_id
        # Only OpenRouter's memory pass asks for the least reasoning (3.5.2).
        asked = {call for call in CALLS if "reasoning" in calls[call]}
        assert asked == ({"memory_pass"} if conn_id == "c-openrouter" else set()), conn_id
    assert recorded["requests"]["c-openrouter"]["memory_pass"]["reasoning"] == {"effort": "none"}


if __name__ == "__main__":
    if sys.argv[1:] != ["--record"]:
        sys.exit("usage: python -m tests.test_requests_before --record")
    recorded = asyncio.run(record())
    RECORDED.parent.mkdir(exist_ok=True)  # the release before may have no fixtures folder
    RECORDED.write_text(json.dumps(recorded, indent=1, ensure_ascii=False) + "\n",
                        encoding="utf-8")
    print(f"recorded {RECORDED}")
