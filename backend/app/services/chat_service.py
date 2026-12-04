"""One chat turn: the person's message saved, then the reply written as it arrives.

Modes:
  send        — save the person's message, write its reply.
  regenerate  — last message a reply: add a version of it (history excludes it);
                last message the person's: write the reply it is missing.
  continue    — extend the version of the last reply that is on screen.

A version is cut short (``meta.interrupted``) from its first write until its last says it is whole;
one whose model stopped at the connection's max tokens is cut by its ceiling (``meta.ceiling``,
and why in ``meta.cut``), which is no one's doing, and says so until it is continued to its end or rewritten. The person's message is ``unanswered`` (``true``, or how the model failed) until its reply exists
or the person stops the turn.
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
    is_out_of_character,
    speaking_name,
    trim_reply,
)
from ..prompting.payloads import build_impersonate_payload, prompt_tokens
from ..prompting.tokens import estimate_tokens
from ..providers import Answer, ProviderError, complete_answer, get_provider, max_tokens_sent
from ..providers.base import STOPPED_FOR_LENGTH, CallFigures, unwritten
from ..repositories import characters as characters_repo
from ..repositories import conversations as convo_repo
from ..repositories import lore as lore_repo
from ..repositories import memories as memories_repo
from ..repositories import models as models_repo
from ..repositories import personas as personas_repo
from ..repositories import settings as settings_repo
from ..repositories.base import new_id
from . import calls, learning, limits, memory_service
from .ai_call import call_for, for_engine, reply_room
from .llm_json import describe_answer

logger = logging.getLogger(__name__)

# A reply in progress is saved this often: a server going down loses a second of it at most.
_FLUSH_SECONDS = 1.0
# What the context bar above the conversation shows of the last reply's prompt.
# The facts sent go with them, by their ids, for the panel to mark them.
_CONTEXT_SHOWN = ("used_tokens", "budget", "context_size", "messages_included", "messages_total",
                  "lore_matched", "parts", "fact_ids")
_CONTINUE_INSTRUCTION = (
    "[Continue your previous reply exactly where it stopped. Do not repeat anything, "
    "do not start over — just keep going seamlessly.]"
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


def live_joiner(existing: str, first: str) -> str:
    """What goes between a version and the first piece that continues it, as it is shown."""
    return " " if existing[-1:].strip() and first[:1].strip() else ""


def continue_joiner(existing: str, body: str) -> str:
    """What goes between a version and the words that continue it, as it is saved."""
    return "" if not existing or existing[-1].isspace() or body[0].isspace() else " "


def saved_version(target: dict | None, index: int, body: str, existing: str, continue_mode: bool,
                  ending: dict | None, at_ceiling: bool, sent: int | None,
                  cut: dict | None) -> dict:
    """The versions, the one shown and the meta that a save writes of a reply: ``body`` what has
    arrived, trimmed and not empty; ``target`` the reply that gets it, None for a new one; cut
    short unless ``ending`` says how a whole version ended; ``at_ceiling``: it ended at the
    connection's max tokens, ``sent`` the max tokens the request carried, and ``cut`` the way the
    ceiling was asked for (``mode``, ``length``, ``model_id``) and the characters of reasoning
    (``thought``) that came with it."""
    others = set(_cut_short(target)) - {index} if target else set()
    marks = sorted(others if ending is not None else others | {index})
    # What the server counted of a version is that version's. Whether it read it whole names
    # its version: it goes once another is written whole, and holds until then.
    meta = {k: v for k, v in (target["meta"] if target else {}).items()
            if k not in ("interrupted", "ceiling", "cut", "usage")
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
    if not target:
        return {"variants": [body], "active_index": index, "meta": meta}
    variants = list(target["variants"])
    if continue_mode:
        variants[index] = existing + continue_joiner(existing, body) + body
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


def turn_outcome(text: str, thought: int, stop: str | None, error_kind: str | None,
                 stopped: bool, continue_mode: bool) -> dict:
    """How a turn ends once its model is done, from the reply as it is saved (``text``), the
    characters of reasoning, the model's stop and the kind of a failure its server told:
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
    if why := unwritten(Answer(text, thought, stop)):
        failure = {"kind": why.kind, "message": why.message}
        if why.reason:
            failure["reason"] = why.reason
    elif continue_mode:
        return {"saved": None, "unanswered": None,
                "failure": {"kind": "nothing_added", "message": "The model had nothing to add."}}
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


def _auto_title(content: str) -> str:
    """Conversation title from the first user message, RP markup stripped."""
    # Bounded first: these patterns are quadratic on a long run of unclosed brackets.
    content = content[:1000]
    text = re.sub(r"\*[^*]*\*", " ", content)
    text = re.sub(r"\[[^\]]*\]", " ", text)
    text = re.sub(r"\s+", " ", text).strip(" \"'«»*")
    if not text:
        text = re.sub(r"[*\[\]]+", " ", content)
        text = re.sub(r"\s+", " ", text).strip()
    return text[:60]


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
    build the same one ahead of it: the character, the persona, the messages, the facts, the
    lorebook and the settings. No AI: an outlook counts one that has none."""
    character = await _character(db, convo)
    return {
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


def _cut_short(message: dict) -> list[int]:
    """Which versions of a reply were cut short, by their index."""
    return (message.get("meta") or {}).get("interrupted") or []


def _cut_at_ceiling(message: dict) -> dict[str, int | None]:
    """Which versions of a reply the connection's max tokens cut, by their index as a string, each
    with the max tokens it was written under, or None when none was sent and the server's own
    limit applied."""
    return (message.get("meta") or {}).get("ceiling") or {}


# Under this many characters written, a cut reply that thought first was cut by its thinking.
_THOUGHT_TOOK_THE_ROOM = 200


def _cut_why(message: dict) -> dict[str, dict]:
    """Why each version ``meta.ceiling`` marks was cut, by the same index: ``mode``, the AI's
    ceiling then, ``length``, the way's, and ``thought``, whether its thinking took the room."""
    return (message.get("meta") or {}).get("cut") or {}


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

    if answering is not None:
        await say_unanswered(True)
    turn.user_message = answering
    turn.message_id = target["id"] if target else new_id()
    existing = target["variants"][target["active_index"]] if continue_mode else ""
    turn.text = existing
    turn.accepted.set()

    memories, lore_entries = story["memories"], story["lore_entries"]

    # Facts ranked by relevance to what the player said and the reply before it; without
    # semantic memory, by recency.
    query = await retrieval.scene_query(*_scene(messages if continue_mode else history))
    embedding_map = await memories_repo.list_embeddings(db, convo["id"])
    relevance_scores = retrieval.rank(query, embedding_map)

    def _build(passages=None, fold_leading_assistant=False):
        return build_chat_payload(
            character=character, persona=persona, conversation=convo,
            messages=history, connection=for_engine(call),
            global_instructions=settings.get("global_instructions") or "",
            memories=memories, lore_entries=lore_entries,
            reply_length=way["reply_length"],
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
    # What each request to the model served, on its row.
    who = calls.for_conversation("reply" if request.mode == "send" else request.mode, convo,
                                 character, title=titled, message_id=turn.message_id,
                                 variant=index)

    async def read_model(provider) -> None:
        """Touches no database, so that a stop, which cancels it, cannot land in a write."""
        nonlocal usage, first_token_at, stop, thought
        stop, thought = None, 0
        async with aclosing(provider.stream_chat(payload)) as stream:
            async for event in stream:
                if event.type == "done":
                    usage, stop = event.usage, event.stop
                    continue
                if event.type != "delta":
                    thought += event.count  # reasoning is no word of the reply, nor its first
                    continue
                first_token_at = first_token_at or time.monotonic()
                if not chunks and (joiner := live_joiner(existing, event.text)):
                    turn.add(joiner)  # as the version is saved
                chunks.append(event.text)
                turn.add(event.text)

    async def save(ending: dict | None = None, at_ceiling: bool = False) -> None:
        """What has arrived, cut short unless ``ending`` says how a whole version ended;
        ``at_ceiling``: it ended because the connection's max tokens were reached."""
        nonlocal written
        body = trim_reply("".join(chunks), char_name=char_name, user_name=user_name)
        if not body:
            return
        how = None
        if at_ceiling:
            how = {"mode": ai[0].get("reply_cap_mode") or "auto", "length": way["reply_length"],
                   "thought": thought,
                   # The AI that wrote it, which another may have replaced since.
                   "model_id": call["model_id"]}
        saved = saved_version(target, index, body, existing, continue_mode, ending, at_ceiling,
                              max_tokens_sent(call) if at_ceiling else None, how)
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
                await say_unanswered(None)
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
                    if not turn.reading.done():
                        await save()
            except BaseException:
                # A cancel that lands in a save leaves its write open on this connection, and the
                # row's end, on another, would wait for it. What it wrote, the next save writes
                # again whole; the server's stop ends the turn with what was committed.
                await asyncio.shield(db.rollback())
                raise
            error = None if turn.reading.cancelled() else turn.reading.exception()
            # Whether it wrote is the reply's word, as it is saved, not the stream's.
            recording.mark(calls.outcome_of(
                error, getattr(provider, "figures", None) or CallFigures(),
                stopped=turn.reading.cancelled(),
                wrote=bool(trim_reply("".join(chunks), char_name=char_name, user_name=user_name))),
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

    text = trim_reply("".join(chunks), char_name=char_name, user_name=user_name)
    if error is not None and not isinstance(error, ProviderError):
        await save()  # what arrived is kept before whatever broke is told
        raise error
    end = turn_outcome(text, thought, stop, error.kind if error else None, turn.stopped,
                       continue_mode)
    failure = end["failure"]
    if failure is not None and error is not None:
        failure = {"kind": error.kind, "message": error.message}  # its server's own words
    if end["saved"] == "cut":
        await save()
    if end["unanswered"] is not None and answering is not None:
        await say_unanswered(None if end["unanswered"] == "cleared" else failure)
    if end["saved"] != "whole":
        return failure

    perf = turn_perf(started_at, first_token_at, time.monotonic(), usage, "".join(chunks))
    context = turn_context(payload.stats, call["reserve"], way["history_limit"])
    ending = {"perf": perf, "context": context}
    at_ceiling = stop == STOPPED_FOR_LENGTH
    # Only a whole reply teaches: what its server counted, against what the engine estimated.
    figures = getattr(provider, "figures", None) or CallFigures()
    estimate = payload.stats["used_tokens"]
    cut = await learning.after_whole_reply(
        db, call, ai[0], figures=figures, estimate=estimate,
        # One cut at its ceiling, or a continuation, has no length of its own.
        length=None if at_ceiling or continue_mode else way["reply_length"],
        visible="".join(chunks),
        earlier=_counted_before(messages, call, target))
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


async def impersonate(db: aiosqlite.Connection, convo_id: str) -> dict:
    """Ghost-write the player's next message. Returns {"text": ...}."""
    convo, character, persona, call, settings, ai = await _resolve(db, convo_id)
    char_name = speaking_name(character)
    user_name = (persona or {}).get("name") or "User"
    messages = await convo_repo.list_messages(db, convo_id)
    if not messages:
        raise AppError("Nothing to write: the conversation is empty.", kind="conversation_empty")

    payload = build_impersonate_payload(
        character, persona, convo, messages, for_engine(call),
        history_limit=ways.way_for(convo, settings)["history_limit"])
    provider = get_provider(call)
    async with calls.recording(provider, ai, calls.for_conversation("pen", convo, character),
                               prompt_estimate=prompt_tokens(payload)) as recording:
        answer = await complete_answer(provider, payload)
        text = trim_reply(answer.text, char_name=user_name, user_name=char_name)
        recording.mark("whole" if text else "empty")
    if answer.thought > 0:
        await learned_it_reasons(db, call)
    if not text:
        logger.warning("impersonation: empty answer, %s, %d characters of reasoning, stopped with %r",
                       describe_answer(answer.text), answer.thought, answer.stop)
        raise unwritten(Answer(text, answer.thought, answer.stop)) or AppError(
            "The model did not suggest anything. Try again.", 502, kind=MODEL_EMPTY)
    return {"text": text}
