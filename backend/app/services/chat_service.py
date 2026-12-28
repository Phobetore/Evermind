"""One chat turn: the person's message saved, then the reply written as it arrives.

Modes:
  send        — save the person's message, write its reply.
  regenerate  — last message a reply: add a version of it (history excludes it);
                last message the person's: write the reply it is missing.
  continue    — extend the version of the last reply that is on screen.

A version is cut short (``meta.interrupted``) from its first write until its last says it is whole;
one whose model stopped at the connection's max tokens is cut by its ceiling (``meta.ceiling``,
and why in ``meta.cut``), which is no one's doing, and says so until it is continued to its end or rewritten. The person's message is ``unanswered`` (``true``, or how the model failed) until its reply exists
or the person stops the turn. A reply that starts repeating itself is stopped there, and keeps what
came before the repeat with its first time (``meta.repeated``, with what a model is sent of it).
"""

import asyncio
import logging
import re
import time
from contextlib import aclosing

import aiosqlite

from ..errors import (
    MODEL_EMPTY,
    MODEL_ERROR,
    MODEL_ONLY_THOUGHT,
    MODEL_TOO_LONG,
    NO_AI_MESSAGE,
    NO_CONNECTION,
    AppError,
    NotFoundError,
)
from ..models.schemas import ChatRequest
from ..prompting import embeddings, retrieval, ways
from ..prompting.engine import (
    active_content,
    build_chat_payload,
    continuation_settled,
    is_out_of_character,
    join_pen,
    join_reply,
    reply_shown,
    reply_so_far,
    speaking_name,
    strip_thought,
    trim_reply,
)
from ..prompting.payloads import build_impersonate_payload, prompt_tokens
from ..prompting.repeats import cut_before_repeat, cut_repeat, repeat_start, repeat_words
from ..prompting.tokens import estimate_tokens
from ..providers import Answer, ProviderError, get_provider, max_tokens_sent
from ..providers.base import STOPPED_FOR_LENGTH, UNREACHABLE, CallFigures, unwritten
from ..providers.catalog import family_of, is_local, is_loopback
from ..repositories import characters as characters_repo
from ..repositories import conversations as convo_repo
from ..repositories import lore as lore_repo
from ..repositories import memories as memories_repo
from ..repositories import models as models_repo
from ..repositories import personas as personas_repo
from ..repositories import settings as settings_repo
from ..repositories.base import new_id
from . import calls, learning, limits, memory_service
from .ai_call import call_for, for_engine, pen_ceiling, reply_room
from .llm_json import describe_answer

logger = logging.getLogger(__name__)

# A reply in progress is saved this often: a server going down loses a second of it at most.
_FLUSH_SECONDS = 1.0
# A reply in progress is looked at for a repeat each time this many characters more have arrived,
# and once more at its end: a loop is stopped some forty words after it is plain, not paid for to
# the ceiling.
REPEAT_CHECK_CHARS = 200
# A pen stopped for repeating itself that keeps fewer words than this wrote nothing worth putting
# in the box: it is answered as a pen that wrote nothing.
PEN_MIN_WORDS = 3
# What the context bar above the conversation shows of the last reply's prompt.
# The facts sent go with them, by their ids, for the panel to mark them.
_CONTEXT_SHOWN = ("used_tokens", "budget", "context_size", "messages_included", "messages_total",
                  "lore_matched", "parts", "fact_ids")
# A turn of its own, not the reply's start given to the model to go on from: not every server
# takes that, and a model that reasons first often writes a new reply anyway.
_CONTINUE_INSTRUCTION = (
    "[Your previous reply was cut off. Write only what comes next, as if your words were glued "
    "to its last word: do not repeat any of it, do not start a new reply, and use the capitals "
    "and punctuation that fit where it stopped.]"
)


def message_sent_as(messages: list[dict], client_id: str | None) -> dict | None:
    if not client_id:
        return None
    return next((m for m in messages if (m.get("meta") or {}).get("client_id") == client_id), None)


def _refused(kind: str, message: str) -> dict:
    return {"refused": {"kind": kind, "message": message}}


def turn_shape(messages: list[dict], mode: str, content: str | None, client_id: str | None,
               message_mode: str) -> dict:
    """What a turn asked for reads and writes, before anything is saved: why it is refused, or
    the message sent before under the same client_id that already has what follows it
    (``joins``), or: the person's message it answers (``answering``, one there, by id) or adds
    (``adds``), the title that message gives a conversation with none, the reply that gets a
    version (``target``) and that version's index, how many of the messages the turn reads, and
    the line that asks for more of a reply."""
    shape = {"joins": None, "answering": None, "adds": None, "title": None, "target": None,
             "index": 0, "history": len(messages), "continue_line": None}
    if mode == "send":
        content = (content or "").strip()
        if not content:
            return _refused("empty_message", "Empty message.")
        sent = message_sent_as(messages, client_id)
        if sent is not None and messages[-1]["id"] != sent["id"]:
            # It has its reply, or others were sent since and a reply would answer them.
            return {**shape, "joins": sent["id"]}
        if sent is not None:
            return {**shape, "answering": sent["id"]}
        meta = {"unanswered": True}
        if message_mode in ("narrate", "ooc"):
            meta["mode"] = message_mode
        if client_id:
            meta["client_id"] = client_id
        title = _auto_title(content) if message_mode == "say" else None
        return {**shape, "adds": {"content": content, "meta": meta}, "title": title}
    if mode == "regenerate":
        if not messages:
            return _refused("nothing_to_regenerate", "Nothing to regenerate.")
        last = messages[-1]
        if last["role"] == "assistant":
            if not any(m["role"] == "user" for m in messages[:-1]):
                return _refused("nothing_to_regenerate",
                                "Nothing to regenerate: send a message first.")
            return {**shape, "target": last["id"], "index": len(last["variants"]),
                    "history": len(messages) - 1}
        return {**shape, "answering": last["id"]}
    if not messages or messages[-1]["role"] != "assistant":
        return _refused("nothing_to_continue",
                        "Nothing to continue: the last message is not a reply.")
    last = messages[-1]
    # A model is sent it cut before its repeat, so what it adds would be glued to a loop the story
    # still stores: written again, it helps; continued, it would not.
    if _repeats(last):
        return _refused("reply_repeats",
                        "This reply repeats itself: write it again rather than continue it.")
    return {**shape, "target": last["id"], "index": last["active_index"],
            "continue_line": {"role": "user", "variants": [_CONTINUE_INSTRUCTION],
                              "position": last["position"] + 1}}


def title_given(current: str | None, title: str | None) -> str | None:
    """The title a turn gives its conversation: the one its message brings (``title``, from
    turn_shape), and only to a conversation that has none yet."""
    return None if (current or "").strip() else title


def turn_context(stats: dict, reserve: int, history_limit: int) -> dict:
    """What a whole reply keeps of its prompt for the context bar: the prompt's figures, the room
    the prompt kept for the reply (not the ceiling sent) and the way's history limit."""
    context = {key: stats[key] for key in _CONTEXT_SHOWN}
    context.update(reply_room=reserve, history_limit=history_limit)
    return context


def unanswered_meta(meta: dict, why) -> dict:
    """A person's message's meta once it is said whether it still waits for its reply, and why:
    ``why`` None when it waits no more."""
    meta = {k: v for k, v in meta.items() if k != "unanswered"}
    if why is not None:
        meta["unanswered"] = why
    return meta


def also_answered(history: list[dict], answering: str) -> list[str]:
    """The ids of the person's other messages a reply to ``answering`` answers too, the newest
    first: those said since the last reply that still say they wait for one. ``history``: the
    story the reply is written on."""
    found = []
    for message in reversed(history):
        if message["role"] != "user":
            break
        if message["id"] != answering and "unanswered" in (message.get("meta") or {}):
            found.append(message["id"])
    return found


def rewritten_meta(meta: dict | None, index: int) -> dict:
    """A reply's meta once the person has rewritten its version ``index`` by hand. Words of the
    person's are not where the max tokens cut the model's (``ceiling``), nor why (``cut``), nor
    where a repeat stopped it (``repeated``): what a model is sent of it would be the words before
    the rewrite. Nor what the server read of the words it was sent (``truncated``), for the version
    it names. Cut short by a stop or a failure, it stays so: the rewrite may only have put a typo
    right."""
    meta = meta or {}
    marks = {key: dict(_mark(meta, key)) for key in ("ceiling", "cut", "repeated")}
    if any(str(index) in mark for mark in marks.values()):
        meta = {k: v for k, v in meta.items() if k not in marks}
        for key, mark in marks.items():
            mark.pop(str(index), None)
            if mark:
                meta[key] = mark
    truncated = meta.get("truncated")
    if isinstance(truncated, dict) and truncated.get("version") == index:
        meta = {k: v for k, v in meta.items() if k != "truncated"}
    return meta


def continuation_shown(existing: str, raw: str, sure: bool) -> dict:
    """What a page is shown of a continuation once ``raw`` has arrived: ``added``, what it adds to
    the reply ``existing``, joined to it, as far as that is sure, or None while its start is held
    back: until what it says again of the reply is known, unless it is ``sure``, nothing more to
    come. In an action the reply stopped inside, no further than what the next words cannot change
    (``reply_so_far``). No space at its end yet, for a closing mark that follows takes it away with
    it. ``thinking``: nothing but thinking has come, which a model may write into it first: it is
    never shown, as a reply's is not."""
    body = strip_thought(raw)
    if not body:
        return {"added": None, "thinking": raw.lstrip().startswith("<think>")}
    if not sure and not continuation_settled(existing, body):
        return {"added": None, "thinking": False}
    joined = join_reply(existing, body) if sure else reply_so_far(existing, body)
    return {"added": joined[len(existing):].rstrip(), "thinking": False}


def text_added(raw: str, existing: str, continue_mode: bool, char_name: str, user_name: str) -> str:
    """What a turn whose model wrote ``raw`` adds to the message, as it is saved: the reply trimmed,
    and a continuation joined to ``existing``, the version it goes on with."""
    body = trim_reply(raw, char_name=char_name, user_name=user_name)
    return join_reply(existing, body)[len(existing):] if continue_mode else body


def stopped_at_repeat(existing: str, added: str) -> dict | None:
    """Whether a reply repeats itself, read as it would be saved: ``added`` after ``existing``, the
    version a continuation goes on with. None when it does not; otherwise ``kept``, what is kept of
    what was added: what came before the repeat, with its first time, and ``sent``, what a model is
    sent of the version so stopped. Only what was added is cut, never the reply before it: a repeat
    placed inside that reply keeps nothing of it."""
    full = existing + added
    whole = cut_repeat(full)
    if whole is None:
        return None
    # ``sent`` is read on what arrived: what is kept no longer holds the repeat to find it by.
    return {"kept": whole[len(existing):], "sent": cut_before_repeat(full) or whole}


def saved_version(target: dict | None, index: int, body: str, existing: str, continue_mode: bool,
                  ending: dict | None, at_ceiling: bool, sent: int | None,
                  cut: dict | None, repeated: dict | None = None) -> dict:
    """The versions, the one shown and the meta that a save writes of a reply: ``body`` what the
    turn adds to it, as it is kept and not empty (a continuation's already joined to ``existing``,
    the version it goes on with); ``target`` the reply that gets it, None for a new one; cut
    short unless ``ending`` says how a whole version ended; ``at_ceiling``: it ended at the
    connection's max tokens, ``sent`` the max tokens the request carried, and ``cut`` the way the
    ceiling was asked for (``mode``, ``length``, ``model_id``) and the characters of reasoning
    (``thought``) that came with it; ``repeated``: it was stopped for repeating itself, by the AI
    it names, with what a model is sent of it."""
    others = set(_cut_short(target)) - {index} if target else set()
    marks = sorted(others if ending is not None else others | {index})
    # What the server counted of a version is that version's. Whether it read it whole names
    # its version: it goes once another is written whole, and holds until then.
    meta = {k: v for k, v in (target["meta"] if target else {}).items()
            if k not in ("interrupted", "ceiling", "cut", "usage", "repeated")
            and (k != "truncated" or ending is None)}
    meta.update(ending or {})
    if marks:
        meta["interrupted"] = marks
    # The version being written loses its mark: what it says now is this answer's.
    ceilings = {k: v for k, v in (_cut_at_ceiling(target) if target else {}).items()
                if k != str(index)}
    if at_ceiling:
        # What was sent, never the room the engine kept: an AI that sends none says none.
        ceilings[str(index)] = sent
    if ceilings:
        meta["ceiling"] = ceilings
    # Why it was cut, by the same version's index: the AI's ceiling as it was, the way's
    # length, and whether its thinking took the room from a reply that barely began.
    cuts = {k: v for k, v in _cut_why(target).items() if k != str(index)} if target else {}
    if at_ceiling:
        stored = (existing + body) if continue_mode else body
        cuts[str(index)] = {**cut, "thought": cut["thought"] > 0
                            and len(stored) < _THOUGHT_TOOK_THE_ROOM}
    if cuts:
        meta["cut"] = cuts
    # Stopped for repeating itself, by the same version's index.
    stops = ({k: v for k, v in _stopped_for_repeating(target).items() if k != str(index)}
             if target else {})
    if repeated is not None:
        stops[str(index)] = repeated
    if stops:
        meta["repeated"] = stops
    if not target:
        return {"variants": [body], "active_index": index, "meta": meta}
    variants = list(target["variants"])
    if continue_mode:
        variants[index] = existing + body
    else:
        variants.append(body)
    return {"variants": variants, "active_index": index, "meta": meta}


def fold_again(folded: bool, wrote: bool, continue_mode: bool, stopped: bool, silent: bool,
               refused: bool, first_role: str | None) -> bool:
    """Whether a model that answered nothing to a story opening on the greeting is asked again,
    with the greeting folded into the system prompt: once, and not for a continuation or a
    turn stopped. ``silent``: it wrote nothing and did not say why; ``refused``: its stream
    refused the prompt; ``first_role``: the role of the prompt's first message."""
    return (not folded and not wrote and not continue_mode and not stopped
            and (silent or refused) and first_role == "assistant")


_NOTHING_ADDED = {"kind": "nothing_added", "message": "The model had nothing to add."}


def turn_outcome(text: str, thought: int, stop: str | None, error_kind: str | None,
                 stopped: bool, continue_mode: bool, wrote: bool, said: bool) -> dict:
    """How a turn ends once its model is done, from what it adds as it is saved (``text``), the
    characters of reasoning, the model's stop, the kind of a failure its server told, whether
    anything but thinking arrived (``wrote``) and whether words are left of it once trimmed
    (``said``), which a continuation that only says its reply again does not keep:
    ``saved``, what is saved of the reply (``cut`` short, ``whole``, or None); ``failure``, what
    the turn says of how it failed or added nothing (a told failure's words are the caller's);
    ``unanswered``, what the person's message is then said to be waiting for: ``cleared``,
    ``failure``, or None when it is left as the reply's save leaves it."""
    if stopped or error_kind is not None:
        # What arrived is the reply as far as it goes, every word of it.
        failure = None if stopped else {"kind": error_kind}
        unanswered = None if text else "cleared" if stopped else "failure"
        return {"saved": "cut", "failure": failure, "unanswered": unanswered}
    if text:
        return {"saved": "whole", "failure": None, "unanswered": None}
    if continue_mode and said:
        # It wrote, but only what the reply already said: nothing to add, however long it thought.
        return {"saved": None, "unanswered": None, "failure": dict(_NOTHING_ADDED)}
    why = unwritten(Answer(text, thought, stop))
    if why is not None and why.kind == MODEL_ONLY_THOUGHT and wrote:
        # Blanks, or a line trimming takes away: it did not only think, and its room is not what
        # failed.
        why = None
    if why is not None:
        failure = {"kind": why.kind, "message": why.message}
        if why.reason:
            failure["reason"] = why.reason
    elif continue_mode:
        return {"saved": None, "unanswered": None, "failure": dict(_NOTHING_ADDED)}
    else:
        failure = {"kind": MODEL_EMPTY,
                   "message": "The model returned an empty reply. Try again or switch models."}
    return {"saved": None, "failure": failure, "unanswered": "failure"}


def turn_perf(started_at: float, first_token_at: float | None, now: float, usage: dict | None,
              text: str) -> dict:
    """{gen_seconds, first_token_seconds, tokens_per_s}, as a whole reply stores them: times in
    seconds, ``usage`` as the model's server gave it, ``text`` the reply as it arrived."""
    gen_seconds = now - (first_token_at or started_at)
    completion_tokens = None
    if isinstance(usage, dict):
        completion_tokens = usage.get("completion_tokens") or usage.get("output_tokens")
    if not completion_tokens:
        completion_tokens = estimate_tokens(text)
    return {
        "gen_seconds": round(now - started_at, 2),
        "first_token_seconds": round((first_token_at or now) - started_at, 2),
        "tokens_per_s": round(completion_tokens / gen_seconds, 1) if gen_seconds > 0.2 else None,
    }


_TITLE_LENGTH = 60
# Sentences shorter than this are where a message begins, not what it is about: "Hi.", "M.".
_SHORTEST_SENTENCES = 15
_AROUND_A_TITLE = " \"'«»*"
# A quote at a title's end, and the one that opens what it closes: it goes only with that one,
# taken off the title's start, or the title would end on half a pair: 'She whispers, "Run.'.
_OPENED_BY = {'"': '"', "'": "'", "»": "«"}
# Where a sentence ends: its stops, and the quotes or the bracket that close it, a guillemet after
# its space too, before a space.
_SENTENCE_END = re.compile(r"[.!?…]+(?:[\"'»”’)]| »)*(?= )")
# What a title cut at a word does not end on: what announces the words that were left out.
_BEFORE_A_CUT = " ,;:-–—«("


def _auto_title(content: str) -> str:
    """Conversation title from the first user message, RP markup stripped."""
    # Bounded first: these patterns are quadratic on a long run of unclosed brackets.
    content = content[:1000]
    text = re.sub(r"\*[^*]*\*", " ", content)
    text = re.sub(r"\[[^\]]*\]", " ", text)
    text = re.sub(r"\s+", " ", text)
    body = text.lstrip(_AROUND_A_TITLE)
    opened = text[:len(text) - len(body)]
    text = _end_trimmed(body, opened)
    if not text:
        text = re.sub(r"[*\[\]]+", " ", content)
        text = re.sub(r"\s+", " ", text).strip()
        opened = ""
    return _shortened(text, opened)


def _end_trimmed(text: str, opened: str) -> str:
    """``text`` without the spaces and marks at its end, but for a quote that closes what nothing
    taken off its start (``opened``) opened."""
    end = len(text)
    while end and text[end - 1] in _AROUND_A_TITLE and _OPENED_BY.get(text[end - 1], "") in opened:
        end -= 1
    return text[:end]


def _shortened(text: str, opened: str) -> str:
    """A title of 60 characters at most, never cut inside a word: the whole sentences that fit,
    else the words before the last space and an ellipsis, else 59 characters of a word too long.
    ``opened``: what was taken off the start of the text, whose quotes its end may close."""
    if len(text) <= _TITLE_LENGTH:
        return text
    # With the character after the limit: a sentence that ends there is followed by a space.
    head = text[:_TITLE_LENGTH + 1]
    ends = [m.end() for m in _SENTENCE_END.finditer(head)]
    if ends:
        sentences = _end_trimmed(head[:ends[-1]], opened)
        # Dots alone are no sentence either, however many.
        if len(sentences) >= _SHORTEST_SENTENCES and sentences.strip(".!?… "):
            return sentences
    space = head.rfind(" ", 0, _TITLE_LENGTH)
    words = head[:space].rstrip(_BEFORE_A_CUT) if space > 0 else ""
    return (words or text[:_TITLE_LENGTH - 1]) + "…"


async def _conversation(db: aiosqlite.Connection, convo_id: str) -> dict:
    convo = await convo_repo.get(db, convo_id, with_messages=False)
    if not convo:
        raise NotFoundError("Conversation not found.", "conversation")
    return convo


async def _character(db: aiosqlite.Connection, convo: dict) -> dict:
    character = await characters_repo.get(db, convo["character_id"])
    if not character:
        raise NotFoundError("Character not found.", "character")
    return character


async def _ai(db: aiosqlite.Connection, convo: dict, settings: dict):
    resolved = await models_repo.resolve(db, convo.get("model_id"))
    if resolved is None:
        raise AppError(NO_AI_MESSAGE, kind=NO_CONNECTION)
    model, service = resolved
    # What the provider sends, and what the engine keeps for the reply, from one place.
    call = call_for(model, service, room=reply_room(convo, settings))
    return call, (model, service)


async def _resolve(db: aiosqlite.Connection, convo_id: str):
    convo = await _conversation(db, convo_id)
    character = await _character(db, convo)
    persona = await personas_repo.for_conversation(db, convo)
    settings = await settings_repo.get_all(db)
    call, ai = await _ai(db, convo, settings)
    return convo, character, persona, call, settings, ai


async def prepare(db: aiosqlite.Connection, convo: dict) -> dict:
    """What a turn reads of a conversation to build its prompt, and what an outlook reads to
    build the same one ahead of it: the conversation as its card's choices are drawn, the character,
    the persona, the messages, the facts, the lorebook and the settings. No AI: an outlook counts
    one that has none."""
    character = await _character(db, convo)
    return {
        "conversation": await convo_repo.as_drawn(db, convo),
        "character": character,
        "persona": await personas_repo.for_conversation(db, convo),
        "settings": await settings_repo.get_all(db),
        "messages": await convo_repo.list_messages(db, convo["id"]),
        "memories": await memories_repo.list_for_conversation(db, convo["id"]),
        "lore_entries": await lore_repo.list_for_character(db, character["id"]),
    }


async def learned_it_reasons(db: aiosqlite.Connection, call: dict) -> None:
    """A reply showed reasoning: kept on its AI, so that its next ceiling leaves room for it."""
    await models_repo.learn_reasons(db, call["model_id"], call["model"])


def _counted_before(messages: list[dict], call: dict, leaving: dict | None) -> list[tuple[int, int]]:
    """The last two whole replies of the story that this AI's server counted for the model it
    names now, oldest first: what it read of each, and what the engine had estimated. A count
    that does not name its model was stored before counts did, by a model no longer known: it is
    not one of them. ``leaving``, the reply being rewritten, is not one of them either."""
    found = []
    for message in messages:
        meta = message.get("meta") or {}
        usage, context = meta.get("usage"), meta.get("context")
        if (message is leaving or message["role"] != "assistant" or not isinstance(usage, dict)
                or not isinstance(context, dict) or usage.get("model_id") != call["model_id"]
                or usage.get("model") != call["model"]):
            continue
        prompt, estimate = usage.get("prompt"), context.get("used_tokens")
        if isinstance(prompt, int) and isinstance(estimate, int):
            found.append((prompt, estimate))
    return found[-2:]


def _still(stats: dict, first: int) -> float:
    """How much of a prompt (0 to 1) reads the same from one reply to the next, which is all its
    service's cache can hold of it: all of it while the story is sent from its ``first`` message,
    but for its end; once the oldest are left out it moves at each reply, and only the card stays.
    By the position, as a greeting moved into the system message is one message less and left out
    of nothing."""
    if stats["oldest_visible"] <= first:
        return 1.0
    return stats["parts"]["card"] / stats["used_tokens"]


def _goes_on(messages: list[dict], call: dict, way: dict) -> bool:
    """Whether a prompt begins as the last one its server counted in the story did, the version
    being written again included: of the same AI and model, under the same way, which rereads as
    many messages. The first of a story, of an AI or of a way does not: its beginning may be in no
    cache yet. A reply that does not say its way, stored before it was kept or written elsewhere,
    is judged by what it reread; one whose meta cannot be read says nothing."""
    for message in reversed(messages):
        meta = message.get("meta")
        if not isinstance(meta, dict):
            continue
        usage, context = meta.get("usage"), meta.get("context")
        if (message["role"] == "assistant" and isinstance(usage, dict)
                and isinstance(context, dict)):
            return (usage.get("model_id") == call["model_id"]
                    and usage.get("model") == call["model"]
                    and context.get("history_limit") == way["history_limit"]
                    and context.get("way") in (None, way["id"]))
    return False


def _mark(meta: dict | None, name: str) -> dict:
    """What a reply's meta says of some of its versions, by their index as a string. Anything but an
    object says nothing of any: a file that was imported may hold it."""
    mark = (meta or {}).get(name)
    return mark if isinstance(mark, dict) else {}


def _cut_short(message: dict) -> list[int]:
    """Which versions of a reply were cut short, by their index."""
    marks = (message.get("meta") or {}).get("interrupted")
    return [index for index in marks if type(index) is int] if isinstance(marks, list) else []


def _cut_at_ceiling(message: dict) -> dict[str, int | None]:
    """Which versions of a reply the connection's max tokens cut, by their index as a string, each
    with the max tokens it was written under, or None when none was sent and the server's own
    limit applied."""
    return _mark(message.get("meta"), "ceiling")


# Under this many characters written, a cut reply that thought first was cut by its thinking.
_THOUGHT_TOOK_THE_ROOM = 200


def _stopped_for_repeating(message: dict) -> dict[str, dict]:
    """Which versions of a reply were stopped for repeating themselves, by their index as a string,
    each with the AI that wrote it and what a model is sent of it."""
    return {index: mark for index, mark in _mark(message.get("meta"), "repeated").items()
            if isinstance(mark, dict)}


def _repeats(message: dict) -> bool:
    """Whether the version of a reply shown repeats itself: its text loops, or it was stopped for
    repeating itself (``meta.repeated``), its text then keeping the first time of the repeat."""
    return (str(message.get("active_index") or 0) in _stopped_for_repeating(message)
            or repeat_start(active_content(message)) is not None)


def _cut_why(message: dict) -> dict[str, dict]:
    """Why each version ``meta.ceiling`` marks was cut, by the same index: ``mode``, the AI's
    ceiling then, ``length``, the way's, and ``thought``, whether its thinking took the room."""
    return _mark(message.get("meta"), "cut")


def _scene(messages: list[dict]) -> tuple[str, str]:
    """What the player said last in character, and the last reply: an aside out of character
    asks nothing of the story, and on a continue the reply is the one that goes on."""
    said = next((active_content(m) for m in reversed(messages)
                 if m["role"] == "user" and not is_out_of_character(m)), "")
    answer = next((active_content(m) for m in reversed(messages) if m["role"] == "assistant"), "")
    return said, answer


async def run_turn(db: aiosqlite.Connection, request: ChatRequest, turn) -> dict | None:
    """Writes one reply, and says how it ended if it failed or added nothing. A request it cannot
    run raises before anything is saved."""
    convo = await _conversation(db, request.conversation_id)
    story = await prepare(db, convo)
    character, persona, settings = story["character"], story["persona"], story["settings"]
    messages = story["messages"]
    call, ai = await _ai(db, convo, settings)
    # Read with the turn: a way changed on another device plays from the next one.
    way = ways.way_for(convo, settings)
    reminders = {key: way[key] for key in ways.REMINDER_FIELDS}
    char_name = speaking_name(character)
    user_name = (persona or {}).get("name") or "User"

    titled = None  # the title the person's first message just gave the conversation
    continue_mode = request.mode == "continue"
    shape = turn_shape(messages, request.mode, request.content, request.client_id,
                       request.message_mode)
    if refused := shape.get("refused"):
        raise AppError(refused["message"], kind=refused["kind"])
    by_id = {m["id"]: m for m in messages}
    if shape["joins"] is not None:
        turn.user_message = by_id[shape["joins"]]
        return None  # it has its reply, or others were sent since and a reply would answer them
    # the person's message, when the reply is a new one
    answering = by_id[shape["answering"]] if shape["answering"] is not None else None
    # the reply that gets a new version, or more of the one it has
    target = by_id[shape["target"]] if shape["target"] is not None else None
    history = messages[:shape["history"]]
    if shape["adds"] is not None:
        answering = await convo_repo.add_message(db, convo["id"], "user", [shape["adds"]["content"]],
                                                 meta=shape["adds"]["meta"])
        titled = title_given(convo.get("title"), shape["title"])
        if titled is not None:
            await convo_repo.update(db, convo["id"], {"title": titled})
        messages = messages + [answering]
        history = messages
    if shape["continue_line"] is not None:
        history = history + [shape["continue_line"]]

    async def say_unanswered(why) -> None:
        """Whether the person's message still waits for its reply, and why, for a later page."""
        nonlocal answering
        meta = unanswered_meta(answering["meta"], why)
        if meta != answering["meta"]:
            answering = await convo_repo.update_message(db, answering["id"], meta=meta) or answering

    async def all_answered() -> None:
        """The reply answers every message of the person's since the last one, not only the newest:
        one left without its reply keeps its mark until then."""
        await say_unanswered(None)
        also = also_answered(history, answering["id"])
        for m in reversed(history):
            if m["id"] in also:
                await convo_repo.update_message(db, m["id"], meta=unanswered_meta(m["meta"], None))

    def failed(why: dict) -> dict:
        """What the person is told of a reply that did not come, with what helps: the ceiling an
        only-thought reply was written under, and whether an unreachable service is on this
        network."""
        if why["kind"] == MODEL_ONLY_THOUGHT:
            model = ai[0]
            return {**why, "ceiling": {"mode": model.get("reply_cap_mode") or "auto",
                                       "tokens": max_tokens_sent(call),
                                       "model_id": call["model_id"]}}
        if why["kind"] == UNREACHABLE:
            service = ai[1]
            base_url = service.get("base_url") or ""
            family = family_of(service.get("provider") or "", base_url,
                               service.get("family") or "generic", service.get("family_url"))
            return {**why, "local": is_local(family, base_url) or is_loopback(base_url)}
        return why

    if answering is not None:
        await say_unanswered(True)
    turn.user_message = answering
    turn.message_id = target["id"] if target else new_id()
    existing = target["variants"][target["active_index"]] if continue_mode else ""
    turn.text = existing
    # What a page shows is what is kept: a start is held back until it is known not to be the
    # character's name, and a continuation's until what it says again of the reply is known. In an
    # action the reply stopped inside, what follows is held until it is known where it closes.
    holding = True
    shown = ""  # what the turn has added on screen, while its start is held or it continues
    turn.accepted.set()

    memories, lore_entries = story["memories"], story["lore_entries"]

    # Facts ranked by relevance to what the player said and the reply before it; without
    # semantic memory, by recency.
    query = await retrieval.scene_query(*_scene(messages if continue_mode else history))
    embedding_map = await memories_repo.list_embeddings(db, convo["id"])
    relevance_scores = retrieval.rank(query, embedding_map)

    def _build(passages=None, fold_leading_assistant=False):
        return build_chat_payload(
            character=character, persona=persona, conversation=story["conversation"],
            messages=history, connection=for_engine(call),
            global_instructions=settings.get("global_instructions") or "",
            memories=memories, lore_entries=lore_entries,
            # A continuation is told the most it may add, by the way's length.
            reply_length=way["reply_length"], continuing=continue_mode,
            history_limit=way["history_limit"],
            relevance_scores=relevance_scores,
            retrieved_passages=passages,
            fold_leading_assistant=fold_leading_assistant,
            reminders=reminders,
            fact_ids=True,
        )

    payload = _build()  # pass 1 — exposes oldest_visible / fact_positions

    passages = None
    passage_budget = ways.passage_budget(reminders, payload.stats["budget"])
    if passage_budget and query is not None:
        candidates = [m for m in history if m["position"] < payload.stats["oldest_visible"]
                      and not is_out_of_character(m)]
        if candidates:
            msg_emb = await convo_repo.list_message_embeddings(db, convo["id"])
            for m in candidates:  # lazy-fill vectors for newly out-of-window messages
                # Hundreds of them can each be a request: a stop does not wait for them.
                if turn.stopped:
                    break
                if m["id"] not in msg_emb:
                    text = active_content(m)
                    vecs = await embeddings.embed([text], kind="passage")
                    if vecs:
                        blob = embeddings.pack(vecs[0])
                        if await convo_repo.set_message_embedding(db, m["id"], blob):
                            msg_emb[m["id"]] = blob
            cand_map = {m["id"]: msg_emb[m["id"]] for m in candidates if m["id"] in msg_emb}
            scores = None if turn.stopped else retrieval.rank(query, cand_map)
            if scores:
                passages = retrieval.select_passages(
                    scores, candidates, passage_budget,
                    exclude_positions=set(payload.stats["fact_positions"]))
                if passages:
                    payload = _build(passages)  # pass 2 — inject RELEVANT PAST

    chunks: list[str] = []
    usage = None
    stop = None  # the server's word for why the model stopped
    thought = 0  # characters of reasoning, only counted: what a model thinks is not its reply
    first_token_at = None
    started_at = time.monotonic()
    index = shape["index"]
    written = False
    # What the turn adds, once what arrived was seen to repeat itself: fixed there, as more of the
    # same could place the repeat elsewhere. And what a model is sent of the version so stopped.
    kept: str | None = None
    sent = ""
    # What each request to the model served, on its row.
    who = calls.for_conversation("reply" if request.mode == "send" else request.mode, convo,
                                 character, title=titled, message_id=turn.message_id,
                                 variant=index)

    async def read_model(provider) -> None:
        """Touches no database, so that a stop, which cancels it, cannot land in a write. A reply
        seen to repeat itself ends here: leaving the stream closes it, and the request with it."""
        nonlocal usage, first_token_at, stop, thought
        stop, thought = None, 0
        arrived = looked = 0  # characters of the reply received, and when they were looked at last
        figures = getattr(provider, "figures", None)
        async with aclosing(provider.stream_chat(payload)) as stream:
            async for event in stream:
                if event.type == "done":
                    usage, stop = event.usage, event.stop
                    continue
                if event.type != "delta":
                    thought += event.count  # reasoning is no word of the reply, nor its first
                    turn.think()
                    continue
                first_token_at = first_token_at or time.monotonic()
                chunks.append(event.text)
                if continue_mode or holding:
                    show()
                else:
                    turn.add(event.text)
                arrived += len(event.text)
                if arrived - looked >= REPEAT_CHECK_CHARS:
                    looked = arrived
                    if stopped_repeating(figures):
                        break
            else:
                if arrived > looked:
                    stopped_repeating(figures)  # what came since the last look, once it all came

    def stopped_repeating(figures: CallFigures | None) -> bool:
        """Whether what has arrived repeats itself, read as it would be saved. If so, what is kept
        of it is fixed, and shown in place of what arrived: what came before the repeat, with its
        first time. Only what the turn adds is cut, never the reply a continuation goes on with.
        ``figures``: the call's, which then say it was cut."""
        nonlocal kept, sent
        stopped_at = stopped_at_repeat(existing, added_text())
        if stopped_at is None:
            return False
        kept, sent = stopped_at["kept"], stopped_at["sent"]
        turn.replace(existing + kept)
        if figures is not None:
            # On the call's row, as for a reply its ceiling cut: it did not end on its own. Said
            # here, before the stream is closed: a stop that lands while it closes would skip
            # anything said after.
            figures.cut = True
        return True

    def show(ended: bool = False) -> None:
        """Shows what has arrived, without the character's name at its head (``reply_shown``): of a
        reply until its first word is sure, which then grows as it comes; of a continuation, what
        it adds to the reply, as far as ``continuation_shown`` says it is sure: the reply it goes
        on with is shown while its start is held or its model thinks. All of it once it has
        ``ended``, and nothing more once what is kept of a repeat is fixed."""
        nonlocal holding, shown
        if kept is not None:
            return
        added = reply_shown("".join(chunks), char_name, ended or not holding)
        if continue_mode:
            sight = continuation_shown(existing, added, ended)
            if sight["thinking"]:
                turn.think()
            added = sight["added"]
            if added is None:
                return
            holding = False
        elif strip_thought(added):
            holding = False
        if len(added) > len(shown):
            turn.add(added[len(shown):])
            shown = added

    def added_text(ended: bool = True) -> str:
        """What the turn adds to the message, as it is saved: a continuation joined to its reply,
        and only what is kept once it was seen to repeat itself. Until it has ``ended``, no more
        of a continuation than a page is shown."""
        if kept is not None:
            return kept
        if continue_mode and not ended:
            body = trim_reply("".join(chunks), char_name=char_name, user_name=user_name)
            return continuation_shown(existing, body, False)["added"] or ""
        return text_added("".join(chunks), existing, continue_mode, char_name, user_name)

    async def save(ending: dict | None = None, at_ceiling: bool = False,
                   repeated: dict | None = None, ended: bool = True) -> None:
        """What has arrived, cut short unless ``ending`` says how a whole version ended;
        ``at_ceiling``: it ended because the connection's max tokens were reached; ``repeated``:
        it was stopped for repeating itself, and this is its mark; not ``ended``: more may come."""
        nonlocal written
        body = added_text(ended)
        if not body:
            return
        how = None
        if at_ceiling:
            how = {"mode": ai[0].get("reply_cap_mode") or "auto", "length": way["reply_length"],
                   "thought": thought,
                   # The AI that wrote it, which another may have replaced since.
                   "model_id": call["model_id"]}
        saved = saved_version(target, index, body, existing, continue_mode, ending, at_ceiling,
                              max_tokens_sent(call) if at_ceiling else None, how, repeated)
        if target:
            await convo_repo.update_message(db, target["id"], variants=saved["variants"],
                                            active_index=index, meta=saved["meta"], reread=True)
        elif written:
            await convo_repo.update_message(db, turn.message_id, variants=saved["variants"],
                                            meta=saved["meta"])
        else:
            await convo_repo.add_message(db, convo["id"], "assistant", saved["variants"],
                                         meta=saved["meta"], message_id=turn.message_id)
            if answering is not None:
                await all_answered()
        written = True

    # At most three passes. A model that answers nothing to a story opening on the greeting is
    # asked again with it folded into the system prompt (see build_chat_payload). Not one that
    # said why it wrote nothing, by reasoning, running out of room or a word of its server's: the
    # same question would get the same answer, and its tokens are paid for. And a server that
    # refuses the prompt as too long is asked once more, with what its refusal taught.
    error = None
    folded = asked_shorter = widened = False
    margin_before = None  # the AI's fit_margin before a refusal widened it
    for _attempt in range(3):
        if turn.stopped:
            break
        # Built out here so that what its server said, in provider.figures, outlives the read,
        # which a stop cancels.
        provider = get_provider(call)
        # Each pass is its own request, and its own row: a refusal asked again leaves both.
        async with calls.recording(provider, ai, who, attempt=_attempt,
                                   prompt_estimate=payload.stats["used_tokens"]) as recording:
            if turn.stopped:
                # Stopped while its row was written: the request never goes, and leaves no row.
                recording.unsent()
                break
            turn.reading = asyncio.create_task(read_model(provider))
            try:
                while not turn.reading.done():
                    await asyncio.wait({turn.reading}, timeout=_FLUSH_SECONDS)
                    # What is held back is not shown yet, and is not saved either.
                    if not turn.reading.done() and not holding:
                        await save(ended=False)
            except BaseException:
                # A cancel that lands in a save leaves its write open on this connection, and the
                # row's end, on another, would wait for it. What it wrote, the next save writes
                # again whole; the server's stop ends the turn with what was committed.
                await asyncio.shield(db.rollback())
                raise
            error = None if turn.reading.cancelled() else turn.reading.exception()
            # Whether it wrote is the reply's word, as it is saved, not the stream's. A stop that
            # lands once the repeat was seen, while the stream closes, stopped nothing: the reply
            # had ended there, as it is saved.
            recording.mark(calls.outcome_of(
                error, getattr(provider, "figures", None) or CallFigures(),
                stopped=turn.reading.cancelled() and kept is None,
                wrote=bool(added_text())),
                error=error)
        if not chunks and not turn.stopped and learning.is_too_long(error):
            if asked_shorter:
                # Refused again: the margin this turn added cured nothing, and is not kept.
                if widened:
                    await learning.take_back_margin(db, call, margin_before)
                break
            if learning.reply_takes_the_room(error.message, sent=call.get("max_tokens"),
                                             said=error.said):
                break  # no shorter story would be answered: the server's refusal is told
            current = await models_repo.get_row(db, call["model_id"])
            if current is None:
                break
            estimate = payload.stats["used_tokens"]
            taught = learning.lesson(call, current, message=error.message, estimate=estimate,
                                    said=error.said)
            # The size and the count it said, or a wider margin, make the prompt shorter.
            refused = call
            call = call_for({**current, **taught}, ai[1], room=reply_room(convo, settings))
            shorter = _build(passages, fold_leading_assistant=folded)
            if shorter.stats["used_tokens"] >= estimate:
                # The story already fitted: the refusal was about something else. Nothing is
                # learned, and the server's own refusal is told.
                call = refused
                break
            await learning.after_too_long(db, refused, ai[0], message=error.message,
                                          estimate=estimate, said=error.said)
            margin_before = current.get("fit_margin")
            widened = (taught.get("fit_margin") or 0) > (margin_before or 0)
            asked_shorter = True
            ai = ({**current, **taught}, ai[1])
            payload = shorter
            continue
        # Refusing the greeting may be said in the stream rather than by silence.
        refused = isinstance(error, ProviderError) and error.kind == MODEL_ERROR and not error.status
        silent = error is None and unwritten(Answer("", thought, stop)) is None
        first_role = payload.messages[0]["role"] if payload.messages else None
        if not fold_again(folded, bool(chunks), continue_mode, turn.stopped, silent, refused,
                          first_role):
            break
        folded = True
        payload = _build(passages, fold_leading_assistant=True)
    if asked_shorter and not chunks and learning.is_too_long(error):
        # Refused again once what the first refusal said was learned: the person is told so.
        error = ProviderError(error.message, MODEL_TOO_LONG, error.status, said=error.said)

    # However the turn ends: a model whose reasoning ate its whole ceiling wrote nothing, and is
    # the one whose next ceiling must leave room for it.
    if thought > 0 or "".join(chunks).lstrip().startswith("<think>"):
        await learned_it_reasons(db, call)
    if chunks or thought:
        # What its server says of it now, after a reply rather than in front of one.
        model, service = ai
        if why := limits.due(model, service, limits.started_at, after_reply=True):
            limits.schedule_refresh(model["id"], fresh=why == "loaded")

    if chunks and (holding or continue_mode):
        show(ended=True)  # the stream ended, or was stopped, while some of it was held
    text = added_text()
    if error is not None and not isinstance(error, ProviderError):
        await save()  # what arrived is kept before whatever broke is told
        raise error
    # A stop that lands once the repeat was seen changes nothing: the reply had ended there.
    end = turn_outcome(
        text, thought, stop, error.kind if error else None,
        turn.stopped and (kept is None or error is not None), continue_mode,
        wrote=strip_thought("".join(chunks)) != "",
        said=kept is not None
        or bool(trim_reply("".join(chunks), char_name=char_name, user_name=user_name).strip()))
    failure = end["failure"]
    if failure is not None:
        # A failure its server told is said in the server's own words.
        failure = failed({"kind": error.kind, "message": error.message} if error else failure)
    if end["saved"] == "cut":
        await save()
    elif kept == "" and continue_mode and written:
        # A continuation that kept nothing: the reply is put back as it was before the turn, which
        # a save of the second may have written with some of the repeat.
        await convo_repo.update_message(db, target["id"], variants=target["variants"],
                                        active_index=target["active_index"],
                                        meta=target["meta"], reread=True)
    if end["unanswered"] is not None and answering is not None:
        await say_unanswered(None if end["unanswered"] == "cleared" else failure)
    if end["saved"] != "whole":
        return failure

    perf = turn_perf(started_at, first_token_at, time.monotonic(), usage, "".join(chunks))
    # The way, for the next reply to know whether it begins as this one did (_goes_on).
    context = {**turn_context(payload.stats, call["reserve"], way["history_limit"]),
               "way": way["id"]}
    ending = {"perf": perf, "context": context}
    if kept is not None:
        # Stopped for repeating itself: neither cut short by anyone nor at its ceiling, even when
        # its server said it ran into it. It teaches nothing: it has no length of its own, and what
        # its server counted, if it said, holds the repeat that is not kept.
        await save(ending, repeated={"model_id": call["model_id"], "sent": sent})
    else:
        at_ceiling = stop == STOPPED_FOR_LENGTH
        # Only a whole reply teaches: what its server counted, against what the engine estimated.
        figures = getattr(provider, "figures", None) or CallFigures()
        estimate = payload.stats["used_tokens"]
        cut = await learning.after_whole_reply(
            db, call, ai[0], figures=figures, estimate=estimate,
            # One cut at its ceiling, or a continuation, has no length of its own.
            length=None if at_ceiling or continue_mode else way["reply_length"],
            visible="".join(chunks),
            earlier=_counted_before(messages, call, target),
            still=_still(payload.stats, history[0]["position"] if history else 0),
            anew=not _goes_on(messages, call, way))
        if counts := learning.counts_of(figures.usage):
            ending["usage"] = {"prompt": counts[0], "completion": counts[1],
                               "model_id": call["model_id"], "model": call["model"]}
        if cut is not None:
            # The version it was read for, and the AI and the model that read it.
            ending["truncated"] = {**cut, "version": index, "model_id": call["model_id"],
                                   "model": call["model"]}
        await save(ending, at_ceiling=at_ceiling)
    await convo_repo.touch(db, convo["id"])
    memory_service.schedule_if_due(convo["id"])
    return None


def pen_stopped_at_repeat(typed: str, raw: str, char_name: str, user_name: str) -> str | None:
    """Whether what a pen wrote (``raw``) repeats itself, read as the box would hold it: what is
    ``typed`` and the words joined to it. None when it does not; otherwise what the pen adds that
    comes before the repeat, with its first time: only what it adds is cut, never what is typed.
    The names as ``trim_reply`` takes them, the person's being the one who speaks."""
    body = trim_reply(raw, char_name=char_name, user_name=user_name)
    whole = cut_repeat(join_pen(typed, body) if typed else body)
    return None if whole is None else whole[len(typed):]


def pen_outcome(raw: str, thought: int, stop: str | None, kept: str | None, own_room: bool,
                char_name: str, user_name: str) -> dict:
    """How a pen ends once its model is done, from what it wrote (``raw``), the characters of
    reasoning, the model's stop, what is ``kept`` of a pen stopped for repeating itself (None when
    it was not) and whether it was sent a room of its own, narrower than its AI's (``own_room``):
    ``text``, what the box is given, or ""; ``reasons``, whether it teaches that its model reasons;
    ``failure``, why there is no text."""
    if kept is None:
        text = trim_reply(raw, char_name=char_name, user_name=user_name)
    else:
        # Stopped for repeating itself: what came before the repeat, if that is a few words.
        text = kept if len(repeat_words(kept)) >= PEN_MIN_WORDS else ""
    # Whether the model wrote, read on what it sent rather than on what the box is given: blanks,
    # a line trimming takes away or a loop the stop cut are words it wrote; thinking between
    # <think> tags is not.
    wrote = strip_thought(raw) != ""
    # A pen that ran out of a room of its own without writing spent it on thinking, shown or not:
    # some models reason without a word of it in the stream. Sent the same room again it would
    # fail at every press; known to reason, it is sent its AI's.
    ran_out = not wrote and stop == STOPPED_FOR_LENGTH and own_room
    failure = None
    if not text:
        # Stopped for repeating itself, how its server ended it says nothing of why there is none.
        why = unwritten(Answer(text, thought, stop)) if kept is None else None
        if why is not None and why.kind == MODEL_ONLY_THOUGHT and wrote:
            why = None  # it wrote, if nothing the box is given: it did not only think
        if why is None:
            failure = {"kind": MODEL_EMPTY,
                       "message": "The model did not suggest anything. Try again."}
        else:
            failure = {"kind": why.kind, "message": why.message}
            if why.reason:
                failure["reason"] = why.reason
    return {"text": text, "reasons": thought > 0 or ran_out, "failure": failure}


async def read_pen(provider, payload, *, typed: str, char_name: str,
                   user_name: str) -> tuple[Answer, str | None]:
    """What the pen wrote, read as a reply is, and stopped as one is: each time
    ``REPEAT_CHECK_CHARS`` more have arrived, and once the stream ended, it is looked at for a
    repeat (``pen_stopped_at_repeat``), and the call is closed at the first. Then the second is
    what is kept, fixed there. None when it did not repeat."""
    parts: list[str] = []
    thought = 0
    stop = None
    arrived = looked = 0
    kept: str | None = None
    figures = getattr(provider, "figures", None)

    def repeats() -> str | None:
        found = pen_stopped_at_repeat(typed, "".join(parts), char_name, user_name)
        if found is not None and figures is not None:
            # On the call's row, as for a reply its ceiling cut: it did not end on its own. Said
            # before the stream is closed: a cancel that lands while it closes would skip
            # anything said after.
            figures.cut = True
        return found

    async with aclosing(provider.stream_chat(payload)) as stream:
        async for event in stream:
            if event.type == "done":
                stop = event.stop
            elif event.type != "delta":
                thought += event.count
            else:
                parts.append(event.text)
                arrived += len(event.text)
                if arrived - looked >= REPEAT_CHECK_CHARS:
                    looked = arrived
                    kept = repeats()
                    if kept is not None:
                        break
        else:
            if arrived > looked:
                kept = repeats()
    return Answer("".join(parts), thought, stop, figures=figures or CallFigures()), kept


async def impersonate(db: aiosqlite.Connection, convo_id: str, draft: str = "") -> dict:
    """Ghost-write the player's next message, or what follows ``draft``, what they have typed of
    it. Returns {"text": ...}, what the model wrote: the page joins it to what is typed."""
    convo, character, persona, call, settings, ai = await _resolve(db, convo_id)
    char_name = speaking_name(character)
    user_name = (persona or {}).get("name") or "User"
    messages = await convo_repo.list_messages(db, convo_id)
    if not messages:
        raise AppError("Nothing to write: the conversation is empty.", kind="conversation_empty")

    payload = build_impersonate_payload(
        character, persona, await convo_repo.as_drawn(db, convo), messages, for_engine(call),
        history_limit=ways.way_for(convo, settings)["history_limit"], draft=draft)
    # The budget and the story are those of a reply; what the pen may write is its own room.
    room = pen_ceiling(call)
    provider = get_provider({**call, "max_tokens": room})
    # What is typed is what the pen's words are joined to, as the page joins them.
    typed = draft if draft.strip() else ""
    async with calls.recording(provider, ai, calls.for_conversation("pen", convo, character),
                               prompt_estimate=prompt_tokens(payload)) as recording:
        answer, kept = await read_pen(provider, payload, typed=typed, char_name=user_name,
                                      user_name=char_name)
        end = pen_outcome(answer.text, answer.thought, answer.stop, kept,
                          room != call["max_tokens"], char_name=user_name, user_name=char_name)
        recording.mark("whole" if end["text"] else "empty")
    if end["reasons"]:
        await learned_it_reasons(db, call)
    if failure := end["failure"]:
        logger.warning("impersonation: empty answer, %s, %d characters of reasoning, stopped with %r",
                       describe_answer(answer.text), answer.thought, answer.stop)
        raise AppError(failure["message"], 502, kind=failure["kind"], reason=failure.get("reason"))
    return {"text": end["text"]}
