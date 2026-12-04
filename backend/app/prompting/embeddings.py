"""Local sentence embeddings for semantic memory. The model needs the ``semantic`` extra; numpy is
a core dependency, so packing and comparing vectors always work."""

import asyncio
import importlib.util
import logging
import threading

import numpy as np

logger = logging.getLogger(__name__)

MODEL_NAME = "intfloat/multilingual-e5-small"

_model = None            # loaded SentenceTransformer, or None
_load_attempted = False  # only try (and log failure) once


def installed() -> bool:
    """Whether the package that finds past passages is there, loaded or not: without it, a way's
    room for them is never used."""
    return importlib.util.find_spec("sentence_transformers") is not None


def pack(vector) -> bytes:
    """Serialize a float vector to compact float32 bytes for BLOB storage."""
    return np.asarray(vector, dtype=np.float32).tobytes()


def unpack(blob: bytes):
    """Read a float32 vector back from BLOB bytes."""
    return np.frombuffer(blob, dtype=np.float32)


async def warmup() -> bool:
    """Load the model once, in a thread. The ONLY place a download can start: from the cache when
    the model is there, which asks huggingface.co nothing, else from huggingface.co into the cache.
    Returns True if the model is ready. Safe to call repeatedly."""
    global _model, _load_attempted
    if _model is not None:
        return True
    if _load_attempted:
        return False
    _load_attempted = True
    try:
        def _load():
            from sentence_transformers import SentenceTransformer
            try:
                return SentenceTransformer(MODEL_NAME, local_files_only=True)
            except OSError:  # not downloaded yet, or not all of it
                return SentenceTransformer(MODEL_NAME)
        _model = await asyncio.to_thread(_load)
        logger.info("semantic memory enabled: loaded %s", MODEL_NAME)
        return True
    # A missing package, a failed download or a torch build that does not fit: all leave it off.
    except Exception:  # noqa: BLE001
        logger.info("semantic memory disabled: could not load %s", MODEL_NAME)
        return False


# The model's tokenizer fails when two threads are in it at once ("Already borrowed"): a reply's
# passages are embedded while the next turn measures and embeds its query. One at a time.
_alone = threading.Lock()


def _prefix(kind: str) -> str:
    return "query: " if kind == "query" else "passage: "


def end_that_fits(text: str, kind: str = "query") -> str:
    """The end of ``text`` that the model reads whole, its prefix and special tokens counted,
    as its own tokenizer counts them: past max_seq_length the model drops the end of a text,
    and of a long reply the end is what the player answers. Without the model, the text as it
    is (nothing is ranked then)."""
    if _model is None or not text:
        return text
    try:
        tokenizer = _model.tokenizer
        with _alone:
            room = int(_model.max_seq_length) - len(tokenizer(_prefix(kind))["input_ids"])
            offsets = tokenizer(text, add_special_tokens=False,
                                return_offsets_mapping=True)["offset_mapping"]
        if room <= 0 or len(offsets) <= room:
            return text
        return text[offsets[-room][0]:]
    # A tokenizer that gives no offsets leaves the text to the model, which keeps its start.
    except Exception:  # noqa: BLE001
        return text


async def embed(texts: list[str], kind: str) -> list[list[float]] | None:
    """Embed texts as L2-normalized vectors. `kind` is 'query' or 'passage'
    (e5 requires these prefixes). Returns None if the model is not loaded —
    never raises, so callers degrade to recency."""
    if _model is None or not texts:
        return None
    prefix = _prefix(kind)
    prefixed = [prefix + t for t in texts]
    try:
        def _encode():
            with _alone:
                return _model.encode(prefixed, normalize_embeddings=True)
        vectors = await asyncio.to_thread(_encode)
        return [[float(x) for x in v] for v in vectors]
    except Exception:
        logger.exception("embedding failed")
        return None
