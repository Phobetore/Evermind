"""A walk through what a conversation remembers, on the real API and a real database: random
passes, corrections, drops, typed summaries, consolidations, cuts,
forgotten and edited facts, pins, and branches of branches. Every message holds a token of
its own, so that what the memory says can be held against what is left of the story."""

import json
import random
import re
import uuid

import pytest

from app.db import _connect
from app.prompting.memory_changes import MAX_TURNS_PER_RUN
from app.providers.base import ProviderEvent

from .conftest import send, setup_conversation

SEEDS, STEPS = range(2), 30
TABLES = {"conversations": "id", "messages": "conversation_id", "memories": "conversation_id",
          "memory_summaries": "conversation_id"}
STEP_KINDS = ["talk"] * 3 + ["pass"] * 3 + ["cut"] * 2 + [
    "type", "consolidate", "forget", "edit", "pin", "hand", "branch"]


def tokens(text):
    return set(re.findall(r"@(\w+)@", text or ""))


def say(found):
    return " ".join(f"@{t}@" for t in sorted(found))


class World:
    """What the models need of a walk, and what it saw that excuses a fact being missing: for
    good, or while the turns of the pass that found it out of date are there."""
    rng, count, looking, excused, outdated, pinned = None, 0, False, set(), [], set()

    @classmethod
    def token(cls, prefix):
        cls.count += 1
        return f"@{prefix}{cls.count}@"


class Answering:
    """A provider that says what ``answer`` returns."""
    def __init__(self, connection):
        pass

    async def stream_chat(self, payload):
        yield ProviderEvent(type="delta", text=self.answer(payload.messages))
        yield ProviderEvent(type="done")


class Story(Answering):
    def answer(self, messages):
        return f"reply {World.token('a')}"


class Memory(Answering):
    def answer(self, messages):
        text = messages[0]["content"]
        if text.startswith("FACTS TO CONSOLIDATE"):
            # Each group's facts merged three by three, which keeps every token of them.
            parts = re.split(r"^GROUP (\d+) .*:$", text, flags=re.MULTILINE)[1:]
            groups = []
            for number, lines in zip(parts[::2], parts[1::2], strict=True):
                facts = re.findall(r"^F\d+ t\d+: (.*)$", lines, re.MULTILINE)
                groups.append({"group": int(number), "facts": [
                    f"merged {say(tokens(' '.join(facts[i:i + 3])))}" for i in range(0, len(facts), 3)]})
            return json.dumps({"groups": groups})
        rest = text.split("\n\nFACTS ALREADY RECORDED:\n", 1)[1]
        known, turns = rest.split("\n\nNEWEST TURNS:\n")
        new = sorted(tokens(turns))
        # Each fact at the turn its token is from: the facts of a pass are spread over its turns.
        turn_of = {t: int(n) for n, line in re.findall(r"\(turn (\d+)\): (.*)", turns)
                   for t in tokens(line)}
        # The summary's next paragraph: what the turns it read tell.
        answer = {"facts": [{"content": f"fact @{t}@", "turn": turn_of[t]}
                            for t in new if t not in tokens(known)],
                  "summary": f"S {say(set(new))}"}
        # The model's own facts as a pass is given them, "F12 t24: ...", and not what the player
        # removed, listed after them: it may correct or drop those.
        recorded = known.split("\n\nREMOVED BY THE PLAYER:\n")[0]
        movable = [line.split(": ", 1)[1] for line in recorded.splitlines()
                   if re.match(r"F\d+( t\d+)?: fact @", line)]
        if not World.looking and new and movable:
            pick, roll = World.rng.choice(movable), World.rng.random()
            if roll < 0.3:  # corrected by a later turn: it now says something of that turn
                answer["updated_facts"] = [{"replaces": pick, "content": f"{pick} @{new[-1]}@"}]
            elif roll < 0.5:  # out of date: a cut before the turns this pass read brings it back
                answer["obsolete_facts"] = [pick]
                World.outdated.append((tokens(pick), set(new)))
            elif roll < 0.6:
                del answer["summary"]
        return json.dumps(answer)


@pytest.fixture()
def models(monkeypatch):
    monkeypatch.setattr("app.services.chat_service.get_provider", Story)
    monkeypatch.setattr("app.services.memory_service.get_provider", Memory)
    monkeypatch.setattr("app.services.memory_service.schedule_if_due", lambda convo_id: None)


async def read(client, cid):
    convo = (await client.get(f"/api/conversations/{cid}")).json()
    db = await _connect()
    try:
        summaries = [tuple(r) for r in await (await db.execute(
            "SELECT position, summary FROM memory_summaries WHERE conversation_id = ?"
            " ORDER BY position", (cid,))).fetchall()]
    finally:
        await db.close()
    return {"convo": convo, "summaries": summaries,
            "facts": (await client.get(f"/api/conversations/{cid}/memories")).json()}


async def facts_after_a_pass(client, cid):
    """On a copy made in SQL, so that looking does not change the walk and owes nothing to
    the code it looks at."""
    copy, db = uuid.uuid4().hex, await _connect()
    try:
        for table, key in TABLES.items():
            columns = [r["name"] for r in await (await db.execute(f"PRAGMA table_info({table})")).fetchall()]
            values = ["?" if c == key else "lower(hex(randomblob(16)))" if c == "id" else c for c in columns]
            await db.execute(f"INSERT INTO {table} ({', '.join(columns)}) SELECT {', '.join(values)}"
                             f" FROM {table} WHERE {key} = ?", (copy, cid))
        await db.commit()
    finally:
        await db.close()
    World.looking = True
    answered = await client.post(f"/api/conversations/{copy}/memories/extract")
    World.looking = False
    assert answered.status_code == 200, answered.text
    await client.delete(f"/api/conversations/{copy}")
    return answered.json()["memories"]


async def check(client, cid, edited, forgotten_ids, kept, trace, cut):
    state = await read(client, cid)
    convo = state["convo"]
    alive = set().union(*(tokens(m["content"]) for m in convo["messages"]))
    if cut is not None:  # a cut that removed a turn a pass had read gives back what it set aside
        World.outdated = [(said, read) for said, read in World.outdated if read <= alive]
    forgotten = (await client.get(f"/api/conversations/{cid}/memories?forgotten=1")).json()
    assert not {f["id"] for f in forgotten} & {f["id"] for f in state["facts"]}, trace
    last = max((m["position"] for m in convo["messages"]), default=0)
    assert convo["memory_position"] <= last, trace
    assert all(position <= last for position, _ in state["summaries"]), trace
    # With no pass at or before a cut, a story too long for a pass to write its summary again
    # keeps it, part stale.
    if cut is not None and not state["summaries"] and cut + 1 > MAX_TURNS_PER_RUN:
        kept |= tokens(convo["summary"]) - alive
    if not (convo["summary"] or "").startswith("TYPED"):
        assert tokens(convo["summary"]) - kept <= alive, (convo["summary"], alive, trace)
    for fact in state["facts"]:
        assert fact["id"] not in forgotten_ids, (fact, trace)
        assert fact["content"].startswith(edited.get(fact["id"], "")), (fact, "lost its edit", trace)
        # What the memory holds of its own tells only of turns still there: a cut or a branch
        # takes away what it drew from the turns it removes, merged or not. What a person pinned
        # they kept on purpose, and it may tell of turns since gone.
        if fact["source"] == "auto" and not fact["is_pinned"]:
            assert tokens(fact["content"]) - World.pinned <= alive, (fact, "of a turn gone", trace)
    # A pass reads so many turns at most: what it passes over nothing remembers, for good.
    unread = [m for m in convo["messages"] if m["position"] > (convo["memory_position"] or -1)]
    World.excused |= set().union(*(tokens(m["content"]) for m in unread[:-MAX_TURNS_PER_RUN]))
    held = set().union(*(tokens(f["content"]) for f in await facts_after_a_pass(client, cid)))
    excused = World.excused.union(*(said for said, _ in World.outdated))
    assert not alive - held - excused, ("a turn that nothing will read again", trace)


async def walk(client, seed, kinds=STEP_KINDS, steps=None):
    rng = World.rng = random.Random(seed)
    World.count, World.excused, World.outdated, World.pinned = 0, set(), [], set()
    await client.put("/api/settings", json={"auto_memory": False})
    cid = (await setup_conversation(client, greeting="Hello." if seed % 2 else ""))["id"]
    edited, forgotten_ids, kept, trace = {}, set(), set(), []
    for _ in range(steps or STEPS):
        state = await read(client, cid)
        convo, messages, facts = state["convo"], state["convo"]["messages"], state["facts"]
        base = f"/api/conversations/{cid}"
        unread = [m for m in messages if m["position"] > convo["memory_position"]]
        step = "pass" if len(unread) > 30 else rng.choice(kinds)
        trace.append(step)
        cut = None
        if step == "talk":
            for _ in range(rng.randint(1, 3)):
                await send(client, cid, content=f"say {World.token('u')}")
        elif step in ("pass", "consolidate"):
            url = {"pass": "memories/extract", "consolidate": "memories/consolidate"}
            answered = await client.post(f"{base}/{url[step]}")
            too_few = answered.status_code == 409 and answered.json()["kind"] == "too_few_facts"
            assert answered.status_code == 200 or too_few or not messages, answered.text
        elif step == "type":
            await client.patch(base, json={"summary": f"TYPED {World.token('t').strip('@')}"})
        elif step == "hand":
            await client.post(f"{base}/memories", json={"content": f"By hand {World.token('h').strip('@')}"})
        elif step == "cut" and messages:
            message = rng.choice(messages)
            cut = message["position"] - 1
            assert (await client.delete(f"/api/messages/{message['id']}")).status_code == 204
            trace[-1] += f" {message['position']}"
            after = await read(client, cid)
            the_persons = {f["id"] for f in facts if f["is_pinned"] or f["source"] == "user"}
            assert the_persons <= {f["id"] for f in after["facts"]}, trace
            # Typed, and no pass has added to it since: a cut keeps it as it is.
            if (convo["summary"] or "").startswith("TYPED") and convo["summary"] == convo["summary_own"]:
                assert after["convo"]["summary"] == convo["summary"], trace
        elif step == "branch" and messages:
            message = rng.choice(messages)
            forgotten = (await client.get(f"{base}/memories?forgotten=1")).json()
            forked = await client.post(f"/api/messages/{message['id']}/branch")
            assert await read(client, cid) == state, ("a branch changed its source", trace)
            if rng.random() < 0.7:
                cid, cut = forked.json()["id"], message["position"]
                # What was forgotten of the story up to the message stays forgotten in the branch,
                # as it said before a correction drawn from the turns after it.
                carried = (await client.get(f"/api/conversations/{cid}/memories?forgotten=1")).json()
                assert sorted(f["content"] for f in carried) == sorted(
                    f["previous_content"] if (f["corrected_at"] or -1) > cut else f["content"]
                    for f in forgotten if f["source_position"] <= cut), trace
                forgotten_ids = {f["id"] for f in carried}
        elif step in ("forget", "edit", "pin") and facts:
            fact = rng.choice(facts)
            if step == "forget":
                await client.delete(f"/api/memories/{fact['id']}")
                forgotten_ids.add(fact["id"])
                World.excused |= tokens(fact["content"])
            elif step == "edit":
                edited[fact["id"]] = f"{fact['content']} edited"
                await client.patch(f"/api/memories/{fact['id']}", json={"content": edited[fact["id"]]})
            else:
                if not fact["is_pinned"]:
                    World.pinned |= tokens(fact["content"])
                await client.patch(f"/api/memories/{fact['id']}", json={"is_pinned": not fact["is_pinned"]})
        await check(client, cid, edited, forgotten_ids, kept, trace, cut)


@pytest.mark.parametrize("seed", SEEDS)
async def test_a_walk_through_the_memory_of_a_conversation(client, models, seed):
    await walk(client, seed)


# Passes enough for Condense to find older ones to merge, and cuts and branches to come after:
# seeds whose walks condense, and one (107) that cuts back before a fact's first correction of two.
CONDENSING = ["talk"] * 4 + ["pass"] * 4 + ["consolidate"] * 2 + ["cut", "branch"]


@pytest.mark.parametrize("seed", (1, 5, 9, 107))
async def test_a_walk_that_condenses_then_cuts_and_branches(client, models, seed):
    await walk(client, seed, CONDENSING, steps=60)
