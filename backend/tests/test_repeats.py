"""A reply that repeats itself: where its repeat begins, and what is kept of it.

The cases themselves are in cases/repeats.json, run by test_recorded_cases.py and by the TypeScript
twin. This holds what no case can: the time a long healthy reply takes, since a reply is read
while it is written, the place the service reads, which no case records, how often a story sent
to a model is read for its loops, and the tables of Unicode 15.1 both engines read it by.

From backend/, under a Python whose Unicode is 15.1 (3.13), ``python -m tests.test_repeats``
writes those tables, app/prompting/unicode_classes.py and its TypeScript twin.
"""

import json
import sys
import time
import unicodedata
from pathlib import Path

import pytest

from app.prompting import engine, unicode_classes
from app.prompting.repeats import repeat_start, repeat_words

CASES = json.loads((Path(__file__).parent / "cases" / "repeats.json").read_text(encoding="utf-8"))["cases"]

BACKEND = Path(__file__).resolve().parents[1]
PYTHON_TABLES = BACKEND / "app" / "prompting" / "unicode_classes.py"
TYPESCRIPT_TABLES = BACKEND.parent / "frontend" / "src" / "engine" / "unicodeClasses.ts"
UNICODE = "15.1.0"
# Each table: the general categories it holds, and what it is.
TABLES = {
    "LETTERS_AND_NUMBERS": (("L", "N"), "Letters and numbers (L, N): what words are made of."),
    "MARKS_AND_SYMBOLS": (("P", "S", "Cf"), ("Punctuation, symbols and format characters"
                                             " (P, S, Cf): an emoji and its joiner included.")),
    "CLOSING_MARKS": (("Pe", "Pf"), "Closing brackets and quotes (Pe, Pf)."),
}
ABOUT = """What Unicode 15.1 calls a letter or a number, a punctuation mark, a symbol or a format
character, and a closing mark: what the repeat detector reads a reply by. Both engines
read these tables rather than their runtime's Unicode, older or newer, so that they read
a reply alike: a character Unicode assigned after 15.1 is none of these in either.

Code points in hexadecimal, a range written first-last. Never written by hand:
{command}, run from backend/ under a Python whose Unicode is 15.1, writes
this file and its {twin} twin, {path}."""


def unicode_tables() -> dict[str, list[tuple[int, int]]]:
    """Each table as this Python's Unicode has it: its ranges of code points."""
    tables: dict[str, list[tuple[int, int]]] = {name: [] for name in TABLES}
    for point in range(sys.maxunicode + 1):
        kind = unicodedata.category(chr(point))
        for name, (kinds, _) in TABLES.items():
            if kind in kinds or kind[0] in kinds:
                spans = tables[name]
                if spans and spans[-1][1] == point - 1:
                    spans[-1] = (spans[-1][0], point)
                else:
                    spans.append((point, point))
    return tables


def written_tables() -> dict[str, list[tuple[int, int]]]:
    """Each table as unicode_classes.py writes it."""
    def spans(table: str) -> list[tuple[int, int]]:
        bounds = [span.split("-") for span in table.split()]
        return [(int(bound[0], 16), int(bound[-1], 16)) for bound in bounds]
    return {name: spans(getattr(unicode_classes, name)) for name in TABLES}


def table_text(spans: list[tuple[int, int]]) -> str:
    lines = [""]
    for first, last in spans:
        span = f"{first:x}" if first == last else f"{first:x}-{last:x}"
        if lines[-1] and len(lines[-1]) + 1 + len(span) > 96:
            lines.append(span)
        else:
            lines[-1] = f"{lines[-1]} {span}".lstrip()
    return "\n".join(lines)


def python_text(tables: dict[str, list[tuple[int, int]]]) -> str:
    about = ABOUT.format(twin="TypeScript", path="frontend/src/engine/unicodeClasses.ts",
                         command="``python -m tests.test_repeats``")
    return f'"""{about}\n"""\n' + "".join(
        f'\n# {says}\n{name} = """\n{table_text(tables[name])}\n"""\n'
        for name, (_, says) in TABLES.items())


def typescript_text(tables: dict[str, list[tuple[int, int]]]) -> str:
    about = ABOUT.format(twin="Python", path="backend/app/prompting/unicode_classes.py",
                         command="`python -m tests.test_repeats`")
    return "".join(f"// {line}".rstrip() + "\n" for line in about.split("\n")) + "".join(
        f"\n// {says}\nexport const {name} = `\n{table_text(tables[name])}\n`;\n"
        for name, (_, says) in TABLES.items())


def test_both_engines_read_the_same_tables():
    # Read as Python and as TypeScript write them from the tables Python reads: a table changed in
    # one file and not in the other fails here, whatever Unicode this Python knows.
    tables = written_tables()
    assert PYTHON_TABLES.read_text(encoding="utf-8") == python_text(tables)
    assert TYPESCRIPT_TABLES.read_text(encoding="utf-8") == typescript_text(tables)


@pytest.mark.skipif(unicodedata.unidata_version != UNICODE, reason="the tables are Unicode 15.1's")
def test_the_tables_are_unicode_15_1():
    assert written_tables() == unicode_tables()


def case(name):
    return next(c for c in CASES if c["name"] == name)


def test_six_thousand_healthy_words_are_read_in_under_two_hundred_milliseconds():
    text = case("a healthy text of six thousand words")["input"]["text"]
    assert len(text.split()) >= 6000
    took = []
    for _ in range(3):
        start = time.perf_counter()
        found = repeat_start(text)
        took.append(time.perf_counter() - start)
        assert found is None
    # The best of three: what the reading costs, not what a busy machine adds to it.
    assert min(took) < 0.2


@pytest.mark.parametrize("recorded", [c for c in CASES if c["fn"] == "cut_repeat"], ids=lambda c: c["name"])
def test_the_place_found_is_where_the_kept_text_ends(recorded):
    text, kept = recorded["input"]["text"], recorded["expected"]
    at = repeat_start(text)
    assert (at is None) == (kept is None)
    if at is not None:
        # What lies between is only what the kept text does not end on: no word of the repeat, a
        # list's number at most.
        assert text[:at].startswith(kept)
        assert all(word.isdigit() for word in repeat_words(text[len(kept):at]))


def test_a_story_built_twice_reads_each_reply_of_it_once(monkeypatch):
    # Every turn of the window is read at each build, twice a build, and a turn builds two or three
    # times: each reply of a long story, read again each time, would cost about a second a build.
    read = []

    def counted(cut):
        def reading(text):
            read.append(text)
            return cut(text)
        return reading

    monkeypatch.setattr(engine, "cut_before_repeat", counted(engine.cut_before_repeat))
    monkeypatch.setattr(engine, "cut_repeat", counted(engine.cut_repeat))
    engine._cut_to_send.cache_clear()
    replies = [f"*She answers the question number {n}.* It is the {n}th answer of the night." for n in range(100)]
    messages = []
    for n, reply in enumerate(replies):
        messages.append({"role": "user", "variants": [f"Question {n}?"], "position": 2 * n})
        messages.append({"role": "assistant", "variants": [reply], "position": 2 * n + 1})
    for _ in range(2):
        built = engine.build_chat_payload(character={"name": "Ana"}, persona={"name": "Alex"},
                                          conversation={}, messages=messages,
                                          connection={"context_size": 100_000})
        assert built.stats["messages_included"] == 200
    assert sorted(read) == sorted(replies)


def test_what_is_sent_is_kept_for_the_texts_read_last_only(monkeypatch):
    # A server runs for days: what each reply it ever sent became is kept for the 1024 texts read
    # last, a long window and then some, and the one read longest ago is read again.
    read = []
    cut = engine.cut_before_repeat

    def counted(text):
        read.append(text)
        return cut(text)

    monkeypatch.setattr(engine, "cut_before_repeat", counted)
    engine._cut_to_send.cache_clear()
    texts = [f"*She answers the question number {n}.*" for n in range(1025)]
    for text in texts[:1024]:
        engine.sent_text({"role": "assistant"}, text)
    read.clear()
    # Read again, the first becomes the one read last, and the second the one read longest ago.
    engine.sent_text({"role": "assistant"}, texts[0])
    assert read == []
    engine.sent_text({"role": "assistant"}, texts[1024])
    for text in (texts[0], texts[1], texts[1023]):
        engine.sent_text({"role": "assistant"}, text)
    assert read == [texts[1024], texts[1]]
    assert engine._cut_to_send.cache_info().currsize == 1024


if __name__ == "__main__":
    if unicodedata.unidata_version != UNICODE:
        sys.exit(f"this Python knows Unicode {unicodedata.unidata_version}, the tables are"
                 f" {UNICODE}'s")
    tables = unicode_tables()
    # Bytes keep LF on Windows, as the repository holds them.
    PYTHON_TABLES.write_bytes(python_text(tables).encode("utf-8"))
    TYPESCRIPT_TABLES.write_bytes(typescript_text(tables).encode("utf-8"))
