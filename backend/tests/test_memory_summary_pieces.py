"""A summary is written in pieces: each pass adds what the turns it read tell, after what came
before, and what a person wrote of it stays at its start, as they wrote it."""

import pytest

from app.prompting.memory_changes import SUMMARY_WORDS, summary_after
from app.providers.base import ProviderEvent

from .conftest import FakeProvider, extract, send, setup_conversation


@pytest.fixture()
def fake_provider(monkeypatch):
    FakeProvider.script = [
        ProviderEvent(type="delta", text="*She smiles.* Hello."),
        ProviderEvent(type="done"),
    ]
    FakeProvider.captured = {}
    monkeypatch.setattr("app.services.chat_service.get_provider", FakeProvider)
    monkeypatch.setattr("app.services.memory_service.get_provider", FakeProvider)
    return FakeProvider


def reply_again():
    FakeProvider.script = [ProviderEvent(type="delta", text="*She smiles.* Hello."),
                           ProviderEvent(type="done")]


async def conversation(client, convo_id):
    return (await client.get(f"/api/conversations/{convo_id}")).json()


async def turn_then_pass(client, convo_id, answer):
    reply_again()
    await send(client, convo_id)
    return await extract(client, convo_id, answer)


async def test_a_summary_typed_by_hand_stays_whole_at_its_start_through_two_passes(
        client, fake_provider):
    convo = await setup_conversation(client)
    await send(client, convo["id"], content="I broke the seal.")
    typed = "Alex is Serana's sworn guard.\nShe owes him her life."
    saved = await client.patch(f"/api/conversations/{convo['id']}", json={"summary": typed})
    assert saved.status_code == 200, saved.text

    first = await extract(client, convo["id"], {"facts": [], "summary": "Serana woke in her crypt."})
    second = await turn_then_pass(client, convo["id"],
                                  {"facts": [], "summary": "They left the crypt\nat dawn."})

    whole = f"{typed}\n\nSerana woke in her crypt.\n\nThey left the crypt at dawn."
    read = await conversation(client, convo["id"])
    assert (read["summary"], read["summary_own"]) == (whole, typed)
    assert first["summary"] == f"{typed}\n\nSerana woke in her crypt."
    assert second["summary"] == whole
    # The second pass read the person's words and the first pass's piece as they stand.
    assert (f"STORY SO FAR:\n{typed}\n\nSerana woke in her crypt.\n\n"
            in fake_provider.captured["payload"].messages[0]["content"])


async def test_twelve_passes_each_telling_its_own_turns_keep_the_whole_story(
        client, fake_provider):
    convo = await setup_conversation(client)
    pieces = [f"Pass {n} told of its own turns." for n in range(1, 13)]
    for piece in pieces:
        await turn_then_pass(client, convo["id"], {"facts": [], "summary": piece})

    read = await conversation(client, convo["id"])
    assert read["summary"] == "\n\n".join(pieces)
    assert read["summary_own"] == ""


async def test_a_pass_that_writes_no_summary_leaves_it_as_it_was(client, fake_provider):
    convo = await setup_conversation(client)
    await turn_then_pass(client, convo["id"], {"facts": [], "summary": "They met."})

    await turn_then_pass(client, convo["id"], {"facts": [{"content": "Serana is cold."}]})

    assert (await conversation(client, convo["id"]))["summary"] == "They met."


async def test_a_long_summary_has_its_start_shortened_and_the_person_s_words_kept(
        client, fake_provider):
    convo = await setup_conversation(client)
    await send(client, convo["id"])
    typed = "Mine, kept as I wrote it."
    await client.patch(f"/api/conversations/{convo['id']}", json={"summary": typed})
    oldest, older, more = (" ".join([word] * n) for word, n in (("oldest", 200), ("older", 150),
                                                                 ("more", 50)))
    await extract(client, convo["id"], {"facts": [], "summary": oldest})
    await turn_then_pass(client, convo["id"], {"facts": [], "summary": older})
    await turn_then_pass(client, convo["id"], {"facts": [], "summary": "Newer, short."})

    # 352 words of the memory's own, 432 with a piece of 80: shown whole, and what the pass
    # writes unasked is not read.
    await turn_then_pass(client, convo["id"], {"facts": [], "summary": "Newest.",
                                               "earlier": "Unasked."})
    asked = fake_provider.captured["payload"].messages[0]["content"]
    assert f"STORY SO FAR:\n{typed}\n\n{oldest}" in asked and "shorten" not in asked
    assert asked.endswith("Reply with the JSON now.")
    read = await conversation(client, convo["id"])
    assert read["summary"] == f"{typed}\n\n{oldest}\n\n{older}\n\nNewer, short.\n\nNewest."

    await turn_then_pass(client, convo["id"], {"facts": [], "summary": more})
    # 403 words past the person's, over 450 with a piece: three parts, the newest piece whole,
    # and the start asked for, shorter.
    await turn_then_pass(client, convo["id"], {"facts": [], "summary": "Last.",
                                               "earlier": "The start, in short."})

    asked = fake_provider.captured["payload"].messages[0]["content"]
    assert f"STORY SO FAR, written by the player, keep as is:\n{typed}\n\n" in asked
    assert (f"STORY SO FAR, earlier, shorten this:\n{oldest}\n\n{older}\n\nNewer, short.\n\n"
            f"Newest.\n\nSTORY SO FAR, latest:\n{more}\n\n") in asked
    words = len(f"{oldest} {older} Newer, short. Newest.".split())
    assert asked.endswith('Reply with the JSON now, with one more key, "earlier": the part marked '
                          f'"earlier, shorten this" ({words} words), rewritten in at most 200 words.')
    read = await conversation(client, convo["id"])
    assert read["summary"] == f"{typed}\n\nThe start, in short.\n\n{more}\n\nLast."
    assert read["summary_own"] == typed


@pytest.mark.parametrize(("paragraph", "earlier"), [
    (80, 200),  # each piece at the prompt's limits
    (40, 100),
    (100, 246),  # a quarter over what is asked, as DeepSeek writes a summary
])
def test_the_memory_s_part_of_a_long_story_stays_within_its_cap(paragraph, earlier):
    # Sixteen passes, about a hundred exchanges. The pass's piece comes after the start is
    # shortened, so the part must stay within the cap with that piece in.
    summary, sizes = "", []
    for n in range(16):
        summary = summary_after(summary, "Mine.", {"summary": " ".join([f"p{n}"] * paragraph),
                                                   "earlier": " ".join(["e"] * earlier)})
        sizes.append(len(summary.split()) - 1)
    assert max(sizes) <= SUMMARY_WORDS, sizes
    # The newest pieces stay whole, after the start shortened.
    assert summary.split("\n\n")[-2:] == [" ".join(["p14"] * paragraph),
                                          " ".join(["p15"] * paragraph)]
