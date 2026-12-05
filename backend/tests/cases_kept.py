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
CHANGED_ON_PURPOSE: dict[tuple[str, str, str], str] = {
    ("service_rules.json", "continue_instruction", "the instruction that continues a reply"):
        _CONTINUED,
    ("chat.json", "build_chat_payload",
     "a card's note when a reply is continued opens the instruction, the reply left as it stopped"):
        _CONTINUED,
    ("defaults.json", "default_prompts", "every default prompt"): _KEYS,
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
