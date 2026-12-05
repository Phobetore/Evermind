"""A reply that repeats itself. Some models, once they loop, say the same words again and again up
to their ceiling, or chain clause after clause that opens alike, and every reply after copies them.
Three signs tell it, each set far above what a healthy reply holds, because a false alarm is the
worst outcome: a repeat missed costs no more than it does without this. Once they tell a loop, the
same signs set lower find where it began, since a loop often starts in repeats too short to tell
one alone; the earliest place they find is where the repeat begins. Pure, and the same in the
TypeScript engine (frontend/src/engine/repeats.ts); the recorded cases (tests/cases/repeats.json)
hold both.

The thresholds were measured on real replies, healthy ones and looping ones, and on healthy texts
written to repeat on purpose: prayers, refrains, chants, litanies, tables, lists. A new model that
loops otherwise, or a healthy reply taken for a loop, is settled with new cases there, never by
moving a threshold without replies to measure it on.

Words are runs of letters and digits, an apostrophe between two of them included ("j'ai", "I'm"),
lowercased. A place is an index in the text, in code points here and in UTF-16 units there: the
cases record the text kept, never a place.
"""

import re
import unicodedata

# A cycle: the same 2 to CYCLE_MAX_PERIOD words, CYCLE_DISTINCT of them different at least, said
# again with nothing between, CYCLE_TIMES times in a row or more, the repeats covering CYCLE_WORDS
# words or more. One word, or two in turn, is a laugh, a drum or a chant, not a loop; a line of
# eight words written twenty-five times, or a crowd's cry of three words shouted sixty-six times,
# stays under the words.
CYCLE_MAX_PERIOD = 60
CYCLE_DISTINCT = 3
CYCLE_TIMES = 8
CYCLE_WORDS = 200
# A chain: CHAIN_CLAUSES clauses in a row or more that open on the same two words, CHAIN_WORDS
# words or more in all. An anaphora or a song that adds a line each verse reaches twenty-six.
CHAIN_CLAUSES = 35
CHAIN_WORDS = 200
# A sequence: SEQUENCE_WORDS words, SEQUENCE_DISTINCT of them different at least, said
# SEQUENCE_TIMES times or more anywhere in the text: a chorus between verses counts, so a table
# or a list that says the same eight words on each line needs twenty-five lines to look like a
# loop. A song sung in full says its refrain ten or twelve times, a litany its answer twenty-two.
SEQUENCE_WORDS = 8
SEQUENCE_DISTINCT = 4
SEQUENCE_TIMES = 25
# Where a text that loops began: the same signs, set lower. A loop often starts in a repeat too
# short to tell one alone, such as a chain of fourteen clauses before the cycle that settles it;
# cut where the signs above fire, the text kept would hold that start. Read once the signs above
# tell a loop, they always find a place, the same or an earlier one.
BEGIN_CYCLE_TIMES = 4
BEGIN_CYCLE_WORDS = 40
BEGIN_CHAIN_CLAUSES = 12
BEGIN_CHAIN_WORDS = 80
BEGIN_SEQUENCE_TIMES = 4
# A clause whose first word is one of these is read from its second: "et j'ai regardé" chains with
# "j'ai regardé". Only the first word: "et puis j'ai regardé" opens on "puis j'ai".
LEADING = frozenset({"et", "mais", "ou", "puis", "and", "but", "or", "then", "y", "pero", "o",
                     "luego", "und", "aber", "oder", "dann"})

_WORD = re.compile(r"[^\W_]+(?:['’][^\W_]+)*")
# A clause runs up to one of these marks.
_CLAUSE = re.compile(r"[^,;:.!?…\n*—«»\"]+")
_SPACE = " \t\r\n\N{NO-BREAK SPACE}\N{NARROW NO-BREAK SPACE}"
# What the text kept does not end on.
_TRAILING = _SPACE + ",;:"


def _mark(ch: str) -> bool:
    """A mark or a symbol, such as opens an action, a line, a list item or a sung line: an emoji
    included, with the joiner that binds one and the sign that asks for its picture."""
    kind = unicodedata.category(ch)
    return kind[0] in "PS" or kind == "Cf" or ch == "\N{VARIATION SELECTOR-16}"


def _words(text: str) -> list[tuple[str, int]]:
    return [(m.group(0).lower(), m.start()) for m in _WORD.finditer(text)]


def repeat_words(text: str) -> list[str]:
    """The words the signs read in a text, in order."""
    return [word for word, _ in _words(text)]


def _earliest(*places: int | None) -> int | None:
    found = [at for at in places if at is not None]
    return min(found) if found else None


def _cycle(words: list[tuple[str, int]], times: int, total: int) -> int | None:
    """Where the second time of the earliest cycle said `times` times, its repeats covering `total`
    words, begins. One pass for each period: a run counts the words that are the word a period
    before them."""
    said = [w for w, _ in words]
    found = None
    for period in range(2, CYCLE_MAX_PERIOD + 1):
        needed = max(total, (times - 1) * period)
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


def _clauses(text: str) -> list[tuple[tuple[str, str], int, int]]:
    """Each clause of two words or more, its leading word passed over: its two opening words, its
    count of words and where it begins. A shorter clause is no part of a chain and does not break
    one."""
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
    return clauses


def _chain(clauses: list[tuple[tuple[str, str], int, int]], count: int, total: int) -> int | None:
    """Where the second clause of the earliest chain of `count` clauses and `total` words begins."""
    first = 0
    while first < len(clauses):
        last, words = first, clauses[first][1]
        while last + 1 < len(clauses) and clauses[last + 1][0] == clauses[first][0]:
            last += 1
            words += clauses[last][1]
        if last - first + 1 >= count and words >= total:
            return clauses[first + 1][2]
        first = last + 1
    return None


def _sequence(words: list[tuple[str, int]], count: int) -> int | None:
    """Where the second time of the earliest sequence said `count` times begins. A time that
    overlaps the one counted before is not counted: a crowd that shouts "on veut du pain" five
    times has said "on veut du pain on veut du pain" twice, not four times. The second time is
    the first one after the first all the same, so that a short sentence said again and again is
    kept once."""
    # For each sequence: the times it was counted, where the last one counted is, where its second
    # time is.
    seen: dict[tuple[str, ...], list] = {}
    found = None
    for i in range(len(words) - SEQUENCE_WORDS + 1):
        gram = tuple(w for w, _ in words[i:i + SEQUENCE_WORDS])
        if len(set(gram)) < SEQUENCE_DISTINCT:
            continue
        said = seen.get(gram)
        if said is None:
            seen[gram] = [1, i, None]
            continue
        if said[2] is None:
            said[2] = i
        if i < said[1] + SEQUENCE_WORDS:
            continue
        said[0] += 1
        said[1] = i
        if said[0] == count:
            found = _earliest(found, words[said[2]][1])
    return found


def repeat_start(text: str) -> int | None:
    """Where the repeat in a text that loops begins: the start of its second time, so that the
    first is kept. None when the text does not loop."""
    words = _words(text)
    clauses = _clauses(text)
    loops = (_cycle(words, CYCLE_TIMES, CYCLE_WORDS) is not None
             or _chain(clauses, CHAIN_CLAUSES, CHAIN_WORDS) is not None
             or _sequence(words, SEQUENCE_TIMES) is not None)
    if not loops:
        return None
    return _earliest(_cycle(words, BEGIN_CYCLE_TIMES, BEGIN_CYCLE_WORDS),
                     _chain(clauses, BEGIN_CHAIN_CLAUSES, BEGIN_CHAIN_WORDS),
                     _sequence(words, BEGIN_SEQUENCE_TIMES))


def cut_repeat(text: str) -> str | None:
    """What a text that loops keeps: what comes before the repeat and its first time, without the
    spaces, commas, semicolons, colons and line breaks it ends on, nor the marks left there to
    open the repeat. None when it does not loop."""
    at = repeat_start(text)
    if at is None:
        return None
    word = _WORD.match(text, at).group(0)
    end = at
    while True:
        while end and text[end - 1] in _TRAILING:
            end -= 1
        mark = end
        while mark and _mark(text[mark - 1]):
            mark -= 1
        # Marks right after a word close what it says ("attend.*"): they stay. After a space, they
        # open the second time when the first time opened on them too, and close the first when
        # it did not ("au monde 💕").
        if (mark == end or not mark or text[mark - 1] not in _SPACE
                or text[mark:at] + word not in text[:mark]):
            return text[:end]
        end = mark
