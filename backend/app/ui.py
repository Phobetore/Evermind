"""The built interface, served from the same port as the API, so the interface
never makes a cross-origin request and a phone on the network needs one URL."""

import errno
import logging
import mimetypes
import os
import stat
from urllib.parse import quote

from starlette.datastructures import Headers
from starlette.exceptions import HTTPException
from starlette.responses import FileResponse, RedirectResponse, Response
from starlette.staticfiles import NotModifiedResponse, StaticFiles
from starlette.types import Scope

# Vite puts a hash of the content in the name of everything under /assets/, so a
# file there never changes under its name. Everything else keeps its name from
# one build to the next, and no-cache makes a phone with an old copy ask again.
IMMUTABLE = "public, max-age=31536000, immutable"
REVALIDATE = "no-cache"

# The pages of the 2.x interface, which phones still have as bookmarks. The
# current one routes on the part after "#".
_OLD_PAGES = {"chat", "characters", "personas", "settings", "login"}
# What the file system answers to a name it cannot have (Windows: ``*`` or ``"``).
_REFUSED_NAME = {errno.EINVAL, errno.ENAMETOOLONG}


class _WithoutChromeProbe(logging.Filter):
    """DevTools asks every page for this address; the 404 is right but reads like a fault."""

    def filter(self, record: logging.LogRecord) -> bool:
        return "/.well-known/appspecific/com.chrome.devtools.json" not in record.getMessage()


logging.getLogger("uvicorn.access").addFilter(_WithoutChromeProbe())

# Under nosniff a browser refuses a script whose type is not a JavaScript type, and a stylesheet
# that is not text/css; StaticFiles takes its types from mimetypes, which on Windows reads the
# registry. There it can give application/javascript for .js (still accepted), text/plain for
# .mjs (refused), and after some editor has changed the registry text/plain for .js: the whole
# interface would stop loading. Set here, the answer is the same everywhere.
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("text/javascript", ".mjs")
mimetypes.add_type("text/css", ".css")


def _takes_brotli(headers: Headers) -> bool:
    """Whether the request accepts Brotli, which a "br;q=0" refuses."""
    for part in headers.get("accept-encoding", "").split(","):
        name, _, params = part.partition(";")
        if name.strip().lower() == "br":
            quality = params.strip().lower().removeprefix("q=")
            try:
                return not params.strip() or float(quality) > 0
            except ValueError:
                return False
    return False


class UIFiles(StaticFiles):
    """Static files with the cache rules above, and the old links sent to the new routes.

    The build writes a Brotli copy beside each file worth it (vite.config.ts): a fifth smaller than
    gzip on the script, which a phone on a weak link waits for. It goes to a request that takes
    Brotli and the whole file, as that file, with its type and cache rules; any other gets the file
    as before, which the gzip middleware compresses on the way. Browsers ask for Brotli over HTTPS,
    not over plain HTTP on a home network."""

    async def get_response(self, path: str, scope: Scope) -> Response:
        top = path.split(os.sep, 1)[0]  # ``path`` is normalised: parts are joined by os.sep
        try:
            if top == "api":
                # Whatever no route of the API answered gets the API's own 404.
                raise HTTPException(status_code=404)
            response = await super().get_response(path, scope)
        except HTTPException as err:
            if err.status_code != 404 or top not in _OLD_PAGES:
                raise
            query = scope["query_string"].decode("latin-1")
            return RedirectResponse(f"/#{quote(scope['path'])}" + (f"?{query}" if query else ""), 302)
        except OSError as err:
            if err.errno not in _REFUSED_NAME:
                raise
            raise HTTPException(status_code=404) from None
        # Only a file that was found may be called immutable.
        found = top == "assets" and response.status_code in (200, 304)
        response.headers["Cache-Control"] = IMMUTABLE if found else REVALIDATE
        return response

    def file_response(self, full_path, stat_result: os.stat_result, scope: Scope,
                      status_code: int = 200) -> Response:
        compressed = f"{full_path}.br"
        try:
            # Beside the file the lookup found inside the folder, and not a link out of it.
            beside = os.stat(compressed) if os.path.realpath(compressed) == compressed else None
        except OSError:
            beside = None
        if beside is None or not stat.S_ISREG(beside.st_mode) or status_code != 200:
            return super().file_response(full_path, stat_result, scope, status_code)
        request = Headers(scope=scope)
        if not _takes_brotli(request) or "range" in request:
            return super().file_response(full_path, stat_result, scope, status_code)
        # Vary: a cache must not hand this body to a browser that cannot read it. Its own tag, from
        # its own file, so that the two bodies are never taken for one another either.
        response = FileResponse(compressed, stat_result=beside,
                                media_type=mimetypes.guess_type(str(full_path))[0],
                                headers={"Content-Encoding": "br", "Vary": "Accept-Encoding"})
        if self.is_not_modified(response.headers, request):
            return NotModifiedResponse(response.headers)
        return response
