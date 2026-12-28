"""The fake model's switches, which a conversation turns on by saying them: each does what it says
alone, and none undoes another, whether it acts on the replies or on the memory."""

import importlib.util
import json
import sys
import threading
import time
from pathlib import Path

import httpx
import pytest

MOCK = Path(__file__).resolve().parents[2] / "scripts" / "mock_llm.py"
CHAT = "You are Vane in a story told to Alex."
EXTRACT = "You are the memory-keeper of a roleplay between Alex (the player) and Vane."
CONSOLIDATE = ("You are the memory-keeper of a roleplay between Alex and Vane. The list of recorded "
               "facts has grown long and needs consolidating.")
SLOW = 0.5


class Holds:
    """The mock's clock: each wait it is told to make is kept, then made. Whether a request was
    held is read here, and not from how long it took, which a busy machine lengthens."""

    def __init__(self):
        self.made: list[float] = []

    def __getattr__(self, name):
        return getattr(time, name)

    def sleep(self, seconds: float) -> None:
        if seconds > 0:
            self.made.append(seconds)
        time.sleep(seconds)


HOLDS = Holds()


@pytest.fixture(scope="module")
def mock():
    saved = sys.argv
    sys.argv = ["mock_llm.py"]  # its port comes from the command line, which is pytest's here
    try:
        spec = importlib.util.spec_from_file_location("mock_llm_under_test", MOCK)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    finally:
        sys.argv = saved
    module.WORD_DELAY = 0
    module.SLOW_MEMORY_FOR = SLOW
    module.time = HOLDS
    server = module.Server(("127.0.0.1", 0), module.Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_address[1]}/v1/chat/completions"
    server.shutdown()
    server.server_close()


def ask(url: str, system: str, said: str, *, usage: bool = False, ceiling: int | None = None) -> dict:
    """What the mock answered a request whose story says ``said``: its status, words, reasoning,
    how it ended, its count, how long it took and how long the mock was told to wait. ``usage`` asks for its count, as Evermind
    does; ``ceiling``, the max tokens sent. A Condense is given ``said`` as the one fact of the one
    group it merges."""
    began, holds = time.monotonic(), len(HOLDS.made)
    given = (f"FACTS TO CONSOLIDATE:\n\nGROUP 1 (turns 0\u20133):\nF1 t3: {said}" if system == CONSOLIDATE
             else f"(turn 3) {said}")
    body = {"model": "evermind-demo", "stream": True, "messages": [
        {"role": "system", "content": system}, {"role": "user", "content": given}]}
    if usage:
        body["stream_options"] = {"include_usage": True}
    if ceiling is not None:
        body["max_tokens"] = ceiling
    text = reasoning = ""
    finish = counted = None
    # Read as the server does, to its last line: the stream sends no length, and stays open.
    with httpx.stream("POST", url, json=body, timeout=10) as response:
        if response.status_code != 200:
            return {"status": response.status_code, "took": time.monotonic() - began,
                    "held": sum(HOLDS.made[holds:]),
                    "error": json.loads(response.read())["error"]["message"]}
        for line in response.iter_lines():
            if line == "data: [DONE]":
                break
            if not line.startswith("data: "):
                continue
            event = json.loads(line[6:])
            counted = event.get("usage", counted)
            choice = event["choices"][0]
            text += choice["delta"].get("content", "")
            reasoning += choice["delta"].get("reasoning_content", "")
            finish = choice.get("finish_reason") or finish
    took = time.monotonic() - began
    return {"status": 200, "text": text, "reasoning": reasoning, "finish": finish,
            "usage": counted, "took": took, "held": sum(HOLDS.made[holds:]),
            "read": len(system) + len(given)}


def an_ordinary_reply(answer: dict) -> bool:
    return answer["status"] == 200 and len(answer["text"].split()) > 10 and answer["finish"] == "stop"


def counted_as_read(answer: dict) -> bool:
    """The count a server gives when asked: what it read and wrote, a third of their characters."""
    written = len(answer["text"]) + len(answer["reasoning"])
    prompt, completion = answer["read"] // 3, written // 3
    return answer["usage"] == {"prompt_tokens": prompt, "completion_tokens": completion,
                               "total_tokens": prompt + completion}


def facts_of(answer: dict) -> list[str]:
    assert answer["status"] == 200, answer
    return [f["content"] for f in json.loads(answer["text"])["facts"]]


def merged_of(answer: dict) -> list[str]:
    """The facts a Condense's answer merges each group into."""
    assert answer["status"] == 200, answer
    return [fact for group in json.loads(answer["text"])["groups"] for fact in group["facts"]]


def a_quick_memory(answer: dict) -> bool:
    return answer["held"] == 0 and len(facts_of(answer)) == 2


def reasons_only(answer):
    return (answer["status"] == 200 and answer["text"] == "" and bool(answer["reasoning"])
            and answer["finish"] == "length")


def hits_ceiling(answer):
    return answer["status"] == 200 and len(answer["text"].split()) == 6 and answer["finish"] == "length"


def withholds(answer):
    return answer["status"] == 200 and answer["text"] == "" and answer["finish"] == "content_filter"


def acts(answer):
    """One action, as roleplay writes one: between two asterisks, and none inside."""
    text = answer["text"].strip()
    return (an_ordinary_reply(answer) and text.startswith("*") and text.endswith("*")
            and text.count("*") == 2)


LOOP_START = ("*Elle pose la lettre sur la table et regarde un long moment la pluie contre la vitre.* "
              "Vous voulez savoir ce qui s'est passé cette nuit-là ? Je vais vous le dire, mais pas "
              "tout, pas encore. Asseyez-vous d'abord. ")
LOOP_SAID = "Elle nous a appelés. Elle nous a aidés. "


def loops(answer, words: int = 400):
    """Some forty healthy words, then the same two sentences again and again, ``words`` in all,
    until its room runs out."""
    text = answer["text"]
    said = text.removeprefix(LOOP_START)
    return (answer["status"] == 200 and said != text and len(text.split()) == words
            and (LOOP_SAID * 200).startswith(said) and answer["finish"] == "length")


CHAT_SWITCHES = {"MOCK_REASONS_ONLY": reasons_only, "MOCK_HITS_CEILING": hits_ceiling,
                 "MOCK_WITHHOLDS": withholds, "MOCK_ACTS": acts, "MOCK_LOOPS": loops}


def test_a_model_that_loops_says_its_two_sentences_up_to_the_ceiling_it_was_sent(mock):
    for ceiling in (300, 1024):
        answer = ask(mock, CHAT, "MOCK_LOOPS", usage=True, ceiling=ceiling)
        # What it wrote counts as the ceiling, give or take its last word.
        assert ceiling <= answer["usage"]["completion_tokens"] < ceiling + 4
        assert loops(answer, len(answer["text"].split()))
    # The pen loops too.
    assert loops(ask(mock, "You are ghost-writing Alex's next message to Vane.", "MOCK_LOOPS"))


@pytest.mark.parametrize("switch", sorted(CHAT_SWITCHES))
def test_a_switch_of_the_replies_alone_leaves_the_memory_be(mock, switch):
    assert CHAT_SWITCHES[switch](ask(mock, CHAT, switch))
    assert a_quick_memory(ask(mock, EXTRACT, switch))


def test_forgetting_alone_refuses_the_memory_and_leaves_the_replies_be(mock):
    assert ask(mock, EXTRACT, "MOCK_FORGETS")["status"] == 500
    assert ask(mock, CONSOLIDATE, "MOCK_FORGETS")["status"] == 500
    assert an_ordinary_reply(ask(mock, CHAT, "MOCK_FORGETS"))


def test_a_slow_memory_alone_is_slow_and_leaves_the_replies_be(mock):
    extracted = ask(mock, EXTRACT, "MOCK_SLOW_MEMORY")
    assert extracted["took"] >= SLOW
    assert facts_of(extracted) == ["Turn 3 happened (MOCK_SLOW_MEMORY)."]
    assert merged_of(ask(mock, CONSOLIDATE, "MOCK_SLOW_MEMORY")) == ["The whole story so far, in one line."]
    reply = ask(mock, CHAT, "MOCK_SLOW_MEMORY")
    assert an_ordinary_reply(reply) and reply["held"] == 0


def test_a_held_memory_has_the_slow_shape_and_waits_the_seconds_it_names(mock):
    quick = ask(mock, EXTRACT, "MOCK_MEMORY_HELD_0")
    assert quick["held"] == 0
    assert facts_of(quick) == ["Turn 3 happened (MOCK_SLOW_MEMORY)."]
    held = ask(mock, EXTRACT, "MOCK_MEMORY_HELD_1")
    assert held["took"] >= 1 and facts_of(held) == ["Turn 3 happened (MOCK_SLOW_MEMORY)."]
    # The facts it writes say MOCK_SLOW_MEMORY: their merge is slow, unless it names a hold too.
    named = ask(mock, CONSOLIDATE, "Turn 3 happened (MOCK_SLOW_MEMORY). MOCK_MEMORY_HELD_0")
    assert named["held"] == 0 and merged_of(named) == ["The whole story so far, in one line."]
    reply = ask(mock, CHAT, "MOCK_MEMORY_HELD_1")
    assert an_ordinary_reply(reply) and reply["held"] == 0


def test_a_slow_memory_that_forgets_is_refused_after_its_wait(mock):
    refused = ask(mock, EXTRACT, "MOCK_SLOW_MEMORY MOCK_FORGETS")
    assert (refused["status"], refused["took"] >= SLOW) == (500, True)


@pytest.mark.parametrize("switch", sorted(CHAT_SWITCHES))
@pytest.mark.parametrize("memory", ["MOCK_FORGETS", "MOCK_SLOW_MEMORY"])
def test_a_switch_of_the_replies_and_one_of_the_memory_each_do_their_own(mock, switch, memory):
    said = f"{switch} {memory}"
    reply = ask(mock, CHAT, said)
    assert CHAT_SWITCHES[switch](reply) and reply["held"] == 0
    extracted = ask(mock, EXTRACT, said)
    if memory == "MOCK_FORGETS":
        assert extracted["status"] == 500
    else:
        assert extracted["took"] >= SLOW
        assert facts_of(extracted) == ["Turn 3 happened (MOCK_SLOW_MEMORY)."]


def test_a_model_that_thinks_aloud_writes_its_thinking_into_the_reply_first(mock):
    answer = ask(mock, CHAT, "MOCK_INLINE_THOUGHTS_3")
    assert answer["reasoning"] == ""
    thought, _, reply = answer["text"].partition("</think>")
    assert thought.startswith("<think>") and thought.count("Step ") == 3
    assert len(reply.split()) > 10 and answer["finish"] == "stop"


def test_a_model_that_reasons_under_a_ceiling_thinks_through_any_as_low_and_answers_above(mock):
    for ceiling in (400, 600):
        assert reasons_only(ask(mock, CHAT, "MOCK_REASONS_UNDER_600", ceiling=ceiling))
    for ceiling in (601, None):
        answer = ask(mock, CHAT, "MOCK_REASONS_UNDER_600", ceiling=ceiling)
        assert an_ordinary_reply(answer) and answer["reasoning"]


def test_a_count_is_given_only_when_asked_for(mock):
    asked = ask(mock, CHAT, "Hello", usage=True)
    assert an_ordinary_reply(asked) and counted_as_read(asked)
    assert ask(mock, CHAT, "Hello")["usage"] == {"total_tokens": 42}
    thought = ask(mock, CHAT, "MOCK_REASONS_ONLY", usage=True)
    assert thought["usage"]["completion_tokens"] == len(thought["reasoning"]) // 3 > 0


def test_a_server_that_never_counts(mock):
    for usage in (True, False):
        answer = ask(mock, CHAT, "MOCK_NO_USAGE", usage=usage)
        assert an_ordinary_reply(answer) and answer["usage"] is None


def test_a_server_that_refuses_to_be_asked_for_its_count(mock):
    refused = ask(mock, CHAT, "MOCK_REFUSES_USAGE_OPTION", usage=True)
    assert refused["status"] == 400
    assert refused["error"] == "Unrecognized request argument supplied: stream_options"
    assert an_ordinary_reply(ask(mock, CHAT, "MOCK_REFUSES_USAGE_OPTION"))


def test_a_server_that_says_how_much_it_read(mock):
    answer = ask(mock, CHAT, "MOCK_READS_4090", usage=True)
    assert an_ordinary_reply(answer) and answer["usage"]["prompt_tokens"] == 4090
    assert answer["usage"]["total_tokens"] == 4090 + answer["usage"]["completion_tokens"]


def test_a_server_that_refuses_a_prompt_longer_than_it_reads(mock):
    long = ask(mock, CHAT, "MOCK_TOO_LONG_10", usage=True)
    read = ask(mock, CHAT, "MOCK_TOO_LONG_10 MOCK_READS_9000", usage=True)["status"]
    assert long["status"] == 400 and read == 400
    words = ask(mock, CHAT, "MOCK_TOO_LONG_10 MOCK_READS_9500")["error"]
    assert words == ("This model's maximum context length is 10 tokens. However, you requested "
                     "9500 tokens.")
    assert an_ordinary_reply(ask(mock, CHAT, "MOCK_TOO_LONG_100000", usage=True))


def events_of(url: str, said: str) -> list[dict]:
    """Every object of the stream the mock sent, as a server's own; the count is asked for."""
    body = {"model": "evermind-demo-fast", "stream": True, "stream_options": {"include_usage": True},
            "messages": [{"role": "system", "content": CHAT}, {"role": "user", "content": said}]}
    events = []
    # To its last line, as the server reads it: the stream sends no length, and stays open.
    with httpx.stream("POST", url, json=body, timeout=10) as response:
        for line in response.iter_lines():
            if line == "data: [DONE]":
                break
            if line.startswith("data: "):
                events.append(json.loads(line[6:]))
    return events


def test_a_cost_is_said_as_openrouter_says_it(mock):
    # An ordinary call: what OpenRouter charged, and what it paid upstream, inside that charge.
    ordinary = ask(mock, CHAT, "MOCK_COSTS_2100", usage=True)["usage"]
    assert (ordinary["cost"], ordinary["is_byok"]) == (0.0021, False)
    assert ordinary["cost_details"]["upstream_inference_cost"] == 0.0021
    byok = ask(mock, CHAT, "MOCK_BYOK_12300", usage=True)["usage"]
    assert (byok["cost"], byok["is_byok"]) == (0, True)
    assert byok["cost_details"]["upstream_inference_cost"] == 0.0123
    assert "cost" not in ask(mock, CHAT, "Hello", usage=True)["usage"]


def test_a_server_that_says_how_much_it_read_again_from_its_cache(mock):
    usage = ask(mock, CHAT, "MOCK_READS_4090 MOCK_CACHES_75 MOCK_COSTS_2100", usage=True)["usage"]
    assert usage["prompt_tokens_details"] == {"cached_tokens": 3067}
    assert (usage["prompt_tokens"], usage["cost"]) == (4090, 0.0021)
    nothing = ask(mock, CHAT, "MOCK_READS_4090 MOCK_CACHES_0", usage=True)["usage"]
    assert nothing["prompt_tokens_details"] == {"cached_tokens": 0}
    # Said by no switch, a count says nothing of a cache; and no count, nothing at all.
    silent = ask(mock, CHAT, "MOCK_READS_4090", usage=True)["usage"]
    assert "prompt_tokens_details" not in silent
    assert ask(mock, CHAT, "MOCK_CACHES_75")["usage"] == {"total_tokens": 42}
    assert ask(mock, CHAT, "MOCK_NO_USAGE MOCK_CACHES_75", usage=True)["usage"] is None


def test_each_piece_names_its_generation_and_the_model_asked(mock):
    first, second = events_of(mock, "Hello"), events_of(mock, "Hello")
    for events in (first, second):
        assert len(events) > 2
        assert {e["id"] for e in events} == {events[0]["id"]}
        assert events[0]["id"].startswith("gen-mock-")
        assert {e["model"] for e in events} == {"evermind-demo-fast"}
    assert first[0]["id"] != second[0]["id"]


def test_a_pass_gives_each_fact_the_newest_turn_it_read_and_not_a_facts_turn(mock):
    # The facts are written as the server writes them, and only the turns under NEWEST TURNS are
    # read: not a turn the summary or a fact names above them, in whatever words.
    said = ("STORY SO FAR:\nAlex lent Vane a coin (turn 40).\n\n"
            "FACTS ALREADY RECORDED:\nF1 t40: Vane owes Alex a coin.\n\n"
            "NEWEST TURNS:\nAlex (turn 5): Hello.\n\nVane (turn 6): Hi.")
    answer = ask(mock, EXTRACT, said)
    reply = json.loads(answer["text"])
    assert [fact["turn"] for fact in reply["facts"]] == [6, 6]
    assert reply["summary"].endswith("Read to turn 6.")


def test_a_pass_told_to_correct_corrects_the_first_fact_it_is_given_and_only_then(mock):
    said = ("FACTS ALREADY RECORDED:\nF1 t2: Vane distrusts Alex.\nF2 t2: The door is shut.\n\n"
            "NEWEST TURNS:\nAlex (turn 3): MOCK_CORRECTS\n\nVane (turn 4): Fine.")
    reply = json.loads(ask(mock, EXTRACT, said)["text"])
    [correction] = reply["updated_facts"]
    assert correction["replaces"] == "F1" and correction["content"].endswith(" trusts the player now.")
    plain = json.loads(ask(mock, EXTRACT, said.replace("MOCK_CORRECTS", "Hello."))["text"])
    assert "updated_facts" not in plain


def continued(url: str, reply: str, said: str) -> str:
    """What the mock writes when asked to go on with ``reply``, in a story that says ``said``."""
    body = {"model": "evermind-demo", "stream": True, "messages": [
        {"role": "system", "content": CHAT}, {"role": "user", "content": f"(turn 3) {said}"},
        {"role": "assistant", "content": reply},
        {"role": "user", "content": "[Your previous reply was cut off. Write only what comes next.]"}]}
    text = ""
    with httpx.stream("POST", url, json=body, timeout=10) as response:
        for line in response.iter_lines():
            if line == "data: [DONE]":
                break
            if line.startswith("data: "):
                text += json.loads(line[6:])["choices"][0]["delta"].get("content", "")
    return text


def test_a_continuation_that_echoes_says_the_end_of_its_reply_again_first(mock):
    reply = "She counts the coins. Then she smiles, like a man who counts his savings"
    starts = [continued(mock, reply, "MOCK_ECHOES") for _ in range(4)]
    quoted = [text.startswith('"') for text in starts]
    assert sorted(quoted) == [False, False, True, True]
    sentence = "Then she smiles, like a man who counts his savings"
    whole = [text.lstrip('"').startswith(sentence) for text in starts]
    assert sorted(whole) == [False, False, True, True]
    for text in starts:
        echo = text.lstrip('"')
        # Its last four to eight words, or its whole last sentence.
        assert any(echo.startswith(" ".join(reply.split()[-n:]) + " ") for n in range(4, 9)) or \
            echo.startswith(sentence + " ")
        assert len(text.split()) > 10
    # Without the switch, or on a request that goes on with nothing, no echo.
    assert not continued(mock, reply, "Hello").lstrip('"').startswith(sentence[:10])
    assert not ask(mock, CHAT, "MOCK_ECHOES")["text"].startswith('"')


def test_a_continuation_that_echoes_goes_on_with_another_reply_than_the_one_it_continues(mock):
    # A reply cut six words in, as its ceiling cuts it: what follows the echo is never its own start.
    cut = "*Vane watches you for a moment,"
    for _ in range(6):
        text = continued(mock, cut, "MOCK_ECHOES")
        assert "weighing something" not in text and len(text.split()) > 10, text
    # Nor a reply it already holds whole, as two continues in a row would.
    held = ("*A short laugh, entirely without warmth.* Really. *Then, quieter:* Fine. I will follow you"
            " in this. But the first time it goes wrong, you are the one explaining it. *Vane watches"
            " you for a moment, weighing something.* Now that is an interesting way to put it. *A"
            " pause.* Go on. I would rather hear the rest before I decide.")
    for _ in range(6):
        text = continued(mock, held, "MOCK_ECHOES")
        assert "weighing something" not in text and "short laugh" not in text, text
        assert len(text.split()) > 10, text


def test_a_continuation_goes_on_with_an_action_in_each_of_the_ways_a_model_does(mock):
    reply = "*She walks to the door and"
    gone_on = "opens it slowly, one hand on the latch."
    for how, start in (("AGAIN", f"*{gone_on}* \""), ("CLOSED", f"* {gone_on} \""),
                       ("UNMARKED", f"{gone_on} \"")):
        text = continued(mock, reply, f"MOCK_GOES_ON_{how}")
        assert text.startswith(start) and "*She steps aside.*" in text, text
    # Only a continuation: any other ask gets a reply.
    assert gone_on not in ask(mock, CHAT, "MOCK_GOES_ON_AGAIN")["text"]


def test_a_card_with_a_stray_quote_holds_it_inside_an_alternate_opening_and_goes_on(mock):
    system = "You are a card-writer."
    text = ask(mock, system, "MOCK_STRAY_QUOTE")["text"]
    whole = ask(mock, system, "an ordinary card")["text"]
    assert json.loads(whole)["alternate_greetings"]
    with pytest.raises(json.JSONDecodeError):
        json.loads(text)
    opening = text.index('"alternate_greetings"')
    # A straight quote opens a line of dialogue in the opening, and closes before a comma.
    assert '* "' in text[opening:] and '", ' in text[opening:text.index('"example_dialogues"')]
    assert text.index('"example_dialogues"') > opening and '"tags"' in text[opening:]
