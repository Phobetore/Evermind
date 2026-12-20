import aiosqlite
from fastapi import APIRouter, Depends, Query, Request

from ..db import get_db
from ..repositories import imports as repo
from ..services import imports

router = APIRouter(prefix="/api/imports", tags=["imports"])


@router.post("", status_code=202)
async def send_export(request: Request):
    """The form is read by the service, not declared here: FastAPI would receive all of it before this is
    called, an import that cannot be taken included."""
    return {"id": await imports.start(request)}


@router.get("")
async def list_imports(db: aiosqlite.Connection = Depends(get_db)):
    """Those that were done, the last one first."""
    return await repo.every(db)


@router.get("/place", status_code=204)
async def ask_for_a_place(size: int = Query(ge=0)):
    """Whether files of that many bytes would be taken now, for a page to know before it sends them."""
    await imports.ask_for_a_place(size)


@router.get("/{import_id}")
async def read_import(import_id: str):
    return imports.state(import_id)


@router.post("/{import_id}/confirm", status_code=202)
async def confirm_import(import_id: str):
    return imports.confirm(import_id)


@router.delete("/{import_id}", status_code=204)
async def give_up_import(import_id: str):
    await imports.cancel(import_id)
