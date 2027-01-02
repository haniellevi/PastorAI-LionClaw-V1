import { useLayoutEffect, useState } from "react";
import { SessionExpiredError } from "./api";

const CHECK_INTERVAL_MS = 15_000;
const CHECK_DEADLINE_MS = 5_000;

// Uma leitura vale só na aba visível e no escopo que iniciou o GET.
export function useLeadershipRead<T>(
  read: (signal: AbortSignal) => Promise<T | null>,
  onExpired: () => void,
  revision = 0,
  attempt = 0,
) {
  const [data, setData] = useState<T | null>(null);
  useLayoutEffect(() => {
    let active: AbortController | undefined;
    let deadline: number | undefined;
    let expired = false;
    function cancel() {
      active?.abort();
      active = undefined;
      window.clearTimeout(deadline);
    }
    async function check() {
      if (document.visibilityState === "hidden" || expired || active) return;
      const controller = new AbortController();
      active = controller;
      deadline = window.setTimeout(() => {
        if (active !== controller) return;
        cancel();
        setData(null);
      }, CHECK_DEADLINE_MS);
      try {
        const result = await read(controller.signal);
        if (!controller.signal.aborted) setData(result);
      } catch (failure) {
        if (controller.signal.aborted) return;
        setData(null);
        if (failure instanceof SessionExpiredError) {
          expired = true;
          onExpired();
        }
      } finally {
        if (active === controller) cancel();
      }
    }
    function resume() {
      cancel();
      setData(null);
      void check();
    }
    resume();
    const timer = window.setInterval(() => void check(), CHECK_INTERVAL_MS);
    document.addEventListener("visibilitychange", resume);
    window.addEventListener("focus", resume);
    window.addEventListener("pageshow", resume);
    return () => {
      cancel();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", resume);
      window.removeEventListener("focus", resume);
      window.removeEventListener("pageshow", resume);
    };
  }, [read, onExpired, revision, attempt]);
  return data;
}
