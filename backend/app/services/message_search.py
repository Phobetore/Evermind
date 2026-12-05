"""What a search of the conversations finds in a message, and what the list shows of it.

The rule is the cards' (`card_text.fold`): words in one piece, whatever their case and their accents.
There is no index: every message of a base may be read for a word found nowhere, so a message is
folded only when a quick look says it may hold the words. Folding them all would take about a second
on 10,000 messages of 2,000 characters.
"""

import functools
import re
import sys
import unicodedata
from bisect import bisect_right
from collections.abc import Callable
from itertools import accumulate

from .card_text import binds, fold

EXCERPT_LENGTH = 160  # three or four lines under a conversation's title, on a phone

# The ligatures `fold` spells, by what it spells them.
_LIGATURES = {"oe": "œ", "ae": "æ"}
# Where a line may be cut: not at a no-break space.
_CUT_AT = (" ", "\n")
_WORD = 30  # the furthest a cut moves to a space, past which the run is no word to keep whole
# Runs of spaces, tabs and line breaks, but not the no-break spaces French puts before ":".
_SPACES = re.compile(r"[^\S\u00a0\u202f]+")
_ZWJ = "\u200d"


@functools.cache
def _marks() -> str:
    """Any number of combining marks, those `fold` takes off, as a regular expression: built once,
    from the Unicode this Python knows."""
    ranges: list[list[int]] = []
    for point in range(sys.maxunicode + 1):
        if unicodedata.category(chr(point))[0] != "M":
            continue
        if ranges and ranges[-1][1] == point - 1:
            ranges[-1][1] = point
        else:
            ranges.append([point, point])

    def among(chosen: list[list[int]]) -> str:
        return "[" + "".join(f"\\U{low:08x}-\\U{high:08x}" for low, high in chosen) + "]"
    # Apart: a class of the first plane alone is looked up at once, one beyond it range by range,
    # which only a character beyond it reaches.
    first = [r for r in ranges if r[0] <= 0xFFFF]
    beyond = [r for r in ranges if r[0] > 0xFFFF]
    return f"(?:{among(first)}|(?=[\\U00010000-\\U0010ffff]){among(beyond)})*"


def _loose(needle: str) -> re.Pattern:
    """A pattern found wherever `needle`, folded, is in the folded text, and perhaps elsewhere: it is
    read in the text decomposed and lowered, before `fold` takes the marks off and spells œ, æ and ß.
    So marks may stand between its letters, œ and æ where it has oe and ae, and ß in a run of s. At
    its ends, half of a ligature may give its first e, or its last o or a."""
    marks = _marks()
    out = []
    i, n = 0, len(needle)
    while i < n:
        c = needle[i]
        if c == "s":
            run = len(needle[i:]) - len(needle[i:].lstrip("s"))
            # Each ß gives two of them, but one at an end may give only one.
            out.append(f"(?:[sß]{marks}){{{(run + 1) // 2},{run}}}")
            i += run
        elif needle[i:i + 2] in _LIGATURES:
            out.append(f"(?:{c}{marks}e|{_LIGATURES[needle[i:i + 2]]}){marks}")
            i += 2
        else:
            if i == 0 and c == "e":
                out.append("[eœæ]")
            elif i == n - 1 and c in "oa":
                out.append(f"[{c}{_LIGATURES[c + 'e']}]")
            else:
                out.append(re.escape(c))
            out.append(marks)
            i += 1
    return re.compile("".join(out))


def holder(words: str) -> Callable[[str], bool]:
    """Whether a text holds `words` in one piece, as `fold` reads both: `fold(words) in fold(text)`.
    Words that fold to nothing find nothing, as for the cards."""
    needle = fold(words)
    if not needle:
        return lambda text: False
    loose = _loose(needle)

    def holds(text: str) -> bool:
        if text.isascii():  # folded, it is only lowered
            return needle in text.lower()
        decomposed = unicodedata.normalize("NFKD", text).lower()
        # The needle has no mark and no ligature: found here, it is in the folded text too.
        return needle in decomposed or (loose.search(decomposed) is not None and needle in fold(text))
    return holds


@functools.lru_cache(maxsize=4096)
def _folded_alone(c: str) -> str:
    return fold(c)


def _parts(text: str, at: int) -> bool:
    """Whether cutting `text` at `at` would part a character: a letter from its accent, the halves of
    a flag, what a zero-width joiner joins."""
    if at <= 0 or at >= len(text):
        return False
    if binds(text[at]) or text[at - 1] == _ZWJ:
        return True
    indicators = 0
    while indicators < at and 0x1F1E6 <= ord(text[at - 1 - indicators]) <= 0x1F1FF:
        indicators += 1
    return indicators % 2 == 1 and 0x1F1E6 <= ord(text[at]) <= 0x1F1FF


def excerpt(text: str, words: str) -> str:
    """What the list shows of a message found: the words around the first place it holds `words`,
    at most 160 characters, cut between words where it can and never inside a character, with "…"
    where it was cut; on one line, without the asterisks of actions. Where the text folds otherwise
    one character at a time than whole (a Greek final sigma), its start."""
    needle = fold(words)
    # Each character folded alone, so that a place in the folded text is a place in the text.
    pieces = [c.lower() if c.isascii() else _folded_alone(c) for c in text]
    starts = list(accumulate((len(piece) for piece in pieces), initial=0))
    at = "".join(pieces).find(needle) if needle else -1
    begin = end = 0
    if at >= 0:
        begin = bisect_right(starts, at) - 1
        end = bisect_right(starts, at + len(needle) - 1)
        while _parts(text, end):
            end += 1

    n = len(text)
    low, high = 0, n
    if n > EXCERPT_LENGTH:
        room = EXCERPT_LENGTH - (end - begin)
        # The words in the middle, as far as the text's ends allow; longer than the excerpt, their start.
        low = min(max(0, begin - room // 2), n - EXCERPT_LENGTH) if room > 0 else begin
        high = low + EXCERPT_LENGTH
        # At a space near each cut rather than inside a word; past a run with none, inside it.
        if low > 0:
            spaces = [i for i in (text.find(c, low, min(begin, low + _WORD)) for c in _CUT_AT) if i >= 0]
            if spaces:
                low = min(spaces) + 1
            while _parts(text, low):
                low += 1
        if high < n:
            floor = max(high - _WORD, low + 1, end if end < high else 0)
            space = max(text.rfind(c, floor, high) for c in _CUT_AT)
            if space >= 0:
                high = space
            while high > low and _parts(text, high):
                high -= 1
    shown = _SPACES.sub(" ", text[low:high].replace("*", "")).strip()
    return ("…" if low > 0 else "") + shown + ("…" if high < n else "")
