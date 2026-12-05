"""Whether the engine's recorded cases of a commit are all still there, unchanged.

``python tests/cases_kept.py <commit>`` from backend/: every case of ``tests/cases/*.json`` as it
was at <commit>, found by (fn, name), exists today with the same input and the same expected
output (compared as JSON). Cases may be added; none is removed or rewritten, because the two
engines and the requests an update sends are held by them, but for those ``CHANGED_ON_PURPOSE``
names, each of which must have changed. Prints each case changed on purpose and ``kept: <n> cases
of <commit>`` and exits 0, or prints each case that is missing or changed, or named and kept, and
exits 1.
"""

import json
import subprocess
import sys
from pathlib import Path

CASES = Path(__file__).resolve().parent / "cases"

# (file, fn, name) of a case whose input or expected output changes on purpose: why.
# What a continuation tells the model: its reply was cut off, and it writes only what comes next,
# glued to the reply's last word, repeating none of it.
_CONTINUED = "a continuation is told its reply was cut off, and to write only what comes next"
# The keys a card's lorebook entry is given name its subject and almost nothing else: never an
# everyday word the scene uses anyway, which would wake the entry in every scene.
_KEYS = "the card prompt asks for keys that name their subject, never an everyday word"
# The default rules keep the person and tense of the opening in place of a rule of length, and the
# length a way asks for is read last, as the most words a reply may have, the medium one included.
_VOICE_AND_LENGTH = ("the default rules keep the narrative voice of the opening, and each length is "
                     "read last, as the most words a reply may have")
# The same, as counted: an outlook's card part holds the rules and the length line.
_LENGTH_COUNTED = "an outlook counts the rules and the length line as they now read"
# A loop sent back to a model makes the next reply loop: the stored text stays, what is sent of it
# is cut before its repeat.
_SENT_CUT = "a character's turn that repeats itself is sent cut"
CHANGED_ON_PURPOSE: dict[tuple[str, str, str], str] = {
    ("service_rules.json", "continue_instruction", "the instruction that continues a reply"):
        _CONTINUED,
    ("chat.json", "build_chat_payload",
     "a card's note when a reply is continued opens the instruction, the reply left as it stopped"):
        f"{_CONTINUED}; {_VOICE_AND_LENGTH}, and a continuation the most words it may add",
    ("defaults.json", "default_prompts", "every default prompt"): f"{_KEYS}; {_VOICE_AND_LENGTH}",
    ("payloads.json", "build_card_payload", "card: a character from a brief"): _KEYS,
    ("payloads.json", "build_card_payload", "card: a scenario from a brief"): _KEYS,
    ("payloads.json", "build_card_payload", "card: a kind that only begins like scenario"): _KEYS,
    ("payloads.json", "build_card_payload", "card: a brief with the spaces python strips and the one it does not"): _KEYS,
    ("payloads.json", "build_card_payload", "card: existing fields: control characters are escaped in lower case"): _KEYS,
    ("payloads.json", "build_card_payload", "card: existing fields: emoji and a flag and a joined sequence"): _KEYS,
    ("payloads.json", "build_card_payload", "card: existing fields: small fractions, python's positional and exponent forms"): _KEYS,
    ("payloads.json", "build_card_payload", "card: existing fields: object keys named like object methods"): _KEYS,
    ("payloads.json", "build_card_payload", "card: lore keywords: repeated ones appear once, where first seen"): _KEYS,
    ("payloads.json", "build_card_payload", "card: lore keywords: a bare string of keys is one keyword"): _KEYS,
    ("payloads.json", "build_card_payload", "card: lore keywords: a number and the same number as text are one"): _KEYS,
    ("payloads.json", "build_card_payload", "card: lore keywords: booleans are not keywords"): _KEYS,
    ("payloads.json", "build_card_payload", "card: lore keywords: a keyword that cannot be written is dropped"): _KEYS,
    ("payloads.json", "build_card_payload", "card: existing fields: empty ones and ones that are not text or a list are left out"): _KEYS,
    ("chat.json", "build_chat_payload",
     "character with the default rules"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "scenario with the default rules"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "no persona"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "empty character name"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "card with missing and null fields"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "card system prompt without original"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "card system prompt with original"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "reply length short with global instructions"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "reply length long without global instructions"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "post history instructions"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "scene directive"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "unusual spaces are stripped as python strips them"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "emoji names"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "names with what a substitution reads"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "order of the blocks"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "lore in the system prompt"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "retrieved passages in order with roles"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "more than eight pinned facts"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a fact covered by a visible turn is left out"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a pinned fact covered by a visible turn stays"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "relevance scores decide which facts fit"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "without scores the newest facts fit"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "facts at position zero have no turn label"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "history too long for the budget"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "the latest message bigger than the whole budget stays"):
        f"{_VOICE_AND_LENGTH}; {_SENT_CUT}, so its turn, one cycle of four words, is no longer bigger "
        "than the budget, and a turn whose words are all different holds that rule now",
    ("chat.json", "build_chat_payload",
     "zero context size and max tokens use the defaults"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "fractional context size and max tokens are truncated"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "history limit of one"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "messages out of order"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "equal positions keep the order they came in"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "active index is negative"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "narrate mode"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "ooc mode"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a system exactly at sixty percent of the budget"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a system one token over sixty percent of the budget"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "emoji text outside the basic plane counts by code points"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "the facts budget stops at two thousand tokens"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "the window grows once the facts it covers are dropped"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "an older message that fits the room left exactly"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "an older message that is one token over the room left"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "fold one leading assistant message"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "fold when every message is the assistant's folds nothing"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "fold when the first message is the player's"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a hand-written fact is shown even when its turn is visible"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "the stats are the eight the chat service reads"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "two facts of the same turn keep the order they were given in"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "facts of the same turn are shown in the order of their scores"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card with nothing in it still gives a prompt"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "an empty card, an empty persona and an empty message"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "spaces around a name, a lorebook key, a fact and the summary"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a persona with a name and no description still has its heading"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "the facts budget is twelve percent of the budget"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a tiny context gives the facts seven hundred tokens"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "instructions of only spaces python strips give no section"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "the facts budget is the share of the budget rounded down"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "which turns stay is first estimated with every fact in the system prompt"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a fact covered by a visible turn stays out when the examples are dropped"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "fold two leading assistant messages"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card on the rules of community cards fires an entry keyed on its name"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card on the rules of community cards inserts always-on entries without their decorators"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card on the rules of community cards follows one entry to another"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card on the rules of community cards puts an entry before its definition"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card on the rules of community cards puts entries after its definition, by order"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card on the rules of community cards on a context of 1024 has a quarter of 512 for its lorebook"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card on the rules of community cards with a lorebook of three hundred always-on entries"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card's note at depth 1 opens the newest message, the player's"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card's note at depth 2 ends the player's message before the last reply"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card's note at depth 0 opens the closing block, before the card's last word and the pinned facts"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card's note deeper than the turns sent goes before the oldest of them"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card's note with only the greeting opens the closing block"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card's note and the entries at its depth are said once, the note first"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card's note between two replies goes to the player's next message, once the greeting is folded"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card's note takes its room from the story: the oldest turn, which fits exactly without it, is left out"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card's note between two of the player's messages opens the newest, not the end of the one before"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card's note with no depth given sits at depth 4"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card on the rules of community cards: its instructions after the story replace the reminder of who to play"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card on the rules of community cards: {{original}} in its instructions is the reminder of who to play"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card on the rules of community cards: its instructions come after the pinned facts and the scene directive"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card on the rules of community cards tells the model its nickname"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card on the rules of community cards sends its examples as blocks, without <START>"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card on the rules of community cards keeps its examples up to the second block, which no longer fits"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card on the rules of community cards resolves its markers in its fields, its entries, its note and its instructions"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card on the rules of community cards resolves the markers of the character's turns, never the player's"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card on the rules of community cards leaves out a description, an example block and an entry that are only comments"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card on the rules of community cards whose system prompt and instructions are only comments keeps the default rules and the reminder"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card on the old rules, without any new setting"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card on the old rules ignores every new setting"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a card that names no rules is on the old ones and ignores every new setting"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a name with letters given a case after Unicode 15.1 is upper-cased as Python does it"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a way's reminders of level essential on a long story, card rules 1"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a way's reminders of level normal on a long story, card rules 1"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a way's reminders of level rich on a long story, card rules 1"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a way's reminders of level all on a long story, card rules 1"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a way's reminders of level essential on a long story, card rules 2"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a way's reminders of level normal on a long story, card rules 2"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a way's reminders of level rich on a long story, card rules 2"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a way's reminders of level all on a long story, card rules 2"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a wider margin before anything is measured"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a margin and a measured ratio"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a ratio under one rereads more"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a margin given without a way"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "a way's reminders with an entry before the card, card rules 2"):
        _VOICE_AND_LENGTH,
    ("chat.json", "build_chat_payload",
     "asked for, the stats name the facts shown by their ids"):
        _VOICE_AND_LENGTH,
    ("outlook.json", "outlook_without_ai",
     "a short story, its own way alone"):
        _LENGTH_COUNTED,
    ("outlook.json", "outlook_without_ai",
     "a short story, every way"):
        _LENGTH_COUNTED,
    ("outlook.json", "outlook_without_ai",
     "a short story under ways changed and made, every way"):
        _LENGTH_COUNTED,
    ("outlook.json", "outlook_without_ai",
     "a full story, its way adjusted, every way, no passages"):
        _LENGTH_COUNTED,
    ("outlook.json", "outlook_without_ai",
     "a full story, every way, passages counted at their budget"):
        _LENGTH_COUNTED,
    ("outlook.json", "outlook_without_ai",
     "a full story on a small window, every way"):
        _LENGTH_COUNTED,
    ("outlook.json", "outlook_without_ai",
     "a window under the margin's floor, every way"):
        _LENGTH_COUNTED,
    ("outlook.json", "outlook_without_ai",
     "a way whose room is over half the window keeps half"):
        _LENGTH_COUNTED,
    ("outlook.json", "outlook_without_ai",
     "a full story whose way is gone plays the way offered"):
        _LENGTH_COUNTED,
    ("outlook.json", "outlook_without_ai",
     "a way offered that is gone too plays balanced"):
        _LENGTH_COUNTED,
    ("outlook.json", "outlook_without_ai",
     "a large window reads the whole full story"):
        _LENGTH_COUNTED,
}


def git(*args: str) -> str:
    done = subprocess.run(["git", *args], cwd=CASES, capture_output=True, text=True,
                          encoding="utf-8", check=False)
    if done.returncode:
        sys.exit(f"git {' '.join(args)}: {done.stderr.strip()}")
    return done.stdout


def canonical(value) -> str:
    return json.dumps(value, sort_keys=True, ensure_ascii=False)


def judge(before: list[tuple], changed: set[tuple],
          listed: dict[tuple, str]) -> tuple[list[tuple], list[tuple], list[tuple]]:
    """Of the cases of a commit (``before``, as (file, fn, name)) and those of them that are
    missing or changed today: the ones changed on purpose, the ones changed that ``listed`` does
    not name, and the ones it names that were kept."""
    on_purpose = [key for key in before if key in changed and key in listed]
    wrong = [key for key in before if key in changed and key not in listed]
    kept_though_named = [key for key in before if key in listed and key not in changed]
    return on_purpose, wrong, kept_though_named


def main(commit: str) -> int:
    top = Path(git("rev-parse", "--show-toplevel").strip())
    folder = CASES.relative_to(top).as_posix()
    files = [name for name in git("ls-tree", "--full-tree", "--name-only", commit, f"{folder}/").split("\n")
             if name.endswith(".json")]
    if not files:
        sys.exit(f"no case file at {commit} under {folder}")
    before_keys, changed = [], set()
    for name in files:
        before = json.loads(git("show", f"{commit}:{name}"))["cases"]
        path = CASES / Path(name).name
        now = {}
        if path.exists():
            for case in json.loads(path.read_text(encoding="utf-8"))["cases"]:
                now[(case["fn"], case["name"])] = case
        for case in before:
            key = (case["fn"], case["name"])
            there = now.get(key)
            before_keys.append((Path(name).name, *key))
            if (there is None or canonical(there["input"]) != canonical(case["input"])
                    or canonical(there["expected"]) != canonical(case["expected"])):
                changed.add((Path(name).name, *key))
    on_purpose, wrong, kept_though_named = judge(before_keys, changed, CHANGED_ON_PURPOSE)
    for file, fn, name in on_purpose:
        print(f"changed on purpose: {file} {fn} {name!r}")
    if wrong or kept_though_named:
        for file, fn, name in wrong:
            print(f"missing or changed: {file} {fn} {name!r}")
        for file, fn, name in kept_though_named:
            print(f"named as changed on purpose, but kept: {file} {fn} {name!r}")
        return 1
    print(f"kept: {len(before_keys) - len(on_purpose)} cases of {commit}")
    return 0


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("usage: python tests/cases_kept.py <commit>")
    sys.exit(main(sys.argv[1]))
