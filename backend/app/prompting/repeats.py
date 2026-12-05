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

What is a letter or a digit, a mark or a symbol, and a closing mark is what Unicode 15.1 says,
written out in unicode_classes.py for both engines, never what the runtime's Unicode says: Python
3.13 knows 15.1, Python 3.14 and Node 22 know 16.0, and a browser may know any. A character
assigned after 15.1 is neither a letter nor a mark in either engine. 15.1 is the version the cases
were written under, and every letter of it is lowercased alike by Python 3.13 and Node 22.
"""

import re

from .unicode_classes import CLOSING_MARKS, LETTERS_AND_NUMBERS, MARKS_AND_SYMBOLS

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


def _class(table: str) -> str:
    """A table of unicode_classes.py as the inside of a regular expression's class."""
    return "".join("-".join(f"\\U{int(point, 16):08x}" for point in span.split("-"))
                   for span in table.split())


_LETTER = _class(LETTERS_AND_NUMBERS)
_WORD = re.compile(f"[{_LETTER}]+(?:['’][{_LETTER}]+)*")
# A mark or a symbol, such as opens an action, a line, a list item or a sung line: an emoji
# included, with the joiner that binds one and the sign that asks for its picture.
_MARK = re.compile(f"[{_class(MARKS_AND_SYMBOLS)}\N{VARIATION SELECTOR-16}]")
# A sentence end, or a mark that closes what comes before it: a bracket, a closing quote.
_CLOSING = re.compile(f"[.!?…{_class(CLOSING_MARKS)}]")
# A clause runs up to one of these marks.
_CLAUSE = re.compile(r"[^,;:.!?…\n*—«»\"]+")
_SPACE = " \t\r\n\N{NO-BREAK SPACE}\N{NARROW NO-BREAK SPACE}"
# What the text kept does not end on.
_TRAILING = _SPACE + ",;:"
# What the text sent back to a model ends on: a sentence end, an asterisk or a guillemet that
# closes, followed by a space or by the end of the text.
_SENTENCE_END = re.compile(r"[.!?…*»](?=\s|$)")


def _mark(ch: str) -> bool:
    return _MARK.fullmatch(ch) is not None


def _closes(ch: str) -> bool:
    return _CLOSING.fullmatch(ch) is not None


def _list_number(text: str, end: int) -> int | None:
    """Where the number that opens a line of a list ("2." or "2)") begins, when the text before
    `end` ends on one; None otherwise."""
    start = end - 1
    if start < 1 or text[start] not in ".)":
        return None
    while start and text[start - 1] in "0123456789":
        start -= 1
    if start == end - 1 or not start or text[start - 1] != "\n":
        return None
    return start


def _begins_line(text: str, at: int) -> bool:
    """Whether only spaces, marks and digits stand between the start of its line and `at`: what
    opens a line, such as a list's number, a bullet or a quote's mark."""
    while at and text[at - 1] != "\n" and (text[at - 1] in _SPACE or _mark(text[at - 1])
                                           or text[at - 1] in "0123456789"):
        at -= 1
    return not at or text[at - 1] == "\n"


def _words(text: str) -> list[tuple[str, int]]:
    return [(m.group(0).lower(), m.start()) for m in _WORD.finditer(text)]


def repeat_words(text: str) -> list[str]:
    """The words the signs read in a text, in order."""
    return [word for word, _ in _words(text)]


# Where a repeat's second time begins, and where its first time does.
Place = tuple[int, int]


def _earliest(*places: Place | None) -> Place | None:
    """The place whose second time comes first."""
    found = None
    for place in places:
        if place is not None and (found is None or place[0] < found[0]):
            found = place
    return found


def _cycle(words: list[tuple[str, int]], times: int, total: int) -> Place | None:
    """Where the second time of the earliest cycle said `times` times, its repeats covering `total`
    words, begins, and where its first time does. One pass for each period: a run counts the words
    that are the word a period before them."""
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
                found = _earliest(found, (words[first + period][1], words[first][1]))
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


def _chain(clauses: list[tuple[tuple[str, str], int, int]], count: int, total: int) -> Place | None:
    """Where the second clause of the earliest chain of `count` clauses and `total` words begins,
    and where its first does."""
    first = 0
    while first < len(clauses):
        last, words = first, clauses[first][1]
        while last + 1 < len(clauses) and clauses[last + 1][0] == clauses[first][0]:
            last += 1
            words += clauses[last][1]
        if last - first + 1 >= count and words >= total:
            return clauses[first + 1][2], clauses[first][2]
        first = last + 1
    return None


def _sequence(words: list[tuple[str, int]], count: int) -> Place | None:
    """Where the second time of the earliest sequence said `count` times begins, and where its
    first time does. A time that overlaps the one counted before is not counted: a crowd that
    shouts "on veut du pain" five times has said "on veut du pain on veut du pain" twice, not four
    times. The second time is the first one after the first all the same, so that a short sentence
    said again and again is kept once."""
    # For each sequence: the times it was counted, where the last one counted is, where its second
    # time is, where its first time is.
    seen: dict[tuple[str, ...], list] = {}
    found = None
    for i in range(len(words) - SEQUENCE_WORDS + 1):
        gram = tuple(w for w, _ in words[i:i + SEQUENCE_WORDS])
        if len(set(gram)) < SEQUENCE_DISTINCT:
            continue
        said = seen.get(gram)
        if said is None:
            seen[gram] = [1, i, None, i]
            continue
        if said[2] is None:
            said[2] = i
        if i < said[1] + SEQUENCE_WORDS:
            continue
        said[0] += 1
        said[1] = i
        if said[0] == count:
            found = _earliest(found, (words[said[2]][1], words[said[3]][1]))
    return found


def _begun(text: str) -> tuple[Place | None, Place | None, Place | None] | None:
    """The places the lower signs find in a text that loops: the cycle's, the chain's and the
    sequence's, None for a sign that finds none. None when the text does not loop."""
    words = _words(text)
    clauses = _clauses(text)
    loops = (_cycle(words, CYCLE_TIMES, CYCLE_WORDS) is not None
             or _chain(clauses, CHAIN_CLAUSES, CHAIN_WORDS) is not None
             or _sequence(words, SEQUENCE_TIMES) is not None)
    if not loops:
        return None
    return (_cycle(words, BEGIN_CYCLE_TIMES, BEGIN_CYCLE_WORDS),
            _chain(clauses, BEGIN_CHAIN_CLAUSES, BEGIN_CHAIN_WORDS),
            _sequence(words, BEGIN_SEQUENCE_TIMES))


def _place(text: str) -> Place | None:
    """Where the repeat in a text that loops begins, its second time, and where its first time
    does. None when the text does not loop."""
    begun = _begun(text)
    return None if begun is None else _earliest(*begun)


def repeat_start(text: str) -> int | None:
    """Where the repeat in a text that loops begins: the start of its second time, so that the
    first is kept. None when the text does not loop."""
    place = _place(text)
    return None if place is None else place[0]


def cut_repeat(text: str) -> str | None:
    """What a text that loops keeps: what comes before the repeat and its first time, without the
    spaces, commas, semicolons, colons and line breaks it ends on, nor the marks or the list's
    number left there to open the repeat. None when it does not loop."""
    place = _place(text)
    if place is None:
        return None
    at, first = place
    end = at
    while True:
        while end and text[end - 1] in _TRAILING:
            end -= 1
        # A list's number opens the line it begins ("\n2. "), whatever opened the first time.
        number = _list_number(text, end)
        if number is not None:
            end = number
            continue
        mark = end
        while mark and _mark(text[mark - 1]):
            mark -= 1
        # Marks right after a word close what it says ("attend.*"): they stay. After a space, they
        # open the second time when the same stands just before the first time ("- ", "* "), and
        # close the first otherwise ("au monde 💕"). A sentence end or a closing mark closes it
        # all the same ("parti ?", "là-bas. »"), unless it begins a line or holds to the word
        # after it ("\n2) … il", "»Ich").
        if (mark == end or not mark or text[mark - 1] not in _SPACE
                or not text.endswith(text[mark:at], 0, first)
                or (end != at and not _begins_line(text, mark) and any(_closes(ch) for ch in text[mark:end]))):
            return text[:end]
        end = mark


def cut_before_repeat(text: str) -> str | None:
    """What a model is sent back of a text that loops: what comes before its repeat, the first time
    left out too, back to the last sentence end before it, since a model sent even one time of its
    loop goes on with it. The repeat is the one the text kept is cut on, and begins at its first
    time: the earliest first time of the signs that place it, as a chain's first clause opens on
    "et" a word before a cycle does, and of a cycle whose first time holds that place. Another
    sign's first time is not the loop's: a sentence said again after a loop would have the whole
    text left out, and the loop sent once in its place. A sentence end that opens a line, a list's
    number or an ellipsis, ends nothing. With no sentence end before, what comes before the first
    time, without what it would end on: the spaces, commas, semicolons, colons and line breaks,
    what opens its line, and the marks after a space that open the first time. "" when the loop
    begins with the text; None when it does not loop."""
    begun = _begun(text)
    if begun is None:
        return None
    cycle = begun[0]
    at = _earliest(*begun)[0]
    starts = [first for second, first in filter(None, begun) if second == at]
    # A cycle's times follow one another with nothing between, so once its first time has begun,
    # so has the loop: a line a paragraph says twice places the repeat inside the paragraph's
    # first time, and the paragraph's start is where the loop began.
    if cycle is not None and cycle[1] <= at:
        starts.append(cycle[1])
    start = min(starts)
    end = 0
    for found in _SENTENCE_END.finditer(text):
        if found.end() > start:
            break
        if not _begins_line(text, found.start()):
            end = found.end()
    if end:
        return text[:end]
    end = start
    while end:
        if text[end - 1] in _TRAILING:
            end -= 1
            continue
        # A list's number, a bullet or a quote's mark that opens the line opens the first time.
        if _begins_line(text, end):
            end = text.rfind("\n", 0, end) + 1
            continue
        # As for the text kept: marks right after a word close what it says, and so does a closing
        # mark after a space ("« non »"); other marks after a space open the first time.
        mark = end
        while mark and _mark(text[mark - 1]):
            mark -= 1
        if mark == end or text[mark - 1] not in _SPACE or any(_closes(ch) for ch in text[mark:end]):
            return text[:end]
        end = mark
    return ""
