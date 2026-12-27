"""Router exclusivo. Montagem e capacidade dependem do integrador."""

from typing import Annotated
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, ConfigDict
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from sqlalchemy.orm import Session

from app.db.session import get_db
from app.deps import CurrentUser, get_current_user
from app.services import personal_data_request_registry as registry


class CreateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    tipo: registry.RequestKind


class ChangeState(BaseModel):
    model_config = ConfigDict(extra="forbid")
    estado: registry.RequestState


def build_router(*, enabled=False):
    router = APIRouter(prefix="/pedidos-dados", tags=["pedidos-dados"])
    Db = Annotated[Session, Depends(get_db)]
    User = Annotated[CurrentUser, Depends(get_current_user)]

    def scope(db, user, *, administrative=False):
        if enabled is not True or not registry.schema_ready(db):
            raise HTTPException(404, "Pedidos sobre dados indisponíveis.")
        return registry.current_scope(db, user, administrative=administrative)

    def transact(db, operation):
        try:
            result = operation()
            db.commit()
        except IntegrityError:
            db.rollback()
            raise HTTPException(409, "Já há um pedido aberto deste tipo.") from None
        except SQLAlchemyError:
            db.rollback()
            raise HTTPException(503, "Pedidos sobre dados indisponíveis.") from None
        return result

    @router.get("/capacidade")
    def capability(db: Db, user: User):
        if enabled is not True or not registry.schema_ready(db):
            return {"disponivel": False, "titular": False, "admin": False}

        def permitted(administrative):
            try:
                registry.current_scope(db, user, administrative=administrative)
            except HTTPException:
                return False
            return True

        titular, admin = permitted(False), permitted(True)
        return {"disponivel": titular or admin, "titular": titular, "admin": admin}

    @router.post("", response_model=registry.Receipt)
    def create(payload: CreateRequest, db: Db, user: User):
        return transact(db, lambda: registry.register(db, scope(db, user), payload.tipo))

    @router.get("/admin", response_model=list[registry.AdminReceipt])
    def list_admin(db: Db, user: User, inicio: Annotated[int, Query(ge=0)] = 0):
        return transact(db, lambda: registry.list_admin(
            db, scope(db, user, administrative=True), 50, inicio,
        ))

    @router.get("/{protocol}", response_model=registry.Receipt)
    def read(protocol: UUID, db: Db, user: User):
        return transact(db, lambda: registry.read(db, scope(db, user), protocol))

    @router.patch("/admin/{protocol}", response_model=registry.Receipt)
    def update(protocol: UUID, payload: ChangeState, db: Db, user: User):
        return transact(db, lambda: registry.update_state(
            db, scope(db, user, administrative=True), protocol, payload.estado,
        ))

    return router


router = build_router()
