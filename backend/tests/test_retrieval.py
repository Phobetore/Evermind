"""Semantic ranking of facts against the current scene."""

import numpy as np

from app.prompting import embeddings, retrieval


def test_cosine_scores_orders_by_similarity():
    query = [1.0, 0.0]
    matrix = np.array([[1.0, 0.0], [0.0, 1.0], [0.7071, 0.7071]], dtype=np.float32)
    scores = retrieval._cosine_scores(query, matrix)
    assert scores[0] > scores[2] > scores[1]  # identical > 45deg > orthogonal
    assert round(scores[0], 3) == 1.0
    assert round(scores[1], 3) == 0.0


def test_cosine_scores_empty_matrix():
    assert retrieval._cosine_scores([1.0, 0.0], np.empty((0, 2), dtype=np.float32)) == []


def test_rank_scores_by_query_relevance():
    # two facts: one aligned with the query vector, one orthogonal
    emb_map = {
        "aligned": embeddings.pack([1.0, 0.0]),
        "orthogonal": embeddings.pack([0.0, 1.0]),
    }
    scores = retrieval.rank(retrieval.Query(said=[1.0, 0.0], answer=None), emb_map)
    assert scores["aligned"] > scores["orthogonal"]


def test_what_the_player_said_weighs_three_times_the_reply_before_it():
    emb_map = {"said": embeddings.pack([1.0, 0.0]), "answered": embeddings.pack([0.0, 1.0])}

    scores = retrieval.rank(retrieval.Query(said=[1.0, 0.0], answer=[0.0, 1.0]), emb_map)

    assert retrieval.SAID_WEIGHT == 0.75
    assert round(scores["said"], 3) == 0.75 and round(scores["answered"], 3) == 0.25


def test_a_line_with_no_reply_before_it_ranks_on_the_line_alone():
    emb_map = {"a": embeddings.pack([0.6, 0.8]), "b": embeddings.pack([0.0, 1.0])}

    scores = retrieval.rank(retrieval.Query(said=[1.0, 0.0], answer=None), emb_map)

    assert {k: round(v, 3) for k, v in scores.items()} == {"a": 0.6, "b": 0.0}


def test_a_greeting_the_player_has_not_answered_ranks_on_the_greeting_alone():
    emb_map = {"a": embeddings.pack([0.6, 0.8]), "b": embeddings.pack([1.0, 0.0])}

    scores = retrieval.rank(retrieval.Query(said=None, answer=[0.0, 1.0]), emb_map)

    assert {k: round(v, 3) for k, v in scores.items()} == {"a": 0.8, "b": 0.0}


def test_rank_none_without_a_query():
    # No vector for the scene: callers fall back to recency, as without semantic memory.
    assert retrieval.rank(None, {"a": embeddings.pack([1.0, 0.0])}) is None
    assert retrieval.rank(retrieval.Query(said=None, answer=None),
                          {"a": embeddings.pack([1.0, 0.0])}) is None


def test_rank_none_when_no_embeddings():
    assert retrieval.rank(retrieval.Query(said=[1.0, 0.0], answer=None), {}) is None


def test_rank_survives_corrupt_blob():
    # 'bad' has a byte length that doesn't unpack to a matching-width vector
    emb_map = {"ok": embeddings.pack([1.0, 0.0]), "bad": b"\x01\x02\x03"}
    scores = retrieval.rank(retrieval.Query(said=[1.0, 0.0], answer=[0.0, 1.0]), emb_map)
    assert scores is None  # degraded gracefully, no exception


async def test_the_scene_is_asked_for_in_one_call(monkeypatch):
    asked = []

    async def fake_embed(texts, kind):
        asked.append((texts, kind))
        return [[1.0, 0.0], [0.0, 1.0]]

    monkeypatch.setattr(embeddings, "embed", fake_embed)
    query = await retrieval.scene_query("Where is he?", "He left.")

    assert asked == [(["Where is he?", "He left."], "query")]
    assert query == retrieval.Query(said=[1.0, 0.0], answer=[0.0, 1.0])


async def test_a_scene_with_one_side_asks_for_that_side_only(monkeypatch):
    asked = []

    async def fake_embed(texts, kind):
        asked.append(texts)
        return [[1.0, 0.0]]

    monkeypatch.setattr(embeddings, "embed", fake_embed)

    assert await retrieval.scene_query("", "*She stirs.*") == retrieval.Query(None, [1.0, 0.0])
    assert await retrieval.scene_query("Hello", "  ") == retrieval.Query([1.0, 0.0], None)
    assert await retrieval.scene_query("", "") is None
    assert asked == [["*She stirs.*"], ["Hello"]]


async def test_no_query_when_the_scene_cannot_be_embedded(monkeypatch):
    async def fake_embed(texts, kind):
        return None

    monkeypatch.setattr(embeddings, "embed", fake_embed)
    assert await retrieval.scene_query("scene", "reply") is None


def test_select_passages_orders_and_budgets():
    from app.prompting.retrieval import select_passages
    ranked = {"a": 0.9, "b": 0.2, "c": 0.95}
    candidates = [
        {"id": "a", "content": "mot " * 10, "position": 3, "role": "user"},
        {"id": "b", "content": "mot " * 10, "position": 5, "role": "assistant"},
        {"id": "c", "content": "mot " * 10, "position": 1, "role": "user"},
    ]
    # generous budget: all three fit, displayed oldest-first
    kept = select_passages(ranked, candidates, token_budget=10_000)
    assert [p["position"] for p in kept] == [1, 3, 5]
    # tiny budget fits ~one: the highest-scored ('c', 0.95) wins
    kept_one = select_passages(ranked, candidates, token_budget=12)
    assert kept_one == [] or kept_one[0]["id"] == "c"


def test_select_passages_excludes_positions():
    from app.prompting.retrieval import select_passages
    ranked = {"a": 0.9, "b": 0.8}
    candidates = [
        {"id": "a", "content": "x", "position": 3, "role": "user"},
        {"id": "b", "content": "y", "position": 7, "role": "assistant"},
    ]
    kept = select_passages(ranked, candidates, token_budget=10_000, exclude_positions={3})
    assert [p["id"] for p in kept] == ["b"]  # position 3 already covered by a fact


def test_select_passages_empty_ranked():
    from app.prompting.retrieval import select_passages
    assert select_passages({}, [{"id": "a", "content": "x", "position": 1, "role": "user"}], 100) == []
