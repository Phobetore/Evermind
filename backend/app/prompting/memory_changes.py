"""What a model's answer changes in the memory of a conversation: the facts to add,
to correct and to drop, and the summary to keep, decided from the answer alone.

Pure: no database, no model. Only a string is text (``text_of``): a ``content`` or a ``replaces``
that is a number, a list or ``null`` is absent. And only a list is a list. A new fact may be written
as its bare text: some models write ``"facts"`` as a list of strings.
"""

from .text import text_of

MAX_TURNS_PER_RUN = 40  # safety cap on turns fed to one extraction call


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


def plan_memory_changes(parsed: dict, existing: list[dict], top_position: int) -> dict:
    """The changes an extraction's answer makes to ``existing``, the facts as they are, each with
    its ``id``. Each change is decided on what the ones before it leave, so the answer can correct
    or drop a fact it adds; a text reaches the first fact of ``existing`` that says it. The model
    corrects or drops only a fact it wrote and nobody pinned, adds nothing in place of the others,
    and drops a fact it corrects into another fact's text. ``{"add": [{"content",
    "source_position"}], "update": {id: content}, "delete": [id], "summary": str | None}``,
    applied deletes, then updates, then adds, so an add never repeats what a fact says."""
    known = [{"id": m["id"], "content": m["content"], "movable": is_movable(m)} for m in existing]
    adds: list[dict] = []
    updates: dict[str, str] = {}
    deletes: list[str] = []

    def add(content: str) -> None:
        if not content or any(m["content"] == content for m in known):
            return
        new = {"content": content, "source_position": top_position}
        adds.append(new)
        known.append({"added": new, "content": content, "movable": True})

    def find(text: object) -> dict | None:
        wanted = text_of(text)
        return next((m for m in known if m["content"] == wanted), None)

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

    for fact in _items(parsed.get("facts")):
        add(_fact_text(fact))

    for update in _items(parsed.get("updated_facts")):
        new_content = text_of(update.get("content")) if isinstance(update, dict) else ""
        if not new_content:
            continue
        target = find(update.get("replaces"))
        if target is None:
            add(new_content)
        elif target["movable"]:
            if any(m is not target and m["content"] == new_content for m in known):
                drop(target)
            else:
                correct(target, new_content)

    for obsolete in _items(parsed.get("obsolete_facts")):
        target = find(obsolete)
        if target and target["movable"]:
            drop(target)

    return {"add": adds, "update": updates, "delete": deletes,
            "summary": text_of(parsed.get("summary")) or None}


def plan_consolidation(parsed: dict | None, movable: list[dict]) -> dict | None:
    """The facts that replace ``movable`` once the model has merged them, or None when its answer
    holds none that can be read. They take the oldest position of those they replace: a recent
    one would read as covered by the visible history, and keep them from the model for dozens of
    turns. Two may say the same thing: adding them drops the second."""
    facts = [text for item in _items((parsed or {}).get("facts")) if (text := _fact_text(item))]
    if not facts:
        return None
    return {"facts": facts,
            "source_position": min((m["source_position"] for m in movable), default=0)}
