"""A reply that repeats itself: where its repeat begins, and what is kept of it.

The cases themselves are in cases/repeats.json, run by test_recorded_cases.py and by the TypeScript
twin. This holds what no case can: the time a long healthy reply takes, since a reply is read
while it is written, and the place the service reads, which no case records.
"""

import json
import time
from pathlib import Path

import pytest

from app.prompting.repeats import repeat_start, repeat_words

CASES = json.loads((Path(__file__).parent / "cases" / "repeats.json").read_text(encoding="utf-8"))["cases"]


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
