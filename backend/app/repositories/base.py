"""Shared repository helpers."""

import json
import uuid
from datetime import UTC, datetime


def new_id() -> str:
    return uuid.uuid4().hex


def now_iso() -> str:
    return datetime.now(UTC).isoformat(timespec="seconds")


def loads(value, default):
    if value is None or value == "":
        return default
    try:
        return json.loads(value)
    except (TypeError, ValueError):
        return default


def loads_object(value) -> dict:
    """A column that holds an object, read as one whatever it holds: a row edited by hand or
    restored from another tool may hold any JSON, and its readers call ``.get`` on it."""
    found = loads(value, {})
    return found if isinstance(found, dict) else {}


def dumps(value) -> str:
    return json.dumps(value, ensure_ascii=False)
