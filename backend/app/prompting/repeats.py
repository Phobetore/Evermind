"""A reply that repeats itself. Some models, once they loop, say the same words again and again up
to their ceiling, or chain clause after clause that opens alike, and every reply after copies them.
Three signs tell it, each set far above what a healthy reply holds, because a false alarm is the
worst outcome: a repeat missed costs no more than it does without this. The earliest place a sign
finds is where the repeat begins. Pure, and the same in the TypeScript engine
(frontend/src/engine/repeats.ts); the recorded cases (tests/cases/repeats.json) hold both.

The thresholds were measured on real replies, healthy ones and looping ones, and on healthy texts
written to repeat on purpose: prayers, refrains, chants, litanies, tables, lists. A new model that
loops otherwise, or a healthy reply taken for a loop, is settled with new cases there, never by
moving a threshold without replies to measure it on.

Words are runs of letters and digits, an apostrophe between two of them included ("j'ai", "I'm"),
lowercased. A place is an index in the text, in code points here and in UTF-16 units there: the
cases record the text kept, never a place.
"""

import re

# A cycle: the same 2 to CYCLE_MAX_PERIOD words, CYCLE_DISTINCT of them different at least, said
# again with nothing between, CYCLE_TIMES times in a row or more, the repeats covering CYCLE_WORDS
# words or more. One word, or two in turn, is a laugh, a drum or a chant, not a loop.
CYCLE_MAX_PERIOD = 60
CYCLE_DISTINCT = 3
CYCLE_TIMES = 8
CYCLE_WORDS = 80
# A chain: CHAIN_CLAUSES clauses in a row or more that open on the same two words, CHAIN_WORDS
# words or more in all.
CHAIN_CLAUSES = 25
CHAIN_WORDS = 150
# A sequence: SEQUENCE_WORDS words, SEQUENCE_DISTINCT of them different at least, said
# SEQUENCE_TIMES times or more anywhere in the text: a chorus between verses counts, so a table
# or a list that says the same eight words on each line needs ten lines to look like a loop.
SEQUENCE_WORDS = 8
SEQUENCE_DISTINCT = 4
SEQUENCE_TIMES = 10
# A clause whose first word is one of these is read from its second: "et j'ai regardé" chains with
# "j'ai regardé". Only the first word: "et puis j'ai regardé" opens on "puis j'ai".
LEADING = frozenset({"et", "mais", "ou", "puis", "and", "but", "or", "then", "y", "pero", "o",
                     "luego", "und", "aber", "oder", "dann"})

_WORD = re.compile(r"[^\W_]+(?:['’][^\W_]+)*")
# A clause runs up to one of these marks.
_CLAUSE = re.compile(r"[^,;:.!?…\n*—«»\"]+")
# What the text kept does not end on.
_TRAILING = " ,;:\n"


def _words(text: str) -> list[tuple[str, int]]:
    return [(m.group(0).lower(), m.start()) for m in _WORD.finditer(text)]


def repeat_words(text: str) -> list[str]:
    """The words the signs read in a text, in order."""
    return [word for word, _ in _words(text)]


def _earliest(*places: int | None) -> int | None:
    found = [at for at in places if at is not None]
    return min(found) if found else None


def _cycle(words: list[tuple[str, int]]) -> int | None:
    """Where the second time of the earliest cycle begins. One pass for each period: a run counts
    the words that are the word a period before them."""
    said = [w for w, _ in words]
    found = None
    for period in range(2, CYCLE_MAX_PERIOD + 1):
        needed = max(CYCLE_WORDS, (CYCLE_TIMES - 1) * period)
        run = 0
        for k in range(len(said) - period):
            if said[k] != said[k + period]:
                run = 0
                continue
            run += 1
            # The run opens on the first time's first word; the second time is a period on.
            first = k - run + 1
            if run == needed and len(set(said[first:first + period])) >= CYCLE_DISTINCT:
                found = _earliest(found, words[first + period][1])
                break
    return found


def _chain(text: str) -> int | None:
    """Where the second clause of the earliest chain begins. A clause of fewer than two words, its
    leading word passed over, is no part of a chain and does not break one."""
    clauses = []
    for match in _CLAUSE.finditer(text):
        said = _words(match.group(0))
        if not said:
            continue
        # A clause begins at its first word, the leading one included, so that what is kept does
        # not end on "et".
        start = match.start() + said[0][1]
        if said[0][0] in LEADING:
            said = said[1:]
        if len(said) >= 2:
            clauses.append(((said[0][0], said[1][0]), len(said), start))
    first = 0
    while first < len(clauses):
        last, total = first, clauses[first][1]
        while last + 1 < len(clauses) and clauses[last + 1][0] == clauses[first][0]:
            last += 1
            total += clauses[last][1]
        if last - first + 1 >= CHAIN_CLAUSES and total >= CHAIN_WORDS:
            return clauses[first + 1][2]
        first = last + 1
    return None


def _sequence(words: list[tuple[str, int]]) -> int | None:
    """Where the second time of the earliest sequence said often enough begins. A time that
    overlaps the one before is not another: a crowd that shouts "on veut du pain" five times has
    said "on veut du pain on veut du pain" twice, not four times."""
    times: dict[tuple[str, ...], list[int]] = {}
    found = None
    for i in range(len(words) - SEQUENCE_WORDS + 1):
        gram = tuple(w for w, _ in words[i:i + SEQUENCE_WORDS])
        if len(set(gram)) < SEQUENCE_DISTINCT:
            continue
        said = times.setdefault(gram, [])
        if said and i < said[-1] + SEQUENCE_WORDS:
            continue
        said.append(i)
        if len(said) == SEQUENCE_TIMES:
            found = _earliest(found, words[said[1]][1])
    return found


def repeat_start(text: str) -> int | None:
    """Where the repeat in a text begins: the start of its second time, so that the first is kept.
    None when nothing repeats."""
    words = _words(text)
    return _earliest(_cycle(words), _chain(text), _sequence(words))


def cut_repeat(text: str) -> str | None:
    """What a text that repeats keeps: what comes before the repeat and its first time, without
    the spaces, commas, semicolons, colons and line breaks it ends on. None when nothing repeats."""
    at = repeat_start(text)
    return None if at is None else text[:at].rstrip(_TRAILING)
