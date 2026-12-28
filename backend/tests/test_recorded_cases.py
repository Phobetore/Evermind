"""Cases recorded from the code: what it answered when they were written down.

From backend/, ``python -m tests.test_recorded_cases`` rewrites every ``expected`` from what the
code returns now. Read the diff: it is the change in behaviour.
"""

import asyncio
import json
import math
import tempfile
import unicodedata
from dataclasses import asdict
from datetime import date, datetime, timedelta
from pathlib import Path
from unittest.mock import patch

import aiosqlite
import pytest
from pydantic import ValidationError

from app.db import MIGRATIONS_DIR
from app.errors import AppError, NotFoundError, _length_refusal
from app.models import schemas
from app.prompting import (
    defaults,
    engine,
    lorebook,
    macros,
    memory_changes,
    payloads,
    repeats,
    tokens,
    ways,
)
from app.prompting.memory_changes import plan_consolidation, plan_memory_changes
from app.providers import base
from app.repositories import calls as calls_repo
from app.repositories import characters as characters_repo
from app.repositories import conversations as conversations_repo
from app.repositories import memories as memories_repo
from app.repositories import personas as personas_repo
from app.routers import library as library_router
from app.routers import spending as spending_router
from app.services import (
    ai_call,
    backdrop,
    calls,
    card_assistant,
    card_text,
    chat_service,
    learning,
    llm_json,
    media,
    memory_service,
    message_search,
    periods,
    turns,
)
from app.services.outlook import reading

CASES_DIR = Path(__file__).parent / "cases"


def memory_reply(text, existing, top_position, labels=None, first_position=None, forgotten=()):
    parsed = llm_json.parse_llm_json(text)
    return None if parsed is None else plan_memory_changes(
        parsed, existing, top_position, labels=labels, first_position=first_position,
        forgotten=forgotten)


def consolidation_reply(text, groups):
    return plan_consolidation(llm_json.parse_llm_json(text), groups)


def summary_passes(summary, own, answers):
    """A summary through pass after pass: the words of the memory's part after each, and the end."""
    words = []
    for parsed in answers:
        summary = memory_changes.summary_after(summary, own, parsed)
        words.append(len(summary.removeprefix(own).split()))
    return {"memory_words": words, "summary": summary}


def default_prompts():
    return {n: v for n, v in vars(defaults).items() if n.isupper() and isinstance(v, str)}


# What is not JSON goes through a small envelope, named like the function it calls.

def build_chat_payload(**arguments):
    return asdict(engine.build_chat_payload(**arguments))


def build_impersonate_payload(**arguments):
    return asdict(payloads.build_impersonate_payload(**arguments))


def build_extraction_payload(**arguments):
    built = payloads.build_extraction_payload(**arguments)
    return None if built is None else {"payload": asdict(built[0]), "turns": built[1]}


def build_consolidation_payload(**arguments):
    return asdict(payloads.build_consolidation_payload(**arguments))


def build_card_payload(**arguments):
    return asdict(payloads.build_card_payload(**arguments))


def _finite(value):
    # A browser reads NaN and the infinities outside a string as null: so does a case.
    if isinstance(value, float) and not math.isfinite(value):
        return None
    if isinstance(value, dict):
        return {k: _finite(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_finite(v) for v in value]
    return value


def parse_llm_json(text):
    return _finite(llm_json.parse_llm_json(text))


def partial_json(text):
    fields, writing = llm_json.partial_json(text)
    return {"fields": _finite(fields), "writing": writing}


def card_fields_after(text):
    fields, unread = card_assistant.card_fields_after(text)
    return {"fields": _finite(fields), "unread": unread}


def with_room_for_a_card(connection, payload):
    return card_assistant.with_room_for_a_card(connection, engine.PromptPayload(**payload))


def card_progress(text, existing):
    """What a card job's answer holds so far, as its state reads it."""
    job = card_assistant.Job("job", None, existing, 0.0, parts=[text], written=len(text))
    progress = card_assistant._progress(job)
    return {k: v for k, v in progress.items() if k != "parsed"}


def card_job_end(text, thought, stop_reason, stopped, error, existing):
    """How a card job ends: its draft, what is missing, whether part of the answer could not be
    read, and its failure by kind, whose English words are the server's own, and each edition says
    them in its own."""
    job = card_assistant.Job("job", None, existing, 0.0, parts=[text], written=len(text),
                             thought=thought, stop_reason=stop_reason, stopped=stopped)
    card_assistant._end(job, None if error is None else AppError(error["error"], kind=error["kind"]))
    failure = job.error and {k: v for k, v in job.error.items() if k != "error"}
    return {"draft": job.draft, "missing": job.missing, "unread": job.unread, "error": failure}


def card_brief_fits(connection, brief, times, existing, kind):
    """Whether a brief, `times` over, is refused before the model, and by what kind and numbers."""
    request = schemas.CardAssistRequest(prompt=brief * times, kind=kind, existing=existing)
    payload = payloads.build_card_payload(request.prompt, request.kind, request.existing)
    try:
        card_assistant._check_fits(connection, payload, request)
    except AppError as refusal:
        return {"kind": refusal.kind, "params": refusal.params}
    return None


def continue_instruction():
    return chat_service._CONTINUE_INSTRUCTION


def auto_title(content):
    return chat_service._auto_title(content)


def reply_reserve(model, family, anthropic, room, window, allowance):
    return ai_call.ceiling(model, anthropic=anthropic, family=family, room=room, window=window,
                           allowance=allowance).reserve


def reply_ceiling(model, family, anthropic, room, window, allowance):
    """What a reply's request is sent as its ceiling, and what its prompt keeps for it."""
    return asdict(ai_call.ceiling(model, anthropic=anthropic, family=family, room=room,
                                  window=window, allowance=allowance))


def turn_outcome(text, thought, stop, error_kind, stopped, continue_mode, wrote, said):
    """How a turn ends, its failures by kind: their English words are the server's own, and each
    edition says them in its own."""
    end = chat_service.turn_outcome(text, thought, stop, error_kind, stopped, continue_mode,
                                    wrote, said)
    failure = end["failure"] and {k: v for k, v in end["failure"].items() if k != "message"}
    return {**end, "failure": failure}


def repeat_check_chars():
    return chat_service.REPEAT_CHECK_CHARS


def pen_outcome(raw, thought, stop, kept, own_room, char_name, user_name):
    """How a pen ends, its failure by kind, as a turn's: its English words are the server's own."""
    end = chat_service.pen_outcome(raw, thought, stop, kept, own_room, char_name, user_name)
    failure = end["failure"] and {k: v for k, v in end["failure"].items() if k != "message"}
    return {**end, "failure": failure}


def holds(words, text):
    """Whether a search of the messages for those words finds that text."""
    return message_search.holder(words)(text)


def backdrop_request(row, fields):
    # The request is refused whole when it asks for a picture there is none of.
    if backdrop.no_wallpaper(row, fields):
        return {"refused": "no_wallpaper"}
    return {"writes": backdrop.backdrop_writes(row, fields)}


def cleared_backdrop():
    return backdrop.CLEARED


def outlook_without_ai(story, conversation, only_current, passages, window):
    # What a conversation with no AI reads, on the window given: the browser edition's, whose
    # host brings the model.
    return reading(story, conversation, None, [], only_current=only_current,
                   passages=passages, window=window)


# What the browser edition checks and sorts itself, with no server to do it: the real models and
# queries answer here, the page's own code in frontend/src/data/anna/cases.test.ts.

def image_is_of_its_type(bytes, type):
    return media.matches_type(bytearray.fromhex(bytes), media.ALLOWED_IMAGE_TYPES.get(type, ""))


def whole_characters(pieces):
    """What one WholeCharacters lets out of each piece of a model's text, in order, and the half
    still held when the text ends, which is dropped with it."""
    whole = base.WholeCharacters()
    return {"out": [whole.take(piece) for piece in pieces], "dropped": whole.held}


def unwritten(text, thought, stop):
    """Why an answer has nothing written, as the interface reads it: its kind, and the server's
    word when it withheld one; None when the answer has words, or no clue."""
    error = base.unwritten(base.Answer(text=text, thought=thought, stop=stop))
    if error is None:
        return None
    return {"kind": error.kind, **({"reason": error.reason} if error.reason else {})}


def input_refusal(model, body):
    """Whether a request's body is refused, and what the interface reads of the refusal."""
    try:
        getattr(schemas, model).model_validate(body)
    except ValidationError as refusal:
        return {"refused": True, **_length_refusal(refusal.errors())}
    return {"refused": False}


async def _migrated(db):
    db.row_factory = aiosqlite.Row
    await db.executescript("".join(f"{p.read_text(encoding='utf-8')}\n;\n"
                                   for p in sorted(MIGRATIONS_DIR.glob("*.sql"))))


def _in_a_database(fill, read):
    async def run_it():
        async with aiosqlite.connect(":memory:") as db:
            await _migrated(db)
            await fill(db)
            await db.commit()
            return [row["id"] for row in await read(db)]
    return asyncio.run(run_it())


def reply_lesson(call, model, current, counts, estimate, length, visible, earlier, cache=None):
    """What a whole reply teaches its AI, and the cut it reads: what a browser keeps as an object,
    the averages of its replies, is read back from the text the server writes them as."""
    sets, cut = learning.reply_lesson(call, model, current, counts, estimate=estimate,
                                      length=length, visible=visible, earlier=earlier,
                                      cache=cache)
    if "reply_tokens_avg" in sets:
        sets = {**sets, "reply_tokens_avg": json.loads(sets["reply_tokens_avg"])}
    return {"sets": sets, "cut": cut}


def counted_before(messages, call, leaving):
    """The counts a reply reads its story by, ``leaving`` the id of the reply being rewritten."""
    gone = next((m for m in messages if m.get("id") == leaving), None)
    return chat_service._counted_before(messages, call, gone)


def is_too_long(message, status, said):
    """Whether a refusal of that status, with those words and that body, is for a prompt too long."""
    return learning.is_too_long(base.ProviderError(message, status=status, said=said))


# What a call to a model leaves on its row: the rules of services/calls.py, which the browser
# edition applies itself to what its host says.

_OTHER_ENDS = {"cancelled": asyncio.CancelledError, "other": ValueError}


def call_outcome(error, sent, stopped, wrote):
    """How a call ended. ``error``: none; what a model's server failed with, by the status it
    came with, if any; "cancelled"; or "other", any error that is not a server's."""
    if isinstance(error, dict):
        raised = base.ProviderError("It failed.", status=error["status"])
    else:
        raised = None if error is None else _OTHER_ENDS[error]()
    return calls.outcome_of(raised, base.CallFigures(sent=sent), stopped=stopped, wrote=wrote)


def call_tokens(figures, outcome, prompt_estimate):
    return asdict(calls.tokens_of(base.CallFigures(**figures), outcome=outcome,
                                  prompt_estimate=prompt_estimate))


def call_pricing(model):
    return asdict(calls.pricing_of(model))


def call_money(tokens, pricing):
    return calls.money_of(calls.Tokens(**tokens), calls.Pricing(**pricing))


def call_cost(figures, tokens, pricing, outcome, local):
    return calls.cost_of(base.CallFigures(**figures), calls.Tokens(**tokens),
                         calls.Pricing(**pricing), outcome=outcome, local=local)


def call_cut(stop):
    """Whether a call whose model stopped with that word is said to have run into its ceiling, as
    the reading of its stream leaves it in its figures."""
    class Ends(base.Provider):
        async def _events(self, payload):
            yield base.ProviderEvent(type="done", stop=stop)

    async def read_it():
        provider = Ends({})
        async for _ in provider.stream_chat(engine.PromptPayload(system="", messages=[])):
            pass
        return provider.figures.cut
    return asyncio.run(read_it())


def memory_constants():
    """The cadence of the automatic pass and the room a pass is given."""
    return {"MAINTENANCE_EVERY": memory_service.MAINTENANCE_EVERY,
            "HOLD_BACK": memory_service.HOLD_BACK,
            "MIN_ANSWER_TOKENS": memory_service.MIN_ANSWER_TOKENS,
            "MORE_ROOM_TOKENS": memory_service.MORE_ROOM_TOKENS,
            "CONTEXT_MARGIN": payloads.CONTEXT_MARGIN}


def cards_order(cards):
    async def fill(db):
        for c in cards:
            await db.execute("INSERT INTO characters (id, name, is_favorite, created_at, updated_at)"
                             " VALUES (?, 'C', ?, ?, ?)",
                             (c["id"], c["is_favorite"], c["updated_at"], c["updated_at"]))
    return _in_a_database(fill, characters_repo.list_tiles)


async def _written_again(db, convo_id, moment):
    """The call of a reply of ``convo_id`` written again whole, ended at ``moment``."""
    await db.execute("INSERT INTO calls (id, conversation_id, purpose, outcome, started_at, ended_at)"
                     " VALUES (?, ?, 'regenerate', 'whole', ?, ?)",
                     (f"k-{convo_id}", convo_id, moment, moment))


def conversations_order(conversations):
    async def fill(db):
        await db.execute("INSERT INTO characters (id, name, created_at, updated_at) VALUES ('c', 'C', '', '')")
        for c in conversations:
            await db.execute("INSERT INTO conversations (id, character_id, created_at, updated_at)"
                             " VALUES (?, 'c', ?, ?)", (c["id"], c["created_at"], c["updated_at"]))
            if c["last_message_at"] is not None:
                await db.execute("INSERT INTO messages (id, conversation_id, role, position, created_at)"
                                 " VALUES (?, ?, 'user', 0, ?)",
                                 (f"m-{c['id']}", c["id"], c["last_message_at"]))
            if c.get("rewritten_at"):
                await _written_again(db, c["id"], c["rewritten_at"])
    return _in_a_database(fill, conversations_repo.list_all)


def conversation_shown_at(conversation):
    """The moment the list shows for a conversation: the one it is placed by."""
    async def run_it():
        async with aiosqlite.connect(":memory:") as db:
            await _migrated(db)
            await db.execute("INSERT INTO characters (id, name, created_at, updated_at)"
                             " VALUES ('c', 'C', '', '')")
            await db.execute("INSERT INTO conversations (id, character_id, created_at, updated_at)"
                             " VALUES ('v', 'c', ?, ?)",
                             (conversation["created_at"], conversation["updated_at"]))
            if conversation["last_message_at"] is not None:
                await db.execute("INSERT INTO messages (id, conversation_id, role, position,"
                                 " created_at) VALUES ('m', 'v', 'user', 0, ?)",
                                 (conversation["last_message_at"],))
            if conversation.get("rewritten_at"):
                await _written_again(db, "v", conversation["rewritten_at"])
            await db.commit()
            [listed] = await conversations_repo.list_all(db)
            return listed["active_at"]
    return asyncio.run(run_it())


def fact_count(facts):
    """How many facts the list says a conversation has."""
    async def run_it():
        async with aiosqlite.connect(":memory:") as db:
            await _migrated(db)
            await db.execute("INSERT INTO characters (id, name, created_at, updated_at)"
                             " VALUES ('c', 'C', '', '')")
            await db.execute("INSERT INTO conversations (id, character_id, created_at, updated_at)"
                             " VALUES ('v', 'c', '', '')")
            for f in facts:
                await db.execute("INSERT INTO memories (id, conversation_id, content, created_at,"
                                 " outdated_at, forgotten_at) VALUES (?, 'v', ?, '', ?, ?)",
                                 (f["id"], f["id"], f["outdated_at"], f["forgotten_at"]))
            await db.commit()
            [listed] = await conversations_repo.list_all(db)
            return listed["fact_count"]
    return asyncio.run(run_it())


def story_titles(conversations, source):
    """The titles a branch of ``source`` is numbered among, sorted."""
    async def run_it():
        async with aiosqlite.connect(":memory:") as db:
            await _migrated(db)
            await db.execute("INSERT INTO characters (id, name, created_at, updated_at)"
                             " VALUES ('c', 'C', '', '')")
            for c in conversations:
                await db.execute("INSERT INTO conversations (id, character_id, title, forked_from,"
                                 " created_at, updated_at) VALUES (?, 'c', ?, ?, '', '')",
                                 (c["id"], c["title"], c["forked_from"]))
            rows = await (await db.execute(conversations_repo._STORY_TITLES, (source,))).fetchall()
            return sorted(row["title"] for row in rows)
    return asyncio.run(run_it())


def branch_meta(meta, copies, ends_on_theirs):
    """A message's meta in a branch, ``copies`` the facts' ids to their copies'."""
    return json.loads(conversations_repo._meta_for_branch(json.dumps(meta), copies, ends_on_theirs))


def facts_order(facts):
    async def fill(db):
        await db.execute("INSERT INTO characters (id, name, created_at, updated_at) VALUES ('c', 'C', '', '')")
        await db.execute("INSERT INTO conversations (id, character_id, created_at, updated_at)"
                         " VALUES ('v', 'c', '', '')")
        for f in facts:
            await db.execute("INSERT INTO memories (id, conversation_id, content, is_pinned,"
                             " source_position, created_at) VALUES (?, 'v', ?, ?, ?, ?)",
                             (f["id"], f["id"], f["is_pinned"], f["source_position"], f["created_at"]))
    return _in_a_database(fill, lambda db: memories_repo.list_for_conversation(db, "v"))


def personas_order(personas):
    async def fill(db):
        for p in personas:
            await db.execute("INSERT INTO personas (id, name, is_default, created_at, updated_at)"
                             " VALUES (?, 'P', ?, ?, ?)",
                             (p["id"], p["is_default"], p["created_at"], p["created_at"]))
    return _in_a_database(fill, personas_repo.list_all)


def card_save(stored, request):
    """Whether a save of a card last saved at `stored` is written, or refused and by what kind."""
    async def run_it():
        async with aiosqlite.connect(":memory:") as db:
            await _migrated(db)
            await db.execute("INSERT INTO characters (id, name, created_at, updated_at)"
                             " VALUES ('c', 'C', ?, ?)", (stored, stored))
            await db.commit()
            body = schemas.CharacterUpdate.model_validate(request)
            fields = body.model_dump(exclude_unset=True, exclude={"unchanged_since"})
            try:
                await characters_repo.update(db, "c", fields, body.unchanged_since)
            except AppError as refusal:
                return {"refused": refusal.kind}
            return {"written": True}
    return asyncio.run(run_it())


# What the calls of a period add up to, one line of them opened, their file, and what clears or
# renames them: the routes of Spending themselves, on the calls of a case.

def spending_period(first, last, tz, since):
    """The local days a period covers, those of each of its bars and those before it. The browser
    edition adds up by days: each call keeps the one it was made on."""
    where = periods.zone(tz, None)
    period = periods.period(first and date.fromisoformat(first), date.fromisoformat(last), where,
                            since)

    def days(lo, hi):  # hi is left out: the last day is the one of the instant before it
        ends = datetime.fromisoformat(lo), datetime.fromisoformat(hi) - timedelta(milliseconds=1)
        return [end.astimezone(where).date().isoformat() for end in ends]

    return {"covers": days(period.lo, period.hi), "days": period.days, "step": period.step,
            "previous": period.previous and days(*period.previous),
            "buckets": [[start, *days(lo, hi)] for start, lo, hi in period.buckets]}


async def _put(db, table, row):
    await db.execute(f"INSERT INTO {table} ({', '.join(row)})"
                     f" VALUES ({', '.join('?' for _ in row)})", tuple(row.values()))


async def _fill_with_calls(db, like, rows, things, settings):
    """``rows``: what each call says otherwise than ``like``; a column neither names is as the
    table leaves it. ``things``: what still exists, by id. ``settings``: what the update noted."""
    for n, row in enumerate(rows):
        await _put(db, "calls", {"id": f"call-{n}", **like, **row})
    dates = {"created_at": "", "updated_at": ""}
    for key, row in things.get("characters", {}).items():
        await _put(db, "characters", {"id": key, **row, **dates})
    for key, row in things.get("conversations", {}).items():
        await _put(db, "conversations", {"id": key, **row, **dates})
    for key, row in things.get("models", {}).items():
        await _put(db, "connections", {"id": f"service of {key}", "name": row["service_name"],
                                       "provider": "openai-compatible", "base_url": "", **dates})
        known = {column: value for column, value in row.items() if column != "service_name"}
        await _put(db, "models", {"id": key, "connection_id": f"service of {key}", **known,
                                  **dates})
    await db.execute("DELETE FROM settings WHERE key = 'spending_since'")
    for key, value in settings.items():
        await _put(db, "settings", {"key": key, "value": json.dumps(value)})
    await db.commit()


def _spending(ask, like, rows, things, settings, now="2026-12-01T00:00:00.000+00:00",
              listed=calls_repo.LISTED):
    """What ``ask`` answers on those calls, its lists cut at ``listed`` lines. ``now``: the time it
    is asked at, for what reads it."""
    def today(where):
        return datetime.fromisoformat(now).astimezone(where).date()

    async def run_it():
        async with aiosqlite.connect(":memory:") as db:
            await _migrated(db)
            await _fill_with_calls(db, like, rows, things, settings)
            # The length of a list is read when a query is made, and as the default of two functions.
            with (patch.object(calls_repo, "instant", lambda: now),
                  patch.object(periods, "today", today),
                  patch.object(calls_repo, "LISTED", listed),
                  patch.object(calls_repo._split, "__defaults__", (listed,)),
                  patch.object(calls_repo._cards, "__defaults__", (calls_repo.OF_MODEL, listed))):
                return await ask(db)
    return asyncio.run(run_it())


def spending_summary(like, rows, things, settings, first, last, tz, model, now, listed):
    return _spending(lambda db: spending_router.summary(first, last, tz, None, model, db),
                     like, rows, things, settings, now, listed)


def spending_total(like, rows, model, card, conversation, days, tz, now):
    return _spending(lambda db: spending_router.total(model, card, conversation, days, tz, None, db),
                     like, rows, {}, {}, now)


def spending_detail(like, rows, things, cut, key, first, last, tz, now, listed):
    """One line opened, its list cut at ``listed`` lines; nothing when it has no call there."""
    async def ask(db):
        with patch.object(calls_repo, "LISTED_IN_DETAIL", listed):
            try:
                return await spending_router.detail(cut, key, first, last, tz, None, db)
            except NotFoundError:
                return None
    return _spending(ask, like, rows, things, {}, now)


class _OfTheCase:
    """The database of a case, for what opens one of its own and closes it."""

    def __init__(self, db):
        self._db = db

    def __getattr__(self, name):
        return getattr(self._db, name)

    async def close(self):
        pass


def _opened_by(module, db):
    """What ``module`` opens is ``db``."""
    async def connect(*_):
        return _OfTheCase(db)
    return patch.object(module, "_connect", connect)


def spending_export(like, rows, first, last, tz, sheet, decimal):
    """The text of the file, its byte order mark included."""
    async def ask(db):
        with _opened_by(calls_repo, db):
            file = await spending_router.export(first, last, tz, None, sheet, decimal)
            return b"".join([part async for part in file.body_iterator]).decode("utf-8")
    return _spending(ask, like, rows, {}, {})


async def _each_call(db, *columns):
    """The id of each call still there, then what it says in ``columns``."""
    return [list(row) for row in await (await db.execute(
        f"SELECT {', '.join(('id', *columns))} FROM calls ORDER BY rowid")).fetchall()]


def spending_clear(like, rows, settings, before, tz, dry_run, now):
    """What it says, and, once it is done, the calls it left."""
    async def ask(db):
        said = await spending_router.clear(before, tz, None, dry_run, db)
        return said if dry_run else {**said, "left": [call for [call] in await _each_call(db)]}
    return _spending(ask, like, rows, {}, settings, now)


def spending_forget(like, rows, things, cut, key):
    """How many calls it says it changed, then the names each one copied."""
    async def ask(db):
        said = await spending_router.forget(schemas.ForgetIn(cut=cut, key=key), db)
        return {**said, "names": await _each_call(db, "conversation_title", "card_name",
                                                  "model_name")}
    return _spending(ask, like, rows, things, {})


def spending_claim(like, rows, job_ids, card_id, name, kind):
    """How many drafts the card took, then the card of each call."""
    async def ask(db):
        taken = await calls_repo.claim(db, job_ids, card_id, name, kind)
        return {"claimed": taken, "cards": await _each_call(db, "card_id", "card_name",
                                                            "card_kind")}
    return _spending(ask, like, rows, {}, {})


def calls_after_start(like, rows, now):
    """What the calls say after a start of the server, without what their service may add."""
    async def ask(db):
        with (_opened_by(calls, db),
              patch.object(calls, "_spawn", lambda later, **_: later.close())):
            await calls.after_start()
        return await _each_call(db, "started_at", "ended_at", "outcome", "tokens_in",
                                "tokens_out", "tokens_source", "price_in", "price_out",
                                "price_source", "cost", "cost_source")
    return _spending(ask, like, rows, {}, {}, now)


def library_order(filenames):
    with tempfile.TemporaryDirectory() as folder:
        for name in filenames:
            (Path(folder) / name).write_text("{}", encoding="utf-8")
        with patch.object(library_router, "library_dir", lambda: Path(folder)):
            return [item["filename"] for item in asyncio.run(library_router.list_library())]


FUNCTIONS = {f.__name__: f for f in (
    memory_reply, consolidation_reply, summary_passes, default_prompts,
    build_chat_payload,
    engine.match_lore, engine.select_facts, engine.active_content, engine.is_out_of_character,
    engine.split_examples, engine.speaking_name, engine.opening_greetings, engine.opening_variant,
    lorebook.key_matches, lorebook.strip_decorators,
    macros.substitute, macros.substitute_original, macros.has_original_macro, macros.expand_macros,
    tokens.estimate_tokens, engine.strip_thought, engine.trim_reply, engine.reply_shown,
    payloads.words,
    engine.join_continuation, engine.continuation_settled, repeats.cut_repeat, repeats.repeat_words,
    repeats.cut_before_repeat,
    memory_changes.is_movable, payloads.movable_facts, payloads.consolidation_groups,
    memory_changes.answer_texts,
    memory_changes.unreadable_facts, memory_changes.summary_after,
    build_impersonate_payload, build_extraction_payload, build_consolidation_payload,
    build_card_payload,
    parse_llm_json, partial_json,
    card_assistant.clean_card_draft, with_room_for_a_card, card_fields_after,
    payloads.existing_fields, card_progress, card_job_end, card_brief_fits,
    continue_instruction, auto_title, conversations_repo.branch_title,
    chat_service.turn_shape, chat_service.saved_version,
    chat_service.fold_again, turn_outcome, chat_service.turn_perf,
    chat_service.unanswered_meta, chat_service.title_given, chat_service.turn_context,
    chat_service.also_answered, chat_service.rewritten_meta, chat_service.continuation_shown,
    chat_service.text_added, chat_service.stopped_at_repeat, repeat_check_chars,
    engine.join_pen, engine.join_reply, ai_call.pen_ceiling, chat_service.pen_stopped_at_repeat,
    pen_outcome,
    turns.joins_turn,
    card_text.card_excerpt, card_text.cards_found, card_text.fold,
    holds, message_search.excerpt,
    backdrop_request, backdrop.new_picture, cleared_backdrop,
    ways.way_of, ways.applied, ways.level_of, ways.facts_budget, ways.lore_budget,
    ways.passage_budget, ways.outlook_entry, ways.stand_in_passages, reply_reserve,
    reply_ceiling,
    outlook_without_ai,
    input_refusal, cards_order, conversations_order, conversation_shown_at, facts_order,
    personas_order, library_order, fact_count, story_titles, branch_meta,
    card_save, whole_characters, unwritten, image_is_of_its_type,
    memory_constants, memory_service.pass_due, memory_service.pass_window,
    memory_service.left_after_reply, memory_service.pass_ceiling, memory_service.second_ask,
    memory_service.unreadable_kind, memory_service.memory_failure,
    reply_lesson, counted_before, tokens.counts_of, learning.truncated, learning.stood_still,
    learning.next_ratio, is_too_long, learning.too_long_figures, learning.reply_takes_the_room,
    learning.lesson, ai_call.margin_for, ai_call.thinking_allowance, ai_call.reply_averages,
    call_outcome, call_tokens, call_pricing, call_money, call_cost, call_cut,
    spending_period, spending_summary, spending_total, spending_detail, spending_export,
    spending_clear, spending_forget, spending_claim, calls_after_start,
)}
FILES = sorted(CASES_DIR.glob("*.json"))


def read(path):
    return json.loads(path.read_text(encoding="utf-8"))["cases"]


def write(path, cases):
    text = json.dumps({"cases": cases}, ensure_ascii=False, indent=1) + "\n"
    # Anything an editor would hide or fold stays an escape; bytes keep LF on Windows.
    hidden = ("Cc", "Cf", "Cs", "Mn", "Zl", "Zp", "Zs")
    text = "".join(
        (json.dumps(c)[1:-1] if ord(c) > 0xFFFF else f"\\u{ord(c):04x}") if c not in " \n" and unicodedata.category(c) in hidden else c
        for c in text
    )
    path.write_bytes(text.encode("utf-8"))


def run(case):
    return json.loads(json.dumps(FUNCTIONS[case["fn"]](**case["input"])))


@pytest.mark.parametrize("case", [pytest.param(c, id=f"{p.stem}::{c['name']}") for p in FILES for c in read(p)])
def test_case(case):
    assert run(case) == case["expected"]


def test_every_function_has_a_case_and_the_files_are_found():
    assert {c["fn"] for p in FILES for c in read(p)} == set(FUNCTIONS)


def test_a_file_is_what_the_writer_writes(tmp_path):
    # So that regenerating changes nothing but the cases that moved.
    for path in FILES:
        again = tmp_path / path.name
        write(again, read(path))
        assert again.read_bytes() == path.read_bytes()


def test_hidden_characters_beyond_the_basic_plane_survive_a_write(tmp_path):
    flag = "\U0001F3F4\U000E0067\U000E0062\U000E0065\U000E006E\U000E0067\U000E007F"
    path = tmp_path / "flag.json"
    write(path, [{"input": flag}])
    assert read(path) == [{"input": flag}]


if __name__ == "__main__":
    for path in FILES:
        cases = read(path)
        for case in cases:
            case["expected"] = run(case)
        write(path, cases)
