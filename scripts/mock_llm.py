"""Tiny OpenAI-compatible mock LLM server for trying Evermind without a real model.

    python scripts/mock_llm.py [port]

Then add a connection in Evermind: OpenAI-compatible, http://localhost:5599/v1,
model "evermind-demo". It streams a canned roleplay-style reply that echoes
context, so you can validate the whole pipeline (streaming, swipes, summary).
"""

import itertools
import json
import os
import random
import re
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 5599
# Seconds between words. The end-to-end suite sets its own, a little over the
# default: nearly all of its tests only need a reply to exist, and wait for it
# in their setup.
WORD_DELAY = float(os.environ.get("EVERMIND_MOCK_DELAY", "0.045"))
# Seconds between words in a conversation that says SLOWLY: a fixed pace, as slow enough depends on
# how long a browser takes to close one page and open another.
SLOW_WORD_DELAY = 0.6
# Seconds a conversation that says MOCK_FAILS waits before the model refuses, which
# gives a test a turn it can watch before it fails.
FAIL_AFTER = 2.0
# Seconds a conversation that says MOCK_QUIET waits before its first word, as a local
# model does on a long prompt.
QUIET_FOR = 8.0
# Words a conversation that says MOCK_FAILS_MIDWAY gets before the connection is cut.
MIDWAY_AFTER = 4
# Seconds a memory request (a pass or a consolidation) waits before it answers, in a conversation
# that says MOCK_SLOW_MEMORY: long enough to leave the page and have another conversation answered.
SLOW_MEMORY_FOR = 12.0
# Pieces of reasoning a card request that says MOCK_THINKS or MOCK_ONLY_THINKS gets before its
# answer, sent apart from it as servers that show a model's reasoning do; a reply too, in a
# conversation that says MOCK_THINKS. MOCK_THINKS_<n> makes it n pieces, one a word's time apart.
THOUGHTS = 40
# Words a reply in a conversation that says MOCK_HITS_CEILING gets before its room runs out.
CEILING_AFTER = 6
# A reply, a continuation or a pen in a conversation that says MOCK_LOOPS: some forty healthy words,
# then the same two sentences again and again up to the ceiling it was sent, as a model that loops
# writes them, or LOOP_WORDS words in all when it was sent none.
LOOP_START = ("*Elle pose la lettre sur la table et regarde un long moment la pluie contre la vitre.* "
              "Vous voulez savoir ce qui s'est passé cette nuit-là ? Je vais vous le dire, mais pas "
              "tout, pas encore. Asseyez-vous d'abord.")
LOOP_SAID = "Elle nous a appelés. Elle nous a aidés."
LOOP_WORDS = 400

# The list of models the add flow is tried on, under the addresses /many/, /slow/ and /locked/:
# OpenRouter's shape, as large as its list was on 14 November 2026 (made up, never copied).
CATALOG = Path(__file__).resolve().parent.parent / "backend/tests/fixtures/catalog/openrouter_471.json"
# The day the list's dates are counted from (REFERENCE in make_openrouter_471.py): served moved to
# today, so that a model "new" there is new whatever day the suite runs.
CATALOG_REFERENCE = 1794614400
# Seconds /slow/ takes over its list: time for a test to give up on it.
SLOW_LIST_FOR = 4.0
# The one key /locked/ takes.
GOOD_KEY = "sk-e2e-good"
# What the LM Studio under /lmstudio/ has loaded brume-12b with; a test changes it by a POST to
# /lmstudio/loaded, and puts it back.
LMSTUDIO_LOADED = 32768
# The number of each reply, in its generation id: one id for every piece of one stream, as
# OpenRouter names its generations.
GENERATIONS = itertools.count(1)
# The number of each continuation that says its reply's end again: which way it says it.
ECHOES = itertools.count()
# How a continuation goes on with a reply that stopped inside an action, in a conversation that says
# MOCK_GOES_ON_AGAIN, _CLOSED or _UNMARKED: the action opened again, closed where the reply stopped,
# or gone on with and never closed. Then a speech, and an action of its own.
ACTION_GONE_ON = "opens it slowly, one hand on the latch."
ACTION_THEN = '"Come in. It is cold out there." *She steps aside.* "Sit by the fire."'
GOES_ON = {"AGAIN": f"*{ACTION_GONE_ON}* {ACTION_THEN}", "CLOSED": f"* {ACTION_GONE_ON} {ACTION_THEN}",
           "UNMARKED": f"{ACTION_GONE_ON} {ACTION_THEN}"}


def _continued(messages: list[dict]) -> str:
    """The reply a request asks to go on with, or nothing when it asks for another thing."""
    if len(messages) < 2 or messages[-1].get("role") != "user" or messages[-2].get("role") != "assistant":
        return ""
    if "previous reply" not in str(messages[-1].get("content")):
        return ""
    return str(messages[-2].get("content") or "").strip()


def _echo(reply: str) -> str:
    """What a continuation in a conversation that says MOCK_ECHOES begins with: the end of the
    reply it goes on with, said again. One in two is opened by a quote; one in two takes up the
    whole last sentence rather than its last four to eight words."""
    turn = next(ECHOES)
    if turn // 2 % 2:
        ends = [m.end() for m in re.finditer(r"[.!?…]\*?\s+", reply)]
        echo = reply[ends[-1]:] if ends else reply
    else:
        echo = " ".join(reply.split()[-(4 + turn % 5):])
    return f'"{echo}' if turn % 2 else echo


def _looping(ceiling: object) -> str:
    """What a model that loops writes: its healthy start, then its two sentences said again until
    what it wrote counts as much as ``ceiling`` (a third of its characters, as this server counts),
    or until LOOP_WORDS words when no ceiling was sent."""
    words, said = LOOP_START.split(" "), LOOP_SAID.split(" ")
    begun = len(words)

    def more() -> bool:
        if isinstance(ceiling, int) and ceiling > 0:
            return (len(" ".join(words)) + 1) // 3 < ceiling
        return len(words) < LOOP_WORDS

    while more():
        words.append(said[(len(words) - begun) % len(said)])
    return " ".join(words)


def _lmstudio_native() -> dict:
    """LM Studio's own list (/api/v1/models), which says the size a model is loaded with."""
    return {"models": [{
        "type": "llm", "publisher": "brume", "key": "brume-12b", "display_name": "Brume 12B",
        "max_context_length": 131072,
        "loaded_instances": [{"id": "brume-12b", "config": {"context_length": LMSTUDIO_LOADED}}],
    }]}


def _catalog() -> dict:
    listed = json.loads(CATALOG.read_text(encoding="utf-8"))
    shift = int(time.time()) - CATALOG_REFERENCE
    for entry in listed["data"]:
        if isinstance(entry.get("created"), int):
            entry["created"] += shift
    # All of it in one page, as OpenRouter's own list on 14 November.
    return {**listed, "links": {"next": None}, "total_count": len(listed["data"])}


REPLIES = [
    "*{char} watches you for a moment, weighing something.* Now that is an interesting "
    "way to put it. *A pause.* Go on. I would rather hear the rest before I decide.",
    "*The silence that follows is not a comfortable one.* You should not have said that. "
    "*{char} looks toward the window, and does not look back.* But we are here now, so "
    "we may as well go the whole way.",
    "*A short laugh, entirely without warmth.* Really. *Then, quieter:* Fine. I will "
    "follow you in this. But the first time it goes wrong, you are the one explaining it.",
]


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # quiet
        pass

    def do_GET(self):
        # The path alone: a list of models is asked with ?limit=1000&offset=0.
        path = urlsplit(self.path).path.rstrip("/")
        if path in ("/many/api/v1/models", "/locked/api/v1/models"):
            self._json(json.dumps(_catalog()))
        elif path == "/slow/api/v1/models":
            time.sleep(SLOW_LIST_FOR)
            self._json(json.dumps(_catalog()))
        elif path == "/broken/v1/models":
            self._json(json.dumps({"error": {"message": "The mock list is broken."}}), status=500)
        elif path == "/empty/v1/models":
            self._json(json.dumps({"data": []}))
        elif path == "/lmstudio/v1/models":
            # The list where an AI's model is looked for, and LM Studio's own beside it.
            self._json(json.dumps({"data": [{"id": "brume-12b"}]}))
        elif path == "/lmstudio/api/v1/models":
            self._json(json.dumps(_lmstudio_native()))
        elif path.startswith("/lmstudio/"):
            # No other family's route: its probes find nothing of their own here.
            self._json(json.dumps({"error": "Unexpected endpoint or method."}), status=404)
        elif path in ("/many/api/v1/key", "/locked/api/v1/key"):
            # /many/ takes any key; /locked/ only the good one.
            good = path.startswith("/many/") or self.headers.get("Authorization") == f"Bearer {GOOD_KEY}"
            if good:
                self._json(json.dumps({"data": {"label": "e2e"}}))
            else:
                self._json(json.dumps({"error": {"message": "No auth credentials found"}}), status=401)
        elif path.endswith("/models"):
            body = json.dumps({"data": [{"id": "evermind-demo"}, {"id": "evermind-demo-fast"}]})
            self._json(body)
        else:
            self._json(json.dumps({"ok": True}))

    def do_POST(self):
        global LMSTUDIO_LOADED
        length = int(self.headers.get("Content-Length", 0))
        payload = json.loads(self.rfile.read(length) or b"{}")
        if urlsplit(self.path).path.rstrip("/") == "/lmstudio/loaded":
            LMSTUDIO_LOADED = int(payload["context_length"])
            self._json(json.dumps({"context_length": LMSTUDIO_LOADED}))
            return
        if not urlsplit(self.path).path.rstrip("/").endswith("/chat/completions"):
            self._json(json.dumps({"error": {"message": "unknown endpoint"}}), status=404)
            return

        said = json.dumps(payload)
        # A server that will not be asked for its count, as KoboldCpp and older llama.cpp.
        if "MOCK_REFUSES_USAGE_OPTION" in said and "stream_options" in payload:
            self._json(json.dumps({"error": {"message": "Unrecognized request argument "
                                             "supplied: stream_options"}}), status=400)
            return
        # What it counts as read: a third of the characters of what it was sent, or what
        # MOCK_READS_<n> says.
        reads = re.search(r"MOCK_READS_(\d+)", said)
        read = int(reads.group(1)) if reads else sum(
            len(m["content"]) for m in payload.get("messages", [])
            if isinstance(m.get("content"), str)) // 3
        # A server that reads no more than <n>, and refuses a longer prompt as OpenAI words it.
        too_long = re.search(r"MOCK_TOO_LONG_(\d+)", said)
        if too_long and read > int(too_long.group(1)):
            self._json(json.dumps({"error": {"message": (
                f"This model's maximum context length is {too_long.group(1)} tokens. "
                f"However, you requested {read} tokens.")}}), status=400)
            return

        # MOCK_FAILS_MIDWAY holds MOCK_FAILS, which is another failure: refusing outright.
        if "MOCK_FAILS" in json.dumps(payload).replace("MOCK_FAILS_MIDWAY", ""):
            time.sleep(FAIL_AFTER)
            self._json(json.dumps({"error": {"message": "The mock was told to fail."}}), status=500)
            return

        system = next((m["content"] for m in payload.get("messages", [])
                       if m.get("role") == "system"), "")
        # The reply a continuation goes on with, and in a conversation that says MOCK_ECHOES, the
        # one whose end it says again first.
        going_on = _continued(payload.get("messages", []))
        continued = going_on if "MOCK_ECHOES" in said else ""

        memory = "memory-keeper" in system
        # The turns a pass reads, by the number each is given, only under NEWEST TURNS: the text
        # above them may say a turn too.
        newest_turns = json.dumps(payload).split("NEWEST TURNS:")[-1]
        turns_read = sorted(set(map(int, re.findall(r"\(turn (\d+)\)", newest_turns))))
        # The groups a Condense is given, by their numbers: it answers for each.
        groups = [int(n) for m in payload.get("messages", []) if isinstance(m.get("content"), str)
                  for n in re.findall(r"^GROUP (\d+) \(turns", m["content"], re.MULTILINE)]
        # A slow memory: its pass reads the words in the story, and its consolidation in the facts,
        # which the pass writes with the words in them. MOCK_MEMORY_HELD_<n> gives the same answers
        # held n seconds instead: a test that only needs facts to merge need not wait for them.
        held = re.search(r"MOCK_MEMORY_HELD_(\d+)", said) if memory else None
        slow_memory = memory and (held is not None or "MOCK_SLOW_MEMORY" in said)
        if slow_memory:
            time.sleep(int(held.group(1)) if held else SLOW_MEMORY_FOR)
        # A conversation that says MOCK_FORGETS gets its replies, but every memory pass that reads
        # those words is refused: the memory stops growing while the story goes on.
        if memory and "MOCK_FORGETS" in json.dumps(payload):
            self._json(json.dumps({"error": {"message": "The mock was told to forget."}}), status=500)
            return
        char = "The narrator"
        for line in system.splitlines():
            if line.startswith("You are ") and " in " in line:
                char = line.removeprefix("You are ").split(" in ")[0].strip()
                break

        if "ghost-writing" in system:
            reply = ("*I take a breath and hold their gaze.* All right. I will play this "
                     "straight, on one condition: you go first.")
        elif "card-writer" in system:
            # card assistant request -> full card JSON
            reply = json.dumps({
                "name": "Nyra the Cartographer",
                "tagline": "She sells maps of places that do not exist yet.",
                "description": "Nyra draws prophetic maps in a shop that stands on a "
                               "different street every night. {{user}} is her only "
                               "regular customer.",
                "personality": "sly, enigmatic, playful",
                "scenario": "{{user}} pushes open the shop door on a night of storms.",
                "greeting": "*The ink is still wet on the parchment when she looks "
                            "up.* There you are, {{user}}. I was just about to draw "
                            "your next mistake.",
                "alternate_greetings": ["*The shop is empty, but one map has your "
                                        "name on it.*"],
                "example_dialogues": "<START>\n{{user}}: Are your maps reliable?\n"
                                     "{{char}}: *She smiles.* About as much as you are.",
                "tags": ["fantasy", "mystery"],
                # A brief that says MOCK_LORE gets a lorebook entry too.
                **({"lore_entries": [{"keys": ["lighthouse"], "content": "The lighthouse keeper is her brother."}]}
                   if "MOCK_LORE" in json.dumps(payload) else {}),
            }, ensure_ascii=False)
            # A brief that says MOCK_STRAY_QUOTE gets an alternate opening whose line of dialogue
            # opens and closes on straight quotes left unescaped, the second before a comma, as a
            # real model wrote one; the fields after it come as usual.
            if "MOCK_STRAY_QUOTE" in json.dumps(payload):
                opening = '"*The shop is empty, but one map has your name on it.*"'
                reply = reply.replace(opening, '"*She leans in.* "Closer", she whispers."')
            # A brief that says MOCK_DECLINES is answered in words, with no card: what a model that
            # refuses, or that asks something first, does. Marks of HTML and Markdown among them.
            if "MOCK_DECLINES" in json.dumps(payload):
                reply = ("I would rather not write this one as it stands.\n\nWhat I can write "
                         "instead:\n- **a rival** with a grudge of her own;\n- <b>the harbour "
                         "master</b>, who sees everything.\n\nWhich of the two do you prefer?")
        elif slow_memory and "consolidating" in system:
            # Each group merged into one fact, the first into the line that shows the merge was made.
            reply = json.dumps({"groups": [
                {"group": n, "facts": ["The whole story so far, in one line." if n == 1
                                       else f"Group {n} of the story, in one line."]}
                for n in groups]})
        elif "consolidating" in system:
            reply = json.dumps({"groups": [{"group": n, "facts": [f"What group {n} told, in one line."]}
                                           for n in groups]})
        elif slow_memory:
            # A fact for each turn read, as many as it takes to be worth consolidating.
            reply = json.dumps({
                "facts": [{"content": f"Turn {n} happened (MOCK_SLOW_MEMORY).", "kind": "event"}
                          for n in turns_read],
                "summary": f"Read slowly to turn {max(turns_read, default=0)}.",
            })
        elif "memory-keeper" in system:
            # memory extraction request -> strict JSON, a summary of its own for each pass
            # Each fact at the newest turn read, which it writes as a model is asked to.
            newest = max(turns_read, default=0)
            reply = json.dumps({
                "facts": [
                    {"content": f"{char} met the player in a sealed crypt.",
                     "kind": "event", "turn": newest},
                    {"content": f"{char} remains wary of the player.",
                     "kind": "relationship", "turn": newest},
                ],
                "summary": "The player woke the character in a crypt; introductions "
                           f"have been made and mistrust still dominates. Read to turn {newest}.",
            }, ensure_ascii=False)
            # A conversation that says MOCK_CORRECTS has its pass correct the first fact it is given.
            if "MOCK_CORRECTS" in said:
                corrected = json.loads(reply)
                corrected["updated_facts"] = [{"replaces": "F1",
                                               "content": f"{char} trusts the player now."}]
                reply = json.dumps(corrected, ensure_ascii=False)
        else:
            # A continuation goes on with a reply that the one it continues does not hold yet:
            # continued by its own start or by its last part, it would say it again whole, and a
            # repeat is left out, so that a Continue would add nothing one time in three.
            replies = [r for r in REPLIES if r.replace("{char}", char)[:20] not in going_on]
            reply = random.choice(replies or REPLIES).replace("{char}", char)

        # A conversation that says MOCK_SAYS_word gets a reply of its own, which
        # can be told apart from another's, and which has a definite end.
        says = re.search(r"MOCK_SAYS_(\w+)", json.dumps(payload))
        if says:
            word = says.group(1)
            reply = f"{word} one two three four five six seven eight nine ten end{word}"
        # A model with nothing to say: the stream ends without a word.
        if "MOCK_SILENT" in json.dumps(payload):
            reply = ""

        # A card the model runs out of room for: it stops after the greeting and the comma that
        # follows it, and says why, as a server does.
        card = "card-writer" in system
        finish = "stop"
        cut = card and "MOCK_CUT" in json.dumps(payload) and ', "alternate_greetings"' in reply
        if cut:
            reply = reply[:reply.index(', "alternate_greetings"') + 1]
            finish = "length"
        # A model that reasons first; or one that spends all its room on reasoning, and answers nothing.
        thinks = card and ("MOCK_THINKS" in json.dumps(payload)
                           or "MOCK_ONLY_THINKS" in json.dumps(payload))
        if card and "MOCK_ONLY_THINKS" in json.dumps(payload):
            reply = ""
            finish = "length"

        # A conversation's model that reasons through all its room and writes nothing; one whose room
        # runs out a few words into its reply; and one whose server withholds the answer and says so.
        chat = not card and "memory-keeper" not in system
        # A model that reasons before its first word, as DeepSeek does, for as long as it says.
        thinks = thinks or (chat and "MOCK_THINKS" in said)
        steps = re.search(r"MOCK_THINKS_(\d+)", said)
        thoughts = int(steps.group(1)) if steps else THOUGHTS
        # One that writes its reasoning into the reply, between <think> tags, as some local models
        # do: MOCK_INLINE_THOUGHTS_<n> is n pieces of it, a word's time apart, before the reply.
        aloud = re.search(r"MOCK_INLINE_THOUGHTS_(\d+)", said) if chat else None
        # A reply that is one action, between asterisks, as roleplay writes one: cut midway, it
        # leaves the action open.
        if chat and "MOCK_ACTS" in json.dumps(payload) and reply:
            reply = f"*{reply.replace('*', '')}*"
        if chat and "MOCK_REASONS_ONLY" in json.dumps(payload):
            thinks, reply, finish = True, "", "length"
        # One that reasons before it writes and, under a ceiling of <n> tokens or less, spends it
        # all on reasoning, as DeepSeek did under a ceiling typed by hand.
        under = re.search(r"MOCK_REASONS_UNDER_(\d+)", said) if chat else None
        if under:
            thinks = True
            sent = payload.get("max_tokens")
            if isinstance(sent, int) and sent <= int(under.group(1)):
                reply, finish = "", "length"
        # A model that loops, in a reply, a continuation or the pen alike: it only ever stops when
        # its room runs out.
        if chat and "MOCK_LOOPS" in said:
            reply, finish = _looping(payload.get("max_tokens")), "length"
        if chat and "MOCK_HITS_CEILING" in json.dumps(payload):
            reply, finish = " ".join(reply.split(" ")[:CEILING_AFTER]), "length"
        if chat and "MOCK_WITHHOLDS" in json.dumps(payload):
            reply, finish = "", "content_filter"
        # A model asked to go on with a reply that stopped inside an action, as models do.
        how = re.search(r"MOCK_GOES_ON_(AGAIN|CLOSED|UNMARKED)", said) if chat and going_on else None
        if how:
            reply = GOES_ON[how.group(1)]
        # A model asked to go on with its reply that first says its end again, as DeepSeek did.
        if chat and reply and continued and (echo := _echo(continued)):
            reply = f"{echo} {reply}"

        # A reply that is cut off after a few words. A plain close would read as a normal
        # end, since this sends no length for the stream; the length it promises and does
        # not keep is what makes the client see a connection that broke.
        midway = "MOCK_FAILS_MIDWAY" in json.dumps(payload)
        # Every piece names its generation and the model asked, as OpenRouter's do.
        named = {"id": f"gen-mock-{next(GENERATIONS)}", "model": payload.get("model")}
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        if midway:
            self.send_header("Content-Length", "1000000")
        self.end_headers()
        if "MOCK_QUIET" in json.dumps(payload):
            time.sleep(QUIET_FOR)
        delay = SLOW_WORD_DELAY if "SLOWLY" in json.dumps(payload) else WORD_DELAY
        written = 0  # characters of the reply and its reasoning, which its count is made of
        for number in range(thoughts if thinks else 0):
            thought = f"Step {number + 1}: weighing the brief, the voice and the stakes. "
            written += len(thought)
            chunk = {**named, "choices": [{"delta": {"reasoning_content": thought}}]}
            self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
            self.wfile.flush()
            time.sleep(delay)
        if aloud:
            pieces = ["<think>"] + [f"Step {n + 1}: weighing the voice. "
                                    for n in range(int(aloud.group(1)))] + ["</think>\n"]
            for piece in pieces:
                written += len(piece)
                chunk = {**named, "choices": [{"delta": {"content": piece}}]}
                self.wfile.write(f"data: {json.dumps(chunk)}\n\n".encode())
                self.wfile.flush()
                time.sleep(delay)
        words = reply.split(" ") if reply else []
        for number, word in enumerate(words):
            if midway and number == MIDWAY_AFTER:
                self.close_connection = True
                return
            # A cut card ends exactly where the model stopped, on its comma.
            text = word if cut and number == len(words) - 1 else word + " "
            written += len(text)
            chunk = {**named, "choices": [{"delta": {"content": text}}]}
            self.wfile.write(f"data: {json.dumps(chunk, ensure_ascii=False)}\n\n".encode())
            self.wfile.flush()
            time.sleep(delay)
        end = {**named, "choices": [{"delta": {}, "finish_reason": finish}]}
        if "MOCK_NO_USAGE" in said:
            pass  # a server that never says what it counted
        elif (payload.get("stream_options") or {}).get("include_usage"):
            # Asked, as Evermind asks: what it read and wrote, as a server counts them.
            end["usage"] = {"prompt_tokens": read, "completion_tokens": written // 3,
                            "total_tokens": read + written // 3}
            # How much of it came from its cache, as OpenAI and OpenRouter say it: MOCK_CACHES_<n> is
            # n % of what it read. Without it the count says nothing of a cache, as many servers'.
            if caches := re.search(r"MOCK_CACHES_(\d+)", said):
                end["usage"]["prompt_tokens_details"] = {"cached_tokens": read * int(caches.group(1)) // 100}
        else:
            end["usage"] = {"total_tokens": 42}
        # What the reply cost, as OpenRouter says it in its count: MOCK_COSTS_<n> is n millionths
        # of a dollar, and OpenRouter says it paid as much upstream, an amount already inside its
        # charge; MOCK_BYOK_<n> is nothing to OpenRouter and n millionths to the service whose
        # key is one's own.
        costs = re.search(r"MOCK_COSTS_(\d+)", said)
        byok = re.search(r"MOCK_BYOK_(\d+)", said)
        if "usage" in end and costs:
            charged = int(costs.group(1)) / 1e6
            end["usage"].update(cost=charged, is_byok=False,
                                cost_details={"upstream_inference_cost": charged})
        elif "usage" in end and byok:
            end["usage"].update(cost=0, is_byok=True, cost_details={
                "upstream_inference_cost": int(byok.group(1)) / 1e6})
        self.wfile.write(f"data: {json.dumps(end)}\n\n".encode())
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()

    def _json(self, body: str, status: int = 200):
        data = body.encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class Server(ThreadingHTTPServer):
    def handle_error(self, request, client_address):
        # A reader going away, which tests do on purpose, is no error here: a traceback for each
        # would bury a real failure. Broken pipe, reset or aborted, it is a ConnectionError.
        if isinstance(sys.exc_info()[1], ConnectionError):
            return
        super().handle_error(request, client_address)


if __name__ == "__main__":
    print(f"Mock LLM (OpenAI-compatible) on http://localhost:{PORT}/v1 - model \"evermind-demo\"")
    Server(("127.0.0.1", PORT), Handler).serve_forever()
