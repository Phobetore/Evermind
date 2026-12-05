"""A reply that repeats itself: where its repeat begins, and what is kept of it.

The cases themselves are in cases/repeats.json, run by test_recorded_cases.py and by the TypeScript
twin. This holds what no case can: the time a long healthy reply takes, since a reply is read
while it is written, the place the service reads, which no case records, and how often a story
sent to a model is read for its loops.
"""

import json
import time
from pathlib import Path

import pytest

from app.prompting import engine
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
