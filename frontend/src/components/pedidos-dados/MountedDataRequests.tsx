"use client";

import { useAuth } from "@/lib/auth-context";
import { PedidosDados } from "./PedidosDados";

const API_BASE = (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000").replace(/\/$/, "");

export function MountedDataRequests({ admin = false }: { admin?: boolean }) {
  const { status, user, token } = useAuth();
  if (status !== "authenticated" || !user || !token) return null;
  return <PedidosDados base={API_BASE} token={token}
    sessionScope={JSON.stringify([user.churchId, user.appUserId, user.roles])}
    admin={admin} entry />;
}
