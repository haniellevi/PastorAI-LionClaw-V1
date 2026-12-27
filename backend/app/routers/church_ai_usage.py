"""Read-only AI usage for the authenticated church administrator."""

from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Response
from sqlalchemy.orm import Session

from app.db.session import get_db
from app.deps import CurrentUser, require_role
from app.services.church_ai_usage import ChurchAiUsage, church_ai_usage

router = APIRouter(prefix="/igreja", tags=["church-ai-usage"])


@router.get("/uso-ia", response_model=ChurchAiUsage)
def read_church_ai_usage(
    response: Response,
    x_igreja_id: UUID = Header(),
    user: CurrentUser = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
) -> ChurchAiUsage:
    if x_igreja_id != UUID(user.igreja_id):
        raise HTTPException(403, "A igreja da sessão mudou")
    response.headers["Cache-Control"] = "private, no-store"
    return church_ai_usage(db, UUID(user.igreja_id))
