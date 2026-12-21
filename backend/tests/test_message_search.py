"""What a search of the messages finds in a text and shows of it: the cards' rule, `fold`, read
fast enough for every message of a base."""

import asyncio
import random
import time
from collections.abc import Callable

from app.services import message_search
from app.services.card_text import fold

from .test_conversation_search import found, made, written

# What folds in every way it can: case, accents composed or not, ligatures spelled, compatibility
# forms, marks outside the common block and beyond the first plane, a final sigma, and letters that
# fold leaves as they are.
_ALPHABET = list("aeosnlrt EOSA") + [
    "é", "è", "É", "e\u0301", "o\u0302", "\u0301", "\u0308", "œ", "Œ", "æ", "Æ", "ß", "ẞ", "ss",
    "oe", "ae", "ﬁ", "ﬀ", "K", "ℯ", "\U0001d41e", "\u00a0", "İ", "ı", "Σ", "ς", "σ", "\u0e48", "\U0001d167",
    "\U000e0101", "ŉ", "ǅ", "…", "'", "’", "ø", "Ø", "π",
]


def _fuzzed(rng: random.Random, longest_text: int, longest_piece: int) -> tuple[str, str]:
    text = "".join(rng.choice(_ALPHABET) for _ in range(rng.randint(0, longest_text)))
    if rng.random() < 0.5:
        words = "".join(rng.choice(_ALPHABET) for _ in range(rng.randint(1, 4)))
    else:  # a piece of the text itself, which it often holds
        start = rng.randint(0, len(text))
        words = text[start:start + rng.randint(1, longest_piece)]
    return words, text


def test_the_quick_look_finds_what_fold_finds():
    rng = random.Random(6)
    for _ in range(4000):
        words, text = _fuzzed(rng, 14, 5)
        if not fold(words):
            continue
        assert message_search.holder(words)(text) == (fold(words) in fold(text)), (words, text)


def test_long_words_are_found_as_fold_finds_them():
    # Past the length the quick look reads of them, the rest of the words is still compared: a
    # piece of the text with a letter or two after it is often found nowhere.
    rng = random.Random(7)
    for _ in range(800):
        words, text = _fuzzed(rng, 90, 70)
        if rng.random() < 0.5:
            words += "".join(rng.choice(_ALPHABET) for _ in range(rng.randint(1, 2)))
        if not fold(words):
            continue
        assert message_search.holder(words)(text) == (fold(words) in fold(text)), (words, text)


# Words of the French a story is played in: one character in about forty-five carries an accent, and
# a word cut short its apostrophe, curly as phones and models write it.
_FRENCH = ("le la les un une des du de et à en dans sur sous avec pour par sans vers chez il elle "
           "on nous vous je me se lui son sa ses est était fut avait fait dit voit prend porte ouvre "
           "ferme tient garde main mur table chaise lit lampe bougie flamme ombre nuit jour matin "
           "soir vent pluie neige brume froid lumière silence bruit voix regard yeux visage épaule "
           "bras pied pas couloir salle chambre jardin forêt chemin route rivière pont ville maison "
           "château tour toit cave grenier clé lettre livre page encre plume papier carte coffre "
           "verre vin pain eau feu pierre bois fer or cuivre corde lame épée cape manteau robe "
           "doucement lentement soudain enfin encore toujours jamais déjà alors puis ensuite mais ou "
           "donc car comme quand si que qui où ici loin près dehors dedans regarde murmure souffle "
           "répond demande sourit lève tourne avance recule attend écoute entend pense croit veut "
           "peut doit va vient reste part entre sort monte descend tombe court marche glisse frappe "
           "petit grand vieux jeune long lourd léger sombre clair tiède doux dur rouge noir blanc "
           "gris bleu vert pâle profond étroit large vide plein calme lent rapide fragile "
           "l’ombre l’eau l’épée d’un d’une qu’il qu’elle s’arrête s’approche s’ouvre n’est "
           "j’entends c’est jusqu’à aujourd’hui")


def _french_messages(count: int, length: int = 2000) -> list[str]:
    rng = random.Random(45)
    words = _FRENCH.split()
    messages = []
    for _ in range(count):
        text = ""
        while len(text) < length:
            sentence = " ".join(rng.choice(words) for _ in range(rng.randint(6, 16))).capitalize()
            text += f"« {sentence} ! » " if rng.random() < 0.2 else f"{sentence}. "
        messages.append(text[:length])
    return messages


def _fastest(runs: dict[str, Callable[[], object]], rounds: int = 7) -> dict[str, float]:
    """The shortest time of each run over seven rounds, each round running every one of them in
    turn: a burst of another process slows the runs it falls on, not every run of one of them."""
    best = dict.fromkeys(runs, float("inf"))
    for _ in range(rounds):
        for name, run in runs.items():
            start = time.perf_counter()
            run()
            best[name] = min(best[name], time.perf_counter() - start)
    return best


def _looking(words: str, texts: list[str]) -> Callable[[], None]:
    """A look at every text for words none of them holds."""
    holds = message_search.holder(words)

    def look() -> None:
        assert not any(holds(text) for text in texts), words

    return look


def test_no_word_takes_longer_to_look_for_than_another_in_french():
    # Every message of a base is looked at for words found nowhere. So many French words start with
    # s or e that those cannot cost what three others do: through a base of 10,000 messages of
    # 2,000 characters, that was the second the whole search has. Typed on a phone, an apostrophe is
    # curly; pasted from a line said, words end with its closing quote, which most messages hold.
    texts = _french_messages(1500)
    assert all(not text.isascii() for text in texts)
    words = ("soupirail", "sang", "s'en va", "s’en va", "s’approche de la porte", "sors ! »", "essai",
             "ecureuil", "eloise")
    times = _fastest({"zz": _looking("zz", texts)} | {w: _looking(w, texts) for w in words})
    for w in words:
        assert times[w] < 1.6 * times["zz"] + 0.01, w


def test_a_passage_pasted_whole_is_looked_for_at_once():
    # What the quick look is made of does not grow with the words: a passage of a story pasted into
    # the field is looked for as soon as a word is.
    passages = {"French": _french_messages(1)[0],
                "Greek": "Η πόρτα του φάρου άνοιξε αργά, και ο άνεμος μπήκε μέσα. " * 40}
    for script, passage in passages.items():
        message_search.holder(passage[:12])  # what is built once for all, built
        # A passage a character shorter at each round: none is built from what an earlier one left.
        cuts = iter(range(2000, 0, -1))
        times = _fastest({"word": lambda word=passage[:12]: message_search.holder(word),
                          "passage": lambda whole=passage, cuts=cuts: message_search.holder(
                              whole[:next(cuts)])})
        assert times["passage"] < 3 * times["word"] + 0.05, script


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
    assert len(excerpt) <= 162


def test_the_excerpt_is_at_most_160_characters_of_the_message_and_the_marks_of_its_cuts():
    # No space near a cut, as in Japanese: the excerpt is as long as it gets.
    around = "雨" * 200
    assert message_search.excerpt(f"{around}灯台{around}", "灯台") == f"…{'雨' * 79}灯台{'雨' * 79}…"
    assert len(message_search.excerpt(f"灯台{around}", "灯台")) == 161


def _inner(excerpt: str) -> str:
    """The excerpt without the marks of its cuts."""
    return excerpt.removeprefix("…").removesuffix("…")


def test_the_excerpt_keeps_an_emoji_of_joined_ones_whole_at_each_cut():
    family = "\U0001f468‍\U0001f469‍\U0001f467"  # a man, a woman, a girl, joined
    for before in range(len(family)):
        for after in range(len(family)):
            # No space near either cut: each falls inside the run, wherever it may land in an emoji.
            text = f"{family * 60}{'x' * before} target {'y' * after}{family * 60}"
            inner = _inner(message_search.excerpt(text, "target"))
            assert "target" in inner
            assert inner.startswith(family) and inner.endswith(family), (before, after)


def test_the_excerpt_keeps_a_flag_whole_at_each_cut():
    flag = "\U0001f1eb\U0001f1f7"  # two regional letters, F and R, drawn as one flag
    for before in range(2):
        for after in range(2):
            text = f"{flag * 120}{'x' * before} target {'y' * after}{flag * 120}"
            inner = _inner(message_search.excerpt(text, "target"))
            assert "target" in inner
            assert inner.startswith(flag) and inner.endswith(flag), (before, after)


def test_the_excerpt_keeps_the_no_break_spaces_of_french_and_never_cuts_at_one():
    said = "Il dit : « oui »."
    assert message_search.excerpt(said, "oui") == said
    # Wherever the window falls, a cut is at a space between words: never between "dit" and its
    # ":", nor inside the quotes.
    line = "Le capitaine dit : « rien ». "
    for pad in range(len(line)):
        text = f"{'x' * pad} {line * 8}target {line * 8}"
        inner = _inner(message_search.excerpt(text, "target"))
        assert "target" in inner
        assert not inner.startswith((":", "»", "rien")), (pad, inner)
        assert not inner.endswith(("dit", "«", "rien")), (pad, inner)


def test_words_that_fill_the_excerpt_are_shown_whole_with_the_accents_after_them():
    # The accents written apart after the words go with them: cut between a letter and its accent,
    # the window would step back into the words.
    for size in range(130, 159):
        for accents in ("́", "́̈"):
            words = ("the " * 60)[:size - 1] + "e"
            text = f"{'before ' * 40}{words}{accents} {'after ' * 40}"
            assert words + accents in message_search.excerpt(text, words), (size, accents)


def test_long_words_are_never_cut_at_one_of_their_own_spaces():
    # Words ending inside a longer one, their end among the last characters of the window, where the
    # right cut looks for a space: with none after them, the cut is in the run after them, never at
    # one of the words' own spaces.
    for size in range(120, 159):
        words = ("lantern " * 30)[:size].strip()
        text = f"{'before ' * 40}{words}{'x' * 200}"
        assert words in message_search.excerpt(text, words), size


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
