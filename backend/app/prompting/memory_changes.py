"""What a model's answer changes in the memory of a conversation: the facts to add,
to correct and to drop, and the summary to keep, decided from the answer alone.

Pure: no database, no model. Only a string is text (``text_of``): a ``content`` or a ``replaces``
that is a number, a list or ``null`` is absent. And only a list is a list. A new fact may be written
as its bare text: some models write ``"facts"`` as a list of strings.
"""

import re
from collections.abc import Iterable, Mapping

from .text import text_of

MAX_TURNS_PER_RUN = 40  # safety cap on turns fed to one extraction call

# A summary grows by a paragraph a pass, of at most PARAGRAPH_WORDS as the prompt asks. The
# memory's own part keeps within SUMMARY_WORDS with that paragraph in: when it would not, the same
# pass also shortens its start, all but the newest paragraph, to the 200 words the prompt asks.
# Written to those limits, that start and the two pieces after it hold about 360 words, ten under
# the point that asks for a shortening: a shortening every other pass. A model that writes even a
# twentieth longer is asked to shorten every pass. The cap holds only as well as the model keeps to
# the limits, and some do not write the shorter start they are asked for: past SUMMARY_LIMIT the
# oldest paragraphs go, all but the first, which tells how the story began.
SUMMARY_WORDS = 450
PARAGRAPH_WORDS = 80
NEWEST_PARAGRAPHS = 1
EARLIER_WORDS = 200
SUMMARY_LIMIT = 2 * SUMMARY_WORDS

# How a pass names a fact it was given: F12, or [F12] as some models write it back.
_LABEL = re.compile(r"\[?\s*[Ff]([0-9]+)\s*\]?")
# Or the whole line it was given, "F12 t24: ...", which some models copy back.
_LEADING_LABEL = re.compile(r"\[?\s*[Ff]([0-9]+)\s*\]?(?=[\s:])")


def _items(value: object) -> list:
    return value if isinstance(value, list) else []


def _fact_text(item: object) -> str:
    """The text of a new fact: an object's ``content``, or a string itself. Anything else says nothing."""
    if isinstance(item, str):
        return text_of(item)
    return text_of(item.get("content")) if isinstance(item, dict) else ""


def is_movable(fact: dict) -> bool:
    """Whether the model may correct, drop or merge a fact: it wrote it and nobody pinned it."""
    return not fact["is_pinned"] and fact["source"] == "auto"


def fact_labels(memories: Iterable[dict]) -> dict[str, str]:
    """The label a pass's prompt gives each fact, in the order it gives them, to its id. Built with
    the prompt: a fact added meanwhile, which the prompt did not show, takes no label from one."""
    return {f"F{number}": m.get("id") for number, m in enumerate(memories, start=1)}


def same_words(text: str) -> str:
    """A text as it reads whatever its case and its spaces."""
    return " ".join(text.split()).lower()


def answer_texts(parsed: dict) -> list[str]:
    """Every text that the changes of an extraction's answer can write."""
    # A correction names the fact it replaces, so only an object is one.
    corrections = [item for item in _items(parsed.get("updated_facts")) if isinstance(item, dict)]
    texts = [_fact_text(item) for item in _items(parsed.get("facts")) + corrections]
    return [text for text in texts if text]


def unreadable_facts(parsed: dict) -> bool:
    """Whether the answer names facts and not one of them can be read: no new fact with a text, no
    correction that is an object with a text, no drop that is a text. Its turns would count as read
    and what they said be lost, so it is no answer. Empty lists say the model found nothing new."""
    facts = _items(parsed.get("facts"))
    corrections = _items(parsed.get("updated_facts"))
    drops = _items(parsed.get("obsolete_facts"))
    if not (facts or corrections or drops):
        return False
    return not (any(_fact_text(fact) for fact in facts)
                or any(isinstance(c, dict) and text_of(c.get("content")) for c in corrections)
                or any(text_of(drop) for drop in drops))


def plan_memory_changes(parsed: dict, existing: list[dict], top_position: int, *,
                        labels: Mapping[str, str] | None = None,
                        first_position: int | None = None,
                        forgotten: Iterable[str] = ()) -> dict:
    """The changes an extraction's answer makes to ``existing``, the facts as they are, each with
    its ``id``. Each change is decided on what the ones before it leave, so the answer can correct
    or drop a fact it adds; a fact is named by its label in the prompt (``labels``, label to id) or
    by its text, which reaches the first fact of ``existing`` that says it. A new fact that names
    one it replaces is a correction, wherever the answer lists it. The model corrects or drops only
    a fact it wrote and nobody pinned, adds nothing in place of the others, and drops a fact it
    corrects into another fact's text. A new fact keeps the turn it gives, when that is one of the
    turns read (``first_position`` to ``top_position``), and never says again what the person
    forgot (``forgotten``). ``{"add": [{"content", "source_position"}], "update": {id: content},
    "delete": [id], "summary": str | None}``, applied deletes, then updates, then adds, so an add
    never repeats what a fact says."""
    known = [{"id": m["id"], "content": m["content"], "movable": is_movable(m)} for m in existing]
    named = dict(labels or {})
    taken_out = {same_words(text) for text in forgotten}
    adds: list[dict] = []
    updates: dict[str, str] = {}
    deletes: list[str] = []

    def position(item: object) -> int:
        # A whole number among the turns read; a float that is one reads as it does in a browser.
        turn = item.get("turn") if isinstance(item, dict) else None
        if (first_position is None or isinstance(turn, bool) or not isinstance(turn, int | float)
                or not float(turn).is_integer()):
            return top_position
        return int(turn) if first_position <= turn <= top_position else top_position

    def add(content: str, item: object = None) -> None:
        if (not content or any(m["content"] == content for m in known)
                or same_words(content) in taken_out):
            return
        new = {"content": content, "source_position": position(item)}
        adds.append(new)
        known.append({"added": new, "content": content, "movable": True})

    def labelled(label: re.Match | None) -> dict | None:
        if label and (fact_id := named.get(f"F{int(label.group(1))}")) is not None:
            return next((m for m in known if m.get("id") == fact_id), None)
        return None

    def find(name: object) -> dict | None:
        wanted = text_of(name)
        # A line that starts like a label is a fact's text before it is that label's line.
        return (labelled(_LABEL.fullmatch(wanted))
                or next((m for m in known if m["content"] == wanted), None)
                or labelled(_LEADING_LABEL.match(wanted)))

    def correct(fact: dict, content: str) -> None:
        fact["content"] = content
        if "added" in fact:
            fact["added"]["content"] = content
        else:
            updates[fact["id"]] = content

    def drop(fact: dict) -> None:
        known[:] = [m for m in known if m is not fact]
        if "added" in fact:
            adds[:] = [a for a in adds if a is not fact["added"]]
        else:
            updates.pop(fact["id"], None)
            deletes.append(fact["id"])

    def replace(item: dict, new_content: str) -> None:
        target = find(item.get("replaces"))
        if target is None:
            add(new_content, item)
        elif target["movable"]:
            if any(m is not target and m["content"] == new_content for m in known):
                drop(target)
            else:
                correct(target, new_content)

    for fact in _items(parsed.get("facts")):
        content = _fact_text(fact)
        if isinstance(fact, dict) and text_of(fact.get("replaces")):
            if content:
                replace(fact, content)
        else:
            add(content, fact)

    for update in _items(parsed.get("updated_facts")):
        new_content = text_of(update.get("content")) if isinstance(update, dict) else ""
        if new_content:
            replace(update, new_content)

    for obsolete in _items(parsed.get("obsolete_facts")):
        target = find(obsolete)
        if target and target["movable"]:
            drop(target)

    return {"add": adds, "update": updates, "delete": deletes,
            "summary": text_of(parsed.get("summary")) or None}


def _paragraphs(text: str) -> list[str]:
    """The paragraphs of a text, each stripped: what blank lines part."""
    paragraphs: list[str] = []
    lines: list[str] = []
    for line in text.split("\n"):
        if line.strip():
            lines.append(line)
        elif lines:
            paragraphs.append("\n".join(lines).strip())
            lines = []
    if lines:
        paragraphs.append("\n".join(lines).strip())
    return paragraphs


def _word_count(paragraphs: Iterable[str]) -> int:
    return sum(len(p.split()) for p in paragraphs)


def summary_blocks(summary: str | None, own: str | None) -> dict:
    """A conversation's summary as a pass reads it: what the person wrote (``own``), which starts
    it and stays as it is, then the memory's paragraphs. Once these and a pass's paragraph would
    pass ``SUMMARY_WORDS``, all but the ``NEWEST_PARAGRAPHS`` are ``earlier``, for the pass to
    shorten; the rest are ``latest``."""
    summary, own = summary or "", own or ""
    paragraphs = _paragraphs(summary.removeprefix(own))
    cut = 0
    if _word_count(paragraphs) + PARAGRAPH_WORDS > SUMMARY_WORDS:
        cut = max(0, len(paragraphs) - NEWEST_PARAGRAPHS)
    return {"own": own if own.strip() else "", "earlier": paragraphs[:cut],
            "latest": paragraphs[cut:]}


def summary_after(summary: str | None, own: str | None, parsed: dict) -> str:
    """The summary once a pass's answer is read: the person's words first, as they are, then the
    memory's paragraphs, then the one the pass wrote of the turns it read (``summary``, on one
    line). Its ``earlier`` takes the place of the paragraphs it was shown to shorten, when it was
    shown some, wrote something and wrote it shorter. With no new paragraph nothing changes.
    Past ``SUMMARY_LIMIT`` words the memory's oldest paragraphs go, the first and the new one
    kept: a model that never shortens what it is asked to would have it grow without end."""
    more = " ".join(text_of(parsed.get("summary")).split())
    if not more:
        return summary or ""
    blocks = summary_blocks(summary, own)
    memory = blocks["earlier"] + blocks["latest"]
    shorter = " ".join(text_of(parsed.get("earlier")).split())
    if blocks["earlier"] and shorter and len(shorter.split()) < _word_count(blocks["earlier"]):
        memory = [shorter, *blocks["latest"]]
    memory.append(more)
    while len(memory) > 2 and _word_count(memory) > SUMMARY_LIMIT:
        del memory[1]
    return "\n\n".join([part for part in (blocks["own"], *memory) if part])


def _whole(value: object) -> int | None:
    """A whole number, 3.0 included, which a browser cannot tell from 3."""
    if isinstance(value, bool) or not isinstance(value, int | float) or not float(value).is_integer():
        return None
    return int(value)


def _label_of(name: object) -> str | None:
    """The label an answer names a fact by: F12, [F12], or the whole line it was given."""
    wanted = text_of(name)
    found = _LABEL.fullmatch(wanted) or _LEADING_LABEL.match(wanted)
    return f"F{int(found.group(1))}" if found else None


def plan_consolidation(parsed: dict | None, groups: list[dict]) -> dict | None:
    """What a Condense's answer changes, given the ``groups`` of ``consolidation_groups`` it was
    sent, or None when it holds no group that can be read. A group it gives back, by its number,
    with a fact that can be read, has its facts replace those it was sent (``replaces``), at the
    newest turn among them: a cut or a branch then takes them away when it would have taken the
    newest away, and the next pass reads again what that cut leaves of the group's turns. A group
    it left out, or wrote nothing readable for, keeps its facts. Two may say the same thing:
    adding them drops the second. A fact it names as made false by a fact of a newer group
    (``outdated``) is set aside from that fact's turn, or from that of what replaced it, and its
    own group's merge does not replace it; no merge writes its words again.
    ``{"groups": [{"group", "replaces": [id], "facts": [str], "source_position"}],
    "outdated": [{"id", "at"}]}``."""
    parsed = parsed if isinstance(parsed, dict) else {}
    sent = {group["group"]: group for group in groups}
    merged: dict[int, list[str]] = {}
    for item in _items(parsed.get("groups")):
        number = _whole(item.get("group")) if isinstance(item, dict) else None
        texts = [] if number is None else [t for f in _items(item.get("facts")) if (t := _fact_text(f))]
        if number in sent and number not in merged and texts:
            merged[number] = texts
    if not merged:
        return None
    facts = [(group["group"], m) for group in groups for m in group["facts"]]
    labelled = dict(zip(fact_labels(m for _, m in facts), facts, strict=True))
    found: list[tuple[dict, tuple[int, dict]]] = []
    for item in _items(parsed.get("outdated")):
        if not isinstance(item, dict):
            continue
        old, by = labelled.get(_label_of(item.get("fact"))), labelled.get(_label_of(item.get("by")))
        # A newer group tells of later turns than an older one: a fact older than the other.
        if old is None or by is None or old[0] >= by[0]:
            continue
        if all(o["id"] != old[1]["id"] for o, _ in found):
            found.append((old[1], by))
    # A merge that writes again what it found false would bring it back as a new fact: those
    # words are not written, and a merge left with nothing is no merge.
    false = {o["content"] for o, _ in found}
    for number in list(merged):
        merged[number] = [text for text in merged[number] if text not in false]
        if not merged[number]:
            del merged[number]
    placed = [{"group": number, "replaces": [m["id"] for m in group["facts"]],
               "facts": merged[number],
               "source_position": max(m["source_position"] for m in group["facts"])}
              for number, group in sent.items() if number in merged]
    at = {entry["group"]: entry["source_position"] for entry in placed}
    outdated = [{"id": old["id"], "at": at.get(by[0], by[1]["source_position"])} for old, by in found]
    # Set aside rather than merged away: a cut or a branch before the newer turn gives it back.
    gone = {o["id"] for o in outdated}
    for entry in placed:
        entry["replaces"] = [fact_id for fact_id in entry["replaces"] if fact_id not in gone]
    return {"groups": placed, "outdated": outdated}
