"""Ranks facts, or past messages, by semantic relevance to the current scene."""

import asyncio
from dataclasses import dataclass

import numpy as np

from . import embeddings
from .tokens import estimate_tokens


def _cosine_scores(query_vec, matrix) -> list[float]:
    """Cosine similarity of a query vector against each row of `matrix`.
    Vectors are L2-normalized upstream, so cosine reduces to a dot product."""
    if matrix.size == 0:
        return []
    q = np.asarray(query_vec, dtype=np.float32)
    return [float(x) for x in (matrix @ q)]


# What the player just said counts three times what the reply before it does: the reply sets
# the scene, the line says what is asked of it.
SAID_WEIGHT = 0.75


@dataclass(frozen=True)
class Query:
    """The scene as vectors: what the player said last, and the end of the reply before it;
    either is None when the scene has none."""
    said: list[float] | None
    answer: list[float] | None


async def scene_query(said: str, answer: str) -> Query | None:
    """The scene's two vectors, from one call to the model: the player's line whole (the model
    reads it from its start), and of the reply the end the model reads whole. None when neither
    is there or nothing could be embedded, and callers fall back to recency."""
    texts = {}
    if said.strip():
        texts["said"] = said
    if answer.strip():
        # In a thread: measuring waits its turn at the model, and nothing else waits with it.
        texts["answer"] = await asyncio.to_thread(embeddings.end_that_fits, answer)
    if not texts:
        return None
    vectors = await embeddings.embed(list(texts.values()), kind="query")
    if not vectors or len(vectors) != len(texts):
        return None
    found = dict(zip(texts, vectors))
    return Query(said=found.get("said"), answer=found.get("answer"))


def rank(query: Query | None, embedding_map: dict[str, bytes]) -> dict[str, float] | None:
    """Each id's relevance to the scene, from its vector in ``embedding_map``: SAID_WEIGHT of its
    closeness to the line and the rest of its closeness to the reply, or its closeness to the one
    there is. None when there is nothing to rank or no query, and callers fall back to recency."""
    if not embedding_map or query is None or (query.said is None and query.answer is None):
        return None
    try:
        ids = list(embedding_map)
        matrix = np.vstack([embeddings.unpack(embedding_map[i]) for i in ids])
        if query.said is None or query.answer is None:
            scores = _cosine_scores(query.said if query.answer is None else query.answer, matrix)
        else:
            scores = [SAID_WEIGHT * s + (1 - SAID_WEIGHT) * a
                      for s, a in zip(_cosine_scores(query.said, matrix),
                                      _cosine_scores(query.answer, matrix))]
        return {i: s for i, s in zip(ids, scores)}
    # A corrupt or mismatched blob falls back to recency: ranking must never break a turn.
    except Exception:  # noqa: BLE001
        return None


def select_passages(ranked: dict[str, float], candidates: list[dict],
                    token_budget: int, exclude_positions: set | None = None) -> list[dict]:
    """Pick the most relevant past messages that fit `token_budget`, skipping any
    whose turn is already covered (exclude_positions). Highest score first for
    selection; returned oldest-first for chronological reading."""
    exclude = exclude_positions or set()
    scored = [c for c in candidates
              if c["id"] in ranked and c.get("position") not in exclude]
    scored.sort(key=lambda c: ranked[c["id"]], reverse=True)
    kept, budget = [], token_budget
    for c in scored:
        cost = estimate_tokens(c.get("content") or "")
        if cost > budget:
            continue
        budget -= cost
        kept.append(c)
    kept.sort(key=lambda c: c.get("position", 0))
    return kept
