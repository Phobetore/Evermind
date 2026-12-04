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

# What a pass is told of the facts, labelled with their turn and marked when they are the
# person's, with the facts the person took out, and of the summary, which it adds to: the prompt
# itself, and every prompt it builds.
_LABELLED = ("the pass is given each fact with its label, its turn and whose it is, and reads the"
             " summary as STORY SO FAR")
# Condense is given the facts of each older pass as a group, labelled as a pass reads them, and
# answers by group: what it merges takes the newest turn of the facts it replaces.
_GROUPED = "Condense is given the facts by the pass that wrote them, labelled with their turn"
_BY_GROUP = ("Condense answers by group: a group's facts replace its own, at the newest turn among"
             " them, and a fact a newer one makes false is set aside")
# (file, fn, name) of a case whose input or expected output changes on purpose: why.
CHANGED_ON_PURPOSE: dict[tuple[str, str, str], str] = {
    ("defaults.json", "default_prompts", "every default prompt"):
        "the pass's prompt: a character's lapse is no fact, a change is a correction named by"
        " its label, at most 8 new facts of 30 words, each with its turn; the summary's next"
        " paragraph of 80 words, and its start shortened when asked. Condense's prompt: facts"
        " merged within the group of the pass that wrote them, at most half, of 35 words, and a"
        " fact a newer group makes false named as outdated",
    **{("payloads.json", "build_extraction_payload", f"extraction: {name}"): _LABELLED for name in (
        "turns since the last pass",
        "the first turn is read when nothing was read yet",
        "a null memory position",
        "a memory position below zero takes turn zero in",
        "the turns come back in the order they came in",
        "forty-one turns drop the oldest",
        "old turns listed after the new ones do not use up the cap",
        "names with what a substitution reads",
        "facts are given as they are, macros included",
        "the greeting is not read when nothing was read yet",
        "out-of-character turns are left out of the prompt and come back",
        "no facts yet",
        "no summary yet",
        "a role that is not the player's is the character's",
        "a card on the rules of community cards is read under its nickname",
    )},
    **{("payloads.json", "build_consolidation_payload", f"consolidation: {name}"): _GROUPED for name in (
        "a few facts",
        "no facts",
        "names with what a substitution reads",
        "only the content is read",
        "a card on the rules of community cards is read under its nickname",
    )},
    **{("memory_changes.json", "consolidation_reply", name): _BY_GROUP for name in (
        "a merge", "30 facts are kept", "31 facts are all kept",
        "40 facts are all kept, in the order given", "29 facts are kept",
        "what cannot be read is left out, and every other fact is kept",
        "doubles among many facts are all kept, for adding them to drop the second",
        "two facts that say the same are both returned", "every allowed kind",
        "a kind that is not allowed becomes a fact", "no kind", "a content is stripped",
        "a content that is not text is not a fact", "only facts that are not text",
        "only empty facts", "facts that are not objects", "no facts", "no facts key",
        "facts that are a string", "facts that are an object", "facts that are a number",
        "facts that are null", "an answer that is a list", "an answer that cannot be read",
        "an empty answer", "an answer in a fence", "the oldest position of the facts replaced",
        "a single fact replaced", "no fact replaced", "a position of zero is the oldest",
        "movable facts with more fields than the plan reads", "NaN in a field that is ignored",
        "nothing readable beside NaN", "a merged fact that cannot be written is left out",
        "only merged facts that cannot be written", "a merged fact that is a surrogate pair is kept",
        "a kind that cannot be written is no kind", "a merged fact written as a plain string",
        "merged facts that are all plain strings",
    )},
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
