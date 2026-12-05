"""What a search of the messages finds in a text and shows of it: the cards' rule, `fold`, read
fast enough for every message of a base."""

import asyncio
import random

from app.services import message_search
from app.services.card_text import fold

from .test_conversation_search import found, made, written

# What folds in every way it can: case, accents composed or not, ligatures spelled, compatibility
# forms, marks outside the common block and beyond the first plane, a final sigma.
_ALPHABET = list("aeosnlrt EOSA") + [
    "é", "è", "É", "e\u0301", "o\u0302", "\u0301", "\u0308", "œ", "Œ", "æ", "Æ", "ß", "ẞ", "ss",
    "oe", "ae", "ﬁ", "ﬀ", "K", "ℯ", "\U0001d41e", "\u00a0", "İ", "ı", "Σ", "ς", "σ", "\u0e48", "\U0001d167",
    "\U000e0101", "ŉ", "ǅ", "…", "'", "’",
]


def test_the_quick_look_finds_what_fold_finds():
    rng = random.Random(6)
    for _ in range(4000):
        text = "".join(rng.choice(_ALPHABET) for _ in range(rng.randint(0, 14)))
        if rng.random() < 0.5:
            words = "".join(rng.choice(_ALPHABET) for _ in range(rng.randint(1, 4)))
        else:  # a piece of the text itself, which it often holds
            start = rng.randint(0, len(text))
            words = text[start:start + rng.randint(1, 5)]
        if not fold(words):
            continue
        assert message_search.holder(words)(text) == (fold(words) in fold(text)), (words, text)


def test_words_that_fold_to_nothing_find_nothing():
    assert message_search.holder("\u0301")("e\u0301") is False
    assert message_search.holder("")("anything") is False


def test_a_short_message_is_shown_whole():
    assert message_search.excerpt("La lettre d'Éloïse.", "eloise") == "La lettre d'Éloïse."


def test_the_excerpt_keeps_an_accent_written_apart_with_its_letter():
    assert message_search.excerpt("Ele\u0301onore arrive.", "eleonore") == "Ele\u0301onore arrive."
    run = "e\u0301" * 200
    for pad in range(4):
        # No space near: cut inside the run, never between a letter and its accent.
        excerpt = message_search.excerpt(f"{run}{'x' * pad}target{run}", "target")
        assert "target" in excerpt
        assert excerpt[:2] == "…e" and excerpt[-2:] == "\u0301…", pad


def test_words_longer_than_the_excerpt_start_it():
    words = " ".join(["lighthouse"] * 30)
    text = f"Before it. {words} After it."
    excerpt = message_search.excerpt(text, words)
    assert excerpt.startswith("…lighthouse lighthouse")
    assert len(excerpt) <= message_search.EXCERPT_LENGTH + 2


def test_a_text_that_folds_otherwise_whole_is_shown_from_its_start():
    # A final sigma folds otherwise in the whole text than alone: found, and shown from the start.
    text = "ΟΔΟΣ " + "λ" * 300
    assert message_search.holder("οδος")(text) is True
    excerpt = message_search.excerpt(text, "οδος")
    assert excerpt.startswith("ΟΔΟΣ λ") and excerpt.endswith("…")


async def test_the_messages_are_read_off_the_event_loop(client, monkeypatch):
    # Thousands of messages are read for a word found nowhere: the server answers others meanwhile.
    convo = await made(client)
    written(convo, "Un gué.")
    original = message_search.holder
    off_loop = []

    def noting(words):
        holds = original(words)

        def holding(text):
            try:
                asyncio.get_running_loop()
                off_loop.append(False)
            except RuntimeError:
                off_loop.append(True)
            return holds(text)
        return holding

    monkeypatch.setattr(message_search, "holder", noting)
    assert [f["position"] for f in await found(client, "gue")] == [0]
    assert off_loop == [True]
