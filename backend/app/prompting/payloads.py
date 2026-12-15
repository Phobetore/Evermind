"""The prompts that are not a chat turn's: ghost-writing the player's next message,
extracting and consolidating the memory, and drafting a card. Pure: no database, no model.
"""

import json
from bisect import bisect_left
from collections.abc import Iterable

from .defaults import (
    CARD_ASSISTANT_PROMPT,
    IMPERSONATE_PROMPT,
    MEMORY_CONSOLIDATION_PROMPT,
    MEMORY_EXTRACTION_PROMPT,
)
from .engine import (
    PromptPayload,
    active_content,
    build_chat_payload,
    is_out_of_character,
    speaking_name,
)
from .macros import substitute
from .memory_changes import (
    EARLIER_WORDS,
    MAX_TURNS_PER_RUN,
    fact_labels,
    is_movable,
    summary_blocks,
)
from .text import is_writable, text_of
from .tokens import estimate_tokens

# What the estimate of a prompt may miss: a ceiling past the context is refused by most servers.
CONTEXT_MARGIN = 128

MIN_FACTS_TO_CONSOLIDATE = 8  # fewer than this and merging them is not worth a call
NEWEST_GROUPS_KEPT = 2  # the facts of the newest passes still tell of what is close at hand
MIN_GROUP_FACTS = 3  # a pass's facts are worth merging among themselves from three on

MAX_FORGOTTEN_SHOWN = 12  # what the person took out that a pass is told not to write again
FORGOTTEN_WORDS = 25  # of each, enough to know it by
DRAFT_TOLD = 300  # characters of an entry being written with no keyword: enough to know its subject


def prompt_tokens(payload: PromptPayload) -> int:
    """About how many tokens the prompt takes of a model's context."""
    return estimate_tokens(payload.system) + sum(
        estimate_tokens(m.get("content") or "") for m in payload.messages)


TEXT_FIELDS = ("name", "tagline", "description", "personality", "scenario",
               "greeting", "example_dialogues")
LIST_FIELDS = ("alternate_greetings", "tags")


# What the player has typed in the box is the start of the message, kept as it is: the pen
# writes what comes after it.
PEN_BEGUN = ("{{user}} has already begun this message, and their words stay as they are: «{draft}». "
             "Write only what comes after them, continuing their sentence if it is unfinished.")


def build_impersonate_payload(character: dict, persona: dict | None, conversation: dict,
                              messages: list[dict], connection: dict,
                              history_limit: int = 0, draft: str = "") -> PromptPayload:
    """The prompt that ghost-writes the player's next message, from the same recent messages a
    reply reads: the older ones are the story's summary's to tell, as they are for a reply.
    ``draft``, what the player has typed of it; blank, the prompt is the one it always was."""
    char_name = speaking_name(character)
    user_name = (persona or {}).get("name") or "User"
    # Without what the card says to the character among the turns: the player's pen reads no
    # reminder meant for the character.
    base = build_chat_payload(character=character, persona=persona, conversation=conversation,
                              messages=messages, connection=connection, insertions=False,
                              history_limit=history_limit)

    context_bits = []
    if (persona or {}).get("description"):
        context_bits.append(f"ABOUT {user_name}: {persona['description']}")
    if (conversation or {}).get("summary"):
        context_bits.append(f"STORY SO FAR: {conversation['summary']}")
    system = substitute(IMPERSONATE_PROMPT, char_name=char_name, user_name=user_name)
    if context_bits:
        system += "\n\n" + "\n\n".join(context_bits)
    if draft and draft.strip():
        # The names put in the sentence, never in the words typed, which go as they are.
        before, after = (substitute(part, char_name=char_name, user_name=user_name)
                         for part in PEN_BEGUN.split("{draft}"))
        system += "\n\n" + before + draft.strip() + after

    # Flip roles: the character's turns become "user", the player's become
    # "assistant", so the model naturally continues as the player.
    flipped = [{"role": "user" if m["role"] == "assistant" else "assistant",
                "content": m["content"]} for m in base.messages]

    return PromptPayload(system=system, messages=flipped, stop=[f"\n{char_name}:"])


def _recorded_line(label: str, memory: dict) -> str:
    """A fact as a pass reads it, ``F12 t24: ...``: its label, the turn it tells of, and whether
    it is the person's, which the pass may not touch. Short, as it is paid for on every fact."""
    marks = [label]
    position = memory.get("source_position")
    written = (memory.get("source") or "auto") != "auto"
    # A whole number, 7.0 included, which a browser cannot tell from 7. A fact added by hand is
    # at 0, which is no turn it tells of.
    if (isinstance(position, int | float) and not isinstance(position, bool)
            and float(position).is_integer() and not (written and position == 0)):
        marks.append(f"t{int(position)}")
    if memory.get("is_pinned") or written:
        marks.append("(player)")
    return f"{' '.join(marks)}: {memory.get('content')}"


def _first_words(text: str) -> str:
    """The start of a text, enough to know it by: a long one would cost its whole length."""
    words = str(text).split()
    return " ".join(words[:FORGOTTEN_WORDS]) + (" …" if len(words) > FORGOTTEN_WORDS else "")


def _story_so_far(conversation: dict) -> tuple[str, str]:
    """The summary as a pass reads it, and the line that asks for the answer. A pass only adds to
    it; a long one comes in three parts, and the pass is asked to shorten the middle one."""
    blocks = summary_blocks(conversation.get("summary"), conversation.get("summary_own"))
    if not blocks["earlier"]:
        return (f"STORY SO FAR:\n{conversation.get('summary') or '(empty)'}",
                "Reply with the JSON now.")
    parts = [f"STORY SO FAR, written by the player, keep as is:\n{blocks['own']}"] if blocks["own"] else []
    parts.append("STORY SO FAR, earlier, shorten this:\n" + "\n\n".join(blocks["earlier"]))
    parts.append("STORY SO FAR, latest:\n" + "\n\n".join(blocks["latest"]))
    # Named, with its size and the size wanted: the JSON the prompt shows has no "earlier", and a
    # model that copies its shape leaves the start as long as it was.
    return "\n\n".join(parts), (
        'Reply with the JSON now, with one more key, "earlier": the part marked "earlier, shorten '
        f'this" ({sum(len(p.split()) for p in blocks["earlier"])} words), rewritten in at most '
        f'{EARLIER_WORDS} words.')


def build_extraction_payload(character: dict, persona: dict | None, conversation: dict,
                             messages: list[dict], memories: list[dict],
                             forgotten: list[dict] | None = None
                             ) -> tuple[PromptPayload, list[dict]] | None:
    """The prompt that reads the turns since the last pass for new facts and the summary's next
    paragraph, and those turns, the newest last. None when there is no turn since.

    Each fact is given with the label of ``fact_labels``, by which the answer names it. What the
    person forgot (``forgotten``, the newest first) is listed for the pass not to write again.

    A memory position of 0 means nothing was read, so the first turn is one to read, unless
    it is the greeting, which is the card's and not the story's."""
    char_name = speaking_name(character)
    user_name = (persona or {}).get("name") or "User"
    memory_position = conversation.get("memory_position") or 0

    def unread(message: dict) -> bool:
        if message["position"] > memory_position:
            return True
        return (memory_position == 0 and message["position"] == 0
                and not (message.get("meta") or {}).get("greeting"))

    turns = [m for m in messages if unread(m)][-MAX_TURNS_PER_RUN:]
    # What the player said out of character is for the next reply, not a line of the story.
    new_turns = [m for m in turns if not is_out_of_character(m)]
    if not new_turns:
        return None

    facts_block = "\n".join(_recorded_line(label, m) for label, m
                            in zip(fact_labels(memories), memories, strict=True)) or "(none yet)"
    removed = [_first_words(m.get("content")) for m in (forgotten or [])[:MAX_FORGOTTEN_SHOWN]]
    removed_block = ("REMOVED BY THE PLAYER:\n" + "\n".join(f"- {text}" for text in removed)
                     + "\n\n") if removed else ""
    turns_block = "\n\n".join(
        f"{user_name if m['role'] == 'user' else char_name} (turn {m['position']}): "
        + substitute(active_content(m), char_name=char_name, user_name=user_name)
        for m in new_turns
    )

    story, ask = _story_so_far(conversation)
    payload = PromptPayload(
        system=substitute(MEMORY_EXTRACTION_PROMPT, char_name=char_name, user_name=user_name),
        messages=[{
            "role": "user",
            "content": (
                f"{story}\n\n"
                f"FACTS ALREADY RECORDED:\n{facts_block}\n\n"
                f"{removed_block}"
                f"NEWEST TURNS:\n{turns_block}\n\n"
                f"{ask}"
            ),
        }],
        stop=[],
    )
    return payload, turns


def movable_facts(memories: list[dict]) -> list[dict]:
    """The facts that consolidation may merge: neither pinned nor written by hand."""
    return [m for m in memories if is_movable(m)]


def consolidation_groups(memories: list[dict], passes: Iterable[int]) -> list[dict]:
    """The facts Condense is given, by the pass that wrote them, oldest first: those of
    ``memories`` that the model may merge, whose turn is after one pass's position (``passes``, as
    the summary rows hold them) and up to the next one's. A fact a pass corrected is left as it
    is, for a cut to undo the correction. The groups of the ``NEWEST_GROUPS_KEPT`` newest passes,
    and those of fewer than ``MIN_GROUP_FACTS`` facts, are not given. Each is
    ``{"group": n, "first": turn, "last": turn, "facts": [...]}``, numbered from 1."""
    bounds = sorted(set(passes))
    by_pass: dict[int, list[dict]] = {}
    for memory in memories:
        if is_movable(memory) and memory.get("corrected_at") is None:
            by_pass.setdefault(bisect_left(bounds, memory["source_position"]), []).append(memory)
    groups = []
    for index in range(len(bounds) - NEWEST_GROUPS_KEPT):
        facts = by_pass.get(index, [])
        if len(facts) >= MIN_GROUP_FACTS:
            groups.append({"group": len(groups) + 1,
                           "first": bounds[index - 1] + 1 if index else 0,
                           "last": bounds[index], "facts": facts})
    return groups


def build_consolidation_payload(character: dict, persona: dict | None,
                                groups: list[dict]) -> PromptPayload:
    """The prompt that merges the facts of each group among themselves. Each fact is given as a
    pass reads it, with the label of ``fact_labels`` over the facts of all the groups, by which the
    answer names a fact that a newer one makes false."""
    char_name = speaking_name(character)
    user_name = (persona or {}).get("name") or "User"
    facts = [m for group in groups for m in group["facts"]]
    lines = iter(_recorded_line(label, m) for label, m in zip(fact_labels(facts), facts, strict=True))
    blocks = [f"GROUP {group['group']} (turns {group['first']}\u2013{group['last']}):\n"
              + "\n".join(next(lines) for _ in group["facts"]) for group in groups]
    return PromptPayload(
        system=substitute(MEMORY_CONSOLIDATION_PROMPT, char_name=char_name, user_name=user_name),
        messages=[{"role": "user", "content": "FACTS TO CONSOLIDATE:\n\n" + "\n\n".join(blocks)
                   + "\n\nReply with the JSON now."}],
        stop=[],
    )


def existing_fields(existing: dict | None) -> dict:
    """What the creator has already written, among the fields a card draft fills."""
    return {k: v for k, v in (existing or {}).items()
            if isinstance(v, (str, list)) and v and k in TEXT_FIELDS + LIST_FIELDS}


def words(value: object) -> list[str]:
    """The words of what stands for a list: each element that is text or a whole number,
    stripped, a bare string being a list of one. A lone surrogate cannot be written back: no word."""
    items = value if isinstance(value, list) else [value] if isinstance(value, str) else []
    return [w for x in items if type(x) in (str, int) and (w := str(x).strip()) and is_writable(w)]


def drafted_entry(existing: dict | None) -> tuple[list[str], str]:
    """The lorebook entry the creator is writing and has not added: its keywords and its content,
    either of which may not be there yet."""
    draft = (existing or {}).get("lore_draft")
    if not isinstance(draft, dict):
        return [], ""
    return words(draft.get("keys")), text_of(draft.get("content"))


def draft_told(content: str) -> str:
    """What the card prompt says of an entry being written with no keyword: its first characters,
    enough to know its subject, and a mark where they are cut. A long draft sent whole would weigh
    on every call of the assistant."""
    if len(content) <= DRAFT_TOLD:
        return content
    return content[:DRAFT_TOLD].rstrip() + "\u2026"


def build_card_payload(prompt: str, kind: str, existing: dict | None) -> PromptPayload:
    """The prompt that turns a creator's brief into a card draft. An entry of the lorebook is told
    by its keywords, and so is the one being written; while that one has none, by the start of its
    content."""
    kind_line = (
        "The card is a SCENARIO (the AI narrates the world and plays every character except the player)."
        if kind == "scenario"
        else "The card is a CHARACTER (the AI embodies one person the player talks to)."
    )
    existing_filled = existing_fields(existing)
    parts = [f"{kind_line}\n\nCREATOR'S BRIEF:\n{prompt.strip()}"]
    if existing_filled:
        parts.append("EXISTING FIELDS (keep their content, fill the rest):\n"
                     + json.dumps(existing_filled, ensure_ascii=False, indent=2))

    entries = (existing or {}).get("lore_entries")
    known_keys = [key for raw in (entries if isinstance(entries, list) else [])
                  if isinstance(raw, dict) for key in words(raw.get("keys"))]
    drafted_keys, drafted_content = drafted_entry(existing)
    known_keys += drafted_keys
    if known_keys:
        parts.append("EXISTING LOREBOOK KEYWORDS (cover other subjects):\n"
                     + ", ".join(dict.fromkeys(known_keys)))
    if drafted_content and not drafted_keys:
        parts.append("LOREBOOK ENTRY BEING WRITTEN, WITH NO KEYWORD YET (cover other subjects):\n"
                     + draft_told(drafted_content))

    parts.append("Reply with the JSON now.")

    return PromptPayload(
        system=CARD_ASSISTANT_PROMPT,
        messages=[{"role": "user", "content": "\n\n".join(parts)}],
        stop=[],
    )
