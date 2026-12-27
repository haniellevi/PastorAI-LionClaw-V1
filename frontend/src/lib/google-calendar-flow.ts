export interface StoredFlow {
  secret: string;
  expiresAt: number;
}

const prefix = "gcal_flow_v3:";
type Session = { id: string; token: string };
let owner: Session | null = null;
let generation = 0;
let expiryTimer: number | undefined;

export function googleFlowSessionGeneration(): number {
  return generation;
}

export function clearFlow(id: string, expectedSecret?: string): void {
  try {
    const key = prefix + id;
    const raw = window.localStorage.getItem(key);
    if (expectedSecret && JSON.parse(raw ?? "null")?.secret !== expectedSecret) return;
    window.localStorage.removeItem(key);
  } catch {
    // Storage may be blocked.
  }
}

export function readFlow(id: string): StoredFlow | null {
  try {
    const key = prefix + id;
    const raw = window.localStorage.getItem(key);
    if (raw === null) return null;
    let flow: Partial<StoredFlow> | null = null;
    try {
      flow = JSON.parse(raw);
    } catch {
      // Remove malformed data too.
    }
    if (flow?.secret && typeof flow.secret === "string" &&
        typeof flow.expiresAt === "number" && Number.isFinite(flow.expiresAt) &&
        flow.expiresAt > Date.now()) {
      return { secret: flow.secret, expiresAt: flow.expiresAt };
    }
    if (window.localStorage.getItem(key) === raw) window.localStorage.removeItem(key);
  } catch {
    // Storage may be blocked.
  }
  return null;
}

function scheduleExpiry(id: string, flow: StoredFlow | null): void {
  window.clearTimeout(expiryTimer);
  if (flow) {
    expiryTimer = window.setTimeout(() => {
      clearFlow(id, flow.secret);
    }, Math.max(0, flow.expiresAt - Date.now()));
  }
}

export function writeFlow(id: string, flow: StoredFlow): boolean {
  if (flow.expiresAt <= Date.now()) return false;
  try {
    const key = prefix + id;
    const raw = JSON.stringify(flow);
    window.localStorage.setItem(key, raw);
    if (window.localStorage.getItem(key) !== raw) return false;
    scheduleExpiry(id, flow);
    return true;
  } catch {
    return false;
  }
}

/** undefined is a session still being resolved. null is a confirmed exit. */
export function observeGoogleFlowSession(session: Session | null | undefined): void {
  if (typeof window === "undefined") return;
  const previous = owner;
  if (session !== undefined && (owner?.id !== session?.id || owner?.token !== session?.token)) {
    generation++;
    if (owner) clearFlow(owner.id);
    owner = session;
  }
  try {
    const storage = window.localStorage;
    const ids = Object.keys(storage)
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length));
    for (const id of ids) {
      if (session === null && !previous) clearFlow(id);
      else readFlow(id);
    }
  } catch {
    // Storage may be blocked.
  }
  if (session !== undefined) {
    scheduleExpiry(session?.id ?? "", session ? readFlow(session.id) : null);
  }
}
