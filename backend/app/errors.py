"""Application errors mapped to structured JSON responses.

The ``error`` sentence is English, for whoever reads the API. The interface
reads ``kind`` instead, and says it in the person's own language.
"""

import logging

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

logger = logging.getLogger(__name__)

# A model's server that failed and said why: the sentence is its own, so it is worth showing.
MODEL_ERROR = "model_error"
# A reply that came back, but with nothing in it.
MODEL_EMPTY = "model_empty"
# A reply that came back, but not in a shape that could be used.
MODEL_UNREADABLE = "model_unreadable"
# A model that answered the card assistant in words, with no card begun, often to refuse: the words
# are in `said`.
MODEL_NO_CARD = "model_no_card"
# A model that spent all it had on its reasoning, and wrote not one character of its answer.
MODEL_ONLY_THOUGHT = "model_only_thought"
# A reply with nothing in it, which the model's server ended with a word of its own, in `reason`.
MODEL_WITHHELD = "model_withheld"
NO_CONNECTION = "no_connection"
# What it says in English, wherever an AI is wanted and none is set up: the page says it in its own words.
NO_AI_MESSAGE = "No AI is set up. Add one in Settings, My AIs."
NOT_FOUND = "not_found"
# A turn was asked for while a different one was being written.
TURN_RUNNING = "turn_running"
# A fact was given with no text in it, to add or to be rewritten as.
FACT_EMPTY = "fact_empty"
# A memory task that kept nothing: another ran, what it read changed, or too few facts to merge.
MEMORY_BUSY = "memory_busy"
FACTS_CHANGED = "facts_changed"
CONVERSATION_CHANGED = "conversation_changed"
# A card's form that saves from the card as it read it, which was saved elsewhere since.
CARD_CHANGED = "card_changed"
TOO_FEW_FACTS = "too_few_facts"
# A text refused for its length, with the bound and its own length in `params`.
TEXT_TOO_LONG = "text_too_long"
TEXT_TOO_SHORT = "text_too_short"
# A brief for the card assistant that the AI's reading capacity cannot hold with the card.
BRIEF_TOO_LONG = "brief_too_long"
# The same, where the card's own fields sent along outgrow the context whatever the brief.
CARD_TOO_LONG = "card_too_long"
# The same, where the instructions and the room for a card alone outgrow it, on an empty card.
CONTEXT_TOO_SMALL = "context_too_small"
# A service's address changed with no key typed: its key is only ever lent where it was given.
KEY_NEEDED = "key_needed"
# A service removed while it still holds AIs, which only a page from before AIs asks for.
SERVICE_IN_USE = "service_in_use"
# What only a page opened before the update sends: its message says to reload, in English, as
# such a page has no sentence of its own for a kind it does not know.
PAGE_OUTDATED = "page_outdated"
# A way of playing built in, which can be changed and reset but neither removed nor renamed.
WAY_BUILT_IN = "way_built_in"
# A model's server that refused for want of credit (402).
MODEL_NO_CREDIT = "model_no_credit"
# A model's server that refused the prompt as longer than it reads, again once what it said was
# learned and the turn asked again.
MODEL_TOO_LONG = "model_too_long"
# What Spending was asked for and the page could not have sent: a day, a zone or an offset
# unread, a start after its end, or a total of no single AI, character or conversation.
BAD_PERIOD = "bad_period"
# The files of an export that an import refuses (services/importer.py says what `params` holds).
# A file that is no export, one of a later version, parts of two exports, and not all those of one.
IMPORT_NOT_EVERMIND = "import_not_evermind"
IMPORT_NEWER = "import_newer"
IMPORT_MIXED = "import_mixed"
IMPORT_PARTS_MISSING = "import_parts_missing"
# A part that stops before its end, as a download cut short does.
IMPORT_PART_CUT = "import_part_cut"
# A part that holds what no exporter writes.
IMPORT_DAMAGED = "import_damaged"
# An export the disk has no room for (services/disk_room.py). `to_free`: how many bytes are lacking,
# when that is known.
IMPORT_NO_ROOM = "import_no_room"
# The files did not all arrive: they stopped coming, or were not sent as a form holds them.
IMPORT_NOT_RECEIVED = "import_not_received"
# An import was asked for while another is not finished. `id`: that one's, once its files are here.
IMPORT_RUNNING = "import_running"
# A yes, or a no, to an import that waits for neither: it is still read, is being written, or ended.
IMPORT_MOVED_ON = "import_moved_on"
# An import that waited for a yes longer than one is kept.
IMPORT_EXPIRED = "import_expired"
# What the import was made ready from has gone or changed here before the yes.
IMPORT_STALE = "import_stale"
# The memory of this computer is not enough for the files, or for a line of them.
IMPORT_NO_MEMORY = "import_no_memory"
# Any other end, nothing being written: the disk or the database refused, or a fault of Evermind's.
IMPORT_FAILED = "import_failed"
# An import that ended while it was written, and nothing can say whether it was: the next start tells.
IMPORT_UNSURE = "import_unsure"
RELOAD = "Evermind has been updated: reload this page."

_LENGTH_BOUNDS = {"string_too_long": (TEXT_TOO_LONG, "max_length"),
                  "string_too_short": (TEXT_TOO_SHORT, "min_length")}


class AppError(Exception):
    status_code = 400

    def __init__(self, message: str, status_code: int | None = None,
                 kind: str | None = None, resource: str | None = None,
                 params: dict | None = None, reason: str | None = None):
        super().__init__(message)
        self.message = message
        # A name for what went wrong, which the interface has a sentence for in
        # every language. "unreachable" means the model never answered, which
        # reads very differently from a mistake someone made.
        self.kind = kind
        # What a "not_found" did not find: "character", "conversation"...
        self.resource = resource
        # The numbers the interface's sentence for this kind is made of.
        self.params = params
        # A word of someone else's that the interface shows as it was written: a model server's.
        self.reason = reason
        if status_code is not None:
            self.status_code = status_code


class NotFoundError(AppError):
    status_code = 404

    def __init__(self, message: str, resource: str):
        super().__init__(message, kind=NOT_FOUND, resource=resource)


def error_body(exc: AppError) -> dict:
    body = {"error": exc.message}
    if exc.kind:
        body["kind"] = exc.kind
    if exc.resource:
        body["resource"] = exc.resource
    if exc.params:
        body["params"] = exc.params
    if exc.reason:
        body["reason"] = exc.reason
    return body


def _length_refusal(errors: list[dict]) -> dict:
    """The first text refused for its length, as a kind the interface has a sentence for.

    Only the bound and the length are told, never the text, which can be anything."""
    for error in errors:
        bound = _LENGTH_BOUNDS.get(error.get("type"))
        text = error.get("input")
        if bound and isinstance(text, str) and bound[1] in (error.get("ctx") or {}):
            return {"kind": bound[0],
                    "params": {"limit": error["ctx"][bound[1]], "length": len(text)}}
    return {}


def register_error_handlers(app: FastAPI) -> None:
    @app.exception_handler(AppError)
    async def _app_error(request: Request, exc: AppError) -> JSONResponse:
        if exc.status_code >= 500:
            # The access line says 502 and no more, and three different causes give it.
            # Not imported from providers, which imports this file: only a ProviderError has a status.
            upstream = getattr(exc, "status", None)
            logger.warning("%s %s failed with %s: %s%s", request.method, request.url.path, exc.kind,
                           exc.message, f" (the model's server answered {upstream})" if upstream else "")
        return JSONResponse(status_code=exc.status_code, content=error_body(exc))

    @app.exception_handler(RequestValidationError)
    async def _invalid(_: Request, exc: RequestValidationError) -> JSONResponse:
        # FastAPI's own echoes what was sent, which can be anything, nested thousands deep.
        errors = exc.errors()
        problems = [{key: error[key] for key in ("type", "loc", "msg")} for error in errors]
        return JSONResponse(status_code=422, content={"detail": problems, **_length_refusal(errors)})
