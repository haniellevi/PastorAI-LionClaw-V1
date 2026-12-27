"""Ponte HTTP do TestClient via stdio, sem socket ou banco."""
import json
import sys
from datetime import UTC, datetime
from types import SimpleNamespace
from uuid import UUID, uuid4

from fastapi import FastAPI, HTTPException, Request
from fastapi.testclient import TestClient

from app.routers import personal_data_requests as routes

tenant_a, tenant_b, person_a = (UUID(int=value) for value in (1, 2, 3))
rows = {}
administrators = {"admin"}
request_count = {}


def user(request: Request):
    token = request.headers.get("Authorization", "").removeprefix("Bearer ")
    if token not in {"titular", "admin", "outra"}:
        raise HTTPException(401, "Sessão indisponível")
    return SimpleNamespace(token=token, tenant=tenant_b if token == "outra" else tenant_a)


def scope(db, principal, *, administrative=False):
    if administrative and principal.token not in administrators:
        raise HTTPException(403, "Acesso indisponível")
    if not administrative and principal.token == "admin":
        raise HTTPException(403, "Acesso indisponível")
    return {"igreja": principal.tenant, "pessoa": person_a if principal.token == "titular" else UUID(int=4)}


class Session:
    def commit(self):
        pass

    def rollback(self):
        pass


def record(kind, state="recebido"):
    now = datetime.now(UTC)
    return routes.registry.Receipt(
        protocolo=uuid4(), tipo=kind, estado=state, registrado_em=now, atualizado_em=now,
    )


def register(db, bound, kind):
    for (tenant, person, _), row in rows.items():
        if (tenant, person, row.tipo) == (bound["igreja"], bound["pessoa"], kind) and row.estado in (
            "recebido", "em_analise",
        ):
            return row
    row = record(kind)
    rows[bound["igreja"], bound["pessoa"], row.protocolo] = row
    return row


def read(db, bound, protocol):
    row = rows.get((bound["igreja"], bound["pessoa"], protocol))
    if row is None:
        raise HTTPException(404, "Pedido indisponível")
    return row


def list_admin(db, bound, limit, offset):
    return [
        routes.registry.AdminReceipt(**row.model_dump(), nome="Ficha fictícia" if person == person_a else None)
        for (tenant, person, _), row in reversed(list(rows.items())) if tenant == bound["igreja"]
    ][offset:offset + limit]


def update(db, bound, protocol, state):
    for key, row in rows.items():
        if key[0] == bound["igreja"] and row.protocolo == protocol:
            rows[key] = row.model_copy(update={"estado": state})
            return rows[key]
    raise HTTPException(404, "Pedido indisponível")


def main():
    for index in range(51):
        row = record("ver", "concluido")
        rows[tenant_a, UUID(int=100 + index), row.protocolo] = row
    seed_count = len(rows)
    routes.registry.schema_ready = lambda db: True
    routes.registry.current_scope = scope
    routes.registry.register, routes.registry.read = register, read
    routes.registry.list_admin, routes.registry.update_state = list_admin, update

    def client(enabled):
        app = FastAPI()
        app.include_router(routes.build_router(enabled=enabled))
        app.dependency_overrides[routes.get_current_user] = user
        app.dependency_overrides[routes.get_db] = Session
        return TestClient(app)

    opened, closed = client(True), client(False)
    for line in sys.stdin:
        command = json.loads(line)
        if command.get("control") == "revoke":
            administrators.clear()
            result = {"revoked": True}
        elif command.get("control") == "stats":
            result = {"created": len(rows) - seed_count, "paths": request_count}
        else:
            path = command["path"]
            request_count[path] = request_count.get(path, 0) + 1
            target = closed if command.get("closed") else opened
            response = target.request(
                command["method"], path, json=command.get("body"),
                headers={"Authorization": command.get("authorization", "")},
            )
            result = {"status": response.status_code, "body": response.json()}
        print(json.dumps(result), flush=True)


if __name__ == "__main__":
    main()
