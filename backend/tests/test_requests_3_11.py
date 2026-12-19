"""The requests each AI sends in 3.11.0, kept in fixtures/requests_3_11.json so that a later update
can be shown to send every model the same ones, but for the changes it names.

The seed and its three variants are those of requests_3_8.json (the seed of requests_before.json
brought to 3.8.0, then ``ways``, ``measured`` and ``widened`` by SQL), brought to the code this runs
on. For each connection: the four calls of test_requests_before with the turn's meta.context, and
two that 3.11.0 changes, Continue on the reply that turn wrote and the pen going on from what is
typed in the box.

It is recorded, never written by hand, on the code of 3.11.0: ``python -m tests.test_requests_3_11
--record`` from backend/ of that code. A body or a context that differs from the recording by one
character fails: a later release that must send something else names each change it makes, as
test_requests_before does, and this file is never edited.
"""

import asyncio
import json
import sys
import tempfile
from pathlib import Path

from .test_requests_3_8 import VARIANTS, same, sent_in
from .test_requests_before import CALLS, pen_as_changed
from .test_requests_before import RECORDED as BEFORE

RECORDED = Path(__file__).resolve().parent / "fixtures" / "requests_3_11.json"

# What the simulated server answers Continue and the pen with, and what the box holds.
CONTINUED = " *She lifts the lantern higher.* Lead on, then."
DRAFT = "*I take her cold hand"
PEN = " and squeeze it gently.* You will like it."
MORE = ("continue", "pen_from_draft")


async def continue_and_pen(client, server, sent: dict) -> None:
    """Continue on the reply each conversation's turn wrote, then the pen from a draft."""
    from app.services import turns

    for conn_id, calls in sent.items():
        convo_id = f"x-{conn_id.removeprefix('c-')}"
        before = len(server.bodies)
        server.answer = CONTINUED
        resp = await client.post("/api/chat", json={"conversation_id": convo_id,
                                                    "mode": "continue"})
        assert resp.status_code == 200, resp.text
        if running := await turns.running_for(convo_id):
            await running.finished.wait()
        outcome = (await client.get(f"/api/conversations/{convo_id}/turn")).json()
        assert outcome["outcome"] is None, outcome
        server.answer = PEN
        resp = await client.post(f"/api/conversations/{convo_id}/impersonate",
                                 json={"draft": DRAFT})
        assert resp.status_code == 200, resp.text
        assert len(server.bodies) == before + 2, (conn_id, len(server.bodies) - before)
        calls["continue"], calls["pen_from_draft"] = server.bodies[-2:]


async def record() -> dict:
    out = {}
    for variant in VARIANTS:
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            out[variant] = await sent_in(variant, Path(folder), more=continue_and_pen)
    return out


async def test_what_3_11_0_sent_is_sent_again(tmp_path):
    from app.services import limits

    recorded = json.loads(RECORDED.read_text(encoding="utf-8"))
    assert set(recorded) == set(VARIANTS)
    for variant in VARIANTS:
        folder = tmp_path / variant
        folder.mkdir()
        sent = await sent_in(variant, folder, more=continue_and_pen)
        await limits.drain()
        assert set(sent) == set(recorded[variant])
        for conn_id, calls in recorded[variant].items():
            assert set(sent[conn_id]) == set(calls), (variant, conn_id)
            for call, body in calls.items():
                # But for the pen's own ceiling, which 3.11.1 names, and the way a reply was played
                # under, which 3.13.1 keeps beside it.
                now = sent[conn_id][call]
                if call == "turn_context":
                    assert isinstance(now["way"], str) and now["way"], (variant, conn_id)
                    now = {key: value for key, value in now.items() if key != "way"}
                assert same(pen_as_changed(body), now), (variant, conn_id, call)


def test_the_recording_is_whole():
    recorded = json.loads(RECORDED.read_text(encoding="utf-8"))
    before = json.loads(BEFORE.read_text(encoding="utf-8"))["requests"]
    for variant, requests in recorded.items():
        assert set(requests) == set(before), variant
        for conn_id, calls in requests.items():
            assert set(calls) == {*CALLS, *MORE, "turn_context"}, (variant, conn_id)
            assert all(calls.values()), (variant, conn_id)
            # Continue sends the reply as it stopped; the pen, what the box holds.
            assert "Then show me this new world, Alex." in json.dumps(calls["continue"]), conn_id
            assert json.dumps(DRAFT)[1:-1] in json.dumps(calls["pen_from_draft"]), conn_id
            assert json.dumps(DRAFT)[1:-1] not in json.dumps(calls["impersonate"]), conn_id


if __name__ == "__main__":
    if sys.argv[1:] != ["--record"]:
        sys.exit("usage: python -m tests.test_requests_3_11 --record")
    recorded = asyncio.run(record())
    RECORDED.parent.mkdir(exist_ok=True)
    RECORDED.write_text(json.dumps(recorded, indent=1, ensure_ascii=False) + "\n",
                        encoding="utf-8")
    print(f"recorded {RECORDED}")
