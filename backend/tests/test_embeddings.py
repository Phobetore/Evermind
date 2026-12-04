"""Embedding module: serialization + graceful-degradation contract."""

import asyncio
import re
import sys
import time
import types
from pathlib import Path

from app.prompting import embeddings

from .conftest import WordsModel

ROOT = Path(__file__).resolve().parents[2]


class Hub:
    """sentence-transformers as Evermind sees it, never the real one: what it was asked for, and
    the cache, which holds the model once it has been downloaded."""

    def __init__(self, cached=False, broken=False):
        self.cached, self.broken, self.asked = cached, broken, []

    def module(self):
        hub = self

        class SentenceTransformer:
            def __init__(self, name, local_files_only=False):
                hub.asked.append("cache" if local_files_only else "huggingface.co")
                if hub.broken:
                    raise RuntimeError("this torch does not run here")
                if local_files_only and not hub.cached:
                    raise OSError("couldn't find them in the cached files")
                hub.cached = True

        module = types.ModuleType("sentence_transformers")
        module.SentenceTransformer = SentenceTransformer
        return module


async def start(monkeypatch, hub) -> bool:
    """One start of Evermind, which loads the model once."""
    monkeypatch.setitem(sys.modules, "sentence_transformers", hub.module())
    monkeypatch.setattr(embeddings, "_model", None)
    monkeypatch.setattr(embeddings, "_load_attempted", False)
    return await embeddings.warmup()


async def test_a_model_in_the_cache_loads_without_asking_huggingface(monkeypatch):
    hub = Hub(cached=True)

    assert await start(monkeypatch, hub)
    assert hub.asked == ["cache"]


async def test_the_model_is_downloaded_once_then_read_from_the_cache(monkeypatch):
    hub = Hub()

    assert await start(monkeypatch, hub)
    assert await start(monkeypatch, hub)
    assert hub.asked == ["cache", "huggingface.co", "cache"]


async def test_a_model_that_fails_for_another_reason_is_not_downloaded(monkeypatch):
    hub = Hub(cached=True, broken=True)

    assert not await start(monkeypatch, hub)
    assert hub.asked == ["cache"]


def test_the_image_keeps_the_model_in_the_data_volume():
    """Each update makes a new container: one that finds the model downloads nothing."""
    dockerfile = (ROOT / "Dockerfile").read_text(encoding="utf-8")
    data = re.search(r"EVERMIND_DATA_DIR=(\S+)", dockerfile)[1]
    cache = re.search(r"HF_HUB_CACHE=(\S+)", dockerfile)

    assert cache and cache[1].startswith(f"{data}/")
    assert f"evermind-data:{data}" in (ROOT / "docker-compose.yml").read_text(encoding="utf-8")


def test_the_model_in_the_volume_is_files_a_backup_can_copy_to_windows():
    """By default they are links, which Windows makes only as administrator or in Developer Mode."""
    dockerfile = (ROOT / "Dockerfile").read_text(encoding="utf-8")

    assert re.search(r"\bHF_HUB_DISABLE_SYMLINKS=1\b", dockerfile)


def test_pack_unpack_round_trip():
    vector = [0.1, -0.5, 0.9, 0.0]
    blob = embeddings.pack(vector)
    assert isinstance(blob, bytes)
    back = embeddings.unpack(blob)
    assert [round(float(x), 4) for x in back] == [0.1, -0.5, 0.9, 0.0]


async def test_embed_returns_none_when_model_not_loaded(monkeypatch):
    monkeypatch.setattr(embeddings, "_model", None)
    assert await embeddings.embed(["bonjour"], kind="query") is None


async def test_embed_prefixes_and_returns_vectors(monkeypatch):
    captured = {}

    class FakeModel:
        def encode(self, texts, normalize_embeddings=False):
            captured["texts"] = texts
            captured["normalize"] = normalize_embeddings
            import numpy as np
            return np.array([[1.0, 0.0], [0.0, 1.0]][: len(texts)], dtype=np.float32)

    monkeypatch.setattr(embeddings, "_model", FakeModel())
    out = await embeddings.embed(["chat", "chien"], kind="passage")
    assert out == [[1.0, 0.0], [0.0, 1.0]]
    assert captured["texts"] == ["passage: chat", "passage: chien"]  # e5 prefix
    assert captured["normalize"] is True


async def test_embed_query_prefix(monkeypatch):
    captured = {}

    class FakeModel:
        def encode(self, texts, normalize_embeddings=False):
            captured["texts"] = texts
            import numpy as np
            return np.zeros((len(texts), 2), dtype=np.float32)

    monkeypatch.setattr(embeddings, "_model", FakeModel())
    await embeddings.embed(["where is he"], kind="query")
    assert captured["texts"] == ["query: where is he"]


async def test_embed_empty_input_returns_none(monkeypatch):
    monkeypatch.setattr(embeddings, "_model", object())
    assert await embeddings.embed([], kind="query") is None


async def test_warmup_short_circuits_after_failed_attempt(monkeypatch):
    # a prior failed load must not be retried: no model, already attempted -> False.
    # Deterministic regardless of whether sentence-transformers is installed, and
    # never touches the real model.
    monkeypatch.setattr(embeddings, "_model", None)
    monkeypatch.setattr(embeddings, "_load_attempted", True)
    warmed = await embeddings.warmup()
    assert warmed is False


async def test_warmup_returns_false_on_load_error(monkeypatch):
    # if loading the model raises, warmup degrades to False and never propagates.
    # We force the failure without loading anything real, so this holds whether or
    # not the package is present in the environment.
    monkeypatch.setattr(embeddings, "_model", None)
    monkeypatch.setattr(embeddings, "_load_attempted", False)

    async def boom(func, *args, **kwargs):
        raise RuntimeError("model load failed")

    monkeypatch.setattr(embeddings.asyncio, "to_thread", boom)
    warmed = await embeddings.warmup()
    assert warmed is False


def test_the_end_of_a_long_text_is_what_the_model_reads(monkeypatch):
    # Ten tokens: its two special ones, "query:", and the last seven words.
    monkeypatch.setattr(embeddings, "_model", WordsModel({}, max_seq_length=10))
    text = " ".join(f"w{i}" for i in range(1, 21))

    end = embeddings.end_that_fits(text)

    assert end == "w14 w15 w16 w17 w18 w19 w20"
    assert len(embeddings._model.tokenizer("query: " + end)["input_ids"]) == 10


def test_a_text_that_fits_is_kept_whole(monkeypatch):
    monkeypatch.setattr(embeddings, "_model", WordsModel({}, max_seq_length=10))

    assert embeddings.end_that_fits("  one two three\n") == "  one two three\n"


def test_without_the_model_a_text_is_left_as_it_is(monkeypatch):
    monkeypatch.setattr(embeddings, "_model", None)
    text = "word " * 2000

    assert embeddings.end_that_fits(text) == text


def test_a_tokenizer_that_fails_leaves_the_text_as_it_is(monkeypatch):
    class Odd:
        max_seq_length = 10

        def tokenizer(self, *args, **kwargs):
            raise TypeError("no offsets from this one")

    monkeypatch.setattr(embeddings, "_model", Odd())

    assert embeddings.end_that_fits("one two three") == "one two three"


class OneAtATime(WordsModel):
    """A model that, like e5's own tokenizer, fails when two threads are in it at once."""

    def __init__(self):
        super().__init__({}, max_seq_length=10)
        self.inside = 0
        self.tokenizer = self._alone(self._tokenize)

    def _alone(self, work):
        def guarded(*args, **kwargs):
            if self.inside:
                raise RuntimeError("Already borrowed")
            self.inside += 1
            try:
                time.sleep(0.02)
                return work(*args, **kwargs)
            finally:
                self.inside -= 1
        return guarded

    def encode(self, texts, normalize_embeddings=False):
        return self._alone(super().encode)(texts, normalize_embeddings=normalize_embeddings)


async def test_texts_measured_and_embedded_at_once_wait_for_each_other(monkeypatch):
    # A reply's passages are embedded while the next turn measures and embeds its query.
    monkeypatch.setattr(embeddings, "_model", OneAtATime())
    long = " ".join(f"w{i}" for i in range(1, 21))

    results = await asyncio.gather(
        embeddings.embed(["one", "two"], kind="passage"),
        asyncio.to_thread(embeddings.end_that_fits, long),
        embeddings.embed(["three"], kind="query"),
        asyncio.to_thread(embeddings.end_that_fits, long),
    )

    assert results[0] is not None and len(results[0]) == 2
    assert results[2] is not None and len(results[2]) == 1
    assert results[1] == results[3] == "w14 w15 w16 w17 w18 w19 w20"
