"""Builds the provider-agnostic chat payload for one turn, and trims the reply that comes back.

The history is trimmed oldest first, and its latest message always stays. The system prompt is
not trimmed: it drops its example dialogue when it takes too much of the budget, whole on
Evermind's own rules and a block at a time on those of community cards. ``post_history`` is the
closing block each provider places after the history.
"""

import re
import unicodedata
from collections.abc import Callable
from dataclasses import dataclass, field
from functools import lru_cache

from . import ways
from .defaults import DEFAULT_RP_RULES, SCENARIO_RP_RULES
from .lorebook import (
    activated,
    at_a_depth,
    before_the_card,
    depth_of,
    strip_decorators,
    within_budget,
)
from .macros import expand_macros, has_original_macro, substitute, substitute_original
from .repeats import cut_before_repeat, cut_repeat
from .tokens import estimate_tokens

# Enough for what someone marked, without another wall of text.
_MAX_PINNED_RESTATED = 8

# The closing reminder in its two parts: who to play, which a card's own instructions after the
# story replace, and the guardrails, which stay whatever the card says.
_ROLE_REMINDER = "Stay in character as {{char}}. Write only {{char}}'s next turn."
_GUARDRAILS = (
    "Every line of dialogue and every action must be a COMPLETE sentence — never leave "
    "{{char}} trailing off mid-thought as a tic, and never END your reply on an "
    "unfinished line or a lone word followed by '...'. Do NOT reuse phrasings, "
    "images or sentence structures from your recent replies — especially not "
    "how they ended; vary them. Move the scene forward with something new. "
    "Never write or decide {{user}}'s actions."
)
_POST_HISTORY_REMINDER = f"[{_ROLE_REMINDER} {_GUARDRAILS}]"

# SillyTavern's separator of example dialogues, whatever its case. Python's IGNORECASE also
# takes U+017F (long s) for an "s": the TypeScript engine spells that out.
_EXAMPLE_START = re.compile(r"<start>", re.IGNORECASE)
_EXAMPLE_SEPARATOR = "\n\n***\n\n"
_EXAMPLES_HEADER = "### EXAMPLE OF HOW YOU WRITE\n(style reference only — never quote or reuse verbatim)\n"

_BUDGET_MARGIN = 200
_SYSTEM_SHARE_BEFORE_DROPPING_EXAMPLES = 0.6
_MAX_FACTS = 60  # so that a long story cannot crowd out the card
_FACTS_TOKEN_BUDGET = 700       # floor, used on tiny contexts
_LORE_SCAN_MESSAGES = 6
_LORE_TOKEN_BUDGET = 800
_NOTE_DEPTH = 4  # CharacterIn's default, for a character that says nothing of it


@dataclass
class PromptPayload:
    system: str
    messages: list[dict] = field(default_factory=list)
    stop: list[str] = field(default_factory=list)
    post_history: str = ""
    stats: dict = field(default_factory=dict)


def _active_index(message: dict) -> int:
    variants = message.get("variants") or [""]
    index = message.get("active_index") or 0
    if not 0 <= index < len(variants):
        index = len(variants) - 1
    return index


def active_content(message: dict) -> str:
    return (message.get("variants") or [""])[_active_index(message)]


@lru_cache(maxsize=1024)
def _cut_to_send(text: str) -> str:
    """A character's text as a model is sent it: without its repeat, back to the sentence before
    it, or its first time once when it repeats from its first word, never empty. Read once for
    each text, since every turn of the window is read at each build, and a turn builds several
    times; a text that does not loop is read once in all."""
    cut = cut_before_repeat(text)
    if cut is None:
        return text
    return cut or cut_repeat(text) or text


def sent_text(message: dict, text: str,
              card_text: Callable[[str], str] = lambda text: text) -> str:
    """What a model is sent of a character's turn (or of a passage of one recalled) whose stored
    text is ``text``, in the card's voice (``card_text``): a reply that loops makes every reply
    after it loop, so a loop is never sent back. A version stopped for repeating itself sends what
    its stop left to send (``meta.repeated``), for as long as its text opens with it: its stored
    text keeps the first time of the repeat, which no longer tells a loop. That is read on the
    stored text, which it was cut from, before a marker is resolved or a name put in; any other
    text is cut once they are, as the model reads it. The stored text itself never changes."""
    repeated = (message.get("meta") or {}).get("repeated")
    mark = repeated.get(str(_active_index(message))) if isinstance(repeated, dict) else None
    sent = mark.get("sent") if isinstance(mark, dict) else None
    if isinstance(sent, str) and sent and text.startswith(sent):
        return card_text(sent)
    return _cut_to_send(card_text(text))


def is_out_of_character(message: dict) -> bool:
    return (message.get("meta") or {}).get("mode") == "ooc"


def on_card_rules(character: dict) -> bool:
    """Whether the card follows the rules of community cards (2) rather than Evermind's own."""
    return (character.get("card_rules") or 1) == 2


def speaking_name(character: dict) -> str:
    """The name the model is told: the nickname on the card rules, when there is one."""
    if on_card_rules(character):
        nickname = (character.get("nickname") or "").strip()
        if nickname:
            return nickname
    return character.get("name") or "Character"


def _ranked_openings(character: dict, persona_name: str | None,
                     convo_id: str) -> list[tuple[int, str]]:
    """The variants of a new conversation's first message, each with its rank on the card."""
    greetings = [(rank, g) for rank, g in
                 enumerate([character.get("greeting"), *character.get("alternate_greetings", [])])
                 if g and g.strip()]
    if not greetings:
        return []
    user_name = persona_name or "User"
    char_name = speaking_name(character)
    # On the rules of community cards a greeting's markers are resolved once, here, with the
    # conversation's id as the engine draws them: the story then shows what the model reads.
    # A greeting its markers leave blank, one that is only a comment, is dropped as an empty
    # one is: the story would otherwise open on a turn that says nothing.
    if on_card_rules(character):
        expanded = ((rank, expand_macros(g, char_name, user_name, convo_id)) for rank, g in greetings)
        return [(rank, v) for rank, v in expanded if v.strip()]
    return [(rank, substitute(g, char_name=char_name, user_name=user_name)) for rank, g in greetings]


def opening_greetings(character: dict, persona_name: str | None, convo_id: str) -> list[str]:
    """The variants of a new conversation's first message, from the card's greeting and its
    alternates, the blank ones left out; none when nothing is left. Pure, so that the browser
    edition opens a story as the server does (the recorded cases hold the two)."""
    return [text for _, text in _ranked_openings(character, persona_name, convo_id)]


def opening_variant(character: dict, persona_name: str | None, convo_id: str,
                    opening: int) -> int:
    """Which of ``opening_greetings`` a new conversation starts on: the one from the card's
    opening ``opening`` (0 its greeting, n its n-th alternate), the one shown when it was
    started. One the blank ones left out, or one the card does not have: the first."""
    ranks = [rank for rank, _ in _ranked_openings(character, persona_name, convo_id)]
    return ranks.index(opening) if opening in ranks else 0


def split_examples(text: str) -> list[str]:
    """The example dialogues as blocks, as SillyTavern reads them: split on <START> whatever
    its case, the text before the first one a block too, each stripped, the empty ones left out."""
    return [block for part in _EXAMPLE_START.split(text) if (block := part.strip())]


def select_facts(memories: list[dict], token_budget: int = _FACTS_TOKEN_BUDGET,
                 relevance_scores: dict[str, float] | None = None,
                 max_facts: int | None = _MAX_FACTS) -> list[dict]:
    """Which facts get injected: pinned always survive, the rest fill the
    budget by relevance when scores are given, a fact with no vector yet first,
    else newest-first (recency). Returned oldest-first for chronological reading.
    ``max_facts`` None: as many as the budget holds."""
    pinned = [m for m in memories if m.get("is_pinned")]
    others = [m for m in memories if not m.get("is_pinned")]
    if relevance_scores is not None:
        others.sort(key=lambda m: relevance_scores.get(m.get("id"), float("inf")),
                    reverse=True)
    else:
        others.sort(key=lambda m: m.get("source_position", 0), reverse=True)

    kept: list[dict] = []
    budget = token_budget
    for memory in pinned + others:
        if max_facts is not None and len(kept) >= max_facts:
            break
        cost = estimate_tokens(memory.get("content") or "")
        if not memory.get("is_pinned") and cost > budget:
            continue
        budget -= cost
        kept.append(memory)

    kept.sort(key=lambda m: m.get("source_position", 0))
    return kept


def _format_facts(memories: list[dict], token_budget: int,
                  relevance_scores: dict[str, float] | None, max_facts: int | None) -> str:
    lines = []
    for memory in select_facts(memories, token_budget, relevance_scores, max_facts):
        position = memory.get("source_position") or 0
        prefix = f"(turn {position}) " if position else ""
        lines.append(f"- {prefix}{(memory.get('content') or '').strip()}")
    return "\n".join(lines)


def _match_lore_before_cards(entries: list[dict], messages: list[dict],
                             budget: int = _LORE_TOKEN_BUDGET) -> list[dict]:
    """Entries whose keywords appear in the recent turns, whatever the case, in the
    lorebook's order, within the lore token budget."""
    if not entries:
        return []
    recent = sorted(messages, key=lambda m: m.get("position", 0))[-_LORE_SCAN_MESSAGES:]
    text = "\n".join(active_content(m) for m in recent).lower()

    matched = [entry for entry in entries if entry.get("enabled", True)
               and any(key and key.lower() in text for key in entry.get("keys") or [])]
    kept = []
    for entry in matched:
        cost = estimate_tokens(entry.get("content") or "")
        if cost > budget:
            continue
        budget -= cost
        kept.append(entry)
    return kept


def match_lore(entries: list[dict], messages: list[dict], rules: int = 1,
               budget: int = _LORE_TOKEN_BUDGET, char_name: str = "Character",
               user_name: str = "User") -> list[dict]:
    """The lorebook entries that reach the prompt. Rules 1, Evermind's from before community
    cards were read whole, are kept as they were, so that an older card gives the prompt it
    gave; rules 2 are those the cards are written for (lorebook.py)."""
    if rules != 2:
        return _match_lore_before_cards(entries, messages, budget)
    if not entries:
        return []
    recent = sorted(messages, key=lambda m: m.get("position", 0))[-_LORE_SCAN_MESSAGES:]
    # Each turn under the name of who speaks, as SillyTavern reads them: a key {{char}} then
    # fires on any of the character's turns, as the cards expect.
    scan = "\n".join(f"{char_name if m.get('role') == 'assistant' else user_name}: {active_content(m)}"
                     for m in recent)

    fired = [{**entry, "content": strip_decorators(entry.get("content") or "")}
             for entry in activated(entries, scan, char_name, user_name)]
    # An entry that is only decorators, or blank, has nothing for the model: kept, it would
    # leave a heading with nothing under it, or an empty gap between two entries.
    return within_budget([entry for entry in fired if entry["content"].strip()], budget)


def _build_system(character: dict, persona: dict | None, summary: str,
                  global_instructions: str, examples: str,
                  char_name: str, user_name: str,
                  memories: list[dict] | None = None,
                  lore: list[dict] | None = None,
                  lore_before: list[dict] | None = None,
                  facts_budget: int = _FACTS_TOKEN_BUDGET,
                  relevance_scores: dict[str, float] | None = None,
                  passages: list[dict] | None = None,
                  card_text: Callable[[str], str] = lambda text: text,
                  max_facts: int | None = _MAX_FACTS) -> tuple[str, int]:
    """The system prompt, and what its reminders cost (the lorebook, the facts, the past
    passages), each as it is written there. ``card_text`` is what the card's own fields go
    through first: their markers resolved on the rules of community cards, left as they are on
    Evermind's own."""
    is_scenario = character.get("kind") == "scenario"
    sections: list[str] = []
    reminders: list[str] = []

    if is_scenario:
        sections.append(
            f'You are running "{char_name}", an immersive roleplay scenario, for {user_name}.'
        )
    else:
        sections.append(
            f"You are {char_name} in an endless immersive roleplay with {user_name}."
        )

    if lore_before:
        block = "\n\n".join((entry.get("content") or "").strip() for entry in lore_before)
        reminders.append(f"### WORLD KNOWLEDGE (background)\n{block}")
        sections.append(reminders[-1])

    identity: list[str] = []
    description = card_text(character.get("description") or "")
    personality = card_text(character.get("personality") or "")
    scenario = card_text(character.get("scenario") or "")
    if description:
        identity.append(description)
    if personality:
        label = "Tone and themes" if is_scenario else f"{char_name}'s personality"
        identity.append(f"{label}: {personality}")
    if scenario:
        identity.append(f"Current scenario: {scenario}")
    if identity:
        header = "SCENARIO" if is_scenario else f"ABOUT {char_name.upper()}"
        sections.append(f"### {header}\n" + "\n\n".join(identity))

    if persona and (persona.get("name") or persona.get("description")):
        body = persona.get("description") or ""
        sections.append(
            f"### ABOUT {user_name.upper()} (the player's character)\n{body}".rstrip()
        )

    if summary:
        sections.append(f"### STORY SO FAR\n{summary}")

    if lore:
        lore_block = "\n\n".join((entry.get("content") or "").strip() for entry in lore)
        reminders.append(f"### WORLD KNOWLEDGE (relevant to the current scene)\n{lore_block}")
        sections.append(reminders[-1])

    if memories:
        facts = _format_facts(memories, facts_budget, relevance_scores, max_facts)
        if facts:
            reminders.append(
                "### ESTABLISHED FACTS (hard canon — never contradict these, "
                f"{char_name} never forgets them)\n{facts}"
            )
            sections.append(reminders[-1])

    if passages:
        lines = []
        for p in sorted(passages, key=lambda p: p.get("position") or 0):
            said = p.get("content") or ""
            if p.get("role") == "assistant":
                speaker, said = char_name, sent_text(p, said)
            else:
                speaker = user_name
            pos = p.get("position") or 0
            lines.append(f"(turn {pos}) {speaker}: {said.strip()}")
        reminders.append(
            "### RELEVANT PAST (verbatim excerpts retrieved from earlier in this "
            f"story — may repeat; {char_name} recalls these)\n" + "\n".join(lines)
        )
        sections.append(reminders[-1])

    if examples:
        sections.append(_EXAMPLES_HEADER + examples)

    default_rules = SCENARIO_RP_RULES if is_scenario else DEFAULT_RP_RULES
    card_prompt = (character.get("system_prompt") or "").strip()
    if card_prompt:
        card_prompt = card_text(
            substitute_original(card_prompt, default_rules)
            if has_original_macro(card_prompt)
            else card_prompt
        ).strip()
    # A prompt its markers leave blank, a comment alone, is no prompt: without the default
    # rules the model would get no rules at all.
    sections.append(card_prompt or default_rules)

    if global_instructions.strip():
        sections.append(f"### PLAYER'S STANDING INSTRUCTIONS\n{global_instructions.strip()}")

    system = "\n\n".join(sections)
    cost = sum(estimate_tokens(substitute(text, char_name=char_name, user_name=user_name))
               for text in reminders)
    return substitute(system, char_name=char_name, user_name=user_name), cost


def _texts_at_depths(note: str, note_depth: int, entries: list[dict],
                     char_name: str, user_name: str) -> dict[int, str]:
    """What is said among the turns, by depth: the character's note, then the entries at that
    depth in the order they are placed, as one text. It is marked as not the player's, since
    it goes in one of the player's turns: unmarked, a card could speak in the player's voice,
    and a reminder written as an order would read as something the player said."""
    parts: dict[int, list[str]] = {}
    if note:
        parts[note_depth] = [note]
    for entry in entries:
        parts.setdefault(depth_of(entry), []).append((entry.get("content") or "").strip())
    return {depth: f"[Note for the story, not written by {user_name}: "
                   + substitute("\n".join(texts), char_name=char_name, user_name=user_name) + "]"
            for depth, texts in parts.items()}


def _place_at_depths(turns: list[dict], texts: dict[int, str]) -> list[str]:
    """Puts each text in a turn of the player's, as near its depth as one is, and returns
    those that open the closing block instead, the deepest first. No message is ever added:
    local models drop or move a system message in the middle of the story and want the turns
    to alternate, and Anthropic's API takes none there.

    Depth d is the point before the last d turns sent. The text opens the turn just after
    the point when that is the player's, else ends the one just before it; between two of
    the character's turns, it opens the player's next turn, else ends the player's last
    one. Depth 0, or a story with no turn of the player's, opens the closing block, which
    keeps the guardrails after it. The instruction to continue a reply is a turn sent like
    any other, so while a reply is continued every depth sits one turn nearer the end."""
    count = len(turns)
    # The player's first turn at or after each index, and last turn before it: one pass
    # each, however many depths there are.
    next_player: list[int | None] = [None] * (count + 1)
    for i in range(count - 1, -1, -1):
        next_player[i] = i if turns[i]["role"] == "user" else next_player[i + 1]
    last_player: list[int | None] = [None] * (count + 1)
    for i in range(count):
        last_player[i + 1] = i if turns[i]["role"] == "user" else last_player[i]

    heads: list[list[str]] = [[] for _ in turns]
    tails: list[list[str]] = [[] for _ in turns]
    closing: list[str] = []
    # Deepest first, so that two texts in one turn keep their order in the story.
    for depth in sorted(texts, reverse=True):
        text = texts[depth]
        point = count - min(depth, count)
        if depth == 0:
            closing.append(text)
        elif point < count and turns[point]["role"] == "user":
            heads[point].append(text)
        elif point > 0 and turns[point - 1]["role"] == "user":
            tails[point - 1].append(text)
        elif next_player[point] is not None:
            heads[next_player[point]].append(text)
        elif last_player[point] is not None:
            tails[last_player[point]].append(text)
        else:
            closing.append(text)
    for turn, head, tail in zip(turns, heads, tails, strict=True):
        if head or tail:
            turn["content"] = "\n\n".join([*head, turn["content"], *tail])
    return closing


# The length a way asks for, in words: read last, a count of words is kept better than a
# description at the head of the prompt, and the same whatever the length of the story. A bound,
# not a range: a model keeps to "at most" and runs past the top of "about".
_LENGTH_LINES = {
    "short": "[Length: one tight paragraph, at most 100 words.]",
    "medium": "[Length: 1 to 3 paragraphs, at most 250 words.]",
    "long": ("[Length: 3 to 5 rich paragraphs, at most 500 words, still ending on something "
             "{{user}} can react to.]"),
}
# What a continuation may add, by the same length: told nothing, or a whole reply's count, it
# writes a second reply's worth after the first.
_CONTINUE_LENGTH_LINES = {
    "short": "[Length: at most 60 more words.]",
    "medium": "[Length: at most 150 more words.]",
    "long": "[Length: at most 300 more words.]",
}


def build_chat_payload(character: dict, persona: dict | None, conversation: dict,
                       messages: list[dict], connection: dict,
                       global_instructions: str = "",
                       memories: list[dict] | None = None,
                       lore_entries: list[dict] | None = None,
                       reply_length: str | None = "medium",
                       history_limit: int = 0,
                       relevance_scores: dict[str, float] | None = None,
                       retrieved_passages: list[dict] | None = None,
                       fold_leading_assistant: bool = False,
                       insertions: bool = True,
                       reminders: dict | None = None,
                       fact_ids: bool = False,
                       continuing: bool = False) -> PromptPayload:
    """``reply_length`` None asks for no length. ``continuing`` True: the turns end on the
    instruction that continues a reply, which is told the most it may add rather than the
    length of a reply.

    ``insertions`` False leaves out what the card says to the character among the turns
    (its note, its entries at a depth): the ghostwriter, who writes as the player, has no use
    for them. ``reminders`` is a way of playing's six reminder fields (ways.py); None gives the
    figures from before ways existed. Given, the stats also say what the card, the reminders
    and the story each take of what is used ("parts"). ``fact_ids`` True: they also name the facts
    shown, by their ids ("fact_ids"), for a reply to keep what was sent with it.

    ``connection`` may also carry the margin kept under the window (200 when absent) and the
    ratio of the server's count to the engine's estimate (1.0 when absent): dividing the budget
    by it counts every estimate in the server's tokens, without touching anything else."""
    char_name = speaking_name(character)
    user_name = (persona or {}).get("name") or "User"
    summary = (conversation or {}).get("summary") or ""
    card_rules = on_card_rules(character)
    # The conversation draws the card's random choices: the same text gives the same choice in
    # every turn of one story, and may give another in the next story.
    seed = (conversation or {}).get("id") or ""
    # The system prompt is built several times while the examples are fitted, and the turns
    # twice: each text of the card is resolved once, since resolving reads the whole text and
    # a card's description can run to megabytes.
    resolved_texts: dict[str, str] = {}

    def card_text(text: str) -> str:
        """What the card says, its markers resolved on the rules of community cards. The
        player's own texts never go through this: they keep only the names put in."""
        if not card_rules:
            return text
        if text not in resolved_texts:
            resolved_texts[text] = expand_macros(text, char_name, user_name, seed)
        return resolved_texts[text]

    context_size = int(connection.get("context_size") or 8192)
    max_tokens = int(connection.get("max_tokens") or 1024)
    margin = connection.get("margin")
    if margin is None:
        margin = _BUDGET_MARGIN
    ratio = connection.get("token_ratio") or 1.0
    budget = max(512, int((context_size - max_tokens - margin) / ratio))

    # A card keeps the rules it was made with until its owner agrees to have it read again.
    # On those of community cards the lorebook has a share of the prompt, not a fixed amount,
    # and an entry can go before the character's definition or among the turns, as the note
    # to the character does.
    lore_before: list[dict] = []
    at_depth: list[dict] = []
    depth_texts: dict[int, str] = {}
    if card_rules:
        matched = match_lore(lore_entries or [], messages, rules=2, budget=budget // 4,
                             char_name=char_name, user_name=user_name)
        # Resolved once they fire, since the keys are read on the turns as they are; an entry
        # its markers leave blank has nothing for the model, as one of decorators alone.
        resolved = ({**entry, "content": card_text(entry["content"])} for entry in matched)
        matched = [entry for entry in resolved if entry["content"].strip()]
        lore_before = [entry for entry in matched if before_the_card(entry)]
        lore = [entry for entry in matched if not before_the_card(entry) and not at_a_depth(entry)]
        if insertions:
            at_depth = [entry for entry in matched if at_a_depth(entry)]
            note = card_text(character.get("character_note") or "").strip()
            # None reads as unset, as the TypeScript engine's ?? does.
            note_depth = character.get("character_note_depth")
            if note_depth is None:
                note_depth = _NOTE_DEPTH
            depth_texts = _texts_at_depths(note, note_depth, at_depth, char_name, user_name)
    else:
        lore = match_lore(lore_entries or [], messages, budget=ways.lore_budget(reminders, budget))
    # Said among the turns or in the closing block, these texts take their room from the story.
    depth_cost = sum(estimate_tokens(text) for text in depth_texts.values())

    # What the model reads last carries the most weight.
    post_bits = []
    card_note = (character.get("post_history_instructions") or "").strip()
    if card_note and not card_rules:
        post_bits.append(card_note)
    pinned = [m for m in (memories or []) if m.get("is_pinned")]
    restated_cost = 0
    if pinned:
        lines = "\n".join(f"- {(m.get('content') or '').strip()}" for m in pinned[:_MAX_PINNED_RESTATED])
        post_bits.append(
            f"[Still true, and {char_name} has not forgotten any of it:\n{lines}]"
        )
        # A fact said again is still a reminder, wherever it is said.
        restated_cost = estimate_tokens(substitute(post_bits[-1], char_name=char_name,
                                                   user_name=user_name))
    # Before the scene directive, which the player wrote and which wins when it says otherwise.
    length_line = (_CONTINUE_LENGTH_LINES if continuing else _LENGTH_LINES).get(reply_length)
    if length_line:
        post_bits.append(length_line)
    scene_directive = ((conversation or {}).get("author_note") or "").strip()
    if scene_directive:
        post_bits.append(f"[Scene directive from {user_name}]: {scene_directive}")
    # Instructions their markers leave blank, a comment alone, are none: the reminder of who
    # to play stays.
    in_place_of_reminder = (card_text(substitute_original(card_note, _ROLE_REMINDER)).strip()
                            if card_note and card_rules else "")
    if in_place_of_reminder:
        # As the cards are written for: their instructions take the place of the reminder of
        # who to play, which {{original}} brings back, and the guardrails still come last.
        post_bits.append(in_place_of_reminder)
        post_bits.append(f"[{_GUARDRAILS}]")
    else:
        post_bits.append(_POST_HISTORY_REMINDER)
    post_history = substitute("\n\n".join(post_bits),
                              char_name=char_name, user_name=user_name)

    facts_budget = ways.facts_budget(reminders, budget)
    max_facts = ways.max_facts(reminders)

    def render_turns(remaining: int) -> list[dict]:
        ordered = sorted(messages, key=lambda m: m.get("position", 0))
        turns: list[dict] = []
        for i, message in enumerate(reversed(ordered)):
            if history_limit and len(turns) >= history_limit:
                break
            # The character's turns speak with the card's voice: a greeting, or a reply that copied
            # one of its markers. The player's keep what was typed, names put in, so that the
            # model never reads a roll the player does not see. A loop is cut once its markers
            # are resolved, as the model would read it.
            if message["role"] == "assistant":
                content = sent_text(message, active_content(message), card_text)
            else:
                content = active_content(message)
            content = substitute(content, char_name=char_name, user_name=user_name)
            # Player message modes: stored raw, marked up only for the model.
            message_mode = (message.get("meta") or {}).get("mode")
            if message_mode == "narrate":
                content = f"[Narration] {content}"
            elif message_mode == "ooc":
                content = f"(OOC: {content})"
            cost = estimate_tokens(content) + 4
            if i > 0 and cost > remaining:
                break
            remaining -= cost
            turns.append({"role": message["role"], "content": content, "position": message.get("position", 0)})
        turns.reverse()
        return turns

    # On the rules of community cards the examples are blocks, sent without their <START>;
    # on Evermind's own they go as they were written.
    if card_rules:
        blocks = [block for block in (card_text(part).strip()
                                      for part in split_examples(character.get("example_dialogues") or ""))
                  if block]
        examples = _EXAMPLE_SEPARATOR.join(blocks)
    else:
        blocks = []
        examples = character.get("example_dialogues") or ""

    def system_with(sent: str, shown: list[dict] | None) -> tuple[str, int]:
        return _build_system(character, persona, summary, global_instructions,
                             examples=sent, char_name=char_name, user_name=user_name,
                             memories=shown, lore=lore, lore_before=lore_before,
                             facts_budget=facts_budget,
                             relevance_scores=relevance_scores, passages=retrieved_passages,
                             card_text=card_text, max_facts=max_facts)

    def fits(system: str) -> bool:
        return estimate_tokens(system) <= budget * _SYSTEM_SHARE_BEFORE_DROPPING_EXAMPLES

    # A fact the model drew from a turn it still sees is left out unless pinned: an echo feeds
    # repetition loops. Which turns stay is first estimated with every fact in the system prompt.
    static, _ = system_with(examples, memories)
    provisional = render_turns(budget - estimate_tokens(static) - estimate_tokens(post_history)
                               - depth_cost)
    oldest_visible = min((t["position"] for t in provisional), default=0)
    relevant_memories = [
        m for m in (memories or [])
        if m.get("is_pinned") or m.get("source") == "user"
        or (m.get("source_position") or 0) < oldest_visible
    ]
    facts_shown = select_facts(relevant_memories, facts_budget, relevance_scores, max_facts)

    system, reminders_cost = system_with(examples, relevant_memories)
    if not fits(system):
        # On Evermind's own rules the examples go whole or not at all. On those of community
        # cards they are kept a block at a time, in order, for as long as the system prompt fits:
        # it only grows with each block, so the longest prefix that fits is found by halving,
        # in a few builds of the prompt rather than one for each block.
        kept, over = 0, len(blocks)
        while over - kept > 1:
            middle = (kept + over) // 2
            if fits(system_with(_EXAMPLE_SEPARATOR.join(blocks[:middle]), relevant_memories)[0]):
                kept = middle
            else:
                over = middle
        system, reminders_cost = system_with(_EXAMPLE_SEPARATOR.join(blocks[:kept]),
                                             relevant_memories)

    turns = render_turns(budget - estimate_tokens(system) - estimate_tokens(post_history)
                         - depth_cost)
    # The oldest turn actually sent: the estimate above, with every fact, may leave out older ones.
    visible_oldest = min((t["position"] for t in turns), default=oldest_visible)
    for t in turns:
        t.pop("position", None)

    # Some chat templates answer nothing to a conversation that opens on the assistant, as one with
    # a greeting does. Folded into the system prompt, those turns keep every word; only ever as a
    # retry, since the model then reads the opening as instruction rather than as its own voice.
    if fold_leading_assistant and any(t["role"] != "assistant" for t in turns):
        spoken = []
        while turns and turns[0]["role"] == "assistant":
            spoken.append(turns.pop(0)["content"])
        if spoken:
            block = "\n\n".join(f"{char_name}: {s}" for s in spoken)
            system = (f"{system}\n\n### THE SCENE SO FAR "
                      f"({char_name} has already said this aloud; carry on from it "
                      f"rather than repeating it)\n{block}")

    # The story as sent, before what the card says among its turns is placed in it.
    history = sum(estimate_tokens(t["content"]) + 4 for t in turns)

    # Placed in the turns as sent, cut and folded, so that a depth counts what the model reads.
    closing = _place_at_depths(turns, depth_texts)
    if closing:
        post_history = "\n\n".join([*closing, post_history])

    stop = [f"\n{user_name}:"]
    used = (estimate_tokens(system) + estimate_tokens(post_history)
            + sum(estimate_tokens(t["content"]) + 4 for t in turns))
    stats = {
        "used_tokens": used,
        "budget": budget,
        "context_size": context_size,
        "messages_included": len(turns),
        "messages_total": len(messages),
        "lore_matched": len(lore_before) + len(lore) + len(at_depth),
        "oldest_visible": visible_oldest,
        "fact_positions": [m.get("source_position") for m in facts_shown],
    }
    if fact_ids:
        stats["fact_ids"] = [m.get("id") for m in facts_shown]
    if reminders is not None:
        # The entries said among the turns are reminders too; the character's note is the card's.
        among_turns = sum(estimate_tokens(substitute((entry.get("content") or "").strip(),
                                                     char_name=char_name, user_name=user_name))
                          for entry in at_depth)
        reminder_cost = reminders_cost + restated_cost + among_turns
        stats["parts"] = {"card": used - reminder_cost - history, "reminders": reminder_cost,
                          "history": history}
    return PromptPayload(system=system, messages=turns, stop=stop,
                         post_history=post_history, stats=stats)


def strip_thought(text: str) -> str:
    """What a model says after the thinking some write first between <think> tags: nothing
    until that is closed, nor while the opening tag is still arriving."""
    head = text.lstrip()
    if head.startswith("<think>"):
        return head.partition("</think>")[2].lstrip()
    return "" if head and "<think>".startswith(head) else text


def trim_reply(text: str, char_name: str, user_name: str) -> str:
    """Post-generation cleanup: drop the model's thinking, anything it wrote for the player,
    and a leading "Name:" speaker tag if present."""
    text = strip_thought(text)
    for marker in (f"\n{user_name}:", f"\n{user_name} :"):
        index = text.find(marker)
        if index != -1:
            text = text[:index]
    stripped = text.lstrip()
    for prefix in _speaker_tags(char_name):
        if stripped.startswith(prefix):
            text = stripped[len(prefix):].lstrip()
            break
    return text.rstrip()


def _speaker_tags(char_name: str) -> tuple[str, str]:
    """What a model that writes as in a script puts before what the character says."""
    return f"{char_name}:", f"{char_name} :"


def reply_shown(raw: str, char_name: str, sure: bool) -> str:
    """What a page is shown of a reply once ``raw`` has arrived: all of it but the speaker tag at
    its head, which ``trim_reply`` takes away at the end. What may still become that tag is held
    back, which a word that differs from the name settles at once, unless the head is ``sure``,
    known before or nothing more to come: then what was held is the reply's. The thinking some
    models write first stays before it, for the page to take away and say."""
    text = strip_thought(raw)
    if not text:
        # A thinking, or a tag still arriving that may be one.
        return raw if sure or raw.lstrip().startswith("<think>") else ""
    before = raw[:len(raw) - len(text)]
    said = text.lstrip()
    for prefix in _speaker_tags(char_name):
        if said.startswith(prefix):
            return before + said[len(prefix):].lstrip()
        if not sure and prefix.startswith(said):
            return before
    return raw


# How far back in a reply a continuation is looked for saying it again, and how much it must say
# again to be a repeat rather than a sentence that begins as the reply ended ("Elle", "Il dit").
_ECHO_WINDOW = 400
_ECHO_MIN_CHARS = 12
_ECHO_MIN_WORDS = 2
# What a model puts before the words it says again: quotes, asterisks, dashes, ellipses.
_ECHO_LEAD = frozenset("\"'«»“”„‘’*-–—….")
# The mark that closes each one a model may open before the words it says again, and closes
# after them: left in, it would close nothing.
_ECHO_CLOSER = {"*": "*", '"': '"', "«": "»", "“": "”", "„": "“"}
# What may follow a mark that closes, before the space or the end of line after it.
_CLOSING_PUNCTUATION = frozenset(".,;:!?…)]'’") | frozenset(_ECHO_CLOSER.values())
# A dash after a mark breaks the sentence there, even glued to the next word: the mark closes.
_BREAKING_DASHES = frozenset("–—")
# A hyphen may break the sentence too ("sous*-il"), or join what the author wrote ("3*-4",
# "mot*-ci"): it breaks only when no mark like this one comes later on the line.
_HYPHEN = "-"
# The spaces that go with such a closing mark, line breaks aside.
_INLINE_SPACES = " \t  "


def _squeezed(text: str) -> tuple[str, list[int]]:
    """The text with each run of spaces as one, and for each of its characters the index in
    ``text`` just past what it stands for."""
    out, ends = [], []
    for index, char in enumerate(text):
        if char.isspace():
            if out and out[-1] == " ":
                ends[-1] = index + 1
                continue
            char = " "
        out.append(char)
        ends.append(index + 1)
    return "".join(out), ends


def _lead(said: str) -> int:
    """How many characters at the start of a continuation come before the words it may repeat."""
    count = 0
    while count < len(said) and (said[count] == " " or said[count] in _ECHO_LEAD):
        count += 1
    return count


def _is_echo(said: str) -> bool:
    return len(said.strip()) >= _ECHO_MIN_CHARS and len(said.split()) >= _ECHO_MIN_WORDS


def _opens(text: str, at: int) -> bool:
    """Whether the mark at ``at`` opens rather than closes: a quote or an asterisk alike on both
    sides opens when those before it are paired."""
    mark = text[at]
    return _ECHO_CLOSER[mark] != mark or text[:at].count(mark) % 2 == 0


def _left_open(text: str, mark: str) -> bool:
    closer = _ECHO_CLOSER[mark]
    if closer == mark:
        return text.count(mark) % 2 == 1
    return text.rfind(mark) > text.rfind(closer)


def _opened(marks: str, reply: str, before: str) -> str:
    """The marks among ``marks``, put before the words said again, that the continuation opened
    itself: not the reply's own, said again with its words or left open for it to close."""
    own = set()
    at = len(before)
    while at and (before[at - 1] == " " or before[at - 1] in _ECHO_LEAD):
        at -= 1
        if before[at] in _ECHO_CLOSER and _opens(before, at):
            own.add(before[at])
    return "".join(mark for mark in dict.fromkeys(marks)
                   if mark in _ECHO_CLOSER and mark not in own and not _left_open(reply, mark))


@lru_cache(maxsize=16)
def _reply_end(existing: str) -> tuple[str, str]:
    """A reply whole and its last ``_ECHO_WINDOW`` characters, each squeezed. Read once for each
    text: more of a reply asks for it again at every piece."""
    head = existing.rstrip()
    return _squeezed(head)[0], _squeezed(head[-_ECHO_WINDOW:])[0]


def _echo_end(existing: str, body: str) -> tuple[int, str] | None:
    """Where in ``body`` what comes after the reply begins, when ``body`` first says again the
    reply's end, or the whole reply from its start, and the marks it opened before saying it;
    None when it does not."""
    head = existing.rstrip()
    whole, tail = _reply_end(existing)
    said, ends = _squeezed(body)
    lead = _lead(said)
    marks, said = said[:lead], said[lead:]
    if whole and said.startswith(whole) and _is_echo(whole):
        return ends[lead + len(whole) - 1], _opened(marks, head, "")
    for size in range(min(len(tail), len(said)), 0, -1):
        if tail[-size:] == said[:size]:
            # The longest overlap: any shorter one is shorter still.
            if not _is_echo(said[:size]):
                return None
            return ends[lead + size - 1], _opened(marks, head, whole[:len(whole) - size])
    return None


def _closes_here(line: str, at: int) -> bool:
    """Whether a mark alike on both sides, at ``at`` in the line that follows a repeat, sits as a
    closer: right after a word, and followed by the end of the line, a space or a dash, past any
    closing punctuation; before a hyphen, only when it is the line's last mark of its kind.
    Placed otherwise (before a word, a digit, an ellipsis glued to a word) it opens something
    new, or is not a mark at all ("3*4")."""
    after_word = at == 0 or not line[at - 1].isspace()
    after = at + 1
    while after < len(line) and line[after] in _CLOSING_PUNCTUATION:
        after += 1
    if after < len(line) and line[after] == _HYPHEN:
        return after_word and line[at] not in line[after:]
    return after_word and (after == len(line) or line[after].isspace() or line[after] in _BREAKING_DASHES)


def _unpaired(rest: str, opened: str) -> str:
    """What follows a repeat, without the marks that close those ``opened`` before it, and the
    spaces just before them. Only in its first line, and not one that closes a mark opened
    after the repeat."""
    for mark in opened:
        closer = _ECHO_CLOSER[mark]
        line = rest.split("\n", 1)[0]
        at = line.find(closer)
        if at == -1:
            continue
        if closer == mark and not _closes_here(line, at):
            continue
        if closer == mark or mark not in line[:at]:
            rest = rest[:at].rstrip(_INLINE_SPACES) + rest[at + 1:]
    return rest


def join_continuation(existing: str, body: str) -> str:
    """A reply and the continuation a model wrote for it, as one: a model asked to go on often
    first says the reply's end again, or the whole reply, and that is left out, with the quotes
    it put around it. Otherwise a space goes between two words that would touch."""
    found = _echo_end(existing, body)
    if found is None:
        joiner = "" if not existing or not body or existing[-1].isspace() or body[0].isspace() else " "
        return existing + joiner + body
    end, opened = found
    rest = _unpaired(body[end:], opened)
    if not rest.strip():
        return existing
    return existing + (rest.lstrip() if existing[-1:].isspace() else rest)


# Where a sentence ends in a line: its marks, with what closes after them.
_ENDED_SENTENCE = re.compile("([.!?…]+)(?:[”\")\\]]|[ \u00a0\u202f]?»)*(?=[ \\t\u00a0\u202f]|$)")
# What a text ends on when its sentence is over, or gives way to what is said.
_SENTENCE_OVER = frozenset(".!?…:»”\"")
# How an ellipsis ends.
_PAUSES = ("…", "..")
# The first letter of what goes on with a sentence, and the mark that joins it to the word before.
_WORD_NEXT = re.compile("[ \t\u00a0\u202f,.…]*(['’-]?)([^\\W_])")
# How far an action may run: its line, and those after it while they begin with a word.
_ACTION_LINES = re.compile(r"[^\n]*(?:\n[^\W_][^\n]*)*")


def _is_over(typed: str, small: bool) -> bool:
    """Whether the sentence ``typed`` stops in is over before what comes next, a ``small`` letter or
    not: an ellipsis before one is a pause in it."""
    text = typed.rstrip()
    return text[-1:] in _SENTENCE_OVER and not (small and text.endswith(_PAUSES))


def _goes_on(typed: str, rest: str) -> bool:
    """Whether ``rest``, what follows a mark put right after ``typed``, goes on with its sentence:
    a small letter, past a comma or an ellipsis, where the sentence was not over."""
    first = rest.lstrip(_INLINE_SPACES + ",.…")[:1]
    return first != "" and unicodedata.category(first) == "Ll" and not _is_over(typed, small=True)


def _completes(typed: str, said: str) -> bool:
    """Whether ``said``, with no mark before it, goes on with the sentence ``typed`` stops in: a
    word, capital or not, as nothing says the action ended, or the end of one ("'s", "-t-elle")."""
    word = _WORD_NEXT.match(said)
    if word is None:
        return False
    small = unicodedata.category(word[2]) == "Ll"
    return (small or not word[1]) and not _is_over(typed, small)


def _stops_in_an_action(text: str) -> bool:
    """Whether the last mark of a text opens an action that runs to its end. A list's bullet, the
    marks between two scenes, a product ("3*4"), a mark escaped or one that closes open none, and an
    action never closed is over at a line that does not begin with a word, as a speech does."""
    paragraph = text.rsplit("\n\n", 1)[-1]
    if not _left_open(paragraph, "*"):
        return False
    before, _, words = paragraph.rpartition("*")
    if words:
        return (not words[0].isspace() and not before[-1:].isalnum()
                and before[-1:] not in ("*", "\\") and _ACTION_LINES.fullmatch(words.rstrip()) is not None)
    line = before.rsplit("\n", 1)[-1]  # it stops on the mark itself
    return not line or (line[-1].isspace() and line.strip("* ") != "")


def _sentence_end(line: str) -> int | None:
    """Where the first sentence of a line ends, past what closes after it. None when it does not: an
    ellipsis before a small letter is a pause in it ("hesitates... then opens it")."""
    for ended in _ENDED_SENTENCE.finditer(line):
        after = line[ended.end():].lstrip(_INLINE_SPACES)[:1]
        if not (ended[1].endswith(_PAUSES) and after and unicodedata.category(after) == "Ll"):
            return ended.end()
    return None


def _stops_short(text: str) -> bool:
    """Whether a text stops before its first sentence ends."""
    line = text.split("\n", 1)[0]
    return _sentence_end(line) is None and not text[len(line):].strip()


def _closed_after_its_sentence(rest: str, *, left_open: bool) -> str | None:
    """What goes on with an action, closed: where it already is, further on in its lines, or else
    after its first sentence. None when another mark comes before that. ``left_open``: it is, where
    the text stops before its sentence ends."""
    line = rest.split("\n", 1)[0]
    lines = _ACTION_LINES.match(rest).group()
    mark = lines.find("*")
    if mark != -1 and _closes_here(lines, mark):
        return rest
    ended = _sentence_end(line)
    end = len(line.rstrip()) if ended is None else ended
    if -1 < mark < end:
        return None
    if left_open and _stops_short(rest):
        return rest
    return rest[:end] + "*" + rest[end:]


def _with_no_mark(typed: str, lead: str, said: str, reply: bool) -> str:
    """What comes, past ``lead``, after an action open where ``typed`` stops, with no mark of that
    action's before it. Gone on with, the action is closed as ``_closed_after_its_sentence`` says.
    Left, for a speech, a sentence or a paragraph of its own, it is over where ``typed`` stops,
    unless a mark closes it further on."""
    if "\n\n" not in lead and _completes(typed, said):
        return lead + (_closed_after_its_sentence(said, left_open=reply) or said)
    added = lead + said
    lines = _ACTION_LINES.match(added).group()
    mark = lines.find("*")
    if mark != -1 and _closes_here(lines, mark):
        return added
    if typed[-1:].isspace() or typed.endswith("*"):
        return added  # no word for a mark to close against
    if reply and "\n\n" not in lead and _WORD_NEXT.match(said) and _stops_short(said):
        return added
    return "*" + added


def _in_the_action(typed: str, added: str, reply: bool = False) -> str:
    """What is added to an action ``typed`` leaves open, the mark it begins with put right, and the
    action closed when it never is. A ``reply`` may be asked for more: one that stops before its
    sentence ends leaves the action open for it."""
    if typed.endswith("*"):
        added = added.lstrip(_INLINE_SPACES)  # it opens the words added, and goes against them
    said = added.lstrip()
    lead = added[:len(added) - len(said)]
    marked, apart = said.startswith("*"), "\n\n" in lead
    if said and (not marked or (apart and reply)):
        return _with_no_mark(typed, lead, said, reply) if _stops_in_an_action(typed) else added
    if not said or said.startswith("**") or apart:
        return added
    rest = said[1:]
    if typed.endswith("*") and _stops_in_an_action(typed):
        return _in_the_action(typed, rest, reply)  # the mark it stops on, said again: it opens one
    opens = rest != "" and unicodedata.category(rest[0])[0] in "LN"
    if not opens and "\n" in lead:
        return added  # an item of a list
    if not opens and not _goes_on(typed, rest):
        return said  # the action ends with the words typed, and its mark goes against them
    rest = rest.lstrip(_INLINE_SPACES)
    closed = _closed_after_its_sentence(rest, left_open=reply)
    if closed is None:
        return added
    if typed[-1:].isspace() or typed.endswith("*") or rest[0] in ",.…":
        return closed
    return (lead or " ") + closed


def join_pen(typed: str, text: str) -> str:
    """What is typed and what the pen wrote after it, as one: joined as a continuation is, but for
    an action typed and left open, which is one action to the end of the sentence. A model often
    opens it again, or says it again and closes it where the words typed end, which would leave the
    rest of it, or its start, outside, or never closes it. An action it closes there to speak is
    closed there."""
    added = join_continuation(typed, text)[len(typed):]
    if _left_open(typed.rsplit("\n\n", 1)[-1], "*"):
        added = _in_the_action(typed, added)
    return typed + added


def join_reply(existing: str, body: str) -> str:
    """A reply and the continuation a model wrote for it, as one, as it is kept: joined as
    ``join_continuation`` says, and an action the reply stopped inside is one action to the end of
    its sentence, by the pen's rules (``join_pen``). Left as the model wrote it, the action would
    lose its italics to its first word, and show a mark that closes nothing."""
    added = join_continuation(existing, body)[len(existing):]
    if _stops_in_an_action(existing):
        added = _in_the_action(existing, added, reply=True)
    return existing + added


# How a text may go on, one for each way an action may then be closed: no further, which reads as a
# capital after it does; by a small word; by a mark that closes it; by one that opens another, in the
# word it stops in, after a small one, or after its sentence.
_WAYS_ON = ("", " a", "a*", "a *a", " a *a", "a. *a")


def _common_start(texts: list[str]) -> str:
    """The longest start these texts have in common: that of the first and the last in order."""
    first, last = min(texts), max(texts)
    end = 0
    while end < len(first) and first[end] == last[end]:
        end += 1
    return first[:end]


def reply_so_far(existing: str, body: str) -> str:
    """What is sure of ``join_reply`` while more of ``body`` may come, once it is known what it
    says again (``continuation_settled``): what every way the text may go on has in common, so that
    a page is shown nothing that would go back. Where an action is closed is told by the marks after
    its sentence, and whether a mark closes the one a repeat was opened with, by what follows it."""
    ways = _WAYS_ON if _stops_in_an_action(existing) else ("",)
    found = _echo_end(existing, body)
    for mark in found[1] if found else "":
        ways += (f"{_ECHO_CLOSER[mark]}a", f"-{_ECHO_CLOSER[mark]}a")
    return _common_start([join_reply(existing, body + more) for more in ways])


def continuation_settled(existing: str, body: str) -> bool:
    """Whether more of a continuation that begins with ``body`` could change what
    ``join_continuation`` leaves out of it: until then, what it adds to the reply is not known."""
    whole, tail = _reply_end(existing)
    said, _ = _squeezed(body)
    said = said[_lead(said):]
    if whole.startswith(said):
        return False  # nothing but quotes yet, or the reply told again from its start
    at = tail.find(said)
    while at != -1:
        if at + len(said) < len(tail):
            return False  # the reply's end may still be what it says again
        at = tail.find(said, at + 1)
    return True
